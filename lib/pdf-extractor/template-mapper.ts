import type { EthiopianIdData } from "../../types/id-card";
import type { DemoCardData, DemoCardField } from "./demo-card-data";
import { QR_CODE_PLACEHOLDER } from "../qr/generator";

const ETHIOPIC_RE = /[\u1200-\u137F]/;

/**
 * Safely splits a bilingual value (e.g. "ዮሰፍ ለቺሳ ናጋሳ / Yosef Lechisa Negasa")
 * into separate Amharic and English strings without inventing missing halves.
 */
function splitBilingual(field: DemoCardField): { amharic: string; english: string } {
  if (!field || field.status === "not_found" || field.displayValue === "Not found") {
    return { amharic: "", english: "" };
  }

  const raw = field.displayValue.trim();
  // Split on " / " or " | " (conflict display should be confirmed before mapping)
  const parts = raw
    .split(/\s+\/\s+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length >= 2) {
    const amh = parts.find((p) => ETHIOPIC_RE.test(p)) || "";
    const eng = parts.find((p) => !ETHIOPIC_RE.test(p)) || "";
    return {
      amharic: amh || (ETHIOPIC_RE.test(parts[0]) ? parts[0] : ""),
      english: eng || (!ETHIOPIC_RE.test(parts[1]) ? parts[1] : ""),
    };
  }

  if (ETHIOPIC_RE.test(raw)) {
    return { amharic: raw, english: "" };
  }
  return { amharic: "", english: raw };
}

/**
 * Safely maps a Date of Birth field into Eth / Greg slots without altering meaning
 * or assuming a calendar system when only one ambiguous date is present.
 */
function splitDualDate(field: DemoCardField): { eth: string; greg: string } {
  if (!field || field.status === "not_found" || field.displayValue === "Not found") {
    return { eth: "", greg: "" };
  }

  const raw = field.displayValue.trim();
  const parts = raw
    .split(/\s+\/\s+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length >= 2) {
    // Check explicit markers first (EC / ዓ.ም vs GC / እ.ኤ.አ)
    const explicitEth = parts.find((p) => /\b(e\.?c\.?)\b|ዓ\.ም/i.test(p));
    const explicitGreg = parts.find((p) => /\b(g\.?c\.?)\b|እ\.ኤ\.አ/i.test(p));
    if (explicitEth || explicitGreg) {
      return {
        eth: explicitEth || "",
        greg: explicitGreg || "",
      };
    }

    // Standard Fayda dual-date order: top line = Ethiopian (DD/MM/YYYY), bottom = Gregorian (YYYY/MM/DD)
    const isFirstDmy = /^\d{1,2}[-\/]\d{1,2}[-\/]\d{4}$/.test(parts[0]);
    const isSecondYmd = /^\d{4}[-\/]\d{1,2}[-\/]\d{1,2}$/.test(parts[1]);
    if (isFirstDmy && isSecondYmd) {
      return { eth: parts[0], greg: parts[1] };
    }
    return { eth: parts[0], greg: parts[1] };
  }

  // Single date: place into the explicitly marked slot, or preserve in both slots safely? No — never duplicate/invent.
  if (/\b(g\.?c\.?)\b|እ\.ኤ\.አ/i.test(raw)) {
    return { eth: "", greg: raw };
  }
  if (/\b(e\.?c\.?)\b|ዓ\.ም/i.test(raw)) {
    return { eth: raw, greg: "" };
  }
  // Single YYYY/MM/DD or YYYY/Mon/DD token: distinguish Ethiopian-era year (e.g. 2019/04/15) from Gregorian (e.g. 2026/Dec/24)
  if (/^\d{4}\/[A-Za-z]{3}\/\d{1,2}$/.test(raw)) {
    return { eth: "", greg: raw };
  }
  if (/^\d{4}[-\/]\d{1,2}[-\/]\d{1,2}$/.test(raw)) {
    const yr = Number.parseInt(raw.slice(0, 4), 10);
    if (yr <= new Date().getFullYear() - 4) {
      return { eth: raw, greg: "" };
    }
    return { eth: "", greg: raw };
  }
  return { eth: raw, greg: "" };
}

function formatFanDisplay(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 16) {
    return `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8, 12)} ${digits.slice(12, 16)}`;
  }
  return raw === "Not found" ? "" : raw.trim();
}

function formatFinDisplay(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 12) {
    return `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8, 12)}`;
  }
  return raw === "Not found" ? "" : raw.trim();
}

function bufferToPngDataUrl(buf?: Buffer): string {
  if (!buf || buf.length === 0) return "";
  return `data:image/png;base64,${buf.toString("base64")}`;
}

function safeFieldText(field: DemoCardField): string {
  if (!field || field.status === "not_found" || field.displayValue === "Not found") {
    return "";
  }
  return field.displayValue.trim();
}

/**
 * Dedicated mapping layer connecting extracted (and user-confirmed/corrected) DemoCardData
 * directly to the existing EthiopianIdData format consumed by lib/telegram/card-renderer.ts.
 *
 * - Never invents missing information.
 * - Preserves original extracted values verbatim.
 * - Converts the extracted photo into a data URL. The QR slot is represented by
 *   a placeholder and is replaced by a newly generated QR during rendering.
 */
export function mapDemoCardToEthiopianIdData(demo: DemoCardData): EthiopianIdData {
  const name = splitBilingual(demo.full_name);
  const dob = splitDualDate(demo.date_of_birth);
  const expiry = splitDualDate(demo.date_of_expiry);
  const issue = splitDualDate(demo.date_of_issue);
  const sex = splitBilingual(demo.gender);
  const nationality = splitBilingual(demo.nationality);
  const region = splitBilingual(demo.region);
  const subcity = splitBilingual(demo.subcity.status !== "not_found" ? demo.subcity : demo.zone);
  const woreda = splitBilingual(demo.woreda);

  const fanRaw = safeFieldText(demo.identification_number);
  const finRaw = safeFieldText(demo.fin_number);

  return {
    fullNameAmharic: name.amharic,
    fullNameEnglish: name.english,
    dateOfBirthEth: dob.eth,
    dateOfBirthGreg: dob.greg,
    sexAmharic: sex.amharic,
    sexEnglish: sex.english,
    dateOfExpiryEth: expiry.eth,
    dateOfExpiryGreg: expiry.greg,
    dateOfIssueEth: issue.eth,
    dateOfIssueGreg: issue.greg,

    fanNumber: formatFanDisplay(fanRaw),
    finNumber: formatFinDisplay(finRaw),
    serialNumber: "",

    phoneNumber: safeFieldText(demo.phone_number),
    nationalityAmharic: nationality.amharic,
    nationalityEnglish: nationality.english,
    regionAmharic: region.amharic,
    regionEnglish: region.english,
    subcityAmharic: subcity.amharic,
    subcityEnglish: subcity.english,
    woredaAmharic: woreda.amharic,
    woredaEnglish: woreda.english,

    photoUrl: bufferToPngDataUrl(demo.photoBuffer),
    // Reserve the QR slot. The renderer replaces this placeholder with a new
    // application-generated QR; uploaded PDF QR bytes are never reused.
    qrCodeUrl: QR_CODE_PLACEHOLDER,
  };
}
