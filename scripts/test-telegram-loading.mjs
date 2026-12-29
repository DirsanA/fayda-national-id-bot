import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const loadingSrcPath = path.join(root, "lib", "telegram", "loading.ts");
const telegramApiSrcPath = path.join(root, "lib", "telegram", "telegram-api.ts");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fayda-loading-test-"));

function loadTsModule(srcPath, outName, rewriteImports = (s) => s) {
  const source = rewriteImports(fs.readFileSync(srcPath, "utf8"));
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: srcPath,
  });
  const outPath = path.join(tmpDir, outName);
  fs.writeFileSync(outPath, outputText, "utf8");
  return import(pathToFileURL(outPath).href);
}

function makeMockTransport(overrides = {}) {
  let nextId = 100;
  const calls = [];
  return {
    calls,
    transport: {
      send: async (chatId, text, extra) => {
        const id = nextId++;
        calls.push({ op: "send", chatId, text, extra, id });
        if (overrides.send) return overrides.send(chatId, text, extra, id);
        return { ok: true, result: { message_id: id } };
      },
      edit: async (chatId, messageId, text, extra, parseMode) => {
        calls.push({ op: "edit", chatId, messageId, text, extra, parseMode });
        if (overrides.edit) return overrides.edit(chatId, messageId, text, extra, parseMode);
        return { ok: true, result: { message_id: messageId } };
      },
      remove: async (chatId, messageId) => {
        calls.push({ op: "remove", chatId, messageId });
        if (overrides.remove) return overrides.remove(chatId, messageId);
        return { ok: true };
      },
      sendAction: async (chatId, action) => {
        calls.push({ op: "action", chatId, action });
        if (overrides.sendAction) return overrides.sendAction(chatId, action);
        return { ok: true };
      },
    },
  };
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name}`);
    throw err;
  }
}

try {
  const loading = await loadTsModule(loadingSrcPath, "loading.mjs");
  const {
    TELEGRAM_LOADING_MESSAGE,
    TELEGRAM_TIMEOUT_MESSAGE,
    shouldShowTelegramLoading,
    isStartOrRestartCommand,
    hasReplyKeyboardMarkup,
    stripReplyKeyboardMarkup,
    TelegramLoadingSession,
    runWithTelegramLoading,
    getActiveTelegramLoading,
    detachActiveTelegramLoading,
    getActiveTelegramLoadingMessageId,
  } = loading;

  await test("loading message text matches requirement", () => {
    assert.equal(TELEGRAM_LOADING_MESSAGE, "⏳ Processing your request...");
  });

  await test("shouldShowTelegramLoading matches all valid request types", () => {
    const validUpdates = [
      { message: { chat: { id: 1 }, text: "/start" } },
      { message: { chat: { id: 1 }, text: "/balance" } },
      { message: { chat: { id: 1 }, text: "💰 Balance" } },
      { message: { chat: { id: 1 }, text: "Upload the document" } },
      { message: { chat: { id: 1 }, text: "🪪 Print ID Card" } },
      { message: { chat: { id: 1 }, text: "🎨 Card Template" } },
      { message: { chat: { id: 1 }, text: "🎨 Dark / Color" } },
      { message: { chat: { id: 1 }, text: "💳 Recharge (Upload Receipt)" } },
      { message: { chat: { id: 1 }, text: "❓ Help" } },
      { message: { chat: { id: 1 }, text: "❌ Cancel" } },
      { message: { chat: { id: 1 }, text: "1234567890123456" } },
      { message: { chat: { id: 1 }, text: "123456" } },
      { edited_message: { chat: { id: 1 }, text: "/help" } },
      { message: { chat: { id: 1 }, photo: [{ file_id: "abc" }] } },
      { message: { chat: { id: 1 }, document: { file_id: "doc1", mime_type: "application/pdf" } } },
      { callback_query: { id: "c1", data: "set_template:template1", message: { chat: { id: 1 } } } },
      { callback_query: { id: "c2", data: "set_photo_style:color", message: { chat: { id: 1 } } } },
      { callback_query: { id: "c3", data: "demo_card:render", message: { chat: { id: 1 } } } },
      { callback_query: { id: "c4", data: "demo_card:to_template", message: { chat: { id: 1 } } } },
      { callback_query: { id: "c5", data: "demo_card:edit", message: { chat: { id: 1 } } } },
      { callback_query: { id: "c6", data: "demo_card:pick:fullName", message: { chat: { id: 1 } } } },
      { callback_query: { id: "c7", data: "demo_card:cancel", message: { chat: { id: 1 } } } },
    ];
    for (const u of validUpdates) {
      assert.equal(shouldShowTelegramLoading(u), true, `Expected true for ${JSON.stringify(u)}`);
    }

    const invalidUpdates = [
      null,
      undefined,
      {},
      { message: { chat: { id: 1 } } },
      { message: { chat: { id: 1 }, text: "   " } },
      { message: { chat: { id: 1 }, sticker: { file_id: "s1" } } },
      { message: { text: "/start" } },
      { callback_query: { id: "c1", message: { chat: { id: 1 } } } },
      { callback_query: { id: "c1", data: "", message: { chat: { id: 1 } } } },
      { callback_query: { id: "c1", data: "set_template:template1" } },
    ];
    for (const u of invalidUpdates) {
      assert.equal(shouldShowTelegramLoading(u), false, `Expected false for ${JSON.stringify(u)}`);
    }
  });

  await test("isStartOrRestartCommand detects start/restart only", () => {
    assert.equal(isStartOrRestartCommand({ message: { text: "/start" } }), true);
    assert.equal(isStartOrRestartCommand({ message: { text: "/restart" } }), true);
    assert.equal(isStartOrRestartCommand({ message: { text: "/start@FaydaBot" } }), true);
    assert.equal(isStartOrRestartCommand({ message: { text: "/balance" } }), false);
    assert.equal(isStartOrRestartCommand({ callback_query: { data: "set_template:template1" } }), false);
  });

  await test("reply keyboard markup stripped while inline keyboard preserved", () => {
    const replyExtra = { reply_markup: { keyboard: [[{ text: "A" }]] }, disable_notification: true };
    const inlineExtra = { reply_markup: { inline_keyboard: [[{ text: "A", callback_data: "x" }]] } };
    assert.equal(hasReplyKeyboardMarkup(replyExtra), true);
    assert.deepEqual(stripReplyKeyboardMarkup(replyExtra), { disable_notification: true });
    assert.equal(hasReplyKeyboardMarkup(inlineExtra), false);
    assert.deepEqual(stripReplyKeyboardMarkup(inlineExtra), inlineExtra);
  });

  await test("sends loading immediately and replaces in-place for normal response", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({ chatId: 42, transport, actionIntervalMs: 0, maxHoldMs: 0 });
    await session.start();

    assert.equal(calls[0].op, "action");
    assert.equal(calls[0].action, "typing");
    assert.equal(calls[1].op, "send");
    assert.equal(calls[1].text, TELEGRAM_LOADING_MESSAGE);
    assert.equal(session.getMessageId(), 100);

    const res = await session.tryReplaceWithResponse(
      42,
      "Balance: 5",
      { reply_markup: { keyboard: [[{ text: "Balance" }]] } },
      "Markdown",
      async () => ({ ok: true, fallback: true })
    );
    assert.equal(res.handled, true);
    assert.equal(session.isActive(), false);
    const editCall = calls.find((c) => c.op === "edit");
    assert.ok(editCall);
    assert.equal(editCall.messageId, 100);
    assert.equal(editCall.text, "Balance: 5");
    assert.equal(editCall.parseMode, "Markdown");
    assert.equal("reply_markup" in editCall.extra, false);
    assert.equal(calls.some((c) => c.op === "remove"), false);
  });

  await test("preserves inline keyboard when replacing loading message", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({ chatId: 7, transport, actionIntervalMs: 0, maxHoldMs: 0 });
    await session.start();
    const inline = { inline_keyboard: [[{ text: "Edit", callback_data: "demo_card:edit" }]] };
    await session.tryReplaceWithResponse(7, "Choose field:", { reply_markup: inline }, undefined, async () => ({ ok: true }));
    const editCall = calls.find((c) => c.op === "edit");
    assert.deepEqual(editCall.extra.reply_markup, inline);
  });

  await test("sends new message and deletes loading for /start with ReplyKeyboardMarkup", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({
      chatId: 9,
      transport,
      preserveReplyKeyboard: true,
      actionIntervalMs: 0,
      maxHoldMs: 0,
    });
    await session.start();
    let fallbackCalled = false;
    await session.tryReplaceWithResponse(
      9,
      "Welcome!",
      { reply_markup: { keyboard: [[{ text: "Print" }]] } },
      "Markdown",
      async () => {
        fallbackCalled = true;
        return { ok: true, result: { message_id: 200 } };
      }
    );
    assert.equal(fallbackCalled, true);
    assert.equal(calls.some((c) => c.op === "edit"), false);
    assert.ok(calls.some((c) => c.op === "remove" && c.messageId === 100));
  });

  await test("deletes loading message and sends below after separate media", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({ chatId: 11, transport, actionIntervalMs: 0, maxHoldMs: 0 });
    await session.start();
    session.markMediaSent();
    let sentBelow = false;
    await session.tryReplaceWithResponse(11, "Done!", {}, "Markdown", async () => {
      sentBelow = true;
      return { ok: true, result: { message_id: 105 } };
    });
    assert.equal(sentBelow, true);
    assert.equal(calls.some((c) => c.op === "edit"), false);
    assert.ok(calls.some((c) => c.op === "remove" && c.messageId === 100));
  });

  await test("falls back to send + delete when editMessageText fails", async () => {
    const { calls, transport } = makeMockTransport({
      edit: async () => ({ ok: false, description: "message to edit not found" }),
    });
    const session = new TelegramLoadingSession({ chatId: 13, transport, actionIntervalMs: 0, maxHoldMs: 0 });
    await session.start();
    let fallbackUsed = false;
    await session.tryReplaceWithResponse(13, "Final text", {}, undefined, async () => {
      fallbackUsed = true;
      return { ok: true, result: { message_id: 101 } };
    });
    assert.equal(fallbackUsed, true);
    assert.ok(calls.some((c) => c.op === "remove" && c.messageId === 100));
  });

  await test("does not intercept messages for a different chatId", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({ chatId: 1001, transport, actionIntervalMs: 0, maxHoldMs: 0 });
    await session.start();
    const res = await session.tryReplaceWithResponse(9999, "Admin notice", {}, "Markdown", async () => ({ ok: true }));
    assert.equal(res.handled, false);
    assert.equal(session.isActive(), true);
    await session.cleanup();
    assert.ok(calls.some((c) => c.op === "remove" && c.chatId === 1001 && c.messageId === 100));
  });

  await test("update edits loading in-place and keepMessage preserves message", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({ chatId: 21, transport, actionIntervalMs: 0, maxHoldMs: 0 });
    await session.start();
    const ok1 = await session.update("⏳ Verifying OTP...", { action: "typing" });
    assert.equal(ok1, true);
    assert.equal(session.getMessageId(), 100);
    assert.equal(session.isActive(), true);

    const ok2 = await session.update("Step 1 of 2", { action: "upload_photo", keepMessage: true });
    assert.equal(ok2, true);
    assert.equal(session.getMessageId(), null);
    assert.equal(session.isActive(), true);
    assert.ok(calls.some((c) => c.op === "action" && c.action === "upload_photo"));

    await session.cleanup();
    assert.equal(calls.some((c) => c.op === "remove"), false);
  });

  await test("replaceWithError replaces loading message and cleanup is no-op after", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({ chatId: 33, transport, actionIntervalMs: 0, maxHoldMs: 0 });
    await session.start();
    await session.replaceWithError("⚠️ Failed");
    assert.equal(session.isActive(), false);
    assert.ok(calls.some((c) => c.op === "edit" && c.text === "⚠️ Failed"));
    await session.cleanup();
    assert.equal(calls.some((c) => c.op === "remove"), false);
  });

  await test("safety timeout replaces loading message so it is never stuck", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({ chatId: 44, transport, actionIntervalMs: 0, maxHoldMs: 40 });
    await session.start();
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(session.isActive(), false);
    assert.ok(calls.some((c) => c.op === "edit" && c.text === TELEGRAM_TIMEOUT_MESSAGE));
  });

  await test("hourglass spinner rotates between ⏳ and ⌛ and stops cleanly on cleanup", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({
      chatId: 58,
      transport,
      actionIntervalMs: 0,
      spinIntervalMs: 30,
      maxHoldMs: 0,
    });
    await session.start();
    await new Promise((r) => setTimeout(r, 110));
    await session.cleanup();
    const edits = calls.filter((c) => c.op === "edit").map((c) => c.text);
    assert.ok(edits.length >= 2, `Expected >= 2 spinner edits, got ${edits.length}`);
    assert.equal(edits[0], "⌛ Processing your request...");
    assert.equal(edits[1], "⏳ Processing your request...");
    const editsAfterCleanup = calls.filter((c) => c.op === "edit").length;
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(calls.filter((c) => c.op === "edit").length, editsAfterCleanup);
  });

  await test("update with keepMessage waits for in-flight spinner so Verified Name is never overwritten", async () => {
    const editOrder = [];
    let resolveSpin;
    const { transport } = makeMockTransport({
      edit: async (_chatId, _msgId, text) => {
        if (text.startsWith("⌛")) {
          await new Promise((r) => {
            resolveSpin = r;
          });
        }
        editOrder.push(text);
        return { ok: true };
      },
    });
    const session = new TelegramLoadingSession({
      chatId: 59,
      transport,
      actionIntervalMs: 0,
      spinIntervalMs: 25,
      maxHoldMs: 0,
    });
    await session.start();
    await new Promise((r) => setTimeout(r, 40));
    const updatePromise = session.update("✅ Verified Name: Test User", {
      action: "upload_document",
      keepMessage: true,
    });
    // Finish the slow in-flight spinner frame after update() was called.
    setTimeout(() => resolveSpin?.(), 20);
    await updatePromise;
    await session.cleanup();
    assert.equal(editOrder[editOrder.length - 1], "✅ Verified Name: Test User");
  });

  await test("keep-alive action timer sends typing repeatedly until cleanup", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({ chatId: 55, transport, actionIntervalMs: 30, maxHoldMs: 0 });
    await session.start();
    await new Promise((r) => setTimeout(r, 85));
    await session.cleanup();
    const actionCount = calls.filter((c) => c.op === "action").length;
    assert.ok(actionCount >= 2, `Expected >= 2 action calls, got ${actionCount}`);
  });

  await test("detach stops timers and leaves loading message for async PDF callback", async () => {
    const { calls, transport } = makeMockTransport();
    const session = new TelegramLoadingSession({ chatId: 66, transport, actionIntervalMs: 30, maxHoldMs: 0 });
    await runWithTelegramLoading(session, async () => {
      await session.start();
      assert.equal(getActiveTelegramLoadingMessageId(), 100);
      assert.equal(getActiveTelegramLoading(), session);
      const detachedId = detachActiveTelegramLoading();
      assert.equal(detachedId, 100);
      assert.equal(session.isActive(), false);
    });
    const actionsAfterDetach = calls.filter((c) => c.op === "action").length;
    await new Promise((r) => setTimeout(r, 70));
    await session.cleanup();
    assert.equal(calls.filter((c) => c.op === "action").length, actionsAfterDetach);
    assert.equal(calls.some((c) => c.op === "remove"), false);
  });

  await test("continues gracefully when initial loading send fails", async () => {
    const { calls, transport } = makeMockTransport({
      send: async () => {
        throw new Error("Telegram temporary outage");
      },
    });
    const session = new TelegramLoadingSession({ chatId: 77, transport, actionIntervalMs: 0, maxHoldMs: 0 });
    await session.start();
    assert.equal(session.getMessageId(), null);
    let delivered = false;
    const res = await session.tryReplaceWithResponse(77, "Response still delivered", {}, undefined, async () => {
      delivered = true;
      return { ok: true };
    });
    assert.equal(res.handled, true);
    assert.equal(delivered, true);
    assert.equal(calls.some((c) => c.op === "edit"), false);
  });

  await test("AsyncLocalStorage isolates concurrent loading sessions", async () => {
    const m1 = makeMockTransport();
    const m2 = makeMockTransport();
    const s1 = new TelegramLoadingSession({ chatId: 101, transport: m1.transport, actionIntervalMs: 0, maxHoldMs: 0 });
    const s2 = new TelegramLoadingSession({ chatId: 202, transport: m2.transport, actionIntervalMs: 0, maxHoldMs: 0 });

    await Promise.all([
      runWithTelegramLoading(s1, async () => {
        await s1.start();
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(getActiveTelegramLoading().chatId, 101);
        await s1.tryReplaceWithResponse(101, "Reply 1", {}, undefined, async () => ({ ok: true }));
      }),
      runWithTelegramLoading(s2, async () => {
        await s2.start();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(getActiveTelegramLoading().chatId, 202);
        await s2.tryReplaceWithResponse(202, "Reply 2", {}, undefined, async () => ({ ok: true }));
      }),
    ]);

    assert.ok(m1.calls.some((c) => c.op === "edit" && c.chatId === 101 && c.text === "Reply 1"));
    assert.ok(m2.calls.some((c) => c.op === "edit" && c.chatId === 202 && c.text === "Reply 2"));
  });

  // Integration tests against telegram-api.ts with mocked fetch
  const perfSrcPath = path.join(root, "lib", "perf.ts");
  await loadTsModule(perfSrcPath, "perf.mjs");
  const telegramApi = await loadTsModule(
    telegramApiSrcPath,
    "telegram-api.mjs",
    (src) =>
      src
        .replaceAll("@/lib/telegram/loading", "./loading.mjs")
        .replaceAll("@/lib/perf", "./perf.mjs")
  );
  const prevToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevFetch = globalThis.fetch;
  process.env.TELEGRAM_BOT_TOKEN = "test-bot-token";

  try {
    await test("telegram-api end-to-end: send loading -> edit reply in-place -> strips MAIN_MENU_KEYBOARD", async () => {
      const requests = [];
      let nextMsgId = 500;
      globalThis.fetch = async (url, init) => {
        const method = String(url).split("/").pop();
        const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
        requests.push({ method, body });
        if (method === "sendMessage") {
          return new Response(JSON.stringify({ ok: true, result: { message_id: nextMsgId++ } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: body?.message_id ?? 500 } }), { status: 200 });
      };

      const session = telegramApi.createTelegramLoadingSession({
        update_id: 1,
        message: { chat: { id: 888 }, text: "123456" },
      });
      await session.start();
      await runWithTelegramLoading(session, async () => {
        await new Promise((r) => setTimeout(r, 15));
        await telegramApi.sendTelegramMessage(888, "💰 *Balance:* 3", {
          reply_markup: telegramApi.MAIN_MENU_KEYBOARD,
        });
      });
      await session.cleanup();

      const loadingSend = requests.find((r) => r.method === "sendMessage");
      assert.ok(loadingSend);
      assert.equal(loadingSend.body.text, TELEGRAM_LOADING_MESSAGE);
      const edit = requests.find((r) => r.method === "editMessageText");
      assert.ok(edit);
      assert.equal(edit.body.message_id, 500);
      assert.equal(edit.body.text, "💰 *Balance:* 3");
      assert.equal("reply_markup" in edit.body, false);
      assert.equal(requests.some((r) => r.method === "deleteMessage"), false);
    });

    await test("telegram-api end-to-end: editMessageText falls back to plain text on Markdown parse error", async () => {
      const requests = [];
      globalThis.fetch = async (url, init) => {
        const method = String(url).split("/").pop();
        const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
        requests.push({ method, body });
        if (method === "editMessageText" && body?.parse_mode === "Markdown") {
          return new Response(
            JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }),
            { status: 400 }
          );
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: body?.message_id ?? 600 } }), { status: 200 });
      };

      const res = await telegramApi.editTelegramMessage(888, 600, "bad *markdown_text");
      assert.equal(res.ok, true);
      const edits = requests.filter((r) => r.method === "editMessageText");
      assert.equal(edits.length, 2);
      assert.equal(edits[0].body.parse_mode, "Markdown");
      assert.equal("parse_mode" in edits[1].body, false);
    });

    await test("telegram-api end-to-end: message is not modified treated as ok without duplicate send", async () => {
      const requests = [];
      globalThis.fetch = async (url, init) => {
        const method = String(url).split("/").pop();
        const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
        requests.push({ method, body });
        if (method === "editMessageText") {
          return new Response(
            JSON.stringify({ ok: false, description: "Bad Request: message is not modified" }),
            { status: 400 }
          );
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 700 } }), { status: 200 });
      };

      const res = await telegramApi.editTelegramMessage(888, 700, "same");
      assert.equal(res.ok, true);
      assert.equal(requests.some((r) => r.method === "sendMessage"), false);
    });

    await test("telegram-api end-to-end: replaceOrDeleteTelegramLoadingMessage edits or falls back to send+delete", async () => {
      const requests = [];
      globalThis.fetch = async (url, init) => {
        const method = String(url).split("/").pop();
        const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
        requests.push({ method, body });
        if (method === "editMessageText") {
          return new Response(JSON.stringify({ ok: false, description: "message to edit not found" }), { status: 400 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 901 } }), { status: 200 });
      };

      await telegramApi.replaceOrDeleteTelegramLoadingMessage(888, 900, "PDF failed", {
        reply_markup: telegramApi.MAIN_MENU_KEYBOARD,
      });
      assert.ok(requests.some((r) => r.method === "editMessageText" && r.body.message_id === 900));
      assert.ok(requests.some((r) => r.method === "sendMessage" && r.body.text === "PDF failed"));
      assert.ok(requests.some((r) => r.method === "deleteMessage" && r.body.message_id === 900));
    });

    await test("telegram-api end-to-end: menu /balance shows loading immediately (0ms) and replaces in-place", async () => {
      const requests = [];
      let nextMsgId = 950;
      globalThis.fetch = async (url, init) => {
        const method = String(url).split("/").pop();
        const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
        requests.push({ method, body });
        if (method === "sendMessage") {
          return new Response(JSON.stringify({ ok: true, result: { message_id: nextMsgId++ } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: body?.message_id ?? 950 } }), { status: 200 });
      };

      const session = telegramApi.createTelegramLoadingSession({
        update_id: 3,
        message: { chat: { id: 888 }, text: "/balance" },
      });
      await session.start();
      await runWithTelegramLoading(session, async () => {
        await telegramApi.sendTelegramMessage(888, "💰 Balance: 5", {
          reply_markup: telegramApi.MAIN_MENU_KEYBOARD,
        });
      });
      await session.cleanup();

      const loadingSend = requests.find((r) => r.method === "sendMessage");
      assert.ok(loadingSend);
      assert.equal(loadingSend.body.text, TELEGRAM_LOADING_MESSAGE);
      const edit = requests.find((r) => r.method === "editMessageText");
      assert.ok(edit);
      assert.equal(edit.body.text, "💰 Balance: 5");
    });

    await test("telegram-api end-to-end: explicit delayMs skips loading round-trip for fast replies", async () => {
      const requests = [];
      globalThis.fetch = async (url, init) => {
        const method = String(url).split("/").pop();
        const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
        requests.push({ method, body });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 951 } }), { status: 200 });
      };

      const session = new TelegramLoadingSession({
        chatId: 888,
        delayMs: 350,
        actionIntervalMs: 0,
        maxHoldMs: 0,
        transport: {
          send: async (chatId, text) => {
            requests.push({ method: "sendLoading", body: { chatId, text } });
            return { ok: true, result: { message_id: 952 } };
          },
          edit: async () => ({ ok: true }),
          remove: async () => ({ ok: true }),
          sendAction: async () => ({ ok: true }),
        },
      });
      await session.start();
      await runWithTelegramLoading(session, async () => {
        await telegramApi.sendTelegramMessage(888, "Fast reply");
      });
      await session.cleanup();

      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, "sendMessage");
      assert.equal(requests[0].body.text, "Fast reply");
    });

    await test("telegram-api end-to-end: 403 blocked user does not trigger plain-text fallback", async () => {
      const requests = [];
      globalThis.fetch = async (url) => {
        requests.push(String(url).split("/").pop());
        return new Response(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked" }), { status: 403 });
      };
      await telegramApi.sendTelegramMessage(888, "Hi");
      assert.equal(requests.length, 1);
    });

    await test("telegram-api end-to-end: 429 honors Retry-After header", async () => {
      const requests = [];
      const t0 = performance.now();
      globalThis.fetch = async () => {
        requests.push(performance.now());
        if (requests.length === 1) {
          return new Response(
            JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0.08 } }),
            { status: 429, headers: { "retry-after": "0.08" } }
          );
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 960 } }), { status: 200 });
      };
      const res = await telegramApi.sendTelegramMessage(888, "Rate limited");
      assert.equal(res.ok, true);
      assert.equal(requests.length, 2);
      assert.ok(performance.now() - t0 >= 60, "Expected Retry-After delay to be honored");
    });

    await test("telegram-api end-to-end: photo send causes final text to send below and delete loading", async () => {
      const requests = [];
      let nextMsgId = 800;
      globalThis.fetch = async (url, init) => {
        const method = String(url).split("/").pop();
        const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
        requests.push({ method, body });
        if (method === "sendMessage" || method === "sendPhoto") {
          return new Response(JSON.stringify({ ok: true, result: { message_id: nextMsgId++ } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      const session = telegramApi.createTelegramLoadingSession({
        update_id: 2,
        callback_query: { id: "cb1", data: "demo_card:render", message: { chat: { id: 888 } } },
      });
      await session.start();
      await runWithTelegramLoading(session, async () => {
        await telegramApi.sendTelegramPhotoFileId(888, "file123", "Preview");
        await telegramApi.sendTelegramPlainMessage(888, "Done!");
      });
      await session.cleanup();

      const methods = requests.map((r) => r.method);
      assert.ok(methods.indexOf("sendPhoto") < methods.indexOf("deleteMessage"));
      const finalMsg = requests.find((r) => r.method === "sendMessage" && r.body.text === "Done!");
      assert.ok(finalMsg);
      const del = requests.find((r) => r.method === "deleteMessage");
      assert.ok(del);
      assert.equal(del.body.message_id, 800);
    });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevToken;
  }

  console.log(`\nAll ${passed} Telegram loading tests passed.`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
