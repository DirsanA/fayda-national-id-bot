import type { ExtractedField, FieldStatus, PdfExtractionResult } from "./types";

export type DemoCardFieldKey =
  | "full_name"
  | "date_of_birth"
  | "date_of_expiry"
  | "date_of_issue"
  | "gender"
  | "nationality"
  | "identification_number"
  | "fin_number"
  | "phone_number"
  | "region"
  | "zone"
  | "subcity"
  | "woreda"
  | "kebele"
  | "other_address";

export interface DemoCardField {
  key: DemoCardFieldKey;
  label: string;
  displayValue: string;
  status: FieldStatus | "user_corrected";
  sourceNote?: string;
}

export interface DemoCardData {
  // Personal Information
  full_name: DemoCardField;
  date_of_birth: DemoCardField;
  date_of_expiry: DemoCardField;
  date_of_issue: DemoCardField;
  gender: DemoCardField;
  nationality: DemoCardField;
  identification_number: DemoCardField;
  fin_number: DemoCardField;
  phone_number: DemoCardField;
  // Address Information
  region: DemoCardField;
  zone: DemoCardField;
  subcity: DemoCardField;
  woreda: DemoCardField;
  kebele: DemoCardField;
  other_address: DemoCardField;
  // Metadata & Quality Summary
  documentLanguage: string;
  pagesProcessed: number;
  ocrPagesCount: number;
  totalFieldsFound: number;
  conflictingCount: number;
  needsReviewCount: number;
  missingCount: number;
  warnings: string[];
  hasPhoto: boolean;
  hasQr: boolean;
  // Ephemeral portrait buffer (never persisted to JSON disk store)
  photoBuffer?: Buffer;
  generatedAtIso: string;
}

export const EDITABLE_DEMO_FIELDS: ReadonlyArray<{ key: DemoCardFieldKey; label: string }> = [
  { key: "full_name", label: "Full Name" },
  { key: "date_of_birth", label: "Date of Birth" },
  { key: "date_of_expiry", label: "Date of Expiry" },
  { key: "date_of_issue", label: "Date of Issue" },
  { key: "gender", label: "Gender" },
  { key: "nationality", label: "Nationality" },
  { key: "identification_number", label: "ID / FCN / FAN" },
  { key: "fin_number", label: "FIN Number" },
  { key: "phone_number", label: "Phone Number" },
  { key: "region", label: "Region" },
  { key: "zone", label: "Zone" },
  { key: "subcity", label: "Subcity" },
  { key: "woreda", label: "Woreda" },
  { key: "kebele", label: "Kebele" },
  { key: "other_address", label: "Other Address" },
];

function fieldToDemo(field: ExtractedField, overrideLabel?: string): DemoCardField {
  const label = overrideLabel || field.label;

  if (field.status === "not_found") {
    return { key: field.key as DemoCardFieldKey, label, displayValue: "Not found", status: "not_found" };
  }

  if (field.status === "conflicting_values" && field.values && field.values.length > 0) {
    return {
      key: field.key as DemoCardFieldKey,
      label,
      displayValue: field.values.join(" | "),
      status: "conflicting_values",
      sourceNote: field.pages?.length ? `pp.${field.pages.join(",")}` : undefined,
    };
  }

  const tags: string[] = [];
  if (field.source === "ocr") tags.push("OCR");
  if (field.pages?.length) {
    tags.push(field.pages.length === 1 ? `p.${field.pages[0]}` : `pp.${field.pages.join(",")}`);
  }

  return {
    key: field.key as DemoCardFieldKey,
    label,
    displayValue: field.value || "Not found",
    status: field.status,
    sourceNote: tags.length > 0 ? tags.join(", ") : undefined,
  };
}

/**
 * Cleanly maps a PdfExtractionResult into a DemoCardData object without mutating
 * or silently choosing between conflicting values.
 */
