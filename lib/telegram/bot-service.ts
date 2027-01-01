import { setDefaultResultOrder } from "node:dns";
import https from "node:https";
import { mapFaydaJsonResponseToIdData } from "@/lib/fayda-mapper";
import { convertGregorianToEthiopian } from "@/lib/date-utils";
import type { BotPhotoStyle, CardTemplateId } from "@/lib/telegram/card-renderer";
import {
  getBotToken,
  TELEGRAM_API_BASE,
  MAIN_MENU_KEYBOARD,
  fetchWithRetry,
  createTelegramLoadingSession,
  updateActiveTelegramLoading,
  replaceOrDeleteTelegramLoadingMessage,
  sendTelegramMessage,
  sendTelegramPlainMessage,
  editTelegramMessage,
  sendTelegramPhoto,
  sendTelegramPhotoFileId,
  sendTelegramDocument,
  sendTelegramAction,
} from "@/lib/telegram/telegram-api";
import {
  detachActiveTelegramLoading,
  getActiveTelegramLoadingMessageIdAsync,
  hasActiveTelegramLoading,
  isRechargeCommandText,
  runWithTelegramLoading,
  TELEGRAM_GENERIC_ERROR_MESSAGE,
  type TelegramLoadingSession,
} from "@/lib/telegram/loading";
import { logPerf } from "@/lib/perf";

export {
  MAIN_MENU_KEYBOARD,
  sendTelegramMessage,
  sendTelegramPlainMessage,
  editTelegramMessage,
  sendTelegramPhoto,
  sendTelegramPhotoFileId,
  sendTelegramDocument,
  sendTelegramAction,
};
import {
  getSession,
  hydrateSession,
  updateSession,
  flushSessionPersistence,
  clearSessionData,
  checkRateLimit,
  acquireUserLock,
  releaseUserLock,
  getPendingDemoMedia,
} from "@/lib/telegram/session-store";
import {
  findCustomerByTelegramId,
  getAuthoritativeBalanceSummary,
  getCustomerPreferences,
  adjustCustomerBalance,
  recordCustomerVerificationUsage,
  upsertCustomer,
  updateCustomerCardTemplate,
  updateCustomerPhotoStyle,
} from "@/lib/models/customer";
import { getPdfEntitlementSummary } from "@/lib/models/pdf-credits";
import type { EthiopianIdData } from "@/types/id-card";
import { claimPdfProcessing, finalizePdfEntitlement, reservePdfEntitlement } from "@/lib/models/pdf-credits";
import {
  cancelPdfJob,
  createPdfJob,
  failQueuedPdfJob,
  getPdfJob,
  hasOtherActivePdfJob,
  listActivePdfJobsForUser,
  markPdfJobAccepted,
  markPdfJobDispatching,
} from "@/lib/models/pdf-job";
import { dispatchPdfJobToWorker, isPdfWorkerEnabled } from "@/lib/pdf-worker/client";
import {
  PDF_WORKER_PROGRESS_MESSAGES,
  formatPdfProgressMessage,
  type PdfWorkerJobOptions,
} from "@/lib/pdf-worker/protocol";
import { downloadTelegramDocumentToBuffer } from "@/lib/pdf-worker/download";
import { loadTelegramSession } from "@/lib/models/telegram-session";
import {
  stripDemoCardBuffers,
  getConflictingDemoFields,
  applyDemoCardCorrection,
  EDITABLE_DEMO_FIELDS,
  type DemoCardData,
  type DemoCardFieldKey,
} from "@/lib/pdf-extractor/demo-card-data";
import { mapDemoCardToEthiopianIdData } from "@/lib/pdf-extractor/template-mapper";
import {
  PHOTO_STYLE_PREVIEW_IDS,
  loadTemplatePreviewAssets,
  loadPhotoStylePreviewAssets,
  readTemplatePreviewCache,
  readTemplatePreviewCacheCached,
  saveTemplatePreviewEntries,
  acquireTemplatePreviewCacheLock,
  releaseTemplatePreviewCacheLock,
  waitForTemplatePreviewCache,
  type TemplatePreviewAsset,
  type TemplatePreviewEntry,
} from "@/lib/telegram/template-preview-cache";

const FAYDA_BASE_URL = "https://otp.affiliate.pro.et/api/v1";

// Prefer IPv4 on Windows because some local networks resolve Fayda to an unreachable IPv6 route.
if (process.platform === "win32") {
  setDefaultResultOrder("ipv4first");
}

