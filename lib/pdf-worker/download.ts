import { PDF_WORKER_MAX_BYTES } from "./protocol";

function isPdfMagicHeader(buffer: Buffer): boolean {
  if (!buffer || buffer.length < 5) return false;
  return buffer.subarray(0, Math.min(buffer.length, 1024)).toString("latin1").includes("%PDF-");
}

/**
 * Vercel-only helper: downloads a user's Telegram PDF directly into memory,
 * keeping the timeout active while consuming the response body, and validates
 * the PDF header and size. Never touches disk or parses the PDF locally.
 */
export async function downloadTelegramDocumentToBuffer(
  fileId: string,
  botToken: string,
  userId: number,
  maxBytes = PDF_WORKER_MAX_BYTES
): Promise<Buffer> {
  void userId;
  const telegramBase = "https://api.telegram.org";
  const fetchTelegramWithTimeout = async (
    url: string,
    timeoutMs: number,
    consume: (res: Response) => Promise<unknown>
  ): Promise<unknown> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(url, { method: "GET", signal: controller.signal });
      return await consume(res);
    } finally {
      clearTimeout(timer);
    }
  };

  const metaResult = (await fetchTelegramWithTimeout(
    `${telegramBase}/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`,
    30_000,
    async (metaRes) => ({ ok: metaRes.ok, body: await metaRes.json().catch(() => null) })
  )) as { ok: boolean; body: any };
  const metaJson = metaResult.body;
  if (!metaResult.ok || !metaJson?.ok || !metaJson?.result?.file_path) {
    throw new Error(metaJson?.description || "Failed to retrieve file metadata from Telegram.");
  }

  const fileSize = Number(metaJson.result.file_size || 0);
  if (fileSize > maxBytes) {
    const mb = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new Error(`File is too large (${(fileSize / (1024 * 1024)).toFixed(1)} MB). Maximum allowed size is ${mb} MB.`);
  }

  const filePath = String(metaJson.result.file_path);
  const buffer = (await fetchTelegramWithTimeout(
    `${telegramBase}/file/bot${botToken}/${filePath}`,
    60_000,
    async (fileRes) => {
      const httpRes = fileRes as Response;
      if (!httpRes.ok) {
        throw new Error(`Failed to download file from Telegram (HTTP ${httpRes.status}).`);
      }
      return Buffer.from(await httpRes.arrayBuffer());
    }
  )) as Buffer;

  if (buffer.length > maxBytes) {
    const mb = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new Error(`File exceeds maximum allowed size of ${mb} MB.`);
  }
  if (!isPdfMagicHeader(buffer)) {
    throw new Error("Telegram returned a file that is not a valid PDF document.");
  }

  return buffer;
}
