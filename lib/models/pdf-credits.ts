import { getDb } from "@/lib/mongodb";
import { getCustomersCollection, invalidateCustomerCache } from "@/lib/models/customer";
import type { Collection, Document } from "mongodb";

export type PdfCreditType = "free_trial" | "pdf_credit";
export type PdfTransactionStatus = "reserved" | "succeeded" | "failed" | "refunded";

export interface PdfTransactionDocument {
  requestId: string;
  telegramUserId: number;
  telegramUpdateId: string;
  telegramFileId: string;
  creditType: PdfCreditType | "admin_adjustment";
  status: PdfTransactionStatus;
  adjustment: number;
  creditAdjustment: { reserved: number; consumed: number; refunded: number };
  createdAt: Date;
  completedAt?: Date;
  leaseUntil?: Date;
  error?: string;
  adminId?: string;
  freeTrialAdjustment?: number;
  paidCreditAdjustment?: number;
  targetBalance?: number;
}

type ReservationResult = { status: "reserved"; creditType: PdfCreditType } | { status: "succeeded" | "failed" | "refunded" };

let indexPromise: Promise<void> | null = null;
let legacyAllowanceMigration: Promise<number> | null = null;
async function transactions(): Promise<Collection<PdfTransactionDocument>> {
  const db = await getDb();
  const col = db.collection<PdfTransactionDocument>("pdf_transactions");
  if (!indexPromise) {
    indexPromise = (async () => {
      await col.createIndex({ requestId: 1 }, { unique: true });
      await col.createIndex({ telegramUserId: 1, createdAt: -1 });
      await col.createIndex({ status: 1, createdAt: 1 });
    })().catch((err) => {
      indexPromise = null;
      throw err;
    });
  }
  await indexPromise;
  return col;
}

async function ensurePdfCustomer(telegramUserId: number) {
  const col = await getCustomersCollection();
  const now = new Date();
  const alreadyExists = await col.findOne(
    { telegramUserId },
    { projection: {
      telegramUserId: 1,
      pdfFreeTrialsUsed: 1,
      pdfFreeTrialsGranted: 1,
      pdfFreeTrialsReserved: 1,
      pdfFreeTrialsRevoked: 1,
      pdfCredits: 1,
      pdfCreditsReserved: 1,
      pdfSuccessfulExtractions: 1,
      pdfReservations: 1,
      pdfFinalizedRequestIds: 1,
      pdfReleasedRequestIds: 1,
      pdfAdminAdjustmentIds: 1,
      pdfAdminAdjustmentRecords: 1,
    } }
  );
  const initializedFields = [
    "pdfFreeTrialsUsed", "pdfFreeTrialsGranted", "pdfFreeTrialsReserved", "pdfFreeTrialsRevoked",
    "pdfCredits", "pdfCreditsReserved", "pdfSuccessfulExtractions", "pdfReservations",
    "pdfFinalizedRequestIds", "pdfReleasedRequestIds", "pdfAdminAdjustmentIds", "pdfAdminAdjustmentRecords",
  ] as const;
  if (alreadyExists && initializedFields.every((field) => alreadyExists[field] !== undefined)) {
    return col;
  }
  let historyDefaults = { pdfFreeTrialsUsed: 0, pdfFreeTrialsRevoked: 0, pdfCredits: 0, pdfSuccessfulExtractions: 0 };
  if (!alreadyExists) {
    const txCol = await transactions();
    const history = await txCol.find({ telegramUserId }).toArray();
    historyDefaults = {
      pdfFreeTrialsUsed: history.filter((tx) => tx.creditType === "free_trial" && tx.status === "succeeded").length,
      pdfFreeTrialsRevoked: history.reduce((count, tx) => count + Math.max(0, -(tx.freeTrialAdjustment ?? 0)), 0),
      pdfCredits: history.reduce((credits, tx) => {
        if (tx.creditType === "admin_adjustment" && tx.status === "succeeded") return credits + (tx.paidCreditAdjustment ?? tx.adjustment);
        if (tx.creditType === "pdf_credit" && tx.status === "succeeded") return credits - 1;
        if (tx.creditType === "pdf_credit" && tx.status === "refunded") return credits + 1;
        return credits;
      }, 0),
      pdfSuccessfulExtractions: history.filter((tx) => (tx.creditType === "free_trial" || tx.creditType === "pdf_credit") && tx.status === "succeeded").length,
    };
    historyDefaults.pdfCredits = Math.max(0, historyDefaults.pdfCredits);
  }
  if (!alreadyExists) {
    await col.updateOne(
      { telegramUserId },
      {
        $setOnInsert: {
          telegramUserId,
          balance: 0,
          usedCount: 0,
          cardTemplate: "template1",
          createdAt: now,
          ...historyDefaults,
          pdfFreeTrialsGranted: 2,
        },
        $set: { updatedAt: now },
      },
      { upsert: true }
    );
  }
  await col.updateOne(
    { telegramUserId },
    [
      { $set: {
        pdfFreeTrialsUsed: { $ifNull: ["$pdfFreeTrialsUsed", 0] },
        pdfFreeTrialsGranted: { $ifNull: ["$pdfFreeTrialsGranted", 2] },
        pdfFreeTrialsReserved: { $ifNull: ["$pdfFreeTrialsReserved", 0] },
        pdfFreeTrialsRevoked: { $ifNull: ["$pdfFreeTrialsRevoked", 0] },
        pdfCredits: { $ifNull: ["$pdfCredits", 0] },
        pdfCreditsReserved: { $ifNull: ["$pdfCreditsReserved", 0] },
        pdfSuccessfulExtractions: { $ifNull: ["$pdfSuccessfulExtractions", 0] },
        pdfReservations: { $ifNull: ["$pdfReservations", []] },
        pdfFinalizedRequestIds: { $ifNull: ["$pdfFinalizedRequestIds", []] },
        pdfReleasedRequestIds: { $ifNull: ["$pdfReleasedRequestIds", []] },
        pdfAdminAdjustmentIds: { $ifNull: ["$pdfAdminAdjustmentIds", []] },
        pdfAdminAdjustmentRecords: { $ifNull: ["$pdfAdminAdjustmentRecords", []] },
      } },
    ] as Document[]
  );
  invalidateCustomerCache(telegramUserId);
  return col;
}

