import type { FactState, ListingDossierV1 } from "@/lib/mira/types";
import type { ModelDossierProjection } from "./types";

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()"']+/gi;
const VN_PHONE_RE =
  /(?:(?:\+|00)84|0)(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9[0-9])(?:[\s.-]?\d){7}\b/g;
const GENERIC_PHONE_RE =
  /(?:(?:\+|00)\d{1,3}[\s.-]?)(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}/g;
const CARD_16_RE = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g;
const CCCD_12_RE =
  /\b0\d{11}\b|(?<![\p{L}\d])(?:cccd|căn\s+cước|can\s+cuoc|mst\s+cá\s+nhân)\s*[:#-]?\s*\d{10,13}\b/giu;
const CMND_9_RE =
  /(?<![\p{L}\d])(?:cmnd|chứng\s+minh|chung\s+minh)\s*[:#-]?\s*\d{9}\b/giu;
const BANK_ACCT_RE =
  /(?<![\p{L}\d])(?:stk|số\s+tài\s+khoản|so\s+tai\s+khoan|tài\s+khoản|tai\s+khoan|bank\s*account)\s*(?:ngân\s+hàng\s*)?[:#-]?\s*\d{8,19}\b/giu;
const ZALO_HANDLE_RE =
  /(?<![\p{L}\d])(?:zalo|zl)\s*[:#-]?\s*(?:\+?\d[\d\s.-]{7,14}|@[a-z0-9._-]{3,32})(?![\p{L}\d])/giu;
const INTERNAL_KEY_RE =
  /\b(?:private\/drafts\/|private\/staging\/|public\/tours\/|listing_private|account_id=|owner_account_id)\S*/gi;

/**
 * General unit-number / stack-code patterns (e.g. "căn 1615", "unit 12A05", "ZR3-1615", "trục CH15").
 * Must NOT strip normal room/price phrases ("căn hộ 2 phòng ngủ", "15 triệu").
 */
const EXPLICIT_UNIT_LABEL_RE =
  /(?<![\p{L}\d])(?:mã\s+căn|ma\s+can|số\s+căn|so\s+can|căn\s+số|can\s+so|căn|can|unit\s+number|unit|apt\.?|apartment\s*#|suite|phòng\s+số|phong\s+so|trục\s+căn|truc\s+can|trục|truc|stack)\s*[:#-]?\s*(?:[A-Z]{1,4}\d?[-.]?)?\d{2,4}[A-Z]?\d{0,2}(?![\p{L}\d])/giu;

const TOWER_UNIT_CODE_RE =
  /\b(?:ZR\d|S\d{1,2}|R\d{1,2}|P\d{1,2}|T\d{1,2}|CH)[-.]?\d{2,4}[A-Z]?\b/gi;

// Never let user-authored token syntax conceal a phone number or a unit.
const FULL_TOKEN_PLACEHOLDER_RE = /\{\{photo:[a-f0-9]{64}\}\}/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface RedactOptions {
  readonly sensitiveUnitStrings?: readonly string[];
  readonly maxLength?: number;
}

export interface RedactResult {
  readonly text: string;
  readonly redactedPii: boolean;
  readonly redactedUnit: boolean;
  readonly kinds: readonly string[];
}

/**
 * Collect exact sensitive unit strings (unit number, tower-unit combo, stack code)
 * from a dossier + optional extra list so they can be stripped before model egress
 * and scanned in gate / test assertions (§3.4.4, §5.1, §5.4).
 */
export function collectSensitiveUnitStrings(
  dossier: ListingDossierV1,
  extra?: readonly string[],
): string[] {
  const result = new Set<string>();

  const unitEntry = dossier.fields.unit_number;
  if (unitEntry && unitEntry.state === "confirmed" && typeof unitEntry.value === "string") {
    const u = unitEntry.value.trim();
    if (u.length >= 2) result.add(u);
  }

  const planEntry = dossier.fields.plan_status;
  if (planEntry && planEntry.state === "confirmed" && typeof planEntry.stack === "string") {
    const s = planEntry.stack.trim();
    if (s.length >= 2) result.add(s);
  }

  // Extract any tower-unit slug pattern like "zr3-1615"
  if (dossier.slug && /[a-z]+\d*-\d{3,4}[a-z]?/i.test(dossier.slug)) {
    result.add(dossier.slug);
    const suffixMatch = /-(\d{3,4}[a-z]?)$/i.exec(dossier.slug);
    if (suffixMatch?.[1]) {
      result.add(suffixMatch[1]);
    }
  }

  if (extra) {
    for (const item of extra) {
      const trimmed = item.trim();
      if (trimmed.length >= 2) result.add(trimmed);
    }
  }

  // Sort longest first so "zr3-1615" is matched before "1615"
  return [...result].sort((a, b) => b.length - a.length);
}

/**
 * Strip exact unit numbers and tower-unit patterns from text without disturbing
 * canonical `{{...}}` tokens.
 */
export function stripUnitNumbers(
  input: string,
  sensitiveUnitStrings: readonly string[] = [],
): { text: string; redacted: boolean } {
  let redacted = false;
  // Temporarily protect canonical tokens so e.g. photo SHA IDs aren't accidentally altered
  const protectedTokens: string[] = [];
  let text = input.replace(FULL_TOKEN_PLACEHOLDER_RE, (match) => {
    const idx = protectedTokens.length;
    protectedTokens.push(match);
    return `\uE000TOK${idx}\uE001`;
  });

  for (const unit of sensitiveUnitStrings) {
    const clean = unit.trim();
    if (clean.length < 2) continue;
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(clean)}(?![A-Za-z0-9])`, "gi");
    const next = text.replace(re, "[unit]");
    if (next !== text) {
      redacted = true;
      text = next;
    }
  }

  const afterLabel = text.replace(EXPLICIT_UNIT_LABEL_RE, "[unit]");
  if (afterLabel !== text) {
    redacted = true;
    text = afterLabel;
  }

  const afterTowerCode = text.replace(TOWER_UNIT_CODE_RE, "[unit]");
  if (afterTowerCode !== text) {
    redacted = true;
    text = afterTowerCode;
  }

  // Restore protected tokens
  text = text.replace(/\uE000TOK(\d+)\uE001/g, (_m, idxStr: string) => {
    return protectedTokens[Number.parseInt(idxStr, 10)] ?? "";
  });

  return { text, redacted };
}

/**
 * Normalize Unicode, scrub PII (emails, phones, CCCD/CMND, bank/card numbers,
 * Zalo handles, URLs, internal paths) AND strip unit numbers BEFORE storage or
 * model egress (§5.1, §6.2 T17).
 */
export function redactForModelAndStorage(
  input: string,
  options: RedactOptions = {},
): RedactResult {
  const maxLength = options.maxLength ?? 500;
  const kinds = new Set<string>();
  let redactedPii = false;

  let text = input.normalize("NFKC").replace(CONTROL_CHARS_RE, " ");

  const applyPii = (pattern: RegExp, replacement: string, kind: string) => {
    const next = text.replace(pattern, replacement);
    if (next !== text) {
      redactedPii = true;
      kinds.add(kind);
      text = next;
    }
  };

  applyPii(URL_RE, "[link]", "url");
  applyPii(EMAIL_RE, "[email]", "email");
  applyPii(INTERNAL_KEY_RE, "[internal_ref]", "internal_path");
  applyPii(BANK_ACCT_RE, "[bank_account]", "bank_account");
  applyPii(CARD_16_RE, "[card]", "card");
  applyPii(CCCD_12_RE, "[id_number]", "cccd");
  applyPii(CMND_9_RE, "[id_number]", "cmnd");
  applyPii(ZALO_HANDLE_RE, "[zalo]", "zalo");
  applyPii(VN_PHONE_RE, "[phone]", "phone");

  // Generic international phone numbers (8–15 digits)
  const afterGenericPhone = text.replace(GENERIC_PHONE_RE, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length >= 8 && digits.length <= 15) {
      redactedPii = true;
      kinds.add("phone");
      return "[phone]";
    }
    return match;
  });
  text = afterGenericPhone;

  // Strip unit numbers and stack codes
  const unitPass = stripUnitNumbers(text, options.sensitiveUnitStrings ?? []);
  text = unitPass.text;
  if (unitPass.redacted) {
    kinds.add("unit_number");
  }

  text = text.replace(/\s+/g, " ").trim();
  if (text.length > maxLength) {
    text = text.slice(0, maxLength).trim();
  }

  return {
    text,
    redactedPii,
    redactedUnit: unitPass.redacted,
    kinds: [...kinds],
  };
}

/**
 * Scan arbitrary prose (or serialized model payload) for PII or sensitive unit numbers.
 * Used by the private verification gate AND the outbound request audit test.
 */
export function detectPiiOrUnitLeak(
  text: string,
  sensitiveUnitStrings: readonly string[] = [],
): string[] {
  const leaks: string[] = [];
  const strippedTokens = text.replace(FULL_TOKEN_PLACEHOLDER_RE, " ");

  if (EXPLICIT_UNIT_LABEL_RE.test(strippedTokens) || TOWER_UNIT_CODE_RE.test(strippedTokens)) leaks.push("unit_label");
  EXPLICIT_UNIT_LABEL_RE.lastIndex = TOWER_UNIT_CODE_RE.lastIndex = 0;
  if (ZALO_HANDLE_RE.test(strippedTokens) || GENERIC_PHONE_RE.test(strippedTokens)) leaks.push("contact");
  ZALO_HANDLE_RE.lastIndex = GENERIC_PHONE_RE.lastIndex = 0;

  if (EMAIL_RE.test(strippedTokens)) leaks.push("email");
  EMAIL_RE.lastIndex = 0;

  if (URL_RE.test(strippedTokens)) leaks.push("url");
  URL_RE.lastIndex = 0;

  if (VN_PHONE_RE.test(strippedTokens)) leaks.push("phone");
  VN_PHONE_RE.lastIndex = 0;

  if (CCCD_12_RE.test(strippedTokens) || CMND_9_RE.test(strippedTokens)) {
    leaks.push("national_id");
  }
  CCCD_12_RE.lastIndex = 0;
  CMND_9_RE.lastIndex = 0;

  if (CARD_16_RE.test(strippedTokens) || BANK_ACCT_RE.test(strippedTokens)) {
    leaks.push("financial_account");
  }
  CARD_16_RE.lastIndex = 0;
  BANK_ACCT_RE.lastIndex = 0;

  for (const unit of sensitiveUnitStrings) {
    const clean = unit.trim();
    if (clean.length < 2) continue;
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(clean)}(?![A-Za-z0-9])`, "i");
    if (re.test(strippedTokens)) {
      leaks.push(`unit_number:${clean}`);
    }
  }

  return leaks;
}

/**
 * Strict Model Projection (§5.1, I4):
 * Projects ONLY state-only field map, available calc keys, approved view IDs,
 * photo count, and FAQ IDs for the model system prompt.
 *
 * NEVER includes:
 * - slug, title, unit_number value, stack code, or coordinates
 * - raw owner prose or display strings
 * - storage paths, URLs, filenames, or UI card payloads
 */
export function projectDossierForModel(
  dossier: ListingDossierV1,
): ModelDossierProjection {
  const fieldStates: Record<string, FactState> = {};
  for (const key of Object.keys(dossier.fields).sort()) {
    const entry = dossier.fields[key];
    if (!entry) continue;
    // Unit number is NEVER exposed as a confirmed value in model prompt projection (§5.1)
    if (key === "unit_number") {
      fieldStates[key] =
        entry.state === "withheld" || dossier.unit_precision !== "exact"
          ? "withheld"
          : entry.state;
      continue;
    }
    fieldStates[key] = entry.state;
  }

  const availableCalcs: ("move_in_total" | "monthly_total")[] = [];
  if (dossier.calc?.move_in_total) availableCalcs.push("move_in_total");
  if (dossier.calc?.monthly_total) availableCalcs.push("monthly_total");

  const tourViewIds = dossier.tour.views.map((v) => v.id);
  const photoCount = dossier.media.filter(
    (m) => m.media_category === "Photo" && Boolean(m.photo_id),
  ).length;
  const faqIds = (dossier.faq ?? []).map((f) => f.id);

  return {
    schema: "mirasa.model-projection/1",
    property_type: dossier.property_type,
    property_sub_type: dossier.property_sub_type ?? null,
    version: dossier.version,
    field_states: fieldStates,
    available_calcs: availableCalcs,
    tour_view_ids: tourViewIds,
    photo_count: photoCount,
    faq_ids: faqIds,
  };
}
