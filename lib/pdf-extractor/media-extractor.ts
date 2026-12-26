import { createCanvas, type Canvas } from "@napi-rs/canvas";
import jsQR from "jsqr";
import { decode as decodeCbor } from "cbor-x";
import { recognizePageImage } from "./ocr";

export interface ExtractedMediaBuffers {
  photo?: Buffer;
  qr?: Buffer;
}

export interface DecodedQrData {
  fan?: string;
  fin?: string;
  serialNumber?: string;
  fullName?: string;
  dateOfBirth?: string;
  phoneNumber?: string;
  rawText?: string;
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
  finSource?: "text" | "qr" | "ocr";
  dateOfExpiry?: ExtractedDatePair;
  dateOfIssue?: ExtractedDatePair;
  qrData?: DecodedQrData;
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
 * Decodes QR binary data (including Fayda CBOR payloads) into structured fields.
 */
function parseQrBinary(binaryData: number[], textData?: string): DecodedQrData {
  const out: DecodedQrData = {};
  if (textData && textData.trim()) {
    out.rawText = textData.trim();
  }

  try {
    const cborDec = decodeCbor(new Uint8Array(binaryData));
    const payload = cborDec?.value ? cborDec.value[2] : cborDec;
    const inner =
      payload &&
      typeof payload === "object" &&
      (payload instanceof Uint8Array || Buffer.isBuffer(payload))
        ? decodeCbor(payload)
        : payload;

    if (inner && typeof inner === "object") {
      if (inner[2]) {
        const d = String(inner[2]).replace(/\D/g, "");
        if (d.length >= 16) out.fan = formatFan(d.slice(0, 16));
      }
      if (inner[169] && typeof inner[169] === "object") {
        if (inner[169][98]) out.serialNumber = String(inner[169][98]).trim();
        if (inner[169][4]) out.fullName = String(inner[169][4]).trim();
        if (inner[169][8]) out.dateOfBirth = String(inner[169][8]).trim();
        if (inner[169][12]) {
          out.phoneNumber = String(inner[169][12])
            .replace(/^\+251\s*/, "0")
            .replace(/\s+/g, "");
        }
      }
      // Look for any explicit 12-digit FIN candidate inside decoded fields
      for (const [k, v] of Object.entries(inner)) {
        if (k === "2" || typeof v !== "string") continue;
        const m = v.match(/\b(\d{12})\b/);
        if (m) {
          out.fin = formatFin(m[1]);
          break;
        }
      }
    }
  } catch {
    // Raw binary/ASCII fallback
    let s = "";
    for (const b of binaryData) {
      if (b >= 32 && b <= 126) s += String.fromCharCode(b);
      else s += " ";
    }
    const fanMatch = s.match(/\b(\d{16})\b/);
    if (fanMatch) out.fan = fanMatch[1];
    const finMatch = s.match(/\bFIN[:\s\-]*(\d{4}\s?\d{4}\s?\d{4})\b/i);
    if (finMatch) out.fin = formatFin(finMatch[1]);
  }

  return out;
}

/**
 * Attempts to decode a QR code from a @napi-rs/canvas region.
 */
function decodeQrFromCanvas(canvas: Canvas | null): DecodedQrData | undefined {
  if (!canvas) return undefined;
  try {
    const ctx = canvas.getContext("2d");
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const result = jsQR(imgData.data, canvas.width, canvas.height);
    if (!result) return undefined;
    return parseQrBinary(result.binaryData, result.data);
  } catch {
    return undefined;
  }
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
 * Extracts FIN, Date of Expiry (Eth & Greg), Date of Issue (Eth & Greg), decoded QR data,
 * portrait photo, and QR image from an Ethiopian Digital ID Card PDF page.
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
  let qrData: DecodedQrData | undefined;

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

  // 2. Render full page to high-resolution canvas for reliable big/small crops & QR/FIN decoding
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
    warnings.push(`Could not render page for photo/QR extraction: ${renderErr?.message || "unknown error"}`);
  }

  // 3. Try extracting original embedded photo/QR images from PDF operator list first
  const embeddedPhotos: Array<{ area: number; buf: Buffer }> = [];
  const embeddedQrs: Array<{ area: number; buf: Buffer; canvas?: Canvas; decoded?: DecodedQrData }> = [];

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
                const png = rawPdfImageToPng(img);
                if (png) {
                  if (aspect >= 0.65 && aspect <= 0.92 && img.height >= 200) {
                    embeddedPhotos.push({ area, buf: png });
                  } else if (aspect >= 0.95 && aspect <= 1.05 && img.width >= 180) {
                    const c = createCanvas(img.width, img.height);
                    const cctx = c.getContext("2d");
                    const id = cctx.createImageData(img.width, img.height);
                    const total = img.width * img.height;
                    if (img.data.length === total * 3) {
                      for (let j = 0; j < total; j++) {
                        id.data[j * 4] = img.data[j * 3];
                        id.data[j * 4 + 1] = img.data[j * 3 + 1];
                        id.data[j * 4 + 2] = img.data[j * 3 + 2];
                        id.data[j * 4 + 3] = 255;
                      }
                      cctx.putImageData(id, 0, 0);
                      embeddedQrs.push({ area, buf: png, canvas: c, decoded: decodeQrFromCanvas(c) });
                    } else if (img.data.length === total * 4) {
                      id.data.set(img.data);
                      cctx.putImageData(id, 0, 0);
                      embeddedQrs.push({ area, buf: png, canvas: c, decoded: decodeQrFromCanvas(c) });
                    }
                  }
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

  // Pick decoded QR from embedded images if available
  const decodedEmbeddedQr = embeddedQrs.find((q) => q.decoded);
  if (decodedEmbeddedQr?.decoded) {
    qrData = decodedEmbeddedQr.decoded;
    if (!fin && qrData.fin) {
      fin = qrData.fin;
      finSource = "qr";
    }
  }

  // Sort embedded assets largest -> smallest
  embeddedPhotos.sort((a, b) => b.area - a.area);
  embeddedQrs.sort((a, b) => b.area - a.area);

  // 4. Select single best Photo and single best QR (NO small duplicates):
  //    Prefer original embedded PDF image objects first; fall back to a single canvas crop if missing.
  if (embeddedPhotos[0]) {
    media.photo = embeddedPhotos[0].buf;
  } else if (fullCanvas) {
    media.photo = cropPercent(fullCanvas, 0.088, 0.118, 0.152, 0.150);
  }

  if (embeddedQrs[0]) {
    media.qr = embeddedQrs[0].buf;
  } else if (fullCanvas) {
    const qrCanvas = cropCanvasRegion(fullCanvas, 0.175, 0.470, 0.293, 0.218);
    if (qrCanvas) {
      media.qr = qrCanvas.toBuffer("image/png");
      if (!qrData) qrData = decodeQrFromCanvas(qrCanvas);
    }
  }

  if (fullCanvas) {
    if (!fin && qrData?.fin) {
      fin = qrData.fin;
      finSource = "qr";
    }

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
    //    (contains both Ethiopian DD/MM/YYYY and Gregorian YYYY/MM/DD dates, e.g. "13/04/2027 | 2034/12/22")
    if (!dateOfExpiry) {
      const expiryStripCanvas = cropCanvasRegion(fullCanvas, 0.68, 0.290, 0.24, 0.065);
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

  return { media, fin, finSource, dateOfExpiry, dateOfIssue, qrData, warnings };
}
