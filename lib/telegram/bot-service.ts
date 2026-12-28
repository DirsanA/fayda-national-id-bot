import { setDefaultResultOrder } from "node:dns";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { mapFaydaJsonResponseToIdData } from "@/lib/fayda-mapper";
import { convertGregorianToEthiopian } from "@/lib/pdf/extract";
import {
  renderFrontCardBuffer,
  renderBackCardBuffer,
  renderCombinedCardBuffer,
  BotPhotoStyle,
  CardTemplateId,
} from "@/lib/telegram/card-renderer";
import {
  getSession,
  hydrateSession,
  updateSession,
  clearSessionData,
  checkRateLimit,
  acquireUserLock,
  releaseUserLock,
  setPendingDemoMedia,
  getPendingDemoMedia,
} from "@/lib/telegram/session-store";
import {
  findCustomerByTelegramId,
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
  downloadTelegramDocumentToBuffer,
  extractPdfDocument,
  formatTelegramReport,
  splitReportForTelegram,
  mapExtractionToDemoCard,
  stripDemoCardBuffers,
  getConflictingDemoFields,
  applyDemoCardCorrection,
  EDITABLE_DEMO_FIELDS,
  renderDemoCardPreviewBuffer,
  mapDemoCardToEthiopianIdData,
  type DemoCardData,
  type DemoCardFieldKey,
} from "@/lib/pdf-extractor";
import {
  PHOTO_STYLE_PREVIEW_IDS,
  loadTemplatePreviewAssets,
  loadPhotoStylePreviewAssets,
  readTemplatePreviewCache,
  saveTemplatePreviewEntries,
  acquireTemplatePreviewCacheLock,
  releaseTemplatePreviewCacheLock,
  waitForTemplatePreviewCache,
  type TemplatePreviewAsset,
  type TemplatePreviewEntry,
} from "@/lib/telegram/template-preview-cache";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const FAYDA_BASE_URL = "https://otp.affiliate.pro.et/api/v1";

// Prefer IPv4 on Windows because some local networks resolve Fayda to an unreachable IPv6 route.
if (process.platform === "win32") {
  setDefaultResultOrder("ipv4first");
}

function getBotToken(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN || "";
  if (!token) {
    throw new Error("TELEGRAM_BOT_TOKEN is not configured in .env");
  }
  return token;
}

function getDefaultFaydaApiKey(): string {
  const raw = process.env.FAYDA_API_KEY || "";
  const key = raw.replace(/^FAYDA_API_KEY=/, "").trim();
  if (!key) {
    throw new Error("FAYDA_API_KEY is not configured in .env");
  }
  return key;
}

function getAdminTelegramChatId(): string | number | null {
  // Prefer ADMIN_TELEGRAM_ID, fallback to ADMIN_TELEGRAM_CHAT_ID, then default
  const envVal = (process.env.ADMIN_TELEGRAM_ID || process.env.ADMIN_TELEGRAM_CHAT_ID || "").trim();
  if (envVal) return envVal;
  // Default admin ID as fallback
  return "1765940918";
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
  const adminUsername = (process.env.ADMIN_TELEGRAM_USERNAME || "AIassiter").trim().replace(/^@/, "");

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

function buildRechargeInstructionsMessage(userId: number): string {
  const config = getPaymentConfig();
  const safeAdminUsername = config.adminUsername.replace(/[_*`\[\]]/g, "\\$&");

  if (!config.isConfigured) {
    return (
      "💳 *Account Recharge & Top‑up Instructions*\n\n" +
      "⚠️ *Payment account details are currently being configured by administration.*\n\n" +
      "Please contact our administrator directly to receive official payment details and pricing:\n\n" +
      `👤 *Admin Contact:* @${safeAdminUsername}\n` +
      `🆔 *Your Telegram User ID:* \`${userId}\`\n\n` +
      "📋 *How to complete your recharge:*\n" +
      `1. Send a message to @${safeAdminUsername} for payment details.\n` +
      "2. Transfer your desired amount.\n" +
      "3. Send your payment screenshot or PDF receipt directly into this chat anytime (you can include your paid amount in the caption).\n\n" +
      "⏳ Our team will manually verify the payment and credit your balance in the admin dashboard."
    );
  }

  const safeAccountHolder = config.accountHolder.replace(/[_*`\[\]]/g, "\\$&");
  const safeRateInfo = config.rateInfo ? config.rateInfo.replace(/[_*`\[\]]/g, "\\$&") : "";

  let msg =
    "💳 *Account Recharge & Top‑up Instructions*\n\n" +
    "🏦 *Official Payment Accounts:*\n" +
    `• *${config.bankName.replace(/[_*`\[\]]/g, "\\$&")}:* \`${config.accountNumber}\` _(tap to copy)_\n` +
    `• *Telebirr:* \`${config.telebirrNumber}\` _(tap to copy)_\n` +
    `👤 *Account Name:* ${safeAccountHolder}\n\n`;

  if (safeRateInfo) {
    msg += `📌 *Pricing:* ${safeRateInfo}\n\n`;
  }

  msg +=
    `🆔 *Your Telegram User ID:* \`${userId}\`\n\n` +
    "📋 *How to complete your recharge:*\n" +
    "1. Transfer the amount you want to pay using one of the accounts above.\n" +
    "2. Send your payment screenshot or PDF receipt directly into this chat anytime (include your Telegram User ID or paid amount in the caption).\n\n" +
    `👤 *Admin Contact (For support):* @${safeAdminUsername}\n\n` +
    "⏳ Our team will manually verify the payment and credit your balance in the admin dashboard.";

  return msg;
}

