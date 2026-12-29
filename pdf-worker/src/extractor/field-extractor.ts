import type {
  AddressInformation,
  FieldCandidate,
  PageExtraction,
  PersonalInformation,
  PositionedTextItem,
} from "@/lib/pdf-extractor/types";

export type ExtractableFieldKey =
  | keyof PersonalInformation
  | keyof AddressInformation;

interface FieldRule {
  key: ExtractableFieldKey;
  labels: string[]; // Lowercase English or Amharic label phrases
}

/**
 * Ordered label dictionary mapping English and Amharic variants to normalized keys.
 * Longer/more specific labels are checked before shorter ones to prevent false matches.
 */
const FIELD_RULES: ReadonlyArray<FieldRule> = [
  {
    key: "full_name",
    labels: [
      "first, middle, surname",
      "first middle surname",
      "full name",
      "complete name",
      "applicant name",
      "holder name",
      "name in full",
      "ሙሉ ስም",
      "ስም እና የአባት ስም",
      "የአመልካች ስም",
    ],
  },
  {
    key: "first_name",
    labels: [
      "first name",
      "given name",
      "forename",
      "መጠሪያ ስም",
      "የመጀመሪያ ስም",
      "የራስ ስም",
    ],
  },
  {
    key: "middle_name",
    labels: [
      "middle name",
      "father's name",
      "fathers name",
      "father name",
      "patronymic",
      "የአባት ስም",
      "አባት ስም",
    ],
  },
  {
    key: "surname",
    labels: [
      "surname",
      "last name",
      "family name",
      "grandfather's name",
      "grandfathers name",
      "grandfather name",
      "የአያት ስም",
      "አያት ስም",
      "የቤተሰብ ስም",
    ],
  },
  {
    key: "date_of_birth",
    labels: [
      "date of birth",
      "birth date",
      "birthdate",
      "dob",
      "d.o.b",
      "born on",
      "የትውልድ ቀን",
      "የተወለዱበት ቀን",
      "የትውልድ ዘመን",
      "ትውልድ ቀን",
      "የልደት ቀን",
    ],
  },
  {
    key: "gender",
    labels: [
      "gender",
      "sex",
      "ፆታ",
      "ጾታ",
    ],
  },
  {
    key: "nationality",
    labels: [
      "nationality",
      "citizenship",
      "citizen of",
      "ዜግነት",
    ],
  },
  {
    key: "phone_number",
    labels: [
      "phone number",
      "mobile number",
      "telephone number",
      "contact number",
      "phone no",
      "mobile no",
      "tel no",
      "telephone",
      "phone",
      "mobile",
      "cell",
      "tel",
      "ስልክ ቁጥር",
      "የስልክ ቁጥር",
      "ሞባይል ቁጥር",
      "ሞባይል",
      "ስልክ",
    ],
  },
  {
    key: "identification_number",
    labels: [
      "identification number",
      "national id number",
      "national id no",
      "national id",
      "id number",
      "id no",
      "fcn",
      "fin",
      "fan",
      "tin number",
      "tin no",
      "passport number",
      "passport no",
      "license number",
      "licence number",
      "የመታወቂያ ቁጥር",
      "መታወቂያ ቁጥር",
      "ፋይዳ ቁጥር",
      "ፓስፖርት ቁጥር",
    ],
  },
  {
    key: "region",
    labels: [
      "region",
      "regional state",
      "ክልል",
    ],
  },
  {
    key: "subcity",
    labels: [
      "subcity / zone",
      "subcity/zone",
      "sub-city / zone",
      "sub city / zone",
      "subcity",
      "sub-city",
      "sub city",
      "ክፍለ ከተማ / ዞን",
      "ክፍለ ከተማ",
      "ክ/ከተማ",
      "ክ.ከተማ",
    ],
  },
  {
    key: "zone",
    labels: [
      "zone",
      "ዞን",
    ],
  },
  {
    key: "woreda",
    labels: [
      "woreda",
      "wereda",
      "district",
      "ወረዳ",
    ],
  },
  {
    key: "kebele",
    labels: [
      "kebele",
      "ቀበሌ",
    ],
  },
  {
    key: "other_address",
    labels: [
      "residential address",
      "street address",
      "current address",
      "permanent address",
      "mailing address",
      "address",
      "house number",
      "house no",
      "p.o. box",
      "po box",
      "city",
      "town",
      "አድራሻ",
      "የመኖሪያ አድራሻ",
      "የቤት ቁጥር",
      "ቤት ቁጥር",
      "ከተማ",
      "ፖ.ሳ.ቁ",
    ],
  },
];

