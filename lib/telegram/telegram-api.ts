import {
  getActiveTelegramLoading,
  getLoadingDelayMsForUpdate,
  getTelegramUpdateChatId,
  isStartOrRestartCommand,
  shouldShowTelegramLoading,
  stripReplyKeyboardMarkup,
  TelegramLoadingSession,
  type TelegramChatAction,
} from "@/lib/telegram/loading";
import { logPerf } from "@/lib/perf";

export const TELEGRAM_API_BASE = "https://api.telegram.org";

export function getBotToken(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN || "";
  if (!token) {
    throw new Error("TELEGRAM_BOT_TOKEN is not configured in .env");
  }
  return token;
}

export const MAIN_MENU_KEYBOARD = {
  keyboard: [
    [{ text: "🪪 Print ID Card" }, { text: "💰 Balance" }],
    [{ text: "Upload the document" }, { text: "🎨 Dark / Color" }],
    [{ text: "🎨 Card Template" }, { text: "💳 Recharge (Upload Receipt)" }],
    [{ text: "❓ Help" }, { text: "❌ Cancel" }],
  ],
  resize_keyboard: true,
  persistent: true,
};

const IDEMPOTENT_METHODS = new Set([
  "editMessageText",
  "deleteMessage",
  "sendChatAction",
  "getFile",
]);

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isSafePreDeliveryNetworkError(err: any): boolean {
  const code = err?.code || err?.cause?.code;
  return (
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "ECONNREFUSED" ||
    code === "EAI_AGAIN" ||
    code === "ENOTFOUND"
  );
}

function computeRetryDelayMs(attempt: number, retryAfterSec?: number): number {
  if (typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.min(10_000, Math.ceil(retryAfterSec * 1000));
  }
  const base = Math.min(5_000, 300 * 2 ** (attempt - 1));
  return Math.round(base * (0.5 + Math.random() * 0.5));
}

async function extractRetryAfterSeconds(res: Response): Promise<number | undefined> {
  const headerVal = Number(res.headers.get("retry-after"));
  if (Number.isFinite(headerVal) && headerVal > 0) return headerVal;
  if (res.status === 429) {
    const body = await res.clone().json().catch(() => null);
    const bodyRetry = Number(body?.parameters?.retry_after);
    if (Number.isFinite(bodyRetry) && bodyRetry > 0) return bodyRetry;
  }
  return undefined;
}

export async function fetchWithRetry(
  url: string,
  options: RequestInit,
  maxRetries = 3,
  timeoutMs = 25000
): Promise<Response> {
  const startedAt = performance.now();
  const apiMethod = url.slice(url.lastIndexOf("/") + 1).split("?")[0];
  const isIdempotent = IDEMPOTENT_METHODS.has(apiMethod);
  let lastError: any = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      const res = await fetch(url, {
        ...options,
        signal: controller.signal,
      });

      const canRetryStatus =
        attempt < maxRetries &&
        isTransientHttpStatus(res.status) &&
        (isIdempotent || res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504);

      logPerf("telegram_api_delivery_ms", performance.now() - startedAt, res.ok, {
        method: apiMethod,
        attempt,
        http_status: res.status,
      });

      if (canRetryStatus) {
        const retryAfter = res.status === 429 ? await extractRetryAfterSeconds(res) : undefined;
        const delay = computeRetryDelayMs(attempt, retryAfter);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      return res;
    } catch (err: any) {
      lastError = err;
      const canRetryError =
        attempt < maxRetries && (isIdempotent || isSafePreDeliveryNetworkError(err));
      const isTimeout = err?.name === "AbortError" || err?.code === "UND_ERR_CONNECT_TIMEOUT";
      console.warn(
        `[Network] ${apiMethod} attempt ${attempt}/${maxRetries} failed (${isTimeout ? "Timeout" : err?.message}).${canRetryError ? " Retrying..." : " Stopping."}`
      );
      if (!canRetryError) {
        logPerf("telegram_api_delivery_ms", performance.now() - startedAt, false, {
          method: apiMethod,
          attempt,
        });
        throw err;
      }
      await new Promise((r) => setTimeout(r, computeRetryDelayMs(attempt)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

async function sendPlainMessageRaw(
  chatId: number,
  text: string,
  extra: Record<string, any> = {},
  maxRetries = 3,
  timeoutMs = 15000
) {
  try {
    const token = getBotToken();
    const res = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        ...extra,
      }),
    }, maxRetries, timeoutMs);
    const result = await res.json().catch(() => null);
    if (!res.ok) {
      console.error(`[Telegram plain sendMessage rejected] chat=${chatId} status=${res.status}:`, result);
    }
    return result;
  } catch (err) {
    console.error(`[Telegram sendTelegramPlainMessage failed to chat ${chatId}]:`, err);
    return null;
  }
}

