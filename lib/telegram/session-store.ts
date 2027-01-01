import fs from "fs";
import path from "path";
import os from "os";

import type { DemoCardData } from "@/lib/pdf-extractor/demo-card-data";
import type { CardPhotoStyle, EthiopianIdData } from "@/types/id-card";
import { loadTelegramSession, saveTelegramSession } from "@/lib/models/telegram-session";

export type SessionState =
  | "IDLE"
  | "SELECTING_TEMPLATE"
  | "SELECTING_PHOTO_STYLE"
  | "WAITING_FOR_FAN"
  | "REQUESTING_OTP"
  | "WAITING_FOR_OTP"
  | "VERIFYING_OTP"
  | "GENERATING_CARD"
  | "WAITING_FOR_PDF"
  | "PROCESSING_PDF"
  | "REVIEWING_PDF_CARD"
  | "EDITING_PDF_FIELD"
  | "COMPLETED"
  | "CANCELLED";

export interface UserSession {
  userId: number;
  chatId: number;
  state: SessionState;
  fanNumber?: string;
  faydaSession?: string;
  phone?: string;
  updatedAt: number;
  requestCount: number;
  lastRequestTime: number;
  activeRequestId?: string;
  activePdfJobId?: string;
  pdfAttemptId?: string;
  setupFlow?: "print" | "pdf";
  pendingVerifiedIdData?: EthiopianIdData;
  cardTemplate?: "template1" | "template2" | "template3" | "template4" | "template5" | "template6";
  photoStyle?: CardPhotoStyle;
  pendingDemoCard?: DemoCardData;
  editingDemoField?: string;
}

// Ephemeral in-memory media buffers strictly isolated per Telegram userId.
// Never persisted to disk JSON; cleared on cancel/expire/new upload.
const globalForMedia = globalThis as unknown as {
  pendingDemoMedia?: Map<number, { photoBuffer?: Buffer; updatedAt: number }>;
};
if (!globalForMedia.pendingDemoMedia) {
  globalForMedia.pendingDemoMedia = new Map();
}

const MAX_PENDING_MEDIA = 100;
const PENDING_MEDIA_TTL_MS = 10 * 60 * 1000;

function boundPendingDemoMedia(now: number) {
  const map = globalForMedia.pendingDemoMedia!;
  for (const [uid, entry] of map) {
    if (now - entry.updatedAt > PENDING_MEDIA_TTL_MS) {
      entry.photoBuffer?.fill(0);
      map.delete(uid);
    }
  }
  while (map.size >= MAX_PENDING_MEDIA) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.get(oldest)?.photoBuffer?.fill(0);
    map.delete(oldest);
  }
}

export function setPendingDemoMedia(
  userId: number,
  media: { photoBuffer?: Buffer }
) {
  const now = Date.now();
  boundPendingDemoMedia(now);
  globalForMedia.pendingDemoMedia!.set(userId, { ...media, updatedAt: now });
}

export function getPendingDemoMedia(
  userId: number
): { photoBuffer?: Buffer } | undefined {
  const entry = globalForMedia.pendingDemoMedia!.get(userId);
  if (!entry) return undefined;
  if (Date.now() - entry.updatedAt > PENDING_MEDIA_TTL_MS) {
    entry.photoBuffer?.fill(0);
    globalForMedia.pendingDemoMedia!.delete(userId);
    return undefined;
  }
  return entry;
}

export function clearPendingDemoMedia(userId: number) {
  const entry = globalForMedia.pendingDemoMedia?.get(userId);
  entry?.photoBuffer?.fill(0);
  globalForMedia.pendingDemoMedia?.delete(userId);
}

// In-memory mutex locks per user to prevent concurrent race conditions
const userLocks = new Set<number>();

export function acquireUserLock(userId: number): boolean {
  if (userLocks.has(userId)) {
    return false;
  }
  userLocks.add(userId);
  return true;
}

export function releaseUserLock(userId: number) {
  userLocks.delete(userId);
}

