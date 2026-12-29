import { AsyncLocalStorage } from "node:async_hooks";

export const TELEGRAM_LOADING_MESSAGE = "\u23f3 Processing your request...";
export const TELEGRAM_TIMEOUT_MESSAGE =
  "\u26a0\ufe0f Your request timed out. Please try again.";
export const TELEGRAM_GENERIC_ERROR_MESSAGE =
  "\u26a0\ufe0f Something went wrong while processing your request. Please try again.";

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
  actionIntervalMs?: number;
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
  private readonly actionIntervalMs: number;
  private readonly maxHoldMs: number;

  private state: LoadingSessionState = "idle";
  private messageId: number | null = null;
  private action: TelegramChatAction;
  private hasSentMedia = false;
  private actionTimer: NodeJS.Timeout | null = null;
  private safetyTimer: NodeJS.Timeout | null = null;

  constructor(options: TelegramLoadingSessionOptions) {
    this.chatId = options.chatId;
    this.transport = options.transport;
    this.text = options.text ?? TELEGRAM_LOADING_MESSAGE;
    this.action = options.action ?? "typing";
    this.actionIntervalMs = options.actionIntervalMs ?? 4500;
    this.maxHoldMs = options.maxHoldMs ?? 240_000;
    this.preserveReplyKeyboard = Boolean(options.preserveReplyKeyboard);
  }

  isActive(): boolean {
    return this.state === "active";
  }

  getMessageId(): number | null {
    return this.messageId;
  }

  async start(): Promise<void> {
    if (this.state !== "idle") return;
    this.state = "active";

    // Start keep-alive chat action immediately alongside the loading message.
    void this.safeSendAction(this.action);

    try {
      const res = await this.transport.send(this.chatId, this.text);
      const id = res?.result?.message_id;
      if (this.state === "active" && typeof id === "number") {
        this.messageId = id;
      } else if (this.state !== "active" && typeof id === "number") {
        await this.safeRemove(id);
      }
    } catch {
      // Loading indicator failures must never break request handling.
    }

    if (this.state !== "active") return;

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

    if (this.maxHoldMs > 0) {
      this.safetyTimer = setTimeout(() => {
        void this.replaceWithError(TELEGRAM_TIMEOUT_MESSAGE);
      }, this.maxHoldMs);
      this.safetyTimer.unref?.();
    }
  }

  setAction(action: TelegramChatAction): void {
    const changed = this.action !== action;
    this.action = action;
    if (changed && this.state === "active") {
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
      this.setAction(options.action);
    }
    if (this.state !== "active") return false;

    const msgId = this.messageId;
    if (msgId === null) return false;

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
          this.messageId = null;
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
    const msgId = this.messageId;
    this.messageId = null;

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
    const msgId = this.messageId;
    this.messageId = null;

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
    return msgId;
  }

  async cleanup(): Promise<void> {
    this.clearTimers();
    if (this.state !== "active") return;
    this.state = "completed";
    const msgId = this.messageId;
    this.messageId = null;
    if (msgId !== null) {
      await this.safeRemove(msgId);
    }
  }

  private clearTimers(): void {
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
