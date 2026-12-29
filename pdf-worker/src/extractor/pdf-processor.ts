import { createCanvas } from "@napi-rs/canvas";
import type {
  DocumentMetadata,
  PageExtraction,
  PositionedTextItem,
} from "@/lib/pdf-extractor/types";
import {
  DEFAULT_MAX_PDF_BYTES,
  DEFAULT_MAX_PDF_PAGES,
  DEFAULT_MIN_TEXT_CHARS_FOR_NON_SCANNED,
  DEFAULT_OCR_MAX_PAGES,
} from "@/lib/pdf-extractor/types";
import { recognizePageImage } from "./ocr";
import { extractDigitalIdMedia, type MediaExtractionResult } from "./media-extractor";

export interface PdfProcessOptions {
  fileName?: string;
  maxBytes?: number;
  maxPages?: number;
  maxOcrPages?: number;
  enableOcr?: boolean;
  enableMediaExtraction?: boolean;
  minTextCharsPerPage?: number;
  onProgress?: (stage: "ocr" | "validating") => void;
}

export interface PdfProcessSuccess {
  ok: true;
  pages: PageExtraction[];
  metadata: DocumentMetadata;
  mediaResult?: MediaExtractionResult;
  warnings: string[];
}

export interface PdfProcessFailure {
  ok: false;
  code:
    | "INVALID_FILE"
    | "FILE_TOO_LARGE"
    | "ENCRYPTED_PDF"
    | "CORRUPTED_PDF"
    | "EMPTY_PDF"
    | "UNSUPPORTED_PDF"
    | "PROCESSING_ERROR";
  message: string;
}

export type PdfProcessResult = PdfProcessSuccess | PdfProcessFailure;

interface TextItemLike {
  str: string;
  transform?: number[];
  width?: number;
  hasEOL?: boolean;
}

/**
 * Validates basic PDF structure by magic header bytes (%PDF-).
 */
export function isValidPdfBuffer(buffer: Buffer): boolean {
  if (!buffer || buffer.length < 5) return false;
  // PDF header usually starts at byte 0, allow small leading whitespace/BOM per spec.
  const probe = buffer.subarray(0, Math.min(buffer.length, 1024)).toString("latin1");
  return probe.includes("%PDF-");
}

/**
 * Extracts visible, positioned text items from PDF.js textContent, filtering out
 * zero-size or off-page hidden/watermark decoy text.
 */
function extractPositionedItems(
  items: TextItemLike[],
  pageWidth: number,
  pageHeight: number
): PositionedTextItem[] {
  const result: PositionedTextItem[] = [];

  for (const item of items) {
    const raw = typeof item.str === "string" ? item.str : "";
    const text = raw.replace(/\s+/g, " ").trim();
    if (!text) continue;

    const t = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
    const x = Number(t[4] ?? 0);
    const y = Number(t[5] ?? 0);
    const scaleX = Math.hypot(Number(t[0] ?? 0), Number(t[1] ?? 0));
    const scaleY = Math.hypot(Number(t[2] ?? 0), Number(t[3] ?? 0));
    const fontSize = Math.max(scaleX, scaleY);
    const width = typeof item.width === "number" ? item.width : 0;
    const height = fontSize;

    // Skip invisible/zero-size text or off-page hidden decoy layers
    if (fontSize < 1.5) continue;
    if (x < -5 || y < -5 || x > pageWidth + 5 || y > pageHeight + 5) continue;

    result.push({ text, x, y, width, height, fontSize });
  }

  return result;
}
function groupTextItemsIntoLines(items: TextItemLike[]): string[] {
  const positioned: Array<{ x: number; y: number; text: string; width: number }> = [];

  for (const item of items) {
    const raw = typeof item.str === "string" ? item.str : "";
    if (!raw || !raw.trim()) continue;
    const x = Array.isArray(item.transform) ? item.transform[4] ?? 0 : 0;
    const y = Array.isArray(item.transform) ? item.transform[5] ?? 0 : 0;
    const width = typeof item.width === "number" ? item.width : 0;
    positioned.push({ x, y, text: raw, width });
  }

  if (positioned.length === 0) return [];

  // Sort top-to-bottom (higher Y first in PDF coordinates), then left-to-right.
  positioned.sort((a, b) => {
    if (Math.abs(a.y - b.y) > 3.5) return b.y - a.y;
    return a.x - b.x;
  });

  const rows: Array<{ y: number; items: typeof positioned }> = [];
  for (const token of positioned) {
    const lastRow = rows[rows.length - 1];
    if (!lastRow || Math.abs(lastRow.y - token.y) > 3.5) {
      rows.push({ y: token.y, items: [token] });
    } else {
      lastRow.items.push(token);
    }
  }

  const lines: string[] = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    let line = "";
    let prevEndX = -1;
    for (const token of row.items) {
      const piece = token.text.replace(/\s+/g, " ");
      if (line.length === 0) {
        line = piece.trimStart();
      } else {
        const gap = prevEndX >= 0 ? token.x - prevEndX : 0;
        if (gap > 18) {
          // Larger horizontal gap indicates separate columns or key/value cell
          line += "   " + piece.trimStart();
        } else if (gap > 1.5 && !line.endsWith(" ") && !piece.startsWith(" ")) {
          line += " " + piece;
        } else {
          line += piece;
        }
      }
      prevEndX = token.x + Math.max(token.width, piece.length * 3);
    }
    const cleaned = line.trim();
    if (cleaned) lines.push(cleaned);
  }

  return lines;
}