async function sendMarkdownMessageRaw(
  chatId: number,
  text: string,
  extra: Record<string, any> = {}
) {
  try {
    const token = getBotToken();
    const res = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "Markdown",
        ...extra,
      }),
    }, 3, 15000);
    const result = await res.json().catch(() => null);
    if (!res.ok) {
      console.error(`[Telegram sendMessage rejected] chat=${chatId} status=${res.status}:`, result);
      const description = String(result?.description || "");
      // Only fall back to plain text on Markdown entity parsing errors, never on
      // 403 (bot blocked), 429, chat-not-found, or 5xx responses.
      if (res.status === 400 && /parse entities|can't parse/i.test(description)) {
        const { parse_mode: _ignoredParseMode, ...plainExtra } = extra;
        const fallback = await sendPlainMessageRaw(chatId, text, plainExtra);
        if (fallback?.ok) return fallback;
        console.error(`[Telegram plain-text fallback failed] chat=${chatId}:`, fallback);
      }
    }
    return result;
  } catch (err) {
    console.error(`[Telegram sendMessage failed to chat ${chatId}]:`, err);
    return null;
  }
}

async function editMessageRaw(
  chatId: number,
  messageId: number,
  text: string,
  extra: Record<string, any> = {},
  parseMode?: "Markdown"
) {
  const safeExtra = stripReplyKeyboardMarkup(extra);
  const { parse_mode: extraParseMode, ...restExtra } = safeExtra;
  const effectiveParseMode = parseMode ?? extraParseMode;

  try {
    const token = getBotToken();
    const payload: Record<string, any> = {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...restExtra,
    };
    if (effectiveParseMode) {
      payload.parse_mode = effectiveParseMode;
    }

    const res = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/editMessageText`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }, 2, 10000);
    const result = await res.json().catch(() => null);
    if (res.ok && result?.ok) {
      return result;
    }

    const description = String(result?.description || "");
    if (/message is not modified/i.test(description)) {
      return { ok: true, result: { message_id: messageId }, notModified: true };
    }

    if (effectiveParseMode && /parse entities|can't parse/i.test(description)) {
      const retryRes = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/editMessageText`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          text,
          ...restExtra,
        }),
      }, 2, 10000);
      const retryResult = await retryRes.json().catch(() => null);
      if (retryRes.ok && retryResult?.ok) {
        return retryResult;
      }
      if (/message is not modified/i.test(String(retryResult?.description || ""))) {
        return { ok: true, result: { message_id: messageId }, notModified: true };
      }
      return retryResult;
    }

    return result;
  } catch (err) {
    console.error(`[Telegram editMessageText failed to chat ${chatId}]:`, err);
    return null;
  }
}

async function deleteMessageRaw(chatId: number, messageId: number) {
  try {
    const token = getBotToken();
    await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/deleteMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    }, 2, 8000);
  } catch (err) {
    console.warn(`[Telegram loading message cleanup failed] chat=${chatId}:`, err);
  }
}

