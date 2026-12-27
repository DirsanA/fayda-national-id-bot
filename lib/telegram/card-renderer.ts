import path from "path";
import fs from "fs";
import { createCanvas, loadImage, GlobalFonts, Image } from "@napi-rs/canvas";
import type { EthiopianIdData } from "@/types/id-card";
import { formatGregorianDate } from "@/lib/pdf/generate-landscape";

// Ensure required bold fonts are bundled and registered in @napi-rs/canvas.
// Fail clearly if either required font file is missing — no serif/system fallback.
const FRONT_LATIN_FONT_FAMILY = "ArimoBold";
const FRONT_ETHIOPIC_FONT_FAMILY = "NotoSansEthiopicBold";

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
  } = {}
): number {
  if (!text) return 0;
  const {
    color = "#020617",
    ethStroke = Math.max(0.4, Number((size * 0.025).toFixed(2))),
    latinStroke = 0,
    latinFont = "Arial, sans-serif",
    align = "left",
  } = options;

  const segments = text.split(ETHIOPIC_RUN_RE).filter((s) => s.length > 0);
  const measureSegment = (seg: string) => {
    const isEth = /[\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF]/.test(seg);
    ctx.font = isEth
      ? `bold ${size}px NotoSansEthiopic, ${latinFont}`
      : `bold ${size}px ${latinFont}`;
    return { seg, isEth, width: ctx.measureText(seg).width };
  };

  ctx.save();
  ctx.textAlign = "left";
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;

  const measured = segments.map(measureSegment);
  const totalWidth = measured.reduce((sum, m) => sum + m.width, 0);
  let currX = align === "center" ? x - totalWidth / 2 : align === "right" ? x - totalWidth : x;

  for (const m of measured) {
    ctx.font = m.isEth
      ? `bold ${size}px NotoSansEthiopic, ${latinFont}`
      : `bold ${size}px ${latinFont}`;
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
function isolateSubjectClean(srcCanvas: any) {
  const w = srcCanvas.width;
  const h = srcCanvas.height;
  if (w < 8 || h < 8) return srcCanvas;

  const ctx = srcCanvas.getContext("2d");
  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;

  // 1. If image already has transparent background in corners, preserve it
  let transparentCorners = 0;
  const cornerChecks = [
    [0, 0], [w - 1, 0], [0, Math.min(5, h - 1)], [w - 1, Math.min(5, h - 1)],
    [Math.floor(w * 0.1), 0], [Math.floor(w * 0.9), 0],
  ];
  for (const [cx, cy] of cornerChecks) {
    if (data[(cy * w + cx) * 4 + 3] < 50) transparentCorners++;
  }
  if (transparentCorners >= 3) {
    return srcCanvas;
  }

  // 2. Robust median sampling along the top edge and upper-left / upper-right borders
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const sampleBandX = Math.max(3, Math.floor(w * 0.08));
  const sampleBandY = Math.max(3, Math.floor(h * 0.06));
  const sideMaxY = Math.floor(h * 0.88);
  const stride = Math.max(1, Math.floor(Math.min(w, h) / 140));

  for (let y = 0; y < sampleBandY; y += stride) {
    for (let x = 0; x < w; x += stride) {
      const idx = (y * w + x) * 4;
      rs.push(data[idx]); gs.push(data[idx + 1]); bs.push(data[idx + 2]);
    }
  }
  for (let y = sampleBandY; y < sideMaxY; y += stride) {
    for (let x = 0; x < sampleBandX; x += stride) {
      const idxL = (y * w + x) * 4;
      rs.push(data[idxL]); gs.push(data[idxL + 1]); bs.push(data[idxL + 2]);
      const idxR = (y * w + (w - 1 - x)) * 4;
      rs.push(data[idxR]); gs.push(data[idxR + 1]); bs.push(data[idxR + 2]);
    }
  }

  const median = (arr: number[]) => {
    const sorted = arr.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 255;
  };
  const bgR = median(rs);
  const bgG = median(gs);
  const bgB = median(bs);
  const bgLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;

  // Weighted perceptual color distance (emphasizes green/luminance & chroma)
  const colorDist = (r: number, g: number, b: number, r2: number, g2: number, b2: number) => {
    const dr = r - r2;
    const dg = g - g2;
    const db = b - b2;
    const rMean = (r + r2) * 0.5;
    return Math.sqrt(
      (2 + rMean / 256) * dr * dr +
      4 * dg * dg +
      (2 + (255 - rMean) / 256) * db * db
    );
  };

  // Compute robust background variance (MAD) from the perimeter samples
  const sampleDists: number[] = [];
  for (let i = 0; i < rs.length; i++) {
    sampleDists.push(colorDist(rs[i], gs[i], bs[i], bgR, bgG, bgB));
  }
  const mad = median(sampleDists);

  // Adaptive thresholds: handle clean studio solids and soft lighting gradients
  const bgDistThresh = Math.max(85, Math.min(200, mad * 3.8 + 78));
  const bgStepThresh = Math.max(24, Math.min(52, mad * 1.4 + 22));

  // Protect skin tones (only when meaningfully different from the backdrop)
  const isLikelyForeground = (r: number, g: number, b: number, dBg: number) => {
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    // Strong luminance contrast against a light background (dark hair / dark clothes)
    if (bgLum > 165 && lum < Math.min(95, bgLum - 85)) return true;
    // YCbCr skin-tone check gated by chroma difference from bg
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    if (dBg > 58 && cb >= 76 && cb <= 128 && cr >= 133 && cr <= 176 && lum > 35 && lum < 235) {
      return true;
    }
    return false;
  };

  // Check if pixel is neutral-light enough to handle bright center studio glow on white/light-gray backdrops
  const bgIsLightNeutral =
    bgLum >= 175 && Math.max(bgR, bgG, bgB) - Math.min(bgR, bgG, bgB) <= 36;
  const matchesBgColor = (r: number, g: number, b: number, dBg: number) => {
    if (dBg <= bgDistThresh) return true;
    if (bgIsLightNeutral) {
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      // Bright neutral studio-lit center of a light backdrop
      if (lum >= bgLum - 12 && sat <= 24) return true;
    }
    return false;
  };

  // 3. BFS flood-fill across FULL HEIGHT (y = 0 .. h - 1) from top, left, and right edges
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let qHead = 0;
  let qTail = 0;

  const trySeed = (p: number) => {
    if (visited[p]) return;
    const idx = p * 4;
    const r = data[idx], g = data[idx + 1], b = data[idx + 2];
    const dBg = colorDist(r, g, b, bgR, bgG, bgB);
    if (!isLikelyForeground(r, g, b, dBg) && matchesBgColor(r, g, b, dBg)) {
      visited[p] = 1;
      queue[qTail++] = p;
    }
  };

  for (let x = 0; x < w; x++) {
    trySeed(x); // Full top edge
  }
  for (let y = 1; y < h; y++) {
    trySeed(y * w);           // Full left edge (0..h-1)
    trySeed(y * w + (w - 1)); // Full right edge (0..h-1)
  }

  while (qHead < qTail) {
    const p = queue[qHead++];
    const px = p % w;
    const py = (p - px) / w;
    const pIdx = p * 4;
    const pr = data[pIdx], pg = data[pIdx + 1], pb = data[pIdx + 2];

    const checkNeighbor = (np: number) => {
      if (visited[np]) return;
      const nIdx = np * 4;
      const nr = data[nIdx], ng = data[nIdx + 1], nb = data[nIdx + 2];
      const dBg = colorDist(nr, ng, nb, bgR, bgG, bgB);
      if (isLikelyForeground(nr, ng, nb, dBg)) return;
      const dStep = colorDist(nr, ng, nb, pr, pg, pb);
      if (dStep <= bgStepThresh && matchesBgColor(nr, ng, nb, dBg)) {
        visited[np] = 1;
        queue[qTail++] = np;
      }
    };

    if (px > 0) checkNeighbor(p - 1);
    if (px < w - 1) checkNeighbor(p + 1);
    if (py > 0) checkNeighbor(p - w);
    if (py < h - 1) checkNeighbor(p + w);
  }

  // 4. Hard-clear connected background pixels, then apply 2px edge feathering + color despill
  const alpha = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) {
    alpha[p] = visited[p] ? 0 : 1;
  }

  // Find pixels within 2px of background for smooth anti-aliased edge
  const edgeDist = new Uint8Array(w * h); // 0 = bg, 1 = 1px inside fg, 2 = 2px inside fg, 3 = interior
  for (let p = 0; p < w * h; p++) {
    edgeDist[p] = visited[p] ? 0 : 3;
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (edgeDist[p] === 0) continue;
      const touchesBg =
        (x > 0 && visited[p - 1]) ||
        (x < w - 1 && visited[p + 1]) ||
        (y > 0 && visited[p - w]) ||
        (y < h - 1 && visited[p + w]);
      if (touchesBg) edgeDist[p] = 1;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (edgeDist[p] !== 3) continue;
      const touches1 =
        (x > 0 && edgeDist[p - 1] === 1) ||
        (x < w - 1 && edgeDist[p + 1] === 1) ||
        (y > 0 && edgeDist[p - w] === 1) ||
        (y < h - 1 && edgeDist[p + w] === 1);
      if (touches1) edgeDist[p] = 2;
    }
  }

  for (let p = 0; p < w * h; p++) {
    const idx = p * 4;
    if (visited[p]) {
      data[idx + 3] = 0;
      continue;
    }
    const ed = edgeDist[p];
    if (ed === 1 || ed === 2) {
      const dBg = colorDist(data[idx], data[idx + 1], data[idx + 2], bgR, bgG, bgB);
      const t = Math.max(0, Math.min(1, (dBg - 25) / 145));
      const a = ed === 1 ? Math.min(alpha[p], 0.35 + 0.65 * t) : Math.min(alpha[p], 0.72 + 0.28 * t);
      data[idx + 3] = Math.round(a * 255);

      // Background color decontamination (remove bright/colored fringe spill)
      if (a < 0.98 && a > 0.15) {
        data[idx] = Math.max(0, Math.min(255, Math.round((data[idx] - (1 - a) * bgR) / a)));
        data[idx + 1] = Math.max(0, Math.min(255, Math.round((data[idx + 1] - (1 - a) * bgG) / a)));
        data[idx + 2] = Math.max(0, Math.min(255, Math.round((data[idx + 2] - (1 - a) * bgB) / a)));
      }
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
  template2: {
    front: "front2.png",
    back: "back2.png",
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
    back: "back2.png",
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
  const ids: CardTemplateId[] = ["template1", "template2", "template3", "template4", "template5", "template6"];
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

export type BotPhotoStyle = "bw" | "color";

export async function renderFrontCardCanvas(
  data: EthiopianIdData,
  photoStyle: BotPhotoStyle = "bw",
  templateId: CardTemplateId = "template1"
): Promise<any> {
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
      } else if (templateId === "template2" || templateId === "template5" || templateId === "template6") {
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
    ctx.font = "bold 26px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillText(data.fullNameAmharic, 418, 207);

    ctx.font = "bold 24px Arial, sans-serif";
    ctx.fillText(data.fullNameEnglish, 418, 250);

    ctx.font = "bold 23px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillText(`${data.dateOfBirthEth} | ${dobGregFormatted}`, 418, 334);

    ctx.font = "bold 23px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillText(`${data.sexAmharic} | ${data.sexEnglish}`, 418, 405);

    ctx.font = "bold 23px NotoSansEthiopic, Arial, sans-serif";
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
  } else if (templateId === "template2") {
    // 1. PERFECT LINE-BY-LINE ALIGNMENT & SPACING (FRONT):
    // Strict vertical grid line matching preprinted labels at x = 398
    const textX = 398;
    ctx.fillStyle = textColor;
    ctx.textAlign = "left";

    // Full Name
    ctx.font = "22px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillText(data.fullNameAmharic, textX, 210);

    ctx.font = "20px Arial, sans-serif";
    ctx.fillText(data.fullNameEnglish, textX, 238);

    // Date of Birth
    ctx.font = "20px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillText(`${data.dateOfBirthEth} | ${dobGregFormatted}`, textX, 320);

    // Sex (Label at y ≈ 352, value at y = 388)
    ctx.font = "20px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillText(`${data.sexAmharic} | ${data.sexEnglish}`, textX, 388);

    // SPACING: Increased vertical Y-offset between "ጾታ | Sex / ወንድ | Male" (y=388)
    // and "የሚያበቃበት ቀን | Date of Expiry" (Label at y ≈ 418, value at y = 452).
    // Provides 18-20px of clear vertical separation.
    ctx.font = "20px NotoSansEthiopic, Arial, sans-serif";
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
      drawBundledBoldText(ctx, data.fullNameAmharic, layout.textX, layout.nameAmhY, 23, {
        color: inkColor,
        maxWidth: layout.maxTextW,
      });
      drawBundledBoldText(ctx, data.fullNameEnglish, layout.textX, layout.nameEngY, 22, {
        color: inkColor,
        maxWidth: layout.maxTextW,
      });
      if (dobText) {
        drawBundledBoldText(ctx, dobText, layout.textX, layout.dobY, 21, {
          color: inkColor,
          maxWidth: layout.maxTextW,
        });
      }
      if (sexText) {
        drawBundledBoldText(ctx, sexText, layout.textX, layout.sexY, 21, {
          color: inkColor,
          maxWidth: layout.maxTextW,
        });
      }
      if (expiryText) {
        drawBundledBoldText(ctx, expiryText, layout.textX, layout.expiryY, 21, {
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
      drawSmartBoldText(ctx, data.fullNameAmharic, layout.textX, layout.nameAmhY, 24, {
        color: inkColor,
      });
      drawSmartBoldText(ctx, data.fullNameEnglish, layout.textX, layout.nameEngY, 22, {
        color: inkColor,
      });
      if (dobText) {
        drawSmartBoldText(ctx, dobText, layout.textX, layout.dobY, 21, { color: inkColor });
      }
      if (sexText) {
        drawSmartBoldText(ctx, sexText, layout.textX, layout.sexY, 21, { color: inkColor });
      }
      if (expiryText) {
        drawSmartBoldText(ctx, expiryText, layout.textX, layout.expiryY, 21, { color: inkColor });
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
      const isT2 = templateId === "template2";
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
    const issueSize = isT6 ? 15 : 14;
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
    ctx.font = "bold 14px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillStyle = "#C68932";
    ctx.fillText("የተሰጠበት ቀን: ", 0, 0);
    const w1 = ctx.measureText("የተሰጠበት ቀን: ").width;

    ctx.fillStyle = "#020617";
    ctx.font = "bold 14px Arial, sans-serif";
    ctx.fillText(data.dateOfIssueEth, w1, 0);
    const w2 = w1 + ctx.measureText(data.dateOfIssueEth).width;

    ctx.fillStyle = "#C68932";
    ctx.font = "bold 14px Arial, sans-serif";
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
  const qrSource = data.qrCodeUrl || "/assets/target-qr.png";
  const qrImg = await loadServerImage(qrSource);

  if (templateId === "template1" || templateId === "template3" || templateId === "template4") {
    ctx.fillStyle = "#020617";
    ctx.textAlign = "left";
    ctx.font = "bold 25px Arial, sans-serif";
    ctx.fillText(data.phoneNumber, 40, 110);

    ctx.font = "bold 23px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillText(`${data.nationalityAmharic} | ${data.nationalityEnglish}`, 40, 194);

    ctx.font = "bold 21px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillText(data.regionAmharic, 40, 258);
    ctx.font = "bold 21px Arial, sans-serif";
    ctx.fillText(data.regionEnglish, 40, 293);

    ctx.font = "bold 21px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillText(data.subcityAmharic, 40, 330);
    ctx.font = "bold 21px Arial, sans-serif";
    ctx.fillText(data.subcityEnglish, 40, 359);

    ctx.font = "bold 21px NotoSansEthiopic, Arial, sans-serif";
    ctx.fillText(data.woredaAmharic, 40, 395);
    ctx.font = "bold 21px Arial, sans-serif";
    ctx.fillText(data.woredaEnglish, 40, 430);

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
  } else if (templateId === "template2" || templateId === "template5" || templateId === "template6") {
    // 2. PERFECT LINE-BY-LINE ALIGNMENT & SPACING (BACK):
    // Single vertical grid line at x = 60
    const backTextX = 60;
    const isT56 = templateId === "template5" || templateId === "template6";
    const backInk = isT56 ? "#020617" : textColor;
    ctx.fillStyle = backInk;
    ctx.textAlign = "left";

    if (isT56) {
      // Crisp, bold, balanced typography for Templates 5 & 6 shared back2.png
      drawSmartBoldText(ctx, data.phoneNumber, backTextX, 84, 24, { color: backInk });

      drawSmartBoldText(ctx, "(በተገለጠው መሰረት / Self Declared)", backTextX, 147, 14.5, {
        color: "#0F172A",
        ethStroke: 0.35,
      });

      // Paired address hierarchy: 29px within each Amharic/English pair, 34px between groups
      drawSmartBoldText(ctx, data.regionAmharic, backTextX, 247, 21, { color: backInk });
      drawSmartBoldText(ctx, data.regionEnglish, backTextX, 276, 20, { color: backInk });

      drawSmartBoldText(ctx, data.subcityAmharic, backTextX, 310, 21, { color: backInk });
      drawSmartBoldText(ctx, data.subcityEnglish, backTextX, 339, 20, { color: backInk });

      drawSmartBoldText(ctx, data.woredaAmharic, backTextX, 373, 21, { color: backInk });
      drawSmartBoldText(ctx, data.woredaEnglish, backTextX, 402, 20, { color: backInk });
    } else {
      // Phone Number (Label is at y ≈ 38)
      ctx.font = "23px Arial, sans-serif";
      ctx.fillText(data.phoneNumber, backTextX, 82);

      // FONT CLARITY: Sharp, high-contrast font ensuring "(በተገለጠው መሰረት / Self Declared)"
      // is visible and uses the correct Ge'ez "ጠ" character (\u1320)!
      ctx.font = "14.5px NotoSansEthiopic, Arial, sans-serif";
      ctx.fillText("(በተገለጠው መሰረት / Self Declared)", backTextX, 145);

      // Stack the Address labels and values with equal vertical spacing (28px step),
      // ensuring the final line has ample padding (>125px) above the footer.
      ctx.font = "19px NotoSansEthiopic, Arial, sans-serif";
      ctx.fillText(data.regionAmharic, backTextX, 246);
      ctx.font = "19px Arial, sans-serif";
      ctx.fillText(data.regionEnglish, backTextX, 274);

      ctx.font = "19px NotoSansEthiopic, Arial, sans-serif";
      ctx.fillText(data.subcityAmharic, backTextX, 302);
      ctx.font = "19px Arial, sans-serif";
      ctx.fillText(data.subcityEnglish, backTextX, 330);

      ctx.font = "19px NotoSansEthiopic, Arial, sans-serif";
      ctx.fillText(data.woredaAmharic, backTextX, 358);
      ctx.font = "19px Arial, sans-serif";
      ctx.fillText(data.woredaEnglish, backTextX, 386);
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

  return combinedCanvas.toBuffer("image/png");
}

