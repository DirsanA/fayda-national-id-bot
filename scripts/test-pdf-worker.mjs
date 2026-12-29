import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { createCanvas } from "@napi-rs/canvas";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerDir = path.join(root, "pdf-worker");
const secret = "local-integration-test-secret";

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function sign(timestamp, id, bodyHash) {
  return crypto.createHmac("sha256", secret).update(`1.${timestamp}.${id}.${bodyHash}`).digest("hex");
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function makeCallbackServer(pendingCallbacks, progressCallbacks) {
  return http.createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const bodyHash = req.headers["x-pdf-body-sha256"];
      const timestamp = req.headers["x-pdf-timestamp"];
      const id = req.headers["x-pdf-job-id"];
      const expected = sign(timestamp, id, bodyHash);
      if (bodyHash !== sha256(body) || expected !== req.headers["x-pdf-signature"]) {
        res.writeHead(401).end();
        return;
      }
      const payload = JSON.parse(body.toString("utf8"));
      if (payload.event === "progress") {
        const list = progressCallbacks.get(id);
        if (list) list.push(payload.stage);
      } else {
        const entry = pendingCallbacks.get(id);
        if (entry) entry.push(payload);
      }
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
  });
}

async function createDigitalFixturePdf() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText("Full Name: Test User", { x: 50, y: 760, size: 18, font, color: rgb(0, 0, 0) });
  page.drawText("Nationality: Ethiopian", { x: 50, y: 730, size: 16, font, color: rgb(0, 0, 0) });
  page.drawText("Identification Number: 1234567890123456", { x: 50, y: 700, size: 16, font, color: rgb(0, 0, 0) });
  return Buffer.from(await pdf.save());
}

async function createScannedFixturePdf() {
  const canvas = createCanvas(1190, 1684);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000000";
  ctx.font = "bold 40px sans-serif";
  const lines = [
    "Full Name: Abebe Kebede Tadesse",
    "Nationality: Ethiopian",
    "Gender: Male",
    "Date of Birth: 14/05/1990",
    "Subcity: Bole  Woreda: 03",
  ];
  lines.forEach((line, index) => {
    ctx.fillText(line, 70, 180 + index * 110);
  });
  const png = canvas.toBuffer("image/png");

  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const image = await pdf.embedPng(png);
  page.drawImage(image, { x: 0, y: 0, width: 595, height: 842 });
  return Buffer.from(await pdf.save());
}