function getDefaultFaydaApiKey(): string {
  const raw = process.env.FAYDA_API_KEY || "";
  const key = raw.replace(/^FAYDA_API_KEY=/, "").trim().replace(/^["']|["']$/g, "").trim();
  if (!key) {
    throw new Error("FAYDA_API_KEY is not configured in .env");
  }
  return key;
}

const ADMIN_TELEGRAM_CHAT_ID = "8124797398";
const ADMIN_TELEGRAM_USERNAME = "AIassiter";

function getAdminTelegramChatId(): string | number | null {
  // Hardcoded admin destination (@AIassiter)
  return ADMIN_TELEGRAM_CHAT_ID;
}

interface PaymentConfig {
  bankName: string;
  accountNumber: string;
  telebirrNumber: string;
  accountHolder: string;
  rateInfo: string;
  adminUsername: string;
  isConfigured: boolean;
}

function getPaymentConfig(): PaymentConfig {
  const bankName = (process.env.PAYMENT_BANK_NAME || process.env.PAYMENT_PROVIDER || "").trim();
  const accountNumber = (process.env.PAYMENT_ACCOUNT_NUMBER || process.env.PAYMENT_ACCOUNT_NO || "").trim();
  const telebirrNumber = (process.env.PAYMENT_TELEBIRR_NUMBER || "").trim();
  const accountHolder = (process.env.PAYMENT_ACCOUNT_HOLDER || process.env.PAYMENT_ACCOUNT_NAME || "").trim();
  const rateInfo = (process.env.PAYMENT_RATE_INFO || process.env.PAYMENT_RATE || "").trim();
  const adminUsername = ADMIN_TELEGRAM_USERNAME;

  const isConfigured = Boolean(bankName && accountNumber && telebirrNumber && accountHolder);

  return {
    bankName,
    accountNumber,
    telebirrNumber,
    accountHolder,
    rateInfo,
    adminUsername,
    isConfigured,
  };
}

const RECHARGE_INSTRUCTIONS_MESSAGE =
  "⚠️ Recharge Your Account\n\n" +
  "💳 Pricing: 1 Point = 10 Birr\n\n" +
  "🏦 Official Payment Accounts:\n" +
  "• Awash Bank: 01320836453300\n" +
  "• Telebirr: 0917521765\n\n" +
  "👤 Account Name: Yosef Girma Tufa\n\n" +
  "📌 How to recharge:\n" +
  "1. Transfer the amount you want to pay using one of the accounts above.\n" +
  "2. Send your payment screenshot or PDF receipt directly into this chat.\n" +
  "3. Include your Telegram User ID or transferred amount in the caption.\n\n" +
  "👤 Admin Contact: @AIassiter\n\n" +
  "⏳ Our team will manually verify your payment and credit your balance in the admin dashboard.";

function buildRechargeInstructionsMessage(): string {
  return RECHARGE_INSTRUCTIONS_MESSAGE;
}

function buildAccountNotRegisteredMessage(userId: number): string {
  const safeAdminUsername = ADMIN_TELEGRAM_USERNAME.replace(/[_*`\[\]]/g, "\\$&");
  return (
    `⚠️ *Account Not Registered*\n\n` +
    `Your Telegram account is not yet registered in our verification system.\n\n` +
    `Please contact our administrator to activate your account and allocate verification credits:\n\n` +
    `👤 *Admin Contact:* @${safeAdminUsername}\n` +
    `🆔 *Your Telegram User ID:* \`${userId}\`\n\n` +
    `_Once registered by the administrator, your assigned verification balance will appear here._`
  );
}

function buildInsufficientBalanceMessage(userId: number): string {
  void userId;
  return (
    "⚠️ *Your points balance is 0.*\n\n" +
    "Please contact the administrator to recharge your points.\n\n" +
    buildRechargeInstructionsMessage()
  );
}

function buildBalanceLookupErrorMessage(): string {
  return "⚠️ Could not check your balance right now. Please try again in a moment.";
}

async function lookupCustomerSafely(userId: number): Promise<
  | { ok: true; customer: Awaited<ReturnType<typeof findCustomerByTelegramId>> }
  | { ok: false }
> {
  try {
    const customer = await findCustomerByTelegramId(userId);
    return { ok: true, customer };
  } catch (error) {
    console.error(`[Balance] Customer lookup failed for user ${userId}:`, error);
    return { ok: false };
  }
}

function buildInsufficientPdfBalanceMessage(userId: number): string {
  void userId;
  return (
    "⚠️ *Insufficient PDF Balance*\n\n" +
    "Your available PDF generations are used up. To submit a payment receipt, tap *💳 Recharge (Upload Receipt)* first.\n\n" +
    buildRechargeInstructionsMessage()
  );
}

type PdfBalanceSummary = Awaited<ReturnType<typeof getPdfEntitlementSummary>>;

const EMPTY_PDF_BALANCE: PdfBalanceSummary = {
  freeTrialsUsed: 0,
  freeTrialsGranted: 0,
  freeTrialsRemaining: 0,
  pdfCreditsAvailable: 0,
  totalAvailable: 0,
  pdfSuccessfulExtractions: 0,
};

async function withTimeoutFallback<T>(promise: Promise<T>, fallback: T, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getPdfBalanceForReply(userId: number): Promise<PdfBalanceSummary> {
  try {
    return await withTimeoutFallback(getPdfEntitlementSummary(userId), EMPTY_PDF_BALANCE, 5000);
  } catch (error) {
    console.error(`[Balance] PDF entitlement lookup failed for user ${userId}:`, error);
    return EMPTY_PDF_BALANCE;
  }
}

async function getBalanceForReply(userId: number) {
  try {
    const summary = await withTimeoutFallback(
      getAuthoritativeBalanceSummary(userId),
      null,
      5000
    );
    if (!summary) {
      return { ok: false as const, customer: null, pdfBalance: EMPTY_PDF_BALANCE };
    }
    const c = summary.customer;
    const hasInitializedPdfFields = Boolean(
      c &&
        typeof c.pdfFreeTrialsGranted === "number" &&
        typeof c.pdfFreeTrialsUsed === "number" &&
        typeof c.pdfFreeTrialsReserved === "number" &&
        typeof c.pdfFreeTrialsRevoked === "number" &&
        typeof c.pdfCredits === "number" &&
        typeof c.pdfCreditsReserved === "number" &&
        typeof c.pdfSuccessfulExtractions === "number"
    );
    if (hasInitializedPdfFields) {
      return { ok: true as const, ...summary };
    }
    // Brand-new or legacy uninitialized customer: initialize PDF allowance once.
    const pdfBalance = await getPdfBalanceForReply(userId);
    return { ok: true as const, customer: c, pdfBalance };
  } catch (error) {
    console.error(`[Balance] Combined balance lookup failed for user ${userId}:`, error);
    return { ok: false as const, customer: null, pdfBalance: EMPTY_PDF_BALANCE };
  }
}

async function cancelUserPdfJobs(
  userId: number,
  chatId: number,
  knownJobId?: string
): Promise<number> {
  let cancelledCount = 0;
  try {
    const activeJobs = await listActivePdfJobsForUser(userId, chatId);
    const jobIds = Array.from(new Set([
      ...activeJobs.map((job) => job._id),
      ...(knownJobId ? [knownJobId] : []),
    ]));

    const results = await Promise.all(jobIds.map(async (jobId) => {
      const cancelled = await cancelPdfJob(jobId);
      if (!cancelled) return false;
      await finalizePdfEntitlement(cancelled.requestId, false, "Cancelled by user").catch((creditErr) => {
        console.error(
          `[PDF Credit] Failed to release cancelled job reservation ${cancelled.requestId}:`,
          creditErr
        );
      });
      if (typeof cancelled.loadingMessageId === "number") {
        await replaceOrDeleteTelegramLoadingMessage(cancelled.chatId, cancelled.loadingMessageId).catch(() => undefined);
      }
      return true;
    }));
    cancelledCount = results.filter(Boolean).length;
  } catch (error) {
    console.error(`[PDF Extractor] Failed to cancel active PDF jobs for user ${userId}:`, error);
  }
  return cancelledCount;
}

async function isSessionStillProcessingPdf(
  userId: number,
  chatId: number,
  attemptId: string
): Promise<boolean> {
  const local = getSession(userId, chatId);
  if (local.state !== "PROCESSING_PDF" || local.chatId !== chatId || local.pdfAttemptId !== attemptId) {
    return false;
  }
  try {
    const remote = await loadTelegramSession(userId);
    if (remote && (remote.state !== "PROCESSING_PDF" || remote.chatId !== chatId)) return false;
  } catch {
    // Keep local session state if remote session lookup temporarily fails.
  }
  return true;
}

function clearPdfAttemptSession(userId: number, chatId: number, attemptId: string) {
  const session = getSession(userId, chatId);
  if (session.pdfAttemptId === attemptId) {
    releaseUserLock(userId);
    clearSessionData(userId);
  }
}

// Generate the customer's selected card template directly from an uploaded PDF.
async function handlePdfExtractionUpload(
  message: any,
  userId: number,
  chatId: number,
  updateId?: number
) {
  const doc = message.document;
  if (!doc) {
    await sendTelegramPlainMessage(
      chatId,
      "Please upload a PDF document file (.pdf), or tap ❌ Cancel to return to the menu.",
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
    return;
  }

  const fileName = String(doc.file_name || "document.pdf");
  const mimeType = String(doc.mime_type || "").toLowerCase();
  const isPdf = mimeType === "application/pdf" || /\.pdf$/i.test(fileName);

  if (!isPdf) {
    await sendTelegramPlainMessage(
      chatId,
      "Unsupported file type. Please upload a valid PDF document (.pdf), or tap ❌ Cancel to stop.",
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
    return;
  }

  const MAX_PDF_BYTES = 15 * 1024 * 1024;
  if (typeof doc.file_size === "number" && doc.file_size > MAX_PDF_BYTES) {
    await sendTelegramPlainMessage(
      chatId,
      "This PDF is too large. Maximum allowed file size is 15 MB. Please upload a smaller PDF.",
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
    return;
  }

  // All heavy PDF extraction and card rendering run exclusively on the Render
  // worker. Vercel never falls back to local pdf.js or Tesseract extraction.
  if (!isPdfWorkerEnabled()) {
    await sendTelegramPlainMessage(
      chatId,
      "⚠️ The PDF processing service is currently unavailable. Please try again later.\n\nYour PDF balance was not charged.",
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
    clearSessionData(userId);
    return;
  }

  if (!acquireUserLock(userId)) {
    return;
  }

  const telegramUpdateId = String(updateId ?? `${message.message_id ?? Date.now()}-${doc.file_unique_id || doc.file_id}`);
  const requestId = `telegram-pdf:${userId}:${telegramUpdateId}`;
  const pdfAttemptId = `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  const pdfStartedAt = performance.now();
  let reservationHeld = false;
  let workerDispatchFailed = false;
  let workerDispatched = false;
  let pdfJobId: string | null = null;

  updateSession(userId, { state: "PROCESSING_PDF", chatId, pdfAttemptId, activePdfJobId: undefined });
  await updateActiveTelegramLoading(
    chatId,
    PDF_WORKER_PROGRESS_MESSAGES.received,
    { action: "typing" }
  );

  const actionTimer = hasActiveTelegramLoading()
    ? null
    : setInterval(() => {
        sendTelegramAction(chatId, "typing").catch(() => {});
      }, 4500);

  try {
    const reservation = await reservePdfEntitlement({
      requestId,
      telegramUserId: userId,
      telegramUpdateId,
      telegramFileId: String(doc.file_unique_id || doc.file_id || "unknown"),
    });
    if (reservation.status !== "reserved") {
      await sendTelegramPlainMessage(chatId, "This PDF request was already completed. Upload a new PDF to start another generation.", { reply_markup: MAIN_MENU_KEYBOARD });
      clearPdfAttemptSession(userId, chatId, pdfAttemptId);
      return;
    }
    reservationHeld = true;
    if (!(await claimPdfProcessing(requestId))) {
      await finalizePdfEntitlement(requestId, false, "PDF processing claim already completed");
      reservationHeld = false;
      clearPdfAttemptSession(userId, chatId, pdfAttemptId);
      return;
    }

    const session = getSession(userId, chatId);
    const prefs = await getCustomerPreferences(userId, { fresh: true }).catch(() => ({ cardTemplate: undefined, photoStyle: undefined }));
    const workerOptions: PdfWorkerJobOptions = {
      templateId: (prefs.cardTemplate || session.cardTemplate || "template1") as PdfWorkerJobOptions["templateId"],
      photoStyle: (prefs.photoStyle || session.photoStyle || "color") as PdfWorkerJobOptions["photoStyle"],
    };
    const token = getBotToken();
    const downloadStartedAt = performance.now();
    const pdfBuffer = await downloadTelegramDocumentToBuffer(doc.file_id, token, userId, MAX_PDF_BYTES);
    logPerf("pdf_download_ms", performance.now() - downloadStartedAt, true, { bytes: pdfBuffer.length });

    try {
      if (!(await isSessionStillProcessingPdf(userId, chatId, pdfAttemptId))) {
        await finalizePdfEntitlement(requestId, false, "Cancelled before worker dispatch").catch(() => undefined);
        reservationHeld = false;
        clearPdfAttemptSession(userId, chatId, pdfAttemptId);
        return;
      }

      const initialProgressText = PDF_WORKER_PROGRESS_MESSAGES.received;
      const loadingMessageId = await getActiveTelegramLoadingMessageIdAsync();
      const job = await createPdfJob({
        requestId,
        telegramUserId: userId,
        chatId,
        telegramUpdateId,
        telegramFileId: String(doc.file_unique_id || doc.file_id || "unknown"),
        loadingMessageId: loadingMessageId ?? undefined,
        progressStage: "received",
        lastProgressText: initialProgressText,
        options: workerOptions,
      });
      pdfJobId = job._id;

      // Show queue notice on the existing progress message only if another PDF
      // is actually active on the single-job worker (no polling, no extra message).
      const otherJobActive = await hasOtherActivePdfJob(job._id).catch(() => false);
      if (otherJobActive) {
        const queuedText = formatPdfProgressMessage("received", { queued: true });
        await updateActiveTelegramLoading(chatId, queuedText, { action: "typing" }).catch(() => undefined);
      }

      if (!(await isSessionStillProcessingPdf(userId, chatId, pdfAttemptId))) {
        await failQueuedPdfJob(job._id, "Cancelled before worker dispatch").catch(() => undefined);
        await finalizePdfEntitlement(requestId, false, "Cancelled before worker dispatch").catch(() => undefined);
        reservationHeld = false;
        clearPdfAttemptSession(userId, chatId, pdfAttemptId);
        return;
      }
      updateSession(userId, { state: "PROCESSING_PDF", chatId, pdfAttemptId, activePdfJobId: job._id });

      const dispatching = await markPdfJobDispatching(job._id);
      if (!dispatching) {
        await finalizePdfEntitlement(requestId, false, "Cancelled before worker dispatch").catch(() => undefined);
        reservationHeld = false;
        clearPdfAttemptSession(userId, chatId, pdfAttemptId);
        return;
      }

      workerDispatchFailed = true;
      const dispatchStartedAt = performance.now();
      await dispatchPdfJobToWorker({ jobId: job._id, pdfBuffer, options: workerOptions });
      logPerf("pdf_dispatch_ms", performance.now() - dispatchStartedAt, true, { job_id: job._id });
      workerDispatched = true;
      workerDispatchFailed = false;
      reservationHeld = false;
      // Keep the loading message visible until the Render worker callback delivers the card or reports failure.
      detachActiveTelegramLoading();
      const accepted = await markPdfJobAccepted(job._id);
      if (!accepted) {
        console.info(JSON.stringify({ metric: "telegram_pdf_job_cancelled_during_dispatch", job_id: job._id }));
        return;
      }
      console.info(JSON.stringify({ metric: "telegram_pdf_worker_dispatched", job_id: job._id }));
      return;
    } catch (dispatchError) {
      if (!workerDispatched && pdfJobId) {
        const jobDoc = await getPdfJob(pdfJobId).catch(() => null);
        if (jobDoc?.status === "cancelled") {
          console.info(JSON.stringify({ metric: "telegram_pdf_job_cancelled_during_dispatch", job_id: pdfJobId }));
          return;
        }
        await failQueuedPdfJob(
          pdfJobId,
          dispatchError instanceof Error ? dispatchError.message : "Worker dispatch failed"
        ).catch(() => undefined);
      }
      throw dispatchError;
    } finally {
      pdfBuffer.fill(0);
    }
  } catch (err) {
    console.error(`[PDF Extractor] Error for user ${userId}:`, err);
    if (workerDispatched) {
      return;
    }
    if (pdfJobId) {
      const jobDoc = await getPdfJob(pdfJobId).catch(() => null);
      if (jobDoc?.status === "cancelled") {
        return;
      }
    }
    if (reservationHeld) {
      await finalizePdfEntitlement(requestId, false, err instanceof Error ? err.message : "PDF dispatch failed").catch((finalizeErr) => {
        console.error(`[PDF Credit] Failed to release reservation ${requestId}:`, finalizeErr);
      });
      reservationHeld = false;
    }
    const msg = err instanceof Error ? err.message : "An unexpected error occurred while dispatching the PDF.";
    if (/PDF entitlement required|PDF points remain/i.test(msg)) {
      await sendTelegramMessage(chatId, buildInsufficientPdfBalanceMessage(userId), {
        reply_markup: MAIN_MENU_KEYBOARD,
      });
      clearPdfAttemptSession(userId, chatId, pdfAttemptId);
      return;
    }
    if (workerDispatchFailed) {
      const isBusy = /HTTP 503|busy/i.test(msg);
      await sendTelegramPlainMessage(
        chatId,
        isBusy
          ? "🚦 Another PDF is currently being processed. Please wait a moment and upload your PDF again.\n\nYour PDF balance was not charged. No card has been generated."
          : "⚠️ The PDF processing service is currently busy or unavailable. Please try again in a moment.\n\nYour PDF balance was not charged. No card has been generated.",
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
    } else {
      await sendTelegramPlainMessage(
        chatId,
        `📄 PDF UPLOAD FAILED\n\n━━━━━━━━━━━━━━━━━━\n\nReason: ${msg}\n\nPlease try again with a valid PDF document, or tap ❌ Cancel to return to the menu.\n\n━━━━━━━━━━━━━━━━━━\nYour PDF balance was not charged. No card has been generated.`,
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
    }
    clearPdfAttemptSession(userId, chatId, pdfAttemptId);
  } finally {
    if (actionTimer) clearInterval(actionTimer);
    if (getSession(userId, chatId).pdfAttemptId === pdfAttemptId) {
      releaseUserLock(userId);
    }
    console.info(JSON.stringify({
      metric: "telegram_pdf_processing_ms",
      duration_ms: Math.round(performance.now() - pdfStartedAt),
    }));
  }
}

function buildEditDemoFieldsKeyboard() {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < EDITABLE_DEMO_FIELDS.length; i += 2) {
    const row = [{
      text: EDITABLE_DEMO_FIELDS[i].label,
      callback_data: `demo_card:pick:${EDITABLE_DEMO_FIELDS[i].key}`,
    }];
    if (i + 1 < EDITABLE_DEMO_FIELDS.length) {
      row.push({
        text: EDITABLE_DEMO_FIELDS[i + 1].label,
        callback_data: `demo_card:pick:${EDITABLE_DEMO_FIELDS[i + 1].key}`,
      });
    }
    rows.push(row);
  }
  rows.push([
    { text: "✅ Render Demo Card", callback_data: "demo_card:render" },
    { text: "❌ Cancel", callback_data: "demo_card:cancel" },
  ]);
  return { inline_keyboard: rows };
}

async function renderAndSendDemoCard(
  userId: number,
  chatId: number,
  demoData: DemoCardData
) {
  await sendTelegramAction(chatId, "upload_photo");
  try {
    const media = getPendingDemoMedia(userId);
    const fullData: DemoCardData = {
      ...demoData,
      photoBuffer: demoData.photoBuffer || media?.photoBuffer,
    };

    const customer = await findCustomerByTelegramId(userId).catch(() => null);
    const session = getSession(userId, chatId);
    const selectedPhotoStyle: BotPhotoStyle = customer?.photoStyle || session.photoStyle || "color";
    const { renderDemoCardPreviewBuffer } = await import("@/lib/pdf-extractor/demo-card-renderer");
    const previewBuffer = await renderDemoCardPreviewBuffer(fullData, selectedPhotoStyle);
    const caption =
      "📄 SAMPLE / DEMO Card Preview\n" +
      `Fields Found: ${fullData.totalFieldsFound} | Conflicts: ${fullData.conflictingCount} | Missing: ${fullData.missingCount}\n` +
      "Not an official government credential.";

    const photoRes = await sendTelegramPhoto(
      chatId,
      previewBuffer,
      "pdf-sample-demo-card.png",
      caption
    );

    if (!photoRes?.ok) {
      await sendTelegramPlainMessage(
        chatId,
        "⚠️ The SAMPLE / DEMO card image could not be delivered right now. Your extracted text report is shown below."
      );
    }
  } catch (renderErr) {
    console.error(`[DemoCardRenderer] Failed for user ${userId}:`, renderErr);
    await sendTelegramPlainMessage(
      chatId,
      "⚠️ Failed to render the SAMPLE / DEMO card preview image. Your extracted text report is still available below."
    );
  }
}

async function renderAndSendTemplateCardFromPdf(
  userId: number,
  chatId: number,
  demoData: DemoCardData
): Promise<boolean> {
  await sendTelegramAction(chatId, "upload_document");
  try {
    const customerRecord = await findCustomerByTelegramId(userId).catch(() => null);
    const session = getSession(userId, chatId);
    const selectedTemplate: CardTemplateId =
      customerRecord?.cardTemplate || session.cardTemplate || "template1";
    const selectedPhotoStyle: BotPhotoStyle =
      customerRecord?.photoStyle || session.photoStyle || "color";

    const media = getPendingDemoMedia(userId);
    const fullData: DemoCardData = {
      ...demoData,
      photoBuffer: demoData.photoBuffer || media?.photoBuffer,
    };

    const idData = mapDemoCardToEthiopianIdData(fullData);

    // Always populate Issue Date with current date and Expiry Date with +8 years
    // (in both Ethiopian and Gregorian calendars) whenever the PDF does not provide them.
    const now = new Date();
    const expiryDate = new Date(now);
    expiryDate.setFullYear(now.getFullYear() + 8);
    const fmtGreg = (d: Date) =>
      `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;

    if (!idData.dateOfIssueEth) idData.dateOfIssueEth = convertGregorianToEthiopian(now).formatted;
    if (!idData.dateOfIssueGreg) idData.dateOfIssueGreg = fmtGreg(now);
    if (!idData.dateOfExpiryEth) idData.dateOfExpiryEth = convertGregorianToEthiopian(expiryDate).formatted;
    if (!idData.dateOfExpiryGreg) idData.dateOfExpiryGreg = fmtGreg(expiryDate);

    const { renderCombinedCardBuffer } = await import("@/lib/telegram/card-renderer");
    const renderStartedAt = performance.now();
    const combinedBuf = await renderCombinedCardBuffer(idData, selectedPhotoStyle, selectedTemplate);
    logPerf("card_render_ms", performance.now() - renderStartedAt, true, {
      template_id: selectedTemplate,
      photo_style: selectedPhotoStyle,
      bytes: combinedBuf.length,
    });

    const safeFin = (idData.finNumber || "card").replace(/\s+/g, "");
    const docRes = await sendTelegramDocument(
      chatId,
      combinedBuf,
      `fayda-pdf-card-${safeFin}.png`,
      `FIN: \`${idData.finNumber || "N/A"}\``
    );

    if (!docRes?.ok) {
      await sendTelegramPlainMessage(
        chatId,
        "⚠️ Card rendered, but uploading the image to Telegram failed. Please try again."
      );
      return false;
    }
    const pdfBalance = await getPdfEntitlementSummary(userId).catch(() => null);
    const remainingText = pdfBalance ? String(pdfBalance.totalAvailable) : "N/A";
    await sendTelegramMessage(
      chatId,
      `💰 Remaining PDF generations: *${remainingText}*`,
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
    return true;
  } catch (err) {
    console.error(`[PDF->Template] Render error for user ${userId}:`, err);
    await sendTelegramPlainMessage(
      chatId,
      "⚠️ Could not generate the card using your selected template. Please verify the extracted fields and try again."
    );
    return false;
  }
}

function buildTemplatePreviewData(): EthiopianIdData {
  return {
    fullNameAmharic: "ተስታ ተስታ ተስታ",
    fullNameEnglish: "Test Test Test",
    dateOfBirthEth: "14/12/1993",
    dateOfBirthGreg: "20/Aug/2001",
    sexAmharic: "ወንድ",
    sexEnglish: "Male",
    dateOfExpiryEth: "2026/07/29",
    dateOfExpiryGreg: "2034/Apr/07",
    dateOfIssueEth: "2016/07/29",
    dateOfIssueGreg: "2024/Apr/17",
    fanNumber: "2712 4655 6587 5260",
    finNumber: "1234 1234 1234",
    serialNumber: "6372383",
    phoneNumber: "0900000000",
    nationalityAmharic: "ኢትዮጵያዊ",
    nationalityEnglish: "Ethiopian",
    regionAmharic: "አዲስ አበባ",
    regionEnglish: "Addis Ababa",
    subcityAmharic: "ቂርቆስ",
    subcityEnglish: "Kirkos",
    woredaAmharic: "ወረዳ 11",
    woredaEnglish: "Woreda 11",
    photoUrl: "/assets/manphoto.png",
    qrCodeUrl: "",
  };
}

async function sendTemplatePreviewSelection(
  chatId: number
) {
  const assets = await loadTemplatePreviewAssets();
  await sendTelegramAction(chatId, "upload_photo");

  let cache: Awaited<ReturnType<typeof readTemplatePreviewCache>> = null;
  try {
    cache = await readTemplatePreviewCacheCached();
  } catch (error) {
    // Preview caching is an optimization. A database outage should not stop
    // users from receiving the existing local assets.
    console.warn("[Telegram template previews] Cache lookup failed; using direct uploads:", error);
  }

  let lockToken: string | null = null;
  try {
    const cacheIsComplete = Boolean(
      cache?.previews &&
        assets.every((asset) => {
          const entry = cache?.previews?.[asset.templateId];
          return Boolean(entry?.fileId && entry.assetKey === asset.assetKey);
        })
    );

    if (!cacheIsComplete) {
      const candidateToken = `${process.pid}-${Date.now()}-${Math.random()}`;
      try {
        if (await acquireTemplatePreviewCacheLock(candidateToken)) {
          lockToken = candidateToken;
          // Re-read once after acquiring the lock because another server
          // instance may have completed some uploads before this request.
          cache = await readTemplatePreviewCache();
        } else {
          cache = await waitForTemplatePreviewCache();
        }
      } catch (error) {
        console.warn("[Telegram template previews] Cache lock unavailable; using direct uploads:", error);
      }
    }

    const acquireReplacementLock = async () => {
      if (lockToken) return;
      const replacementToken = `${process.pid}-${Date.now()}-${Math.random()}`;
      try {
        const acquired = await acquireTemplatePreviewCacheLock(replacementToken);
        if (acquired) {
          lockToken = replacementToken;
          cache = await readTemplatePreviewCache();
        } else {
          cache = await waitForTemplatePreviewCache();
        }
      } catch (error) {
        // If MongoDB is unavailable, direct upload remains a safe fallback.
        console.warn("[Telegram template previews] Could not lock invalid file_id replacement:", error);
      }
    };

    const updatedEntries: Partial<Record<CardTemplateId, TemplatePreviewEntry>> = {};
    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i];
      const templateNumber = asset.templateId.replace("template", "");
      const cachedEntry = cache?.previews?.[asset.templateId];
      const cacheMatchesAsset = Boolean(
        cachedEntry?.fileId && cachedEntry.assetKey === asset.assetKey
      );

      if (cacheMatchesAsset) {
        const cachedResult = await sendTelegramPhotoFileId(
          chatId,
          cachedEntry!.fileId,
          `Template: ${templateNumber}`
        );
        if (cachedResult?.ok) continue;

        // A stale Telegram file_id is unusual, but replacement is serialized
        // as well so concurrent requests do not upload the same asset twice.
        await acquireReplacementLock();
        const refreshedEntry = cache?.previews?.[asset.templateId];
        if (refreshedEntry?.fileId && refreshedEntry.assetKey === asset.assetKey) {
          const refreshedResult = await sendTelegramPhotoFileId(
            chatId,
            refreshedEntry.fileId,
            `Template: ${templateNumber}`
          );
          if (refreshedResult?.ok) continue;
        }
      }

      const uploaded = await sendTelegramPhoto(
        chatId,
        asset.buffer,
        asset.filename,
        `Template: ${templateNumber}`,
        asset.mimeType
      );
      const photos = uploaded?.result?.photo;
      const fileId = Array.isArray(photos)
        ? photos[photos.length - 1]?.file_id
        : undefined;
      if (!uploaded?.ok || typeof fileId !== "string" || fileId.length === 0) {
        throw new Error(`Telegram could not deliver the preview for ${asset.templateId}.`);
      }
      updatedEntries[asset.templateId] = { fileId, assetKey: asset.assetKey };
    }

    if (Object.keys(updatedEntries).length > 0) {
      try {
        await saveTemplatePreviewEntries(updatedEntries);
      } catch (error) {
        // The current request already delivered the images. A later request
        // can safely upload again if persistence is temporarily unavailable.
        console.warn("[Telegram template previews] Could not persist file_ids:", error);
      }
    }
  } finally {
    if (lockToken) {
      await releaseTemplatePreviewCacheLock(lockToken).catch((error) => {
        console.warn("[Telegram template previews] Failed to release cache lock:", error);
      });
    }
  }

  await sendTelegramMessage(chatId, "Please choose a background template:", {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "1", callback_data: "set_template:template1" },
          { text: "2", callback_data: "set_template:template2" },
        ],
        [
          { text: "3", callback_data: "set_template:template3" },
          { text: "4", callback_data: "set_template:template4" },
        ],
        [
          { text: "5", callback_data: "set_template:template5" },
        ],
      ],
    },
  });
}

function isGlobalCancelCommand(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return (
    normalized === "cancel" ||
    normalized === "/cancel" ||
    normalized === "stop" ||
    normalized === "exit" ||
    normalized === "❌ cancel" ||
    /^\/(cancel|stop|exit)(?:@[a-z0-9_]+)?$/.test(normalized)
  );
}

function buildVerifiedCardFilename(idData: EthiopianIdData): string {
  const fallback = `fayda-id-card-${idData.finNumber || "card"}.png`;
  const rawName = (idData.fullNameEnglish || idData.fullNameAmharic || "").trim();
  const safeName = rawName
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, " ")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+|[._]+$/g, "");
  return safeName ? `${safeName}.png` : fallback;
}

