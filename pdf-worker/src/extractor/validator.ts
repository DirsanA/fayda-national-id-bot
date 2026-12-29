import type {
  AddressInformation,
  DocumentMetadata,
  ExtractedField,
  FieldCandidate,
  PageExtraction,
  PersonalInformation,
  QualityReport,
} from "@/lib/pdf-extractor/types";
import {
  ADDRESS_FIELD_DEFINITIONS,
  PERSONAL_FIELD_DEFINITIONS,
} from "@/lib/pdf-extractor/types";
import type { ExtractableFieldKey } from "./field-extractor";

/**
 * Detects whether extracted text contains English (Latin), Amharic (Ethiopic), or both.
 */
export function detectDocumentLanguages(pages: PageExtraction[]): string[] {
  const combined = pages.map((p) => p.text).join("\n");
  const hasEthiopic = /[\u1200-\u137F]/.test(combined);
  const hasLatin = /[A-Za-z]{2,}/.test(combined);

  const langs: string[] = [];
  if (hasLatin) langs.push("English");
  if (hasEthiopic) langs.push("Amharic");
  return langs.length > 0 ? langs : ["Unknown"];
}

function buildFieldFromCandidates(
  key: string,
  label: string,
  candidates: FieldCandidate[]
): ExtractedField {
  if (!candidates || candidates.length === 0) {
    return {
      key,
      label,
      status: "not_found",
      confidence: 0,
    };
  }

  // Group identical values (deduplicate while preserving first original representation)
  const uniqueMap = new Map<
    string,
    {
      original: string;
      pages: Set<number>;
      sourceTexts: Set<string>;
      sources: Set<"text" | "ocr">;
      bestConfidence: number;
      notes: Set<string>;
    }
  >();

  for (const c of candidates) {
    const existing = uniqueMap.get(c.normalizedValue);
    if (existing) {
      existing.pages.add(c.page);
      existing.sourceTexts.add(c.sourceText);
      existing.sources.add(c.source);
      existing.bestConfidence = Math.max(existing.bestConfidence, c.confidence);
      for (const n of c.notes || []) existing.notes.add(n);
    } else {
      uniqueMap.set(c.normalizedValue, {
        original: c.value,
        pages: new Set([c.page]),
        sourceTexts: new Set([c.sourceText]),
        sources: new Set([c.source]),
        bestConfidence: c.confidence,
        notes: new Set(c.notes || []),
      });
    }
  }

  const distinct = Array.from(uniqueMap.values());

  // Conflicting values detected: preserve ALL detected values and flag for review
  if (distinct.length > 1) {
    const allPages = new Set<number>();
    const allSources: string[] = [];
    const allNotes = new Set<string>(["Multiple conflicting values detected for this field"]);
    let maxConf = 0;

    for (const d of distinct) {
      for (const p of d.pages) allPages.add(p);
      for (const st of d.sourceTexts) allSources.push(st);
      for (const n of d.notes) allNotes.add(n);
      maxConf = Math.max(maxConf, d.bestConfidence);
    }

    return {
      key,
      label,
      values: distinct.map((d) => d.original),
      status: "conflicting_values",
      confidence: Number(Math.min(maxConf, 0.5).toFixed(2)),
      pages: Array.from(allPages).sort((a, b) => a - b),
      sourceTexts: Array.from(new Set(allSources)),
      notes: Array.from(allNotes),
    };
  }

  // Single unique value (possibly duplicated across pages)
  const single = distinct[0];
  const pages = Array.from(single.pages).sort((a, b) => a - b);
  const usedOcr = single.sources.has("ocr") && !single.sources.has("text");
  const notes = Array.from(single.notes);

  let status: ExtractedField["status"] = "high_confidence";
  if (usedOcr || single.bestConfidence < 0.78) {
    status = "needs_review";
  }

  return {
    key,
    label,
    value: single.original,
    status,
    confidence: Number(single.bestConfidence.toFixed(2)),
    page: pages[0],
    pages,
    source: usedOcr ? "ocr" : "text",
    sourceText: Array.from(single.sourceTexts)[0],
    notes: notes.length > 0 ? notes : undefined,
  };
}

/**
 * Normalizes candidates into structured personal_information, address,
 * and quality_report objects.
 */
