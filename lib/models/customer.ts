import { getDb } from "@/lib/mongodb";
import type { Collection, Document } from "mongodb";
import type { CardPhotoStyle } from "@/types/id-card";

export interface CustomerDocument {
  telegramUserId: number;
  telegramUsername?: string;
  faydaApiKey?: string;
  balance: number; // Admin-managed verification quota
  usedCount?: number; // Total verifications consumed
  cardTemplate?: "template1" | "template2" | "template3" | "template4" | "template5" | "template6";
  photoStyle?: CardPhotoStyle;
  pdfFreeTrialsGranted?: number;
  pdfFreeTrialsUsed?: number;
  pdfFreeTrialsRevoked?: number;
  pdfFreeTrialsReserved?: number;
  pdfCredits?: number;
  pdfCreditsReserved?: number;
  pdfSuccessfulExtractions?: number;
  pdfReservations?: Array<{ requestId: string; creditType: "free_trial" | "pdf_credit"; reservedAt: Date; telegramUpdateId?: string; telegramFileId?: string }>;
  pdfFinalizedRequestIds?: string[];
  pdfReleasedRequestIds?: string[];
  pdfAdminAdjustmentIds?: string[];
  pdfAdminAdjustmentRecords?: Array<{ requestId: string; adjustment: number; freeTrialAdjustment: number }>;
  createdAt: Date;
  updatedAt: Date;
}

let indexEnsuredPromise: Promise<void> | null = null;
let customerSortIndexPromise: Promise<void> | null = null;

async function ensureCustomerSortIndex(col: Collection<CustomerDocument>) {
  if (!customerSortIndexPromise) {
    customerSortIndexPromise = col.createIndex({ updatedAt: -1 }).then(() => undefined).catch((err) => {
      customerSortIndexPromise = null;
      console.warn("[MongoDB] Customer updatedAt index could not be ensured; continuing without it:", err);
    });
  }
  await customerSortIndexPromise;
}

/**
 * Safely inspects the customers collection and creates a unique index on
 * `telegramUserId` if an equivalent index does not already exist.
 * Checks for and resolves duplicate IDs before index creation to ensure data safety.
 */
async function ensureCustomerIndexes(col: Collection<CustomerDocument>): Promise<void> {
  try {
    const existingIndexes = await col.indexes();
    
    // Check if an equivalent unique index on telegramUserId already exists
    const hasEquivalentIndex = existingIndexes.some(
      (idx) =>
        idx.key &&
        Boolean(idx.key.telegramUserId) &&
        idx.unique === true
    );

    if (hasEquivalentIndex) {
      return;
    }

    // Check for duplicate telegramUserId entries before creating unique index
    const duplicates = await col
      .aggregate<{ _id: number; count: number; docIds: any[] }>([
        { $match: { telegramUserId: { $exists: true, $ne: null } } },
        {
          $group: {
            _id: "$telegramUserId",
            count: { $sum: 1 },
            docIds: { $push: "$_id" },
          },
        },
        { $match: { count: { $gt: 1 } } },
      ])
      .toArray();

    // Safely handle duplicate entries: preserve the newest record and purge stale duplicates
    if (duplicates.length > 0) {
      console.warn(`[MongoDB] Detected ${duplicates.length} duplicate telegramUserId groups. Resolving safely...`);
      for (const group of duplicates) {
        const docs = await col
          .find({ telegramUserId: group._id })
          .sort({ updatedAt: -1, _id: -1 })
          .toArray();

        // Keep docs[0] (most recently updated), remove the rest
        const staleDocIds = docs.slice(1).map((d) => d._id);
        if (staleDocIds.length > 0) {
          await col.deleteMany({ _id: { $in: staleDocIds } });
        }
      }
    }

    // Create unique index (sparse ensures safety if any document lacks telegramUserId)
    await col.createIndex({ telegramUserId: 1 }, { unique: true, sparse: true });
  } catch (err) {
    // Reset promise on error so subsequent requests can retry
    indexEnsuredPromise = null;
    console.error("[MongoDB] Failed to ensure unique index on telegramUserId:", err);
  }
}

