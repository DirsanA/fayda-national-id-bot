import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { recognizePageImage } from "./ocr";

export interface ExtractedMediaBuffers {
  photo?: Buffer;
}

export interface ExtractedDatePair {
  eth?: string;
  greg?: string;
  raw: string;
  source: "text" | "ocr";
}

export type ExtractedDateOfExpiry = ExtractedDatePair;

export interface MediaExtractionResult {
  media: ExtractedMediaBuffers;
  fin?: string;
  finSource?: "text" | "ocr";
  dateOfExpiry?: ExtractedDatePair;
  dateOfIssue?: ExtractedDatePair;
  warnings: string[];
}

const DECOY_FINS = new Set(["000011112222"]);

function isDecoyFin(digits: string, hasDecoyMarker: boolean): boolean {
  return hasDecoyMarker && DECOY_FINS.has(digits);
}

function formatFin(digits: string): string {
  const clean = digits.replace(/\D/g, "");
  if (clean.length === 12) {
    return `${clean.slice(0, 4)} ${clean.slice(4, 8)} ${clean.slice(8, 12)}`;
  }
  return clean;
}

function formatFan(digits: string): string {
  const clean = digits.replace(/\D/g, "");
  if (clean.length === 16) return clean;
  return clean;
}

function cropPercent(
  source: Canvas,
  xPct: number,
  yPct: number,
  wPct: number,
  hPct: number,
  upscale = 1
): Buffer | undefined {
  const sx = Math.max(0, Math.round(source.width * xPct));
  const sy = Math.max(0, Math.round(source.height * yPct));
  const sw = Math.min(source.width - sx, Math.round(source.width * wPct));
  const sh = Math.min(source.height - sy, Math.round(source.height * hPct));
  if (sw <= 10 || sh <= 10) return undefined;

  const dw = Math.round(sw * upscale);
  const dh = Math.round(sh * upscale);
  const canvas = createCanvas(dw, dh);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, dw, dh);
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dw, dh);
  return canvas.toBuffer("image/png");
}

function cropCanvasRegion(
  source: Canvas,
  xPct: number,
  yPct: number,
  wPct: number,
  hPct: number
): Canvas | null {
  const sx = Math.max(0, Math.round(source.width * xPct));
  const sy = Math.max(0, Math.round(source.height * yPct));
  const sw = Math.min(source.width - sx, Math.round(source.width * wPct));
  const sh = Math.min(source.height - sy, Math.round(source.height * hPct));
  if (sw <= 10 || sh <= 10) return null;

  const canvas = createCanvas(sw, sh);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, sw, sh);
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
  return canvas;
}

/**
 * Converts a PDF.js raw RGB/RGBA image object to a PNG Buffer.
 */
function rawPdfImageToPng(img: {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}): Buffer | undefined {
  try {
    const total = img.width * img.height;
    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext("2d");
    const imgData = ctx.createImageData(img.width, img.height);
    const dst = imgData.data;

    if (img.data.length === total * 3) {
      for (let i = 0; i < total; i++) {
        dst[i * 4] = img.data[i * 3];
        dst[i * 4 + 1] = img.data[i * 3 + 1];
        dst[i * 4 + 2] = img.data[i * 3 + 2];
        dst[i * 4 + 3] = 255;
      }
    } else if (img.data.length === total * 4) {
      dst.set(img.data);
    } else {
      return undefined;
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas.toBuffer("image/png");
  } catch {
    return undefined;
  }
}

/**
 * High-contrast grayscale + upscale preprocessing for crisp FIN OCR.
 */
function preprocessFinStrip(source: Canvas, scale = 3.0): Buffer {
  const dw = Math.max(1, Math.round(source.width * scale));
  const dh = Math.max(1, Math.round(source.height * scale));
  const canvas = createCanvas(dw, dh);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, dw, dh);
  ctx.drawImage(source, 0, 0, dw, dh);

  const imgData = ctx.getImageData(0, 0, dw, dh);
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const bw = lum < 175 ? 0 : 255;
    d[i] = bw;
    d[i + 1] = bw;
    d[i + 2] = bw;
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas.toBuffer("image/png");
}

function findFinInText(text: string, hasDecoyMarker: boolean): string | undefined {
  // Explicit FIN / UIN label followed by 12 digits (with optional spaces)
  const labelRe = /(?:FIN|UIN|ፋይዳ\s*መለያ)[:\s\-]*([0-9][0-9\s\-]{10,16})/gi;
  let m: RegExpExecArray | null;
  while ((m = labelRe.exec(text)) !== null) {
    const digits = m[1].replace(/\D/g, "");
    if (digits.length === 12 && !isDecoyFin(digits, hasDecoyMarker)) {
      return formatFin(digits);
    }
  }
  return undefined;
}

