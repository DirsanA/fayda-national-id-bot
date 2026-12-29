import { randomUUID } from "node:crypto";
import type { Collection } from "mongodb";
import { getDb } from "@/lib/mongodb";
import type {
  PdfWorkerConcreteProgressStage,
  PdfWorkerJobOptions,
} from "@/lib/pdf-worker/protocol";

export type PdfJobStatus =
  | "queued"
  | "dispatching"
  | "accepted"
  | "result_processing"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface PdfJobDocument {
  _id: string;
  requestId: string;
  telegramUserId: number;
  chatId: number;
  telegramUpdateId: string;
  telegramFileId: string;
  loadingMessageId?: number;
  progressStage?: PdfWorkerConcreteProgressStage;
  progressOcrUsed?: boolean;
  lastProgressText?: string;
  options: PdfWorkerJobOptions;
  status: PdfJobStatus;
  dispatchAttempts: number;
  callbackAttempts: number;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
  resultLeaseUntil?: Date;
  completedAt?: Date;
  deliveryConfirmedAt?: Date;
  errorCode?: string;
  errorMessage?: string;
  metrics?: Record<string, number>;
}

let indexesPromise: Promise<void> | null = null;

async function jobs(): Promise<Collection<PdfJobDocument>> {
  const db = await getDb();
  const collection = db.collection<PdfJobDocument>("pdf_jobs");
  if (!indexesPromise) {
    indexesPromise = Promise.all([
      collection.createIndex({ requestId: 1 }, { unique: true }),
      collection.createIndex({ status: 1, updatedAt: 1 }),
      collection.createIndex({ telegramUserId: 1, status: 1, createdAt: -1 }),
      collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ])
      .then(() => undefined)
      .catch((error) => {
        indexesPromise = null;
        throw error;
      });
  }
  await indexesPromise;
  return collection;
}

export async function createPdfJob(args: {
  requestId: string;
  telegramUserId: number;
  chatId: number;
  telegramUpdateId: string;
  telegramFileId: string;
  loadingMessageId?: number;
  progressStage?: PdfWorkerConcreteProgressStage;
  lastProgressText?: string;
  options: PdfWorkerJobOptions;
}): Promise<PdfJobDocument> {
  const now = new Date();
  const job: PdfJobDocument = {
    _id: randomUUID(),
    requestId: args.requestId,
    telegramUserId: args.telegramUserId,
    chatId: args.chatId,
    telegramUpdateId: args.telegramUpdateId,
    telegramFileId: args.telegramFileId,
    ...(typeof args.loadingMessageId === "number" ? { loadingMessageId: args.loadingMessageId } : {}),
    ...(args.progressStage ? { progressStage: args.progressStage } : {}),
    ...(args.lastProgressText ? { lastProgressText: args.lastProgressText } : {}),
    options: args.options,
    status: "queued",
    dispatchAttempts: 0,
    callbackAttempts: 0,
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
  };
  const collection = await jobs();
  await collection.insertOne(job);
  return job;
}

export async function markPdfJobDispatching(jobId: string): Promise<PdfJobDocument | null> {
  const collection = await jobs();
  return collection.findOneAndUpdate(
    { _id: jobId, status: { $in: ["queued", "dispatching"] } },
    { $set: { status: "dispatching", updatedAt: new Date() }, $inc: { dispatchAttempts: 1 } },
    { returnDocument: "after" }
  );
}

export async function markPdfJobAccepted(jobId: string): Promise<PdfJobDocument | null> {
  const collection = await jobs();
  return collection.findOneAndUpdate(
    { _id: jobId, status: { $in: ["queued", "dispatching", "accepted"] } },
    { $set: { status: "accepted", updatedAt: new Date() } },
    { returnDocument: "after" }
  );
}

export async function failQueuedPdfJob(jobId: string, errorMessage: string): Promise<void> {
  await (await jobs()).updateOne(
    { _id: jobId, status: { $in: ["queued", "dispatching"] } },
    {
      $set: {
        status: "failed",
        completedAt: new Date(),
        updatedAt: new Date(),
        errorCode: "DISPATCH_FAILED",
        errorMessage: errorMessage.slice(0, 500),
      },
    }
  );
}

export async function getPdfJob(jobId: string): Promise<PdfJobDocument | null> {
  return (await jobs()).findOne({ _id: jobId });
}

