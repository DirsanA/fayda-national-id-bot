import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { getDb } from "@/lib/mongodb";
import type { CardTemplateId } from "@/lib/telegram/card-renderer";
import type { CardPhotoStyle } from "@/types/id-card";

export const TEMPLATE_PREVIEW_IDS: CardTemplateId[] = [
  "template1",
  "template2",
  "template3",
  "template4",
  "template5",
];
export const PHOTO_STYLE_PREVIEW_IDS: CardPhotoStyle[] = ["color", "bw"];

type PreviewAssetId = CardTemplateId | CardPhotoStyle;
type PreviewCacheId = "default" | "photo-style";

type TemplatePreviewEntry = {
  fileId: string;
  assetKey: string;
};

export interface TemplatePreviewCacheDocument {
  _id: PreviewCacheId;
  previews?: Partial<Record<PreviewAssetId, TemplatePreviewEntry>>;
  lock?: {
    token: string;
    expiresAt: Date;
  };
  updatedAt?: Date;
}

export interface TemplatePreviewAsset {
  templateId: CardTemplateId;
  buffer: Buffer;
  filename: string;
  mimeType: string;
  assetKey: string;
}

export interface PhotoStylePreviewAsset {
  style: CardPhotoStyle;
  buffer: Buffer;
  filename: string;
  mimeType: string;
  assetKey: string;
}

const CACHE_COLLECTION = "telegram_template_previews";
const LOCK_LEASE_MS = 90_000;
const ASSET_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"] as const;

let assetsPromise: Promise<TemplatePreviewAsset[]> | null = null;
let photoStyleAssetsPromise: Promise<PhotoStylePreviewAsset[]> | null = null;

async function findExistingAssetPath(assetId: PreviewAssetId): Promise<string> {
  const filenameBase = assetId === "bw" ? "dark" : assetId;
  for (const extension of ASSET_EXTENSIONS) {
    const candidate = path.join(process.cwd(), "public", "assets", `${filenameBase}${extension}`);
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try the next supported extension.
    }
  }
  throw new Error(`Missing preview asset for ${filenameBase}. Expected it in public/assets.`);
}

/**
 * Reads the six preview files once per server instance. The buffers are only a
 * local optimization; Telegram file_id values remain the durable cache.
 */
export function loadTemplatePreviewAssets(): Promise<TemplatePreviewAsset[]> {
  if (!assetsPromise) {
    assetsPromise = Promise.all(
      TEMPLATE_PREVIEW_IDS.map(async (templateId) => {
        const filePath = await findExistingAssetPath(templateId);
        const buffer = await fs.readFile(filePath);
        const extension = path.extname(filePath).toLowerCase();
        return {
          templateId,
          buffer,
          filename: path.basename(filePath),
          mimeType: extension === ".webp" ? "image/webp" : extension === ".png" ? "image/png" : "image/jpeg",
          // If an asset's bytes change, its old Telegram file_id is not reused.
          // Content hashing also keeps the cache valid across Vercel instances
          // whose deployment timestamps may differ.
          assetKey: `${path.basename(filePath)}:${createHash("sha256").update(buffer).digest("hex")}`,
        };
      })
    ).catch((error) => {
      assetsPromise = null;
      throw error;
    });
  }
  return assetsPromise;
}

export function loadPhotoStylePreviewAssets(): Promise<PhotoStylePreviewAsset[]> {
  if (!photoStyleAssetsPromise) {
    photoStyleAssetsPromise = Promise.all(
      PHOTO_STYLE_PREVIEW_IDS.map(async (style) => {
        const filePath = await findExistingAssetPath(style);
        const buffer = await fs.readFile(filePath);
        const extension = path.extname(filePath).toLowerCase();
        return {
          style,
          buffer,
          filename: path.basename(filePath),
          mimeType: extension === ".webp" ? "image/webp" : extension === ".png" ? "image/png" : "image/jpeg",
          assetKey: `${path.basename(filePath)}:${createHash("sha256").update(buffer).digest("hex")}`,
        };
      })
    ).catch((error) => {
      photoStyleAssetsPromise = null;
      throw error;
    });
  }
  return photoStyleAssetsPromise;
}

async function getCacheCollection() {
  const db = await getDb();
  return db.collection<TemplatePreviewCacheDocument>(CACHE_COLLECTION);
}

