import http from "node:http";
import { performance } from "node:perf_hooks";
import { mapExtractionToDemoCard } from "@/lib/pdf-extractor/demo-card-data";
import type { DemoCardData } from "@/lib/pdf-extractor/demo-card-data";
import {
  decodeJobOptions,
  PDF_WORKER_MAX_BYTES,
  PDF_WORKER_MAX_OCR_PAGES,
  PDF_WORKER_MAX_PAGES,
  verifyPdfWorkerSignature,
  type PdfWorkerCallbackPayload,
  type PdfWorkerJobOptions,
  type PdfWorkerProgressStage,
} from "./utils/protocol";
import { readRequestBody, sendJson } from "./utils/http";
import { sendWorkerCallback, sendWorkerProgress } from "./utils/callback";

const port = Number(process.env.PORT || 10000);
const sharedSecret = (process.env.PDF_WORKER_SHARED_SECRET || "").trim();
const callbackUrl = (process.env.PDF_WORKER_CALLBACK_URL || "").trim().replace(/\/+$/, "");
const maxConcurrentJobs = Math.max(1, Math.floor(Number(process.env.PDF_WORKER_MAX_QUEUE || 1)) || 1);
const maxBodyBytes = PDF_WORKER_MAX_BYTES;

if (!sharedSecret) throw new Error("PDF_WORKER_SHARED_SECRET is required.");
if (!callbackUrl) throw new Error("PDF_WORKER_CALLBACK_URL is required.");

const activeJobs = new Set<string>();

type ExtractorModule = typeof import("./extractor");
type RendererModule = typeof import("./renderer");
type OcrModule = typeof import("./extractor/ocr");

let extractorModulePromise: Promise<ExtractorModule> | null = null;
let rendererModulePromise: Promise<RendererModule> | null = null;
let ocrModulePromise: Promise<OcrModule> | null = null;

function loadExtractor(): Promise<ExtractorModule> {
  if (!extractorModulePromise) {
    extractorModulePromise = import("./extractor").catch((error) => {
      extractorModulePromise = null;
      throw error;
    });
  }
  return extractorModulePromise;
}

function loadRenderer(): Promise<RendererModule> {
  if (!rendererModulePromise) {
    rendererModulePromise = import("./renderer").catch((error) => {
      rendererModulePromise = null;
      throw error;
    });
  }
  return rendererModulePromise;
}

function loadOcr(): Promise<OcrModule> {
  if (!ocrModulePromise) {
    ocrModulePromise = import("./extractor/ocr").catch((error) => {
      ocrModulePromise = null;
      throw error;
    });
  }
  return ocrModulePromise;
}

async function postResult(payload: PdfWorkerCallbackPayload): Promise<boolean> {
  return sendWorkerCallback({ callbackUrl, sharedSecret, payload });
}