/** One-time, idempotent initialization for customers created before PDF grants were stored. */
export async function initializeLegacyPdfTrialAllowances() {
  if (!legacyAllowanceMigration) {
    legacyAllowanceMigration = (async () => {
      const col = await getCustomersCollection();
      const result = await col.updateMany(
        { $or: [{ pdfFreeTrialsGranted: { $exists: false } }, { pdfFreeTrialsGranted: { $type: 10 } }] } as any,
        [{ $set: {
          pdfFreeTrialsGranted: 2,
          pdfFreeTrialsUsed: { $ifNull: ["$pdfFreeTrialsUsed", 0] },
          pdfFreeTrialsReserved: { $ifNull: ["$pdfFreeTrialsReserved", 0] },
          pdfFreeTrialsRevoked: { $ifNull: ["$pdfFreeTrialsRevoked", 0] },
          pdfCredits: { $ifNull: ["$pdfCredits", 0] },
          pdfCreditsReserved: { $ifNull: ["$pdfCreditsReserved", 0] },
          pdfSuccessfulExtractions: { $ifNull: ["$pdfSuccessfulExtractions", 0] },
          updatedAt: new Date(),
        } }]
      );
      return result.modifiedCount;
    })().catch((err) => {
      legacyAllowanceMigration = null;
      throw err;
    });
  }
  return legacyAllowanceMigration;
}

const PDF_SUMMARY_PROJECTION = {
  pdfFreeTrialsUsed: 1,
  pdfFreeTrialsGranted: 1,
  pdfFreeTrialsReserved: 1,
  pdfFreeTrialsRevoked: 1,
  pdfCredits: 1,
  pdfCreditsReserved: 1,
  pdfSuccessfulExtractions: 1,
};

function hasNumericSummaryFields(customer: Record<string, any> | null): boolean {
  return Boolean(
    customer &&
    typeof customer.pdfFreeTrialsUsed === "number" &&
    typeof customer.pdfFreeTrialsGranted === "number" &&
    typeof customer.pdfFreeTrialsReserved === "number" &&
    typeof customer.pdfFreeTrialsRevoked === "number" &&
    typeof customer.pdfCredits === "number" &&
    typeof customer.pdfCreditsReserved === "number" &&
    typeof customer.pdfSuccessfulExtractions === "number"
  );
}