export async function readTemplatePreviewCache(
  cacheId: PreviewCacheId = "default"
): Promise<TemplatePreviewCacheDocument | null> {
  const collection = await getCacheCollection();
  return collection.findOne({ _id: cacheId });
}

const PREVIEW_DOC_TTL_MS = 10_000;
const previewDocMemo = new Map<PreviewCacheId, { doc: TemplatePreviewCacheDocument | null; expiresAt: number }>();
const inFlightPreviewDocReads = new Map<PreviewCacheId, Promise<TemplatePreviewCacheDocument | null>>();

export function invalidateTemplatePreviewDocMemo(cacheId?: PreviewCacheId) {
  if (cacheId) previewDocMemo.delete(cacheId);
  else previewDocMemo.clear();
}

export async function readTemplatePreviewCacheCached(
  cacheId: PreviewCacheId = "default"
): Promise<TemplatePreviewCacheDocument | null> {
  const now = Date.now();
  const cached = previewDocMemo.get(cacheId);
  if (cached && cached.expiresAt > now) return cached.doc;
  const inflight = inFlightPreviewDocReads.get(cacheId);
  if (inflight) return inflight;
  const promise = readTemplatePreviewCache(cacheId)
    .then((doc) => {
      previewDocMemo.set(cacheId, { doc, expiresAt: Date.now() + PREVIEW_DOC_TTL_MS });
      return doc;
    })
    .finally(() => {
      inFlightPreviewDocReads.delete(cacheId);
    });
  inFlightPreviewDocReads.set(cacheId, promise);
  return promise;
}

export async function saveTemplatePreviewEntries(
  entries: Partial<Record<PreviewAssetId, TemplatePreviewEntry>>,
  cacheId: PreviewCacheId = "default"
): Promise<void> {
  if (Object.keys(entries).length === 0) return;
  invalidateTemplatePreviewDocMemo(cacheId);
  const collection = await getCacheCollection();
  const setFields: Record<string, unknown> = { updatedAt: new Date() };
  for (const [templateId, entry] of Object.entries(entries)) {
    if (entry?.fileId && entry.assetKey) {
      setFields[`previews.${templateId}`] = entry;
    }
  }
  await collection.updateOne(
    { _id: cacheId },
    { $set: setFields, $setOnInsert: { _id: cacheId } },
    { upsert: true }
  );
}

export async function acquireTemplatePreviewCacheLock(
  token: string,
  cacheId: PreviewCacheId = "default"
): Promise<boolean> {
  const collection = await getCacheCollection();
  const now = new Date();
  const filter = {
    _id: cacheId,
    $or: [
      { lock: { $exists: false } },
      { "lock.expiresAt": { $lte: now } },
      { "lock.token": token },
    ],
  };
  const update = {
    $set: {
      lock: {
        token,
        expiresAt: new Date(now.getTime() + LOCK_LEASE_MS),
      },
    },
    $setOnInsert: { _id: cacheId },
  };

  try {
    const result = await collection.findOneAndUpdate(filter, update, {
      upsert: true,
      returnDocument: "after",
    });
    return result?.lock?.token === token;
  } catch (error: any) {
    // Two cold Vercel instances can race while creating the cache document.
    // The loser must observe the winner's lease instead of uploading again.
    if (error?.code !== 11000) throw error;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const result = await collection.findOneAndUpdate(filter, update, {
      returnDocument: "after",
    });
    return result?.lock?.token === token;
  }
}

export async function releaseTemplatePreviewCacheLock(
  token: string,
  cacheId: PreviewCacheId = "default"
): Promise<void> {
  const collection = await getCacheCollection();
  invalidateTemplatePreviewDocMemo(cacheId);
  await collection.updateOne(
    { _id: cacheId, "lock.token": token },
    { $unset: { lock: "" }, $set: { updatedAt: new Date() } }
  );
}

export async function waitForTemplatePreviewCache(
  timeoutMs = LOCK_LEASE_MS,
  cacheId: PreviewCacheId = "default",
  requiredIds: PreviewAssetId[] = TEMPLATE_PREVIEW_IDS
): Promise<TemplatePreviewCacheDocument | null> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const cache = await readTemplatePreviewCache(cacheId);
    if (
      !cache?.lock &&
      cache?.previews &&
      requiredIds.every((id) => cache.previews?.[id]?.fileId)
    ) {
      return cache;
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  return readTemplatePreviewCache(cacheId);
}

export type { TemplatePreviewEntry };