async function renderAndDeliverVerifiedCard(
  userId: number,
  chatId: number,
  idData: EthiopianIdData,
  generationId?: string,
  options?: { skipStatusMessage?: boolean }
): Promise<void> {
  const session = getSession(userId, chatId);
  const prefs = await getCustomerPreferences(userId, { fresh: true }).catch(() => ({
    cardTemplate: undefined,
    photoStyle: undefined,
  }));
  const effectiveTemplate: CardTemplateId = prefs.cardTemplate || session.cardTemplate || "template1";
  const effectivePhotoStyle: BotPhotoStyle = prefs.photoStyle || session.photoStyle || "color";
  const isStillActive = () => {
    if (!generationId) return true;
    const latest = getSession(userId, chatId);
    return latest.state === "GENERATING_CARD" && latest.activeRequestId === generationId;
  };
  let actionType: "typing" | "upload_document" = "upload_document";
  const actionTimer = hasActiveTelegramLoading()
    ? null
    : setInterval(() => {
        sendTelegramAction(chatId, actionType).catch(() => {});
      }, 4500);

  try {
    if (options?.skipStatusMessage) {
      // Verified name message already triggered upload_document; don't block rendering.
      if (!hasActiveTelegramLoading()) {
        void sendTelegramAction(chatId, actionType).catch(() => {});
      }
    } else {
      await updateActiveTelegramLoading(
        chatId,
        `✅ Template ${effectiveTemplate.replace("template", "")} and ${effectivePhotoStyle === "bw" ? "Dark" : "Color"} selected. Generating your card...`,
        { action: actionType, parseMode: "Markdown" }
      );
    }

    const { renderCombinedCardBuffer } = await import("@/lib/telegram/card-renderer");
    const renderStartedAt = performance.now();
    const combinedBuf = await renderCombinedCardBuffer(idData, effectivePhotoStyle, effectiveTemplate);
    logPerf("card_render_ms", performance.now() - renderStartedAt, true, {
      template_id: effectiveTemplate,
      photo_style: effectivePhotoStyle,
      bytes: combinedBuf.length,
    });
    if (!isStillActive()) {
      return;
    }
    const docRes = await sendTelegramDocument(
      chatId,
      combinedBuf,
      buildVerifiedCardFilename(idData),
      `FIN: \`${idData.finNumber || "N/A"}\``
    );

    if (!docRes?.ok) {
      if (isStillActive()) clearSessionData(userId);
      await sendTelegramMessage(
        chatId,
        "Card generated, but delivery failed. The OTP was already used, so you were NOT charged. Please tap Print ID Card to start again.",
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
      return;
    }

    const updatedCustomer = await recordCustomerVerificationUsage(userId);
    const remainingPoints = updatedCustomer && typeof updatedCustomer.balance === "number"
      ? updatedCustomer.balance
      : 0;
    if (isStillActive()) clearSessionData(userId);
    await sendTelegramMessage(
      chatId,
      `💰 Remaining verifications: *${remainingPoints}*`,
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
  } catch (error) {
    console.error(`[Bot] Delayed card rendering failed for user ${userId}:`, error);
    if (!isStillActive()) return;
    clearSessionData(userId);
    await sendTelegramMessage(
      chatId,
      "⚠️ We verified your OTP, but card generation failed. You were not charged. Please start Print ID Card again.",
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
  } finally {
    if (actionTimer) clearInterval(actionTimer);
  }
}

async function sendOtpForPrintFlow(
  userId: number,
  chatId: number,
  cleanFan: string
): Promise<void> {
  // Authorize customer verification balance
  const lookup = await lookupCustomerSafely(userId);
  if (!lookup.ok) {
    await sendTelegramMessage(chatId, buildBalanceLookupErrorMessage(), {
      reply_markup: MAIN_MENU_KEYBOARD,
    });
    return;
  }
  const customer = lookup.customer;
  if (!customer) {
    clearSessionData(userId);
    await sendTelegramMessage(chatId, buildAccountNotRegisteredMessage(userId), {
      reply_markup: MAIN_MENU_KEYBOARD,
    });
    return;
  }
  const availableQuota = typeof customer.balance === "number" ? customer.balance : 0;
  if (availableQuota <= 0) {
    clearSessionData(userId);
    await sendTelegramMessage(
      chatId,
      buildInsufficientBalanceMessage(userId),
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
    return;
  }

  // Lock state to REQUESTING_OTP
  const reqId = `${Date.now()}-${Math.random()}`;
  updateSession(userId, { state: "REQUESTING_OTP", fanNumber: cleanFan, activeRequestId: reqId });

  await updateActiveTelegramLoading(
    chatId,
    "⏳ Requesting OTP from Fayda system...",
    { action: "typing" }
  );

  try {
    // Send OTP using customer's custom API key from database (if configured) or server default
    const customerApiKey = customer?.faydaApiKey?.trim() || undefined;
    const otpResponse = await requestFaydaOtp(cleanFan, customerApiKey);

    // Verify request is still active
    const current = getSession(userId, chatId);
    if (current.activeRequestId !== reqId) return;

    if (!otpResponse || !otpResponse.session) {
      throw new Error(otpResponse?.message || "Failed to initiate OTP request from Fayda.");
    }

    updateSession(userId, {
      state: "WAITING_FOR_OTP",
      fanNumber: cleanFan,
      faydaSession: otpResponse.session,
      phone: otpResponse.phone || "",
      activeRequestId: undefined,
    });

    const phoneInfo = otpResponse.phone ? ` to registered phone *${otpResponse.phone}*` : "";
    await sendTelegramMessage(
      chatId,
      `📲 An OTP code has been sent${phoneInfo}.\n\nPlease reply with the *6-digit OTP code*:`
    );
  } catch (err) {
    // Ignore errors from OTP requests belonging to a cancelled or superseded session.
    if (getSession(userId, chatId).activeRequestId !== reqId) return;
    updateSession(userId, { state: "WAITING_FOR_FAN", fanNumber: cleanFan, activeRequestId: undefined });
    const preConnect = (err as any)?.faydaPreConnect === true;
    const networkFailure =
      preConnect ||
      (err as any)?.faydaNetworkAmbiguous === true ||
      (err instanceof TypeError && /fetch failed/i.test(err.message));
    if (networkFailure) {
      const cause = (err as { cause?: { code?: string; message?: string; name?: string } })?.cause;
      console.error(
        "[Fayda send-otp] Network request failed:",
        JSON.stringify({
          name: err instanceof Error ? err.name : "Unknown",
          code: cause?.code || (err as any)?.code || null,
          cause: cause?.message || (err instanceof Error ? err.message : String(err)),
          pre_connect: preConnect,
        })
      );
    }
    const errMsg = preConnect
      ? "Could not connect to the Fayda server right now. No OTP was sent. Please try again in a moment."
      : networkFailure
      ? "Could not get a response from Fayda. The OTP request may still have gone through; check your phone before trying again."
      : err instanceof Error ? err.message : "Error contacting Fayda server";
    await sendTelegramMessage(
      chatId,
      `❌ *Error Requesting OTP:*\n${errMsg}\n\nPlease check your FAN number and try again, or tap *❌ Cancel* to stop.`
    );
  }
}

function formatSavedPreferencesLabel(
  cardTemplate: CardTemplateId,
  photoStyle: BotPhotoStyle
): string {
  const templateLabel = cardTemplate.replace("template", "Template ");
  const styleLabel = photoStyle === "bw" ? "Dark" : "Color";
  return `${templateLabel}, ${styleLabel}`;
}

async function startCardSetupFlow(
  userId: number,
  chatId: number,
  flow: "print" | "pdf",
  knownPreferences?: { cardTemplate?: CardTemplateId; photoStyle?: BotPhotoStyle }
) {
  const existingSession = getSession(userId, chatId);
  const prefs =
    knownPreferences ??
    (await getCustomerPreferences(userId, { fresh: true }).catch(() => ({
      cardTemplate: undefined,
      photoStyle: undefined,
    })));
  const savedTemplate = prefs.cardTemplate || existingSession.cardTemplate;
  const savedPhotoStyle = prefs.photoStyle || existingSession.photoStyle;

  clearSessionData(userId);

  // Reuse persisted preferences automatically instead of re-prompting every time.
  if (savedTemplate && savedPhotoStyle) {
    const nextState = flow === "print" ? "WAITING_FOR_FAN" : "WAITING_FOR_PDF";
    updateSession(userId, {
      state: nextState,
      chatId,
      setupFlow: flow,
      cardTemplate: savedTemplate,
      photoStyle: savedPhotoStyle,
    });
    // Ensure MongoDB holds WAITING_FOR_PDF / WAITING_FOR_FAN before prompting,
    // so an immediate upload hitting another serverless instance is never misrouted.
    await flushSessionPersistence(userId);
    const savedLabel = formatSavedPreferencesLabel(savedTemplate, savedPhotoStyle);
    const prompt =
      flow === "print"
        ? `✅ Using saved preferences (${savedLabel}).\n\nEnter your 16-digit Fayda FAN number.\n\nYou can change these anytime using 🎨 Card Template or 🎨 Dark / Color.`
        : `✅ Using saved preferences (${savedLabel}).\n\nNow upload the PDF document.\n\nYou can change these anytime using 🎨 Card Template or 🎨 Dark / Color.`;
    await sendTelegramPlainMessage(chatId, prompt, { reply_markup: MAIN_MENU_KEYBOARD });
    return;
  }

  if (savedTemplate && !savedPhotoStyle) {
    updateSession(userId, {
      state: "SELECTING_PHOTO_STYLE",
      chatId,
      setupFlow: flow,
      cardTemplate: savedTemplate,
    });
    await flushSessionPersistence(userId);
    try {
      await updateActiveTelegramLoading(
        chatId,
        "Please choose Dark or Color to finish saving your preferences.",
        { action: "upload_photo", keepMessage: true }
      );
      await sendPhotoStylePreviewSelection(chatId);
    } catch (error) {
      clearSessionData(userId);
      console.error(`[Telegram card setup] Photo style selection failed for user ${userId}:`, error);
      await sendTelegramPlainMessage(
        chatId,
        "⚠️ Photo style selection is temporarily unavailable. Please try again.",
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
    }
    return;
  }

  updateSession(userId, {
    state: "SELECTING_TEMPLATE",
    chatId,
    setupFlow: flow,
    ...(savedPhotoStyle ? { photoStyle: savedPhotoStyle } : {}),
  });
  await flushSessionPersistence(userId);

  try {
    await updateActiveTelegramLoading(
      chatId,
      savedPhotoStyle
        ? "Please choose your card template to finish saving your preferences."
        : "Step 1 of 2: Please choose your card template. You will choose Dark/Color next.",
      { action: "upload_photo", keepMessage: true }
    );
    await sendTemplatePreviewSelection(chatId);
  } catch (error) {
    clearSessionData(userId);
    console.error(`[Telegram card setup] Template selection failed for user ${userId}:`, error);
    await sendTelegramPlainMessage(
      chatId,
      "⚠️ Template selection is temporarily unavailable. Please try again.",
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
  }
}

async function sendPhotoStylePreviewSelection(chatId: number) {
  const assets = await loadPhotoStylePreviewAssets();
  await sendTelegramAction(chatId, "upload_photo");

  let cache: Awaited<ReturnType<typeof readTemplatePreviewCache>> = null;
  try {
    cache = await readTemplatePreviewCacheCached("photo-style");
  } catch (error) {
    console.warn("[Telegram photo style previews] Cache lookup failed; using direct uploads:", error);
  }

  let lockToken: string | null = null;
  try {
    const cacheIsComplete = Boolean(
      cache?.previews &&
        assets.every((asset) => {
          const entry = cache?.previews?.[asset.style];
          return Boolean(entry?.fileId && entry.assetKey === asset.assetKey);
        })
    );

    if (!cacheIsComplete) {
      const candidateToken = `${process.pid}-${Date.now()}-${Math.random()}`;
      try {
        if (await acquireTemplatePreviewCacheLock(candidateToken, "photo-style")) {
          lockToken = candidateToken;
          cache = await readTemplatePreviewCache("photo-style");
        } else {
          cache = await waitForTemplatePreviewCache(90_000, "photo-style", PHOTO_STYLE_PREVIEW_IDS);
        }
      } catch (error) {
        console.warn("[Telegram photo style previews] Cache lock unavailable; using direct uploads:", error);
      }
    }

    const updatedEntries: Partial<Record<BotPhotoStyle, TemplatePreviewEntry>> = {};
    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i];
      const caption = asset.style === "color" ? "Color Photo (1)" : "Dark Photo (2)";
      const cachedEntry = cache?.previews?.[asset.style];
      const cacheMatchesAsset = Boolean(
        cachedEntry?.fileId && cachedEntry.assetKey === asset.assetKey
      );

      if (cacheMatchesAsset) {
        const cachedResult = await sendTelegramPhotoFileId(chatId, cachedEntry!.fileId, caption);
        if (cachedResult?.ok) continue;
      }

      const uploaded = await sendTelegramPhoto(
        chatId,
        asset.buffer,
        asset.filename,
        caption,
        asset.mimeType
      );
      const photos = uploaded?.result?.photo;
      const fileId = Array.isArray(photos) ? photos[photos.length - 1]?.file_id : undefined;
      if (!uploaded?.ok || typeof fileId !== "string" || fileId.length === 0) {
        throw new Error(`Telegram could not deliver the ${asset.style} photo preview.`);
      }
      updatedEntries[asset.style] = { fileId, assetKey: asset.assetKey };
    }

    if (Object.keys(updatedEntries).length > 0) {
      try {
        await saveTemplatePreviewEntries(updatedEntries, "photo-style");
      } catch (error) {
        console.warn("[Telegram photo style previews] Could not persist file_ids:", error);
      }
    }
  } finally {
    if (lockToken) {
      await releaseTemplatePreviewCacheLock(lockToken, "photo-style").catch((error) => {
        console.warn("[Telegram photo style previews] Failed to release cache lock:", error);
      });
    }
  }

  await sendTelegramMessage(chatId, "Please choose a photo style:", {
    reply_markup: {
      inline_keyboard: [[
        { text: "1 Color", callback_data: "set_photo_style:color" },
        { text: "2 Dark", callback_data: "set_photo_style:bw" },
      ]],
    },
  });
}

export async function startTelegramLoading(update: any): Promise<() => Promise<void>> {
  const session = createTelegramLoadingSession(update);
  if (!session) return async () => {};
  await session.start();
  return () => session.cleanup();
}

const SAFE_PRE_CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function postFaydaJsonOnce(
  urlString: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number
): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const bodyBuf = Buffer.from(body, "utf8");
    let requestSent = false;
    let settled = false;

    const finishError = (err: any, isPreConnect: boolean) => {
      if (settled) return;
      settled = true;
      const wrapped: any = err instanceof Error ? err : new Error(String(err));
      if (isPreConnect) wrapped.faydaPreConnect = true;
      else wrapped.faydaNetworkAmbiguous = true;
      reject(wrapped);
    };

    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        // Use a fresh TLS connection per OTP request to avoid stale keep-alive
        // socket resets (UND_ERR_SOCKET / ECONNRESET) on serverless and proxies.
        agent: false,
        family: 4,
        headers: {
          ...headers,
          "Content-Length": String(bodyBuf.length),
          Connection: "close",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          const raw = Buffer.concat(chunks).toString("utf8");
          let data: any = null;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch {
            data = null;
          }
          resolve({ status: res.statusCode ?? 0, data });
        });
        res.on("error", (err) => finishError(err, false));
      }
    );

    req.on("socket", (socket) => {
      socket.once("secureConnect", () => {
        requestSent = true;
      });
    });

    req.on("timeout", () => {
      req.destroy();
      const timeoutErr = new Error("Fayda OTP request timed out. Please try again.");
      timeoutErr.name = "AbortError";
      finishError(timeoutErr, !requestSent);
    });

    req.on("error", (err: any) => {
      const code = String(err?.code || err?.cause?.code || "");
      const isPreConnect = !requestSent || SAFE_PRE_CONNECT_CODES.has(code);
      finishError(err, isPreConnect);
    });

    req.write(bodyBuf);
    req.end();
  });
}