export async function getPdfEntitlementSummary(telegramUserId: number) {
  const directCol = await getCustomersCollection();
  let customer = await directCol.findOne({ telegramUserId }, { projection: PDF_SUMMARY_PROJECTION });
  if (!hasNumericSummaryFields(customer)) {
    const customerCol = await ensurePdfCustomer(telegramUserId);
    customer = await customerCol.findOne({ telegramUserId }, { projection: PDF_SUMMARY_PROJECTION });
  }
  const freeTrialsUsed = customer?.pdfFreeTrialsUsed ?? 0;
  const freeTrialsReserved = customer?.pdfFreeTrialsReserved ?? 0;
  const freeTrialsGranted = customer?.pdfFreeTrialsGranted ?? 2;
  const pdfCredits = customer?.pdfCredits ?? 0;
  const pdfCreditsReserved = customer?.pdfCreditsReserved ?? 0;
  return {
    freeTrialsUsed,
    freeTrialsGranted,
    freeTrialsRemaining: Math.max(0, freeTrialsGranted - freeTrialsUsed - freeTrialsReserved - (customer?.pdfFreeTrialsRevoked ?? 0)),
    pdfCreditsAvailable: Math.max(0, pdfCredits - pdfCreditsReserved),
    totalAvailable: Math.max(0, freeTrialsGranted - freeTrialsUsed - freeTrialsReserved - (customer?.pdfFreeTrialsRevoked ?? 0)) + Math.max(0, pdfCredits - pdfCreditsReserved),
    pdfSuccessfulExtractions: customer?.pdfSuccessfulExtractions ?? 0,
  };
}

async function saveReservationRecord(
  requestId: string,
  telegramUserId: number,
  telegramUpdateId: string,
  telegramFileId: string,
  creditType: PdfCreditType
) {
  const col = await transactions();
  const now = new Date();
  await col.updateOne(
    { requestId },
    { $setOnInsert: {
      requestId,
      telegramUserId,
      telegramUpdateId,
      telegramFileId,
      creditType,
      status: "reserved",
      adjustment: 0,
      creditAdjustment: { reserved: 1, consumed: 0, refunded: 0 },
      createdAt: now,
    } },
    { upsert: true }
  );
}

export async function claimPdfProcessing(requestId: string) {
  const col = await transactions();
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + 15 * 60 * 1000);
  const result = await col.updateOne(
    { requestId, status: "reserved", $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] },
    { $set: { leaseUntil: leaseUntil } }
  );
  return result.modifiedCount === 1;
}

