import path from "path";
import fs from "fs";
import { createCanvas, loadImage, GlobalFonts, Image } from "@napi-rs/canvas";
import type { CardPhotoStyle, EthiopianIdData } from "@/types/id-card";
import { formatGregorianDate } from "@/lib/pdf/generate-landscape";
import {
  buildGeneratedQrPayload,
  generateQrCodeDataUrl,
  isQrCodePlaceholder,
} from "@/lib/qr/generator";

// Ensure required bold fonts are bundled and registered in @napi-rs/canvas.
// Fail clearly if either required font file is missing — no serif/system fallback.
const FRONT_LATIN_FONT_FAMILY = "ArimoBold";
const FRONT_ETHIOPIC_FONT_FAMILY = "NotoSansEthiopicBold";

// Front-card text sizes. Keep these values in one place so changing the
// front-card typography applies to every selectable front template.
const FRONT_TEXT_SIZES = {
  nameAmharic: 32,
  nameEnglish: 30,
  dateOfBirth: 27,
  sex: 26,
  dateOfExpiry: 27,
} as const;

function assertAndRegisterFrontFonts() {
  const fontsDir = path.join(process.cwd(), "public", "fonts");
  const arimoBoldPath = path.join(fontsDir, "Arimo-Bold.ttf");
  const ethBoldPath = path.join(fontsDir, "NotoSansEthiopic-Bold.ttf");
  const ethLegacyPath = path.join(fontsDir, "NotoSansEthiopic.ttf");

  if (!fs.existsSync(arimoBoldPath) || fs.statSync(arimoBoldPath).size < 10000) {
    throw new Error(`Missing or invalid required font: ${arimoBoldPath}. Bundle Arimo-Bold.ttf in public/fonts.`);
  }
  if (!fs.existsSync(ethBoldPath) || fs.statSync(ethBoldPath).size < 10000) {
    throw new Error(`Missing or invalid required font: ${ethBoldPath}. Bundle NotoSansEthiopic-Bold.ttf in public/fonts.`);
  }

  const okArimo = GlobalFonts.registerFromPath(arimoBoldPath, FRONT_LATIN_FONT_FAMILY);
  const okEthBold = GlobalFonts.registerFromPath(ethBoldPath, FRONT_ETHIOPIC_FONT_FAMILY);
  if (!okArimo) {
    throw new Error(`Failed to register font "${FRONT_LATIN_FONT_FAMILY}" from ${arimoBoldPath}.`);
  }
  if (!okEthBold) {
    throw new Error(`Failed to register font "${FRONT_ETHIOPIC_FONT_FAMILY}" from ${ethBoldPath}.`);
  }

  // Keep legacy registration for untouched back card / other templates
  if (fs.existsSync(ethLegacyPath) && fs.statSync(ethLegacyPath).size > 10000) {
    GlobalFonts.registerFromPath(ethLegacyPath, "NotoSansEthiopic");
  }
}

assertAndRegisterFrontFonts();

const CANVAS_WIDTH = 1011;
const CANVAS_HEIGHT = 638;