// TTL: Sessions expire after 10 minutes of inactivity
const SESSION_TTL_MS = 10 * 60 * 1000;
// Rate limit: Max 15 messages/requests per minute per user
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 15;

// File-based persistent session store for serverless & local development environments.
// On Vercel / AWS Lambda, process.cwd() is read-only. We use os.tmpdir() so it works without crashing.
const STORAGE_DIR = path.join(os.tmpdir(), "national_id_sessions");
const SESSIONS_FILE = path.join(STORAGE_DIR, "telegram_sessions.json");

function ensureStorageDir() {
  try {
    if (!fs.existsSync(STORAGE_DIR)) {
      fs.mkdirSync(STORAGE_DIR, { recursive: true });
    }
  } catch (err) {
    // Non-fatal warning if /tmp creation fails; in-memory fallback will handle it
    console.warn("Notice: Session storage dir creation skipped or in-memory fallback:", err);
  }
}

function loadSessions(): Map<number, UserSession> {
  const map = new Map<number, UserSession>();
  try {
    ensureStorageDir();
    if (fs.existsSync(SESSIONS_FILE)) {
      const raw = fs.readFileSync(SESSIONS_FILE, "utf-8");
      const list: UserSession[] = JSON.parse(raw);
      const now = Date.now();
      for (const item of list) {
        // Discard expired sessions on load
        if (now - item.updatedAt < SESSION_TTL_MS) {
          map.set(item.userId, item);
        }
      }
    }
  } catch (err) {
    console.warn("Failed to read session file, initializing empty:", err);
  }
  return map;
}

// Attach in-memory session map to globalThis so Next.js hot module reloads (HMR) during dev do not wipe active sessions
const MAX_CACHED_SESSIONS = 5000;

const globalForSessions = globalThis as unknown as {
  inMemorySessions?: Map<number, UserSession>;
  lastRemoteSyncAt?: Map<number, number>;
  saveTimeout?: NodeJS.Timeout | null;
  isSaving?: boolean;
  pendingFileWrite?: Promise<void>;
  fileWriteAgain?: boolean;
  cachedFileSessions?: Map<number, UserSession>;
  cachedFileLoadAt?: number;
};

if (!globalForSessions.inMemorySessions) {
  globalForSessions.inMemorySessions = loadSessions();
}
if (!globalForSessions.lastRemoteSyncAt) {
  globalForSessions.lastRemoteSyncAt = new Map();
}
const inMemorySessions = globalForSessions.inMemorySessions;
const lastRemoteSyncAt = globalForSessions.lastRemoteSyncAt;
const persistenceQueue = new Map<number, Promise<void>>();
const inFlightHydrations = new Map<string, Promise<UserSession>>();

function boundSessionCaches() {
  if (inMemorySessions.size <= MAX_CACHED_SESSIONS && lastRemoteSyncAt.size <= MAX_CACHED_SESSIONS) return;
  const now = Date.now();
  for (const [uid, s] of inMemorySessions) {
    if (now - s.updatedAt > SESSION_TTL_MS) inMemorySessions.delete(uid);
  }
  for (const uid of lastRemoteSyncAt.keys()) {
    if (!inMemorySessions.has(uid)) lastRemoteSyncAt.delete(uid);
  }
  while (inMemorySessions.size > MAX_CACHED_SESSIONS) {
    const oldest = inMemorySessions.keys().next().value;
    if (oldest === undefined) break;
    inMemorySessions.delete(oldest);
    lastRemoteSyncAt.delete(oldest);
  }
  while (lastRemoteSyncAt.size > MAX_CACHED_SESSIONS) {
    const oldest = lastRemoteSyncAt.keys().next().value;
    if (oldest === undefined) break;
    lastRemoteSyncAt.delete(oldest);
  }
}

function remoteSyncTtlForState(state: SessionState): number {
  if (state === "PROCESSING_PDF") return 2000;
  if (state === "IDLE" || state === "COMPLETED" || state === "CANCELLED") return 15000;
  return 5000;
}