async function sendActionRaw(chatId: number, action: TelegramChatAction) {
  try {
    const token = getBotToken();
    await fetch(`${TELEGRAM_API_BASE}/bot${token}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action }),
      signal: AbortSignal.timeout(6000),
    });
  } catch {
  }
}

export function createTelegramLoadingSession(update: any): TelegramLoadingSession | null {
  if (!shouldShowTelegramLoading(update)) return null;
  const chatId = getTelegramUpdateChatId(update);
  if (chatId === null) return null;

  return new TelegramLoadingSession({
    chatId,
    delayMs: getLoadingDelayMsForUpdate(update),
    preserveReplyKeyboard: isStartOrRestartCommand(update),
    transport: {
      send: (targetChatId, text, extra) => sendPlainMessageRaw(targetChatId, text, extra, 2, 8000),
      edit: editMessageRaw,
      remove: deleteMessageRaw,
      sendAction: sendActionRaw,
    },
  });
}

export async function updateActiveTelegramLoading(
  chatId: number,
  text: string,
  options?: {
    action?: TelegramChatAction;
    keepMessage?: boolean;
    parseMode?: "Markdown";
    extra?: Record<string, any>;
  }
): Promise<boolean> {
  const activeLoading = getActiveTelegramLoading();
  if (activeLoading && activeLoading.chatId === chatId && activeLoading.isActive()) {
    const updated = await activeLoading.update(text, options);
    if (updated) return true;
  }

  if (options?.parseMode === "Markdown") {
    await sendMarkdownMessageRaw(chatId, text, options.extra);
  } else {
    await sendPlainMessageRaw(chatId, text, options?.extra);
  }
  return false;
}

export async function replaceOrDeleteTelegramLoadingMessage(
  chatId: number,
  messageId: number | undefined,
  fallbackText?: string,
  fallbackExtra: Record<string, any> = {}
): Promise<void> {
  if (typeof messageId !== "number" || !Number.isFinite(messageId)) {
    if (fallbackText) {
      await sendPlainMessageRaw(chatId, fallbackText, fallbackExtra);
    }
    return;
  }

  if (!fallbackText) {
    await deleteMessageRaw(chatId, messageId);
    return;
  }

  const edited = await editMessageRaw(chatId, messageId, fallbackText, fallbackExtra);
  if (edited?.ok) return;

  await sendPlainMessageRaw(chatId, fallbackText, fallbackExtra);
  await deleteMessageRaw(chatId, messageId);
}

export async function sendTelegramMessage(
  chatId: number,
  text: string,
  extra: Record<string, any> = {}
) {
  const activeLoading = getActiveTelegramLoading();
  if (activeLoading && activeLoading.chatId === chatId && activeLoading.isActive()) {
    const replaced = await activeLoading.tryReplaceWithResponse(
      chatId,
      text,
      extra,
      "Markdown",
      sendMarkdownMessageRaw
    );
    if (replaced.handled) return replaced.result;
  }
  return sendMarkdownMessageRaw(chatId, text, extra);
}

export async function sendTelegramPlainMessage(
  chatId: number,
  text: string,
  extra: Record<string, any> = {}
) {
  const activeLoading = getActiveTelegramLoading();
  if (activeLoading && activeLoading.chatId === chatId && activeLoading.isActive()) {
    const replaced = await activeLoading.tryReplaceWithResponse(
      chatId,
      text,
      extra,
      undefined,
      sendPlainMessageRaw
    );
    if (replaced.handled) return replaced.result;
  }
  return sendPlainMessageRaw(chatId, text, extra);
}

export async function editTelegramMessage(
  chatId: number,
  messageId: number,
  text: string,
  extra: Record<string, any> = {}
) {
  return editMessageRaw(chatId, messageId, text, extra, "Markdown");
}

export async function deleteTelegramMessage(chatId: number, messageId: number) {
  return deleteMessageRaw(chatId, messageId);
}

export async function sendTelegramPhoto(
  chatId: number,
  photoBuffer: Buffer,
  filename: string,
  caption?: string,
  mimeType = "image/png"
) {
  const activeLoading = getActiveTelegramLoading();
  if (activeLoading && activeLoading.chatId === chatId && activeLoading.isActive()) {
    activeLoading.markMediaSent();
  }

  const token = getBotToken();
  const formData = new FormData();
  formData.append("chat_id", String(chatId));

  const blob = new Blob([new Uint8Array(photoBuffer)], { type: mimeType });
  formData.append("photo", blob, filename);

  if (caption) {
    formData.append("caption", caption);
    formData.append("parse_mode", "Markdown");
  }

  try {
    const res = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/sendPhoto`, {
      method: "POST",
      body: formData,
    }, 3, 35000);

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      console.error(`[Telegram sendPhoto Error] HTTP ${res.status}:`, data);
    }
    return data;
  } catch (photoErr) {
    console.error(`[Telegram sendPhoto Network Error]:`, photoErr);
    return null;
  }
}

