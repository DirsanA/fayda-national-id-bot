import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL, fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fayda-bench-"));

function loadTsModule(srcPath, outName, rewrite = (s) => s) {
  const source = rewrite(fs.readFileSync(srcPath, "utf8"));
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

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  return {
    count: sorted.length,
    avg: Number((sum / sorted.length).toFixed(2)),
    p50: Number(pct(0.5).toFixed(2)),
    p95: Number(pct(0.95).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SIM_DB_MS = 25;
const SIM_TG_MS = 80;
const CONCURRENCY = 20;

try {
  const loading = await loadTsModule(
    path.join(root, "lib", "telegram", "loading.ts"),
    "loading.mjs"
  );
  const perfSrc = path.join(root, "lib", "perf.ts");
  if (fs.existsSync(perfSrc)) {
    await loadTsModule(perfSrc, "perf.mjs");
  }
  const telegramApi = await loadTsModule(
    path.join(root, "lib", "telegram", "telegram-api.ts"),
    "telegram-api.mjs",
    (src) =>
      src
        .replaceAll("@/lib/telegram/loading", "./loading.mjs")
        .replaceAll("@/lib/perf", "./perf.mjs")
  );

  const prevToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevFetch = globalThis.fetch;
  process.env.TELEGRAM_BOT_TOKEN = "bench-token";

  const metrics = {
    label: process.argv[2] || "run",
    memBeforeMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
    scenarios: {},
  };

  // Scenario 1: 20 concurrent fast /balance requests (simulated 25ms DB, 80ms Telegram API)
  {
    let tgCalls = 0;
    let tgByMethod = {};
    let msgId = 1000;
    let dbQueries = 0;
    const durations = [];
    const errors = [];

    globalThis.fetch = async (url, init) => {
      const method = String(url).split("/").pop().split("?")[0];
      tgCalls++;
      tgByMethod[method] = (tgByMethod[method] || 0) + 1;
      await sleep(SIM_TG_MS);
      const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (method === "sendMessage") {
        return new Response(JSON.stringify({ ok: true, result: { message_id: msgId++ } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: body.message_id || 1000 } }), { status: 200 });
    };

    const suiteStart = performance.now();
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async (_, i) => {
        const chatId = 5000 + i;
        const t0 = performance.now();
        try {
          const session = telegramApi.createTelegramLoadingSession({
            update_id: 10000 + i,
            message: { chat: { id: chatId }, text: "/balance" },
          });
          await session.start();
          await loading.runWithTelegramLoading(session, async () => {
            // Simulate DB lookup count matching current architecture:
            // Baseline (no combined helper): 2 queries (customer + pdf summary)
            // After (combined helper): 1 query
            const hasCombined = fs.readFileSync(path.join(root, "lib", "telegram", "bot-service.ts"), "utf8").includes("getAuthoritativeBalanceSummary");
            if (hasCombined) {
              dbQueries++;
              await sleep(SIM_DB_MS);
            } else {
              await Promise.all([
                (async () => { dbQueries++; await sleep(SIM_DB_MS); })(),
                (async () => { dbQueries++; await sleep(SIM_DB_MS); })(),
              ]);
            }
            await telegramApi.sendTelegramMessage(chatId, "Balance: 5", {
              reply_markup: telegramApi.MAIN_MENU_KEYBOARD,
            });
          });
          await session.cleanup();
          durations.push(performance.now() - t0);
        } catch (err) {
          errors.push(String(err));
        }
      })
    );
    const totalMs = performance.now() - suiteStart;

    metrics.scenarios.concurrentBalance = {
      ...stats(durations),
      wall_ms: Number(totalMs.toFixed(2)),
      throughput_rps: Number(((CONCURRENCY / totalMs) * 1000).toFixed(2)),
      tg_calls_total: tgCalls,
      tg_calls_per_req: Number((tgCalls / CONCURRENCY).toFixed(2)),
      tg_by_method: tgByMethod,
      db_queries_total: dbQueries,
      db_queries_per_req: Number((dbQueries / CONCURRENCY).toFixed(2)),
      errors: errors.length,
    };
  }

  // Scenario 2: Slow operation (500ms) loading indicator behavior
  {
    let tgCalls = 0;
    const tgByMethod = {};
    let msgId = 2000;
    const t0 = performance.now();

    globalThis.fetch = async (url, init) => {
      const method = String(url).split("/").pop().split("?")[0];
      tgCalls++;
      tgByMethod[method] = (tgByMethod[method] || 0) + 1;
      await sleep(30);
      const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (method === "sendMessage") {
        return new Response(JSON.stringify({ ok: true, result: { message_id: msgId++ } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: body.message_id || 2000 } }), { status: 200 });
    };

    const session = telegramApi.createTelegramLoadingSession({
      update_id: 20000,
      message: { chat: { id: 9001 }, text: "123456" },
    });
    await session.start();
    await loading.runWithTelegramLoading(session, async () => {
      await sleep(500);
      await telegramApi.sendTelegramMessage(9001, "Verified!");
    });
    await session.cleanup();
    metrics.scenarios.slowOperation = {
      duration_ms: Number((performance.now() - t0).toFixed(2)),
      tg_calls_total: tgCalls,
      tg_by_method: tgByMethod,
    };
  }

  // Scenario 3: Telegram 403 (bot blocked) - should NOT trigger wasted plain-text fallback
  {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(
        JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }),
        { status: 403 }
      );
    };
    await telegramApi.sendTelegramMessage(9999, "Hello");
    metrics.scenarios.blockedUserFallback = {
      tg_calls: calls,
    };
  }

  // Scenario 4: Telegram 429 Retry-After handling
  {
    let calls = 0;
    const t0 = performance.now();
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 1",
            parameters: { retry_after: 0.05 },
          }),
          { status: 429, headers: { "retry-after": "0.05" } }
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 3000 } }), { status: 200 });
    };
    const res = await telegramApi.sendTelegramMessage(8888, "Retry me");
    metrics.scenarios.rateLimit429 = {
      ok: Boolean(res?.ok),
      attempts: calls,
      duration_ms: Number((performance.now() - t0).toFixed(2)),
    };
  }

  globalThis.fetch = prevFetch;
  if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = prevToken;

  metrics.memAfterMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  console.log(JSON.stringify(metrics, null, 2));
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
