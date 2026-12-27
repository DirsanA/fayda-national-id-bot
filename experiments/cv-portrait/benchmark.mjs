import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { createCanvas, loadImage } from "@napi-rs/canvas";

const root = path.resolve("experiments/cv-portrait");
const categories = ["white", "colored", "indoor", "outdoor"];
const templates = {
  template2: { file: "front2.png", x: 72, y: 198, w: 282, h: 354, fit: "cover" },
  template3: { file: "image.png", x: 73, y: 138, w: 302, h: 430, fit: "cover" },
  template4: { file: "front4.png", x: 85, y: 175, w: 265, h: 340, fit: "contain" },
  template5: { file: "front5.png", x: 72, y: 198, w: 282, h: 354, fit: "cover" },
  template6: { file: "front6.png", x: 72, y: 198, w: 282, h: 354, fit: "cover" },
};

// This is a benchmark snapshot of production isolateSubjectClean. Do not edit
// production behavior through this copy; the two outputs are compared side by side.
function legacyCutout(canvas) {
  const { width: w, height: h } = canvas;
  const ctx = canvas.getContext("2d");
  const image = ctx.getImageData(0, 0, w, h);
  const d = image.data;
  let transparentCorners = 0;
  for (const [x, y] of [[0, 0], [w - 1, 0], [0, 5], [w - 1, 5], [Math.floor(w * 0.1), 0], [Math.floor(w * 0.9), 0]]) {
    if (d[(y * w + x) * 4 + 3] < 50) transparentCorners++;
  }
  if (transparentCorners >= 3) return canvas;
  let r = 0, g = 0, b = 0, count = 0;
  const sw = Math.max(4, Math.floor(w * 0.15)), sh = Math.max(4, Math.floor(h * 0.08));
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    for (const p of [(y * w + x) * 4, (y * w + (w - 1 - x)) * 4]) {
      r += d[p]; g += d[p + 1]; b += d[p + 2]; count++;
    }
  }
  r /= count; g /= count; b /= count;
  if ((r + g + b) / 3 < 80) return canvas;
  let sumSq = 0;
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    for (const p of [(y * w + x) * 4, (y * w + (w - 1 - x)) * 4]) {
      const e = Math.hypot(d[p] - r, d[p + 1] - g, d[p + 2] - b);
      sumSq += e * e;
    }
  }
  const threshold = Math.max(26, Math.min(54, Math.sqrt(sumSq / count) * 2.8 + 18));
  const solid = threshold * 0.72;
  const distance = (p) => Math.hypot(d[p] - r, d[p + 1] - g, d[p + 2] - b);
  const human = (p) => (d[p] < 75 && d[p + 1] < 75 && d[p + 2] < 75) || (d[p] > d[p + 2] + 28 && d[p] > 85 && d[p + 1] > 60);
  const seen = new Uint8Array(w * h), queue = new Int32Array(w * h);
  let head = 0, tail = 0;
  const maxY = Math.floor(h * 0.8);
  const seed = (p) => {
    const q = p * 4;
    if (!seen[p] && !human(q) && distance(q) < threshold) { seen[p] = 1; queue[tail++] = p; }
  };
  for (let x = 0; x < w; x++) seed(x);
  for (let y = 1; y < maxY; y++) { seed(y * w); seed(y * w + w - 1); }
  while (head < tail) {
    const p = queue[head++], x = p % w, y = Math.floor(p / w);
    if (y >= maxY) continue;
    for (const n of [x ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y ? p - w : -1, y + 1 < maxY ? p + w : -1]) {
      if (n < 0 || seen[n]) continue;
      const q = n * 4;
      if (!human(q) && distance(q) < threshold) { seen[n] = 1; queue[tail++] = n; }
    }
  }
  for (let p = 0; p < w * h; p++) if (seen[p]) {
    const q = p * 4, dist = distance(q);
    d[q + 3] = dist <= solid ? 0 : Math.round(Math.max(0, Math.min(255, (dist - solid) / (threshold - solid) * 255)));
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

function rgbToLab(r, g, b) {
  const linear = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  r = linear(r); g = linear(g); b = linear(b);
  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const y = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
  const z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883;
  const f = (v) => v > 0.0088564517 ? Math.cbrt(v) : 7.787037 * v + 16 / 116;
  const fx = f(x), fy = f(y), fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
function labToRgb([l, a, b]) {
  const fy = (l + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const inv = (v) => v ** 3 > 0.0088564517 ? v ** 3 : (v - 16 / 116) / 7.787037;
  const x = 0.95047 * inv(fx), y = inv(fy), z = 1.08883 * inv(fz);
  const linear = [3.2404542 * x - 1.5371385 * y - 0.4985314 * z, -0.969266 * x + 1.8760108 * y + 0.041556 * z, 0.0556434 * x - 0.2040259 * y + 1.0572252 * z];
  return linear.map((v) => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.max(0, v) ** (1 / 2.4) - 0.055)));
}
const labDistance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function edgeSamples(data, w, h) {
  const band = Math.max(1, Math.min(8, Math.round(Math.min(w, h) * 0.012)));
  const stride = Math.max(1, Math.floor(Math.min(w, h) / 700));
  const samples = [];
  const add = (x, y) => {
    const p = (y * w + x) * 4;
    if (data[p + 3] >= 220) samples.push(rgbToLab(data[p], data[p + 1], data[p + 2]));
  };
  for (let y = 0; y < h; y += stride) for (let t = 0; t < band; t++) { add(t, y); add(w - 1 - t, y); }
  for (let x = 0; x < w; x += stride) for (let t = 0; t < band; t++) { add(x, t); add(x, h - 1 - t); }
  return samples;
}

function makePalette(samples) {
  if (!samples.length) return [];
  const k = Math.min(5, Math.max(1, Math.round(Math.sqrt(samples.length / 180))));
  const centers = [samples[0].slice()];
  while (centers.length < k) {
    let farthest = samples[0], farthestDistance = -1;
    for (const sample of samples) {
      const nearest = Math.min(...centers.map((c) => labDistance(sample, c)));
      if (nearest > farthestDistance) { farthestDistance = nearest; farthest = sample; }
    }
    centers.push(farthest.slice());
  }
  const assignments = new Uint8Array(samples.length);
  for (let round = 0; round < 8; round++) {
    const sums = Array.from({ length: k }, () => [0, 0, 0, 0]);
    for (let i = 0; i < samples.length; i++) {
      let best = 0, dist = Infinity;
      for (let c = 0; c < k; c++) { const d = labDistance(samples[i], centers[c]); if (d < dist) { dist = d; best = c; } }
      assignments[i] = best;
      sums[best][0] += samples[i][0]; sums[best][1] += samples[i][1]; sums[best][2] += samples[i][2]; sums[best][3]++;
    }
    for (let c = 0; c < k; c++) if (sums[c][3]) centers[c] = sums[c].slice(0, 3).map((v) => v / sums[c][3]);
  }
  const counts = new Uint32Array(k);
  for (const a of assignments) counts[a]++;
  return centers.filter((_, i) => counts[i] >= Math.max(4, samples.length * 0.003));
}

function cvCutout(sourceCanvas) {
  const w = sourceCanvas.width, h = sourceCanvas.height, total = w * h;
  const ctx = sourceCanvas.getContext("2d");
  const image = ctx.getImageData(0, 0, w, h), pixels = image.data;
  const samples = edgeSamples(pixels, w, h);
  const palette = makePalette(samples);
  if (!palette.length) return { canvas: sourceCanvas, mask: null, threshold: 0 };
  const sampleDistances = samples.map((s) => Math.min(...palette.map((c) => labDistance(s, c)))).sort((a, b) => a - b);
  const median = sampleDistances[Math.floor(sampleDistances.length * 0.5)] || 0;
  const deviations = sampleDistances.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
  const mad = deviations[Math.floor(deviations.length * 0.5)] || 0;
  const threshold = Math.max(8, Math.min(24, median + 3.5 * mad + 5));
  const labs = new Float32Array(total * 3), distances = new Float32Array(total);
  for (let p = 0; p < total; p++) {
    const q = p * 4, lab = rgbToLab(pixels[q], pixels[q + 1], pixels[q + 2]);
    labs[p * 3] = lab[0]; labs[p * 3 + 1] = lab[1]; labs[p * 3 + 2] = lab[2];
    distances[p] = Math.min(...palette.map((c) => labDistance(lab, c)));
  }
  const background = new Uint8Array(total), queue = new Int32Array(total);
  let head = 0, tail = 0;
  const seed = (p) => { if (!background[p] && distances[p] <= threshold) { background[p] = 1; queue[tail++] = p; } };
  // Seed all image edges, not just the top/upper sides.
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { seed(y * w); seed(y * w + w - 1); }
  while (head < tail) {
    const p = queue[head++], x = p % w, y = Math.floor(p / w);
    const lab = [labs[p * 3], labs[p * 3 + 1], labs[p * 3 + 2]];
    for (const n of [x ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y ? p - w : -1, y < h - 1 ? p + w : -1]) {
      if (n < 0 || background[n] || distances[n] > threshold * 1.45) continue;
      const nl = [labs[n * 3], labs[n * 3 + 1], labs[n * 3 + 2]];
      if (labDistance(lab, nl) <= Math.max(7, threshold * 0.9)) { background[n] = 1; queue[tail++] = n; }
    }
  }
  // Conservatively close only 1-pixel gaps already surrounded by background.
  const close = background.slice();
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const p = y * w + x;
    if (!background[p] && distances[p] <= threshold * 1.15) {
      let neighbors = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) neighbors += background[(y + dy) * w + x + dx];
      if (neighbors >= 7) close[p] = 1;
    }
  }
  // Keep the binary mask as a separate review artifact. Soft alpha is applied
  // only in a narrow color-distance band around the detected background.
  const maskCanvas = createCanvas(w, h), maskCtx = maskCanvas.getContext("2d");
  const maskImage = maskCtx.createImageData(w, h);
  const cutout = createCanvas(w, h), outImage = ctx.getImageData(0, 0, w, h);
  for (let p = 0; p < total; p++) {
    const q = p * 4, isBg = close[p] === 1;
    const d = distances[p];
    let alpha = 255;
    if (isBg) {
      const t = Math.max(0, Math.min(1, (d - threshold * 0.35) / (threshold * 0.95)));
      const smooth = t * t * (3 - 2 * t);
      alpha = Math.round(smooth * 255);
    }
    maskImage.data[q] = maskImage.data[q + 1] = maskImage.data[q + 2] = isBg ? 0 : 255;
    maskImage.data[q + 3] = 255;
    outImage.data[q + 3] = alpha;
  }
  maskCtx.putImageData(maskImage, 0, 0);
  cutout.getContext("2d").putImageData(outImage, 0, 0);
  // Optional edge-only color decontamination. The unmodified-RGB cutout above
  // is retained for comparison; only partially transparent fringe pixels are
  // unmixed against the nearest sampled edge-background color here.
  const clean = createCanvas(w, h), cleanCtx = clean.getContext("2d");
  const cleanImage = cleanCtx.createImageData(w, h);
  cleanImage.data.set(outImage.data);
  for (let p = 0; p < total; p++) {
    const q = p * 4, alpha = cleanImage.data[q + 3] / 255;
    if (alpha < 0.12 || alpha > 0.96 || distances[p] > threshold * 1.6) continue;
    const lab = [labs[p * 3], labs[p * 3 + 1], labs[p * 3 + 2]];
    let nearest = palette[0], nearestDistance = Infinity;
    for (const center of palette) { const d = labDistance(lab, center); if (d < nearestDistance) { nearestDistance = d; nearest = center; } }
    const bg = labToRgb(nearest);
    for (let c = 0; c < 3; c++) cleanImage.data[q + c] = Math.max(0, Math.min(255, Math.round((cleanImage.data[q + c] - (1 - alpha) * bg[c]) / alpha)));
  }
  cleanCtx.putImageData(cleanImage, 0, 0);
  return { canvas: cutout, decontaminated: clean, mask: maskCanvas, threshold };
}