export async function getCustomersCollection(): Promise<Collection<CustomerDocument>> {
  const db = await getDb();
  const col = db.collection<CustomerDocument>("customers");

  // Lightweight single-flight index initialization
  if (!indexEnsuredPromise) {
    indexEnsuredPromise = ensureCustomerIndexes(col);
  }
  await indexEnsuredPromise;
  await ensureCustomerSortIndex(col);

  return col;
}

const PREFERENCE_CACHE_TTL_MS = 30_000;
const MAX_CACHED_PREFERENCES = 2000;
const CUSTOMER_LOOKUP_PROJECTION = {
  telegramUserId: 1,
  telegramUsername: 1,
  faydaApiKey: 1,
  balance: 1,
  usedCount: 1,
  cardTemplate: 1,
  photoStyle: 1,
  pdfFreeTrialsGranted: 1,
  pdfFreeTrialsUsed: 1,
  pdfFreeTrialsRevoked: 1,
  pdfFreeTrialsReserved: 1,
  pdfCredits: 1,
  pdfCreditsReserved: 1,
  pdfSuccessfulExtractions: 1,
  createdAt: 1,
  updatedAt: 1,
};

const BALANCE_SUMMARY_PROJECTION = {
  telegramUserId: 1,
  telegramUsername: 1,
  balance: 1,
  usedCount: 1,
  pdfFreeTrialsGranted: 1,
  pdfFreeTrialsUsed: 1,
  pdfFreeTrialsRevoked: 1,
  pdfFreeTrialsReserved: 1,
  pdfCredits: 1,
  pdfCreditsReserved: 1,
  pdfSuccessfulExtractions: 1,
};

type CustomerPreferences = {
  cardTemplate?: CustomerDocument["cardTemplate"];
  photoStyle?: CardPhotoStyle;
};

// Only non-sensitive visual preferences are cached.
// Balances, PDF credits, transactions, and API keys are NEVER cached.
const preferenceCache = new Map<number, { value: CustomerPreferences; expires: number }>();
const preferenceCacheVersions = new Map<number, number>();
const inFlightPreferences = new Map<number, Promise<CustomerPreferences>>();

function bumpPreferenceCacheVersion(telegramUserId?: number) {
  if (telegramUserId !== undefined) {
    preferenceCacheVersions.set(telegramUserId, (preferenceCacheVersions.get(telegramUserId) ?? 0) + 1);
  } else {
    for (const id of new Set([...preferenceCache.keys(), ...inFlightPreferences.keys(), ...preferenceCacheVersions.keys()])) {
      preferenceCacheVersions.set(id, (preferenceCacheVersions.get(id) ?? 0) + 1);
    }
  }
}

function boundPreferenceCache(now: number) {
  for (const [id, entry] of preferenceCache) {
    if (now >= entry.expires) preferenceCache.delete(id);
  }
  while (preferenceCache.size >= MAX_CACHED_PREFERENCES) {
    const oldest = preferenceCache.keys().next().value;
    if (oldest === undefined) break;
    preferenceCache.delete(oldest);
  }
}

export function invalidateCustomerCache(telegramUserId?: number) {
  bumpPreferenceCacheVersion(telegramUserId);
  if (telegramUserId !== undefined) {
    preferenceCache.delete(telegramUserId);
    inFlightPreferences.delete(telegramUserId);
  } else {
    preferenceCache.clear();
    inFlightPreferences.clear();
  }
}

/**
 * Always reads authoritative customer state (including balances, PDF credits,
 * and API keys) directly from MongoDB with minimal field projection.
 */
export async function findCustomerByTelegramId(
  telegramUserId: number
): Promise<CustomerDocument | null> {
  const col = await getCustomersCollection();
  return col.findOne({ telegramUserId }, { projection: CUSTOMER_LOOKUP_PROJECTION });
}

/**
 * Single authoritative MongoDB query returning both verification balance and
 * PDF entitlement counts (eliminates the duplicate customers.findOne on /balance).
 */
