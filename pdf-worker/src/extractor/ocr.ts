import fs from "node:fs";
import path from "node:path";
import { createWorker } from "tesseract.js";

export interface OcrPageResult {
  text: string;
  languagesUsed: string;
  warning?: string;
}

const DEFAULT_OCR_TIMEOUT_MS = 45000;

type TesseractWorker = Awaited<ReturnType<typeof createWorker>>;
type TesseractWorkerOptions = Parameters<typeof createWorker>[2];

let tessdataOptionsCache: TesseractWorkerOptions | null = null;

function hasLocalTraineddata(dir: string): boolean {
  return ["eng", "amh"].every((lang) => {
    try {
      const file = path.join(dir, `${lang}.traineddata`);
      return fs.existsSync(file) && fs.statSync(file).size > 100_000;
    } catch {
      return false;
    }
  });
}

function getTessdataOptions(): TesseractWorkerOptions {
  if (tessdataOptionsCache) return tessdataOptionsCache;

  const candidates = [
    process.env.PDF_WORKER_TESSDATA_DIR,
    path.resolve(__dirname, "tessdata"),
    path.resolve(__dirname, "..", "tessdata"),
    path.resolve(__dirname, ".."),
    path.resolve(__dirname, "../.."),
    path.resolve(process.cwd(), "dist", "tessdata"),
    process.cwd(),
    path.resolve(process.cwd(), "pdf-worker"),
  ]
    .filter((value): value is string => Boolean(value))
    .map((value) => path.resolve(value));

  for (const dir of [...new Set(candidates)]) {
    if (hasLocalTraineddata(dir)) {
      tessdataOptionsCache = {
        cachePath: dir,
        langPath: dir,
        cacheMethod: "readOnly",
        gzip: false,
      };
      console.info(`[OCR] Using local pre-cached tessdata (read-only, offline): ${dir}`);
      return tessdataOptionsCache;
    }
  }

  const fallbackCache = path.resolve(process.cwd(), ".tessdata-cache");
  fs.mkdirSync(fallbackCache, { recursive: true });
  tessdataOptionsCache = { cachePath: fallbackCache, cacheMethod: "write", gzip: true };
  console.warn(`[OCR] Local tessdata files not found; fallback cache directory: ${fallbackCache}`);
  return tessdataOptionsCache;
}

let bilingualWorker: TesseractWorker | null = null;
let englishWorker: TesseractWorker | null = null;
let bilingualWorkerPromise: Promise<TesseractWorker> | null = null;
let englishWorkerPromise: Promise<TesseractWorker> | null = null;
let ocrTail: Promise<void> = Promise.resolve();

async function getWorker(languages: "eng+amh" | "eng"): Promise<TesseractWorker> {
  if (languages === "eng+amh") {
    if (bilingualWorker) return bilingualWorker;
    // Keep at most one resident Tesseract worker to avoid exceeding 512 MB RAM on Render Free.
    if (englishWorker) {
      const old = englishWorker;
      englishWorker = null;
      englishWorkerPromise = null;
      await old.terminate().catch(() => undefined);
    }
    if (!bilingualWorkerPromise) {
      bilingualWorkerPromise = createWorker(languages, 1, { logger: () => {}, ...getTessdataOptions() })
        .then((worker) => {
          bilingualWorker = worker;
          bilingualWorkerPromise = null;
          return worker;
        })
        .catch((error) => {
          bilingualWorkerPromise = null;
          throw error;
        });
    }
    return bilingualWorkerPromise;
  }

  if (englishWorker) return englishWorker;
  if (bilingualWorker) {
    const old = bilingualWorker;
    bilingualWorker = null;
    bilingualWorkerPromise = null;
    await old.terminate().catch(() => undefined);
  }
  if (!englishWorkerPromise) {
    englishWorkerPromise = createWorker(languages, 1, { logger: () => {}, ...getTessdataOptions() })
      .then((worker) => {
        englishWorker = worker;
        englishWorkerPromise = null;
        return worker;
      })
      .catch((error) => {
        englishWorkerPromise = null;
        throw error;
      });
  }
  return englishWorkerPromise;
}

async function withOcrLock<T>(task: () => Promise<T>): Promise<T> {
  const previous = ocrTail;
  let release!: () => void;
  ocrTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}

async function runTesseract(
  imageBuffer: Buffer,
  languages: string,
  timeoutMs: number
): Promise<string> {
  const language = languages === "eng+amh" ? "eng+amh" : "eng";
  return withOcrLock(async () => {
    const worker = await getWorker(language);
    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      const recognitionPromise = worker.recognize(imageBuffer);
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error(`OCR timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      });

      const result = await Promise.race([recognitionPromise, timeoutPromise]);
      return String(result?.data?.text || "").trim();
    } catch (error) {
      // A failed worker may be left in a bad state. Drop only that language's
      // cached worker so the next request can initialize a clean instance.
      if (language === "eng+amh") bilingualWorker = null;
      else englishWorker = null;
      try {
        await worker.terminate();
      } catch {
        // Ignore cleanup errors; the next request will rebuild the worker.
      }
      throw error;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  });
}

export async function shutdownOcrWorkers(): Promise<void> {
  const workers = [bilingualWorker, englishWorker].filter(Boolean) as TesseractWorker[];
  bilingualWorker = null;
  englishWorker = null;
  bilingualWorkerPromise = null;
  englishWorkerPromise = null;
  await Promise.all(workers.map((worker) => worker.terminate().catch(() => undefined)));
}

/**
 * Runs OCR on a rendered PDF page image.
 * Tries English + Amharic ("eng+amh") first and falls back to English ("eng")
 * if Amharic language data cannot be loaded.
 */
export async function recognizePageImage(
  imageBuffer: Buffer,
  timeoutMs = DEFAULT_OCR_TIMEOUT_MS
): Promise<OcrPageResult> {
  try {
    const text = await runTesseract(imageBuffer, "eng+amh", timeoutMs);
    return { text, languagesUsed: "eng+amh" };
  } catch (bilingualErr: any) {
    try {
      const text = await runTesseract(imageBuffer, "eng", timeoutMs);
      return {
        text,
        languagesUsed: "eng",
        warning: `Amharic OCR data unavailable (${bilingualErr?.message || "fallback"}); used English OCR only.`,
      };
    } catch (englishErr: any) {
      throw new Error(
        englishErr?.message || bilingualErr?.message || "OCR recognition failed."
      );
    }
  }
}