export async function reservePdfEntitlement(args: {
  requestId: string;
  telegramUserId: number;
  telegramUpdateId: string;
  telegramFileId: string;
}): Promise<ReservationResult> {
  const customerCol = await ensurePdfCustomer(args.telegramUserId);
  const txCol = await transactions();
  const reservationStateProjection = {
    pdfReservations: 1,
    pdfFinalizedRequestIds: 1,
    pdfReleasedRequestIds: 1,
  };
  const beforeRecovery = await customerCol.findOne(
    { telegramUserId: args.telegramUserId },
    { projection: reservationStateProjection }
  );
  const staleBefore = new Date(Date.now() - 15 * 60 * 1000);
  let recoveredStale = false;
  for (const stale of beforeRecovery?.pdfReservations || []) {
    if (stale.reservedAt < staleBefore) {
      recoveredStale = true;
      await saveReservationRecord(
        stale.requestId,
        args.telegramUserId,
        stale.telegramUpdateId || "recovered",
        stale.telegramFileId || "",
        stale.creditType
      );
      await finalizePdfEntitlement(stale.requestId, false, "Recovered expired PDF reservation after processing stopped");
    }
  }
  const previous = await txCol.findOne({ requestId: args.requestId });
  if (previous && previous.status !== "reserved") return { status: previous.status };

  const current = recoveredStale
    ? await customerCol.findOne({ telegramUserId: args.telegramUserId }, { projection: reservationStateProjection })
    : beforeRecovery;
  const active = current?.pdfReservations?.find((reservation) => reservation.requestId === args.requestId);
  if (active) {
    await saveReservationRecord(args.requestId, args.telegramUserId, args.telegramUpdateId, args.telegramFileId, active.creditType);
    return { status: "reserved", creditType: active.creditType };
  }
  if (current?.pdfFinalizedRequestIds?.includes(args.requestId)) {
    await txCol.updateOne({ requestId: args.requestId }, { $set: { status: "succeeded", completedAt: new Date() } });
    return { status: "succeeded" };
  }
  if (current?.pdfReleasedRequestIds?.includes(args.requestId)) {
    await txCol.updateOne({ requestId: args.requestId }, { $set: { status: "refunded", completedAt: new Date() } });
    return { status: "refunded" };
  }

  const now = new Date();
  const baseFilter = {
    telegramUserId: args.telegramUserId,
    "pdfReservations.requestId": { $ne: args.requestId },
  };
  const free = await customerCol.findOneAndUpdate(
    { ...baseFilter, $expr: { $lt: [{ $add: [{ $ifNull: ["$pdfFreeTrialsUsed", 0] }, { $ifNull: ["$pdfFreeTrialsReserved", 0] }, { $ifNull: ["$pdfFreeTrialsRevoked", 0] }] }, { $ifNull: ["$pdfFreeTrialsGranted", 2] }] } },
    { $push: { pdfReservations: { requestId: args.requestId, creditType: "free_trial", reservedAt: now, telegramUpdateId: args.telegramUpdateId, telegramFileId: args.telegramFileId } }, $inc: { pdfFreeTrialsReserved: 1 }, $set: { updatedAt: now } },
    { returnDocument: "after", projection: { _id: 1 } }
  );
  let creditType: PdfCreditType | null = free ? "free_trial" : null;
  if (!creditType) {
    const credit = await customerCol.findOneAndUpdate(
      { ...baseFilter, $expr: { $gt: [{ $subtract: [{ $ifNull: ["$pdfCredits", 0] }, { $ifNull: ["$pdfCreditsReserved", 0] }] }, 0] } },
      { $push: { pdfReservations: { requestId: args.requestId, creditType: "pdf_credit", reservedAt: now, telegramUpdateId: args.telegramUpdateId, telegramFileId: args.telegramFileId } }, $inc: { pdfCreditsReserved: 1 }, $set: { updatedAt: now } },
      { returnDocument: "after", projection: { _id: 1 } }
    );
    if (credit) creditType = "pdf_credit";
  }
  if (!creditType) {
    const racedReservation = await customerCol.findOne({ telegramUserId: args.telegramUserId }, { projection: { pdfReservations: 1 } });
    const existingReservation = racedReservation?.pdfReservations?.find((reservation) => reservation.requestId === args.requestId);
    if (existingReservation) {
      await saveReservationRecord(args.requestId, args.telegramUserId, args.telegramUpdateId, args.telegramFileId, existingReservation.creditType);
      return { status: "reserved", creditType: existingReservation.creditType };
    }
  }
  if (!creditType) throw new Error("PDF entitlement required. Your free PDF generations and PDF credits are used up.");
  await saveReservationRecord(args.requestId, args.telegramUserId, args.telegramUpdateId, args.telegramFileId, creditType);
  return { status: "reserved", creditType };
}

