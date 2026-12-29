import { after, NextRequest, NextResponse } from "next/server";
import { claimTelegramUpdate } from "@/lib/models/telegram-update";
import { logPerf, runWithPerfContext } from "@/lib/perf";
import { createTelegramLoadingSession } from "@/lib/telegram/telegram-api";
import { TELEGRAM_GENERIC_ERROR_MESSAGE } from "@/lib/telegram/loading";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const processedUpdates = new Set<number>();

function callbackAckText(data: unknown): string | undefined {
  if (typeof data !== "string") return undefined;
  if (data.startsWith("set_template:")) {
    const template = data.slice("set_template:".length).toUpperCase();
    return /^TEMPLATE[1-5]$/.test(template) ? `Selected ${template}` : undefined;
  }
  if (data.startsWith("set_photo_style:")) {
    const style = data.slice("set_photo_style:".length);
    return style === "color" || style === "bw" ? `Selected ${style}` : undefined;
  }
  if (data.startsWith("demo_card:cancel")) return "Session cleared";
  if (data.startsWith("demo_card:edit")) return "Choose a field";
  if (data.startsWith("demo_card:pick:")) return "Editing field";
  if (data.startsWith("demo_card:to_template")) return "Generating with your template...";
  if (data.startsWith("demo_card:render")) return "Rendering demo card...";
  return undefined;
}

function operationLabel(update: any, fallback: string): string {
  const message = update?.message || update?.edited_message;
  const text = typeof message?.text === "string" ? message.text.trim() : "";
  if (text.startsWith("/")) return text.split(/[\s@]/, 1)[0].toLowerCase();
  const menuLabels: Record<string, string> = {
    "🪪 Print ID Card": "print_id_card",
    "💰 Balance": "balance",
    "💰 Check Balance": "balance",
    "Upload the document": "extract_pdf",
    "🎨 Dark / Color": "photo_style_menu",
    "🖼 Photo Style": "photo_style_menu",
    "📄 Extract Information from PDF": "extract_pdf",
    "🎨 Card Template": "template_menu",
    "💳 Recharge (Upload Receipt)": "recharge",
    "💳 Recharge": "recharge",
    "❓ Help": "help",
    "❌ Cancel": "cancel",
  };
  if (menuLabels[text]) return menuLabels[text];
  if (message?.document?.mime_type === "application/pdf") return "pdf_upload";
  return fallback;
}

