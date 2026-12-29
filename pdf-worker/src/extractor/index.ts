import type {
  AddressInformation,
  DocumentMetadata,
  PdfExtractionResult,
  PersonalInformation,
  QualityReport,
} from "@/lib/pdf-extractor/types";
import { processPdfBuffer, type PdfProcessOptions } from "./pdf-processor";
import { extractFieldCandidates } from "./field-extractor";
import { validateAndBuildReport } from "./validator";

export type { PdfExtractionResult, PdfProcessOptions };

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

  options.onProgress?.("validating");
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