function alphaStats(canvas) {
  const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
  let transparent = 0, partial = 0, opaque = 0;
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] <= 2) transparent++; else if (pixels[i] < 253) partial++; else opaque++;
  }
  const total = canvas.width * canvas.height;
  return { transparentPct: (transparent * 100 / total).toFixed(3), partialAlphaPct: (partial * 100 / total).toFixed(3), opaquePct: (opaque * 100 / total).toFixed(3) };
}

function alphaMask(canvas) {
  const mask = createCanvas(canvas.width, canvas.height);
  const source = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
  const out = mask.getContext("2d").createImageData(canvas.width, canvas.height);
  for (let i = 0; i < source.data.length; i += 4) {
    const alpha = source.data[i + 3];
    out.data[i] = out.data[i + 1] = out.data[i + 2] = alpha;
    out.data[i + 3] = 255;
  }
  mask.getContext("2d").putImageData(out, 0, 0);
  return mask;
}

async function save(canvas, file) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, canvas.toBuffer("image/png"));
}

async function composite(canvas, color) {
  const out = createCanvas(canvas.width, canvas.height), ctx = out.getContext("2d");
  ctx.fillStyle = color; ctx.fillRect(0, 0, out.width, out.height); ctx.drawImage(canvas, 0, 0);
  return out;
}