// Flat list sorted by label length descending so specific labels match first.
const SORTED_LABELS: Array<{ key: ExtractableFieldKey; label: string }> = FIELD_RULES.flatMap(
  (rule) => rule.labels.map((label) => ({ key: rule.key, label }))
).sort((a, b) => b.label.length - a.label.length);

// Noise patterns for headers, footers, disclaimers, cut marks, legal prose, etc.
const NOISE_LINE_PATTERNS: RegExp[] = [
  /^page\s+\d+(\s*(of|\/)\s*\d+)?$/i,
  /^ገጽ\s*\d+(\s*ከ\s*\d+)?$/,
  /^\d+\s*\/\s*\d+$/,
  /^(disclaimer|legal notice|terms and conditions|confidential|privacy notice|all rights reserved)/i,
  /^(ማሳሰቢያ|እዚህ\s*ይቁረጡ|እዚህ|ይቁረጡ)/,
  /^(demographic data|የስነ\s*ሕዝብ\s*መረጃ)/i,
  /^(ethiopian digital id card|የኢትዮጵያ\s*ዲጂታል\s*መታወቂያ\s*ካርድ)/i,
  /^(fayda digital copy)/i,
  /^(date of issue|date of expiry)/i,
  /fayda_lock_v\d+/i,
  /id\.gov\.et|info@id\.et|id\.et\/law/i,
  /ወሎሰፈር|የኢትዮ-?ቻይና|ብሔራዊ\s*መታወቂያ\s*ፕሮግራም/,
  /^(note|important notice|warning|notice):?\s*(this document|any unauthorized|for official use|computer generated|electronically generated)/i,
  /this document is (electronically|computer)\s+generated/i,
  /unauthorized (use|copying|alteration|duplication|reproduction)/i,
  /for official use only/i,
  /for your personal use only/i,
  /ለእርስዎ\s*አገልግሎት\s*ብቻ/,
  /all rights reserved/i,
  /powered by\s+/i,
  /as per the ethiopian digital id proclamation/i,
  /residents\/services providers can scan/i,
  /personal data fields such as nationality/i,
  /background-check has not been conducted/i,
  /በተመለከተ|በተመዝጋቢው|የተሞሉ\s*ናቸው|ማረጋገጫ\s*የላቸውም|መግለጫ|አዋጅ\s*መሠረት|ማጭበርበር|መጠበቅ|ይችላሉ|ናቸው።/,
  /https?:\/\/\S+/i,
  /^www\.\S+$/i,
  /^[-_=*•·━─]{4,}$/,
  /^(ref|reference|doc|document|serial|receipt|invoice|print|tracking|transaction|order)\s*(no\.?|number|id|#)\s*[:፡\-]/i,
  /^(printed on|generated on|downloaded on|export date|print date)\s*[:፡\-]/i,
];

// Known anti-scraping decoy tokens embedded in FAYDA_LOCK_V1 hidden text layer
const FAYDA_DECOY_VALUES = new Set([
  "0000111122223333",
  "000011112222",
  "0911223344",
  "abebe kebede tesfaye",
  "አበበ ከበደ ተስፋዬ",
  "12/05/1988",
  "1995/09/12",
  "fayda_lock_v1",
]);

const UNRELATED_NUMBER_LABELS =
  /\b(page|ref|reference|doc|document|serial|receipt|invoice|tracking|transaction|order|code|batch|version|ver|copy|fax)\b/i;

function isNoiseLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length < 2) return true;
  if (/^\d{1,3}$/.test(trimmed)) return true; // Bare page numbers
  return NOISE_LINE_PATTERNS.some((re) => re.test(trimmed));
}