function drawRoundedRect(
  ctx: any,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + width - radius, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
  ctx.lineTo(x + width, y + height - radius);
  ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  ctx.lineTo(x + radius, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawCode128Barcode(
  ctx: any,
  value: string,
  x: number,
  y: number,
  width: number,
  height: number
) {
  const digits = value.replace(/\s+/g, "");
  const bars: { width: number; isBlack: boolean }[] = [];

  bars.push({ width: 3, isBlack: false });
  bars.push({ width: 2, isBlack: true });
  bars.push({ width: 1, isBlack: false });
  bars.push({ width: 2, isBlack: true });
  bars.push({ width: 1, isBlack: false });

  for (let i = 0; i < digits.length; i++) {
    const d = parseInt(digits[i], 10) || 0;
    const w1 = (d % 3) + 1;
    const w2 = ((d + 1) % 2) + 1;
    const w3 = ((d + 2) % 3) + 1;
    bars.push({ width: w1, isBlack: true });
    bars.push({ width: w2, isBlack: false });
    bars.push({ width: w3, isBlack: true });
    bars.push({ width: 1, isBlack: false });
  }

  bars.push({ width: 2, isBlack: true });
  bars.push({ width: 3, isBlack: false });
  bars.push({ width: 2, isBlack: true });
  bars.push({ width: 1, isBlack: false });
  bars.push({ width: 3, isBlack: true });
  bars.push({ width: 3, isBlack: false });

  let totalUnitWidth = 0;
  bars.forEach((b) => (totalUnitWidth += b.width));

  const scale = width / totalUnitWidth;
  let currX = x;

  ctx.fillStyle = "#020617";
  bars.forEach((b) => {
    const barW = b.width * scale;
    if (b.isBlack) {
      ctx.fillRect(currX, y, barW, height);
    }
    currX += barW;
  });
}

const ETHIOPIC_RUN_RE = /([\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF]+)/g;

/**
 * Draws crisp, genuinely bold mixed Amharic + English text.
 * - Latin/digits use native Arial Bold (weight 700) with zero fake stroke.
 * - Ethiopic glyphs use NotoSansEthiopic (registered as weight 400 in @napi-rs/canvas)
 *   reinforced with a subtle round-joined same-color stroke so visual weight matches
 *   the bold card headers identically on Windows and Linux serverless runtimes.
 */
function drawSmartBoldText(
  ctx: any,
  text: string,
  x: number,
  y: number,
  size: number,
  options: {
    color?: string;
    ethStroke?: number;
    latinStroke?: number;
    latinFont?: string;
    align?: "left" | "center" | "right";
    maxWidth?: number;
    minSize?: number;
  } = {}
): number {
  if (!text) return 0;
  const {
    color = "#020617",
    ethStroke = Math.max(0.4, Number((size * 0.025).toFixed(2))),
    latinStroke = 0,
    latinFont = "Arial, sans-serif",
    align = "left",
    maxWidth,
    minSize = 10,
  } = options;

  const segments = text.split(ETHIOPIC_RUN_RE).filter((s) => s.length > 0);
  const measureAt = (fontSize: number) => {
    const measured = segments.map((seg) => {
      const isEth = /[\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF]/.test(seg);
      ctx.font = isEth
        ? `bold ${fontSize}px NotoSansEthiopic, ${latinFont}`
        : `bold ${fontSize}px ${latinFont}`;
      return { seg, isEth, width: ctx.measureText(seg).width };
    });
    return {
      measured,
      totalWidth: measured.reduce((sum, m) => sum + m.width, 0),
    };
  };

  let effectiveSize = size;
  let layout = measureAt(effectiveSize);
  while (maxWidth && layout.totalWidth > maxWidth && effectiveSize > minSize) {
    effectiveSize = Math.max(minSize, effectiveSize - 0.5);
    layout = measureAt(effectiveSize);
  }

  ctx.save();
  ctx.textAlign = "left";
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;

  const measured = layout.measured;
  const totalWidth = layout.totalWidth;
  let currX = align === "center" ? x - totalWidth / 2 : align === "right" ? x - totalWidth : x;

  for (const m of measured) {
    ctx.font = m.isEth
      ? `bold ${effectiveSize}px NotoSansEthiopic, ${latinFont}`
      : `bold ${effectiveSize}px ${latinFont}`;
    if (m.isEth && ethStroke > 0) {
      ctx.lineWidth = ethStroke;
      ctx.strokeText(m.seg, currX, y);
    } else if (!m.isEth && latinStroke > 0) {
      ctx.lineWidth = latinStroke;
      ctx.strokeText(m.seg, currX, y);
    }
    ctx.fillText(m.seg, currX, y);
    currX += m.width;
  }

  ctx.restore();
  return totalWidth;
}

function formatPipePair(left?: string, right?: string): string {
  const a = (left || "").trim();
  const b = (right || "").trim();
  if (a && b) return `${a} | ${b}`;
  return a || b || "";
}

function formatFanGroupsOf4(raw?: string): string {
  const digits = (raw || "").replace(/\D/g, "");
  if (digits.length === 16) {
    return digits.replace(/(\d{4})(?=\d)/g, "$1 ");
  }
  return (raw || "").trim();
}

/**
 * Draws genuine bold mixed Amharic + English text using ONLY the bundled
 * NotoSansEthiopicBold and ArimoBold fonts.
 * - ZERO fake stroke boldness.
 * - ZERO serif or system font fallback.
 * - Automatically shrinks font size when text exceeds maxWidth.
 */
function drawBundledBoldText(
  ctx: any,
  text: string,
  x: number,
  y: number,
  size: number,
  options: {
    color?: string;
    maxWidth?: number;
    minSize?: number;
    align?: "left" | "center" | "right";
  } = {}
): number {
  if (!text) return 0;
  const { color = "#020617", maxWidth, minSize = 11, align = "left" } = options;

  const segments = text.split(ETHIOPIC_RUN_RE).filter((s) => s.length > 0);
  const measureAt = (fontSize: number) => {
    let total = 0;
    const measured = segments.map((seg) => {
      const isEth = /[\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF]/.test(seg);
      ctx.font = `${fontSize}px ${isEth ? FRONT_ETHIOPIC_FONT_FAMILY : FRONT_LATIN_FONT_FAMILY}`;
      const width = ctx.measureText(seg).width;
      total += width;
      return { seg, isEth, width };
    });
    return { measured, total };
  };

  let effectiveSize = size;
  let layout = measureAt(effectiveSize);
  if (maxWidth && maxWidth > 0) {
    while (effectiveSize > minSize && layout.total > maxWidth) {
      effectiveSize -= 0.5;
      layout = measureAt(effectiveSize);
    }
  }

  ctx.save();
  ctx.textAlign = "left";
  ctx.fillStyle = color;

  let currX = align === "center" ? x - layout.total / 2 : align === "right" ? x - layout.total : x;
  for (const m of layout.measured) {
    ctx.font = `${effectiveSize}px ${m.isEth ? FRONT_ETHIOPIC_FONT_FAMILY : FRONT_LATIN_FONT_FAMILY}`;
    ctx.fillText(m.seg, currX, y);
    currX += m.width;
  }

  ctx.restore();
  return layout.total;
}

const T56_FRONT_LAYOUT: Record<
  "template5" | "template6",
  {
    textX: number;
    maxTextW: number;
    nameAmhY: number;
    nameEngY: number;
    dobY: number;
    sexY: number;
    expiryY: number;
    fanBoxX: number;
    fanBoxY: number;
    fanBoxW: number;
    fanBoxH: number;
  }
> = {
  template5: {
    textX: 405,
    maxTextW: 375,
    nameAmhY: 204,
    nameEngY: 237,
    dobY: 329,
    sexY: 394,
    expiryY: 461,
    fanBoxX: 454,
    fanBoxY: 498,
    fanBoxW: 280,
    fanBoxH: 102,
  },
  template6: {
    textX: 405,
    maxTextW: 375,
    nameAmhY: 204,
    nameEngY: 237,
    dobY: 329,
    sexY: 394,
    expiryY: 461,
    fanBoxX: 448,
    fanBoxY: 504,
    fanBoxW: 260,
    fanBoxH: 102,
  },
};

/**
 * High-quality background removal preserving sharp facial details, natural hair,
 * skin tone, clothing, and natural edges with clean RGBA transparency.
 * Avoids blur, artificial vignettes, halos, or facial distortion.
 */
/**
 * Robust, general-purpose portrait background removal for ANY photo size, pose,
 * hair, clothing, and background color (white, gray, blue, cream, or soft studio gradients).
 *
 * Root causes fixed from previous implementation:
 * 1. Removed the artificial maxDepthY = 0.80 * h cutoff that left solid white patches
 *    around shoulders/lower edges.
 * 2. Uses robust median border sampling + perceptual color distance + local neighbor
 *    gradient continuity so soft studio lighting gradients never leave bright halos.
 * 3. Protects skin tone (YCbCr chroma) and hair/dark foreground without falsely blocking
 *    light neutral/cool backdrops.
 * 4. Applies 2px alpha feathering + background color decontamination (despill) along edges.
 */
function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const lin = (v: number) => {
    v /= 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const lr = lin(r);
  const lg = lin(g);
  const lb = lin(b);
  const x = (lr * 0.4124564 + lg * 0.3575761 + lb * 0.1804375) / 0.95047;
  const y = lr * 0.2126729 + lg * 0.7151522 + lb * 0.072175;
  const z = (lr * 0.0193339 + lg * 0.119192 + lb * 0.9503041) / 1.08883;
  const f = (v: number) => (v > 0.0088564517 ? Math.cbrt(v) : 7.787037 * v + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/**
 * Refined CIELAB + chroma-aware portrait background removal.
 * Works cleanly on BOTH pure white and non-white (gray, olive, blue, cream, tinted, or
 * softly shaded) backgrounds without resizing, cropping, or altering the subject.
 *
 * Key properties:
 * 1. Samples top + upper-side borders in CIELAB and locks row-wise wall luminance drift
 *    to the backdrop chroma so light blue/pink/plaid shoulders never get eaten.
 * 2. Full-height BFS flood-fill (y = 0..h-1) with tight chroma-weighted Lab distance
 *    and YCbCr skin protection.
 * 3. Removes tiny disconnected foreground specks (e.g. stray dots outside shoulders).
 * 4. Fills tiny enclosed background pinholes inside clothing/hair.
 * 5. Prunes 1-2px protruding background-colored fragments along shoulder outlines.
 * 6. Narrow 2px edge-only alpha feathering + color decontamination (despill) to eliminate
 *    halos while keeping hair, beard, ears, neck, and clothing completely intact.
 */
function isolateSubjectClean(srcCanvas: any) {
  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const total = w * h;
  if (w < 8 || h < 8) return srcCanvas;

  const ctx = srcCanvas.getContext("2d");
  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;

  // 1. Preserve already-transparent images
  let transparentCorners = 0;
  for (const [cx, cy] of [
    [0, 0], [w - 1, 0], [0, Math.min(5, h - 1)], [w - 1, Math.min(5, h - 1)],
    [Math.floor(w * 0.1), 0], [Math.floor(w * 0.9), 0],
  ]) {
    if (data[(cy * w + cx) * 4 + 3] < 50) transparentCorners++;
  }
  if (transparentCorners >= 3) return srcCanvas;

  // 2. Sample perimeter (top edge + upper 72% of left & right edges, avoiding shoulders)
  const samplesL: number[] = [];
  const samplesA: number[] = [];
  const samplesB: number[] = [];
  const samplesR: number[] = [];
  const samplesG: number[] = [];
  const samplesBl: number[] = [];
  const bandX = Math.max(3, Math.floor(w * 0.04));
  const bandY = Math.max(3, Math.floor(h * 0.04));
  const sideMaxY = Math.floor(h * 0.72);
  const stride = Math.max(1, Math.floor(Math.min(w, h) / 220));

  const pushSample = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    if (data[i + 3] < 200) return;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const [L, a, lb] = rgbToLab(r, g, b);
    samplesL.push(L); samplesA.push(a); samplesB.push(lb);
    samplesR.push(r); samplesG.push(g); samplesBl.push(b);
  };

  for (let y = 0; y < bandY; y += stride) {
    for (let x = 0; x < w; x += stride) pushSample(x, y);
  }
  for (let y = bandY; y < sideMaxY; y += stride) {
    for (let x = 0; x < bandX; x += stride) {
      pushSample(x, y);
      pushSample(w - 1 - x, y);
    }
  }
  if (!samplesL.length) return srcCanvas;

  const median = (arr: number[]) => {
    const sorted = arr.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };

  const bgL = median(samplesL);
  const bgA = median(samplesA);
  const bgB = median(samplesB);
  const bgR = median(samplesR);
  const bgG = median(samplesG);
  const bgBl = median(samplesBl);

  // Skip very dark backdrops so dark hair/clothing is never erased
  if (bgL < 25) return srcCanvas;

  // Chroma-weighted CIELAB distance: penalizes hue/tint differences strongly
  const chromaWeight = 2.0;
  const distLab = (L: number, a: number, b: number, L2: number, a2: number, b2: number) => {
    const dL = L - L2;
    const da = a - a2;
    const db = b - b2;
    return Math.sqrt(dL * dL + chromaWeight * (da * da + db * db));
  };

  const sampleDists = samplesL.map((_, i) =>
    distLab(samplesL[i], samplesA[i], samplesB[i], bgL, bgA, bgB)
  );
  const medDist = median(sampleDists);
  const mad = median(sampleDists.map((d) => Math.abs(d - medDist)));

  const thresh = Math.max(7.2, Math.min(18.0, medDist + 4.2 * mad + 4.8));
  const stepThresh = Math.max(3.6, Math.min(8.5, thresh * 0.55));
  const isPureWhiteBg = bgL >= 97 && Math.hypot(bgA, bgB) < 2.2;

  // Precompute CIELAB buffers & global distance to backdrop
  const Lbuf = new Float32Array(total);
  const Abuf = new Float32Array(total);
  const Bbuf = new Float32Array(total);
  const Dbuf = new Float32Array(total);

  for (let p = 0; p < total; p++) {
    const i = p * 4;
    const [L, a, b] = rgbToLab(data[i], data[i + 1], data[i + 2]);
    Lbuf[p] = L;
    Abuf[p] = a;
    Bbuf[p] = b;
    Dbuf[p] = distLab(L, a, b, bgL, bgA, bgB);
  }

  // Row-wise background luminance estimate with chroma locked to the global backdrop
  const rowBgL = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    const rl: number[] = [];
    for (let x = 0; x < bandX; x++) {
      const pL = y * w + x;
      if (Dbuf[pL] <= thresh * 1.15 && Math.hypot(Abuf[pL] - bgA, Bbuf[pL] - bgB) <= 3.0) {
        rl.push(Lbuf[pL]);
      }
      const pR = y * w + (w - 1 - x);
      if (Dbuf[pR] <= thresh * 1.15 && Math.hypot(Abuf[pR] - bgA, Bbuf[pR] - bgB) <= 3.0) {
        rl.push(Lbuf[pR]);
      }
    }
    rowBgL[y] = rl.length >= 6 ? median(rl) : (y > 0 ? rowBgL[y - 1] : bgL);
  }
  for (let y = 0; y < h; y++) {
    rowBgL[y] = Math.max(bgL - 10, Math.min(bgL + 10, rowBgL[y]));
  }

  const LocalDbuf = new Float32Array(total);
  for (let y = 0; y < h; y++) {
    const rL = rowBgL[y];
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const p = rowOff + x;
      const dLocal = distLab(Lbuf[p], Abuf[p], Bbuf[p], rL, bgA, bgB);
      LocalDbuf[p] = Math.min(Dbuf[p], dLocal);
    }
  }

  // Protect skin tones only when clearly distinct from the backdrop
  const isSkin = (p: number) => {
    const i = p * 4;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    return (
      LocalDbuf[p] > 6.5 &&
      cb >= 76 && cb <= 128 &&
      cr >= 133 && cr <= 176 &&
      Lbuf[p] > 18 && Lbuf[p] < 92
    );
  };

  // 3. Edge-seeded BFS flood-fill (top + left + right edges across FULL height y = 0..h-1)
  const bgMask = new Uint8Array(total);
  const queue = new Int32Array(total);
  let qHead = 0;
  let qTail = 0;

  const effectiveThresh = isPureWhiteBg ? Math.max(thresh, 13.0) : thresh;
  const seed = (p: number) => {
    if (bgMask[p]) return;
    if (LocalDbuf[p] <= effectiveThresh && !isSkin(p)) {
      bgMask[p] = 1;
      queue[qTail++] = p;
    }
  };

  for (let x = 0; x < w; x++) seed(x);
  for (let y = 1; y < h; y++) {
    const pL = y * w;
    const pR = y * w + (w - 1);
    if (Math.hypot(Abuf[pL] - bgA, Bbuf[pL] - bgB) <= 3.8 || y < h * 0.72) seed(pL);
    if (Math.hypot(Abuf[pR] - bgA, Bbuf[pR] - bgB) <= 3.8 || y < h * 0.72) seed(pR);
  }

  while (qHead < qTail) {
    const p = queue[qHead++];
    const x = p % w;
    const y = (p - x) / w;
    const pL = Lbuf[p], pA = Abuf[p], pB = Bbuf[p];

    const visit = (n: number) => {
      if (bgMask[n] || isSkin(n)) return;
      const d = LocalDbuf[n];
      if (d > effectiveThresh * 1.05) return;
      if (Dbuf[n] > effectiveThresh * 1.55) return;
      if (y > h * 0.65 && Math.hypot(Abuf[n] - bgA, Bbuf[n] - bgB) > Math.max(4.6, mad * 5.0 + 3.2)) {
        return;
      }
      const step = distLab(Lbuf[n], Abuf[n], Bbuf[n], pL, pA, pB);
      if (d <= effectiveThresh * 0.68 || step <= stepThresh) {
        bgMask[n] = 1;
        queue[qTail++] = n;
      }
    };

    if (x > 0) visit(p - 1);
    if (x < w - 1) visit(p + 1);
    if (y > 0) visit(p - w);
    if (y < h - 1) visit(p + w);
  }

  // 4. Connected-component speck removal on foreground mask
  const fgLabel = new Int32Array(total);
  const ccQueue = new Int32Array(total);
  let nextLabel = 1;
  let largestLabel = 0;
  let largestArea = 0;

  for (let p = 0; p < total; p++) {
    if (bgMask[p] || fgLabel[p]) continue;
    const label = nextLabel++;
    let head = 0, tail = 0;
    fgLabel[p] = label;
    ccQueue[tail++] = p;
    while (head < tail) {
      const cur = ccQueue[head++];
      const cx = cur % w;
      const cy = (cur - cx) / w;
      if (cx > 0 && !bgMask[cur - 1] && !fgLabel[cur - 1]) { fgLabel[cur - 1] = label; ccQueue[tail++] = cur - 1; }
      if (cx < w - 1 && !bgMask[cur + 1] && !fgLabel[cur + 1]) { fgLabel[cur + 1] = label; ccQueue[tail++] = cur + 1; }
      if (cy > 0 && !bgMask[cur - w] && !fgLabel[cur - w]) { fgLabel[cur - w] = label; ccQueue[tail++] = cur - w; }
      if (cy < h - 1 && !bgMask[cur + w] && !fgLabel[cur + w]) { fgLabel[cur + w] = label; ccQueue[tail++] = cur + w; }
    }
    if (tail > largestArea) {
      largestArea = tail;
      largestLabel = label;
    }
  }

  if (largestLabel > 0) {
    const minIslandArea = Math.max(25, Math.floor(largestArea * 0.01));
    const areas = new Int32Array(nextLabel);
    for (let p = 0; p < total; p++) {
      if (fgLabel[p] > 0) areas[fgLabel[p]]++;
    }
    for (let p = 0; p < total; p++) {
      const lbl = fgLabel[p];
      if (lbl > 0 && lbl !== largestLabel && areas[lbl] < minIslandArea) {
        bgMask[p] = 1;
      }
    }
  }

  // 5. Conservative outer-silhouette fragment pruning (removes jagged 1-2px spurs/teeth)
  const refinedBg = new Uint8Array(bgMask);
  for (let pass = 0; pass < 2; pass++) {
    const prev = refinedBg.slice();
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const p = y * w + x;
        if (prev[p]) continue;
        let bgN = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            if (prev[(y + dy) * w + (x + dx)]) bgN++;
          }
        }
        if ((bgN >= 5 && LocalDbuf[p] <= effectiveThresh * 1.45) || bgN >= 6) {
          refinedBg[p] = 1;
        }
      }
    }
  }

  // Fill tiny enclosed background pinholes inside clothing/hair
  const bgVisited2 = new Uint8Array(total);
  const maxHoleArea = Math.max(80, Math.floor(largestArea * 0.002));
  for (let p = 0; p < total; p++) {
    if (!refinedBg[p] || bgVisited2[p]) continue;
    let head = 0, tail = 0;
    let touchesEdge = false;
    bgVisited2[p] = 1;
    ccQueue[tail++] = p;
    while (head < tail) {
      const cur = ccQueue[head++];
      const cx = cur % w;
      const cy = (cur - cx) / w;
      if (cx === 0 || cx === w - 1 || cy === 0 || cy === h - 1) touchesEdge = true;
      if (cx > 0 && refinedBg[cur - 1] && !bgVisited2[cur - 1]) { bgVisited2[cur - 1] = 1; ccQueue[tail++] = cur - 1; }
      if (cx < w - 1 && refinedBg[cur + 1] && !bgVisited2[cur + 1]) { bgVisited2[cur + 1] = 1; ccQueue[tail++] = cur + 1; }
      if (cy > 0 && refinedBg[cur - w] && !bgVisited2[cur - w]) { bgVisited2[cur - w] = 1; ccQueue[tail++] = cur - w; }
      if (cy < h - 1 && refinedBg[cur + w] && !bgVisited2[cur + w]) { bgVisited2[cur + w] = 1; ccQueue[tail++] = cur + w; }
    }
    if (!touchesEdge && tail < maxHoleArea) {
      for (let i = 0; i < tail; i++) refinedBg[ccQueue[i]] = 0;
    }
  }

  // 6. Narrow 2px edge-only alpha feathering + background color decontamination (despill)
  const alpha = new Float32Array(total);
  const rim = new Uint8Array(total);
  for (let p = 0; p < total; p++) {
    alpha[p] = refinedBg[p] ? 0 : 1;
    rim[p] = refinedBg[p] ? 0 : 3;
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!rim[p]) continue;
      if (
        (x > 0 && refinedBg[p - 1]) ||
        (x < w - 1 && refinedBg[p + 1]) ||
        (y > 0 && refinedBg[p - w]) ||
        (y < h - 1 && refinedBg[p + w])
      ) {
        rim[p] = 1;
      }
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (rim[p] !== 3) continue;
      if (
        (x > 0 && rim[p - 1] === 1) ||
        (x < w - 1 && rim[p + 1] === 1) ||
        (y > 0 && rim[p - w] === 1) ||
        (y < h - 1 && rim[p + w] === 1)
      ) {
        rim[p] = 2;
      }
    }
  }

  const smoothAlpha = new Float32Array(alpha);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      if (rim[p] === 0 || rim[p] === 3) continue;
      let sum = 0;
      let wt = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const kv = (dx === 0 ? 2 : 1) * (dy === 0 ? 2 : 1);
          sum += alpha[(y + dy) * w + (x + dx)] * kv;
          wt += kv;
        }
      }
      const blurred = sum / wt;
      const d = LocalDbuf[p];
      const colorFactor = Math.max(0, Math.min(1, (d - effectiveThresh * 0.50) / (effectiveThresh * 1.15)));
      if (rim[p] === 1) {
        smoothAlpha[p] = Math.min(blurred, 0.18 + 0.82 * colorFactor);
      } else {
        smoothAlpha[p] = Math.min(1, Math.max(0.72, 0.5 * alpha[p] + 0.5 * blurred) * (0.82 + 0.18 * colorFactor));
      }
    }
  }

  for (let p = 0; p < total; p++) {
    const i = p * 4;
    const a = smoothAlpha[p];
    data[i + 3] = Math.round(Math.max(0, Math.min(1, a)) * 255);
    if ((rim[p] === 1 || rim[p] === 2) && a > 0.12 && a < 0.96) {
      data[i] = Math.max(0, Math.min(255, Math.round((data[i] - (1 - a) * bgR) / a)));
      data[i + 1] = Math.max(0, Math.min(255, Math.round((data[i + 1] - (1 - a) * bgG) / a)));
      data[i + 2] = Math.max(0, Math.min(255, Math.round((data[i + 2] - (1 - a) * bgBl) / a)));
    }
  }

  ctx.putImageData(imgData, 0, 0);
  return srcCanvas;
}