export async function finalizePdfEntitlement(requestId: string, succeeded: boolean, error?: string) {
  const txCol = await transactions();
  const tx = await txCol.findOne({ requestId });
  if (!tx) throw new Error("PDF transaction record is missing.");
  if (tx.status !== "reserved") return tx.status;

  const customerCol = await getCustomersCollection();
  const now = new Date();
  const current = await customerCol.findOne(
    { telegramUserId: tx.telegramUserId },
    { projection: { pdfReservations: 1, pdfFinalizedRequestIds: 1, pdfReleasedRequestIds: 1 } }
  );
  if (current?.pdfFinalizedRequestIds?.includes(requestId)) {
    await txCol.updateOne({ requestId, status: "reserved" }, { $set: { status: "succeeded", completedAt: now, creditAdjustment: { reserved: 1, consumed: tx.creditType === "pdf_credit" ? 1 : 0, refunded: 0 } }, $unset: { leaseUntil: "" } });
    return "succeeded";
  }
  if (current?.pdfReleasedRequestIds?.includes(requestId)) {
    const status: PdfTransactionStatus = tx.creditType === "pdf_credit" ? "refunded" : "failed";
    await txCol.updateOne({ requestId, status: "reserved" }, { $set: { status, completedAt: now, creditAdjustment: { reserved: 1, consumed: 0, refunded: tx.creditType === "pdf_credit" ? 1 : 0 } }, $unset: { leaseUntil: "" } });
    return status;
  }
  const reservationFilter = { telegramUserId: tx.telegramUserId, "pdfReservations.requestId": requestId };
  const hasReservation = current?.pdfReservations?.some((item) => item.requestId === requestId);
  if (hasReservation) {
    const inc: Record<string, number> = tx.creditType === "free_trial"
      ? { pdfFreeTrialsReserved: -1 }
      : { pdfCreditsReserved: -1 };
    if (succeeded) {
      inc.pdfSuccessfulExtractions = 1;
      if (tx.creditType === "free_trial") inc.pdfFreeTrialsUsed = 1;
      else inc.pdfCredits = -1;
    }
    const updateResult = await customerCol.updateOne(
      { ...reservationFilter, [succeeded ? "pdfFinalizedRequestIds" : "pdfReleasedRequestIds"]: { $ne: requestId } },
      { $pull: { pdfReservations: { requestId } }, $inc: inc, $addToSet: succeeded ? { pdfFinalizedRequestIds: requestId } : { pdfReleasedRequestIds: requestId }, $set: { updatedAt: now } }
    );
    if (updateResult.modifiedCount !== 1) {
      invalidateCustomerCache(tx.telegramUserId);
      return finalizePdfEntitlement(requestId, succeeded, error);
    }
    invalidateCustomerCache(tx.telegramUserId);
  } else {
    throw new Error("PDF reservation is missing; transaction was not finalized.");
  }

  const status: PdfTransactionStatus = succeeded ? "succeeded" : tx.creditType === "pdf_credit" ? "refunded" : "failed";
  const adjustment = succeeded ? { reserved: 1, consumed: tx.creditType === "pdf_credit" ? 1 : 0, refunded: 0 } : { reserved: 1, consumed: 0, refunded: tx.creditType === "pdf_credit" ? 1 : 0 };
  await txCol.updateOne({ requestId, status: "reserved" }, { $set: { status, completedAt: now, creditAdjustment: adjustment, ...(error ? { error: error.slice(0, 500) } : {}) }, $unset: { leaseUntil: "" } });
  return status;
}