export async function getAuthoritativeBalanceSummary(telegramUserId: number): Promise<{
  customer: CustomerDocument | null;
  pdfBalance: {
    freeTrialsUsed: number;
    freeTrialsGranted: number;
    freeTrialsRemaining: number;
    pdfCreditsAvailable: number;
    totalAvailable: number;
    pdfSuccessfulExtractions: number;
  };
}> {
  const col = await getCustomersCollection();
  const doc = await col.findOne({ telegramUserId }, { projection: BALANCE_SUMMARY_PROJECTION });
  const freeTrialsGranted = doc?.pdfFreeTrialsGranted ?? 2;
  const freeTrialsUsed = doc?.pdfFreeTrialsUsed ?? 0;
  const freeTrialsReserved = doc?.pdfFreeTrialsReserved ?? 0;
  const freeTrialsRevoked = doc?.pdfFreeTrialsRevoked ?? 0;
  const pdfCredits = doc?.pdfCredits ?? 0;
  const pdfCreditsReserved = doc?.pdfCreditsReserved ?? 0;
  const freeTrialsRemaining = Math.max(
    0,
    freeTrialsGranted - freeTrialsUsed - freeTrialsReserved - freeTrialsRevoked
  );
  const pdfCreditsAvailable = Math.max(0, pdfCredits - pdfCreditsReserved);
  return {
    customer: doc,
    pdfBalance: {
      freeTrialsUsed,
      freeTrialsGranted,
      freeTrialsRemaining,
      pdfCreditsAvailable,
      totalAvailable: freeTrialsRemaining + pdfCreditsAvailable,
      pdfSuccessfulExtractions: doc?.pdfSuccessfulExtractions ?? 0,
    },
  };
}

/**
 * Cached lookup for non-sensitive UI preferences only (template & photo style).
 * Uses bounded LRU-style eviction, 30s TTL, and single-flight deduplication.
 */
export async function getCustomerPreferences(
  telegramUserId: number,
  options?: { fresh?: boolean }
): Promise<CustomerPreferences> {
  const fresh = options?.fresh === true;
  if (!fresh) {
    const now = Date.now();
    const cached = preferenceCache.get(telegramUserId);
    if (cached && now < cached.expires) {
      return cached.value;
    }
    if (cached) preferenceCache.delete(telegramUserId);

    const inflight = inFlightPreferences.get(telegramUserId);
    if (inflight) return inflight;
  }

  const requestVersion = preferenceCacheVersions.get(telegramUserId) ?? 0;
  const promise: Promise<CustomerPreferences> = (async () => {
    const col = await getCustomersCollection();
    const doc = await col.findOne(
      { telegramUserId },
      { projection: { cardTemplate: 1, photoStyle: 1 } }
    );
    const value: CustomerPreferences = {
      cardTemplate: doc?.cardTemplate,
      photoStyle: doc?.photoStyle,
    };
    // Do not re-populate the cache if an invalidation occurred while this read was in flight.
    if ((preferenceCacheVersions.get(telegramUserId) ?? 0) === requestVersion) {
      boundPreferenceCache(Date.now());
      preferenceCache.set(telegramUserId, {
        value,
        expires: Date.now() + PREFERENCE_CACHE_TTL_MS,
      });
    }
    return value;
  })();
  if (!fresh) {
    inFlightPreferences.set(telegramUserId, promise);
    const cleanupInFlight = () => {
      if (inFlightPreferences.get(telegramUserId) === promise) {
        inFlightPreferences.delete(telegramUserId);
      }
    };
    void promise.then(cleanupInFlight, cleanupInFlight);
  }
  return promise;
}

