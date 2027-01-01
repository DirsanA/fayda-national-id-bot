import crypto from "node:crypto";

export const PDF_WORKER_PROTOCOL_VERSION = "1";
export const PDF_WORKER_MAX_BYTES = 15 * 1024 * 1024;
export const PDF_WORKER_MAX_PAGES = 12;
export const PDF_WORKER_MAX_OCR_PAGES = 4;

export type PdfWorkerTemplateId =
  | "template1"
  | "template2"
  | "template3"
  | "template4"
  | "template5"
  | "template6";

export type PdfWorkerPhotoStyle = "color" | "bw";

export type PdfWorkerProgressStage =
  | "received"
  | "extracting"
  | "ocr"
  | "validating"
  | "preparing_card"
  | "sending_card"
  | "still_processing";

export type PdfWorkerConcreteProgressStage = Exclude<PdfWorkerProgressStage, "still_processing">;

export const PDF_PROGRESS_STAGE_ORDER: Record<PdfWorkerConcreteProgressStage, number> = {
  received: 0,
  extracting: 1,
  ocr: 2,
  validating: 3,
  preparing_card: 4,
  sending_card: 5,
};

export const PDF_PROGRESS_STAGES = [
  { id: "received", label: "📄 PDF received successfully." },
  { id: "extracting", label: "🔍 Extracting document information." },
  { id: "validating", label: "🧠 Analyzing and validating extracted details." },
  { id: "preparing_card", label: "⚙️ Preparing the ID card." },
  { id: "sending_card", label: "📤 Delivering the completed ID card." },
] as const;

export interface PdfProgressFormatOptions {
  /** Shown only when OCR was actually triggered on a scanned page. */
  ocrUsed?: boolean;
  /** Shown only when another PDF is currently being processed. */
  queued?: boolean;
  /** Appended on long-running heartbeats without advancing any stage. */
  stillProcessing?: boolean;
  /** Last known concrete stage when rendering a still_processing heartbeat. */
  currentStage?: PdfWorkerConcreteProgressStage;
}

export function formatPdfProgressMessage(
  stage: PdfWorkerProgressStage,
  options: PdfProgressFormatOptions = {}
): string {
  const effectiveStage: PdfWorkerConcreteProgressStage =
    stage === "still_processing" ? options.currentStage ?? "extracting" : stage;
  const ocrUsed = Boolean(options.ocrUsed) || effectiveStage === "ocr";
  const queued = Boolean(options.queued);
  const stillProcessing = Boolean(options.stillProcessing) || stage === "still_processing";

  // Map each real concrete stage to the 5 vertical step indices (0..4).
  const activeIndex =
    effectiveStage === "received"
      ? -1
      : effectiveStage === "extracting" || effectiveStage === "ocr"
      ? 1
      : effectiveStage === "validating"
      ? 2
      : effectiveStage === "preparing_card"
      ? 3
      : 4;

  const completedThrough =
    effectiveStage === "received"
      ? 0
      : effectiveStage === "extracting" || effectiveStage === "ocr"
      ? 0
      : effectiveStage === "validating"
      ? 1
      : effectiveStage === "preparing_card"
      ? 2
      : 3;

  const lines: string[] = ["Processing your PDF..."];
  if (queued) {
    lines.push("🚦 Waiting in queue — another PDF is being processed.");
  }
  lines.push("");

  // Reveal stages cumulatively: completed stages (✅), current stage (🔄),
  // and keep future stages hidden until they actually begin.
  const maxVisibleIndex = activeIndex >= 0 ? activeIndex : 0;
  for (let i = 0; i <= maxVisibleIndex; i++) {
    const step = PDF_PROGRESS_STAGES[i];
    const icon = i <= completedThrough ? "✅" : "🔄";
    lines.push(`${icon} ${step.label}`);
    if (i === 1 && ocrUsed) {
      lines.push(
        effectiveStage === "ocr" || i === activeIndex
          ? "   ↳ 🖼 Running OCR on scanned pages..."
          : "   ↳ 🖼 OCR completed on scanned pages."
      );
    }
  }

  if (stillProcessing && !queued) {
    lines.push("");
    lines.push("⏳ Still processing, please wait...");
  }

  return lines.join("\n");
}

export const PDF_WORKER_PROGRESS_MESSAGES: Record<PdfWorkerProgressStage, string> = {
  received: formatPdfProgressMessage("received"),
  extracting: formatPdfProgressMessage("extracting"),
  ocr: formatPdfProgressMessage("ocr", { ocrUsed: true }),
  validating: formatPdfProgressMessage("validating"),
  preparing_card: formatPdfProgressMessage("preparing_card"),
  sending_card: formatPdfProgressMessage("sending_card"),
  still_processing: formatPdfProgressMessage("still_processing"),
};

export interface PdfWorkerJobOptions {
  templateId: PdfWorkerTemplateId;
  photoStyle: PdfWorkerPhotoStyle;
}

export interface PdfWorkerCallbackPayload {
  version: string;
  jobId: string;
  event?: "progress";
  stage?: PdfWorkerProgressStage;
  ok: boolean;
  error?: { code: string; message: string };
  output?: {
    imageBase64: string;
    fileName: string;
    finNumber?: string;
  };
  metrics?: Record<string, number>;
}

export function sha256Hex(value: Buffer | string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function signatureInput(timestamp: string, jobId: string, bodyHash: string): string {
  return `${PDF_WORKER_PROTOCOL_VERSION}.${timestamp}.${jobId}.${bodyHash}`;
}

export function signPdfWorkerRequest(
  secret: string,
  timestamp: string,
  jobId: string,
  bodyHash: string
): string {
  return crypto
    .createHmac("sha256", secret)
    .update(signatureInput(timestamp, jobId, bodyHash))
    .digest("hex");
}

export function verifyPdfWorkerSignature(args: {
  secret: string;
  timestamp: string;
  jobId: string;
  bodyHash: string;
  signature: string;
  body: Buffer;
  maxAgeMs?: number;
}): boolean {
  const timestampMs = Number(args.timestamp);
  if (!Number.isFinite(timestampMs)) return false;
  if (Math.abs(Date.now() - timestampMs) > (args.maxAgeMs ?? 5 * 60 * 1000)) return false;
  if (sha256Hex(args.body) !== args.bodyHash) return false;

  const expected = signPdfWorkerRequest(args.secret, args.timestamp, args.jobId, args.bodyHash);
  const received = Buffer.from(args.signature, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  return received.length === expectedBuffer.length && crypto.timingSafeEqual(received, expectedBuffer);
}

export function encodeJobOptions(options: PdfWorkerJobOptions): string {
  return Buffer.from(JSON.stringify(options), "utf8").toString("base64url");
}

export function decodeJobOptions(value: string | undefined): PdfWorkerJobOptions | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<PdfWorkerJobOptions>;
    const templates: PdfWorkerTemplateId[] = ["template1", "template2", "template3", "template4", "template5", "template6"];
    if (!templates.includes(parsed.templateId as PdfWorkerTemplateId)) return null;
    if (parsed.photoStyle !== "color" && parsed.photoStyle !== "bw") return null;
    return { templateId: parsed.templateId as PdfWorkerTemplateId, photoStyle: parsed.photoStyle };
  } catch {
    return null;
  }
}