function buildInsufficientBalanceMessage(userId: number): string {
  return (
    "⚠️ *Insufficient Balance*\n\n" +
    "Your verification balance is insufficient to print your ID card.\n\n" +
    buildRechargeInstructionsMessage(userId)
  );
}

function buildInsufficientPdfBalanceMessage(userId: number): string {
  return (
    "⚠️ *Insufficient PDF Balance*\n\n" +
    "Your available PDF generations are used up. To submit a payment receipt, tap *💳 Recharge (Upload Receipt)* first.\n\n" +
    buildRechargeInstructionsMessage(userId)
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

async function getPdfBalanceForReply(userId: number): Promise<PdfBalanceSummary> {
  try {
    // Do not block the normal verification balance if the optional PDF-credit
    // lookup is slow or MongoDB is temporarily unavailable.
    return await Promise.race([
      getPdfEntitlementSummary(userId),
      new Promise<PdfBalanceSummary>((resolve) =>
        setTimeout(() => resolve(EMPTY_PDF_BALANCE), 5000)
      ),
    ]);
  } catch (error) {
    console.error(`[Balance] PDF entitlement lookup failed for user ${userId}:`, error);
    return EMPTY_PDF_BALANCE;
  }
}

async function getCustomerForBalance(userId: number) {
  try {
    return await Promise.race([
      findCustomerByTelegramId(userId),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
  } catch (error) {
    console.error(`[Balance] Customer lookup failed for user ${userId}:`, error);
    return null;
  }
}

export const MAIN_MENU_KEYBOARD = {
  keyboard: [
    [{ text: "🪪 Print ID Card" }, { text: "💰 Balance" }],
    [{ text: "Upload the document" }, { text: "🎨 Dark / Color" }],
    [{ text: "🎨 Card Template" }, { text: "💳 Recharge (Upload Receipt)" }],
    [{ text: "❓ Help" }, { text: "❌ Cancel" }],
  ],
  resize_keyboard: true,
  persistent: true,
};

// Resilient fetch helper with timeout and retries for unreliable Telegram/ISP network connections
async function fetchWithRetry(url: string, options: RequestInit, maxRetries = 3, timeoutMs = 25000): Promise<Response> {
  const startedAt = performance.now();
  const apiMethod = url.slice(url.lastIndexOf("/") + 1).split("?")[0];
  let lastError: any = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(url, {
        ...options,
        signal: controller.signal,
      });
      clearTimeout(timer);
      console.info(JSON.stringify({
        metric: "telegram_api_delivery_ms",
        method: apiMethod,
        duration_ms: Math.round(performance.now() - startedAt),
        attempt,
        http_ok: res.ok,
      }));
      return res;
    } catch (err: any) {
      clearTimeout(timer);
      lastError = err;
      const isTimeout = err?.name === "AbortError" || err?.code === "UND_ERR_CONNECT_TIMEOUT";
      console.warn(`[Network] Attempt ${attempt}/${maxRetries} failed (${isTimeout ? "Timeout" : err?.message}). Retrying...`);
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  throw lastError;
}

// Low-level Telegram API helper: sendMessage
export async function sendTelegramMessage(
  chatId: number,
  text: string,
  extra: Record<string, any> = {}
) {
  try {
    const token = getBotToken();
    const res = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "Markdown",
        ...extra,
      }),
    });
    const result = await res.json().catch(() => null);
    if (!res.ok) {
      console.error(`[Telegram sendMessage rejected] chat=${chatId} status=${res.status}:`, result);

      // Markdown parsing errors should never hide an otherwise valid reply.
      // Retry once without parse_mode so extracted names and Amharic text are delivered.
      const { parse_mode: _ignoredParseMode, ...plainExtra } = extra;
      const fallback = await sendTelegramPlainMessage(chatId, text, plainExtra);
      if (fallback?.ok) return fallback;
      console.error(`[Telegram plain-text fallback failed] chat=${chatId}:`, fallback);
    }
    return result;
  } catch (err) {
    console.error(`[Telegram sendMessage failed to chat ${chatId}]:`, err);
    return null;
  }
}