async function cardPreview(canvas, spec, file) {
  const asset = await loadImage(path.resolve("public/assets", spec.file));
  const card = createCanvas(1011, 638), ctx = card.getContext("2d");
  ctx.drawImage(asset, 0, 0, card.width, card.height);
  const slot = createCanvas(spec.w, spec.h), sctx = slot.getContext("2d");
  const scale = spec.fit === "cover" ? Math.max(spec.w / canvas.width, spec.h / canvas.height) : Math.min(spec.w / canvas.width, spec.h / canvas.height);
  const dw = canvas.width * scale, dh = canvas.height * scale;
  sctx.imageSmoothingEnabled = true;
  sctx.drawImage(canvas, (spec.w - dw) / 2, (spec.h - dh) / 2, dw, dh);
  ctx.drawImage(slot, spec.x, spec.y);
  await save(card, file);
  return alphaStats(slot);
}

async function main() {
  const samples = [];
  for (const category of categories) {
    const dir = path.join(root, "samples", category);
    let names;
    try { names = await fs.readdir(dir); } catch { throw new Error(`Missing ${dir}; add authorized portraits first.`); }
    for (const name of names.filter((n) => /\.(png|jpe?g|webp)$/i.test(n)).sort()) samples.push({ category, name, file: path.join(dir, name) });
  }
  if (categories.some((c) => !samples.some((s) => s.category === c))) throw new Error("At least one portrait is required in each category: white, colored, indoor, outdoor.");
  const results = path.join(root, "results"), rows = [];
  for (const sample of samples) {
    const image = await loadImage(sample.file), source = createCanvas(image.width, image.height);
    source.getContext("2d").drawImage(image, 0, 0);
    const stem = path.parse(sample.name).name;
    const originalPath = path.join(results, "originals", sample.category, `${stem}.png`);
    await save(source, originalPath);
    for (const [method, run] of [["legacy", (c) => ({ canvas: legacyCutout(c), mask: null, threshold: null })], ["cv", cvCutout]]) {
      const input = createCanvas(image.width, image.height); input.getContext("2d").drawImage(image, 0, 0);
      const started = performance.now();
      const result = run(input);
      const elapsed = performance.now() - started;
      const base = path.join(results, method, sample.category, stem);
      await save(result.mask || alphaMask(result.canvas), `${base}-mask.png`);
      await save(result.canvas, `${base}-transparent.png`);
      for (const [label, color] of [["white", "#ffffff"], ["gray", "#808080"], ["magenta", "#ff00ff"]]) {
        await save(await composite(result.canvas, color), `${base}-on-${label}.png`);
      }
      const resized = {};
      for (const [templateId, spec] of Object.entries(templates)) {
        resized[templateId] = await cardPreview(result.canvas, spec, `${base}-${templateId}.png`);
      }
      const stats = alphaStats(result.canvas);
      rows.push({ category: sample.category, image: sample.name, method, width: image.width, height: image.height, runtimeMs: elapsed.toFixed(2), adaptiveThresholdLab: result.threshold ?? "", ...stats, ...Object.fromEntries(Object.entries(resized).flatMap(([k, v]) => [[`${k}ResizedTransparentPct`, v.transparentPct], [`${k}ResizedPartialAlphaPct`, v.partialAlphaPct]])) });
      console.log(`${sample.category}/${sample.name}: ${method} ${elapsed.toFixed(1)} ms; alpha transparent ${stats.transparentPct}%`);
      if (result.decontaminated) {
        const cleanBase = path.join(results, "cv-decontaminated", sample.category, stem);
        await save(result.mask, `${cleanBase}-mask.png`);
        await save(result.decontaminated, `${cleanBase}-transparent.png`);
        for (const [label, color] of [["white", "#ffffff"], ["gray", "#808080"], ["magenta", "#ff00ff"]]) await save(await composite(result.decontaminated, color), `${cleanBase}-on-${label}.png`);
        const cleanResized = {};
        for (const [templateId, spec] of Object.entries(templates)) cleanResized[templateId] = await cardPreview(result.decontaminated, spec, `${cleanBase}-${templateId}.png`);
        const cleanStats = alphaStats(result.decontaminated);
        rows.push({ category: sample.category, image: sample.name, method: "cv-decontaminated", width: image.width, height: image.height, runtimeMs: "", adaptiveThresholdLab: result.threshold, ...cleanStats, ...Object.fromEntries(Object.entries(cleanResized).flatMap(([k, v]) => [[`${k}ResizedTransparentPct`, v.transparentPct], [`${k}ResizedPartialAlphaPct`, v.partialAlphaPct]])) });
      }
    }
  }
  const fields = Object.keys(rows[0]);
  const csv = [fields.join(","), ...rows.map((r) => fields.map((f) => { const v = String(r[f] ?? ""); return /[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v; }).join(","))].join(os.EOL) + os.EOL;
  await fs.writeFile(path.join(results, "measurements.csv"), csv);
  await fs.writeFile(path.join(results, "run.json"), JSON.stringify({ runtime: process.version, platform: process.platform, arch: process.arch, sampleCount: samples.length, rssAfterMB: (process.memoryUsage().rss / 1048576).toFixed(1), notes: "Inspect images. Alpha percentages are descriptive, not accuracy metrics. No model or external service is used." }, null, 2) + os.EOL);
  console.log(`Results: ${results}`);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