export async function POST(req: NextRequest) {
  const startedAt = performance.now();
  try {
    // Optional webhook secret verification
    const secretTokenHeader = req.headers.get("x-telegram-bot-api-secret-token");
    const configuredSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();

    if (process.env.NODE_ENV === "production" && !configuredSecret) {
      console.error("[Telegram Webhook] TELEGRAM_WEBHOOK_SECRET is required in production.");
      return NextResponse.json({ success: false, message: "Webhook is not configured." }, { status: 503 });
    }

    const missingProductionConfig = [
      ["TELEGRAM_BOT_TOKEN", process.env.TELEGRAM_BOT_TOKEN],
      ["FAYDA_API_KEY", process.env.FAYDA_API_KEY],
      ["MONGODB_URI/db_url", process.env.MONGODB_URI || process.env.db_url],
    ].filter(([, value]) => !String(value || "").trim()).map(([name]) => name);
    if (process.env.NODE_ENV === "production" && missingProductionConfig.length > 0) {
      console.error(`[Telegram Webhook] Missing production configuration: ${missingProductionConfig.join(", ")}`);
      return NextResponse.json({ success: false, message: "Service is not configured." }, { status: 503 });
    }

    // Verify secret token if configured
    if (configuredSecret && secretTokenHeader !== configuredSecret) {
      console.warn(
        `[Telegram Webhook] 401 Unauthorized: secret mismatch (received: ${secretTokenHeader ? "provided" : "none"})`
      );
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const update = await req.json().catch(() => null);
    if (!update) {
      console.warn("[Telegram Webhook] 400 Bad Request: missing or invalid JSON body");
      return NextResponse.json({ success: false, message: "Invalid JSON" }, { status: 400 });
    }

    const updateId = update.update_id;
    if (typeof updateId === "number") {
      if (processedUpdates.has(updateId)) {
        // Already processing or processed this update: acknowledge immediately to Telegram
        return NextResponse.json({ ok: true });
      }
      processedUpdates.add(updateId);
      // Evict oldest entries FIFO rather than wiping dedupe history all at once.
      while (processedUpdates.size > 5000) {
        const oldest = processedUpdates.values().next().value;
        if (oldest === undefined) break;
        processedUpdates.delete(oldest);
      }
    }

    const scheduleHandleUpdate = (opLabel: string, updateType: string) => {
      after(async () => {
        await runWithPerfContext(
          {
            service: "vercel-bot",
            updateId: typeof updateId === "number" ? updateId : undefined,
          },
          async () => {
            const workStartedAt = performance.now();
            // Start the loading indicator immediately before MongoDB dedupe,
            // session hydration, module loading, or any business logic.
            const loadingSession = createTelegramLoadingSession(update);
            if (loadingSession) {
              void loadingSession.start();
            }

            // Overlap cold-start module import with durable MongoDB update claim.
            const botServicePromise = import("@/lib/telegram/bot-service");

            if (typeof updateId === "number") {
              const dedupeStartedAt = performance.now();
              let claimTimer: NodeJS.Timeout | undefined;
              try {
                const claimed = await Promise.race([
                  claimTelegramUpdate(updateId),
                  new Promise<null>((resolve) => {
                    claimTimer = setTimeout(() => resolve(null), 4000);
                    claimTimer.unref?.();
                  }),
                ]);
                logPerf("telegram_update_dedupe_ms", performance.now() - dedupeStartedAt, claimed !== null, {
                  claimed: claimed === true,
                });
                if (claimed === false) {
                  await loadingSession?.cleanup();
                  logPerf("telegram_update_deduped_durable", performance.now() - workStartedAt, true, {
                    operation: opLabel,
                  });
                  return;
                }
              } catch (error) {
                logPerf("telegram_update_dedupe_ms", performance.now() - dedupeStartedAt, false);
                console.error("[Telegram Webhook] Durable update claim failed; using local dedupe:", error);
              } finally {
                if (claimTimer) clearTimeout(claimTimer);
              }
            }

            let handlerOk = true;
            try {
              const { handleTelegramUpdate } = await botServicePromise;
              await handleTelegramUpdate(update, undefined, loadingSession ?? undefined);
            } catch (handlerErr: unknown) {
              handlerOk = false;
              await loadingSession?.replaceWithError(TELEGRAM_GENERIC_ERROR_MESSAGE);
              const msg = handlerErr instanceof Error ? handlerErr.message : String(handlerErr);
              console.error(`[Telegram Webhook] ${updateType === "callback_query" ? "Callback handler" : "Update handler"} failed:`, msg);
            } finally {
              await loadingSession?.cleanup();
              logPerf("telegram_update_handler_ms", performance.now() - workStartedAt, handlerOk, {
                operation: opLabel,
              });
            }
          }
        );
      });
    };

    const messageType = update.message
      ? "message"
      : update.callback_query
      ? "callback_query"
      : Object.keys(update).find((k) => k !== "update_id") || "other";
    const operation = operationLabel(update, messageType);
    if (update.callback_query?.id) {
      scheduleHandleUpdate("callback_query", "callback_query");
      const ack: Record<string, unknown> = {
        method: "answerCallbackQuery",
        callback_query_id: update.callback_query.id,
      };
      const text = callbackAckText(update.callback_query.data);
      if (text) ack.text = text;

      console.info(JSON.stringify({
        metric: "telegram_callback_ack_response_ms",
        duration_ms: Math.round(performance.now() - startedAt),
        update_type: "callback_query",
      }));
      return NextResponse.json(ack);
    }

    scheduleHandleUpdate(operation, messageType);

    const response = NextResponse.json({ ok: true });
    console.info(JSON.stringify({
      metric: "telegram_webhook_response_ms",
      duration_ms: Math.round(performance.now() - startedAt),
      operation,
    }));
    return response;
  } catch (error: unknown) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error("[Telegram Webhook] Unexpected route error:", errorMsg);
    return NextResponse.json({ ok: true }); // Always acknowledge to prevent Telegram retry storms
  }
}

export async function GET() {
  return NextResponse.json({
    status: "active",
    message: "Telegram webhook endpoint is running.",
  });
}