// Low-level Telegram API helper: plain-text message (safe for arbitrary extracted values/Amharic)
async function sendTelegramPlainMessage(
  chatId: number,
  text: string,
  extra: Record<string, any> = {}
) {
  try {
    const token = getBotToken();
    const res = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        ...extra,
      }),
    });
    const result = await res.json().catch(() => null);
    if (!res.ok) {
      console.error(`[Telegram plain sendMessage rejected] chat=${chatId} status=${res.status}:`, result);
    }
    return result;
  } catch (err) {
    console.error(`[Telegram sendTelegramPlainMessage failed to chat ${chatId}]:`, err);
    return null;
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

  if (!acquireUserLock(userId)) {
    return;
  }

  const telegramUpdateId = String(updateId ?? `${message.message_id ?? Date.now()}-${doc.file_unique_id || doc.file_id}`);
  const requestId = `telegram-pdf:${userId}:${telegramUpdateId}`;
  const pdfStartedAt = performance.now();
  let reservationHeld = false;
  let deliveryConfirmed = false;

  updateSession(userId, { state: "PROCESSING_PDF", chatId });
  await sendTelegramAction(chatId, "typing");
  await sendTelegramPlainMessage(
    chatId,
    "⏳ Analyzing your PDF document... Text extraction and OCR fallback (if scanned) may take a few seconds."
  );

  const actionTimer = setInterval(() => {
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
      clearSessionData(userId);
      return;
    }
    reservationHeld = true;
    if (!(await claimPdfProcessing(requestId))) return;

    const token = getBotToken();
    const pdfBuffer = await downloadTelegramDocumentToBuffer(
      doc.file_id,
      token,
      userId,
      MAX_PDF_BYTES
    );

    const result = await extractPdfDocument(pdfBuffer, {
      fileName,
      maxBytes: MAX_PDF_BYTES,
      // Keep worst-case OCR work inside Vercel Hobby's 300-second function
      // window. Digital PDFs still process all pages up to this limit; OCR is
      // reserved for the first four scanned pages.
      maxPages: 12,
      maxOcrPages: 4,
      enableOcr: true,
      enableMediaExtraction: true,
    });

    if (!result.success) {
      await finalizePdfEntitlement(requestId, false, result.error?.message || "PDF extraction failed");
      reservationHeld = false;
      await sendTelegramPlainMessage(chatId, "Could not generate the card from this PDF. Your PDF entitlement was restored. Please try again.", { reply_markup: MAIN_MENU_KEYBOARD });
      clearSessionData(userId);
      return;
    }

    const demoData = mapExtractionToDemoCard(result);
    setPendingDemoMedia(userId, {
      photoBuffer: demoData.photoBuffer,
    });
    const delivered = await renderAndSendTemplateCardFromPdf(userId, chatId, demoData);
    deliveryConfirmed = delivered;
    await finalizePdfEntitlement(requestId, delivered, delivered ? undefined : "Card rendering or Telegram delivery failed");
    reservationHeld = false;
    clearSessionData(userId);
  } catch (err) {
    console.error(`[PDF Extractor] Error for user ${userId}:`, err);
    if (reservationHeld) {
      await finalizePdfEntitlement(requestId, deliveryConfirmed, err instanceof Error ? err.message : "PDF generation failed").catch((finalizeErr) => {
        console.error(`[PDF Credit] Failed to release reservation ${requestId}:`, finalizeErr);
      });
    }
    const msg = err instanceof Error ? err.message : "An unexpected error occurred while analyzing the PDF.";
    if (/PDF entitlement required|PDF points remain/i.test(msg)) {
      await sendTelegramMessage(chatId, buildInsufficientPdfBalanceMessage(userId), {
        reply_markup: MAIN_MENU_KEYBOARD,
      });
      clearSessionData(userId);
      return;
    }
    await sendTelegramPlainMessage(
      chatId,
      `📄 PDF ANALYSIS FAILED\n\n━━━━━━━━━━━━━━━━━━\n\nReason: ${msg}\n\nPlease try again or tap ❌ Cancel to return to the menu.\n\n━━━━━━━━━━━━━━━━━━\nNo ID has been generated.`,
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
    clearSessionData(userId);
  } finally {
    clearInterval(actionTimer);
    releaseUserLock(userId);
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

    const combinedBuf = await renderCombinedCardBuffer(idData, selectedPhotoStyle, selectedTemplate);

    const safeFin = (idData.finNumber || "card").replace(/\s+/g, "");
    const docRes = await sendTelegramDocument(
      chatId,
      combinedBuf,
      `fayda-pdf-card-${safeFin}.png`,
      `🪪 *Card generated successfully!*\nTemplate: ${selectedTemplate.toUpperCase()}\nPhoto: ${selectedPhotoStyle === "bw" ? "Grayscale" : "Color"}\nThank you.`
    );

    if (!docRes?.ok) {
      await sendTelegramPlainMessage(
        chatId,
        "⚠️ Card rendered, but uploading the image to Telegram failed. Please try again."
      );
      return false;
    }
    await sendTelegramPlainMessage(chatId, "Successfully generated. Thank you!", { reply_markup: MAIN_MENU_KEYBOARD });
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
    cache = await readTemplatePreviewCache();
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
            `Template: ${i + 1}`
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

async function renderAndDeliverVerifiedCard(
  userId: number,
  chatId: number,
  idData: EthiopianIdData
): Promise<void> {
  const session = getSession(userId, chatId);
  const selectedTemplate: CardTemplateId = session.cardTemplate || "template1";
  const selectedPhotoStyle: BotPhotoStyle = session.photoStyle || "color";
  let actionType: "typing" | "upload_document" = "upload_document";
  const actionTimer = setInterval(() => {
    sendTelegramAction(chatId, actionType).catch(() => {});
  }, 4500);

  try {
    await sendTelegramAction(chatId, actionType);
    await sendTelegramMessage(
      chatId,
      `✅ Template ${selectedTemplate.replace("template", "")} and ${selectedPhotoStyle === "bw" ? "Dark" : "Color"} selected. Generating your card...`
    );

    const combinedBuf = await renderCombinedCardBuffer(idData, selectedPhotoStyle, selectedTemplate);
    const docRes = await sendTelegramDocument(
      chatId,
      combinedBuf,
      `fayda-id-card-${idData.finNumber || "card"}.png`,
      `🪪 *Ethiopian National ID Card (Front & Back)*\n👤 *${idData.fullNameEnglish}* (${idData.fullNameAmharic})\nFIN: \`${idData.finNumber || "N/A"}\`\n\n✅ _High-resolution (300 DPI) print-ready file. Zero document margins._`
    );

    if (!docRes?.ok) {
      clearSessionData(userId);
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
    clearSessionData(userId);
    await sendTelegramMessage(
      chatId,
      `🎉 *All done!* Your ID card has been delivered.\n💰 Remaining verifications: *${remainingPoints}*\n\nTap *🪪 Print ID Card* if you need to verify another ID.`,
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
  } catch (error) {
    console.error(`[Bot] Delayed card rendering failed for user ${userId}:`, error);
    clearSessionData(userId);
    await sendTelegramMessage(
      chatId,
      "⚠️ We verified your OTP, but card generation failed. You were not charged. Please start Print ID Card again.",
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
  } finally {
    clearInterval(actionTimer);
  }
}

async function startCardSetupFlow(
  userId: number,
  chatId: number,
  flow: "print" | "pdf"
) {
  clearSessionData(userId);
  updateSession(userId, {
    state: "SELECTING_TEMPLATE",
    chatId,
    setupFlow: flow,
  });

  try {
    await sendTelegramPlainMessage(
      chatId,
      "Step 1 of 2: Please choose your card template. You will choose Dark/Color next."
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
    cache = await readTemplatePreviewCache("photo-style");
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

// Low-level Telegram API helper: editMessageText (for updating loading messages in-place)
export async function editTelegramMessage(
  chatId: number,
  messageId: number,
  text: string,
  extra: Record<string, any> = {}
) {
  try {
    const token = getBotToken();
    const res = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/editMessageText`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: "Markdown",
        ...extra,
      }),
    });
    return await res.json().catch(() => null);
  } catch (err) {
    console.error(`[Telegram editMessageText failed to chat ${chatId}]:`, err);
    return null;
  }
}

const TELEGRAM_LOADING_MESSAGE = "\u2728 Working on your request...";

function shouldShowTelegramLoading(update: any): boolean {
  const callbackData = update?.callback_query?.data;
  if (typeof callbackData === "string") {
    return (
      callbackData.startsWith("set_template:") ||
      callbackData.startsWith("set_photo_style:") ||
      callbackData.startsWith("demo_card:render") ||
      callbackData.startsWith("demo_card:to_template")
    );
  }

  const message = update?.message || update?.edited_message;
  if (!message) return false;
  if (message.document || message.photo) return true;
  if (typeof message.text !== "string") return false;

  const text = message.text.trim();
  const lower = text.toLowerCase();
  if (lower === "/start" || lower === "/restart" || lower === "/help" || lower === "/cancel") {
    return false;
  }
  if (lower.includes("help") || lower.includes("cancel")) return false;
  if (
    lower.includes("print id card") ||
    lower.includes("balance") ||
    lower.includes("upload the document") ||
    lower.includes("extract information") ||
    lower.includes("dark / color") ||
    lower.includes("photo style") ||
    lower.includes("card template") ||
    lower.includes("recharge") ||
    lower === "template" ||
    lower === "/template" ||
    lower === "/templates"
  ) {
    return true;
  }

  const session = getSession(message.from?.id || message.chat?.id, message.chat?.id);
  if (session.state === "WAITING_FOR_FAN" || session.state === "WAITING_FOR_OTP") return true;
  return /^\d{16}$/.test(text.replace(/[\s-]/g, "")) || /^\d{6}$/.test(text.replace(/[\s-]/g, ""));
}

async function deleteTelegramMessage(chatId: number, messageId: number) {
  try {
    const token = getBotToken();
    await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/deleteMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    });
  } catch (err) {
    // The loading message may already have been removed by Telegram or the user.
    console.warn(`[Telegram loading message cleanup failed] chat=${chatId}:`, err);
  }
}

export async function startTelegramLoading(update: any): Promise<() => Promise<void>> {
  if (!shouldShowTelegramLoading(update)) return async () => {};

  const incomingMessage = update?.message || update?.edited_message || update?.callback_query?.message;
  const chatId = incomingMessage?.chat?.id;
  if (typeof chatId !== "number") return async () => {};

  const loading = await sendTelegramPlainMessage(chatId, TELEGRAM_LOADING_MESSAGE);
  const messageId = loading?.result?.message_id;
  if (typeof messageId !== "number") return async () => {};

  let active = true;

  return async () => {
    if (!active) return;
    active = false;
    await deleteTelegramMessage(chatId, messageId);
  };
}

// Low-level Telegram API helper: sendPhoto
export async function sendTelegramPhoto(
  chatId: number,
  photoBuffer: Buffer,
  filename: string,
  caption?: string,
  mimeType = "image/png"
) {
  const token = getBotToken();
  const formData = new FormData();
  formData.append("chat_id", String(chatId));

  const blob = new Blob([new Uint8Array(photoBuffer)], { type: mimeType });
  formData.append("photo", blob, filename);

  if (caption) {
    formData.append("caption", caption);
    formData.append("parse_mode", "Markdown");
  }

  try {
    const res = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/sendPhoto`, {
      method: "POST",
      body: formData,
    }, 3, 35000);

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      console.error(`[Telegram sendPhoto Error] HTTP ${res.status}:`, data);
    }
    return data;
  } catch (photoErr) {
    console.error(`[Telegram sendPhoto Network Error]:`, photoErr);
    return null;
  }
}

// Send a Telegram-hosted photo without uploading the original bytes again.
// Telegram file_ids are persistent and are reused by template previews.
export async function sendTelegramPhotoFileId(
  chatId: number,
  fileId: string,
  caption?: string
) {
  try {
    const token = getBotToken();
    const res = await fetchWithRetry(`${TELEGRAM_API_BASE}/bot${token}/sendPhoto`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        photo: fileId,
        ...(caption ? { caption } : {}),
      }),
    });
    const result = await res.json().catch(() => null);
    if (!res.ok || !result?.ok) {
      console.warn(`[Telegram sendPhoto file_id rejected] chat=${chatId} status=${res.status}:`, result);
    }
    return result;
  } catch (error) {
    console.warn(`[Telegram sendPhoto file_id failed] chat=${chatId}:`, error);
    return null;
  }
}

async function uploadTelegramDocument(
  chatId: number,
  fileBuffer: Buffer,
  filename: string,
  mimeType: string,
  caption?: string,
  maxRetries = 3,
  timeoutMs = 120000
) {
  const token = getBotToken();
  let lastError: any = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const formData = new FormData();
    formData.append("chat_id", String(chatId));
    const blob = new Blob([new Uint8Array(fileBuffer)], { type: mimeType });
    formData.append("document", blob, filename);

    if (caption) {
      formData.append("caption", caption);
      formData.append("parse_mode", "Markdown");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(`${TELEGRAM_API_BASE}/bot${token}/sendDocument`, {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });
      clearTimeout(timer);

      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        console.error(`[Telegram sendDocument Error] HTTP ${res.status}:`, data);
      }
      return data;
    } catch (err: any) {
      clearTimeout(timer);
      lastError = err;
      const isTimeout = err?.name === "AbortError" || err?.code === "UND_ERR_CONNECT_TIMEOUT";
      console.warn(`[Telegram sendDocument] Attempt ${attempt}/${maxRetries} failed (${isTimeout ? "Timeout" : err?.message}). Retrying...`);
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }

  console.error(`[Telegram sendDocument Network Error]:`, lastError);
  return null;
}

// Low-level Telegram API helper: sendDocument (Sends uncompressed PNG file for crisp printing)
export async function sendTelegramDocument(
  chatId: number,
  fileBuffer: Buffer,
  filename: string,
  caption?: string
) {
  const pngResult = await uploadTelegramDocument(
    chatId,
    fileBuffer,
    filename,
    "image/png",
    caption,
    3,
    120000
  );
  if (pngResult?.ok) return pngResult;

  console.warn("[Telegram sendDocument] PNG upload failed, retrying with compressed JPEG...");
  try {
    const image = await loadImage(fileBuffer);
    const canvas = createCanvas(image.width, image.height);
    canvas.getContext("2d").drawImage(image, 0, 0);
    const jpegBuffer = canvas.toBuffer("image/jpeg", 80);
    const jpegFilename = filename.replace(/\.png$/i, ".jpg");
    console.log(`[Telegram sendDocument] Compressed JPEG size: ${jpegBuffer.length} bytes`);
    return await uploadTelegramDocument(
      chatId,
      jpegBuffer,
      jpegFilename,
      "image/jpeg",
      caption,
      2,
      60000
    );
  } catch (compressErr) {
    console.error("[Telegram sendDocument] JPEG fallback failed:", compressErr);
    return null;
  }
}

// Send chat action (e.g. typing, upload_photo, or upload_document)
export async function sendTelegramAction(
  chatId: number,
  action: "typing" | "upload_photo" | "upload_document"
) {
  try {
    const token = getBotToken();
    await fetch(`${TELEGRAM_API_BASE}/bot${token}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action }),
    });
  } catch {
    // Ignore non-fatal action errors
  }
}

// Handle Fayda API: Send OTP using shared server API key (or custom key if provided)
async function requestFaydaOtp(fanNumber: string, apiKey?: string) {
  const effectiveKey = (apiKey || getDefaultFaydaApiKey()).trim();
  if (!effectiveKey) {
    throw new Error("No Fayda API key configured on server.");
  }
  const cleanedFan = fanNumber.replace(/\s+/g, "");

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 45_000);
  let res: Response;
  try {
    res = await fetch(`${FAYDA_BASE_URL}/send-otp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": effectiveKey,
      },
      body: JSON.stringify({ fanNumber: cleanedFan }),
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("Fayda OTP request timed out. Please try again.");
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = data?.message || `Fayda API error (status ${res.status})`;
    console.error(`[Fayda send-otp] HTTP ${res.status}: ${message}`);
    throw new Error(message);
  }
  return data;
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
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 120000);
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
      clearTimeout(timeoutId);

      const data = await res.json().catch(() => null);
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
  existingStopLoading?: () => Promise<void>
) {
  const stopLoading = existingStopLoading || await startTelegramLoading(update);

  try {
    const incoming = update?.message || update?.edited_message || update?.callback_query?.message;
    const incomingUserId = update?.callback_query?.from?.id || incoming?.from?.id || incoming?.chat?.id;
    const incomingChatId = incoming?.chat?.id;
    if (typeof incomingUserId === "number" && typeof incomingChatId === "number") {
      await hydrateSession(incomingUserId, incomingChatId);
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
        await sendTelegramPlainMessage(cbChatId, "⏳ Generating card using your selected template...");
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
        await updateCustomerPhotoStyle(cbUserId, chosen).catch(() => null);
        updateSession(cbUserId, {
          photoStyle: chosen,
          state: setupFlow === "print" ? "WAITING_FOR_FAN" : setupFlow === "pdf" ? "WAITING_FOR_PDF" : activeSession.state,
        });

        if (setupFlow === "print" && activeSession.pendingVerifiedIdData) {
          updateSession(cbUserId, { state: "GENERATING_CARD", setupFlow: "print" });
          await renderAndDeliverVerifiedCard(cbUserId, cbChatId, activeSession.pendingVerifiedIdData);
          return;
        }

        if (setupFlow === "print") {
          await sendTelegramMessage(
            cbChatId,
            "✅ Step 2 of 2 complete. Now enter the 16-digit Fayda FAN number.",
            { reply_markup: MAIN_MENU_KEYBOARD }
          );
          return;
        }
        if (setupFlow === "pdf") {
          await sendTelegramPlainMessage(
            cbChatId,
            "✅ Step 2 of 2 complete. Now upload the PDF document.",
            { reply_markup: MAIN_MENU_KEYBOARD }
          );
          return;
        }

        await sendTelegramMessage(
          cbChatId,
          `🎨 *Photo Style Updated!*\n\nYour cards will now use *${chosen === "bw" ? "Dark" : "Color"}* portrait photos.\n\nTap *🪪 Print ID Card* to generate a card.`,
          { reply_markup: MAIN_MENU_KEYBOARD }
        );
      }
      return;
    }

    if (cbData && cbData.startsWith("set_template:")) {
      const chosen = cbData.split(":")[1] as CardTemplateId;
      if (["template1", "template2", "template3", "template4", "template5"].includes(chosen)) {
        const activeSession = getSession(cbUserId, cbChatId);
        const setupFlow = activeSession.setupFlow;
        await updateCustomerCardTemplate(cbUserId, chosen).catch(() => null);
        updateSession(cbUserId, { cardTemplate: chosen });

        if (setupFlow === "print" || setupFlow === "pdf") {
          updateSession(cbUserId, { state: "SELECTING_PHOTO_STYLE", setupFlow });
          await sendTelegramPlainMessage(
            cbChatId,
            "Step 2 of 2: Please choose Color or Dark photo style.",
            { reply_markup: MAIN_MENU_KEYBOARD }
          );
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
          template1: "Template 1 (Classic Standard)",
          template2: "Template 2",
          template3: "Template 3 (Minimal)",
          template4: "Template 4 (Custom Front 4)",
          template5: "Template 5 (Custom Front 5)",
        };

        if (cbChatId) {
          await sendTelegramMessage(
            cbChatId,
            `🎨 *Template Updated!*\n\nYour ID cards will now be rendered using *${templateNames[chosen] || chosen}*.\n\nTap *🪪 Print ID Card* to generate cards.`,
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

    // If user is in PDF Extraction mode, handle uploaded files locally and NEVER forward to admin
    const currentSession = getSession(userId, chatId);
  if (currentSession.state === "PROCESSING_PDF") {
    if (message.text && (message.text.trim() === "/cancel" || message.text.trim() === "❌ Cancel")) {
      clearSessionData(userId);
      releaseUserLock(userId);
      await sendTelegramMessage(
        chatId,
        "PDF extraction session cancelled.",
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
      return;
    }
    await sendTelegramPlainMessage(
      chatId,
      "⏳ Your PDF is currently being analyzed. Please wait for the report to finish."
    );
    return;
  }

  if (currentSession.state === "SELECTING_TEMPLATE" || currentSession.state === "SELECTING_PHOTO_STYLE") {
    await sendTelegramPlainMessage(
      chatId,
      currentSession.state === "SELECTING_TEMPLATE"
        ? "Please choose a template using the buttons above, or tap Cancel to stop."
        : "Please choose Color or Dark using the buttons above, or tap Cancel to stop."
    );
    return;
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

    // Handle Global Cancel Command anytime
    if (text === "/cancel" || text === "❌ Cancel") {
    clearSessionData(userId);
    releaseUserLock(userId);
    await sendTelegramMessage(
      chatId,
      "Verification session cancelled. Tap *🪪 Print ID Card* whenever you are ready.",
      { reply_markup: MAIN_MENU_KEYBOARD }
    );
    return;
  }

    // Handle Global Recharge Command anytime (works from any screen/session state)
    const isRechargeCommand =
    text === "💳 Recharge (Upload Receipt)" ||
    text === "💳 Recharge" ||
    text.toLowerCase() === "/recharge" ||
    text.toLowerCase() === "/topup" ||
    text.toLowerCase().includes("recharge");

    if (isRechargeCommand) {
    clearSessionData(userId);
    releaseUserLock(userId);
    const rechargeMsg = buildRechargeInstructionsMessage(userId);
    await sendTelegramMessage(chatId, rechargeMsg, {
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
    // Fetch both records in parallel so one slow database operation cannot
    // prevent the other balance information from being returned.
    const [customer, pdfBalance] = await Promise.all([
      getCustomerForBalance(userId),
      getPdfBalanceForReply(userId),
    ]);

    // If the customer has no registered account, display a clear message asking them to contact the admin
    if (!customer) {
      const config = getPaymentConfig();
      const safeAdminUsername = (config.adminUsername || "AIassiter").replace(/[_*`\[\]]/g, "\\$&");
      const notRegisteredMsg =
        `⚠️ *Account Not Registered*\n\n` +
        `Your Telegram account is not yet registered in our verification system.\n\n` +
        `Please contact our administrator to activate your account and allocate verification credits:\n\n` +
        `👤 *Admin Contact:* @${safeAdminUsername}\n` +
        `🆔 *Your Telegram User ID:* \`${userId}\`\n\n` +
        `_Once registered by the administrator, your assigned verification balance will appear here._`;

      const completeBalanceMsg = notRegisteredMsg +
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
      balanceMsg +=
        `\n⚠️ *Your verification balance is 0.*\n` +
        `To verify and print Fayda ID cards, please top up your balance.\n\n` +
        `💳 *How to Recharge:*\n` +
        `Tap *💳 Recharge (Upload Receipt)* below or send your payment screenshot directly into this chat anytime!`;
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
      const customer = await findCustomerByTelegramId(userId).catch(() => null);
      const availablePoints = customer && typeof customer.balance === "number" ? customer.balance : 0;

      if (!customer || availablePoints <= 0) {
        clearSessionData(userId);
        await sendTelegramMessage(
          chatId,
          buildInsufficientBalanceMessage(userId),
          { reply_markup: MAIN_MENU_KEYBOARD }
        );
        return;
      }

      await startCardSetupFlow(userId, chatId, "print");
      return;
      /*
      await sendTelegramMessage(
        chatId,
        `🪪 *Fayda National ID Verification*\n\nAvailable verifications: *${availablePoints}*\n\nPlease enter your *16-digit Fayda FAN number* (e.g. \`4952 8025 7094 3927\` or without spaces):`,
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
      return;
      */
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

        await sendTelegramPlainMessage(
          chatId,
          `✅ Updated ${updated[fieldKey].label} to: ${updated[fieldKey].displayValue}\nRendering updated SAMPLE / DEMO card preview...`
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

        // Authorize customer verification balance
        const customer = await findCustomerByTelegramId(userId).catch(() => null);
        const availableQuota = customer && typeof customer.balance === "number" ? customer.balance : 0;

        if (!customer || availableQuota <= 0) {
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
        updateSession(userId, { state: "REQUESTING_OTP", activeRequestId: reqId });

        await sendTelegramAction(chatId, "typing");
        await sendTelegramMessage(chatId, "⏳ Requesting OTP from Fayda system...");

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
          updateSession(userId, { state: "WAITING_FOR_FAN", activeRequestId: undefined });
          const networkFailure = err instanceof TypeError && /fetch failed/i.test(err.message);
          if (networkFailure) {
            const causeCode = (err as TypeError & { cause?: { code?: string } }).cause?.code;
            console.error("[Fayda send-otp] Network request failed:", causeCode || err.message);
          }
          const errMsg = networkFailure
            ? "Could not get a response from Fayda. The OTP request may still have gone through; check your phone before trying again."
            : err instanceof Error ? err.message : "Error contacting Fayda server";
          await sendTelegramMessage(
            chatId,
            `❌ *Error Requesting OTP:*\n${errMsg}\n\nPlease check your FAN number and try again, or tap *❌ Cancel* to stop.`
          );
        }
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

        await sendTelegramMessage(
          chatId,
          "⏳ Verifying OTP with Fayda government service... (This may take up to 30 seconds)"
        );

        // Keep chat action active every 4.5s so user sees bot is alive and doesn't send duplicate OTPs
        let actionType: "typing" | "upload_document" = "typing";
        const actionTimer = setInterval(() => {
          sendTelegramAction(chatId, actionType).catch(() => {});
        }, 4500);
        sendTelegramAction(chatId, "typing").catch(() => {});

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
            clearInterval(actionTimer);
            return;
          }

          if (!verifyResponse?.success || !verifyResponse?.data) {
            const e: any = new Error(verifyResponse?.message || "Verification failed. Please check the OTP.");
            e.faydaRejected = true;
            throw e;
          }

          console.log(`[Bot] Mapping Fayda response data...`);
          const idData = mapFaydaJsonResponseToIdData(verifyResponse.data);
          updateSession(userId, {
            state: "SELECTING_TEMPLATE",
            setupFlow: "print",
            pendingVerifiedIdData: idData,
            activeRequestId: undefined,
          });
          clearInterval(actionTimer);
          await sendTelegramMessage(
            chatId,
            "✅ Verification successful. Step 1 of 2: choose your card template. Dark/Color will be selected next."
          );
          try {
            await sendTemplatePreviewSelection(chatId);
          } catch (selectionError) {
            clearSessionData(userId);
            console.error(`[Bot] Post-verification template selection failed for user ${userId}:`, selectionError);
            await sendTelegramPlainMessage(
              chatId,
              "⚠️ Template selection is temporarily unavailable. Please tap Print ID Card to start again.",
              { reply_markup: MAIN_MENU_KEYBOARD }
            );
          }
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
          clearInterval(actionTimer);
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
  } finally {
    await stopLoading();
  }
}