export function validateAndBuildReport(
  candidates: Record<ExtractableFieldKey, FieldCandidate[]>,
  pages: PageExtraction[],
  metadata: DocumentMetadata,
  warnings: string[]
): {
  personal_information: PersonalInformation;
  address: AddressInformation;
  quality_report: QualityReport;
} {
  const detectedLanguages = detectDocumentLanguages(pages);
  metadata.detectedLanguages = detectedLanguages;

  const personal_information: PersonalInformation = {
    full_name: buildFieldFromCandidates("full_name", "Full Name", candidates.full_name),
    first_name: buildFieldFromCandidates("first_name", "First Name", candidates.first_name),
    middle_name: buildFieldFromCandidates("middle_name", "Middle Name", candidates.middle_name),
    surname: buildFieldFromCandidates("surname", "Surname", candidates.surname),
    date_of_birth: buildFieldFromCandidates("date_of_birth", "Date of Birth", candidates.date_of_birth),
    gender: buildFieldFromCandidates("gender", "Gender", candidates.gender),
    nationality: buildFieldFromCandidates("nationality", "Nationality", candidates.nationality),
    phone_number: buildFieldFromCandidates("phone_number", "Phone Number", candidates.phone_number),
    identification_number: buildFieldFromCandidates(
      "identification_number",
      "Identification Number",
      candidates.identification_number
    ),
  };

  const address: AddressInformation = {
    region: buildFieldFromCandidates("region", "Region", candidates.region),
    zone: buildFieldFromCandidates("zone", "Zone", candidates.zone),
    subcity: buildFieldFromCandidates("subcity", "Subcity", candidates.subcity),
    woreda: buildFieldFromCandidates("woreda", "Woreda", candidates.woreda),
    kebele: buildFieldFromCandidates("kebele", "Kebele", candidates.kebele),
    other_address: buildFieldFromCandidates("other_address", "Other Address", candidates.other_address),
  };

  let personalFound = 0;
  let addressFound = 0;
  let conflictingFields = 0;
  let needsReviewFields = 0;
  let missingFields = 0;
  const missingFieldNames: string[] = [];
  const reviewRequired: QualityReport["review_required_fields"] = [];

  for (const def of PERSONAL_FIELD_DEFINITIONS) {
    const f = personal_information[def.key];
    if (f.status === "not_found") {
      missingFields++;
      missingFieldNames.push(def.label);
    } else {
      personalFound++;
      if (f.status === "conflicting_values") {
        conflictingFields++;
        reviewRequired.push({
          key: f.key,
          label: f.label,
          status: f.status,
          reason: `Conflicting values found: ${(f.values || []).join(" | ")}`,
        });
      } else if (f.status === "needs_review") {
        needsReviewFields++;
        reviewRequired.push({
          key: f.key,
          label: f.label,
          status: f.status,
          reason: f.notes?.[0] || "Low extraction confidence; please verify manually",
        });
      }
    }
  }

  for (const def of ADDRESS_FIELD_DEFINITIONS) {
    const f = address[def.key];
    if (f.status === "not_found") {
      missingFields++;
      missingFieldNames.push(def.label);
    } else {
      addressFound++;
      if (f.status === "conflicting_values") {
        conflictingFields++;
        reviewRequired.push({
          key: f.key,
          label: f.label,
          status: f.status,
          reason: `Conflicting values found: ${(f.values || []).join(" | ")}`,
        });
      } else if (f.status === "needs_review") {
        needsReviewFields++;
        reviewRequired.push({
          key: f.key,
          label: f.label,
          status: f.status,
          reason: f.notes?.[0] || "Low extraction confidence; please verify manually",
        });
      }
    }
  }

  const quality_report: QualityReport = {
    total_fields_found: personalFound + addressFound,
    personal_fields_found: personalFound,
    address_fields_found: addressFound,
    conflicting_fields: conflictingFields,
    needs_review_fields: needsReviewFields,
    missing_fields: missingFields,
    missing_field_names: missingFieldNames,
    review_required_fields: reviewRequired,
    document_language: detectedLanguages.join(" & "),
    pages_processed: metadata.pagesProcessed,
    ocr_pages_count: metadata.ocrPages.length,
    warnings,
  };

  return { personal_information, address, quality_report };
}
