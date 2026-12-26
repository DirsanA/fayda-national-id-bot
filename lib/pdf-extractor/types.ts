export type FieldStatus =
  | "high_confidence"
  | "needs_review"
  | "conflicting_values"
  | "not_found";

export type ExtractionSource = "text" | "ocr";

export interface FieldCandidate {
  value: string;
  normalizedValue: string;
  page: number;
  sourceText: string;
  source: ExtractionSource;
  labelMatched?: string;
  confidence: number; // 0.0 - 1.0 extraction heuristic (NOT proof of authenticity)
  notes?: string[];
}

export interface ExtractedField {
  key: string;
  label: string;
  value?: string;
  values?: string[];
  status: FieldStatus;
  confidence: number; // 0.0 - 1.0
  page?: number;
  pages?: number[];
  source?: ExtractionSource;
  sourceText?: string;
  sourceTexts?: string[];
  notes?: string[];
}

export interface PositionedTextItem {
  text: string;
  x: number;
  y: number; // PDF coordinate space (higher Y = closer to top of page)
  width: number;
  height: number;
  fontSize: number;
}

export interface PageExtraction {
  pageNumber: number;
  pageWidth?: number;
  pageHeight?: number;
  text: string;
  lines: string[];
  items?: PositionedTextItem[];
  source: ExtractionSource;
  usedOcr: boolean;
  ocrWarning?: string;
}

export interface DocumentMetadata {
  fileName?: string;
  fileSizeBytes?: number;
  pageCount: number;
  pagesProcessed: number;
  isEncrypted: boolean;
  title?: string;
  author?: string;
  subject?: string;
  creator?: string;
  producer?: string;
  creationDate?: string;
  modificationDate?: string;
  detectedLanguages: string[];
  ocrPages: number[];
}

export interface QualityReport {
  total_fields_found: number;
  personal_fields_found: number;
  address_fields_found: number;
  conflicting_fields: number;
  needs_review_fields: number;
  missing_fields: number;
  missing_field_names: string[];
  review_required_fields: Array<{
    key: string;
    label: string;
    status: FieldStatus;
    reason: string;
  }>;
  document_language: string;
  pages_processed: number;
  ocr_pages_count: number;
  warnings: string[];
}

export interface PersonalInformation {
  full_name: ExtractedField;
  first_name: ExtractedField;
  middle_name: ExtractedField;
  surname: ExtractedField;
  date_of_birth: ExtractedField;
  gender: ExtractedField;
  nationality: ExtractedField;
  phone_number: ExtractedField;
  identification_number: ExtractedField;
}

export interface AddressInformation {
  region: ExtractedField;
  zone: ExtractedField;
  subcity: ExtractedField;
  woreda: ExtractedField;
  kebele: ExtractedField;
  other_address: ExtractedField;
}

export interface ExtractedMediaSummary {
  photo_extracted: boolean;
  qr_extracted: boolean;
}

export interface PdfExtractionResult {
  success: boolean;
  error?: {
    code:
      | "INVALID_FILE"
      | "FILE_TOO_LARGE"
      | "ENCRYPTED_PDF"
      | "CORRUPTED_PDF"
      | "EMPTY_PDF"
      | "UNSUPPORTED_PDF"
      | "PROCESSING_ERROR";
    message: string;
  };
  personal_information: PersonalInformation;
  address: AddressInformation;
  fin_number?: {
    value: string;
    source: "text" | "qr" | "ocr";
  };
  date_of_expiry?: {
    eth?: string;
    greg?: string;
    raw: string;
    source: "text" | "ocr";
  };
  date_of_issue?: {
    eth?: string;
    greg?: string;
    raw: string;
    source: "text" | "ocr";
  };
  qr_data?: {
    fan?: string;
    fin?: string;
    serialNumber?: string;
    fullName?: string;
    dateOfBirth?: string;
    phoneNumber?: string;
    rawText?: string;
  };
  extracted_media_summary?: ExtractedMediaSummary;
  media_buffers?: {
    photo?: Buffer;
    qr?: Buffer;
  };
  document_metadata: DocumentMetadata;
  quality_report: QualityReport;
}

export const PERSONAL_FIELD_DEFINITIONS: ReadonlyArray<{
  key: keyof PersonalInformation;
  label: string;
}> = [
  { key: "full_name", label: "Full Name" },
  { key: "first_name", label: "First Name" },
  { key: "middle_name", label: "Middle Name" },
  { key: "surname", label: "Surname" },
  { key: "date_of_birth", label: "Date of Birth" },
  { key: "gender", label: "Gender" },
  { key: "nationality", label: "Nationality" },
  { key: "phone_number", label: "Phone Number" },
  { key: "identification_number", label: "Identification Number" },
];

export const ADDRESS_FIELD_DEFINITIONS: ReadonlyArray<{
  key: keyof AddressInformation;
  label: string;
}> = [
  { key: "region", label: "Region" },
  { key: "zone", label: "Zone" },
  { key: "subcity", label: "Subcity" },
  { key: "woreda", label: "Woreda" },
  { key: "kebele", label: "Kebele" },
  { key: "other_address", label: "Other Address" },
];

export const DEFAULT_MAX_PDF_BYTES = 15 * 1024 * 1024; // 15 MB
export const DEFAULT_MAX_PDF_PAGES = 20;
export const DEFAULT_OCR_MAX_PAGES = 10;
export const DEFAULT_MIN_TEXT_CHARS_FOR_NON_SCANNED = 25;