/**
 * Renders a PDF.js page to a PNG buffer using @napi-rs/canvas for OCR fallback.
 */
async function renderPageToPng(page: any, scale = 2.0): Promise<Buffer> {
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
  const context = canvas.getContext("2d");

  // White background improves OCR contrast on transparent PDFs
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({
    canvasContext: context as any,
    canvas: canvas as any,
    viewport,
  }).promise;

  return canvas.toBuffer("image/png");
}

function safeMetaString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Parses a PDF buffer into per-page text lines with optional OCR fallback for scanned pages.
 */
export async function processPdfBuffer(
  buffer: Buffer,
  options: PdfProcessOptions = {}
): Promise<PdfProcessResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PDF_BYTES;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PDF_PAGES;
  const maxOcrPages = options.maxOcrPages ?? DEFAULT_OCR_MAX_PAGES;
  const enableOcr = options.enableOcr ?? true;
  const minTextChars = options.minTextCharsPerPage ?? DEFAULT_MIN_TEXT_CHARS_FOR_NON_SCANNED;

  if (!buffer || buffer.length === 0) {
    return {
      ok: false,
      code: "EMPTY_PDF",
      message: "The uploaded PDF file is empty.",
    };
  }

  if (buffer.length > maxBytes) {
    const mb = (maxBytes / (1024 * 1024)).toFixed(0);
    return {
      ok: false,
      code: "FILE_TOO_LARGE",
      message: `The PDF exceeds the maximum allowed size of ${mb} MB.`,
    };
  }

  if (!isValidPdfBuffer(buffer)) {
    return {
      ok: false,
      code: "INVALID_FILE",
      message: "The uploaded file does not appear to be a valid PDF document.",
    };
  }

  const warnings: string[] = [];
  let pdfDoc: any = null;

  try {
    // Use pdfjs-dist legacy build for full Node.js compatibility
    const pdfjs: any = await import("pdfjs-dist/legacy/build/pdf.mjs");

    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
      isEvalSupported: false,
      disableFontFace: true,
      verbosity: 0,
    });

    pdfDoc = await loadingTask.promise;
  } catch (err: any) {
    const name = err?.name || "";
    const msg = String(err?.message || err || "");

    if (name === "PasswordException" || /password|encrypted/i.test(msg)) {
      return {
        ok: false,
        code: "ENCRYPTED_PDF",
        message: "This PDF is password-protected or encrypted. Please upload an unlocked copy.",
      };
    }

    if (name === "InvalidPDFException" || name === "FormatError" || /invalid pdf|corrupt/i.test(msg)) {
      return {
        ok: false,
        code: "CORRUPTED_PDF",
        message: "This PDF file appears to be corrupted or unreadable.",
      };
    }

    return {
      ok: false,
      code: "UNSUPPORTED_PDF",
      message: `Could not open the PDF document: ${msg || "unknown error"}.`,
    };
  }

  try {
    const totalPages = Number(pdfDoc.numPages || 0);
    if (totalPages <= 0) {
      return {
        ok: false,
        code: "EMPTY_PDF",
        message: "The PDF document contains no pages.",
      };
    }

    const pagesToProcess = Math.min(totalPages, maxPages);
    if (totalPages > maxPages) {
      warnings.push(
        `Document has ${totalPages} pages; only the first ${maxPages} pages were processed.`
      );
    }

    // Extract document metadata
    let metaInfo: Record<string, unknown> = {};
    try {
      const meta = await pdfDoc.getMetadata();
      if (meta?.info && typeof meta.info === "object") {
        metaInfo = meta.info as Record<string, unknown>;
      }
    } catch {
      // Metadata is optional; continue safely
    }

    const pages: PageExtraction[] = [];
    const ocrPages: number[] = [];
    let ocrAttempts = 0;
    let ocrProgressSent = false;
    let mediaResult: MediaExtractionResult | undefined;

    for (let pageNum = 1; pageNum <= pagesToProcess; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1.0 });
      const pageWidth = Number(viewport.width || 595.28);
      const pageHeight = Number(viewport.height || 841.89);
      const textContent = await page.getTextContent({ normalizeWhitespace: false });
      const positionedItems = extractPositionedItems(
        (textContent?.items || []) as TextItemLike[],
        pageWidth,
        pageHeight
      );
      const lines = groupTextItemsIntoLines((textContent?.items || []) as TextItemLike[]);
      const rawText = lines.join("\n").trim();

      if (rawText.length >= minTextChars) {
        pages.push({
          pageNumber: pageNum,
          pageWidth,
          pageHeight,
          text: rawText,
          lines,
          items: positionedItems,
          source: "text",
          usedOcr: false,
        });
        if (options.enableMediaExtraction && pageNum === 1 && !mediaResult) {
          const looksLikeIdCard = /ethiopian digital id|demographic data|የስነ\s*ሕዝብ|fayda|fcn/i.test(rawText);
          if (looksLikeIdCard) {
            const hasDecoy = /fayda_lock_v\d+/i.test(rawText);
            mediaResult = await extractDigitalIdMedia(page, rawText, hasDecoy);
            warnings.push(...mediaResult.warnings);
          }
        }
        continue;
      }

      // Page has very little or no embedded text → likely scanned image page
      if (enableOcr && ocrAttempts < maxOcrPages) {
        ocrAttempts++;
        if (!ocrProgressSent) {
          ocrProgressSent = true;
          options.onProgress?.("ocr");
        }
        try {
          const pngBuffer = await renderPageToPng(page, 2.0);
          const ocrResult = await recognizePageImage(pngBuffer);
          const ocrText = (ocrResult.text || "").trim();
          const ocrLines = ocrText
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);

          if (ocrText.length > rawText.length) {
            ocrPages.push(pageNum);
            pages.push({
              pageNumber: pageNum,
              text: ocrText,
              lines: ocrLines,
              source: "ocr",
              usedOcr: true,
              ocrWarning: ocrResult.warning,
            });
            if (ocrResult.warning) {
              warnings.push(`Page ${pageNum} OCR note: ${ocrResult.warning}`);
            }
          } else {
            pages.push({
              pageNumber: pageNum,
              text: rawText,
              lines,
              source: "text",
              usedOcr: false,
              ocrWarning: ocrResult.warning,
            });
          }
        } catch (ocrErr: any) {
          warnings.push(
            `Page ${pageNum} appears scanned, but OCR failed: ${ocrErr?.message || "unknown error"}.`
          );
          pages.push({
            pageNumber: pageNum,
            text: rawText,
            lines,
            source: "text",
            usedOcr: false,
          });
        }
      } else {
        if (enableOcr && ocrAttempts >= maxOcrPages) {
          warnings.push(
            `Page ${pageNum} appears scanned, but the OCR limit (${maxOcrPages} pages) was reached.`
          );
        }
        pages.push({
          pageNumber: pageNum,
          text: rawText,
          lines,
          source: "text",
          usedOcr: false,
        });
      }
    }

    const combinedText = pages.map((p) => p.text).join("\n").trim();
    if (!combinedText) {
      return {
        ok: false,
        code: "EMPTY_PDF",
        message: "No readable text could be extracted from this PDF document.",
      };
    }

    const metadata: DocumentMetadata = {
      fileName: options.fileName,
      fileSizeBytes: buffer.length,
      pageCount: totalPages,
      pagesProcessed: pagesToProcess,
      isEncrypted: false,
      title: safeMetaString(metaInfo.Title),
      author: safeMetaString(metaInfo.Author),
      subject: safeMetaString(metaInfo.Subject),
      creator: safeMetaString(metaInfo.Creator),
      producer: safeMetaString(metaInfo.Producer),
      creationDate: safeMetaString(metaInfo.CreationDate),
      modificationDate: safeMetaString(metaInfo.ModDate),
      detectedLanguages: [],
      ocrPages,
    };

    return {
      ok: true,
      pages,
      metadata,
      mediaResult,
      warnings,
    };
  } catch (err: any) {
    return {
      ok: false,
      code: "PROCESSING_ERROR",
      message: `Failed while reading PDF contents: ${err?.message || "unknown error"}.`,
    };
  } finally {
    try {
      if (pdfDoc && typeof pdfDoc.destroy === "function") {
        await pdfDoc.destroy();
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}
