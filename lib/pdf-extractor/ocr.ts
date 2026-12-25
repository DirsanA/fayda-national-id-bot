import { createWorker } from "tesseract.js";

export interface OcrPageResult {
  text: string;
  languagesUsed: string;
  warning?: string;
}

const DEFAULT_OCR_TIMEOUT_MS = 45000;

async function runTesseract(
  imageBuffer: Buffer,
  languages: string,
  timeoutMs: number
): Promise<string> {
  const worker = await createWorker(languages, 1, {
    logger: () => {},
  });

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
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    try {
      await worker.terminate();
    } catch {
      // Ignore worker termination cleanup errors
    }
  }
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
