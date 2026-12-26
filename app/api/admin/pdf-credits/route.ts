import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { isAdminRequest } from "@/lib/admin-auth";
import { adjustPdfCredits, listPdfTransactions } from "@/lib/models/pdf-credits";
import { findCustomerByTelegramId, getCustomersCollection } from "@/lib/models/customer";

export async function GET(req: NextRequest) {
  if (!isAdminRequest(req)) return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
  try {
    const rawUserId = req.nextUrl.searchParams.get("telegramUserId");
    const telegramUserId = rawUserId === null ? undefined : Number(rawUserId);
    if (telegramUserId !== undefined && (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0)) {
      return NextResponse.json({ success: false, message: "Valid Telegram user ID is required." }, { status: 400 });
    }
    const page = Math.max(1, Number.parseInt(req.nextUrl.searchParams.get("page") || "1", 10) || 1);
    const limit = telegramUserId === undefined ? 6 : 1;
    const customerCol = await getCustomersCollection();
    const [customers, totalCustomers, transactions] = await Promise.all([
      customerCol.find(telegramUserId === undefined ? {} : { telegramUserId }, {
        projection: {
          telegramUserId: 1,
          telegramUsername: 1,
          pdfFreeTrialsUsed: 1,
          pdfSuccessfulExtractions: 1,
          pdfCredits: 1,
          pdfCreditsReserved: 1,
        },
      }).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      customerCol.countDocuments(telegramUserId === undefined ? {} : { telegramUserId }),
      listPdfTransactions(telegramUserId),
    ]);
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
    const adjustment = Number(body?.adjustment);
    const requestId = typeof body?.requestId === "string" ? body.requestId : randomUUID();
    if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0 || !Number.isSafeInteger(adjustment) || adjustment === 0 || Math.abs(adjustment) > 100000) {
      return NextResponse.json({ success: false, message: "A valid Telegram ID and non-zero whole-number PDF credit adjustment are required." }, { status: 400 });
    }
    const customer = await findCustomerByTelegramId(telegramUserId);
    if (!customer && adjustment < 0) return NextResponse.json({ success: false, message: "Customer not found." }, { status: 404 });
    const tx = await adjustPdfCredits({ requestId, telegramUserId, adjustment, adminId: "danuhd" });
    const updated = await findCustomerByTelegramId(telegramUserId);
    return NextResponse.json({
      success: true,
      pdfCredits: Math.max(0, (updated?.pdfCredits ?? 0) - (updated?.pdfCreditsReserved ?? 0)),
      pdfFreeTrialsRemaining: Math.max(0, 2 - (updated?.pdfFreeTrialsUsed ?? 0) - (updated?.pdfFreeTrialsReserved ?? 0) - (updated?.pdfFreeTrialsRevoked ?? 0)),
      pdfFreeTrialsRevoked: updated?.pdfFreeTrialsRevoked ?? 0,
      transaction: tx,
    });
  } catch (err) {
    return NextResponse.json({ success: false, message: err instanceof Error ? err.message : "PDF credit adjustment failed." }, { status: 400 });
  }
}