function isDecoyValue(value: string, hasDecoyMarker: boolean): boolean {
  if (!hasDecoyMarker) return false;
  const norm = value.trim().replace(/\s+/g, " ").toLowerCase();
  const compact = norm.replace(/[\s\-()]/g, "");
  return FAYDA_DECOY_VALUES.has(norm) || FAYDA_DECOY_VALUES.has(compact);
}

function isDisclaimerOrProse(text: string): boolean {
  const trimmed = text.trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length > 8) return true;
  if (/[።]/.test(trimmed)) return true;
  return NOISE_LINE_PATTERNS.some((re) => re.test(trimmed));
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeLabelCompare(str: string): string {
  return str.trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeValueForComparison(key: ExtractableFieldKey, value: string): string {
  const compact = value.trim().replace(/\s+/g, " ");
  if (key === "phone_number" || key === "identification_number") {
    return compact.replace(/[\s\-()]/g, "").toLowerCase();
  }
  return compact.toLowerCase();
}

function stripLeadingSeparators(raw: string): string {
  return raw.replace(/^[\s:፡：\-–—|=\/]+/, "").trim();
}

function stripTrailingNoise(raw: string): string {
  let v = raw.trim();
  v = v.replace(/[\s|]+$/, "").trim();
  return v;
}

function findMatchingLabelKey(labelPart: string): { key: ExtractableFieldKey; label: string } | null {
  if (isDisclaimerOrProse(labelPart)) return null;

  const cleaned = normalizeLabelCompare(
    labelPart
      .replace(/[()\[\]{}]/g, " ")
      .replace(/[:፡：]+$/, "")
      .trim()
  );

  // Split bilingual labels like "Full Name / ሙሉ ስም" or "ክፍለ ከተማ / ዞን / Subcity / zone"
  const variants = [
    cleaned,
    ...cleaned.split(/\s*[\/|&]\s*/).map((v) => v.trim()).filter(Boolean),
  ];

  for (const variant of variants) {
    if (!variant || UNRELATED_NUMBER_LABELS.test(variant)) continue;
    if (variant.split(/\s+/).length > 6) continue;

    // Exact match first
    for (const entry of SORTED_LABELS) {
      if (variant === entry.label) {
        return entry;
      }
    }

    // Strict anchored match for Latin labels; exact/short-bounded match for Ethiopic
    for (const entry of SORTED_LABELS) {
      const isLatin = /^[a-z0-9\s.,'-]+$/i.test(entry.label);
      if (isLatin) {
        const re = new RegExp(`^${escapeRegExp(entry.label)}(\\s+(is|no|number))?$`, "i");
        if (re.test(variant)) return entry;
      } else {
        if (variant === entry.label) return entry;
      }
    }
  }

  return null;
}

function parseKeyValueLine(line: string): Array<{ labelPart: string; valuePart: string }> {
  const pairs: Array<{ labelPart: string; valuePart: string }> = [];

  const columns = line.split(/\t+|\s{3,}/).map((c) => c.trim()).filter(Boolean);
  if (columns.length >= 2) {
    for (let i = 0; i < columns.length; i++) {
      const col = columns[i];
      const sepMatch = col.match(/^(.+?)\s*[:፡：]\s*(.+)$/);
      if (sepMatch) {
        pairs.push({ labelPart: sepMatch[1].trim(), valuePart: sepMatch[2].trim() });
      } else if (i + 1 < columns.length) {
        const cleanedLabel = col.replace(/[:፡：]+$/, "").trim();
        const nextCol = columns[i + 1];
        if (cleanedLabel && nextCol && !findMatchingLabelKey(nextCol)) {
          pairs.push({ labelPart: cleanedLabel, valuePart: nextCol.trim() });
          i++;
        }
      }
    }
    if (pairs.length > 0) return pairs;
  }

  const colonMatch = line.match(/^([^:፡：]{2,65})\s*[:፡：]\s*(.+)$/);
  if (colonMatch) {
    pairs.push({
      labelPart: colonMatch[1].trim(),
      valuePart: colonMatch[2].trim(),
    });
    return pairs;
  }

  return pairs;
}

function matchStandaloneLabel(line: string): { key: ExtractableFieldKey; label: string } | null {
  const trimmed = line.trim().replace(/[:፡：]+$/, "").trim();
  if (!trimmed || trimmed.length > 55) return null;
  if (/\d{4,}/.test(trimmed)) return null;
  return findMatchingLabelKey(trimmed);
}

/**
 * Validates that a candidate value is plausible enough to keep.
 */
function isPlausibleValue(key: ExtractableFieldKey, value: string): boolean {
  const v = value.trim();
  if (!v || v.length < 1) return false;
  if (/^[:፡\-–—_=|\/]+$/.test(v)) return false;
  if (/^(n\/a|na|none|null|unknown|-+)$/i.test(v)) return false;
  if (NOISE_LINE_PATTERNS.some((re) => re.test(v))) return false;
  if (v.includes("@") || /https?:\/\//i.test(v) || /\b[a-z0-9-]+\.(gov\.et|et|com|org)\b/i.test(v)) {
    return false;
  }

  switch (key) {
    case "phone_number": {
      const digits = v.replace(/\D/g, "");
      return digits.length >= 7 && digits.length <= 15 && !v.includes("|");
    }
    case "identification_number": {
      // Reject emails, domains, Ethiopic words like እዚህ 9779, or short call-center numbers
      if (/[\u1200-\u137F]/.test(v)) return false;
      if (v.includes("|")) return false;
      const alnum = v.replace(/[^a-zA-Z0-9]/g, "");
      return alnum.length >= 8 && alnum.length <= 30;
    }
    case "date_of_birth": {
      const digits = v.replace(/\D/g, "");
      return digits.length >= 4 && v.length <= 60;
    }
    case "gender": {
      return v.length <= 30;
    }
    case "nationality": {
      return v.length >= 2 && v.length <= 45 && !/[።]/.test(v);
    }
    case "full_name":
    case "first_name":
    case "middle_name":
    case "surname": {
      if (/^\d[\d\s\-/.]*$/.test(v)) return false;
      return v.length >= 2 && v.length <= 120;
    }
    default:
      return v.length >= 1 && v.length <= 120;
  }
}

function estimateCandidateConfidence(
  key: ExtractableFieldKey,
  value: string,
  source: "text" | "ocr",
  matchedLabel: boolean
): { confidence: number; notes: string[] } {
  let score = source === "text" ? 0.92 : 0.72;
  const notes: string[] = [];

  if (!matchedLabel) {
    score -= 0.15;
    notes.push("Detected by format pattern without explicit label");
  }
  if (source === "ocr") {
    notes.push("Extracted via OCR; manual verification recommended");
  }

  if (key === "phone_number") {
    const cleaned = value.replace(/[\s\-()]/g, "");
    if (/^(\+?251|0)[79]\d{8}$/.test(cleaned)) {
      score += 0.04;
    } else if (/^\+?\d{7,15}$/.test(cleaned)) {
      score -= 0.1;
      notes.push("Phone format differs from standard Ethiopian mobile format");
    } else {
      score -= 0.2;
      notes.push("Phone number contains unexpected characters or length");
    }
  }

  if (key === "date_of_birth") {
    const hasCalendarMarker = /\b(e\.?c\.?|g\.?c\.?)\b|ዓ\.ም|እ\.ኤ\.አ/i.test(value);
    const hasSlashDate = /\d{1,4}[-\/]\d{1,2}[-\/]\d{1,4}/.test(value);
    if (!hasCalendarMarker && hasSlashDate) {
      notes.push("Calendar system (Gregorian vs Ethiopian) not explicitly indicated");
    } else if (!hasSlashDate) {
      score -= 0.12;
      notes.push("Unusual date format; verify manually");
    }
  }

  if (key === "gender") {
    if (!/^(male|female|m|f|ወንድ|ሴት|ወ|ሴ)(\s*\/\s*(male|female|m|f|ወንድ|ሴት|ወ|ሴ))?$/i.test(value.trim())) {
      score -= 0.15;
      notes.push("Gender value not a standard English/Amharic term");
    }
  }

  if (key === "identification_number") {
    const digits = value.replace(/\D/g, "");
    if (digits.length < 10) {
      score -= 0.12;
      notes.push("Short identification number; confirm it is not a reference number");
    }
  }

  return {
    confidence: Math.max(0.2, Math.min(0.99, Number(score.toFixed(2)))),
    notes,
  };
}

// ---------------------------------------------------------------------------
// Spatial Extraction (for multi-column Digital ID Card PDFs)
// ---------------------------------------------------------------------------

interface PositionedBlock {
  text: string;
  x: number;
  endX: number;
  y: number;
  fontSize: number;
}

/**
 * Merges nearby text items on the same horizontal row & column into logical blocks.
 */
function buildPositionedBlocks(items: PositionedTextItem[]): PositionedBlock[] {
  const sorted = [...items].sort((a, b) => {
    if (Math.abs(a.y - b.y) > 3.5) return b.y - a.y;
    return a.x - b.x;
  });

  const blocks: PositionedBlock[] = [];
  for (const item of sorted) {
    const approxWidth = Math.max(item.width, item.text.length * item.fontSize * 0.45);
    const prev = blocks[blocks.length - 1];
    if (
      prev &&
      Math.abs(prev.y - item.y) <= 3.5 &&
      item.x - prev.endX <= 14 &&
      item.x >= prev.x - 4
    ) {
      prev.text = `${prev.text} ${item.text}`.replace(/\s+/g, " ").trim();
      prev.endX = Math.max(prev.endX, item.x + approxWidth);
      prev.fontSize = Math.max(prev.fontSize, item.fontSize);
    } else {
      blocks.push({
        text: item.text,
        x: item.x,
        endX: item.x + approxWidth,
        y: item.y,
        fontSize: item.fontSize,
      });
    }
  }
  return blocks;
}

/**
 * Detects whether a PDF page contains the hidden FAYDA_LOCK_V1 decoy watermark layer
 * and extracts fields strictly from visible spatial label->value geometry.
 */
function extractSpatialFaydaFields(
  page: PageExtraction,
  hasDecoyMarker: boolean,
  buckets: Record<ExtractableFieldKey, FieldCandidate[]>
): number {
  const items = page.items || [];
  if (items.length === 0) return 0;

  const blocks = buildPositionedBlocks(items);

  // Locate the Y-coordinate of the Disclaimer header (everything below it is disclaimer/footer)
  let disclaimerY = -Infinity;
  for (const b of blocks) {
    if (/^(disclaimer|ማሳሰቢያ)/i.test(b.text) && b.y < (page.pageHeight ?? 842) * 0.45) {
      disclaimerY = Math.max(disclaimerY, b.y);
    }
  }

  // Locate the vertical divider cutoff for the main left column (avoids mixing the small right-side card)
  const visibleBlocks = blocks.filter((b) => {
    if (b.y <= disclaimerY + 4) return false; // Exclude disclaimer + footer area
    if (isDecoyValue(b.text, hasDecoyMarker)) return false;
    if (/fayda_lock_v\d+/i.test(b.text)) return false;
    if (/እዚህ|ይቁረጡ|personal use only|ለእርስዎ አገልግሎት/i.test(b.text)) return false;
    return true;
  });

  // Identify label blocks
  const labelEntries: Array<{ block: PositionedBlock; match: { key: ExtractableFieldKey; label: string } }> = [];
  for (const b of visibleBlocks) {
    // Check inline "FCN: 3857458792760720" inside a single block
    const inlineMatch = b.text.match(/^([^:፡：]{2,40})\s*[:፡：]\s*(.+)$/);
    if (inlineMatch) {
      const m = findMatchingLabelKey(inlineMatch[1]);
      const val = stripTrailingNoise(stripLeadingSeparators(inlineMatch[2]));
      if (m && !isDecoyValue(val, hasDecoyMarker) && isPlausibleValue(m.key, val)) {
        const { confidence, notes } = estimateCandidateConfidence(m.key, val, page.source, true);
        buckets[m.key].push({
          value: val,
          normalizedValue: normalizeValueForComparison(m.key, val),
          page: page.pageNumber,
          sourceText: b.text,
          source: page.source,
          labelMatched: m.label,
          confidence,
          notes,
        });
        continue;
      }
    }

    const match = findMatchingLabelKey(b.text);
    if (match) {
      labelEntries.push({ block: b, match });
    }
  }

  const labelBlockSet = new Set(labelEntries.map((l) => l.block));
  let matchedCount = 0;

  for (const { block: labelBlock, match } of labelEntries) {
    // 1. Check inline value immediately to the RIGHT of the label on the same row (e.g. "FCN:" -> "3857458792760720")
    const rightInline = visibleBlocks.find(
      (b) =>
        b !== labelBlock &&
        !labelBlockSet.has(b) &&
        Math.abs(b.y - labelBlock.y) <= 6 &&
        b.x >= labelBlock.endX - 4 &&
        b.x <= labelBlock.endX + 120 &&
        !isNoiseLine(b.text)
    );

    if (rightInline && isPlausibleValue(match.key, rightInline.text)) {
      const val = rightInline.text.trim();
      const { confidence, notes } = estimateCandidateConfidence(match.key, val, page.source, true);
      buckets[match.key].push({
        value: val,
        normalizedValue: normalizeValueForComparison(match.key, val),
        page: page.pageNumber,
        sourceText: `${labelBlock.text} ${val}`,
        source: page.source,
        labelMatched: match.label,
        confidence,
        notes,
      });
      matchedCount++;
      continue;
    }

    // 2. Otherwise collect value block(s) directly BELOW this label in the same column
    const colMinX = labelBlock.x - 18;
    const colMaxX = labelBlock.x + 65;

    const belowCandidates = visibleBlocks
      .filter((b) => {
        if (b === labelBlock || labelBlockSet.has(b)) return false;
        if (b.y >= labelBlock.y - 2) return false; // Must be strictly below
        if (labelBlock.y - b.y > 58) return false; // Within reasonable vertical distance
        if (b.x < colMinX || b.x > colMaxX) return false; // Same column (avoid neighboring column bleed)
        if (isNoiseLine(b.text)) return false;
        // Exclude pure label-like lines
        if (findMatchingLabelKey(b.text)) return false;
        return true;
      })
      .sort((a, b) => b.y - a.y); // Top-to-bottom below the label

    // Keep up to 2 tightly grouped lines (e.g. Amharic + English or EC + GC dates)
    const chosen: PositionedBlock[] = [];
    for (const cand of belowCandidates) {
      if (chosen.length === 0) {
        chosen.push(cand);
      } else {
        const prev = chosen[chosen.length - 1];
        const vGap = prev.y - cand.y;
        // Ensure no other label sits between prev and cand
        const labelBetween = labelEntries.some(
          (l) => l.block.y < prev.y && l.block.y > cand.y && Math.abs(l.block.x - labelBlock.x) < 40
        );
        if (chosen.length < 2 && vGap <= 24 && Math.abs(cand.x - prev.x) <= 20 && !labelBetween) {
          chosen.push(cand);
        } else if (Math.abs(cand.x - prev.x) > 20) {
          continue; // Skip unrelated block in neighboring column
        } else {
          break;
        }
      }
    }

    if (chosen.length > 0) {
      // Combine bilingual / dual-calendar pair cleanly into a single value string
      const joined = chosen.map((c) => c.text.trim()).filter(Boolean).join(" / ");
      if (isPlausibleValue(match.key, joined)) {
        const { confidence, notes } = estimateCandidateConfidence(match.key, joined, page.source, true);
        buckets[match.key].push({
          value: joined,
          normalizedValue: normalizeValueForComparison(match.key, joined),
          page: page.pageNumber,
          sourceText: `${labelBlock.text} -> ${joined}`,
          source: page.source,
          labelMatched: match.label,
          confidence,
          notes,
        });
        matchedCount++;
      }
    }
  }

  return matchedCount;
}

/**
 * Extracts raw field candidates from all processed PDF pages.
 */
export function extractFieldCandidates(
  pages: PageExtraction[]
): Record<ExtractableFieldKey, FieldCandidate[]> {
  const buckets: Record<ExtractableFieldKey, FieldCandidate[]> = {
    full_name: [],
    first_name: [],
    middle_name: [],
    surname: [],
    date_of_birth: [],
    gender: [],
    nationality: [],
    phone_number: [],
    identification_number: [],
    region: [],
    zone: [],
    subcity: [],
    woreda: [],
    kebele: [],
    other_address: [],
  };

  for (const page of pages) {
    const hasDecoyMarker = /FAYDA_LOCK_V\d+/i.test(page.text);

    // 1. Prefer spatial extraction when positioned PDF items are available
    if (page.items && page.items.length > 0 && (hasDecoyMarker || /demographic data|የስነ\s*ሕዝብ\s*መረጃ|ethiopian digital id/i.test(page.text))) {
      const spatialMatches = extractSpatialFaydaFields(page, hasDecoyMarker, buckets);
      if (spatialMatches >= 2) {
        continue; // Spatial extraction succeeded cleanly; skip noisy flat-line pass
      }
    }

    // 2. General line-based + stacked layout extractor for standard/OCR documents
    const lines = page.lines;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (isNoiseLine(line)) continue;
      if (hasDecoyMarker && isDecoyValue(line, true)) continue;

      const pairs = parseKeyValueLine(line);
      let matchedAnyOnLine = false;

      for (const pair of pairs) {
        const match = findMatchingLabelKey(pair.labelPart);
        if (!match) continue;

        const cleanValue = stripTrailingNoise(stripLeadingSeparators(pair.valuePart));
        if (isDecoyValue(cleanValue, hasDecoyMarker)) continue;
        if (!isPlausibleValue(match.key, cleanValue)) continue;

        matchedAnyOnLine = true;
        const { confidence, notes } = estimateCandidateConfidence(
          match.key,
          cleanValue,
          page.source,
          true
        );

        buckets[match.key].push({
          value: cleanValue,
          normalizedValue: normalizeValueForComparison(match.key, cleanValue),
          page: page.pageNumber,
          sourceText: line,
          source: page.source,
          labelMatched: match.label,
          confidence,
          notes,
        });
      }

      // Stacked layout fallback: label on line i, value on line i+1
      if (!matchedAnyOnLine && i + 1 < lines.length) {
        const standalone = matchStandaloneLabel(line);
        if (standalone) {
          const nextLine = lines[i + 1].trim();
          if (
            nextLine &&
            !isNoiseLine(nextLine) &&
            !isDecoyValue(nextLine, hasDecoyMarker) &&
            !matchStandaloneLabel(nextLine) &&
            parseKeyValueLine(nextLine).length === 0
          ) {
            const cleanValue = stripTrailingNoise(stripLeadingSeparators(nextLine));
            if (isPlausibleValue(standalone.key, cleanValue)) {
              const { confidence, notes } = estimateCandidateConfidence(
                standalone.key,
                cleanValue,
                page.source,
                true
              );
              const adjConfidence = Math.max(0.3, Number((confidence - 0.08).toFixed(2)));
              buckets[standalone.key].push({
                value: cleanValue,
                normalizedValue: normalizeValueForComparison(standalone.key, cleanValue),
                page: page.pageNumber,
                sourceText: `${line} -> ${nextLine}`,
                source: page.source,
                labelMatched: standalone.label,
                confidence: adjConfidence,
                notes: [...notes, "Value matched on the line below the label"],
              });
              i++;
              matchedAnyOnLine = true;
            }
          }
        }
      }

      // Careful pattern-only fallback for Ethiopian phone numbers
      if (!matchedAnyOnLine && buckets.phone_number.length === 0) {
        const phoneMatch = line.match(
          /(?<!\d)(\+251[\s\-]?[79]\d{2}[\s\-]?\d{3}[\s\-]?\d{3}|0[79]\d{2}[\s\-]?\d{3}[\s\-]?\d{3})(?!\d)/
        );
        if (phoneMatch && !UNRELATED_NUMBER_LABELS.test(line)) {
          const val = phoneMatch[1].trim();
          if (!isDecoyValue(val, hasDecoyMarker)) {
            const { confidence, notes } = estimateCandidateConfidence(
              "phone_number",
              val,
              page.source,
              false
            );
            buckets.phone_number.push({
              value: val,
              normalizedValue: normalizeValueForComparison("phone_number", val),
              page: page.pageNumber,
              sourceText: line,
              source: page.source,
              confidence,
              notes,
            });
          }
        }
      }
    }
  }

  return buckets;
}