export async function createCustomer(
  telegramUserId: number,
  data: {
    telegramUsername?: string;
    balance: number;
    faydaApiKey?: string;
    cardTemplate?: "template1" | "template2" | "template3" | "template4" | "template5" | "template6";
    photoStyle?: CardPhotoStyle;
  }
): Promise<CustomerDocument> {
  const col = await getCustomersCollection();
  const now = new Date();
  const doc: CustomerDocument = {
    telegramUserId,
    telegramUsername: data.telegramUsername || undefined,
    faydaApiKey: data.faydaApiKey || undefined,
    balance: Math.max(0, typeof data.balance === "number" ? data.balance : 0),
    usedCount: 0,
    pdfFreeTrialsGranted: 2,
    pdfFreeTrialsUsed: 0,
    pdfFreeTrialsRevoked: 0,
    pdfFreeTrialsReserved: 0,
    pdfCredits: 0,
    pdfCreditsReserved: 0,
    pdfSuccessfulExtractions: 0,
    cardTemplate: data.cardTemplate || "template1",
    photoStyle: data.photoStyle || "color",
    createdAt: now,
    updatedAt: now,
  };
  invalidateCustomerCache(telegramUserId);
  try {
    await col.insertOne(doc);
    return doc;
  } finally {
    invalidateCustomerCache(telegramUserId);
  }
}

export async function updateCustomer(
  telegramUserId: number,
  data: {
    telegramUsername?: string;
    balance?: number;
    faydaApiKey?: string;
    cardTemplate?: "template1" | "template2" | "template3" | "template4" | "template5" | "template6";
    photoStyle?: CardPhotoStyle;
  }
): Promise<CustomerDocument | null> {
  invalidateCustomerCache(telegramUserId);
  const col = await getCustomersCollection();
  const now = new Date();
  const updateFields: any = { updatedAt: now };
  if (data.telegramUsername !== undefined) {
    updateFields.telegramUsername = data.telegramUsername || undefined;
  }
  if (typeof data.balance === "number") {
    updateFields.balance = Math.max(0, data.balance);
  }
  if (data.faydaApiKey !== undefined) {
    updateFields.faydaApiKey = data.faydaApiKey || undefined;
  }
  if (data.cardTemplate !== undefined) {
    updateFields.cardTemplate = data.cardTemplate;
  }
  if (data.photoStyle !== undefined) {
    updateFields.photoStyle = data.photoStyle;
  }

  try {
    return await col.findOneAndUpdate(
      { telegramUserId },
      { $set: updateFields },
      { returnDocument: "after" }
    );
  } finally {
    invalidateCustomerCache(telegramUserId);
  }
}

export async function upsertCustomer(
  telegramUserId: number,
  data: Partial<Omit<CustomerDocument, "telegramUserId" | "createdAt">>
): Promise<CustomerDocument | null> {
  invalidateCustomerCache(telegramUserId);
  const col = await getCustomersCollection();
  const now = new Date();
  const updateData: any = {
    ...data,
    updatedAt: now,
  };

  const setOnInsertData: any = {
    telegramUserId,
    createdAt: now,
    pdfFreeTrialsGranted: 2,
    pdfFreeTrialsUsed: 0,
    pdfFreeTrialsRevoked: 0,
    pdfFreeTrialsReserved: 0,
    pdfCredits: 0,
    pdfCreditsReserved: 0,
    pdfSuccessfulExtractions: 0,
  };

  // Only initialize balance on insert if it is not explicitly provided in $set
  if (data.balance === undefined) {
    setOnInsertData.balance = 0;
  }

  try {
    return await col.findOneAndUpdate(
      { telegramUserId },
      {
        $set: updateData,
        $setOnInsert: setOnInsertData,
      },
      { upsert: true, returnDocument: "after" }
    );
  } finally {
    invalidateCustomerCache(telegramUserId);
  }
}

export async function recordCustomerVerificationUsage(
  telegramUserId: number
): Promise<CustomerDocument | null> {
  invalidateCustomerCache(telegramUserId);
  const col = await getCustomersCollection();
  const now = new Date();
  try {
    // Atomic decrement: only decrement if balance > 0 to prevent negative balances or concurrent double-draws
    const res = await col.findOneAndUpdate(
      { telegramUserId, balance: { $gt: 0 } },
      {
        $inc: { balance: -1, usedCount: 1 },
        $set: { updatedAt: now },
      },
      { returnDocument: "after" }
    );
    if (res) return res;
    return await col.findOne({ telegramUserId });
  } finally {
    invalidateCustomerCache(telegramUserId);
  }
}

