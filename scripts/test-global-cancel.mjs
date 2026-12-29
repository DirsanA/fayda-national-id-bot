import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const botServiceSrc = fs.readFileSync(path.join(root, "lib", "telegram", "bot-service.ts"), "utf8");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fayda-cancel-test-"));

function loadTsModule(src, outName) {
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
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
  // Extract and test the actual isGlobalCancelCommand function from bot-service.ts
  const match = botServiceSrc.match(/function isGlobalCancelCommand[\s\S]*?\n\}/);
  assert.ok(match, "isGlobalCancelCommand function must exist in bot-service.ts");
  const { isGlobalCancelCommand } = await loadTsModule(
    `export ${match[0]}`,
    "cancel-helper.mjs"
  );

  await test("matches cancel, /cancel, stop, exit, and ❌ Cancel case-insensitively", () => {
    const valid = [
      "cancel",
      "CANCEL",
      "Cancel",
      "  cancel  ",
      "/cancel",
      "/CANCEL",
      "/cancel@FaydaBot",
      "stop",
      "STOP",
      "Stop",
      "/stop",
      "/stop@MyBot",
      "exit",
      "EXIT",
      "Exit",
      "/exit",
      "/exit@FaydaBot",
      "❌ Cancel",
      "❌ cancel",
    ];
    for (const input of valid) {
      assert.equal(isGlobalCancelCommand(input), true, `Expected true for ${JSON.stringify(input)}`);
    }
  });

  await test("rejects unrelated text and non-string inputs", () => {
    const invalid = [
      "",
      "   ",
      null,
      undefined,
      123,
      "cancellation",
      "don't stop",
      "/start",
      "/balance",
      "123456",
      "1234567890123456",
      "exit now",
    ];
    for (const input of invalid) {
      assert.equal(isGlobalCancelCommand(input), false, `Expected false for ${JSON.stringify(input)}`);
    }
  });

  await test("global cancel executes before PROCESSING_PDF, SELECTING_TEMPLATE, SELECTING_PHOTO_STYLE, rate limit, and lock", () => {
    const innerStart = botServiceSrc.indexOf("async function handleTelegramUpdateInner");
    const cancelIdx = botServiceSrc.indexOf("if (isGlobalCancelCommand(message.text))", innerStart);
    assert.ok(cancelIdx > -1, "Global cancel handler must exist");
    assert.ok(cancelIdx < botServiceSrc.indexOf('if (currentSession.state === "PROCESSING_PDF")', innerStart));
    assert.ok(cancelIdx < botServiceSrc.indexOf('if (currentSession.state === "SELECTING_TEMPLATE" || currentSession.state === "SELECTING_PHOTO_STYLE")', innerStart));
    assert.ok(cancelIdx < botServiceSrc.indexOf("if (!checkRateLimit(userId))", innerStart));
    assert.ok(cancelIdx < botServiceSrc.indexOf("if (!acquireUserLock(userId))", innerStart));
    assert.ok(cancelIdx < botServiceSrc.indexOf("if (isReceiptAttachment)", innerStart));
  });

  await test("global cancel clears session, releases user lock, and cancels user PDF jobs scoped by userId/chatId", () => {
    const start = botServiceSrc.indexOf("if (isGlobalCancelCommand(message.text))");
    const block = botServiceSrc.slice(start, start + 1000);
    assert.ok(block.includes("clearSessionData(userId)"));
    assert.ok(block.includes("releaseUserLock(userId)"));
    assert.ok(block.includes("cancelUserPdfJobs(userId, chatId, activePdfJobId)"));
  });

  await test("late OTP send/verify errors and card render completion check activeRequestId", () => {
    assert.ok(
      botServiceSrc.includes("if (getSession(userId, chatId).activeRequestId !== reqId) return;"),
      "OTP catch blocks must ignore cancelled/superseded requests"
    );
    assert.ok(
      botServiceSrc.includes("latest.state === \"GENERATING_CARD\" && latest.activeRequestId === generationId"),
      "Card generation must abort delivery/billing if cancelled before sendTelegramDocument"
    );
  });

  await test("cancelPdfJob refuses to cancel already-delivered jobs (prevents refunds after delivery)", () => {
    const pdfJobSrc = fs.readFileSync(path.join(root, "lib", "models", "pdf-job.ts"), "utf8");
    const cancelFnStart = pdfJobSrc.indexOf("export async function cancelPdfJob");
    const cancelFn = pdfJobSrc.slice(cancelFnStart, cancelFnStart + 500);
    assert.ok(cancelFn.includes("deliveryConfirmedAt: { $exists: false }"));
  });

  await test("worker callback ignores cancelled jobs and never double-refunds or delivers late cards", () => {
    const cbSrc = fs.readFileSync(path.join(root, "app", "api", "internal", "pdf-worker", "callback", "route.ts"), "utf8");
    assert.ok(cbSrc.includes('["succeeded", "failed", "cancelled"].includes(job.status)'));
    assert.ok(cbSrc.includes("if (!confirmedJob)"));
  });

  await test("session-store clearSessionData clears strictly target userId only", () => {
    const storeSrc = fs.readFileSync(path.join(root, "lib", "telegram", "session-store.ts"), "utf8");
    const fnStart = storeSrc.indexOf("export function clearSessionData");
    const fn = storeSrc.slice(fnStart, fnStart + 700);
    assert.ok(fn.includes("clearPendingDemoMedia(userId)"));
    assert.ok(fn.includes("inMemorySessions.get(userId)"));
    assert.ok(!fn.includes(".clear()"));
  });

  console.log(`\nAll ${passed} global cancellation tests passed.`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