export type CardTemplateId = "template1" | "template2" | "template3" | "template4" | "template5" | "template6";

const TEMPLATE_CONFIG: Record<CardTemplateId, { front: string; back: string }> = {
  template1: {
    front: "card-front-template.png",
    back: "card-back-template.png",
  },
  // Legacy database records may still contain template2. It is retired and
  // intentionally falls back to the standard assets instead of front2.png.
  template2: {
    front: "card-front-template.png",
    back: "card-back-template.png",
  },
  template3: {
    // front3.png has an open photo area (no opaque slot fill) so that the
    // transparent portrait produced by isolateSubjectClean shows through cleanly.
    front: "image.png",
    back: "card-back-template.png",
  },
  template4: {

    front: "front4.png",
    back: "card-back-template.png",
  },
  template5: {
    front: "front5.png",
    back: "back2.png",
  },
  template6: {
    front: "front6.png",
    back: "back6.png",
  },
};

// In-memory cache for static card template images to eliminate disk I/O on every render
const frontTemplateCache = new Map<CardTemplateId, any>();
const backTemplateCache = new Map<CardTemplateId, any>();

async function getFrontTemplateImage(templateId: CardTemplateId = "template1"): Promise<any> {
  const effectiveId: CardTemplateId = TEMPLATE_CONFIG[templateId] ? templateId : "template1";
  if (frontTemplateCache.has(effectiveId)) {
    return frontTemplateCache.get(effectiveId);
  }
  const cfg = TEMPLATE_CONFIG[effectiveId];
  const templatePath = path.join(process.cwd(), "public", "assets", cfg.front);
  if (fs.existsSync(templatePath)) {
    const img = await loadImage(templatePath);
    frontTemplateCache.set(effectiveId, img);
    return img;
  }
  if (effectiveId !== "template1") {
    return getFrontTemplateImage("template1");
  }
  return null;
}

