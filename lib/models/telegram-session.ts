import { getDb } from "@/lib/mongodb";
import type { UserSession } from "@/lib/telegram/session-store";

interface TelegramSessionDocument {
  telegramUserId: number;
  session: UserSession;
  updatedAt: Date;
  expiresAt: Date;
}

let indexPromise: Promise<void> | null = null;
const SESSION_TTL_MS = 10 * 60 * 1000;

async function getSessionsCollection() {
  const db = await getDb();
  const collection = db.collection<TelegramSessionDocument>("telegram_sessions");
  if (!indexPromise) {
    indexPromise = Promise.all([
      collection.createIndex({ telegramUserId: 1 }, { unique: true }),
      collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]).then(() => undefined).catch((error) => {
      indexPromise = null;
      throw error;
    });
  }
  await indexPromise;
  return collection;
}

export async function loadTelegramSession(userId: number): Promise<UserSession | null> {
  const collection = await getSessionsCollection();
  const document = await collection.findOne({ telegramUserId: userId });
  if (!document || document.expiresAt.getTime() <= Date.now()) {
    if (document) await collection.deleteOne({ telegramUserId: userId });
    return null;
  }
  return document.session;
}

export async function saveTelegramSession(session: UserSession): Promise<void> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const collection = await getSessionsCollection();
  const filter = {
    telegramUserId: session.userId,
    $or: [
      { "session.updatedAt": { $lte: session.updatedAt } },
      { "session.updatedAt": { $exists: false } },
    ],
  };
  const update = {
    $set: {
      session,
      updatedAt: now,
      expiresAt,
    },
    $setOnInsert: { telegramUserId: session.userId },
  };
  try {
    await collection.updateOne(filter, update, { upsert: true });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    await collection.updateOne(filter, { $set: update.$set }, { upsert: false });
  }
}

export async function releaseTelegramPdfSession(
  userId: number,
  chatId: number,
  jobId: string
): Promise<boolean> {
  const nowMs = Date.now();
  const now = new Date(nowMs);
  const expiresAt = new Date(nowMs + SESSION_TTL_MS);
  const collection = await getSessionsCollection();
  const res = await collection.updateOne(
    {
      telegramUserId: userId,
      "session.state": "PROCESSING_PDF",
      "session.chatId": chatId,
      $or: [
        { "session.activePdfJobId": jobId },
        { "session.activePdfJobId": { $exists: false } },
        { "session.activePdfJobId": null },
        { "session.activePdfJobId": "" },
      ],
    },
    {
      $set: {
        "session.state": "IDLE",
        "session.updatedAt": nowMs,
        updatedAt: now,
        expiresAt,
      },
      $unset: {
        "session.fanNumber": "",
        "session.faydaSession": "",
        "session.phone": "",
        "session.activeRequestId": "",
        "session.activePdfJobId": "",
        "session.pdfAttemptId": "",
        "session.setupFlow": "",
        "session.pendingVerifiedIdData": "",
        "session.pendingDemoCard": "",
        "session.editingDemoField": "",
      },
    }
  );
  return res.modifiedCount === 1;
}