const DATE_TOKEN_RE = /\b(\d{1,2}\/\d{1,2}\/\d{4}|\d{4}\/\d{1,2}\/\d{1,2}|\d{4}\/[A-Za-z]{3}\/\d{1,2})\b/g;

function parseDualExpiryDates(
  dateTokens: string[],
  source: "text" | "ocr"
): ExtractedDateOfExpiry | undefined {
  if (!dateTokens || dateTokens.length === 0) return undefined;

  const unique = Array.from(new Set(dateTokens.map((d) => d.trim()).filter(Boolean)));
  if (unique.length === 0) return undefined;

  // Classify Ethiopian (DD/MM/YYYY) vs Gregorian (YYYY/MM/DD or YYYY/Mon/DD)
  const eth = unique.find((d) => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(d));
  const greg = unique.find((d) => /^\d{4}\/(?:\d{1,2}|[A-Za-z]{3})\/\d{1,2}$/.test(d));

  if (eth && greg) {
    return { eth, greg, raw: `${eth} / ${greg}`, source };
  }
  if (eth) {
    return { eth, raw: eth, source };
  }
  if (greg) {
    return { greg, raw: greg, source };
  }
  return { raw: unique.join(" / "), source };
}

function findDateOfExpiryInText(text: string): ExtractedDatePair | undefined {
  const labelRe = /(?:Date\s+of\s+Expiry|Expiry\s+Date|የማብቂያ\s*ቀን|የሚያበቃበት\s*ቀን)[^\n\r]{0,90}/gi;
  let m: RegExpExecArray | null;
  while ((m = labelRe.exec(text)) !== null) {
    const snippet = m[0];
    const matches = snippet.match(DATE_TOKEN_RE);
    if (matches && matches.length > 0) {
      return parseDualExpiryDates(matches.slice(0, 2), "text");
    }
  }
  return undefined;
}

/**
 * Parses Ethiopian & Gregorian Date of Issue tokens such as "2019/04/15 | 2026/Dec/24"
 * or "15/04/2019 | 2026/12/24".
 */
function parseDualIssueDates(
  dateTokens: string[],
  source: "text" | "ocr"
): ExtractedDatePair | undefined {
  if (!dateTokens || dateTokens.length === 0) return undefined;
  const unique = Array.from(new Set(dateTokens.map((d) => d.trim()).filter(Boolean)));
  if (unique.length === 0) return undefined;

  const monthNameGreg = unique.find((d) => /^\d{4}\/[A-Za-z]{3}\/\d{1,2}$/.test(d));
  const dmyEth = unique.find((d) => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(d));
  const ymdTokens = unique.filter((d) => /^\d{4}\/\d{1,2}\/\d{1,2}$/.test(d));

  // Helper: Ethiopian calendar years are ~7-8 years behind Gregorian (e.g. 2015-2022 EC vs 2022-2030 GC)
  const getYear = (d: string) => Number.parseInt(d.slice(0, 4), 10);

  let eth: string | undefined;
  let greg: string | undefined;

  if (monthNameGreg) {
    greg = monthNameGreg;
    eth = dmyEth || ymdTokens.find((d) => getYear(d) < getYear(monthNameGreg)) || ymdTokens[0];
  } else if (dmyEth && ymdTokens[0]) {
    eth = dmyEth;
    greg = ymdTokens[0];
  } else if (ymdTokens.length >= 2) {
    // Sort chronologically: lower year is Ethiopian calendar, higher year is Gregorian calendar
    const sorted = [...ymdTokens].sort((a, b) => getYear(a) - getYear(b));
    eth = sorted[0];
    greg = sorted[1];
  } else if (dmyEth) {
    eth = dmyEth;
  } else if (ymdTokens[0]) {
    // Single YYYY/MM/DD token: Ethiopian issue dates are 7-8 years earlier than current Gregorian year
    const yr = getYear(ymdTokens[0]);
    const currentGregYear = new Date().getFullYear();
    if (yr <= currentGregYear - 4) {
      eth = ymdTokens[0];
    } else {
      greg = ymdTokens[0];
    }
  }

  if (eth && greg) return { eth, greg, raw: `${eth} / ${greg}`, source };
  if (eth) return { eth, raw: eth, source };
  if (greg) return { greg, raw: greg, source };
  return { raw: unique.join(" / "), source };
}