function runJob(jobId: string, body: Buffer, options: PdfWorkerJobOptions): void {
  void (async () => {
    const started = performance.now();
    let demoData: DemoCardData | undefined;
    let image: Buffer | undefined;
    let progressStopped = false;
    const progressAbort = new AbortController();
    let progressChain: Promise<void> = Promise.resolve();
    const emitProgress = (stage: PdfWorkerProgressStage) => {
      if (progressStopped) return;
      // Chain non-blocking stage updates in order so slower requests never
      // overtake newer stages, and never stall PDF processing.
      progressChain = progressChain
        .then(() => {
          if (progressStopped) return;
          return sendWorkerProgress({
            callbackUrl,
            sharedSecret,
            jobId,
            stage,
            signal: progressAbort.signal,
          }).then(() => undefined);
        })
        .catch(() => undefined);
    };
    const stopProgress = async () => {
      if (progressStopped) return;
      progressStopped = true;
      clearInterval(heartbeatTimer);
      progressAbort.abort();
      await Promise.race([
        progressChain,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 250);
          t.unref?.();
        }),
      ]);
    };
    const heartbeatTimer = setInterval(() => {
      emitProgress("still_processing");
    }, 15_000);
    heartbeatTimer.unref?.();

    try {
      const [{ extractPdfDocument }, { renderExtractedCard }] = await Promise.all([
        loadExtractor(),
        loadRenderer(),
      ]);
      const extractStarted = performance.now();
      emitProgress("extracting");
      const result = await extractPdfDocument(body, {
        fileName: "telegram-document.pdf",
        maxBytes: PDF_WORKER_MAX_BYTES,
        maxPages: PDF_WORKER_MAX_PAGES,
        maxOcrPages: PDF_WORKER_MAX_OCR_PAGES,
        enableOcr: true,
        enableMediaExtraction: true,
        onProgress: (stage) => {
          emitProgress(stage);
        },
      });
      const extractMs = Math.round(performance.now() - extractStarted);

      if (!result.success) {
        result.media_buffers?.photo?.fill(0);
        await stopProgress();
        await postResult({
          version: "1",
          jobId,
          ok: false,
          error: {
            code: result.error?.code || "PROCESSING_ERROR",
            message: result.error?.message || "PDF processing failed.",
          },
          metrics: {
            extract_ms: extractMs,
            total_ms: Math.round(performance.now() - started),
          },
        });
        return;
      }

      demoData = mapExtractionToDemoCard(result);
      const renderStarted = performance.now();
      emitProgress("preparing_card");
      image = await renderExtractedCard({
        demoData,
        templateId: options.templateId,
        photoStyle: options.photoStyle,
      });
      const renderMs = Math.round(performance.now() - renderStarted);
      if (image.length > 4 * 1024 * 1024) {
        await stopProgress();
        await postResult({
          version: "1",
          jobId,
          ok: false,
          error: { code: "OUTPUT_TOO_LARGE", message: "Generated card exceeded the safe delivery size." },
          metrics: {
            extract_ms: extractMs,
            render_ms: renderMs,
            total_ms: Math.round(performance.now() - started),
          },
        });
        return;
      }

      const finNumber =
        demoData.fin_number.status !== "not_found" &&
        demoData.fin_number.displayValue &&
        demoData.fin_number.displayValue !== "Not found"
          ? demoData.fin_number.displayValue.trim()
          : undefined;
      const mem = process.memoryUsage();
      await stopProgress();
      await postResult({
        version: "1",
        jobId,
        ok: true,
        output: {
          imageBase64: image.toString("base64"),
          fileName: "fayda-pdf-card.png",
          ...(finNumber ? { finNumber } : {}),
        },
        metrics: {
          extract_ms: extractMs,
          render_ms: renderMs,
          total_ms: Math.round(performance.now() - started),
          pages_processed: result.document_metadata.pagesProcessed,
          ocr_pages: result.document_metadata.ocrPages.length,
          rss_mb: Math.round(mem.rss / (1024 * 1024)),
          heap_used_mb: Math.round(mem.heapUsed / (1024 * 1024)),
        },
      });
    } catch (error) {
      await stopProgress();
      await postResult({
        version: "1",
        jobId,
        ok: false,
        error: {
          code: "WORKER_ERROR",
          message: error instanceof Error ? error.message.slice(0, 300) : "Worker processing failed.",
        },
        metrics: { total_ms: Math.round(performance.now() - started) },
      });
    } finally {
      progressStopped = true;
      clearInterval(heartbeatTimer);
      progressAbort.abort();
      activeJobs.delete(jobId);
      body.fill(0);
      image?.fill(0);
      demoData?.photoBuffer?.fill(0);
    }
  })();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/readyz")) {
    const mem = process.memoryUsage();
    sendJson(res, 200, {
      ok: true,
      service: "pdf-worker",
      active_jobs: activeJobs.size,
      queued_jobs: 0,
      max_concurrent_jobs: maxConcurrentJobs,
      rss_mb: Math.round(mem.rss / (1024 * 1024)),
      heap_used_mb: Math.round(mem.heapUsed / (1024 * 1024)),
    });
    return;
  }

  if (req.method !== "POST" || url.pathname !== "/v1/jobs") {
    sendJson(res, 404, { ok: false, message: "Not found" });
    return;
  }

  const jobId = String(req.headers["x-pdf-job-id"] || "");
  const timestamp = String(req.headers["x-pdf-timestamp"] || "");
  const bodyHash = String(req.headers["x-pdf-body-sha256"] || "");
  const signature = String(req.headers["x-pdf-signature"] || "");
  const options = decodeJobOptions(String(req.headers["x-pdf-job-options"] || ""));

  if (!/^[a-f0-9-]{20,80}$/i.test(jobId) || !options) {
    sendJson(res, 400, { ok: false, message: "Invalid job request." });
    return;
  }

  let body: Buffer;
  try {
    body = await readRequestBody(req, maxBodyBytes);
  } catch (error) {
    sendJson(res, 413, {
      ok: false,
      message: error instanceof Error ? error.message : "Invalid request body.",
    });
    return;
  }

  if (!verifyPdfWorkerSignature({ secret: sharedSecret, timestamp, jobId, bodyHash, signature, body })) {
    body.fill(0);
    sendJson(res, 401, { ok: false, message: "Unauthorized" });
    return;
  }

  if (activeJobs.has(jobId)) {
    body.fill(0);
    sendJson(res, 202, { ok: true, duplicate: true });
    return;
  }

  if (activeJobs.size >= maxConcurrentJobs) {
    body.fill(0);
    res.setHeader("retry-after", "30");
    sendJson(res, 503, { ok: false, message: "Worker is busy processing another PDF." });
    return;
  }

  activeJobs.add(jobId);
  sendJson(res, 202, { ok: true, job_id: jobId });
  runJob(jobId, body, options);
});

server.listen(port, "0.0.0.0", () => {
  console.info(JSON.stringify({ metric: "pdf_worker_ready", port, max_concurrent_jobs: maxConcurrentJobs }));
  const warmTimer = setTimeout(() => {
    void Promise.allSettled([loadRenderer(), loadExtractor()]);
  }, 100);
  warmTimer.unref();
});

async function shutdown(signal: string): Promise<void> {
  console.info(JSON.stringify({ metric: "pdf_worker_shutdown", signal, active_jobs: activeJobs.size }));
  server.close();
  const forceExit = setTimeout(() => process.exit(0), 5_000);
  forceExit.unref();
  try {
    if (ocrModulePromise || extractorModulePromise) {
      const mod = await loadOcr().catch(() => null);
      await mod?.shutdownOcrWorkers();
    }
  } catch {
    // Best-effort OCR worker shutdown
  }
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
