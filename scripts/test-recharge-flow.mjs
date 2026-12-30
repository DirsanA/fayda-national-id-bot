import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const botServiceSrc = fs.readFileSync(path.join(root, "lib", "telegram", "bot-service.ts"), "utf8");
const loadingSrcPath = path.join(root, "lib", "telegram", "loading.ts");
const telegramApiSrcPath = path.join(root, "lib", "telegram", "telegram-api.ts");
const perfSrcPath = path.join(root, "lib", "perf.ts");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fayda-recharge-test-"));

const EXPECTED_RECHARGE_MESSAGE =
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

function loadTsSource(source, outName, fileName = outName) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName,
  });
  const outPath = path.join(tmpDir, outName);
  fs.writeFileSync(outPath, outputText, "utf8");
  return import(pathToFileURL(outPath).href);
}

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`PASS: ${name}`);
  passed++;
}

try {
  const loading = await loadTsSource(
    fs.readFileSync(loadingSrcPath, "utf8"),
    "loading.mjs",
    loadingSrcPath
  );
  await loadTsSource(
    fs.readFileSync(perfSrcPath, "utf8"),
    "perf.mjs",
    perfSrcPath
  );
  const telegramApi = await loadTsSource(
    fs.readFileSync(telegramApiSrcPath, "utf8")
      .replaceAll("@/lib/telegram/loading", "./loading.mjs")
      .replaceAll("@/lib/perf", "./perf.mjs"),
    "telegram-api.mjs",
    telegramApiSrcPath
  );

  // Extract RECHARGE_INSTRUCTIONS_MESSAGE and recharge message builders from bot-service.ts
  const constMatch = botServiceSrc.match(/const RECHARGE_INSTRUCTIONS_MESSAGE =[\s\S]*?;/);
  assert.ok(constMatch, "RECHARGE_INSTRUCTIONS_MESSAGE must exist in bot-service.ts");
  const buildMatch = botServiceSrc.match(/function buildRechargeInstructionsMessage\(\)[\s\S]*?\n\}/);
  assert.ok(buildMatch, "buildRechargeInstructionsMessage must exist in bot-service.ts");
  const lowBalMatch = botServiceSrc.match(/function buildInsufficientBalanceMessage\(userId: number\)[\s\S]*?\n\}/);
  assert.ok(lowBalMatch, "buildInsufficientBalanceMessage must exist in bot-service.ts");
  const lowPdfMatch = botServiceSrc.match(/function buildInsufficientPdfBalanceMessage\(userId: number\)[\s\S]*?\n\}/);
  assert.ok(lowPdfMatch, "buildInsufficientPdfBalanceMessage must exist in bot-service.ts");

  const rechargeHelpers = await loadTsSource(
    `export ${constMatch[0]}\nexport ${buildMatch[0]}\nexport ${lowBalMatch[0]}\nexport ${lowPdfMatch[0]}`,
    "recharge-helpers.mjs"
  );

  await test("RECHARGE_INSTRUCTIONS_MESSAGE matches exact required text", () => {
    assert.equal(rechargeHelpers.RECHARGE_INSTRUCTIONS_MESSAGE, EXPECTED_RECHARGE_MESSAGE);
  });

  await test("buildRechargeInstructionsMessage ignores env vars and returns hardcoded message", () => {
    const saved = {
      PAYMENT_BANK_NAME: process.env.PAYMENT_BANK_NAME,
      PAYMENT_ACCOUNT_NUMBER: process.env.PAYMENT_ACCOUNT_NUMBER,
      PAYMENT_TELEBIRR_NUMBER: process.env.PAYMENT_TELEBIRR_NUMBER,
      PAYMENT_ACCOUNT_HOLDER: process.env.PAYMENT_ACCOUNT_HOLDER,
      PAYMENT_RATE_INFO: process.env.PAYMENT_RATE_INFO,
      ADMIN_TELEGRAM_USERNAME: process.env.ADMIN_TELEGRAM_USERNAME,
    };
    try {
      delete process.env.PAYMENT_BANK_NAME;
      delete process.env.PAYMENT_ACCOUNT_NUMBER;
      delete process.env.PAYMENT_TELEBIRR_NUMBER;
      delete process.env.PAYMENT_ACCOUNT_HOLDER;
      delete process.env.PAYMENT_RATE_INFO;
      delete process.env.ADMIN_TELEGRAM_USERNAME;
      assert.equal(rechargeHelpers.buildRechargeInstructionsMessage(), EXPECTED_RECHARGE_MESSAGE);

      process.env.PAYMENT_BANK_NAME = "Wrong Bank";
      process.env.PAYMENT_ACCOUNT_NUMBER = "9999999999";
      process.env.PAYMENT_TELEBIRR_NUMBER = "0900000000";
      process.env.PAYMENT_ACCOUNT_HOLDER = "Wrong Name";
      process.env.PAYMENT_RATE_INFO = "1 Point = 999 Birr";
      process.env.ADMIN_TELEGRAM_USERNAME = "WrongAdmin";
      assert.equal(rechargeHelpers.buildRechargeInstructionsMessage(), EXPECTED_RECHARGE_MESSAGE);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  await test("insufficient balance messages include exact hardcoded recharge instructions", () => {
    assert.ok(rechargeHelpers.buildInsufficientBalanceMessage(123).includes(EXPECTED_RECHARGE_MESSAGE));
    assert.ok(rechargeHelpers.buildInsufficientPdfBalanceMessage(123).includes(EXPECTED_RECHARGE_MESSAGE));
  });

  await test("isRechargeCommandText matches Recharge button and commands", () => {
    const valid = [
      "💳 Recharge (Upload Receipt)",
      "💳 Recharge",
      "Recharge",
      "recharge",
      "  /recharge  ",
      "/RECHARGE",
      "/recharge@FaydaBot",
      "/topup",
      "/topup@FaydaBot",
    ];
    for (const input of valid) {
      assert.equal(loading.isRechargeCommandText(input), true, `Expected true for ${JSON.stringify(input)}`);
    }

    const invalid = [
      "",
      "   ",
      null,
      undefined,
      123,
      "/start",
      "/balance",
      "/help",
      "/cancel",
      "1234567890123456",
    ];
    for (const input of invalid) {
      assert.equal(loading.isRechargeCommandText(input), false, `Expected false for ${JSON.stringify(input)}`);
    }
  });

  await test("isRechargeUpdate excludes photos, PDFs, and callback queries", () => {
    assert.equal(
      loading.isRechargeUpdate({ message: { chat: { id: 1 }, text: "💳 Recharge (Upload Receipt)" } }),
      true
    );
    assert.equal(
      loading.isRechargeUpdate({ message: { chat: { id: 1 }, text: "/recharge" } }),
      true
    );
    assert.equal(
      loading.isRechargeUpdate({ message: { chat: { id: 1 }, text: "recharge", photo: [{ file_id: "p1" }] } }),
      false
    );
    assert.equal(
      loading.isRechargeUpdate({ message: { chat: { id: 1 }, caption: "recharge", photo: [{ file_id: "p1" }] } }),
      false
    );
    assert.equal(
      loading.isRechargeUpdate({ message: { chat: { id: 1 }, text: "recharge", document: { file_id: "d1" } } }),
      false
    );
    assert.equal(
      loading.isRechargeUpdate({ callback_query: { data: "set_template:template1", message: { chat: { id: 1 } } } }),
      false
    );
  });

  await test("getLoadingDelayMsForUpdate defers recharge and keeps 0ms for other commands", () => {
    assert.ok(loading.getLoadingDelayMsForUpdate({ message: { chat: { id: 1 }, text: "💳 Recharge (Upload Receipt)" } }) > 0);
    assert.ok(loading.getLoadingDelayMsForUpdate({ message: { chat: { id: 1 }, text: "/recharge" } }) > 0);
    assert.equal(loading.getLoadingDelayMsForUpdate({ message: { chat: { id: 1 }, text: "/balance" } }), 0);
    assert.equal(loading.getLoadingDelayMsForUpdate({ message: { chat: { id: 1 }, text: "/start" } }), 0);
    assert.equal(loading.getLoadingDelayMsForUpdate({ message: { chat: { id: 1 }, text: "123456" } }), 0);
  });

  await test("end-to-end warm recharge sends exactly one sendMessage with no loading/edit/action calls", async () => {
    const prevToken = process.env.TELEGRAM_BOT_TOKEN;
    const prevFetch = globalThis.fetch;
    process.env.TELEGRAM_BOT_TOKEN = "test-bot-token";
    const requests = [];
    globalThis.fetch = async (url, init) => {
      const method = String(url).split("/").pop();
      const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
      requests.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 400 } }), { status: 200 });
    };
    try {
      const update = { update_id: 101, message: { chat: { id: 555 }, text: "💳 Recharge (Upload Receipt)" } };
      const session = telegramApi.createTelegramLoadingSession(update);
      assert.ok(session, "Loading session should still be created for shouldShowTelegramLoading compatibility");
      await session.start();
      await loading.runWithTelegramLoading(session, async () => {
        await telegramApi.sendTelegramPlainMessage(555, EXPECTED_RECHARGE_MESSAGE, {
          reply_markup: telegramApi.MAIN_MENU_KEYBOARD,
        });
      });
      await session.cleanup();

      assert.equal(requests.length, 1, `Expected 1 API call, got ${requests.length}: ${JSON.stringify(requests)}`);
      assert.equal(requests[0].method, "sendMessage");
      assert.equal(requests[0].body.chat_id, 555);
      assert.equal(requests[0].body.text, EXPECTED_RECHARGE_MESSAGE);
      assert.equal(requests[0].body.parse_mode, undefined);
      assert.deepEqual(requests[0].body.reply_markup, telegramApi.MAIN_MENU_KEYBOARD);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = prevToken;
    }
  });

  await test("bot-service recharge handler skips DB hydration, preserves receipt forwarding, and uses plain send", () => {
    const innerStart = botServiceSrc.indexOf("async function handleTelegramUpdateInner");
    const inner = botServiceSrc.slice(innerStart);
    assert.ok(inner.includes("isRechargeCommandText(incomingText)"), "isStatelessReadCmd must include recharge");
    const receiptIdx = inner.indexOf("if (isReceiptAttachment)");
    const rechargeIdx = inner.indexOf("if (isRechargeCommand)");
    assert.ok(receiptIdx > -1 && rechargeIdx > -1 && receiptIdx < rechargeIdx, "Receipt forwarding must run before recharge text check");
    assert.ok(
      inner.includes("sendTelegramPlainMessage(chatId, RECHARGE_INSTRUCTIONS_MESSAGE"),
      "Recharge handler must send hardcoded message via sendTelegramPlainMessage"
    );
    const selectBlockStart = inner.indexOf('if (currentSession.state === "SELECTING_TEMPLATE" || currentSession.state === "SELECTING_PHOTO_STYLE")');
    const selectBlock = inner.slice(selectBlockStart, selectBlockStart + 450);
    assert.ok(selectBlock.includes("!isRechargeCommandText(message.text)"), "Recharge must work during template/photo selection");
    assert.ok(
      !buildMatch[0].includes("getPaymentConfig") && !buildMatch[0].includes("findCustomerByTelegramId"),
      "buildRechargeInstructionsMessage must not fetch dynamic payment or DB config"
    );
    const balanceStart = inner.indexOf("if (remainingVerifications <= 0)");
    const balanceBlock = inner.slice(balanceStart, balanceStart + 250);
    assert.ok(
      balanceBlock.includes("buildInsufficientBalanceMessage(userId)"),
      "Zero-balance reply in /balance must include the hardcoded recharge message"
    );
    assert.ok(
      !inner.includes("Tap *💳 Recharge (Upload Receipt)* below or send your payment screenshot"),
      "Old generic recharge hint must be removed from /balance reply"
    );
    const adminFnMatch = botServiceSrc.match(/function getAdminTelegramChatId\(\)[\s\S]*?\n\}/);
    assert.ok(adminFnMatch, "getAdminTelegramChatId must exist in bot-service.ts");
    assert.ok(
      botServiceSrc.includes('const ADMIN_TELEGRAM_CHAT_ID = "8124797398";') &&
        botServiceSrc.includes('const ADMIN_TELEGRAM_USERNAME = "AIassiter";') &&
        adminFnMatch[0].includes("return ADMIN_TELEGRAM_CHAT_ID;") &&
        !adminFnMatch[0].includes("process.env") &&
        !botServiceSrc.includes("process.env.ADMIN_TELEGRAM_USERNAME"),
      "Admin chat ID (8124797398) and username (AIassiter) must be hardcoded without reading env vars"
    );
  });

  console.log(`\nAll ${passed} recharge flow tests passed.`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