export async function adjustPdfCredits(args: {
  requestId: string;
  telegramUserId: number;
  adjustment: number;
  adminId: string;
  expectedTotalBalance?: number;
  targetBalance?: number;
}) {
  const customerCol = await ensurePdfCustomer(args.telegramUserId);
  const txCol = await transactions();
  const existing = await txCol.findOne({ requestId: args.requestId });
  if (existing && (
    existing.creditType !== "admin_adjustment" ||
    existing.telegramUserId !== args.telegramUserId ||
    existing.targetBalance !== args.targetBalance ||
    (args.targetBalance === undefined && existing.adjustment !== args.adjustment)
  )) {
    throw new Error("PDF credit adjustment request ID was already used for a different adjustment.");
  }
  if (existing?.status === "succeeded") return existing;
  if (existing && args.targetBalance !== undefined) args.adjustment = existing.adjustment;
  if (!existing) {
    await txCol.insertOne({
      requestId: args.requestId,
      telegramUserId: args.telegramUserId,
      telegramUpdateId: "admin",
      telegramFileId: "",
      creditType: "admin_adjustment",
      status: "reserved",
      adjustment: args.adjustment,
      creditAdjustment: { reserved: 0, consumed: 0, refunded: 0 },
      createdAt: new Date(),
      adminId: args.adminId,
      ...(args.targetBalance !== undefined ? { targetBalance: args.targetBalance } : {}),
    }).catch(async (err: any) => {
      if (err?.code !== 11000) throw err;
    });
  }
  const tx = await txCol.findOne({ requestId: args.requestId });
  if (tx && (
    tx.creditType !== "admin_adjustment" ||
    tx.telegramUserId !== args.telegramUserId ||
    tx.targetBalance !== args.targetBalance ||
    (args.targetBalance === undefined && tx.adjustment !== args.adjustment)
  )) {
    throw new Error("PDF credit adjustment request ID was already used for a different adjustment.");
  }
  if (tx && args.targetBalance !== undefined) args.adjustment = tx.adjustment;
  if (!tx || tx.status === "succeeded") return tx;

  let freeTrialAdjustment = 0;
  let marked = await customerCol.findOne({ telegramUserId: args.telegramUserId, pdfAdminAdjustmentIds: args.requestId });
  const priorAdjustment = marked?.pdfAdminAdjustmentRecords?.find((item) => item.requestId === args.requestId);
  if (priorAdjustment) {
    freeTrialAdjustment = priorAdjustment.freeTrialAdjustment;
  } else if (!marked && args.adjustment > 0) {
    if (args.expectedTotalBalance !== undefined) {
      const before = await customerCol.findOne({ telegramUserId: args.telegramUserId });
      if (!before) throw new Error("Customer not found.");
      const total = Math.max(0, (before.pdfFreeTrialsGranted ?? 2) - (before.pdfFreeTrialsUsed ?? 0) - (before.pdfFreeTrialsReserved ?? 0) - (before.pdfFreeTrialsRevoked ?? 0)) + Math.max(0, (before.pdfCredits ?? 0) - (before.pdfCreditsReserved ?? 0));
      if (total !== args.expectedTotalBalance) throw new Error("PDF balance changed. Refresh the customer list and try again.");
      const guarded = await customerCol.updateOne({
        telegramUserId: args.telegramUserId,
        pdfAdminAdjustmentIds: { $ne: args.requestId },
        pdfCredits: before.pdfCredits ?? 0,
        pdfCreditsReserved: before.pdfCreditsReserved ?? 0,
        pdfFreeTrialsGranted: before.pdfFreeTrialsGranted ?? 2,
        pdfFreeTrialsUsed: before.pdfFreeTrialsUsed ?? 0,
        pdfFreeTrialsReserved: before.pdfFreeTrialsReserved ?? 0,
        pdfFreeTrialsRevoked: before.pdfFreeTrialsRevoked ?? 0,
      }, {
        $inc: { pdfCredits: args.adjustment },
        $addToSet: { pdfAdminAdjustmentIds: args.requestId },
        $push: { pdfAdminAdjustmentRecords: { requestId: args.requestId, adjustment: args.adjustment, freeTrialAdjustment: 0 } },
        $set: { updatedAt: new Date() },
      });
      if (guarded.modifiedCount !== 1) throw new Error("PDF balance changed. Refresh the customer list and try again.");
    } else {
      const result = await customerCol.updateOne(
        { telegramUserId: args.telegramUserId, pdfAdminAdjustmentIds: { $ne: args.requestId } },
        {
          $inc: { pdfCredits: args.adjustment },
          $addToSet: { pdfAdminAdjustmentIds: args.requestId },
          $push: { pdfAdminAdjustmentRecords: { requestId: args.requestId, adjustment: args.adjustment, freeTrialAdjustment: 0 } },
          $set: { updatedAt: new Date() },
        }
      );
      if (result.modifiedCount !== 1) throw new Error("PDF credit adjustment could not be applied.");
    }
  } else if (!marked && args.adjustment < 0) {
    let applied = false;
    for (let attempt = 0; attempt < 5 && !applied; attempt++) {
      const before = await customerCol.findOne({ telegramUserId: args.telegramUserId });
      if (!before) throw new Error("Customer not found.");
      const paidAvailable = Math.max(0, (before.pdfCredits ?? 0) - (before.pdfCreditsReserved ?? 0));
      const trialAvailable = Math.max(0, (before.pdfFreeTrialsGranted ?? 2) - (before.pdfFreeTrialsUsed ?? 0) - (before.pdfFreeTrialsReserved ?? 0) - (before.pdfFreeTrialsRevoked ?? 0));
      const totalAvailable = paidAvailable + trialAvailable;
      if (args.expectedTotalBalance !== undefined && totalAvailable !== args.expectedTotalBalance) {
        throw new Error("PDF balance changed. Refresh the customer list and try again.");
      }
      const amount = Math.abs(args.adjustment);
      if (paidAvailable + trialAvailable < amount) {
        throw new Error(`Cannot deduct ${amount} PDF points. Only ${paidAvailable + trialAvailable} unused PDF points remain.`);
      }
      const paidDeduction = Math.min(amount, paidAvailable);
      const freeTrialDeduction = amount - paidDeduction;
      const result = await customerCol.updateOne(
        {
          telegramUserId: args.telegramUserId,
          pdfAdminAdjustmentIds: { $ne: args.requestId },
          pdfCredits: before.pdfCredits ?? 0,
          pdfCreditsReserved: before.pdfCreditsReserved ?? 0,
          pdfFreeTrialsUsed: before.pdfFreeTrialsUsed ?? 0,
          pdfFreeTrialsReserved: before.pdfFreeTrialsReserved ?? 0,
          pdfFreeTrialsRevoked: before.pdfFreeTrialsRevoked ?? 0,
          pdfFreeTrialsGranted: before.pdfFreeTrialsGranted ?? 2,
        },
        {
          $inc: { pdfCredits: -paidDeduction, pdfFreeTrialsRevoked: freeTrialDeduction },
          $addToSet: { pdfAdminAdjustmentIds: args.requestId },
          $push: { pdfAdminAdjustmentRecords: { requestId: args.requestId, adjustment: args.adjustment, freeTrialAdjustment: -freeTrialDeduction } },
          $set: { updatedAt: new Date() },
        }
      );
      applied = result.modifiedCount === 1;
      if (applied) freeTrialAdjustment = -freeTrialDeduction;
      else marked = await customerCol.findOne({ telegramUserId: args.telegramUserId, pdfAdminAdjustmentIds: args.requestId });
      if (marked) {
        freeTrialAdjustment = marked.pdfAdminAdjustmentRecords?.find((item) => item.requestId === args.requestId)?.freeTrialAdjustment ?? 0;
        applied = true;
      }
    }
    if (!applied) throw new Error("PDF credit adjustment conflicted with another update. Please retry.");
  } else if (marked) {
    // Recover older pending adjustment records that predate detailed adjustment markers.
    freeTrialAdjustment = 0;
  } else if (args.adjustment === 0) {
    const before = args.expectedTotalBalance === undefined
      ? null
      : await customerCol.findOne({ telegramUserId: args.telegramUserId });
    if (args.expectedTotalBalance !== undefined) {
      if (!before) throw new Error("Customer not found.");
      const currentTotal = Math.max(0, (before.pdfFreeTrialsGranted ?? 2) - (before.pdfFreeTrialsUsed ?? 0) - (before.pdfFreeTrialsReserved ?? 0) - (before.pdfFreeTrialsRevoked ?? 0)) + Math.max(0, (before.pdfCredits ?? 0) - (before.pdfCreditsReserved ?? 0));
      if (currentTotal !== args.expectedTotalBalance) throw new Error("PDF balance changed. Refresh the customer list and try again.");
    }
    const result = await customerCol.updateOne(
      {
        telegramUserId: args.telegramUserId,
        pdfAdminAdjustmentIds: { $ne: args.requestId },
        ...(before ? {
          pdfCredits: before.pdfCredits ?? 0,
          pdfCreditsReserved: before.pdfCreditsReserved ?? 0,
          pdfFreeTrialsGranted: before.pdfFreeTrialsGranted ?? 2,
          pdfFreeTrialsUsed: before.pdfFreeTrialsUsed ?? 0,
          pdfFreeTrialsReserved: before.pdfFreeTrialsReserved ?? 0,
          pdfFreeTrialsRevoked: before.pdfFreeTrialsRevoked ?? 0,
        } : {}),
      },
      {
        $addToSet: { pdfAdminAdjustmentIds: args.requestId },
        $push: { pdfAdminAdjustmentRecords: { requestId: args.requestId, adjustment: 0, freeTrialAdjustment: 0 } },
        $set: { updatedAt: new Date() },
      }
    );
    if (result.modifiedCount !== 1) throw new Error("PDF balance adjustment could not be applied.");
  }
  await txCol.updateOne({ requestId: args.requestId }, { $set: { status: "succeeded", completedAt: new Date(), freeTrialAdjustment, paidCreditAdjustment: args.adjustment - freeTrialAdjustment, creditAdjustment: { reserved: 0, consumed: 0, refunded: 0 } } });
  invalidateCustomerCache(args.telegramUserId);
  return txCol.findOne({ requestId: args.requestId });
}