async function waitFor(url, timeoutMs = 90_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {
      // Worker is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function runSuite({ label, workerCwd }) {
  const pendingCallbacks = new Map();
  const progressCallbacks = new Map();
  const workerLogs = [];
  const callbackServer = makeCallbackServer(pendingCallbacks, progressCallbacks);
  const workerPort = await getFreePort();
  await new Promise((resolve) => callbackServer.listen(0, "127.0.0.1", resolve));
  const callbackPort = callbackServer.address().port;

  const env = {
    ...process.env,
    PORT: String(workerPort),
    PDF_WORKER_SHARED_SECRET: secret,
    PDF_WORKER_CALLBACK_URL: `http://127.0.0.1:${callbackPort}`,
    PDF_WORKER_MAX_QUEUE: "1",
  };
  delete env.NODE_PATH;
  delete env.PDF_WORKER_TESSDATA_DIR;
  delete env.PDF_WORKER_PUBLIC_DIR;

  let shuttingDown = false;
  let workerExited = false;
  let exitResolver;
  const exitPromise = new Promise((resolve) => {
    exitResolver = resolve;
  });

  const worker = spawn(process.execPath, [path.join(workerCwd, "dist", "server.cjs")], {
    cwd: workerCwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  worker.stdout.on("data", (data) => {
    workerLogs.push(data.toString());
    process.stdout.write(`[${label}] ${data}`);
  });
  worker.stderr.on("data", (data) => {
    workerLogs.push(data.toString());
    process.stderr.write(`[${label}] ${data}`);
  });
  worker.on("exit", (code) => {
    workerExited = true;
    if (!shuttingDown) console.error(`[${label}] worker exited unexpectedly with code ${code}`);
    exitResolver();
  });

  const submitSignedJob = async (
    pdfBytes,
    options = { templateId: "template1", photoStyle: "color" }
  ) => {
    const jobId = crypto.randomUUID();
    pendingCallbacks.set(jobId, []);
    progressCallbacks.set(jobId, []);
    const timestamp = String(Date.now());
    const bodyHash = sha256(pdfBytes);
    const response = await fetch(`http://127.0.0.1:${workerPort}/v1/jobs`, {
      method: "POST",
      body: new Uint8Array(pdfBytes),
      headers: {
        "content-type": "application/pdf",
        "x-pdf-job-id": jobId,
        "x-pdf-job-options": Buffer.from(JSON.stringify(options)).toString("base64url"),
        "x-pdf-timestamp": timestamp,
        "x-pdf-body-sha256": bodyHash,
        "x-pdf-signature": sign(timestamp, jobId, bodyHash),
      },
    });
    return { jobId, status: response.status, text: await response.text() };
  };

  const waitForCallback = async (jobId, timeoutMs = 180_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const items = pendingCallbacks.get(jobId) || [];
      if (items.length > 0) return items[0];
      if (workerExited) throw new Error(`Worker exited before callback for job ${jobId}.`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Timed out waiting for callback for job ${jobId}.`);
  };

  const assertPng = (payload, labelText) => {
    if (!payload.ok || !payload.output?.imageBase64) {
      throw new Error(`${labelText} failed: ${payload.error?.message || JSON.stringify(payload)}`);
    }
    const png = Buffer.from(payload.output.imageBase64, "base64");
    if (png[0] !== 0x89 || png.subarray(1, 4).toString("latin1") !== "PNG") {
      throw new Error(`${labelText} output is not a PNG image.`);
    }
    return png;
  };

  try {
    const health = await (await waitFor(`http://127.0.0.1:${workerPort}/healthz`)).json();
    if (!health.ok || health.service !== "pdf-worker") {
      throw new Error(`Unexpected health payload: ${JSON.stringify(health)}`);
    }
    console.log(`[${label}] healthz_ok=true`);

    const nonWorkerRoute = await fetch(`http://127.0.0.1:${workerPort}/telegram/webhook`, { method: "POST" });
    if (nonWorkerRoute.status !== 404) {
      throw new Error(`Expected 404 for non-worker route, got ${nonWorkerRoute.status}`);
    }
    console.log(`[${label}] non_job_route_404=true`);

    const badBody = Buffer.from("%PDF-1.4 test");
    const badTs = String(Date.now());
    const badHash = sha256(badBody);
    const badId = crypto.randomUUID();
    const unauthorized = await fetch(`http://127.0.0.1:${workerPort}/v1/jobs`, {
      method: "POST",
      body: badBody,
      headers: {
        "content-type": "application/pdf",
        "x-pdf-job-id": badId,
        "x-pdf-job-options": Buffer.from(JSON.stringify({ templateId: "template1", photoStyle: "color" })).toString("base64url"),
        "x-pdf-timestamp": badTs,
        "x-pdf-body-sha256": badHash,
        "x-pdf-signature": crypto.createHmac("sha256", "wrong-secret").update(`1.${badTs}.${badId}.${badHash}`).digest("hex"),
      },
    });
    if (unauthorized.status !== 401) {
      throw new Error(`Expected 401 for bad signature, got ${unauthorized.status}`);
    }
    console.log(`[${label}] unsigned_job_rejected_status=${unauthorized.status}`);

    const digital = await submitSignedJob(await createDigitalFixturePdf());
    if (digital.status !== 202) throw new Error(`Expected 202, got ${digital.status}: ${digital.text}`);
    const digitalPayload = await waitForCallback(digital.jobId);
    const digitalPng = assertPng(digitalPayload, "Digital PDF");
    if (Number(digitalPayload.metrics?.ocr_pages) !== 0) {
      throw new Error(`Digital PDF unexpectedly used OCR: ${JSON.stringify(digitalPayload.metrics)}`);
    }
    const digitalStages = progressCallbacks.get(digital.jobId) || [];
    if (
      !digitalStages.includes("extracting") ||
      !digitalStages.includes("validating") ||
      !digitalStages.includes("preparing_card")
    ) {
      throw new Error(`Digital PDF missing expected progress stages: ${JSON.stringify(digitalStages)}`);
    }
    if (digitalStages.includes("ocr")) {
      throw new Error(`Digital PDF unexpectedly emitted OCR progress stage: ${JSON.stringify(digitalStages)}`);
    }
    console.log(`[${label}] digital_progress_stages=${digitalStages.join(",")}`);
    console.log(`[${label}] digital_pdf_card_png_bytes=${digitalPng.length}`);
    console.log(`[${label}] digital_pdf_total_ms=${Number(digitalPayload.metrics?.total_ms || 0)}`);

    const scanned = await submitSignedJob(await createScannedFixturePdf());
    if (scanned.status !== 202) throw new Error(`Expected 202 for scanned PDF, got ${scanned.status}: ${scanned.text}`);
    const scannedPayload = await waitForCallback(scanned.jobId, 240_000);
    const scannedPng = assertPng(scannedPayload, "Scanned OCR PDF");
    if (Number(scannedPayload.metrics?.ocr_pages || 0) < 1) {
      throw new Error(`Scanned PDF did not use OCR: ${JSON.stringify(scannedPayload)}`);
    }
    if (!workerLogs.join("").includes("Using local pre-cached tessdata (read-only, offline)")) {
      throw new Error("OCR did not use the local read-only pre-cached tessdata.");
    }
    const scannedStages = progressCallbacks.get(scanned.jobId) || [];
    if (
      !scannedStages.includes("extracting") ||
      !scannedStages.includes("ocr") ||
      !scannedStages.includes("validating") ||
      !scannedStages.includes("preparing_card")
    ) {
      throw new Error(`Scanned PDF missing expected progress stages: ${JSON.stringify(scannedStages)}`);
    }
    console.log(`[${label}] scanned_progress_stages=${scannedStages.join(",")}`);
    console.log(`[${label}] scanned_ocr_pages=${Number(scannedPayload.metrics.ocr_pages)}`);
    console.log(`[${label}] scanned_pdf_card_png_bytes=${scannedPng.length}`);
    console.log(`[${label}] scanned_pdf_total_ms=${Number(scannedPayload.metrics?.total_ms || 0)}`);
    console.log(`[${label}] offline_tessdata_cache=true`);

    const badJob = await submitSignedJob(Buffer.from("not a pdf document at all, definitely invalid content"));
    if (badJob.status !== 202) throw new Error(`Expected 202 for signed invalid PDF, got ${badJob.status}`);
    const badPayload = await waitForCallback(badJob.jobId);
    if (badPayload.ok || badPayload.error?.code !== "INVALID_FILE") {
      throw new Error(`Expected INVALID_FILE failure callback, got: ${JSON.stringify(badPayload)}`);
    }
    console.log(`[${label}] invalid_pdf_error_code=${badPayload.error.code}`);
    console.log(`[${label}] pdf_worker_integration_tests=passed`);
  } finally {
    shuttingDown = true;
    if (!workerExited) {
      worker.kill("SIGKILL");
      await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(resolve, 5_000)),
      ]);
    }
    callbackServer.close();
  }
}

if (!process.argv.includes("--isolated")) {
  await runSuite({ label: "bundle", workerCwd: workerDir });
} else {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fayda-worker-isolated-"));
  try {
    for (const file of ["package.json", "package-lock.json"]) {
      fs.copyFileSync(path.join(workerDir, file), path.join(tmpDir, file));
    }
    fs.cpSync(path.join(workerDir, "dist"), path.join(tmpDir, "dist"), { recursive: true });

    console.log(`Installing production-only dependencies in isolated dir: ${tmpDir}`);
    const install = spawnSync(
      "npm ci --omit=dev --ignore-scripts --no-audit --no-fund",
      { cwd: tmpDir, shell: true, encoding: "utf8", timeout: 300_000 }
    );
    if (install.status !== 0) {
      throw new Error(`Isolated npm ci failed: ${install.stdout}\n${install.stderr}`);
    }
    if (fs.existsSync(path.join(tmpDir, "node_modules", "tsx"))) {
      throw new Error("Isolated install unexpectedly included devDependencies (tsx).");
    }
    if (fs.existsSync(path.join(tmpDir, "src")) || fs.existsSync(path.join(tmpDir, "lib"))) {
      throw new Error("Isolated dir must not contain worker source or root lib directories.");
    }
    console.log("isolated_prod_only_deps=true");

    await runSuite({ label: "isolated", workerCwd: tmpDir });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}
