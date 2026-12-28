import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import type {
  AddressInformation,
  DocumentMetadata,
  PdfExtractionResult,
  PersonalInformation,
  QualityReport,
} from "./types";
import { DEFAULT_MAX_PDF_BYTES } from "./types";
import { processPdfBuffer, isValidPdfBuffer, type PdfProcessOptions } from "./pdf-processor";
import { extractFieldCandidates } from "./field-extractor";
import { validateAndBuildReport } from "./validator";
import { formatTelegramReport, splitReportForTelegram } from "./formatter";
import {
  mapExtractionToDemoCard,
  stripDemoCardBuffers,
  getConflictingDemoFields,
  applyDemoCardCorrection,
  EDITABLE_DEMO_FIELDS,
  type DemoCardData,
  type DemoCardField,
  type DemoCardFieldKey,
} from "./demo-card-data";
import { renderDemoCardPreviewBuffer } from "./demo-card-renderer";
import { mapDemoCardToEthiopianIdData } from "./template-mapper";

export type {
  PdfExtractionResult,
  PdfProcessOptions,
  DemoCardData,
  DemoCardField,
  DemoCardFieldKey,
};
export {
  formatTelegramReport,
  splitReportForTelegram,
  mapExtractionToDemoCard,
  stripDemoCardBuffers,
  getConflictingDemoFields,
  applyDemoCardCorrection,
  EDITABLE_DEMO_FIELDS,
  renderDemoCardPreviewBuffer,
  mapDemoCardToEthiopianIdData,
};

function createEmptyResult(
  error: NonNullable<PdfExtractionResult["error"]>,
  fileName?: string,
  fileSizeBytes?: number
): PdfExtractionResult {
  const emptyField = (key: string, label: string) => ({
    key,
    label,
    status: "not_found" as const,
    confidence: 0,
  });

  const personal_information: PersonalInformation = {
    full_name: emptyField("full_name", "Full Name"),
    first_name: emptyField("first_name", "First Name"),
    middle_name: emptyField("middle_name", "Middle Name"),
    surname: emptyField("surname", "Surname"),
    date_of_birth: emptyField("date_of_birth", "Date of Birth"),
    gender: emptyField("gender", "Gender"),
    nationality: emptyField("nationality", "Nationality"),
    phone_number: emptyField("phone_number", "Phone Number"),
    identification_number: emptyField("identification_number", "Identification Number"),
  };

  const address: AddressInformation = {
    region: emptyField("region", "Region"),
    zone: emptyField("zone", "Zone"),
    subcity: emptyField("subcity", "Subcity"),
    woreda: emptyField("woreda", "Woreda"),
    kebele: emptyField("kebele", "Kebele"),
    other_address: emptyField("other_address", "Other Address"),
  };

  const document_metadata: DocumentMetadata = {
    fileName,
    fileSizeBytes,
    pageCount: 0,
    pagesProcessed: 0,
    isEncrypted: error.code === "ENCRYPTED_PDF",
    detectedLanguages: [],
    ocrPages: [],
  };

  const quality_report: QualityReport = {
    total_fields_found: 0,
    personal_fields_found: 0,
    address_fields_found: 0,
    conflicting_fields: 0,
    needs_review_fields: 0,
    missing_fields: 15,
    missing_field_names: [],
    review_required_fields: [],
    document_language: "Unknown",
    pages_processed: 0,
    ocr_pages_count: 0,
    warnings: [],
  };

  return {
    success: false,
    error,
    personal_information,
    address,
    document_metadata,
    quality_report,
  };
}

/**
 * Full Phase 1 PDF extraction pipeline:
 * 1. Validate PDF buffer & extract text (with OCR fallback for scanned pages)
 * 2. Extract personal & address fields (English + Amharic)
 * 3. Deduplicate, detect conflicts, and produce transparent quality report
 */
export async function extractPdfDocument(
  buffer: Buffer,
  options: PdfProcessOptions = {}
): Promise<PdfExtractionResult> {
  const processed = await processPdfBuffer(buffer, options);

  if (!processed.ok) {
    return createEmptyResult(
      { code: processed.code, message: processed.message },
      options.fileName,
      buffer?.length
    );
  }

  const candidates = extractFieldCandidates(processed.pages);
  const { personal_information, address, quality_report } = validateAndBuildReport(
    candidates,
    processed.pages,
    processed.metadata,
    processed.warnings
  );

  const mediaRes = processed.mediaResult;
  const extracted_media_summary = mediaRes
    ? {
        photo_extracted: Boolean(mediaRes.media.photo),
        qr_generated: true,
      }
    : undefined;

  return {
    success: true,
    personal_information,
    address,
    fin_number:
      mediaRes?.fin && mediaRes.finSource
        ? { value: mediaRes.fin, source: mediaRes.finSource }
        : undefined,
    date_of_expiry: mediaRes?.dateOfExpiry,
    date_of_issue: mediaRes?.dateOfIssue,
    extracted_media_summary,
    media_buffers: mediaRes?.media,
    document_metadata: processed.metadata,
    quality_report,
  };
}

/**
 * Securely downloads a Telegram document to an isolated temporary file,
 * reads it into a Buffer, and guarantees cleanup of the temporary file.
 */
export async function downloadTelegramDocumentToBuffer(
  fileId: string,
  botToken: string,
  userId: number,
  maxBytes = DEFAULT_MAX_PDF_BYTES
): Promise<Buffer> {
  const telegramBase = "https://api.telegram.org";
  const fetchTelegramWithTimeout = async (url: string, timeoutMs: number) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { method: "GET", signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  // Step 1: Resolve file_path via Telegram getFile
  const metaRes = await fetchTelegramWithTimeout(
    `${telegramBase}/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`,
    30_000
  );
  const metaJson = await metaRes.json().catch(() => null);
  if (!metaRes.ok || !metaJson?.ok || !metaJson?.result?.file_path) {
    throw new Error(metaJson?.description || "Failed to retrieve file metadata from Telegram.");
  }

  const fileSize = Number(metaJson.result.file_size || 0);
  if (fileSize > maxBytes) {
    const mb = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new Error(`File is too large (${(fileSize / (1024 * 1024)).toFixed(1)} MB). Maximum allowed size is ${mb} MB.`);
  }

  const filePath = String(metaJson.result.file_path);

  // Step 2: Download file into an isolated per-user, per-request temp directory
  const requestDir = path.join(
    os.tmpdir(),
    "pdf_extract_tmp",
    `u_${userId}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`
  );
  const tempFile = path.join(requestDir, "upload.pdf");

  try {
    const fileRes = await fetchTelegramWithTimeout(
      `${telegramBase}/file/bot${botToken}/${filePath}`,
      60_000
    );
    if (!fileRes.ok) {
      throw new Error(`Failed to download file from Telegram (HTTP ${fileRes.status}).`);
    }

    const arrayBuf = await fileRes.arrayBuffer();
    if (arrayBuf.byteLength > maxBytes) {
      const mb = (maxBytes / (1024 * 1024)).toFixed(0);
      throw new Error(`File exceeds maximum allowed size of ${mb} MB.`);
    }

    fs.mkdirSync(requestDir, { recursive: true });
    const buffer = Buffer.from(arrayBuf);
    if (!isValidPdfBuffer(buffer)) {
      throw new Error("Telegram returned a file that is not a valid PDF document.");
    }
    fs.writeFileSync(tempFile, buffer);

    // Read back from temp file to confirm write integrity, then delete immediately in finally
    return fs.readFileSync(tempFile);
  } finally {
    try {
      if (fs.existsSync(requestDir)) {
        fs.rmSync(requestDir, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup
    }
  }
}