// Handle Fayda API: Send OTP using shared server API key (or custom key if provided)
async function requestFaydaOtp(fanNumber: string, apiKey?: string) {
  const effectiveKey = (apiKey || getDefaultFaydaApiKey()).trim();
  if (!effectiveKey) {
    throw new Error("No Fayda API key configured on server.");
  }
  const cleanedFan = fanNumber.replace(/\s+/g, "");
  const payload = JSON.stringify({ fanNumber: cleanedFan });
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "x-api-key": effectiveKey,
  };

  let lastErr: any = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const startedAt = performance.now();
    try {
      const { status, data } = await postFaydaJsonOnce(
        `${FAYDA_BASE_URL}/send-otp`,
        headers,
        payload,
        45_000
      );
      const ok = status >= 200 && status < 300;
      logPerf("fayda_send_otp_ms", performance.now() - startedAt, ok, {
        attempt,
        http_status: status,
      });

      if (!ok) {
        const message = data?.message || `Fayda API error (status ${status})`;
        console.error(`[Fayda send-otp] HTTP ${status} attempt ${attempt}/2: ${message}`);
        if ((status === 502 || status === 503 || status === 504) && attempt < 2) {
          await new Promise((r) => setTimeout(r, 800 + Math.round(Math.random() * 400)));
          continue;
        }
        const httpErr: any = new Error(message);
        httpErr.faydaHttpError = true;
        throw httpErr;
      }
      return data;
    } catch (error: any) {
      if (error?.faydaHttpError) throw error;
      lastErr = error;
      logPerf("fayda_send_otp_ms", performance.now() - startedAt, false, {
        attempt,
        pre_connect: Boolean(error?.faydaPreConnect),
        code: error?.code || error?.cause?.code || undefined,
      });

      // Only retry when the connection failed BEFORE the request could reach Fayda,
      // so we never trigger duplicate OTP SMS messages.
      if (error?.faydaPreConnect && attempt < 2) {
        await new Promise((r) => setTimeout(r, 800 + Math.round(Math.random() * 400)));
        continue;
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("Fayda OTP request timed out. Please try again.");
      }
      throw error;
    }
  }
  throw lastErr || new Error("Error contacting Fayda server");
}

