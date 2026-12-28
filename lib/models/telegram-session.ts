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
  await collection.updateOne(
    { telegramUserId: session.userId },
    {
      $set: {
        session,
        updatedAt: now,
        expiresAt,
      },
      $setOnInsert: { telegramUserId: session.userId },
    },
    { upsert: true }
  );
}

