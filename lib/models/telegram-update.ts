import { getDb } from "@/lib/mongodb";

let indexPromise: Promise<void> | null = null;

interface TelegramUpdateDocument {
  _id: string;
  updateId: number;
  expiresAt: Date;
}

async function getUpdatesCollection() {
  const db = await getDb();
  const collection = db.collection<TelegramUpdateDocument>("telegram_updates");
  if (!indexPromise) {
    indexPromise = collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
      .then(() => undefined)
      .catch((error) => {
        indexPromise = null;
        throw error;
      });
  }
  await indexPromise;
  return collection;
}

/** Claims an update once across all Vercel instances. */
export async function claimTelegramUpdate(updateId: number): Promise<boolean> {
  const collection = await getUpdatesCollection();
  try {
    await collection.insertOne({
      _id: String(updateId),
      updateId,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    return true;
  } catch (error: any) {
    if (error?.code === 11000) return false;
    throw error;
  }
}

