/** Parsing and wording of a structured owner answer. Pure, shared with tests. */
import { formatMoney, formatNumber } from "@/lib/listings/format";

export type ReplyField = { label: string; kind: string; options: Array<{ value: string; label: string }> };

const INTEGER_KINDS = new Set(["money_vnd", "integer", "months"]);
const DECIMAL_KINDS = new Set(["decimal", "area"]);

/**
 * Numbers as people type them here: `15.000.000`, `15,000,000`, `74,6`. Words and
 * abbreviations ("15 triệu", "15tr") are refused, because dropping them changes the value.
 */
export function parseAmount(raw: string, allowDecimal: boolean): number | null {
  const s = raw.trim().replace(/\s+/g, "").replace(/(đ|₫|vnd|m²|m2)$/i, "");
  if (/^\d+$/.test(s) || /^\d{1,3}([.,])\d{3}(\1\d{3})*$/.test(s)) return Number(s.replace(/[.,]/g, ""));
  if (allowDecimal && /^\d+[.,]\d{1,2}$/.test(s)) return Number(s.replace(",", "."));
  return null;
}

/** Value for `fact_value`, or null when the input is empty or cannot be used. */
export function parseReplyValue(field: ReplyField, input: string, selected: string[]): unknown {
  if (field.kind === "boolean") return true;
  if (field.kind === "enum_set") return selected.length ? selected : null;
  const raw = input.trim();
  if (!raw) return null;
  if (INTEGER_KINDS.has(field.kind)) return parseAmount(raw, false);
  if (DECIMAL_KINDS.has(field.kind)) return parseAmount(raw, true);
  if (field.kind === "item_list") return raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  return raw;
}

/** How the value reads back to the owner and to the visitor who asked. */
export function describeReplyValue(field: ReplyField, value: unknown, locale: "vi" | "en"): string {
  const label = (v: unknown) => field.options.find((o) => o.value === v)?.label ?? String(v);
  if (Array.isArray(value)) return value.map(label).join(", ");
  if (typeof value === "number") {
    if (field.kind === "money_vnd") return formatMoney(value, "VND", locale);
    return field.kind === "area" ? `${formatNumber(value, locale)} m²` : formatNumber(value, locale);
  }
  if (field.kind === "date" && typeof value === "string") {
    const [y, m, d] = value.split("-");
    return locale === "vi" && y && m && d ? `${d}/${m}/${y}` : value;
  }
  return label(value);
}

/** Server error code to locked copy key. */
export function replyErrorKey(code: string | undefined): "error_version_conflict" | "error_already_answered" | "error_invalid_value" | null {
  if (code === "stale_dossier_version" || code === "stale_fact" || code === "confirmation_mismatch") return "error_version_conflict";
  if (code === "question_already_closed" || code === "idempotency_conflict") return "error_already_answered";
  if (code && /^(invalid_(?!origin|json|token)|confirmed_fact_requires|boolean_confirmed|unsafe_text|validation_error|private_answer_content)/.test(code)) return "error_invalid_value";
  return null;
}
