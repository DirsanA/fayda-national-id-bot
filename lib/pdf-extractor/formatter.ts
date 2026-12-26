import type { ExtractedField, PdfExtractionResult } from "./types";
import {
  ADDRESS_FIELD_DEFINITIONS,
  PERSONAL_FIELD_DEFINITIONS,
} from "./types";

const TELEGRAM_SAFE_MAX_LENGTH = 3800; // Margin below Telegram's 4096-char limit

function statusBadge(field: ExtractedField): string {
  switch (field.status) {
    case "high_confidence":
      return "";
    case "needs_review":
      return " [Needs review]";
    case "conflicting_values":
      return " [CONFLICT]";
    default:
      return "";
  }
}

function formatFieldLine(field: ExtractedField): string | null {
  if (field.status === "not_found") return null;

  const pageRef =
    field.pages && field.pages.length > 0
      ? field.pages.length === 1
        ? ` (p.${field.pages[0]})`
        : ` (pp.${field.pages.join(",")})`
      : "";

  if (field.status === "conflicting_values" && field.values) {
    return `${field.label}: ${field.values.join(" | ")}${statusBadge(field)}${pageRef}`;
  }

  const srcTag = field.source === "ocr" ? " [OCR]" : "";
  return `${field.label}: ${field.value ?? ""}${srcTag}${statusBadge(field)}${pageRef}`;
}

/**
 * Formats a PdfExtractionResult into a clean, professional plain-text Telegram report.
 * Plain text avoids Markdown parsing failures with Amharic text, underscores, or brackets.
 */