// Handle Fayda API: Verify OTP using shared server API key (or custom key if provided)
async function verifyFaydaOtp(otp: string, fanNumber: string, session: string, apiKey?: string) {
  const effectiveKey = (apiKey || getDefaultFaydaApiKey()).trim();
  if (!effectiveKey) {
    throw new Error("No Fayda API key configured on server.");
  }

  const payload = {
    otp: String(otp).trim(),
    fanNumber: String(fanNumber).replace(/\s+/g, ""),
    session,
  };

  let lastErr: any = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const attemptStartedAt = performance.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 120000);
    timeoutId.unref?.();
    try {
      const res = await fetch(`${FAYDA_BASE_URL}/verify-otp-json`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": effectiveKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const data = await res.json().catch((parseErr) => {
        clearTimeout(timeoutId);
        if (controller.signal.aborted) throw parseErr;
        return null;
      });
      clearTimeout(timeoutId);
      logPerf("fayda_verify_otp_ms", performance.now() - attemptStartedAt, res.ok, {
        attempt,
        http_status: res.status,
      });
      if (!res.ok) {
        const baseMsg = data?.message || `Verification failed (status ${res.status})`;
        const msg = res.status >= 500 ? `${baseMsg} (Fayda service ${res.status}, temporary)` : baseMsg;
        const e: any = new Error(msg);
        // 4xx = bad/expired/used OTP or bad request; 5xx = upstream/service issue (retryable)
        e.faydaRejected = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        e.status = res.status;
        console.error(`[Fayda verify-otp-json] HTTP ${res.status} attempt ${attempt}/2:`, data);
        // Retry transient upstream failures once
        if (res.status >= 500 && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        throw e;
      }
      return data;
    } catch (err) {
      clearTimeout(timeoutId);
      if (err instanceof Error && err.name === "AbortError") {
        lastErr = new Error("Verification timed out after 120 seconds. Please try again.");
        if (attempt < 2) continue;
        throw lastErr;
      }
      lastErr = err;
      const status = (err as any)?.status;
      if (status >= 500 && attempt < 2) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error("Verification failed. Please try again.");
}

// Helper to forward user payment screenshot to Admin Telegram
async function forwardPaymentScreenshotToAdmin(
  message: any,
  senderUserId: number,
  senderChatId: number
) {
  const adminChatId = getAdminTelegramChatId();
  const username = message.from?.username ? `@${message.from.username}` : "None";
  const firstName = message.from?.first_name || "";
  const lastName = message.from?.last_name || "";
  const fullName = `${firstName} ${lastName}`.trim() || "User";

  const token = getBotToken();

  // Escape Markdown characters in username/name to prevent formatting errors
  const safeFullName = fullName.replace(/[_*`\[\]]/g, "\\$&");
  const safeUsername = username.replace(/[_*`\[\]]/g, "\\$&");

  // Extract customer caption or claimed amount if provided
  const customerCaption = message.caption?.trim() || "";
  const safeCustomerCaption = customerCaption
    ? customerCaption.replace(/[_*`\[\]]/g, "\\$&")
    : "";

  // Caption with customer identification details and claimed amount
  let adminCaption =
    `🧾 *New Payment Receipt Received!*\n\n` +
    `👤 *Sender:* ${safeFullName} (${safeUsername})\n` +
    `🆔 *Telegram User ID:* \`${senderUserId}\`\n` +
    `💬 *Chat ID:* \`${senderChatId}\`\n`;

  if (safeCustomerCaption) {
    adminCaption += `💵 *Claimed Amount / Note:* ${safeCustomerCaption}\n`;
  } else {
    adminCaption += `💵 *Claimed Amount / Note:* _None provided_\n`;
  }

  adminCaption +=
    `⏰ *Time:* ${new Date().toLocaleString()}\n\n` +
    `_Please review the payment receipt and manually update the customer's balance in the admin dashboard._`;

  // Always respond to the customer first so they have immediate confirmation
  await sendTelegramMessage(
    senderChatId,
    "✅ *Payment receipt received!*\n\n" +
      "Your payment proof has been forwarded to our administration team for review.\n\n" +
      "Your verification balance will be updated once manually confirmed. Thank you!",
    { reply_markup: MAIN_MENU_KEYBOARD }
  );

  console.log(`[Screenshot Forward] Attempting forward to admin chat ${adminChatId} from user ${senderUserId}`);

  if (adminChatId) {
    try {
      // 1. First attempt: Copy the media message directly with the formatted caption
      const copyRes = await fetchWithRetry(
        `${TELEGRAM_API_BASE}/bot${token}/copyMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: Number(adminChatId),
            from_chat_id: senderChatId,
            message_id: message.message_id,
            caption: adminCaption,
            parse_mode: "Markdown",
          }),
        },
        3,
        30000
      );
      const copyData = await copyRes.json().catch(() => null);

      if (copyData?.ok) {
        console.log(`[Screenshot Forward] Successfully copied media and caption to admin chat ${adminChatId}`);
      } else {
        console.warn(`[Screenshot Forward] copyMessage with caption failed (${copyData?.description}), attempting copy without caption...`);

        // 2. Fallback: Copy media without caption, then send caption as a separate message
        const fallbackRes = await fetchWithRetry(
          `${TELEGRAM_API_BASE}/bot${token}/copyMessage`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: Number(adminChatId),
              from_chat_id: senderChatId,
              message_id: message.message_id,
            }),
          },
          3,
          30000
        );
        const fallbackData = await fallbackRes.json().catch(() => null);

        if (fallbackData?.ok) {
          await sendTelegramMessage(
            Number(adminChatId),
            adminCaption,
            { parse_mode: "Markdown" }
          );
          console.log(`[Screenshot Forward] Successfully copied media and sent separate caption to admin chat ${adminChatId}`);
        } else {
          console.error(`[Screenshot Forward] copyMessage completely failed:`, fallbackData);
          // 3. Fallback: Notify admin via text message so the admin knows a payment was submitted
          await sendTelegramMessage(
            Number(adminChatId),
            `⚠️ *New Payment Receipt Notice*\n\nUser *${safeFullName}* (${safeUsername}) with ID \`${senderUserId}\` sent a payment screenshot/PDF, but forwarding the media file failed (${fallbackData?.description || "unknown error"}).\nClaimed note: ${safeCustomerCaption || "None"}\nPlease check the bot conversation directly.`
          );
        }
      }
    } catch (err) {
      console.error("[Screenshot Forward Error]:", err);
    }
  } else {
    console.warn(`[Screenshot Forward] ADMIN_TELEGRAM_ID is not configured in environment.`);
  }
}

