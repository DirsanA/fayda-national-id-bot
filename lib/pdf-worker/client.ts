import { encodeJobOptions, sha256Hex, signPdfWorkerRequest, type PdfWorkerJobOptions } from "./protocol";

// Long enough for a sleeping Render Free service to cold-start and acknowledge dispatch,
// while still well within Vercel's serverless execution budget.
const DEFAULT_DISPATCH_TIMEOUT_MS = 120_000;

function workerConfig() {
  const url = (process.env.PDF_WORKER_URL || "").trim().replace(/\/+$/, "");
  const secret = (process.env.PDF_WORKER_SHARED_SECRET || "").trim();
  if (!url || !secret) throw new Error("PDF worker is not configured.");
  return { url, secret };
}

export function isPdfWorkerEnabled(): boolean {
  return process.env.PDF_WORKER_ENABLED === "true" && Boolean(process.env.PDF_WORKER_URL && process.env.PDF_WORKER_SHARED_SECRET);
}

export async function dispatchPdfJobToWorker(args: {
  jobId: string;
  pdfBuffer: Buffer;
  options: PdfWorkerJobOptions;
}): Promise<void> {
  const { url, secret } = workerConfig();
  const timestamp = String(Date.now());
  const bodyHash = sha256Hex(args.pdfBuffer);
  const signature = signPdfWorkerRequest(secret, timestamp, args.jobId, bodyHash);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_DISPATCH_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(`${url}/v1/jobs`, {
      method: "POST",
      body: new Uint8Array(args.pdfBuffer),
      signal: controller.signal,
      headers: {
        "content-type": "application/pdf",
        "content-length": String(args.pdfBuffer.length),
        "x-pdf-worker-version": "1",
        "x-pdf-job-id": args.jobId,
        "x-pdf-job-options": encodeJobOptions(args.options),
        "x-pdf-timestamp": timestamp,
        "x-pdf-body-sha256": bodyHash,
        "x-pdf-signature": signature,
      },
    });
    if (!response.ok) {
      await response.text().catch(() => "");
      throw new Error(`PDF worker unavailable or busy (HTTP ${response.status}).`);
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("PDF worker did not respond in time.");
    }
    throw new Error(error instanceof Error ? error.message : "Could not reach PDF worker.");
  } finally {
    clearTimeout(timer);
  }
}