function findDateOfIssueInText(text: string): ExtractedDatePair | undefined {
  const labelRe = /(?:Date\s+of\s+Issue|Issue\s+Date|የተሰጠበት\s*ቀን)[^\n\r]{0,90}/gi;
  let m: RegExpExecArray | null;
  while ((m = labelRe.exec(text)) !== null) {
    const snippet = m[0];
    const matches = snippet.match(DATE_TOKEN_RE);
    if (matches && matches.length > 0) {
      return parseDualIssueDates(matches.slice(0, 2), "text");
    }
  }
  return undefined;
}

/**
 * Rotates a vertical strip 90 degrees clockwise so sideways text reads horizontally
 * and applies high-contrast preprocessing for OCR.
 */
function preprocessVerticalStrip(source: Canvas, scale = 3.0): Buffer {
  const dw = Math.max(1, Math.round(source.height * scale));
  const dh = Math.max(1, Math.round(source.width * scale));
  const canvas = createCanvas(dw, dh);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, dw, dh);

  ctx.save();
  ctx.translate(dw / 2, dh / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(source, -dh / 2, -dw / 2, dh, dw);
  ctx.restore();

  const imgData = ctx.getImageData(0, 0, dw, dh);
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const bw = lum < 175 ? 0 : 255;
    d[i] = bw;
    d[i + 1] = bw;
    d[i + 2] = bw;
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas.toBuffer("image/png");
}

/**
 * Extracts FIN, dates, and portrait photo from an Ethiopian Digital ID Card PDF page.
 * QR content is intentionally excluded; a new QR is generated by the renderer.
 */