function queuePersistentSession(session: UserSession) {
  const snapshot: UserSession = { ...session };
  const previous = persistenceQueue.get(snapshot.userId) || Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => saveTelegramSession(snapshot))
    .catch((err) => {
      console.warn(`[Session] Failed to persist session for user ${snapshot.userId}:`, err);
    });
  persistenceQueue.set(snapshot.userId, next);
  void next.finally(() => {
    if (persistenceQueue.get(snapshot.userId) === next) persistenceQueue.delete(snapshot.userId);
  });
}

export async function flushSessionPersistence(userId: number): Promise<void> {
  const pending = persistenceQueue.get(userId);
  if (pending) {
    await pending;
  }
}

export async function hydrateSession(
  userId: number,
  chatId: number,
  options?: { force?: boolean }
): Promise<UserSession> {
  const now = Date.now();
  const local = inMemorySessions.get(userId);
  if (
    !options?.force &&
    local &&
    now - local.updatedAt <= SESSION_TTL_MS &&
    now - (lastRemoteSyncAt.get(userId) || 0) < remoteSyncTtlForState(local.state)
  ) {
    return local;
  }

  const key = `${userId}:${chatId}`;
  const existing = inFlightHydrations.get(key);
  if (existing) return existing;

  const run = (async () => {
    try {
      const localBefore = inMemorySessions.get(userId)?.updatedAt ?? 0;
      const remote = await loadTelegramSession(userId);
      const latestLocal = inMemorySessions.get(userId);
      lastRemoteSyncAt.set(userId, Date.now());
      const remoteValid = Boolean(remote && Date.now() - remote.updatedAt <= SESSION_TTL_MS);
      const changedLocallyDuringRead = Boolean(latestLocal && latestLocal.updatedAt > localBefore);
      if (
        remoteValid &&
        remote &&
        ((options?.force && !changedLocallyDuringRead) ||
          !latestLocal ||
          remote.updatedAt > latestLocal.updatedAt)
      ) {
        // Preserve remote.updatedAt so a hydrated stale copy never looks newer
        // than a subsequent write made on another serverless instance.
        const hydrated = { ...remote, chatId };
        inMemorySessions.set(userId, hydrated);
        boundSessionCaches();
        return hydrated;
      }
      if (latestLocal && (!remote || latestLocal.updatedAt >= remote.updatedAt)) {
        return latestLocal;
      }
    } catch {
      // Local memory/file fallback keeps development usable if MongoDB is down.
    }
    return getSession(userId, chatId);
  })();

  inFlightHydrations.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlightHydrations.get(key) === run) inFlightHydrations.delete(key);
  }
}

function loadSessionsCached(): Map<number, UserSession> {
  const now = Date.now();
  if (globalForSessions.cachedFileSessions && now - (globalForSessions.cachedFileLoadAt || 0) < 2000) {
    return globalForSessions.cachedFileSessions;
  }
  const loaded = loadSessions();
  globalForSessions.cachedFileSessions = loaded;
  globalForSessions.cachedFileLoadAt = now;
  return loaded;
}

