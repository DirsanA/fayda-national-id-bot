import {
  sha256Hex,
  signPdfWorkerRequest,
  type PdfWorkerCallbackPayload,
  type PdfWorkerProgressStage,
} from "./protocol";

export async function sendWorkerProgress(args: {
  callbackUrl: string;
  sharedSecret: string;
  jobId: string;
  stage: PdfWorkerProgressStage;
  signal?: AbortSignal;
}): Promise<boolean> {
  const { callbackUrl, sharedSecret, jobId, stage, signal } = args;
  if (signal?.aborted) return false;
  const payload: PdfWorkerCallbackPayload = {
    version: "1",
    jobId,
    event: "progress",
    stage,
    ok: true,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const timestamp = String(Date.now());
  const bodyHash = sha256Hex(body);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  timer.unref?.();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetch(`${callbackUrl}/api/internal/pdf-worker/callback`, {
      method: "POST",
      body,
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "x-pdf-worker-version": "1",
        "x-pdf-job-id": jobId,
        "x-pdf-timestamp": timestamp,
        "x-pdf-body-sha256": bodyHash,
        "x-pdf-signature": signPdfWorkerRequest(sharedSecret, timestamp, jobId, bodyHash),
      },
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function computeCallbackDelayMs(attempt: number, retryAfterHeader: string | null): number {
  const retryAfter = Number(retryAfterHeader);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(10_000, Math.ceil(retryAfter * 1000));
  }
  const base = Math.min(5_000, 500 * 2 ** (attempt - 1));
  return Math.round(base * (0.5 + Math.random() * 0.5));
}

export async function sendWorkerCallback(args: {
  callbackUrl: string;
  sharedSecret: string;
  payload: PdfWorkerCallbackPayload;
}): Promise<boolean> {
  const { callbackUrl, sharedSecret, payload } = args;
  const body = Buffer.from(JSON.stringify(payload), "utf8");

  for (let attempt = 1; attempt <= 3; attempt++) {
    const startedAt = performance.now();
    const timestamp = String(Date.now());
    const bodyHash = sha256Hex(body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    timer.unref?.();
    let retryAfterHeader: string | null = null;
    try {
      const response = await fetch(`${callbackUrl}/api/internal/pdf-worker/callback`, {
        method: "POST",
        body,
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-pdf-worker-version": "1",
          "x-pdf-job-id": payload.jobId,
          "x-pdf-timestamp": timestamp,
          "x-pdf-body-sha256": bodyHash,
          "x-pdf-signature": signPdfWorkerRequest(sharedSecret, timestamp, payload.jobId, bodyHash),
        },
      });
      retryAfterHeader = response.headers.get("retry-after");
      console.info(JSON.stringify({
        metric: "worker_callback_attempt_ms",
        service: "pdf-worker",
        job_id: payload.jobId,
        attempt,
        http_status: response.status,
        duration_ms: Math.round(performance.now() - startedAt),
        ok: response.ok,
      }));
      if (response.ok) return true;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) return false;
    } catch {
      console.warn(JSON.stringify({
        metric: "worker_callback_attempt_ms",
        service: "pdf-worker",
        job_id: payload.jobId,
        attempt,
        duration_ms: Math.round(performance.now() - startedAt),
        ok: false,
      }));
      // Retry transient network failures and cold-start related failures.
    } finally {
      clearTimeout(timer);
    }
    if (attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, computeCallbackDelayMs(attempt, retryAfterHeader)));
    }
  }
  return false;
}