export function mapExtractionToDemoCard(result: PdfExtractionResult): DemoCardData {
  const p = result.personal_information;
  const a = result.address;
  const q = result.quality_report;

  const finField: DemoCardField = result.fin_number
    ? {
        key: "fin_number",
        label: "FIN Number",
        displayValue: result.fin_number.value,
        status: result.fin_number.source === "ocr" ? "needs_review" : "high_confidence",
        sourceNote: result.fin_number.source.toUpperCase(),
      }
    : {
        key: "fin_number",
        label: "FIN Number",
        displayValue: "Not found",
        status: "not_found",
      };

  const expiryField: DemoCardField = result.date_of_expiry
    ? {
        key: "date_of_expiry",
        label: "Date of Expiry",
        displayValue: result.date_of_expiry.raw,
        status: result.date_of_expiry.source === "ocr" ? "needs_review" : "high_confidence",
        sourceNote: result.date_of_expiry.source.toUpperCase(),
      }
    : {
        key: "date_of_expiry",
        label: "Date of Expiry",
        displayValue: "Not found",
        status: "not_found",
      };

  const issueField: DemoCardField = result.date_of_issue
    ? {
        key: "date_of_issue",
        label: "Date of Issue",
        displayValue: result.date_of_issue.raw,
        status: result.date_of_issue.source === "ocr" ? "needs_review" : "high_confidence",
        sourceNote: result.date_of_issue.source.toUpperCase(),
      }
    : {
        key: "date_of_issue",
        label: "Date of Issue",
        displayValue: "Not found",
        status: "not_found",
      };

  const photoBuffer = result.media_buffers?.photo;

  const warnings: string[] = [...q.warnings];
  const dobCalendarNote = p.date_of_birth.notes?.find((n) => /calendar/i.test(n));
  if (dobCalendarNote) {
    warnings.push(`DOB: ${dobCalendarNote}`);
  }

  return {
    full_name: fieldToDemo(p.full_name, "Full Name"),
    date_of_birth: fieldToDemo(p.date_of_birth, "Date of Birth"),
    date_of_expiry: expiryField,
    date_of_issue: issueField,
    gender: fieldToDemo(p.gender, "Gender"),
    nationality: fieldToDemo(p.nationality, "Nationality"),
    identification_number: fieldToDemo(p.identification_number, "ID / FCN / FAN"),
    fin_number: finField,
    phone_number: fieldToDemo(p.phone_number, "Phone Number"),
    region: fieldToDemo(a.region, "Region"),
    zone: fieldToDemo(a.zone, "Zone"),
    subcity: fieldToDemo(a.subcity, "Subcity"),
    woreda: fieldToDemo(a.woreda, "Woreda"),
    kebele: fieldToDemo(a.kebele, "Kebele"),
    other_address: fieldToDemo(a.other_address, "Other Address"),
    documentLanguage: q.document_language,
    pagesProcessed: q.pages_processed,
    ocrPagesCount: q.ocr_pages_count,
    totalFieldsFound:
      q.total_fields_found +
      (result.fin_number ? 1 : 0) +
      (result.date_of_expiry ? 1 : 0) +
      (result.date_of_issue ? 1 : 0),
    conflictingCount: q.conflicting_fields,
    needsReviewCount: q.needs_review_fields,
    missingCount: q.missing_fields,
    warnings,
    hasPhoto: Boolean(photoBuffer),
    // The QR is generated during rendering; no QR bytes from the uploaded PDF
    // are retained in the extracted data.
    hasQr: true,
    photoBuffer,
    generatedAtIso: new Date().toISOString(),
  };
}

/**
 * Strips Buffer properties so DemoCardData can be safely persisted in JSON session storage.
 */
export function stripDemoCardBuffers(data: DemoCardData): DemoCardData {
  return {
    ...data,
    photoBuffer: undefined,
  };
}

/**
 * Returns the list of fields that currently have conflicting values.
 */
export function getConflictingDemoFields(data: DemoCardData): DemoCardField[] {
  return EDITABLE_DEMO_FIELDS.map((def) => data[def.key]).filter(
    (f) => f.status === "conflicting_values"
  );
}

/**
 * Applies a user-supplied correction to a single field and recalculates summary counts.
 */
export function applyDemoCardCorrection(
  data: DemoCardData,
  key: DemoCardFieldKey,
  newValue: string
): DemoCardData {
  const cleaned = newValue.trim();
  const existing = data[key];
  const updated: DemoCardData = {
    ...data,
    [key]: {
      ...existing,
      displayValue: cleaned || "Not found",
      status: cleaned ? "user_corrected" : "not_found",
      sourceNote: cleaned ? "Edited by user" : undefined,
    },
  };

  let found = 0;
  let conflicts = 0;
  let review = 0;
  let missing = 0;
  for (const def of EDITABLE_DEMO_FIELDS) {
    const f = updated[def.key];
    if (f.status === "not_found") missing++;
    else {
      found++;
      if (f.status === "conflicting_values") conflicts++;
      else if (f.status === "needs_review") review++;
    }
  }

  updated.totalFieldsFound = found;
  updated.conflictingCount = conflicts;
  updated.needsReviewCount = review;
  updated.missingCount = missing;
  return updated;
}
