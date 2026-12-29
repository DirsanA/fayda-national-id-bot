import https from "https";
import nextEnv from "@next/env";

const { loadEnvConfig } = nextEnv;

const DEFAULT_WEBHOOK_BASE = "https://ascent-sway-recycler.ngrok-free.dev";
const WEBHOOK_PATH = "/api/telegram/webhook";
const REQUEST_TIMEOUT_MS = 15_000;

// Load environment files using the same precedence as Next.js (`.env.local` > `.env`).
const isDev = process.env.NODE_ENV !== "production";
const { loadedEnvFiles } = loadEnvConfig(process.cwd(), isDev);
if (loadedEnvFiles.length > 0) {
  console.log(`Loaded env files: ${loadedEnvFiles.map((f) => f.path).join(", ")}`);
}

const rawToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
const token = rawToken.trim();
const rawSecret = process.env.TELEGRAM_WEBHOOK_SECRET ?? "";
const secret = rawSecret.trim();

function failConfig(message) {
  console.error(`Configuration error: ${message}`);
  process.exit(1);
}

if (!token) {
  failConfig("TELEGRAM_BOT_TOKEN is missing or empty. Set it in .env or .env.local (from @BotFather).");
}
if (/^["'].*["']$/.test(token)) {
  failConfig("TELEGRAM_BOT_TOKEN appears to be wrapped in quotes. Remove surrounding quotes in your env file.");
}
if (/^bot/i.test(token)) {
  failConfig("TELEGRAM_BOT_TOKEN must not include the 'bot' prefix. Use the raw token from @BotFather.");
}
// Standard Telegram bot token format: <numeric_bot_id>:<alphanumeric/underscore/dash secret>
if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(token)) {
  failConfig(
    `TELEGRAM_BOT_TOKEN has an invalid format (length=${token.length}, containsColon=${token.includes(":")}). ` +
      "Expected <numeric_id>:<secret> from @BotFather."
  );
}

if (!secret) {
  failConfig("TELEGRAM_WEBHOOK_SECRET is missing or empty. Set it in .env or .env.local.");
}
if (/^["'].*["']$/.test(secret)) {
  failConfig("TELEGRAM_WEBHOOK_SECRET appears to be wrapped in quotes. Remove surrounding quotes in your env file.");
}
if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
  failConfig(
    "TELEGRAM_WEBHOOK_SECRET contains unsupported characters or exceeds 256 chars. " +
      "Telegram allows only A-Z, a-z, 0-9, '_' and '-'."
  );
}

const targetBase = (process.argv[2] || process.env.VERCEL_URL || DEFAULT_WEBHOOK_BASE).trim();
const baseWithScheme = /^https?:\/\//i.test(targetBase) ? targetBase : `https://${targetBase}`;

let parsedBase;
try {
  parsedBase = new URL(baseWithScheme);
} catch {
  failConfig("Target webhook base URL is not a valid URL.");
}
if (parsedBase.protocol !== "https:") {
  failConfig("Telegram requires an HTTPS webhook URL.");
}

const webhookUrl = `${parsedBase.origin}${parsedBase.pathname.replace(/\/+$/, "")}${WEBHOOK_PATH}`;

function redactSecrets(text) {
  let out = String(text ?? "");
  if (token) out = out.split(token).join("[REDACTED_TOKEN]");
  if (secret) out = out.split(secret).join("[REDACTED_SECRET]");
  return out;
}

function callTelegramApi(method, payload) {
  return new Promise((resolve, reject) => {
    const bodyData = payload === undefined ? null : JSON.stringify(payload);
    const req = https.request(
      {
        hostname: "api.telegram.org",
        path: `/bot${token}/${method}`,
        method: bodyData === null ? "GET" : "POST",
        timeout: REQUEST_TIMEOUT_MS,
        headers:
          bodyData === null
            ? {}
            : {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(bodyData),
              },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            // Non-JSON response handled below
          }
          resolve({ statusCode: res.statusCode ?? 0, json, raw });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Telegram API request timed out after ${REQUEST_TIMEOUT_MS}ms (${method}).`));
    });
    req.on("error", (err) => {
      reject(new Error(redactSecrets(err instanceof Error ? err.message : String(err))));
    });

    if (bodyData !== null) {
      req.write(bodyData);
    }
    req.end();
  });
}

function isTelegramOk(response) {
  return (
    response.statusCode >= 200 &&
    response.statusCode < 300 &&
    response.json &&
    response.json.ok === true
  );
}

function safeTelegramError(response) {
  const code = response.json?.error_code ?? response.statusCode;
  const description = response.json?.description ?? "Unexpected response from Telegram API";
  return `HTTP ${response.statusCode}, error_code=${code}, description=${redactSecrets(description)}`;
}

async function main() {
  // Step 1: Verify bot token with getMe before attempting webhook changes.
  console.log("Checking bot token with Telegram getMe...");
  const me = await callTelegramApi("getMe");
  if (!isTelegramOk(me)) {
    console.error(`getMe failed (${safeTelegramError(me)}).`);
    if (me.statusCode === 401 || me.statusCode === 404 || me.json?.error_code === 401 || me.json?.error_code === 404) {
      console.error(
        "The TELEGRAM_BOT_TOKEN in your env file is invalid, malformed, or revoked. " +
          "Obtain a valid token from @BotFather and update TELEGRAM_BOT_TOKEN before retrying."
      );
    }
    process.exit(1);
  }
  const botUsername = me.json.result?.username ? `@${me.json.result.username}` : "(no username)";
  console.log(`getMe OK: bot id=${me.json.result?.id}, username=${botUsername}`);

  // Step 2: Register webhook only after getMe succeeded.
  console.log(`Setting Telegram webhook to: ${webhookUrl}`);
  const setResult = await callTelegramApi("setWebhook", {
    url: webhookUrl,
    secret_token: secret,
    drop_pending_updates: false,
  });
  if (!isTelegramOk(setResult)) {
    console.error(`setWebhook failed (${safeTelegramError(setResult)}).`);
    process.exit(1);
  }
  console.log(`setWebhook OK: ${redactSecrets(setResult.json?.description || "Webhook was set")}`);

  // Step 3: Verify registration using getWebhookInfo.
  const info = await callTelegramApi("getWebhookInfo");
  if (!isTelegramOk(info)) {
    console.error(`getWebhookInfo failed (${safeTelegramError(info)}).`);
    process.exit(1);
  }

  const registeredUrl = info.json.result?.url || "";
  const pendingUpdates = info.json.result?.pending_update_count ?? 0;
  const lastError = info.json.result?.last_error_message
    ? redactSecrets(info.json.result.last_error_message)
    : null;
  console.log(
    JSON.stringify({
      ok: true,
      url: registeredUrl,
      pending_update_count: pendingUpdates,
      last_error_message: lastError,
    })
  );

  if (registeredUrl !== webhookUrl) {
    console.error(`Webhook verification mismatch: expected "${webhookUrl}", got "${registeredUrl}".`);
    process.exit(1);
  }
  console.log("Webhook registration verified successfully.");
}

main().catch((err) => {
  console.error(`Unexpected error: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
  process.exit(1);
});