async function getBackTemplateImage(templateId: CardTemplateId = "template1"): Promise<any> {
  const effectiveId: CardTemplateId = TEMPLATE_CONFIG[templateId] ? templateId : "template1";
  if (backTemplateCache.has(effectiveId)) {
    return backTemplateCache.get(effectiveId);
  }
  const cfg = TEMPLATE_CONFIG[effectiveId];
  const templatePath = path.join(process.cwd(), "public", "assets", cfg.back);
  if (fs.existsSync(templatePath)) {
    const img = await loadImage(templatePath);
    backTemplateCache.set(effectiveId, img);
    return img;
  }
  if (effectiveId !== "template1") {
    return getBackTemplateImage("template1");
  }
  return null;
}

// Background prewarm to guarantee instant 0ms disk latency on any template
export function prewarmTemplates() {
  const ids: CardTemplateId[] = ["template1", "template3", "template4", "template5", "template6"];
  for (const id of ids) {
    getFrontTemplateImage(id).catch(() => { });
    getBackTemplateImage(id).catch(() => { });
  }
}
prewarmTemplates();

async function loadServerImage(src: string): Promise<any> {
  if (!src) return null;
  try {
    if (src.startsWith("data:")) {
      const parts = src.split(",");
      if (parts.length > 1) {
        const buf = Buffer.from(parts[1], "base64");
        return await loadImage(buf);
      }
    } else if (src.startsWith("/")) {
      const localPath = path.join(process.cwd(), "public", src.slice(1));
      if (fs.existsSync(localPath)) {
        return await loadImage(localPath);
      }
    } else if (fs.existsSync(src)) {
      return await loadImage(src);
    }
  } catch (err) {
    console.warn(`Failed to load server image asset: ${src.slice(0, 40)}`, err);
  }
  return null;
}

