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
  | "preparing_card"
  | "sending_card"
  | "still_processing";

export const PDF_WORKER_PROGRESS_MESSAGES: Record<PdfWorkerProgressStage, string> = {
  received: "📄 PDF received.",
  extracting: "🔍 Extracting document text...",
  ocr: "🖼️ Scanned document detected. Running OCR...",
  preparing_card: "⚙️ Preparing your ID card...",
  sending_card: "📤 Sending your completed ID card...",
  still_processing: "⏳ Your document is still processing. Please wait...",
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

