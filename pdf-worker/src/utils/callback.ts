import { sha256Hex, signPdfWorkerRequest, type PdfWorkerCallbackPayload } from "./protocol";

export async function sendWorkerCallback(args: {
  callbackUrl: string;
  sharedSecret: string;
  payload: PdfWorkerCallbackPayload;
}): Promise<boolean> {
  const { callbackUrl, sharedSecret, payload } = args;
  const body = Buffer.from(JSON.stringify(payload), "utf8");

  for (let attempt = 1; attempt <= 3; attempt++) {
    const timestamp = String(Date.now());
    const bodyHash = sha256Hex(body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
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
      if (response.ok) return true;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) return false;
    } catch {
      // Retry transient network failures and cold-start related failures.
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
  }
  return false;
}