export async function extractDigitalIdMedia(
  page: any,
  pageText: string,
  hasDecoyMarker: boolean
): Promise<MediaExtractionResult> {
  const warnings: string[] = [];
  const media: ExtractedMediaBuffers = {};
  let fin: string | undefined;
  let finSource: MediaExtractionResult["finSource"];
  let dateOfExpiry: ExtractedDatePair | undefined;
  let dateOfIssue: ExtractedDatePair | undefined;

  // 1. Check embedded text stream for a non-decoy FIN, Date of Expiry, and Date of Issue first
  const textFin = findFinInText(pageText, hasDecoyMarker);
  if (textFin) {
    fin = textFin;
    finSource = "text";
  }

  const textExpiry = findDateOfExpiryInText(pageText);
  if (textExpiry) {
    dateOfExpiry = textExpiry;
  }

  const textIssue = findDateOfIssueInText(pageText);
  if (textIssue) {
    dateOfIssue = textIssue;
  }

  // 2. Render full page to high-resolution canvas for reliable photo/FIN/date extraction.
  //    The original QR is intentionally never cropped, decoded, or copied.
  let fullCanvas: Canvas | null = null;
  try {
    const viewport = page.getViewport({ scale: 3.0 });
    fullCanvas = createCanvas(
      Math.max(1, Math.ceil(viewport.width)),
      Math.max(1, Math.ceil(viewport.height))
    );
    const ctx = fullCanvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, fullCanvas.width, fullCanvas.height);

    await page.render({
      canvasContext: ctx as any,
      canvas: fullCanvas as any,
      viewport,
    }).promise;
  } catch (renderErr: any) {
    warnings.push(`Could not render page for photo/date extraction: ${renderErr?.message || "unknown error"}`);
  }

  // 3. Try extracting the original portrait image from the PDF operator list.
  //    Square image objects are deliberately ignored because they may be the source QR.
  const embeddedPhotos: Array<{ area: number; buf: Buffer }> = [];

  try {
    const ops = await page.getOperatorList();
    for (let i = 0; i < ops.fnArray.length; i++) {
      // 85 = paintImageXObject in PDF.js
      if (ops.fnArray[i] === 85) {
        const imgName = ops.argsArray[i]?.[0];
        if (!imgName) continue;

        await new Promise<void>((resolve) => {
          try {
            page.objs.get(imgName, (img: any) => {
              if (img && img.data && img.width >= 150 && img.height >= 150) {
                const aspect = img.width / img.height;
                const area = img.width * img.height;
                // Only convert portrait-shaped image objects. Square image
                // objects are intentionally ignored before any pixel copying.
                if (aspect >= 0.65 && aspect <= 0.92 && img.height >= 200) {
                  const png = rawPdfImageToPng(img);
                  if (png) embeddedPhotos.push({ area, buf: png });
                }
              }
              resolve();
            });
          } catch {
            resolve();
          }
        });
      }
    }
  } catch {
    // Operator list unavailable; rely on rendered canvas crops
  }

  // Sort embedded assets largest -> smallest
  embeddedPhotos.sort((a, b) => b.area - a.area);

  // 4. Select the single best portrait only. QR media is generated during rendering,
  //    never selected from the uploaded PDF.
  if (embeddedPhotos[0]) {
    media.photo = embeddedPhotos[0].buf;
  } else if (fullCanvas) {
    media.photo = cropPercent(fullCanvas, 0.088, 0.118, 0.152, 0.150);
  }

  if (fullCanvas) {
    // 5. Targeted high-contrast OCR on the FIN line of the right-side back card
    if (!fin) {
      const finStripCanvas = cropCanvasRegion(fullCanvas, 0.68, 0.580, 0.25, 0.055);
      if (finStripCanvas) {
        try {
          const finPng = preprocessFinStrip(finStripCanvas, 3.0);
          const ocrRes = await recognizePageImage(finPng, 20000);
          const ocrText = ocrRes.text || "";
          const found =
            findFinInText(ocrText, hasDecoyMarker) ||
            (() => {
              const m = ocrText.match(/\b(\d{4})[\s\-]*(\d{4})[\s\-]*(\d{4})\b/);
              if (m) {
                const digits = `${m[1]}${m[2]}${m[3]}`;
                if (!isDecoyFin(digits, hasDecoyMarker)) return formatFin(digits);
              }
              return undefined;
            })();
          if (found) {
            fin = found;
            finSource = "ocr";
          }
        } catch (err: any) {
          warnings.push(`FIN OCR check failed: ${err?.message || "unknown error"}`);
        }
      }
    }

    // 6. Targeted high-contrast OCR on the Date of Expiry strip of the right-side front card
    //    (sits below DOB & Sex, right above the FAN barcode box: e.g. "13/04/2027 | 2034/12/22")
    if (!dateOfExpiry) {
      const expiryStripCanvas = cropCanvasRegion(fullCanvas, 0.68, 0.340, 0.24, 0.042);
      if (expiryStripCanvas) {
        try {
          const expiryPng = preprocessFinStrip(expiryStripCanvas, 3.0);
          const ocrRes = await recognizePageImage(expiryPng, 20000);
          const ocrText = (ocrRes.text || "").replace(/\|/g, " ");
          const fromLabel = findDateOfExpiryInText(ocrText);
          if (fromLabel) {
            dateOfExpiry = { ...fromLabel, source: "ocr" };
          } else {
            const matches = ocrText.match(DATE_TOKEN_RE);
            if (matches && matches.length > 0) {
              dateOfExpiry = parseDualExpiryDates(matches.slice(0, 2), "ocr");
            }
          }
        } catch (err: any) {
          warnings.push(`Date of Expiry OCR check failed: ${err?.message || "unknown error"}`);
        }
      }
    }

    // 7. Targeted rotated OCR on the vertical Date of Issue strip on the right edge of the front card
    //    (e.g. "Date of Issue: 2019/04/15 | 2026/Dec/24" — widened box so BOTH dates are captured)
    if (!dateOfIssue || !dateOfIssue.eth || !dateOfIssue.greg) {
      const issueStripCanvas = cropCanvasRegion(fullCanvas, 0.875, 0.105, 0.060, 0.285);
      if (issueStripCanvas) {
        try {
          const issuePng = preprocessVerticalStrip(issueStripCanvas, 3.0);
          const ocrRes = await recognizePageImage(issuePng, 20000);
          const ocrText = (ocrRes.text || "").replace(/\|/g, " ");
          const fromLabel = findDateOfIssueInText(ocrText);
          const ocrCandidate = fromLabel
            ? { ...fromLabel, source: "ocr" as const }
            : (() => {
                const matches = ocrText.match(DATE_TOKEN_RE);
                return matches && matches.length > 0
                  ? parseDualIssueDates(matches.slice(0, 2), "ocr")
                  : undefined;
              })();

          if (ocrCandidate) {
            // Merge cleanly so we keep both Ethiopian and Gregorian dates if one came from text
            const mergedEth = dateOfIssue?.eth || ocrCandidate.eth;
            const mergedGreg = dateOfIssue?.greg || ocrCandidate.greg;
            if (mergedEth && mergedGreg) {
              dateOfIssue = {
                eth: mergedEth,
                greg: mergedGreg,
                raw: `${mergedEth} / ${mergedGreg}`,
                source: dateOfIssue?.source === "text" && dateOfIssue.eth && dateOfIssue.greg ? "text" : "ocr",
              };
            } else if (!dateOfIssue) {
              dateOfIssue = ocrCandidate;
            }
          }
        } catch (err: any) {
          warnings.push(`Date of Issue OCR check failed: ${err?.message || "unknown error"}`);
        }
      }
    }
  }

  return { media, fin, finSource, dateOfExpiry, dateOfIssue, warnings };
}