export async function adjustCustomerBalance(
  telegramUserId: number,
  amount: number
): Promise<CustomerDocument | null> {
  invalidateCustomerCache(telegramUserId);
  const col = await getCustomersCollection();
  const now = new Date();

  try {
    if (amount < 0) {
      // If decrementing, prevent negative balances
      const abs = Math.abs(amount);
      const res = await col.findOneAndUpdate(
        { telegramUserId, balance: { $gte: abs } },
        {
          $inc: { balance: amount },
          $set: { updatedAt: now },
        },
        { returnDocument: "after" }
      );
      if (res) return res;
      // Floor at 0 atomically so a concurrent top-up is never overwritten with 0
      return await col.findOneAndUpdate(
        { telegramUserId },
        [
          {
            $set: {
              balance: { $max: [0, { $subtract: [{ $ifNull: ["$balance", 0] }, abs] }] },
              updatedAt: now,
            },
          },
        ] as Document[],
        { returnDocument: "after" }
      );
    }

    return await col.findOneAndUpdate(
      { telegramUserId },
      {
        $inc: { balance: amount },
        $set: { updatedAt: now },
      },
      { returnDocument: "after" }
    );
  } finally {
    invalidateCustomerCache(telegramUserId);
  }
}

export interface DeleteCustomerResult {
  deleted: boolean;
  refundedBalance: number;
  telegramUserId: number;
  customer?: CustomerDocument;
}

/**
 * Atomically deletes a customer document and returns their unused balance.
 * Using findOneAndDelete guarantees that concurrent deletion requests will only
 * find and delete the document once, preventing duplicate refunds or double deletions.
 */
export async function deleteCustomerAndRefund(
  telegramUserId: number
): Promise<DeleteCustomerResult> {
  invalidateCustomerCache(telegramUserId);
  const col = await getCustomersCollection();
  try {
    const deletedDoc = await col.findOneAndDelete({ telegramUserId });

    if (!deletedDoc) {
      return {
        deleted: false,
        refundedBalance: 0,
        telegramUserId,
      };
    }

    const unusedBalance =
      typeof deletedDoc.balance === "number" && deletedDoc.balance > 0
        ? deletedDoc.balance
        : 0;

    return {
      deleted: true,
      refundedBalance: unusedBalance,
      telegramUserId,
      customer: deletedDoc,
    };
  } finally {
    invalidateCustomerCache(telegramUserId);
  }
}

export async function deleteCustomer(
  telegramUserId: number
): Promise<boolean> {
  const res = await deleteCustomerAndRefund(telegramUserId);
  return res.deleted;
}

export async function updateCustomerCardTemplate(
  telegramUserId: number,
  cardTemplate: "template1" | "template2" | "template3" | "template4" | "template5" | "template6"
): Promise<boolean> {
  invalidateCustomerCache(telegramUserId);
  const col = await getCustomersCollection();
  const now = new Date();
  try {
    const result = await col.updateOne(
      { telegramUserId },
      {
        $set: { cardTemplate, updatedAt: now },
      }
    );
    if (result.matchedCount === 0) {
      console.warn(`[Customer] updateCustomerCardTemplate matched no customer for telegramUserId=${telegramUserId}`);
    }
    return result.matchedCount > 0;
  } finally {
    invalidateCustomerCache(telegramUserId);
  }
}

export async function updateCustomerPhotoStyle(
  telegramUserId: number,
  photoStyle: CardPhotoStyle
): Promise<boolean> {
  invalidateCustomerCache(telegramUserId);
  const col = await getCustomersCollection();
  try {
    const result = await col.updateOne(
      { telegramUserId },
      { $set: { photoStyle, updatedAt: new Date() } }
    );
    if (result.matchedCount === 0) {
      console.warn(`[Customer] updateCustomerPhotoStyle matched no customer for telegramUserId=${telegramUserId}`);
    }
    return result.matchedCount > 0;
  } finally {
    invalidateCustomerCache(telegramUserId);
  }
}