export function formatTelegramReport(result: PdfExtractionResult): string {
  if (!result.success && result.error) {
    return [
      "📄 PDF ANALYSIS FAILED",
      "",
      "━━━━━━━━━━━━━━━━━━",
      "",
      `Reason: ${result.error.message}`,
      "",
      "Please verify the file and try uploading a valid PDF again.",
      "",
      "━━━━━━━━━━━━━━━━━━",
      "No ID has been generated.",
    ].join("\n");
  }

  const lines: string[] = [];
  lines.push("📄 PDF ANALYSIS COMPLETE");
  lines.push("");
  lines.push("━━━━━━━━━━━━━━━━━━");
  lines.push("");

  // Personal Information
  lines.push("👤 PERSONAL INFORMATION");
  lines.push("");
  const personalLines: string[] = [];
  for (const def of PERSONAL_FIELD_DEFINITIONS) {
    const line = formatFieldLine(result.personal_information[def.key]);
    if (line) personalLines.push(line);
  }
  if (personalLines.length > 0) {
    lines.push(...personalLines);
  } else {
    lines.push("No personal information fields detected.");
  }

  if (result.fin_number) {
    lines.push(`FIN Number: ${result.fin_number.value} [${result.fin_number.source.toUpperCase()}]`);
  }

  if (result.date_of_expiry) {
    lines.push(`Date of Expiry: ${result.date_of_expiry.raw} [${result.date_of_expiry.source.toUpperCase()}]`);
  }

  if (result.date_of_issue) {
    lines.push(`Date of Issue: ${result.date_of_issue.raw} [${result.date_of_issue.source.toUpperCase()}]`);
  }

  if (result.qr_data) {
    const qrParts: string[] = [];
    if (result.qr_data.fan) qrParts.push(`FAN: ${result.qr_data.fan}`);
    if (result.qr_data.fin) qrParts.push(`FIN: ${result.qr_data.fin}`);
    if (result.qr_data.serialNumber) qrParts.push(`SN: ${result.qr_data.serialNumber}`);
    if (result.qr_data.fullName) qrParts.push(`Name: ${result.qr_data.fullName}`);
    if (result.qr_data.dateOfBirth) qrParts.push(`DOB: ${result.qr_data.dateOfBirth}`);
    if (result.qr_data.phoneNumber) qrParts.push(`Phone: ${result.qr_data.phoneNumber}`);
    if (qrParts.length > 0) {
      lines.push("");
      lines.push("🔎 QR DECODED DATA");
      lines.push("");
      lines.push(...qrParts);
    }
  }

  if (result.extracted_media_summary) {
    const m = result.extracted_media_summary;
    const items: string[] = [];
    if (m.photo_extracted) items.push("Photo");
    if (m.qr_extracted) items.push("QR Code");
    if (items.length > 0) {
      lines.push("");
      lines.push("🖼️ EXTRACTED IMAGES");
      lines.push("");
      lines.push(items.join(", "));
    }
  }

  lines.push("");
  // Address Information
  lines.push("📍 ADDRESS INFORMATION");
  lines.push("");
  const addressLines: string[] = [];
  for (const def of ADDRESS_FIELD_DEFINITIONS) {
    const line = formatFieldLine(result.address[def.key]);
    if (line) addressLines.push(line);
  }
  if (addressLines.length > 0) {
    lines.push(...addressLines);
  } else {
    lines.push("No address fields detected.");
  }

  lines.push("");
  lines.push("━━━━━━━━━━━━━━━━━━");
  lines.push("");

  // Extraction Quality
  const q = result.quality_report;
  lines.push("📊 EXTRACTION QUALITY");
  lines.push("");
  lines.push(`Personal Fields Found: ${q.personal_fields_found}`);
  lines.push(`Address Fields Found: ${q.address_fields_found}`);
  lines.push(`Conflicting Fields: ${q.conflicting_fields}`);
  lines.push(`Needs Review: ${q.needs_review_fields}`);
  lines.push(`Missing Fields: ${q.missing_fields}`);
  lines.push(`Document Language: ${q.document_language}`);
  lines.push(
    `Pages Processed: ${q.pages_processed}${q.ocr_pages_count > 0 ? ` (${q.ocr_pages_count} via OCR)` : ""}`
  );

  // Ambiguity note if DOB present without explicit calendar marker
  const dob = result.personal_information.date_of_birth;
  const dobCalendarNote = dob.notes?.find((n) => /calendar/i.test(n));

  // Review Required section
  if (q.review_required_fields.length > 0 || dobCalendarNote || q.warnings.length > 0) {
    lines.push("");
    lines.push("⚠️ REVIEW REQUIRED");
    lines.push("");
    for (const item of q.review_required_fields) {
      lines.push(`• ${item.label}: ${item.reason}`);
    }
    if (
      dobCalendarNote &&
      !q.review_required_fields.some((r) => r.key === "date_of_birth")
    ) {
      lines.push(`• Date of Birth: ${dobCalendarNote}`);
    }
    for (const w of q.warnings) {
      lines.push(`• Notice: ${w}`);
    }
  }

  lines.push("");
  lines.push("━━━━━━━━━━━━━━━━━━");
  lines.push("");
  lines.push("✅ PDF EXTRACTION COMPLETED");
  lines.push("");
  lines.push("Note: Confidence statuses are extraction heuristics, not proof of document authenticity.");
  lines.push("No ID has been generated.");

  return lines.join("\n");
}

/**
 * Splits a formatted report into safe chunks below Telegram's message length limit.
 */
export function splitReportForTelegram(
  report: string,
  maxLength = TELEGRAM_SAFE_MAX_LENGTH
): string[] {
  if (report.length <= maxLength) return [report];

  const chunks: string[] = [];
  const lines = report.split("\n");
  let current = "";

  for (const line of lines) {
    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length <= maxLength) {
      current = candidate;
    } else {
      if (current.length > 0) {
        chunks.push(current);
      }
      if (line.length > maxLength) {
        // Hard split unusually long single line
        for (let i = 0; i < line.length; i += maxLength) {
          chunks.push(line.slice(i, i + maxLength));
        }
        current = "";
      } else {
        current = line;
      }
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}