function saveSessionsNow(): Promise<void> {
  globalForSessions.fileWriteAgain = true;
  if (globalForSessions.pendingFileWrite) return globalForSessions.pendingFileWrite;

  const run = (async () => {
    try {
      do {
        globalForSessions.fileWriteAgain = false;
        ensureStorageDir();
        const now = Date.now();
        const validSessions = Array.from(inMemorySessions.values()).filter(
          (s) => now - s.updatedAt < SESSION_TTL_MS
        );
        const payload = JSON.stringify(validSessions);
        const tmpFile = `${SESSIONS_FILE}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmpFile, payload, "utf-8");
        await fs.promises.rename(tmpFile, SESSIONS_FILE);
        globalForSessions.cachedFileSessions = undefined;
      } while (globalForSessions.fileWriteAgain);
    } catch (err) {
      console.error("Failed to write sessions to file:", err);
    }
  })();

  globalForSessions.pendingFileWrite = run;
  void run.finally(() => {
    if (globalForSessions.pendingFileWrite === run) globalForSessions.pendingFileWrite = undefined;
  });
  return run;
}

function scheduleSaveSessions() {
  if (globalForSessions.saveTimeout) return;
  globalForSessions.saveTimeout = setTimeout(() => {
    globalForSessions.saveTimeout = null;
    void saveSessionsNow();
  }, 100);
  globalForSessions.saveTimeout.unref?.();
}

export function getSession(userId: number, chatId: number): UserSession {
  const now = Date.now();
  let session = inMemorySessions.get(userId);

  // If not found in memory, try refreshing from file before creating a blank IDLE session
  if (!session) {
    const fileSessions = loadSessionsCached();
    const fromFile = fileSessions.get(userId);
    if (fromFile && now - fromFile.updatedAt <= SESSION_TTL_MS) {
      session = { ...fromFile };
      inMemorySessions.set(userId, session);
    }
  }

  if (!session || now - session.updatedAt > SESSION_TTL_MS) {
    session = {
      userId,
      chatId,
      state: "IDLE",
      updatedAt: now,
      requestCount: 0,
      lastRequestTime: now,
    };
    inMemorySessions.set(userId, session);
    boundSessionCaches();
    scheduleSaveSessions();
  }

  return session;
}

export function updateSession(userId: number, partial: Partial<UserSession>): UserSession {
  const current = inMemorySessions.get(userId) || {
    userId,
    chatId: partial.chatId || userId,
    state: "IDLE" as SessionState,
    updatedAt: Date.now(),
    requestCount: 0,
    lastRequestTime: Date.now(),
  };

  const updated: UserSession = {
    ...current,
    ...partial,
    // Keep updatedAt strictly monotonic so back-to-back state transitions in the
    // same millisecond (e.g. clearSessionData -> updateSession) never tie.
    updatedAt: Math.max(Date.now(), (current.updatedAt || 0) + 1),
  };

  inMemorySessions.set(userId, updated);
  boundSessionCaches();
  queuePersistentSession(updated);

  // For critical OTP state transitions, save immediately to disk so hot-reloads or restarts never lose OTP state
  if (
    partial.state === "SELECTING_TEMPLATE" ||
    partial.state === "SELECTING_PHOTO_STYLE" ||
    partial.state === "WAITING_FOR_OTP" ||
    partial.state === "WAITING_FOR_FAN" ||
    partial.state === "VERIFYING_OTP" ||
    partial.state === "WAITING_FOR_PDF" ||
    partial.state === "PROCESSING_PDF" ||
    partial.state === "REVIEWING_PDF_CARD" ||
    partial.state === "EDITING_PDF_FIELD"
  ) {
    void saveSessionsNow();
  } else {
    scheduleSaveSessions();
  }

  return updated;
}

export function clearSessionData(userId: number) {
  clearPendingDemoMedia(userId);
  const session = inMemorySessions.get(userId);
  if (session) {
    session.state = "IDLE";
    delete session.fanNumber;
    delete session.faydaSession;
    delete session.phone;
    delete session.activeRequestId;
    delete session.activePdfJobId;
    delete session.pdfAttemptId;
    delete session.setupFlow;
    delete session.pendingVerifiedIdData;
    delete session.pendingDemoCard;
    delete session.editingDemoField;
    session.updatedAt = Math.max(Date.now(), (session.updatedAt || 0) + 1);
    queuePersistentSession(session);
    void saveSessionsNow();
  }
}

export function checkRateLimit(userId: number): boolean {
  const now = Date.now();
  const session = inMemorySessions.get(userId);
  if (!session) return true;

  if (now - session.lastRequestTime > RATE_LIMIT_WINDOW_MS) {
    session.requestCount = 1;
    session.lastRequestTime = now;
  } else {
    session.requestCount += 1;
  }

  // No need to persist file on pure rate limit increment unless updated
  return session.requestCount <= MAX_REQUESTS_PER_WINDOW;
}
