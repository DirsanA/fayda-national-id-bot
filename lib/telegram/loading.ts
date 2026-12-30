import { AsyncLocalStorage } from "node:async_hooks";

export const TELEGRAM_LOADING_MESSAGE = "\u23f3 Processing your request...";
export const TELEGRAM_TIMEOUT_MESSAGE =
  "\u26a0\ufe0f Your request timed out. Please try again.";
export const TELEGRAM_GENERIC_ERROR_MESSAGE =
  "\u26a0\ufe0f Something went wrong while processing your request. Please try again.";

export const DEFAULT_DEFERRED_LOADING_MS = 0;
export const DEFAULT_SPINNER_INTERVAL_MS = 1200;
const HOURGLASS_FRAMES = ["\u23f3", "\u231b"] as const;

export type TelegramChatAction = "typing" | "upload_photo" | "upload_document";

export interface TelegramLoadingTransport {
  send: (chatId: number, text: string, extra?: Record<string, any>) => Promise<any>;
  edit: (
    chatId: number,
    messageId: number,
    text: string,
    extra?: Record<string, any>,
    parseMode?: "Markdown"
  ) => Promise<any>;
  remove: (chatId: number, messageId: number) => Promise<any>;
  sendAction: (chatId: number, action: TelegramChatAction) => Promise<any>;
}

export interface TelegramLoadingSessionOptions {
  chatId: number;
  transport: TelegramLoadingTransport;
  text?: string;
  action?: TelegramChatAction;
  delayMs?: number;
  actionIntervalMs?: number;
  spinIntervalMs?: number;
  maxHoldMs?: number;
  preserveReplyKeyboard?: boolean;
}

type LoadingSessionState = "idle" | "active" | "completed" | "detached" | "failed";

export function hasReplyKeyboardMarkup(extra?: Record<string, any>): boolean {
  const markup = extra?.reply_markup;
  return Boolean(markup && typeof markup === "object" && "keyboard" in markup);
}

export function stripReplyKeyboardMarkup(extra?: Record<string, any>): Record<string, any> {
  if (!extra || !hasReplyKeyboardMarkup(extra)) return extra ? { ...extra } : {};
  const { reply_markup: _ignored, ...rest } = extra;
  return rest;
}

export function isStartOrRestartCommand(update: any): boolean {
  const message = update?.message || update?.edited_message;
  const text = typeof message?.text === "string" ? message.text.trim() : "";
  return /^\/(start|restart)(?:@[a-z0-9_]+)?$/i.test(text);
}

export function isRechargeCommandText(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const text = raw.trim();
  const lower = text.toLowerCase();
  return (
    text === "💳 Recharge (Upload Receipt)" ||
    text === "💳 Recharge" ||
    /^\/(recharge|topup)(?:@[a-z0-9_]+)?$/.test(lower) ||
    lower.includes("recharge")
  );
}

export function isRechargeUpdate(update: any): boolean {
  if (!update || update.callback_query) return false;
  const message = update.message || update.edited_message;
  if (!message || message.document || (Array.isArray(message.photo) && message.photo.length > 0)) {
    return false;
  }
  return isRechargeCommandText(message.text);
}

/**
 * Returns the delay before displaying the loading indicator.
 * Always 0ms for normal menu touches / commands so the loading indicator
 * appears immediately in parallel with DB/API work (non-blocking).
 * Recharge responses are hardcoded and require no DB lookup, so deferring
 * briefly sends the message in a single API call without loading/edit churn.
 */
export function getLoadingDelayMsForUpdate(update: any): number {
  if (isRechargeUpdate(update)) return 500;
  return 0;
}

export function getTelegramUpdateChatId(update: any): number | null {
  const message = update?.message || update?.edited_message || update?.callback_query?.message;
  const chatId = message?.chat?.id;
  return typeof chatId === "number" && Number.isFinite(chatId) ? chatId : null;
}

export function shouldShowTelegramLoading(update: any): boolean {
  if (!update || typeof update !== "object") return false;

  if (update.callback_query) {
    const cbChatId = update.callback_query?.message?.chat?.id;
    const cbData = update.callback_query?.data;
    return (
      typeof cbChatId === "number" &&
      Number.isFinite(cbChatId) &&
      typeof cbData === "string" &&
      cbData.length > 0
    );
  }

  const message = update.message || update.edited_message;
  const chatId = message?.chat?.id;
  if (typeof chatId !== "number" || !Number.isFinite(chatId)) return false;

  if (typeof message.text === "string" && message.text.trim().length > 0) return true;
  if (Array.isArray(message.photo) && message.photo.length > 0) return true;
  if (message.document && typeof message.document === "object") return true;

  return false;
}