export async function claimPdfJobResult(jobId: string): Promise<PdfJobDocument | null> {
  const now = new Date();
  return (await jobs()).findOneAndUpdate(
    {
      _id: jobId,
      status: { $in: ["dispatching", "accepted", "result_processing"] },
      $or: [
        { status: "accepted" },
        { resultLeaseUntil: { $lte: now } },
        { resultLeaseUntil: { $exists: false } },
      ],
    },
    {
      $set: {
        status: "result_processing",
        resultLeaseUntil: new Date(now.getTime() + 5 * 60 * 1000),
        updatedAt: now,
      },
      $inc: { callbackAttempts: 1 },
    },
    { returnDocument: "after" }
  );
}

export async function completePdfJob(args: {
  jobId: string;
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  metrics?: Record<string, number>;
}): Promise<PdfJobDocument | null> {
  const now = new Date();
  return (await jobs()).findOneAndUpdate(
    { _id: args.jobId, status: "result_processing" },
    {
      $set: {
        status: args.ok ? "succeeded" : "failed",
        completedAt: now,
        updatedAt: now,
        ...(args.errorCode ? { errorCode: args.errorCode } : {}),
        ...(args.errorMessage ? { errorMessage: args.errorMessage.slice(0, 500) } : {}),
        ...(args.metrics ? { metrics: args.metrics } : {}),
      },
      $unset: { resultLeaseUntil: "" },
    },
    { returnDocument: "after" }
  );
}

export async function markPdfJobDeliveryConfirmed(jobId: string): Promise<PdfJobDocument | null> {
  return (await jobs()).findOneAndUpdate(
    { _id: jobId, status: "result_processing" },
    { $set: { deliveryConfirmedAt: new Date(), updatedAt: new Date() } },
    { returnDocument: "after" }
  );
}

export async function releasePdfJobResult(jobId: string): Promise<void> {
  await (await jobs()).updateOne(
    { _id: jobId, status: "result_processing", deliveryConfirmedAt: { $exists: false } },
    { $set: { status: "accepted", updatedAt: new Date() }, $unset: { resultLeaseUntil: "" } }
  );
}

export async function listActivePdfJobsForUser(
  telegramUserId: number,
  chatId?: number
): Promise<PdfJobDocument[]> {
  return (await jobs())
    .find({
      telegramUserId,
      ...(typeof chatId === "number" ? { chatId } : {}),
      status: { $in: ["queued", "dispatching", "accepted", "result_processing"] },
      updatedAt: { $gte: new Date(Date.now() - 30 * 60 * 1000) },
    })
    .sort({ createdAt: -1 })
    .limit(5)
    .toArray();
}

export async function cancelPdfJob(jobId: string): Promise<PdfJobDocument | null> {
  return (await jobs()).findOneAndUpdate(
    {
      _id: jobId,
      status: { $in: ["queued", "dispatching", "accepted", "result_processing"] },
      deliveryConfirmedAt: { $exists: false },
    },
    { $set: { status: "cancelled", updatedAt: new Date(), completedAt: new Date() } },
    { returnDocument: "after" }
  );
}

/**
 * Lightweight indexed check for whether another PDF job is currently active on
 * the single-job worker (uses the existing { status: 1, updatedAt: 1 } index).
 */
export async function hasOtherActivePdfJob(excludeJobId: string): Promise<boolean> {
  const existing = await (await jobs()).findOne(
    {
      _id: { $ne: excludeJobId },
      status: { $in: ["dispatching", "accepted", "result_processing"] },
      updatedAt: { $gte: new Date(Date.now() - 5 * 60 * 1000) },
    },
    { projection: { _id: 1 } }
  );
  return existing !== null;
}

export async function recordPdfJobProgress(args: {
  jobId: string;
  progressStage: PdfWorkerConcreteProgressStage;
  progressOcrUsed?: boolean;
  lastProgressText: string;
}): Promise<void> {
  const setFields: Record<string, unknown> = {
    progressStage: args.progressStage,
    lastProgressText: args.lastProgressText,
    updatedAt: new Date(),
  };
  if (args.progressOcrUsed) {
    setFields.progressOcrUsed = true;
  }
  await (await jobs()).updateOne(
    {
      _id: args.jobId,
      status: { $in: ["queued", "dispatching", "accepted", "result_processing"] },
    },
    { $set: setFields }
  );
}

