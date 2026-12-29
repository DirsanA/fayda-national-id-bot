import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const workerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(workerDir, "..");
const languages = ["eng", "amh"];

for (const lang of languages) {
  const target = path.join(workerDir, `${lang}.traineddata`);
  if (fs.existsSync(target) && fs.statSync(target).size > 100_000) {
    console.info(`[tessdata] ${lang}.traineddata already cached.`);
    continue;
  }

  const repoLocalCopy = path.join(repoRoot, `${lang}.traineddata`);
  if (fs.existsSync(repoLocalCopy) && fs.statSync(repoLocalCopy).size > 100_000) {
    fs.copyFileSync(repoLocalCopy, target);
    console.info(`[tessdata] Copied existing ${lang}.traineddata from repo root.`);
    continue;
  }

  const url = `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0/${lang}.traineddata.gz`;
  console.info(`[tessdata] Downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download ${lang}.traineddata: HTTP ${response.status}`);
  }
  const compressed = Buffer.from(await response.arrayBuffer());
  const uncompressed = zlib.gunzipSync(compressed);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, uncompressed);
  fs.renameSync(tmp, target);
  console.info(`[tessdata] Cached ${lang}.traineddata (${uncompressed.length} bytes).`);
}