export class TelegramLoadingSession {
  readonly chatId: number;
  readonly preserveReplyKeyboard: boolean;

  private readonly transport: TelegramLoadingTransport;
  private readonly text: string;
  private readonly delayMs: number;
  private readonly actionIntervalMs: number;
  private readonly spinIntervalMs: number;
  private readonly maxHoldMs: number;

  private state: LoadingSessionState = "idle";
  private messageId: number | null = null;
  private sendPromise: Promise<number | null> | null = null;
  private delayTimer: NodeJS.Timeout | null = null;
  private action: TelegramChatAction;
  private hasSentMedia = false;
  private actionTimer: NodeJS.Timeout | null = null;
  private spinTimer: NodeJS.Timeout | null = null;
  private inFlightSpin: Promise<void> | null = null;
  private safetyTimer: NodeJS.Timeout | null = null;
  private currentText: string;
  private currentParseMode: "Markdown" | undefined;
  private spinFrame = 0;

  constructor(options: TelegramLoadingSessionOptions) {
    this.chatId = options.chatId;
    this.transport = options.transport;
    this.text = options.text ?? TELEGRAM_LOADING_MESSAGE;
    this.currentText = this.text;
    this.action = options.action ?? "typing";
    this.delayMs = Math.max(0, options.delayMs ?? 0);
    this.actionIntervalMs = options.actionIntervalMs ?? 4500;
    this.spinIntervalMs = options.spinIntervalMs ?? DEFAULT_SPINNER_INTERVAL_MS;
    this.maxHoldMs = options.maxHoldMs ?? 240_000;
    this.preserveReplyKeyboard = Boolean(options.preserveReplyKeyboard);
  }

  isActive(): boolean {
    return this.state === "active";
  }

  hasStartedSend(): boolean {
    return this.sendPromise !== null;
  }

  getMessageId(): number | null {
    return this.messageId;
  }

  async getMessageIdAsync(): Promise<number | null> {
    if (this.messageId !== null) return this.messageId;
    if (!this.sendPromise) return null;
    try {
      return await this.sendPromise;
    } catch {
      return null;
    }
  }

  async start(): Promise<void> {
    if (this.state !== "idle") return;
    this.state = "active";

    if (this.maxHoldMs > 0) {
      this.safetyTimer = setTimeout(() => {
        void this.replaceWithError(TELEGRAM_TIMEOUT_MESSAGE);
      }, this.maxHoldMs);
      this.safetyTimer.unref?.();
    }

    if (this.delayMs > 0) {
      // Deferred loading: fast commands complete in a single round-trip with
      // zero loading message, typing indicator, or edit overhead.
      this.delayTimer = setTimeout(() => {
        this.delayTimer = null;
        this.beginSend();
      }, this.delayMs);
      this.delayTimer.unref?.();
      return;
    }

    // Immediate non-blocking send: runs in parallel with handler work so the
    // loading indicator never serially blocks DB/API calls.
    this.beginSend();
  }

  private beginSend(): void {
    if (this.state !== "active" || this.sendPromise) return;
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }

    void this.safeSendAction(this.action);

    if (this.actionIntervalMs > 0) {
      this.actionTimer = setInterval(() => {
        if (this.state !== "active") {
          this.clearTimers();
          return;
        }
        void this.safeSendAction(this.action);
      }, this.actionIntervalMs);
      this.actionTimer.unref?.();
    }

