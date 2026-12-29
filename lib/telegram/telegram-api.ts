import {
  getActiveTelegramLoading,
  getTelegramUpdateChatId,
  isStartOrRestartCommand,
  shouldShowTelegramLoading,
  stripReplyKeyboardMarkup,
  TelegramLoadingSession,
  type TelegramChatAction,
} from "@/lib/telegram/loading";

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

export async function fetchWithRetry(url: string, options: RequestInit, maxRetries = 3, timeoutMs = 25000): Promise<Response> {
  const startedAt = performance.now();
  const apiMethod = url.slice(url.lastIndexOf("/") + 1).split("?")[0];
  let lastError: any = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(url, {
        ...options,
        signal: controller.signal,
      });
      console.info(JSON.stringify({
        metric: "telegram_api_delivery_ms",
        method: apiMethod,
        duration_ms: Math.round(performance.now() - startedAt),
        attempt,
        http_ok: res.ok,
      }));
      return res;
    } catch (err: any) {
      lastError = err;
      const isTimeout = err?.name === "AbortError" || err?.code === "UND_ERR_CONNECT_TIMEOUT";
      console.warn(`[Network] Attempt ${attempt}/${maxRetries} failed (${isTimeout ? "Timeout" : err?.message}). Retrying...`);
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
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
      const { parse_mode: _ignoredParseMode, ...plainExtra } = extra;
      const fallback = await sendPlainMessageRaw(chatId, text, plainExtra);
      if (fallback?.ok) return fallback;
      console.error(`[Telegram plain-text fallback failed] chat=${chatId}:`, fallback);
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

    try {
      const res = await fetch(`${TELEGRAM_API_BASE}/bot${token}/sendDocument`, {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        console.error(`[Telegram sendDocument Error] HTTP ${res.status}:`, data);
      }
      return data;
    } catch (err: any) {
      lastError = err;
      const isTimeout = err?.name === "AbortError" || err?.code === "UND_ERR_CONNECT_TIMEOUT";
      console.warn(`[Telegram sendDocument] Attempt ${attempt}/${maxRetries} failed (${isTimeout ? "Timeout" : err?.message}). Retrying...`);
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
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