export async function sendTelegramPhotoFileId(
  chatId: number,
  fileId: string,
  caption?: string
) {
  const activeLoading = getActiveTelegramLoading();
  if (activeLoading && activeLoading.chatId === chatId && activeLoading.isActive()) {
    activeLoading.markMediaSent();
  }

  try {
    const token = getBotToken();
    const res = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/sendPhoto`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        photo: fileId,
        ...(caption ? { caption } : {}),
      }),
    }, 3, 15000);
    const result = await res.json().catch(() => null);
    if (!res.ok || !result?.ok) {
      console.warn(`[Telegram sendPhoto file_id rejected] chat=${chatId} status=${res.status}:`, result);
    }
    return result;
  } catch (error) {
    console.warn(`[Telegram sendPhoto file_id failed] chat=${chatId}:`, error);
    return null;
  }
}

async function uploadTelegramDocument(
  chatId: number,
  fileBuffer: Buffer,
  filename: string,
  mimeType: string,
  caption?: string,
  maxRetries = 3,
  timeoutMs = 120000
) {
  const token = getBotToken();
  const startedAt = performance.now();
  let lastError: any = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const formData = new FormData();
    formData.append("chat_id", String(chatId));
    const blob = new Blob([new Uint8Array(fileBuffer)], { type: mimeType });
    formData.append("document", blob, filename);

    if (caption) {
      formData.append("caption", caption);
      formData.append("parse_mode", "Markdown");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      const res = await fetch(`${TELEGRAM_API_BASE}/bot${token}/sendDocument`, {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });
      logPerf("telegram_api_delivery_ms", performance.now() - startedAt, res.ok, {
        method: "sendDocument",
        attempt,
        http_status: res.status,
      });
      if (attempt < maxRetries && (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504)) {
        const retryAfter = res.status === 429 ? await extractRetryAfterSeconds(res) : undefined;
        await new Promise((r) => setTimeout(r, computeRetryDelayMs(attempt, retryAfter)));
        continue;
      }
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        console.error(`[Telegram sendDocument Error] HTTP ${res.status}:`, data);
      }
      return data;
    } catch (err: any) {
      lastError = err;
      const canRetry = attempt < maxRetries && isSafePreDeliveryNetworkError(err);
      const isTimeout = err?.name === "AbortError" || err?.code === "UND_ERR_CONNECT_TIMEOUT";
      console.warn(
        `[Telegram sendDocument] Attempt ${attempt}/${maxRetries} failed (${isTimeout ? "Timeout" : err?.message}).${canRetry ? " Retrying..." : " Stopping."}`
      );
      if (!canRetry) {
        logPerf("telegram_api_delivery_ms", performance.now() - startedAt, false, {
          method: "sendDocument",
          attempt,
        });
        break;
      }
      await new Promise((r) => setTimeout(r, computeRetryDelayMs(attempt)));
    } finally {
      clearTimeout(timer);
    }
  }

  console.error(`[Telegram sendDocument Network Error]:`, lastError);
  return null;
}

export async function sendTelegramDocument(
  chatId: number,
  fileBuffer: Buffer,
  filename: string,
  caption?: string
) {
  const activeLoading = getActiveTelegramLoading();
  if (activeLoading && activeLoading.chatId === chatId && activeLoading.isActive()) {
    activeLoading.markMediaSent();
  }

  const pngResult = await uploadTelegramDocument(
    chatId,
    fileBuffer,
    filename,
    "image/png",
    caption,
    3,
    120000
  );
  if (pngResult?.ok) return pngResult;

  console.warn("[Telegram sendDocument] PNG upload failed, retrying with compressed JPEG...");
  try {
    const { createCanvas, loadImage } = await import("@napi-rs/canvas");
    const image = await loadImage(fileBuffer);
    const canvas = createCanvas(image.width, image.height);
    canvas.getContext("2d").drawImage(image, 0, 0);
    const jpegBuffer = canvas.toBuffer("image/jpeg", 80);
    const jpegFilename = filename.replace(/\.png$/i, ".jpg");
    console.log(`[Telegram sendDocument] Compressed JPEG size: ${jpegBuffer.length} bytes`);
    return await uploadTelegramDocument(
      chatId,
      jpegBuffer,
      jpegFilename,
      "image/jpeg",
      caption,
      2,
      60000
    );
  } catch (compressErr) {
    console.error("[Telegram sendDocument] JPEG fallback failed:", compressErr);
    return null;
  }
}

export async function sendTelegramAction(
  chatId: number,
  action: TelegramChatAction
) {
  const activeLoading = getActiveTelegramLoading();
  if (activeLoading && activeLoading.chatId === chatId && activeLoading.isActive()) {
    activeLoading.setAction(action);
    return;
  }
  await sendActionRaw(chatId, action);
}