// Main Telegram Update Handler
export async function handleTelegramUpdate(
  update: any,
  existingStopLoading?: () => Promise<void>,
  existingLoadingSession?: TelegramLoadingSession
) {
  if (existingStopLoading) {
    try {
      await handleTelegramUpdateInner(update);
    } finally {
      await existingStopLoading();
    }
    return;
  }

  const loadingSession = existingLoadingSession ?? createTelegramLoadingSession(update);
  if (!loadingSession) {
    await handleTelegramUpdateInner(update);
    return;
  }

  await loadingSession.start();
  try {
    await runWithTelegramLoading(loadingSession, () => handleTelegramUpdateInner(update));
  } catch (err) {
    await loadingSession.replaceWithError(TELEGRAM_GENERIC_ERROR_MESSAGE);
    throw err;
  } finally {
    await loadingSession.cleanup();
  }
}

async function handleTelegramUpdateInner(update: any) {
  {
    const incoming = update?.message || update?.edited_message || update?.callback_query?.message;
    const incomingUserId = update?.callback_query?.from?.id || incoming?.from?.id || incoming?.chat?.id;
    const incomingChatId = incoming?.chat?.id;
    const incomingText = typeof incoming?.text === "string" ? incoming.text.trim() : "";
    const isStatelessReadCmd =
      !update?.callback_query &&
      !incoming?.document &&
      !incoming?.photo &&
      (incomingText === "/help" ||
        incomingText === "❓ Help" ||
        incomingText === "/balance" ||
        incomingText === "💰 Balance" ||
        incomingText === "💰 Check Balance" ||
        isRechargeCommandText(incomingText));
    if (typeof incomingUserId === "number" && typeof incomingChatId === "number") {
      const localState = getSession(incomingUserId, incomingChatId).state;
      const hasAttachment = Boolean(incoming?.document || (Array.isArray(incoming?.photo) && incoming.photo.length > 0));
      // Always refresh session from MongoDB on attachments if this instance does not
      // already know the user is in a PDF state, so a stale cached IDLE session can
      // never misroute a PDF upload to the payment-receipt forwarder.
      const forceHydrate =
        hasAttachment && localState !== "WAITING_FOR_PDF" && localState !== "PROCESSING_PDF";
      // Skip blocking session hydration on stateless read commands when local state is idle.
      if (
        forceHydrate ||
        !isStatelessReadCmd ||
        localState === "PROCESSING_PDF" ||
        localState === "SELECTING_TEMPLATE" ||
        localState === "SELECTING_PHOTO_STYLE"
      ) {
        await hydrateSession(incomingUserId, incomingChatId, forceHydrate ? { force: true } : undefined);
      }
    }

    // Support callback queries (e.g. from inline keyboard for template selection)
    if (update?.callback_query) {
    const cb = update.callback_query;
    const cbData = cb.data;
    const cbUserId = cb.from?.id;
    const cbChatId = cb.message?.chat?.id;

    if (cbData && cbData.startsWith("demo_card:") && cbChatId && cbUserId) {
      const action = cbData.split(":")[1];
      const session = getSession(cbUserId, cbChatId);

      if (action === "cancel") {
        clearSessionData(cbUserId);
        await sendTelegramPlainMessage(
          cbChatId,
          "✅ Temporary PDF extraction data has been cleared.",
          { reply_markup: MAIN_MENU_KEYBOARD }
        );
        return;
      }

      if (!session.pendingDemoCard) {
        await sendTelegramPlainMessage(
          cbChatId,
          "Your PDF preview session has expired. Tap 📄 Extract Information from PDF to upload a new document.",
          { reply_markup: MAIN_MENU_KEYBOARD }
        );
        return;
      }

      if (action === "edit") {
        await sendTelegramPlainMessage(
          cbChatId,
          "✏️ Select which field you would like to correct:",
          { reply_markup: buildEditDemoFieldsKeyboard() }
        );
        return;
      }

      if (action === "pick") {
        const fieldKey = cbData.split(":")[2] as DemoCardFieldKey;
        const fieldMeta = EDITABLE_DEMO_FIELDS.find((f) => f.key === fieldKey);
        if (!fieldMeta) {
          return;
        }
        const currentVal = session.pendingDemoCard[fieldKey]?.displayValue || "Not found";
        updateSession(cbUserId, {
          state: "EDITING_PDF_FIELD",
          chatId: cbChatId,
          editingDemoField: fieldKey,
        });
        await sendTelegramPlainMessage(
          cbChatId,
          `✏️ Editing: ${fieldMeta.label}\nCurrent value: ${currentVal}\n\nSend the corrected value as a text message (or tap ❌ Cancel to abort).`
        );
        return;
      }

      if (action === "to_template") {
        const conflicts = getConflictingDemoFields(session.pendingDemoCard);
        if (conflicts.length > 0) {
          const names = conflicts.map((c) => c.label).join(", ");
          await sendTelegramPlainMessage(
            cbChatId,
            `⚠️ Cannot populate template yet because these fields have conflicting values: ${names}.\n\nPlease correct them first using ✏️ Correct a Field.`,
            { reply_markup: buildEditDemoFieldsKeyboard() }
          );
          return;
        }
        await updateActiveTelegramLoading(
          cbChatId,
          "⏳ Generating card using your selected template...",
          { action: "upload_document" }
        );
        await renderAndSendTemplateCardFromPdf(cbUserId, cbChatId, session.pendingDemoCard);
        await sendTelegramPlainMessage(
          cbChatId,
          "Done! You can edit a field, re-generate, or clear temporary PDF data:",
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: "✏️ Correct a Field", callback_data: "demo_card:edit" }],
                [{ text: "🪪 Re-generate with My Template", callback_data: "demo_card:to_template" }],
                [{ text: "✅ Done / Clear Data", callback_data: "demo_card:cancel" }],
              ],
            },
          }
        );
        return;
      }

      if (action === "render") {
        await renderAndSendDemoCard(cbUserId, cbChatId, session.pendingDemoCard);
        await sendTelegramPlainMessage(
          cbChatId,
          "Want to populate your selected template, edit a field, or clear this temporary data?",
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: "🪪 Generate with My Template", callback_data: "demo_card:to_template" }],
                [{ text: "✏️ Correct a Field", callback_data: "demo_card:edit" }],
                [{ text: "✅ Done / Clear Data", callback_data: "demo_card:cancel" }],
              ],
            },
          }
        );
        return;
      }
      return;
    }

    if (cbData && cbData.startsWith("set_photo_style:")) {
      const chosen = cbData.split(":")[1] as BotPhotoStyle;
      if (chosen === "color" || chosen === "bw") {
        const activeSession = getSession(cbUserId, cbChatId);
        const setupFlow = activeSession.setupFlow;
        const styleLabel = chosen === "bw" ? "Dark" : "Color";
        const templateLabel = (activeSession.cardTemplate || "template1").replace("template", "Template ");
        const persistStyle = updateCustomerPhotoStyle(cbUserId, chosen).catch((err) => {
          console.warn(`[Telegram] Failed to persist photoStyle=${chosen} for user ${cbUserId}:`, err);
          return false;
        });
        updateSession(cbUserId, {
          photoStyle: chosen,
          state: setupFlow === "print" ? "WAITING_FOR_FAN" : setupFlow === "pdf" ? "WAITING_FOR_PDF" : activeSession.state,
        });
        const flushStyleSession = flushSessionPersistence(cbUserId);

        if (setupFlow === "print" && activeSession.pendingVerifiedIdData) {
          await Promise.all([persistStyle, flushStyleSession]);
          const genId = `gen-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
          updateSession(cbUserId, { state: "GENERATING_CARD", setupFlow: "print", activeRequestId: genId });
          await flushSessionPersistence(cbUserId);
          await renderAndDeliverVerifiedCard(cbUserId, cbChatId, activeSession.pendingVerifiedIdData, genId);
          return;
        }

        if (setupFlow === "print") {
          await Promise.all([
            persistStyle,
            flushStyleSession,
            sendTelegramPlainMessage(
              cbChatId,
              `✅ You selected ${templateLabel} and ${styleLabel}.\n\nEnter your 16-digit Fayda FAN number.`,
              { reply_markup: MAIN_MENU_KEYBOARD }
            ),
          ]);
          return;
        }
        if (setupFlow === "pdf") {
          await Promise.all([
            persistStyle,
            flushStyleSession,
            sendTelegramPlainMessage(
              cbChatId,
              `✅ You selected ${templateLabel} and ${styleLabel}.\n\nNow upload the PDF document.`,
              { reply_markup: MAIN_MENU_KEYBOARD }
            ),
          ]);
          return;
        }

        await Promise.all([
          persistStyle,
          flushStyleSession,
          sendTelegramMessage(
            cbChatId,
            `✅ You selected *${styleLabel}* photo style.`,
            { reply_markup: MAIN_MENU_KEYBOARD }
          ),
        ]);
      }
      return;
    }

    if (cbData && cbData.startsWith("set_template:")) {
      const chosen = cbData.split(":")[1] as CardTemplateId;
      if (["template1", "template2", "template3", "template4", "template5"].includes(chosen)) {
        const activeSession = getSession(cbUserId, cbChatId);
        const setupFlow = activeSession.setupFlow;
        const persistTemplate = updateCustomerCardTemplate(cbUserId, chosen).catch((err) => {
          console.warn(`[Telegram] Failed to persist cardTemplate=${chosen} for user ${cbUserId}:`, err);
          return false;
        });
        updateSession(cbUserId, { cardTemplate: chosen });

        if (setupFlow === "print" || setupFlow === "pdf") {
          const prefs = await getCustomerPreferences(cbUserId, { fresh: true }).catch(() => ({
            cardTemplate: undefined,
            photoStyle: undefined,
          }));
          const savedPhotoStyle = prefs.photoStyle || activeSession.photoStyle;
          if (savedPhotoStyle) {
            const nextState = setupFlow === "print" ? "WAITING_FOR_FAN" : "WAITING_FOR_PDF";
            updateSession(cbUserId, {
              state: nextState,
              setupFlow,
              cardTemplate: chosen,
              photoStyle: savedPhotoStyle,
            });
            const savedLabel = formatSavedPreferencesLabel(chosen, savedPhotoStyle);
            await Promise.all([
              persistTemplate,
              flushSessionPersistence(cbUserId),
              sendTelegramPlainMessage(
                cbChatId,
                setupFlow === "print"
                  ? `✅ Saved preferences (${savedLabel}).\n\nEnter your 16-digit Fayda FAN number.`
                  : `✅ Saved preferences (${savedLabel}).\n\nNow upload the PDF document.`,
                { reply_markup: MAIN_MENU_KEYBOARD }
              ),
            ]);
            return;
          }

          const templateNum = chosen.replace("template", "");
          updateSession(cbUserId, { state: "SELECTING_PHOTO_STYLE", setupFlow });
          await Promise.all([
            persistTemplate,
            flushSessionPersistence(cbUserId),
            updateActiveTelegramLoading(
              cbChatId,
              `✅ You selected Template ${templateNum}.\nStep 2 of 2: Choose Color or Dark.`,
              { action: "upload_photo", keepMessage: true }
            ),
          ]);
          try {
            await sendPhotoStylePreviewSelection(cbChatId);
          } catch (error) {
            clearSessionData(cbUserId);
            console.error(`[Telegram card setup] Photo style selection failed for user ${cbUserId}:`, error);
            await sendTelegramPlainMessage(
              cbChatId,
              "⚠️ Photo style selection is temporarily unavailable. Please tap Print ID Card or Upload the document to try again.",
              { reply_markup: MAIN_MENU_KEYBOARD }
            );
          }
          return;
        }

        const templateNames: Record<string, string> = {
          template1: "Template 1 (Classic Boxed)",
          template2: "Template 2 (Clean Cutout)",
          template3: "Template 3 (Soft Glow)",
          template4: "Template 4 (Light Gold Back)",
          template5: "Template 5 (High-Contrast Dark)",
        };

        await Promise.all([persistTemplate, flushSessionPersistence(cbUserId)]);
        if (cbChatId) {
          await sendTelegramMessage(
            cbChatId,
            `✅ You selected *${templateNames[chosen] || chosen}*.`,
            { reply_markup: MAIN_MENU_KEYBOARD }
          );
        }
      }
      return;
    }
  }

    const message = update?.message || update?.edited_message;
    if (!message) return;

    const chatId = message.chat.id;
    const userId = message.from?.id || chatId;

    // Global cancellation: always works immediately regardless of session state,
    // rate limit, or user lock (scoped strictly to this user/chat).
    const currentSession = getSession(userId, chatId);
    if (isGlobalCancelCommand(message.text)) {
      const previousState = currentSession.state;
      const activePdfJobId = currentSession.activePdfJobId;
      clearSessionData(userId);
      releaseUserLock(userId);
      const cancelledPdfJobs = await cancelUserPdfJobs(userId, chatId, activePdfJobId);
      const cancelMsg =
        cancelledPdfJobs > 0
          ? "✅ *Cancelled.* Your PDF job has been stopped and your reserved PDF credit has been restored. You can start a new request anytime."
          : previousState !== "IDLE" && previousState !== "COMPLETED" && previousState !== "CANCELLED"
          ? "✅ *Cancelled.* Your current request has been cleared. You can start a new request anytime."
          : "✅ *Cancelled.* No active request was running. Select an option from the menu below to begin.";
      await sendTelegramMessage(chatId, cancelMsg, { reply_markup: MAIN_MENU_KEYBOARD });
      return;
    }

    // If user is in PDF Extraction mode, handle uploaded files locally and NEVER forward to admin
    if (currentSession.state === "PROCESSING_PDF") {
      await sendTelegramPlainMessage(
        chatId,
        "⏳ Your PDF is currently being analyzed. Please wait for the report to finish (or send /cancel to stop)."
      );
      return;
    }

  if (currentSession.state === "SELECTING_TEMPLATE" || currentSession.state === "SELECTING_PHOTO_STYLE") {
    if (!isRechargeCommandText(message.text)) {
      await sendTelegramPlainMessage(
        chatId,
        currentSession.state === "SELECTING_TEMPLATE"
          ? "Please choose a template using the buttons above, or send cancel to stop."
          : "Please choose Color or Dark using the buttons above, or send cancel to stop."
      );
      return;
    }
  }

  if (currentSession.state === "WAITING_FOR_PDF" && (message.document || message.photo)) {
    await handlePdfExtractionUpload(message, userId, chatId, update.update_id);
    return;
  }

    // Check if message contains a payment screenshot or PDF receipt (photo or image/pdf document)
    const isReceiptAttachment =
    (message.photo && message.photo.length > 0) ||
    (message.document &&
      (message.document.mime_type?.startsWith("image/") ||
        message.document.mime_type === "application/pdf" ||
        message.document.file_name?.match(/\.(png|jpe?g|webp|pdf)$/i)));

    if (isReceiptAttachment) {
      await forwardPaymentScreenshotToAdmin(message, userId, chatId);
      return;
    }

    if (!message.text) return;
    const text = message.text.trim();

    // Basic abuse / rate limiting protection
    if (!checkRateLimit(userId)) {
    await sendTelegramMessage(
      chatId,
      "⚠️ Too many requests. Please wait a moment before sending another message."
    );
    return;
  }

    // Handle Global Recharge Command anytime (works from any screen/session state)
    const isRechargeCommand = isRechargeCommandText(text);

    if (isRechargeCommand) {
    clearSessionData(userId);
    releaseUserLock(userId);
    await sendTelegramPlainMessage(chatId, RECHARGE_INSTRUCTIONS_MESSAGE, {
      reply_markup: MAIN_MENU_KEYBOARD,
    });
    return;
  }

    // Handle PDF Information Extraction Menu Command (Phase 1 only)
    const isExtractPdfCmd =
    text === "Upload the document" ||
    text === "📄 Extract Information from PDF" ||
    text === "/extract" ||
    text === "/extractpdf";

    if (isExtractPdfCmd) {
    clearSessionData(userId);
    const pdfBalance = await getPdfEntitlementSummary(userId);
    if (pdfBalance.freeTrialsRemaining <= 0 && pdfBalance.pdfCreditsAvailable <= 0) {
      // Preserve extraction intent for the next attachment so an attempted
      // generation cannot fall through to the global payment-receipt handler.
      updateSession(userId, { state: "WAITING_FOR_PDF", chatId });
      await flushSessionPersistence(userId);
      await sendTelegramMessage(
        chatId,
        buildInsufficientPdfBalanceMessage(userId),
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
      return;
    }
    await startCardSetupFlow(userId, chatId, "pdf");
    return;
  }

    // Handle Help Command
    if (text === "/help" || text === "❓ Help") {
    await sendTelegramMessage(
      chatId,
      "ℹ️ *Menu & Commands:*\n\n" +
        "• *🪪 Print ID Card* (`/start`) - Verify FAN and generate print-ready ID cards\n" +
        "• *📄 Extract Information from PDF* (`/extract`) - Analyze a PDF and extract structured info\n" +
        "• *💰 Balance* (`/balance`) - View your remaining verification count\n" +
        "• *🎨 Card Template* (`/template`) - Switch card layout style\n" +
        "• *💳 Recharge (Upload Receipt)* - Instructions to top up your balance\n" +
        "• *❌ Cancel* (`/cancel`) - Cancel current active session\n" +
        "• *❓ Help* (`/help`) - View this help message\n\n" +
        "💡 *How to Recharge:* Transfer your payment and send the payment screenshot or PDF receipt directly into this chat anytime.",
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
    return;
  }

    // Handle Photo Style Selection Command
    const isPhotoStyleCmd =
    text === "🎨 Dark / Color" ||
    text === "🖼 Photo Style" ||
    text === "/photo" ||
    text === "/photostyle" ||
    text.toLowerCase() === "photo style";

    if (isPhotoStyleCmd) {
    try {
      await sendPhotoStylePreviewSelection(chatId);
    } catch (error) {
      console.error(`[Telegram photo style previews] Failed for user ${userId}:`, error);
      await sendTelegramPlainMessage(
        chatId,
        "\u26a0\ufe0f Dark/Color previews are temporarily unavailable. Please try again in a moment.",
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
    }
    return;

    /*
    const customer = await findCustomerByTelegramId(userId).catch(() => null);
    const session = getSession(userId, chatId);
    const currentPhotoStyle: BotPhotoStyle = customer?.photoStyle || session.photoStyle || "color";
    const photoStyleMarkup = {
      inline_keyboard: [
        [
          {
            text: `${currentPhotoStyle === "color" ? "✅ " : ""}Color`,
            callback_data: "set_photo_style:color",
          },
          {
            text: `${currentPhotoStyle === "bw" ? "✅ " : ""}Dark`,
            callback_data: "set_photo_style:bw",
          },
        ],
      ],
    };

    await sendTelegramMessage(
      chatId,
      `🎨 *Dark / Color Selection*\n\nCurrent style: *${currentPhotoStyle === "bw" ? "Dark" : "Color"}*\n\nChoose how the portrait photo should appear on your cards:`,
      { reply_markup: photoStyleMarkup }
    );
    return;
    */
  }

    // Handle Card Template Selection Command
    const isTemplateCmd =
    text === "🎨 Card Template" ||
    text === "/template" ||
    text === "/templates" ||
    text.toLowerCase() === "template";

    if (isTemplateCmd) {
    try {
      await sendTemplatePreviewSelection(chatId);
    } catch (error) {
      console.error(`[Telegram template previews] Failed for user ${userId}:`, error);
      await sendTelegramPlainMessage(
        chatId,
        "⚠️ Template previews are temporarily unavailable. Please try again in a moment.",
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
    }
    return;
  }

    // Handle Balance Command (Optimized for instant delivery)
    const trimmedLower = text.trim().toLowerCase();
    if (
    text === "/balance" ||
    text === "💰 Balance" ||
    text === "💰 Check Balance" ||
    trimmedLower === "balance" ||
    trimmedLower === "/balance" ||
    trimmedLower === "check balance"
  ) {
    // Single authoritative MongoDB query returns both verification balance and
    // PDF entitlement summary (50% fewer DB round-trips, zero financial caching).
    const { ok: lookupOk, customer, pdfBalance } = await getBalanceForReply(userId);

    // Never report "Account Not Registered" on a transient DB error or timeout.
    if (!lookupOk) {
      await sendTelegramMessage(chatId, buildBalanceLookupErrorMessage(), {
        reply_markup: MAIN_MENU_KEYBOARD,
      });
      return;
    }

    // Only show "Account Not Registered" when the customer genuinely does not exist.
    if (!customer) {
      const completeBalanceMsg = buildAccountNotRegisteredMessage(userId) +
        `\n\n📄 *PDF Extraction Balance / የPDF ማውጣት ሂሳብ*\n` +
      `• *PDF generations available / ቀሪ የPDF ማመንጫዎች:* ${pdfBalance.totalAvailable}\n` +
      `• *Successful PDF generations / በተሳካ ሁኔታ የተፈጠሩ PDF ሰነዶች:* ${pdfBalance.pdfSuccessfulExtractions}`;
      await sendTelegramMessage(chatId, completeBalanceMsg, {
        reply_markup: MAIN_MENU_KEYBOARD,
      });
      return;
    }

    // Return the balance assigned by the admin
    const remainingVerifications = typeof customer.balance === "number" ? customer.balance : 0;
    const usedVerifications = typeof customer.usedCount === "number" ? customer.usedCount : 0;
    const accountLabel = customer.telegramUsername
      ? `@${customer.telegramUsername.replace(/[_*`\[\]]/g, "\\$&")}`
      : `User \`${userId}\``;

    let balanceMsg =
      `💰 *Your Verification Balance*\n\n` +
      `• *Remaining balance:* ${remainingVerifications} verifications\n` +
      `• *Used verifications:* ${usedVerifications}\n` +
      `• *Account:* ${accountLabel}\n`;

    balanceMsg +=
      `\n📄 *PDF Extraction Balance / የPDF ማውጣት ሂሳብ*\n` +
      `• *PDF generations available / ቀሪ የPDF ማመንጫዎች:* ${pdfBalance.totalAvailable}\n` +
      `• *Successful PDF generations / በተሳካ ሁኔታ የተፈጠሩ PDF ሰነዶች:* ${pdfBalance.pdfSuccessfulExtractions}`;

    if (remainingVerifications <= 0) {
      balanceMsg += `\n\n${buildInsufficientBalanceMessage(userId)}`;
    } else {
      balanceMsg += `\n✅ *Ready to print!* Tap *🪪 Print ID Card* to begin verification.`;
    }

    // Instant direct delivery in a single network roundtrip
    await sendTelegramMessage(chatId, balanceMsg, {
      reply_markup: MAIN_MENU_KEYBOARD,
    });
    return;
  }

    // Acquire concurrency lock per user
    if (!acquireUserLock(userId)) {
    console.log(`[Bot] Concurrent request blocked for user ${userId}.`);
    // Silently ignore rapid repeated clicks or updates while lock is held
    return;
  }

    try {
      const session = getSession(userId, chatId);
    // Handle /start or /restart command: send welcome and menu
    if (text === "/start" || text === "/restart") {
      clearSessionData(userId);
      await sendTelegramMessage(
        chatId,
        "👋 *Welcome to Fayda Bot!*\n\nSelect an option from the menu below to begin.",
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
      return;
    }

    // Handle "Print ID Card" command
    if (text === "🪪 Print ID Card") {
      if (
        session.state === "REQUESTING_OTP" ||
        session.state === "VERIFYING_OTP" ||
        session.state === "GENERATING_CARD"
      ) {
        await sendTelegramMessage(
          chatId,
          "⏳ Your request is already being processed. Please wait..."
        );
        return;
      }

      if (session.state === "WAITING_FOR_OTP") {
        await sendTelegramMessage(
          chatId,
          "📲 An OTP has already been sent to your phone. Please reply with the *6-digit OTP code*, or tap *❌ Cancel* to start over.",
          { reply_markup: MAIN_MENU_KEYBOARD }
        );
        return;
      }

      // Check customer registration and balance
      const lookup = await lookupCustomerSafely(userId);
      if (!lookup.ok) {
        await sendTelegramMessage(chatId, buildBalanceLookupErrorMessage(), {
          reply_markup: MAIN_MENU_KEYBOARD,
        });
        return;
      }
      const customer = lookup.customer;
      if (!customer) {
        clearSessionData(userId);
        await sendTelegramMessage(chatId, buildAccountNotRegisteredMessage(userId), {
          reply_markup: MAIN_MENU_KEYBOARD,
        });
        return;
      }
      const availablePoints = typeof customer.balance === "number" ? customer.balance : 0;
      if (availablePoints <= 0) {
        clearSessionData(userId);
        await sendTelegramMessage(
          chatId,
          buildInsufficientBalanceMessage(userId),
          { reply_markup: MAIN_MENU_KEYBOARD }
        );
        return;
      }

      await startCardSetupFlow(userId, chatId, "print", {
        cardTemplate: customer.cardTemplate,
        photoStyle: customer.photoStyle,
      });
      return;
    }

    // 2. Validate current state transitions
    switch (session.state) {
      case "EDITING_PDF_FIELD": {
        const fieldKey = session.editingDemoField as DemoCardFieldKey | undefined;
        if (!fieldKey || !session.pendingDemoCard) {
          clearSessionData(userId);
          await sendTelegramPlainMessage(
            chatId,
            "Your PDF preview session has expired. Tap 📄 Extract Information from PDF to start again.",
            { reply_markup: MAIN_MENU_KEYBOARD }
          );
          return;
        }

        const updated = applyDemoCardCorrection(session.pendingDemoCard, fieldKey, text);
        updateSession(userId, {
          state: "REVIEWING_PDF_CARD",
          chatId,
          pendingDemoCard: stripDemoCardBuffers(updated),
          editingDemoField: undefined,
        });

        await updateActiveTelegramLoading(
          chatId,
          `✅ Updated ${updated[fieldKey].label} to: ${updated[fieldKey].displayValue}\nRendering updated SAMPLE / DEMO card preview...`,
          { action: "upload_photo", keepMessage: true }
        );
        await renderAndSendDemoCard(userId, chatId, updated);
        await sendTelegramPlainMessage(
          chatId,
          "Edit another field or finish and clear temporary PDF data:",
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: "🪪 Generate with My Template", callback_data: "demo_card:to_template" }],
                [{ text: "✏️ Correct Another Field", callback_data: "demo_card:edit" }],
                [{ text: "✅ Done / Clear Data", callback_data: "demo_card:cancel" }],
              ],
            },
          }
        );
        break;
      }
      case "WAITING_FOR_FAN": {
        const cleanFan = text.replace(/[\s-]/g, "");

        if (!/^\d{16}$/.test(cleanFan)) {
          await sendTelegramMessage(
            chatId,
            "❌ *Invalid FAN Format*\n\nPlease enter a valid 16-digit FAN number (numbers only, e.g. `8029 5016 4312 4539`)."
          );
          return;
        }

        await sendOtpForPrintFlow(userId, chatId, cleanFan);
        break;
      }

      case "REQUESTING_OTP": {
        // User sent duplicate FAN or other message while OTP request is in flight
        console.log(`[Bot] User ${userId} sent message while in REQUESTING_OTP. Ignored.`);
        break;
      }

      case "WAITING_FOR_OTP": {
        const cleanOtp = text.replace(/[\s-]/g, "");

        if (!/^\d{6}$/.test(cleanOtp)) {
          await sendTelegramMessage(
            chatId,
            "❌ *Invalid OTP Format*\n\nPlease enter the *6-digit* verification code sent to your phone (numbers only, e.g. `123456`)."
          );
          return;
        }

        if (!session.fanNumber || !session.faydaSession) {
          clearSessionData(userId);
          await sendTelegramMessage(
            chatId,
            "⚠️ Your verification session has expired. Tap *🪪 Print ID Card* to begin a new session.",
            { reply_markup: MAIN_MENU_KEYBOARD }
          );
          return;
        }

        // Lock state to VERIFYING_OTP with unique request token
        const reqId = `${Date.now()}-${Math.random()}`;
        updateSession(userId, { state: "VERIFYING_OTP", activeRequestId: reqId });

        await updateActiveTelegramLoading(
          chatId,
          "⏳ Verifying OTP with Fayda government service... (This may take up to 30 seconds)",
          { action: "typing" }
        );

        // Keep chat action active every 4.5s so user sees bot is alive and doesn't send duplicate OTPs
        let actionType: "typing" | "upload_document" = "typing";
        const actionTimer = hasActiveTelegramLoading()
          ? null
          : setInterval(() => {
              sendTelegramAction(chatId, actionType).catch(() => {});
            }, 4500);

        try {
          console.log(`[Bot] Verifying OTP for user ${userId}...`);

          // Check customer API key from database if configured
          const customerRecord = await findCustomerByTelegramId(userId).catch(() => null);
          const customerApiKey = customerRecord?.faydaApiKey?.trim() || undefined;

          // Verify OTP using customer's custom API key (if configured) or server default
          const verifyResponse = await verifyFaydaOtp(
            cleanOtp,
            session.fanNumber,
            session.faydaSession,
            customerApiKey
          );

          // Verify request is still active
          const current = getSession(userId, chatId);
          if (current.activeRequestId !== reqId) {
            if (actionTimer) clearInterval(actionTimer);
            return;
          }

          if (!verifyResponse?.success || !verifyResponse?.data) {
            const e: any = new Error(verifyResponse?.message || "Verification failed. Please check the OTP.");
            e.faydaRejected = true;
            throw e;
          }

          console.log(`[Bot] Mapping Fayda response data...`);
          const idData = mapFaydaJsonResponseToIdData(verifyResponse.data);
          const selectedTemplate: CardTemplateId =
            customerRecord?.cardTemplate || current.cardTemplate || "template1";
          const selectedPhotoStyle: BotPhotoStyle =
            customerRecord?.photoStyle || current.photoStyle || "color";
          const genId = `gen-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
          updateSession(userId, {
            state: "GENERATING_CARD",
            cardTemplate: selectedTemplate,
            photoStyle: selectedPhotoStyle,
            pendingVerifiedIdData: undefined,
            activeRequestId: genId,
          });
          if (actionTimer) clearInterval(actionTimer);
          // Immediately show the verified name in its own message before card rendering.
          const verifiedName = [
            idData.fullNameEnglish?.trim(),
            idData.fullNameAmharic?.trim() ? `(${idData.fullNameAmharic.trim()})` : "",
          ]
            .filter(Boolean)
            .join(" ");
          await updateActiveTelegramLoading(
            chatId,
            `✅ Verified Name: ${verifiedName || "Verified"}`,
            { action: "upload_document", keepMessage: true }
          );
          await renderAndDeliverVerifiedCard(userId, chatId, idData, genId, {
            skipStatusMessage: true,
          });
          return;

          /*
          actionType = "upload_document";

          // Map data using existing mapper
          console.log(`[Bot] Mapping Fayda response data...`);
          const idData = mapFaydaJsonResponseToIdData(verifyResponse.data);

          await sendTelegramMessage(
            chatId,
            `✅ *Verification Successful!* \n👤 *Name:* ${idData.fullNameEnglish} (${idData.fullNameAmharic})\n\nGenerating your high-resolution Front & Back cards...`
          );

          // Render single combined card image using customer's selected template
          const selectedTemplate: CardTemplateId = customerRecord?.cardTemplate || session.cardTemplate || "template1";
          const selectedPhotoStyle: BotPhotoStyle = customerRecord?.photoStyle || session.photoStyle || "color";
          console.log(`[Bot] Rendering combined side-by-side card buffer (${selectedPhotoStyle}, Template: ${selectedTemplate})...`);
          const combinedBuf = await renderCombinedCardBuffer(idData, selectedPhotoStyle, selectedTemplate);
          console.log(`[Bot] Combined card buffer generated: ${combinedBuf.length} bytes`);

          // Send high-resolution combined PNG directly as a downloadable document
          const docRes = await sendTelegramDocument(
            chatId,
            combinedBuf,
            `fayda-id-card-${idData.finNumber || "card"}.png`,
            `🪪 *Ethiopian National ID Card (Front & Back)*\n👤 *${idData.fullNameEnglish}* (${idData.fullNameAmharic})\nFIN: \`${idData.finNumber || "N/A"}\`\n\n✅ _High-resolution (300 DPI) print-ready file. Zero document margins._`
          );
          console.log(`[Bot] Document sent result:`, docRes?.ok ? "OK" : JSON.stringify(docRes));

          if (!docRes?.ok) {
            clearInterval(actionTimer);
            clearSessionData(userId);
            await sendTelegramMessage(
              chatId,
              `*Card generated, but delivery failed* (network timeout uploading to Telegram). The OTP was already used, so you were NOT charged. Please tap *Print ID Card* to start a new request.`,
              { reply_markup: MAIN_MENU_KEYBOARD }
            );
            break;
          }

          clearInterval(actionTimer);

          // Accurately record verification usage: decrement balance by 1, increment usedCount by 1
          const updatedCustomer = await recordCustomerVerificationUsage(userId);
          const remainingPoints = updatedCustomer && typeof updatedCustomer.balance === "number" ? updatedCustomer.balance : 0;

          // Clean session state for user so they can start fresh anytime
          clearSessionData(userId);

          await sendTelegramMessage(
            chatId,
            `🎉 *All done!* Your ID card has been delivered.\n💰 Remaining verifications: *${remainingPoints}*\n\nTap *🪪 Print ID Card* if you need to verify another ID.`,
            { reply_markup: MAIN_MENU_KEYBOARD }
          );
          */
        } catch (err) {
          if (actionTimer) clearInterval(actionTimer);
          // Ignore late OTP errors after cancellation or session replacement.
          if (getSession(userId, chatId).activeRequestId !== reqId) return;
          console.error(`[Bot] Verification error for user ${userId}:`, err);
          const errMsg = err instanceof Error ? err.message : "Verification error occurred";
          const isRejected = (err as any)?.faydaRejected === true;
          const isTimeout = err instanceof Error && /timed out/i.test(err.message);

          if (isRejected) {
            // OTP was rejected/expired/already used by Fayda; session is no longer valid.
            clearSessionData(userId);
            await sendTelegramMessage(
              chatId,
              `*Verification Failed:*\n${errMsg}\n\nThis OTP may be expired or already used. Tap *Print ID Card* to start a new request.`,
              { reply_markup: MAIN_MENU_KEYBOARD }
            );
          } else {
            // Network/timeout/unknown error: keep OTP state so user can retry if it wasn't consumed.
            updateSession(userId, { state: "WAITING_FOR_OTP", activeRequestId: undefined });
            await sendTelegramMessage(
              chatId,
              `*Verification Failed:*\n${errMsg}\n\n${isTimeout ? "The request timed out. If you did not receive a result, wait a moment then try sending the OTP again once." : "Please try sending the OTP again, or tap *Cancel* to start over."}`,
              { reply_markup: MAIN_MENU_KEYBOARD }
            );
          }
        }
        break;
      }

      case "VERIFYING_OTP":
      case "GENERATING_CARD": {
        console.log(`[Bot] User ${userId} sent message while operation in progress. Ignored.`);
        break;
      }

      default: {
        await sendTelegramMessage(
          chatId,
          "Tap *🪪 Print ID Card* below or send `/start` to begin.",
          { reply_markup: MAIN_MENU_KEYBOARD }
        );
        break;
      }
    }
    } finally {
      releaseUserLock(userId);
    }
  }
}
