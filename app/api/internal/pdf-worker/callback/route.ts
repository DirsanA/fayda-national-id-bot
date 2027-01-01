import { NextRequest, NextResponse } from "next/server";
import {
  claimPdfJobResult,
  completePdfJob,
  getPdfJob,
  markPdfJobDeliveryConfirmed,
  recordPdfJobProgress,
  releasePdfJobResult,
} from "@/lib/models/pdf-job";
import {
  finalizePdfEntitlement as finalizeCredit,
  getPdfEntitlementSummary,
} from "@/lib/models/pdf-credits";
import { clearSessionData, getSession, releaseUserLock } from "@/lib/telegram/session-store";
import { releaseTelegramPdfSession } from "@/lib/models/telegram-session";
import {
  MAIN_MENU_KEYBOARD,
  deleteTelegramMessage,
  editTelegramMessage,
  replaceOrDeleteTelegramLoadingMessage,
  sendTelegramDocument,
  sendTelegramMessage,
} from "@/lib/telegram/telegram-api";
import {
  PDF_PROGRESS_STAGE_ORDER,
  formatPdfProgressMessage,
  sha256Hex,
  verifyPdfWorkerSignature,
  type PdfWorkerCallbackPayload,
  type PdfWorkerConcreteProgressStage,
  type PdfWorkerProgressStage,
} from "@/lib/pdf-worker/protocol";
import { logPerf, runWithPerfContext } from "@/lib/perf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function fail(message: string, status = 400) {
  return NextResponse.json({ ok: false, message }, { status });
}

async function releasePdfSession(job: { _id: string; telegramUserId: number; chatId: number }) {
  await releaseTelegramPdfSession(job.telegramUserId, job.chatId, job._id).catch((error) => {
    console.warn(`[PDF Callback] Failed to release remote PDF session for job ${job._id}:`, error);
  });
  const session = getSession(job.telegramUserId, job.chatId);
  if (session.state !== "PROCESSING_PDF") return;
  if (session.chatId !== job.chatId) return;
  if (session.activePdfJobId && session.activePdfJobId !== job._id) return;
  clearSessionData(job.telegramUserId);
  releaseUserLock(job.telegramUserId);
}

