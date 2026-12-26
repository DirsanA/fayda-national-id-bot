import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { isAdminRequest } from "@/lib/admin-auth";
import { adjustPdfCredits, getPdfEntitlementSummary, initializeLegacyPdfTrialAllowances, listPdfTransactions } from "@/lib/models/pdf-credits";
import { findCustomerByTelegramId, getCustomersCollection } from "@/lib/models/customer";

export async function GET(req: NextRequest) {
  if (!isAdminRequest(req)) return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
  try {
    const rawUserId = req.nextUrl.searchParams.get("telegramUserId");
    const telegramUserId = rawUserId === null ? undefined : Number(rawUserId);
    if (telegramUserId !== undefined && (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0)) {
      return NextResponse.json({ success: false, message: "Valid Telegram user ID is required." }, { status: 400 });
    }
    await initializeLegacyPdfTrialAllowances();
    const page = Math.max(1, Number.parseInt(req.nextUrl.searchParams.get("page") || "1", 10) || 1);
    const limit = telegramUserId === undefined ? 6 : 1;
    const customerCol = await getCustomersCollection();
    const [customerRows, totalCustomers, transactions] = await Promise.all([
      customerCol.find(telegramUserId === undefined ? {} : { telegramUserId }, {
        projection: {
          telegramUserId: 1,
          telegramUsername: 1,
          pdfFreeTrialsGranted: 1,
          pdfFreeTrialsUsed: 1,
          pdfFreeTrialsReserved: 1,
          pdfFreeTrialsRevoked: 1,
          pdfSuccessfulExtractions: 1,
          pdfCredits: 1,
          pdfCreditsReserved: 1,
        },
      }).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      customerCol.countDocuments(telegramUserId === undefined ? {} : { telegramUserId }),
      listPdfTransactions(telegramUserId),
    ]);
    const customers = customerRows.map((customer) => ({
      ...customer,
      pdfTotalAvailable: Math.max(0, (customer.pdfFreeTrialsGranted ?? 2) - (customer.pdfFreeTrialsUsed ?? 0) - (customer.pdfFreeTrialsReserved ?? 0) - (customer.pdfFreeTrialsRevoked ?? 0)) + Math.max(0, (customer.pdfCredits ?? 0) - (customer.pdfCreditsReserved ?? 0)),
    }));
    return NextResponse.json({ success: true, customers, totalCustomers, page, pageSize: limit, totalPages: Math.max(1, Math.ceil(totalCustomers / limit)), transactions });
  } catch {
    return NextResponse.json({ success: false, message: "Could not load PDF credit history." }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
  try {
    const body = await req.json().catch(() => null);
    const telegramUserId = Number(body?.telegramUserId);
    const mode = body?.mode === "set" ? "set" : "adjust";
    const amount = Number(mode === "set" ? body?.targetBalance : body?.adjustment);
    const adjustment = mode === "set" ? undefined : amount;
    const requestId = typeof body?.requestId === "string" ? body.requestId : randomUUID();
    const invalidAmount = !Number.isSafeInteger(amount) ||
      (mode === "set" ? amount < 0 || amount > 100000 : amount === 0 || Math.abs(amount) > 100000);
    if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0 || invalidAmount) {
      return NextResponse.json({ success: false, message: "A valid Telegram ID and whole-number PDF balance adjustment are required." }, { status: 400 });
    }
    const customer = await findCustomerByTelegramId(telegramUserId);
    if (!customer && (mode === "set" || (adjustment ?? 0) < 0)) return NextResponse.json({ success: false, message: "Customer not found." }, { status: 404 });
    const before = mode === "set" ? await getPdfEntitlementSummary(telegramUserId) : null;
    const resolvedAdjustment = mode === "set" ? amount - (before?.totalAvailable ?? 0) : adjustment!;
    const tx = await adjustPdfCredits({
      requestId,
      telegramUserId,
      adjustment: resolvedAdjustment,
      adminId: "danuhd",
      ...(mode === "set" ? { expectedTotalBalance: before!.totalAvailable, targetBalance: amount } : {}),
    });
    const updated = await findCustomerByTelegramId(telegramUserId);
    const summary = await getPdfEntitlementSummary(telegramUserId);
    return NextResponse.json({
      success: true,
      pdfCredits: summary.pdfCreditsAvailable,
      pdfFreeTrialsGranted: summary.freeTrialsGranted,
      pdfFreeTrialsRemaining: summary.freeTrialsRemaining,
      totalAvailable: summary.totalAvailable,
      pdfFreeTrialsRevoked: updated?.pdfFreeTrialsRevoked ?? 0,
      transaction: tx,
    });
  } catch (err) {
    return NextResponse.json({ success: false, message: err instanceof Error ? err.message : "PDF credit adjustment failed." }, { status: 400 });
  }
}