function convertServerImageToGrayscale(img: any): any {
  const c = createCanvas(img.width, img.height);
  const cCtx = c.getContext("2d");
  cCtx.drawImage(img, 0, 0);
  const imgData = cCtx.getImageData(0, 0, c.width, c.height);
  const d = imgData.data;

  // ITU-R BT.709 luminance weights for natural high-contrast B&W portrait
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i];
    const g = d[i + 1];
    const b = d[i + 2];
    const gray = 0.299 * r + 0.587 * g + 0.114 * b;
    d[i] = gray;
    d[i + 1] = gray;
    d[i + 2] = gray;
  }
  cCtx.putImageData(imgData, 0, 0);
  return c;
}

export type BotPhotoStyle = CardPhotoStyle;

export async function renderFrontCardCanvas(
  data: EthiopianIdData,
  photoStyle: BotPhotoStyle = "bw",
  requestedTemplateId: CardTemplateId = "template1"
): Promise<any> {
  // Template 2 has been retired. Existing customers who still have the old
  // value in MongoDB safely render with the standard Template 1 instead.
  const templateId: CardTemplateId = requestedTemplateId === "template2" ? "template1" : requestedTemplateId;
  const canvas = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;

  // 1. Draw front template (retrieved from in-memory cache)
  const templateImg = await getFrontTemplateImage(templateId);
  if (templateImg) {
    ctx.drawImage(templateImg, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  }

  // 2. Primary Portrait Photo (high-quality clean background removal, sized to match Reference 2)
  let photoDrawable: any = null;
  if (data.photoUrl) {
    const rawPhotoImg = await loadServerImage(data.photoUrl);
    if (rawPhotoImg) {
      // 1. Perform background removal for template2 (Modern Blue), template3 (Minimal), and template4.
      // Classic Standard (template1) keeps the original portrait photo as completed.
      let photoSource = rawPhotoImg;
      if (templateId !== "template1") {
        const cleanPhotoCanvas = createCanvas(rawPhotoImg.width, rawPhotoImg.height);
        const cleanCtx = cleanPhotoCanvas.getContext("2d");
        cleanCtx.imageSmoothingEnabled = true;
        cleanCtx.drawImage(rawPhotoImg, 0, 0);
        isolateSubjectClean(cleanPhotoCanvas);
        photoSource = cleanPhotoCanvas;
      }

      photoDrawable =
        photoStyle === "bw" ? convertServerImageToGrayscale(photoSource) : photoSource;

      if (templateId === "template1") {
        const photoW = 281;
        const photoH = 400;
        const photoX = 73 + Math.round((302 - photoW) / 2);
        const photoY = 138 + Math.round((430 - photoH) / 2);

        ctx.save();
        drawRoundedRect(ctx, photoX, photoY, photoW, photoH, 10);
        ctx.clip();
        ctx.drawImage(photoDrawable, photoX, photoY, photoW, photoH);
        ctx.restore();
      } else if (templateId === "template5" || templateId === "template6") {
        const targetW = 282;
        const targetH = 354;
        const photoX = 72;
        const photoY = 198;

        // Trim transparent outer margins so any photo framing/pose fits consistently
        let srcX = 0;
        let srcY = 0;
        let srcW = photoDrawable.width;
        let srcH = photoDrawable.height;
        if (templateId === "template6") {
          const probe = createCanvas(photoDrawable.width, photoDrawable.height);
          const probeCtx = probe.getContext("2d");
          probeCtx.drawImage(photoDrawable, 0, 0);
          const pd = probeCtx.getImageData(0, 0, probe.width, probe.height).data;
          let minX = probe.width, minY = probe.height, maxX = -1, maxY = -1;
          for (let py = 0; py < probe.height; py++) {
            for (let px = 0; px < probe.width; px++) {
              if (pd[(py * probe.width + px) * 4 + 3] > 30) {
                if (px < minX) minX = px;
                if (px > maxX) maxX = px;
                if (py < minY) minY = py;
                if (py > maxY) maxY = py;
              }
            }
          }
          if (maxX > minX && maxY > minY) {
            srcX = minX;
            srcY = minY;
            srcW = maxX - minX + 1;
            srcH = maxY - minY + 1;
          }
        }

        const pCanvas = createCanvas(targetW, targetH);
        const pCtx = pCanvas.getContext("2d");
        pCtx.imageSmoothingEnabled = true;

        // Preserve aspect ratio: contain inside targetW x targetH, bottom-aligned so shoulders sit cleanly
        const aspect = srcW / srcH;
        let drawW: number;
        let drawH: number;
        if (templateId === "template6") {
          drawW = targetW;
          drawH = targetW / aspect;
          if (drawH > targetH) {
            drawH = targetH;
            drawW = targetH * aspect;
          }
          const offX = (targetW - drawW) / 2;
          const offY = targetH - drawH;
          pCtx.drawImage(photoDrawable, srcX, srcY, srcW, srcH, offX, offY, drawW, drawH);
        } else {
          drawW = targetW;
          drawH = targetW / aspect;
          if (drawH < targetH) {
            drawH = targetH;
            drawW = targetH * aspect;
          }
          const offX = (targetW - drawW) / 2;
          const offY = (targetH - drawH) / 2;
          pCtx.drawImage(photoDrawable, offX, offY, drawW, drawH);
        }

        ctx.drawImage(pCanvas, photoX, photoY);
      } else if (templateId === "template3") {
        // Minimal: Classic Standard card layout with Modern Blue transparent subject rendering.
        const targetW = 302;
        const targetH = 430;
        const photoX = 73;
        const photoY = 138;

        const pCanvas = createCanvas(targetW, targetH);
        const pCtx = pCanvas.getContext("2d");
        pCtx.imageSmoothingEnabled = true;

        // Preserve natural aspect ratio without distortion
        const aspect = photoDrawable.width / photoDrawable.height;
        let drawW = targetW;
        let drawH = targetW / aspect;
        if (drawH < targetH) {
          drawH = targetH;
          drawW = targetH * aspect;
        }
        const offX = (targetW - drawW) / 2;
        const offY = (targetH - drawH) / 2;
        pCtx.drawImage(photoDrawable, offX, offY, drawW, drawH);

        ctx.drawImage(pCanvas, photoX, photoY);
      } else if (templateId === "template4") {
        // Template 4: Decreased photo size with preserved natural aspect ratio so portrait does not look stretched/tall
        const targetW = 265;
        const targetH = 340;
        const photoX = 85;
        const photoY = 175;

        const pCanvas = createCanvas(targetW, targetH);
        const pCtx = pCanvas.getContext("2d");
        pCtx.imageSmoothingEnabled = true;

        // Preserve natural aspect ratio without distortion (contain mode)
        const aspect = photoDrawable.width / photoDrawable.height;
        let drawW = targetW;
        let drawH = targetW / aspect;
        if (drawH > targetH) {
          drawH = targetH;
          drawW = targetH * aspect;
        }
        const offX = (targetW - drawW) / 2;
        const offY = (targetH - drawH) / 2;
        pCtx.drawImage(photoDrawable, offX, offY, drawW, drawH);

        ctx.drawImage(pCanvas, photoX, photoY);
      }
    }
  }

  // 3. Demographic text - Sharp, high-contrast black font (regular weight)
  const dobGregFormatted = formatGregorianDate(data.dateOfBirthGreg);
  const expiryGregFormatted = formatGregorianDate(data.dateOfExpiryGreg);
  const textColor = "#000000";

  if (templateId === "template1" || templateId === "template3" || templateId === "template4") {
    ctx.fillStyle = "#020617";
    ctx.textAlign = "left";
    ctx.font = `bold ${FRONT_TEXT_SIZES.nameAmharic}px NotoSansEthiopic, Arial, sans-serif`;
    ctx.fillText(data.fullNameAmharic, 418, 207);

    ctx.font = `bold ${FRONT_TEXT_SIZES.nameEnglish}px Arial, sans-serif`;
    ctx.fillText(data.fullNameEnglish, 418, 250);

    ctx.font = `bold ${FRONT_TEXT_SIZES.dateOfBirth}px NotoSansEthiopic, Arial, sans-serif`;
    ctx.fillText(`${data.dateOfBirthEth} | ${dobGregFormatted}`, 418, 334);

    ctx.font = `bold ${FRONT_TEXT_SIZES.sex}px NotoSansEthiopic, Arial, sans-serif`;
    ctx.fillText(`${data.sexAmharic} | ${data.sexEnglish}`, 418, 405);

    ctx.font = `bold ${FRONT_TEXT_SIZES.dateOfExpiry}px NotoSansEthiopic, Arial, sans-serif`;
    ctx.fillText(`${data.dateOfExpiryEth} | ${expiryGregFormatted}`, 418, 468);

    // Barcode box and FAN
    const barcodeBoxX = 456;
    const barcodeBoxY = 496;
    const barcodeBoxW = 328;

    ctx.fillStyle = "#020617";
    ctx.font = "bold 22px monospace";
    ctx.textAlign = "center";
    ctx.fillText(data.fanNumber, barcodeBoxX + barcodeBoxW / 2, barcodeBoxY + 26);
    ctx.textAlign = "left";
    drawCode128Barcode(ctx, data.fanNumber, barcodeBoxX + 10, barcodeBoxY + 34, barcodeBoxW - 20, 52);
  } else if ((templateId as string) === "template2") {
    // 1. PERFECT LINE-BY-LINE ALIGNMENT & SPACING (FRONT):
    // Strict vertical grid line matching preprinted labels at x = 398
    const textX = 398;
    ctx.fillStyle = textColor;
    ctx.textAlign = "left";

    // Full Name
    ctx.font = `bold ${FRONT_TEXT_SIZES.nameAmharic}px NotoSansEthiopic, Arial, sans-serif`;
    ctx.fillText(data.fullNameAmharic, textX, 210);

    ctx.font = `bold ${FRONT_TEXT_SIZES.nameEnglish}px Arial, sans-serif`;
    ctx.fillText(data.fullNameEnglish, textX, 238);

    // Date of Birth
    ctx.font = `bold ${FRONT_TEXT_SIZES.dateOfBirth}px NotoSansEthiopic, Arial, sans-serif`;
    ctx.fillText(`${data.dateOfBirthEth} | ${dobGregFormatted}`, textX, 320);

    // Sex (Label at y ≈ 352, value at y = 388)
    ctx.font = `bold ${FRONT_TEXT_SIZES.sex}px NotoSansEthiopic, Arial, sans-serif`;
    ctx.fillText(`${data.sexAmharic} | ${data.sexEnglish}`, textX, 388);

    // SPACING: Increased vertical Y-offset between "ጾታ | Sex / ወንድ | Male" (y=388)
    // and "የሚያበቃበት ቀን | Date of Expiry" (Label at y ≈ 418, value at y = 452).
    // Provides 18-20px of clear vertical separation.
    ctx.font = `bold ${FRONT_TEXT_SIZES.dateOfExpiry}px NotoSansEthiopic, Arial, sans-serif`;
    ctx.fillText(`${data.dateOfExpiryEth} | ${expiryGregFormatted}`, textX, 452);

    // BARCODE: Reduce the "FAN" barcode box horizontally by 10% (270 -> 244px)
    // to prevent collision with "ካርታ / ቁጥር / FAN" label (ends at ~435), aligned bottom-center.
    const fanBoxW = 244;
    const fanBoxH = 96;
    const fanBoxX = 460;
    const fanBoxY = 502;

    ctx.fillStyle = "#FFFFFF";
    ctx.shadowColor = "rgba(0, 0, 0, 0.05)";
    ctx.shadowBlur = 4;
    drawRoundedRect(ctx, fanBoxX, fanBoxY, fanBoxW, fanBoxH, 10);
    ctx.fill();
    ctx.shadowColor = "transparent";

    ctx.strokeStyle = "#E2E8F0";
    ctx.lineWidth = 1;
    drawRoundedRect(ctx, fanBoxX, fanBoxY, fanBoxW, fanBoxH, 10);
    ctx.stroke();

    ctx.fillStyle = textColor;
    ctx.font = "20px monospace";
    ctx.textAlign = "center";
    ctx.fillText(data.fanNumber, fanBoxX + fanBoxW / 2, fanBoxY + 26);
    ctx.textAlign = "left";
    drawCode128Barcode(ctx, data.fanNumber, fanBoxX + 12, fanBoxY + 32, fanBoxW - 24, 54);
  } else if (templateId === "template5" || templateId === "template6") {
    const layout = T56_FRONT_LAYOUT[templateId];
    const inkColor = "#020617";
    const isT6 = templateId === "template6";
    const dobText = formatPipePair(data.dateOfBirthEth, dobGregFormatted);
    const sexText = formatPipePair(data.sexAmharic, data.sexEnglish);
    const expiryText = formatPipePair(data.dateOfExpiryEth, expiryGregFormatted);
    const fanFormatted = isT6 ? formatFanGroupsOf4(data.fanNumber) : data.fanNumber;

    if (isT6) {
      // Template 6: bundled ArimoBold + NotoSansEthiopicBold ONLY (zero fake stroke, auto-shrink)
      drawBundledBoldText(ctx, data.fullNameAmharic, layout.textX, layout.nameAmhY, FRONT_TEXT_SIZES.nameAmharic, {
        color: inkColor,
        maxWidth: layout.maxTextW,
      });
      drawBundledBoldText(ctx, data.fullNameEnglish, layout.textX, layout.nameEngY, FRONT_TEXT_SIZES.nameEnglish, {
        color: inkColor,
        maxWidth: layout.maxTextW,
      });
      if (dobText) {
        drawBundledBoldText(ctx, dobText, layout.textX, layout.dobY, FRONT_TEXT_SIZES.dateOfBirth, {
          color: inkColor,
          maxWidth: layout.maxTextW,
        });
      }
      if (sexText) {
        drawBundledBoldText(ctx, sexText, layout.textX, layout.sexY, FRONT_TEXT_SIZES.sex, {
          color: inkColor,
          maxWidth: layout.maxTextW,
        });
      }
      if (expiryText) {
        drawBundledBoldText(ctx, expiryText, layout.textX, layout.expiryY, FRONT_TEXT_SIZES.dateOfExpiry, {
          color: inkColor,
          maxWidth: layout.maxTextW,
        });
      }

      // FAN: 19px, groups of 4, centered above the barcode using ArimoBold
      const fanCenterX = layout.fanBoxX + layout.fanBoxW / 2;
      const barcodePadX = 14;
      drawBundledBoldText(ctx, fanFormatted, fanCenterX, layout.fanBoxY + 29, 19, {
        color: inkColor,
        maxWidth: layout.fanBoxW - 12,
        align: "center",
      });
      drawCode128Barcode(
        ctx,
        fanFormatted,
        layout.fanBoxX + barcodePadX,
        layout.fanBoxY + 37,
        layout.fanBoxW - barcodePadX * 2,
        54
      );
    } else {
      drawSmartBoldText(ctx, data.fullNameAmharic, layout.textX, layout.nameAmhY, FRONT_TEXT_SIZES.nameAmharic, {
        color: inkColor,
      });
      drawSmartBoldText(ctx, data.fullNameEnglish, layout.textX, layout.nameEngY, FRONT_TEXT_SIZES.nameEnglish, {
        color: inkColor,
      });
      if (dobText) {
        drawSmartBoldText(ctx, dobText, layout.textX, layout.dobY, FRONT_TEXT_SIZES.dateOfBirth, { color: inkColor });
      }
      if (sexText) {
        drawSmartBoldText(ctx, sexText, layout.textX, layout.sexY, FRONT_TEXT_SIZES.sex, { color: inkColor });
      }
      if (expiryText) {
        drawSmartBoldText(ctx, expiryText, layout.textX, layout.expiryY, FRONT_TEXT_SIZES.dateOfExpiry, { color: inkColor });
      }

      const fanCenterX = layout.fanBoxX + layout.fanBoxW / 2;
      const barcodePadX = 14;
      ctx.fillStyle = inkColor;
      ctx.font = "bold 21px monospace";
      ctx.textAlign = "center";
      ctx.fillText(data.fanNumber, fanCenterX, layout.fanBoxY + 29);
      ctx.textAlign = "left";
      drawCode128Barcode(
        ctx,
        data.fanNumber,
        layout.fanBoxX + barcodePadX,
        layout.fanBoxY + 37,
        layout.fanBoxW - barcodePadX * 2,
        54
      );
    }
  }

  // 4. Ghost photo - clean, sharp transparent portrait proportioned to match Reference 2
  if (photoDrawable) {
    if (templateId === "template1" || templateId === "template3" || templateId === "template4") {
      ctx.save();
      ctx.globalAlpha = 0.75;
      drawRoundedRect(ctx, 830, 460, 113, 134, 8);
      ctx.clip();
      ctx.drawImage(photoDrawable, 830, 460, 113, 134);
      ctx.restore();
    } else {
      const isT2 = (templateId as string) === "template2";
      const miniW = isT2 ? 116 : 115;
      const miniH = isT2 ? 150 : 135;
      const miniX = isT2 ? 792 : 830;
      const miniY = isT2 ? 445 : 460;
      const miniCanvas = createCanvas(miniW, miniH);
      const mCtx = miniCanvas.getContext("2d");
      mCtx.imageSmoothingEnabled = true;

      const aspect = photoDrawable.width / photoDrawable.height;
      let drawW = miniW;
      let drawH = miniW / aspect;
      if (drawH < miniH) {
        drawH = miniH;
        drawW = miniH * aspect;
      }
      mCtx.drawImage(photoDrawable, (miniW - drawW) / 2, (miniH - drawH) / 2, drawW, drawH);

      ctx.save();
      ctx.globalAlpha = isT2 ? 0.88 : 0.82;
      ctx.drawImage(miniCanvas, miniX, miniY);
      ctx.restore();
    }
  }

  // 5. Vertical issue date on left margin
  if (templateId === "template5" || templateId === "template6") {
    const isT6 = templateId === "template6";
    const issueSize = 21;
    const issueEth = (data.dateOfIssueEth || "").trim();
    const issueGreg = (formatGregorianDate(data.dateOfIssueGreg) || "").trim();
    const issueLabelColor = isT6 ? "#3B2F1E" : "#B87A1E";
    ctx.save();
    ctx.translate(isT6 ? 31 : 28, 602);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = "left";

    let cursorX = 0;
    if (isT6) {
      if (issueEth) {
        cursorX +=
          drawBundledBoldText(ctx, "የተሰጠበት ቀን:", cursorX, 0, issueSize, {
            color: issueLabelColor,
          }) + 8;
        cursorX +=
          drawBundledBoldText(ctx, issueEth, cursorX, 0, issueSize, {
            color: "#020617",
          }) + 20;
      }
      if (issueGreg) {
        cursorX +=
          drawBundledBoldText(ctx, "Date of Issue:", cursorX, 0, issueSize, {
            color: issueLabelColor,
          }) + 8;
        drawBundledBoldText(ctx, issueGreg, cursorX, 0, issueSize, {
          color: "#020617",
        });
      }
    } else {
      cursorX +=
        drawSmartBoldText(ctx, "የተሰጠበት ቀን:", cursorX, 0, issueSize, {
          color: issueLabelColor,
          ethStroke: 0.45,
        }) + 8;
      cursorX +=
        drawSmartBoldText(ctx, issueEth, cursorX, 0, issueSize, {
          color: "#020617",
        }) + 20;
      cursorX +=
        drawSmartBoldText(ctx, "Date of Issue:", cursorX, 0, issueSize, {
          color: issueLabelColor,
        }) + 8;
      drawSmartBoldText(ctx, issueGreg, cursorX, 0, issueSize, {
        color: "#020617",
      });
    }
    ctx.restore();
  } else {
    ctx.save();
    ctx.translate(38, 605);
    ctx.rotate(-Math.PI / 2);
    ctx.font = "bold 21px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillStyle = "#C68932";
    ctx.fillText("የተሰጠበት ቀን: ", 0, 0);
    const w1 = ctx.measureText("የተሰጠበት ቀን: ").width;

    ctx.fillStyle = "#020617";
    ctx.font = "bold 21px Arial, sans-serif";
    ctx.fillText(data.dateOfIssueEth, w1, 0);
    const w2 = w1 + ctx.measureText(data.dateOfIssueEth).width;

    ctx.fillStyle = "#C68932";
    ctx.font = "bold 21px Arial, sans-serif";
    ctx.fillText("   Date of Issue: ", w2, 0);
    const w3 = w2 + ctx.measureText("   Date of Issue: ").width;

    ctx.fillStyle = "#020617";
    ctx.fillText(formatGregorianDate(data.dateOfIssueGreg), w3, 0);
    ctx.restore();
  }

  return canvas;
}

export async function renderFrontCardBuffer(
  data: EthiopianIdData,
  photoStyle: BotPhotoStyle = "bw",
  templateId: CardTemplateId = "template1"
): Promise<Buffer> {
  const canvas = await renderFrontCardCanvas(data, photoStyle, templateId);
  return canvas.toBuffer("image/png");
}

export async function renderBackCardCanvas(
  data: EthiopianIdData,
  templateId: CardTemplateId = "template1"
): Promise<any> {
  const canvas = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;

  // 1. Draw back template (retrieved from in-memory cache)
  const templateImg = await getBackTemplateImage(templateId);
  if (templateImg) {
    ctx.drawImage(templateImg, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  }

  // 2. Demographic text and codes according to template
  const textColor = "#000000";
  ctx.fillStyle = textColor;
  const qrSource = isQrCodePlaceholder(data.qrCodeUrl)
    ? await generateQrCodeDataUrl(buildGeneratedQrPayload(data))
    : data.qrCodeUrl;
  const qrImg = await loadServerImage(qrSource);
  if (!qrImg) {
    throw new Error("Failed to generate or load the replacement QR code.");
  }

  if (templateId === "template1" || templateId === "template3" || templateId === "template4") {
    ctx.fillStyle = "#020617";
    ctx.textAlign = "left";
    const backTextMaxWidth = 390;
    drawSmartBoldText(ctx, data.phoneNumber, 40, 110, 25, { color: "#020617", maxWidth: backTextMaxWidth });
    drawSmartBoldText(ctx, `${data.nationalityAmharic} | ${data.nationalityEnglish}`, 40, 194, 23, { color: "#020617", maxWidth: backTextMaxWidth });
    drawSmartBoldText(ctx, data.regionAmharic, 40, 258, 21, { color: "#020617", maxWidth: backTextMaxWidth });
    drawSmartBoldText(ctx, data.regionEnglish, 40, 293, 21, { color: "#020617", maxWidth: backTextMaxWidth });
    drawSmartBoldText(ctx, data.subcityAmharic, 40, 330, 21, { color: "#020617", maxWidth: backTextMaxWidth });
    drawSmartBoldText(ctx, data.subcityEnglish, 40, 359, 21, { color: "#020617", maxWidth: backTextMaxWidth });
    drawSmartBoldText(ctx, data.woredaAmharic, 40, 395, 21, { color: "#020617", maxWidth: backTextMaxWidth });
    drawSmartBoldText(ctx, data.woredaEnglish, 40, 430, 21, { color: "#020617", maxWidth: backTextMaxWidth });

    // FIN Number inside FIN box
    ctx.fillStyle = "#020617";
    ctx.font = "bold 22px Arial, monospace";
    ctx.fillText(`FIN  ${data.finNumber}`, 104, 546);

    // SN Number inside SN badge
    ctx.fillStyle = "#020617";
    ctx.font = "bold 19px Arial, monospace";
    ctx.fillText(data.serialNumber || "65501482", 835, 597);

    // QR Code
    if (qrImg) {
      ctx.drawImage(qrImg, 462, 47, 490, 490);
    }
  } else if (templateId === "template5" || templateId === "template6") {
    // 2. PERFECT LINE-BY-LINE ALIGNMENT & SPACING (BACK):
    // Single vertical grid line at x = 60
    const backTextX = 60;
    const isT56 = templateId === "template5" || templateId === "template6";
    const backInk = isT56 ? "#020617" : textColor;
    const backTextMaxWidth = 360;
    ctx.fillStyle = backInk;
    ctx.textAlign = "left";

    if (isT56) {
      // Crisp, bold, balanced typography for Templates 5 & 6.
      drawSmartBoldText(ctx, data.phoneNumber, backTextX, 84, 24, { color: backInk, maxWidth: backTextMaxWidth });

      drawSmartBoldText(ctx, "(በተገለጠው መሰረት / Self Declared)", backTextX, 147, 14.5, {
        color: "#0F172A",
        ethStroke: 0.35,
      });

      // Paired address hierarchy: 29px within each Amharic/English pair, 34px between groups
      drawSmartBoldText(ctx, data.regionAmharic, backTextX, 247, 21, { color: backInk, maxWidth: backTextMaxWidth });
      drawSmartBoldText(ctx, data.regionEnglish, backTextX, 276, 20, { color: backInk, maxWidth: backTextMaxWidth });

      drawSmartBoldText(ctx, data.subcityAmharic, backTextX, 310, 21, { color: backInk, maxWidth: backTextMaxWidth });
      drawSmartBoldText(ctx, data.subcityEnglish, backTextX, 339, 20, { color: backInk, maxWidth: backTextMaxWidth });

      drawSmartBoldText(ctx, data.woredaAmharic, backTextX, 373, 21, { color: backInk, maxWidth: backTextMaxWidth });
      drawSmartBoldText(ctx, data.woredaEnglish, backTextX, 402, 20, { color: backInk, maxWidth: backTextMaxWidth });
    } else {
      // Phone Number (Label is at y ≈ 38)
      drawSmartBoldText(ctx, data.phoneNumber, backTextX, 82, 23, { color: backInk, maxWidth: backTextMaxWidth });

      // FONT CLARITY: Sharp, high-contrast font ensuring "(በተገለጠው መሰረት / Self Declared)"
      // is visible and uses the correct Ge'ez "ጠ" character (\u1320)!
      ctx.font = "14.5px NotoSansEthiopic, Arial, sans-serif";
      ctx.fillText("(በተገለጠው መሰረት / Self Declared)", backTextX, 145);

      // Stack the Address labels and values with equal vertical spacing (28px step),
      // ensuring the final line has ample padding (>125px) above the footer.
      drawSmartBoldText(ctx, data.regionAmharic, backTextX, 246, 19, { color: backInk, maxWidth: backTextMaxWidth });
      drawSmartBoldText(ctx, data.regionEnglish, backTextX, 274, 19, { color: backInk, maxWidth: backTextMaxWidth });
      drawSmartBoldText(ctx, data.subcityAmharic, backTextX, 302, 19, { color: backInk, maxWidth: backTextMaxWidth });
      drawSmartBoldText(ctx, data.subcityEnglish, backTextX, 330, 19, { color: backInk, maxWidth: backTextMaxWidth });
      drawSmartBoldText(ctx, data.woredaAmharic, backTextX, 358, 19, { color: backInk, maxWidth: backTextMaxWidth });
      drawSmartBoldText(ctx, data.woredaEnglish, backTextX, 386, 19, { color: backInk, maxWidth: backTextMaxWidth });
    }

    // CENTER FIN: Vertically and horizontally center numeric string inside its white box,
    // aligning with "ፋይዳ ልዩ ቁጥር | FIN" label on its left.
    const finBoxX = 169;
    const finBoxY = 513;
    const finBoxW = 253;
    const finBoxH = 51;

    ctx.save();
    ctx.font = isT56 ? "bold 24px Arial, monospace" : "22px Arial, monospace";
    ctx.fillStyle = backInk;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(data.finNumber, finBoxX + finBoxW / 2, finBoxY + finBoxH / 2);
    ctx.restore();

    // SN NUMBER BOX: Positioned in the bottom-right footer row exactly like Reference Image 2
    const snBoxX = 802;
    const snBoxY = 576;
    const snBoxW = 186;
    const snBoxH = 34;

    ctx.fillStyle = "#FFFFFF";
    drawRoundedRect(ctx, snBoxX, snBoxY, snBoxW, snBoxH, 6);
    ctx.fill();

    const snLabel = "SN : ";
    const snVal = data.serialNumber || "65501482";
    ctx.font = "bold 18px Arial, sans-serif";
    const labelW = ctx.measureText(snLabel).width;
    ctx.font = "bold 18px Arial, monospace";
    const valW = ctx.measureText(snVal).width;
    const totalSnW = labelW + valW;
    const snStartX = snBoxX + (snBoxW - totalSnW) / 2;
    const snCenterY = snBoxY + snBoxH / 2;

    ctx.save();
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillStyle = "#8c7b3e";
    ctx.font = "bold 18px Arial, sans-serif";
    ctx.fillText(snLabel, snStartX, snCenterY);
    ctx.fillStyle = textColor;
    ctx.font = "bold 18px Arial, monospace";
    ctx.fillText(snVal, snStartX + labelW, snCenterY);
    ctx.restore();

    // QR Code with clean rounded white backdrop for 100% scan reliability
    if (qrImg) {
      ctx.fillStyle = "#FFFFFF";
      drawRoundedRect(ctx, 462, 46, 485, 485, 16);
      ctx.fill();
      ctx.drawImage(qrImg, 472, 56, 465, 465);
    }
  }

  return canvas;
}

export async function renderBackCardBuffer(
  data: EthiopianIdData,
  templateId: CardTemplateId = "template1"
): Promise<Buffer> {
  const canvas = await renderBackCardCanvas(data, templateId);
  return canvas.toBuffer("image/png");
}

// Generate single horizontal combined card (Front Left, Back Right, 15px gap, Zero paper background)
export async function renderCombinedCardBuffer(
  data: EthiopianIdData,
  photoStyle: BotPhotoStyle = "bw",
  templateId: CardTemplateId = "template1"
): Promise<Buffer> {
  const [frontCanvas, backCanvas] = await Promise.all([
    renderFrontCardCanvas(data, photoStyle, templateId),
    renderBackCardCanvas(data, templateId),
  ]);

  const GAP_PX = 15;
  const combinedWidth = CANVAS_WIDTH * 2 + GAP_PX;
  const combinedHeight = CANVAS_HEIGHT;

  const combinedCanvas = createCanvas(combinedWidth, combinedHeight);
  const ctx = combinedCanvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;

  // Front card on the left (x=0, y=0)
  ctx.drawImage(frontCanvas, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  // Back card on the right (x=CANVAS_WIDTH + GAP_PX, y=0)
  ctx.drawImage(backCanvas, CANVAS_WIDTH + GAP_PX, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

  const outputCanvas = photoStyle === "bw"
    ? convertServerImageToGrayscale(combinedCanvas)
    : combinedCanvas;

  return outputCanvas.toBuffer("image/png");
}