    this.sendPromise = (async () => {
      try {
        const res = await this.transport.send(this.chatId, this.text);
        const id = res?.result?.message_id;
        if (typeof id === "number") {
          if (this.state === "active") {
            this.messageId = id;
            this.startSpinner();
          }
          return id;
        }
        return null;
      } catch {
        // Loading indicator failures must never break request handling.
        return null;
      }
    })();
  }

  setAction(action: TelegramChatAction): void {
    const changed = this.action !== action;
    this.action = action;
    if (changed && this.state === "active" && this.sendPromise) {
      void this.safeSendAction(action);
    }
  }

  markMediaSent(): void {
    this.hasSentMedia = true;
  }

  async update(
    text: string,
    options?: {
      action?: TelegramChatAction;
      keepMessage?: boolean;
      parseMode?: "Markdown";
      extra?: Record<string, any>;
    }
  ): Promise<boolean> {
    if (options?.action) {
      this.action = options.action;
    }
    if (this.state !== "active") return false;

    // If a deferred loading send has not started yet, start sending the
    // progress message directly instead of a generic placeholder.
    if (!this.sendPromise) {
      if (this.delayTimer) {
        clearTimeout(this.delayTimer);
        this.delayTimer = null;
      }
      if (options?.action) void this.safeSendAction(options.action);
      if (this.actionIntervalMs > 0 && !this.actionTimer) {
        this.actionTimer = setInterval(() => {
          if (this.state !== "active") {
            this.clearTimers();
            return;
          }
          void this.safeSendAction(this.action);
        }, this.actionIntervalMs);
        this.actionTimer.unref?.();
      }
      this.sendPromise = (async () => {
        try {
          const res = await this.transport.send(
            this.chatId,
            text,
            options?.parseMode
              ? { parse_mode: options.parseMode, ...options.extra }
              : options?.extra
          );
          const id = res?.result?.message_id;
          if (typeof id === "number") {
            if (this.state === "active" && !options?.keepMessage) {
              this.messageId = id;
              this.currentText = text;
              this.currentParseMode = options?.parseMode;
              this.startSpinner();
            }
            return id;
          }
          return null;
        } catch {
          return null;
        }
      })();
      const sentId = await this.sendPromise;
      if (options?.keepMessage && sentId !== null) {
        this.messageId = null;
        this.sendPromise = null;
      }
      return sentId !== null;
    }

    if (options?.action) {
      void this.safeSendAction(options.action);
    }

    const msgId = await this.getMessageIdAsync();
    if (msgId === null || this.state !== "active") return false;

    // Stop any active spinner and wait for an in-flight frame so it can never
    // overwrite this message (e.g. "✅ Verified Name: ...").
    this.stopSpinner();
    if (this.inFlightSpin) await this.inFlightSpin;
    if (this.state !== "active") return false;

    try {
      const editExtra = stripReplyKeyboardMarkup(options?.extra);
      const res = await this.transport.edit(
        this.chatId,
        msgId,
        text,
        editExtra,
        options?.parseMode
      );
      if (res?.ok) {
        if (options?.keepMessage) {
          this.stopSpinner();
          this.messageId = null;
          this.sendPromise = null;
        } else {
          this.currentText = text;
          this.currentParseMode = options?.parseMode;
          this.startSpinner();
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async tryReplaceWithResponse(
    targetChatId: number,
    text: string,
    extra: Record<string, any>,
    parseMode: "Markdown" | undefined,
    fallbackSend: (chatId: number, text: string, extra?: Record<string, any>) => Promise<any>
  ): Promise<{ handled: boolean; result: any }> {
    if (targetChatId !== this.chatId || this.state !== "active") {
      return { handled: false, result: null };
    }

    // Claim completion synchronously before any async I/O so timers or cleanup
    // cannot race with the final response.
    this.state = "completed";
    this.clearTimers();
    const pendingSpin = this.inFlightSpin;
    const pendingSend = this.sendPromise;
    let msgId = this.messageId;
    this.messageId = null;
    this.sendPromise = null;
    if (pendingSpin) await pendingSpin;

    // Fast path: loading message was never sent (deferred timer cancelled in time).
    // Deliver the final response directly in a single Telegram API round-trip!
    if (msgId === null && !pendingSend) {
      const result = await fallbackSend(targetChatId, text, extra);
      return { handled: true, result };
    }

    if (msgId === null && pendingSend) {
      try {
        msgId = await pendingSend;
      } catch {
        msgId = null;
      }
    }

    if (msgId === null) {
      const result = await fallbackSend(targetChatId, text, extra);
      return { handled: true, result };
    }

    // If media was sent separately (e.g. preview photos or generated card),
    // send the final message below it and delete the loading message.
    if (this.hasSentMedia) {
      const result = await fallbackSend(targetChatId, text, extra);
      await this.safeRemove(msgId);
      return { handled: true, result };
    }

    // On /start or /restart, preserve the ReplyKeyboardMarkup so new users
    // receive the persistent menu keyboard.
    if (this.preserveReplyKeyboard && hasReplyKeyboardMarkup(extra)) {
      const result = await fallbackSend(targetChatId, text, extra);
      await this.safeRemove(msgId);
      return { handled: true, result };
    }

    const editExtra = stripReplyKeyboardMarkup(extra);
    try {
      const edited = await this.transport.edit(
        targetChatId,
        msgId,
        text,
        editExtra,
        parseMode
      );
      if (edited?.ok) {
        return { handled: true, result: edited };
      }
    } catch {
      // Fall through to sending a new message and removing the loading message.
    }

    const result = await fallbackSend(targetChatId, text, extra);
    await this.safeRemove(msgId);
    return { handled: true, result };
  }

  async replaceWithError(errorText: string): Promise<void> {
    if (this.state !== "active") return;
    this.state = "failed";
    this.clearTimers();
    const pendingSend = this.sendPromise;
    let msgId = this.messageId;
    this.messageId = null;
    this.sendPromise = null;

    if (msgId === null && pendingSend) {
      try {
        msgId = await pendingSend;
      } catch {
        msgId = null;
      }
    }

    if (msgId !== null) {
      try {
        const edited = await this.transport.edit(this.chatId, msgId, errorText);
        if (edited?.ok) return;
      } catch {
        // Fall through to send + delete.
      }
      try {
        await this.transport.send(this.chatId, errorText);
      } catch {
        // Best-effort error delivery.
      }
      await this.safeRemove(msgId);
      return;
    }

    try {
      await this.transport.send(this.chatId, errorText);
    } catch {
      // Best-effort error delivery.
    }
  }

  detach(): number | null {
    this.clearTimers();
    if (this.state !== "active") return null;
    this.state = "detached";
    const msgId = this.messageId;
    this.messageId = null;
    this.sendPromise = null;
    return msgId;
  }

  async cleanup(): Promise<void> {
    this.clearTimers();
    if (this.state !== "active") return;
    this.state = "completed";
    const pendingSend = this.sendPromise;
    let msgId = this.messageId;
    this.messageId = null;
    this.sendPromise = null;

    if (msgId === null && pendingSend) {
      try {
        msgId = await pendingSend;
      } catch {
        msgId = null;
      }
    }

    if (msgId !== null) {
      await this.safeRemove(msgId);
    }
  }

  private startSpinner(): void {
    this.stopSpinner();
    if (this.state !== "active" || this.spinIntervalMs <= 0) return;
    if (!this.currentText.startsWith(HOURGLASS_FRAMES[0]) && !this.currentText.startsWith(HOURGLASS_FRAMES[1])) {
      return;
    }

    this.spinFrame = this.currentText.startsWith(HOURGLASS_FRAMES[1]) ? 1 : 0;
    this.spinTimer = setInterval(() => {
      if (this.state !== "active" || this.messageId === null) {
        this.stopSpinner();
        return;
      }
      if (this.inFlightSpin) return;
      this.spinFrame = (this.spinFrame + 1) % HOURGLASS_FRAMES.length;
      const nextText = HOURGLASS_FRAMES[this.spinFrame] + this.currentText.slice(1);
      const targetId = this.messageId;
      const spinReq = this.transport
        .edit(this.chatId, targetId, nextText, {}, this.currentParseMode)
        .then((res) => {
          if (!res?.ok) {
            this.stopSpinner();
          }
        })
        .catch(() => {
          this.stopSpinner();
        })
        .finally(() => {
          if (this.inFlightSpin === spinReq) {
            this.inFlightSpin = null;
          }
        });
      this.inFlightSpin = spinReq;
    }, this.spinIntervalMs);
    this.spinTimer.unref?.();
  }

  private stopSpinner(): void {
    if (this.spinTimer) {
      clearInterval(this.spinTimer);
      this.spinTimer = null;
    }
  }

  private clearTimers(): void {
    this.stopSpinner();
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
    if (this.actionTimer) {
      clearInterval(this.actionTimer);
      this.actionTimer = null;
    }
    if (this.safetyTimer) {
      clearTimeout(this.safetyTimer);
      this.safetyTimer = null;
    }
  }

  private async safeSendAction(action: TelegramChatAction): Promise<void> {
    try {
      await this.transport.sendAction(this.chatId, action);
    } catch {
      // Best-effort typing/upload indicator.
    }
  }

  private async safeRemove(messageId: number): Promise<void> {
    try {
      await this.transport.remove(this.chatId, messageId);
    } catch {
      // Best-effort loading message cleanup.
    }
  }
}

const loadingStorage = new AsyncLocalStorage<TelegramLoadingSession>();

export function runWithTelegramLoading<T>(
  session: TelegramLoadingSession,
  fn: () => Promise<T>
): Promise<T> {
  return loadingStorage.run(session, fn);
}

export function getActiveTelegramLoading(): TelegramLoadingSession | undefined {
  return loadingStorage.getStore();
}

export function hasActiveTelegramLoading(): boolean {
  const session = loadingStorage.getStore();
  return Boolean(session && session.isActive());
}

export function detachActiveTelegramLoading(): number | null {
  const session = loadingStorage.getStore();
  return session ? session.detach() : null;
}

export function getActiveTelegramLoadingMessageId(): number | null {
  const session = loadingStorage.getStore();
  return session && session.isActive() ? session.getMessageId() : null;
}

export async function getActiveTelegramLoadingMessageIdAsync(): Promise<number | null> {
  const session = loadingStorage.getStore();
  return session && session.isActive() ? session.getMessageIdAsync() : null;
}