export async function POST(req: NextRequest) {
  const body = Buffer.from(await req.arrayBuffer());
  const secret = (process.env.PDF_WORKER_SHARED_SECRET || "").trim();
  const jobId = req.headers.get("x-pdf-job-id") || "";
  const timestamp = req.headers.get("x-pdf-timestamp") || "";
  const bodyHash = req.headers.get("x-pdf-body-sha256") || "";
  const signature = req.headers.get("x-pdf-signature") || "";

  if (!secret || !verifyPdfWorkerSignature({ secret, timestamp, jobId, bodyHash, signature, body })) {
    return fail("Unauthorized", 401);
  }

  let payload: PdfWorkerCallbackPayload;
  try {
    payload = JSON.parse(body.toString("utf8")) as PdfWorkerCallbackPayload;
  } catch {
    return fail("Invalid callback JSON.");
  }
  if (payload.version !== "1" || payload.jobId !== jobId || !/^[a-f0-9-]{20,80}$/i.test(jobId)) {
    return fail("Invalid callback payload.");
  }

  return runWithPerfContext({ service: "vercel-callback", requestId: jobId }, async () => {
    const callbackStartedAt = performance.now();
    let job = await getPdfJob(jobId);
    if (!job) return NextResponse.json({ ok: true, ignored: true });
    if (["succeeded", "failed", "cancelled"].includes(job.status)) {
      return NextResponse.json({ ok: true, duplicate: true });
    }

    // Best-effort stage progress update: edit the existing loading message in
    // place without altering job status, leases, credits, or sending new messages.
    if (payload.event === "progress") {
      const stage = payload.stage as PdfWorkerProgressStage | undefined;
      const isKnownStage =
        stage === "received" ||
        stage === "extracting" ||
        stage === "ocr" ||
        stage === "validating" ||
        stage === "preparing_card" ||
        stage === "sending_card" ||
        stage === "still_processing";
      if (!isKnownStage || job.deliveryConfirmedAt || typeof job.loadingMessageId !== "number") {
        return NextResponse.json({ ok: true, ignored: true });
      }

      const prevStage: PdfWorkerConcreteProgressStage = job.progressStage ?? "received";
      const prevRank = PDF_PROGRESS_STAGE_ORDER[prevStage] ?? 0;
      const isHeartbeat = stage === "still_processing";

      let effectiveStage: PdfWorkerConcreteProgressStage = prevStage;
      if (!isHeartbeat) {
        const incomingRank = PDF_PROGRESS_STAGE_ORDER[stage] ?? -1;
        if (incomingRank < prevRank) {
          return NextResponse.json({ ok: true, ignored: true, stale: true });
        }
        effectiveStage = stage;
      }

      const ocrUsed = Boolean(job.progressOcrUsed) || stage === "ocr";
      const text = formatPdfProgressMessage(isHeartbeat ? "still_processing" : effectiveStage, {
        currentStage: effectiveStage,
        ocrUsed,
        stillProcessing: isHeartbeat,
      });

      if (text === job.lastProgressText) {
        return NextResponse.json({ ok: true, progress: stage, unchanged: true });
      }

      await Promise.allSettled([
        recordPdfJobProgress({
          jobId: job._id,
          progressStage: effectiveStage,
          progressOcrUsed: ocrUsed,
          lastProgressText: text,
        }),
        editTelegramMessage(job.chatId, job.loadingMessageId, text),
      ]);
      return NextResponse.json({ ok: true, progress: stage });
    }

    // If Telegram delivery already succeeded but credit finalization was
    // interrupted, retry only the idempotent MongoDB finalization step. Never
    // send the document twice.
    if (job.status === "result_processing" && job.deliveryConfirmedAt) {
      try {
        await finalizeCredit(job.requestId, true);
        await completePdfJob({ jobId, ok: true, metrics: payload.metrics });
        await releasePdfSession(job);
        if (typeof job.loadingMessageId === "number") {
          await deleteTelegramMessage(job.chatId, job.loadingMessageId).catch(() => undefined);
        }
        logPerf("pdf_callback_total_ms", performance.now() - callbackStartedAt, true, { recovered: true });
        return NextResponse.json({ ok: true, recovered: true });
      } catch (error) {
        logPerf("pdf_callback_total_ms", performance.now() - callbackStartedAt, false, { recovered: true });
        return fail(error instanceof Error ? error.message : "Credit finalization failed.", 503);
      }
    }

    const claimed = await claimPdfJobResult(jobId);
    if (!claimed) return NextResponse.json({ ok: true, duplicate: true });
    job = claimed;

    if (!payload.ok) {
      const errorCode = payload.error?.code || "WORKER_ERROR";
      const errorMessage = payload.error?.message || "PDF processing failed.";
      try {
        await finalizeCredit(job.requestId, false, errorMessage);
        await completePdfJob({ jobId, ok: false, errorCode, errorMessage, metrics: payload.metrics });
      } catch (error) {
        await releasePdfJobResult(jobId);
        logPerf("pdf_callback_total_ms", performance.now() - callbackStartedAt, false, { error_code: errorCode });
        return fail(error instanceof Error ? error.message : "Failed to record PDF failure.", 503);
      }
      await releasePdfSession(job);
      await replaceOrDeleteTelegramLoadingMessage(
        job.chatId,
        job.loadingMessageId,
        "Could not generate the card from this PDF. Your PDF entitlement was restored. Please try again.",
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
      logPerf("pdf_callback_total_ms", performance.now() - callbackStartedAt, true, { worker_ok: false, error_code: errorCode });
      return NextResponse.json({ ok: true });
    }

    let deliveryConfirmed = false;
    try {
      const encoded = payload.output?.imageBase64 || "";
      const image = Buffer.from(encoded, "base64");
      if (!image.length || image.length > 4 * 1024 * 1024 || sha256Hex(image).length !== 64) {
        throw new Error("Worker returned an invalid generated card.");
      }

      if (typeof job.loadingMessageId === "number") {
        const sendingText = formatPdfProgressMessage("sending_card", {
          ocrUsed: Boolean(job.progressOcrUsed),
        });
        if (sendingText !== job.lastProgressText) {
          await editTelegramMessage(job.chatId, job.loadingMessageId, sendingText).catch(() => undefined);
        }
      }

      const delivery = await sendTelegramDocument(
        job.chatId,
        image,
        payload.output?.fileName || "fayda-pdf-card.png",
        `FIN: \`${payload.output?.finNumber || "N/A"}\``
      );
      image.fill(0);
      if (!delivery?.ok) throw new Error("Telegram rejected the generated card.");

      const confirmedJob = await markPdfJobDeliveryConfirmed(jobId);
      if (!confirmedJob) {
        await finalizeCredit(job.requestId, false, "Cancelled by user");
        return NextResponse.json({ ok: true, cancelled: true });
      }
      deliveryConfirmed = true;
      await finalizeCredit(job.requestId, true);
      await completePdfJob({ jobId, ok: true, metrics: payload.metrics });
      await releasePdfSession(job);
      const pdfBalance = await getPdfEntitlementSummary(job.telegramUserId).catch(() => null);
      const remainingText = pdfBalance ? String(pdfBalance.totalAvailable) : "N/A";
      await sendTelegramMessage(
        job.chatId,
        `💰 Remaining PDF generations: *${remainingText}*`,
        { reply_markup: MAIN_MENU_KEYBOARD }
      );
      if (typeof job.loadingMessageId === "number") {
        await deleteTelegramMessage(job.chatId, job.loadingMessageId).catch(() => undefined);
      }
      logPerf("pdf_callback_total_ms", performance.now() - callbackStartedAt, true, { worker_ok: true });
      return NextResponse.json({ ok: true });
    } catch (error) {
      logPerf("pdf_callback_total_ms", performance.now() - callbackStartedAt, false, { delivery_confirmed: deliveryConfirmed });
      if (deliveryConfirmed) {
        return fail("Credit finalization is temporarily unavailable.", 503);
      }
      const current = await getPdfJob(jobId).catch(() => null);
      if (current?.status === "cancelled") {
        await finalizeCredit(job.requestId, false, "Cancelled by user").catch(() => undefined);
        return NextResponse.json({ ok: true, cancelled: true });
      }
      await releasePdfJobResult(jobId);
      return fail(error instanceof Error ? error.message : "Failed to deliver generated card.", 503);
    }
  });
}

