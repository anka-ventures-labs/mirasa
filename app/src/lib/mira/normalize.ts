import type { Locale } from "./types";

const COMBINING_DIACRITICS = /[\u0300-\u036f]/g;
const VIETNAMESE_SPECIFIC_CHARS =
  /[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/i;

const VIETNAMESE_ASCII_TOKENS = new Set([
  "gia",
  "thue",
  "ban",
  "coc",
  "phi",
  "nha",
  "can",
  "phong",
  "ngu",
  "tang",
  "nuoi",
  "meo",
  "cho",
  "khong",
  "bao",
  "nhieu",
  "thang",
  "noi",
  "that",
  "gui",
  "xe",
  "may",
  "dien",
  "nuoc",
  "huong",
  "tam",
  "tru",
  "so",
  "hong",
]);

/**
 * Fold Vietnamese diacritics and normalize Unicode to lowercase ASCII-friendly text
 * for deterministic matching and deduplication (§4.8).
 */
export function foldVietnamese(input: string): string {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(COMBINING_DIACRITICS, "")
    .replace(/m²/g, "m2")
    .replace(/m\^2/g, "m2")
    .replace(/[’‘`]/g, "'");
}

/**
 * Produce a canonical space-separated token string for word-boundary phrase matching.
 * Preserves apostrophes inside English contractions (`what's`), normalizes slashes,
 * hyphens, and punctuation to single spaces.
 */
export function normalizeForMatching(input: string): string {
  return foldVietnamese(input)
    .replace(/[^a-z0-9']+/g, " ")
    .replace(/(^|\s)'+|'+(\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Best-effort deterministic locale detection when caller omits `locale`.
 */
export function detectLocale(input: string): Locale {
  if (VIETNAMESE_SPECIFIC_CHARS.test(input)) {
    return "vi";
  }
  const tokens = normalizeForMatching(input).split(" ").filter(Boolean);
  let viHits = 0;
  for (const token of tokens) {
    if (VIETNAMESE_ASCII_TOKENS.has(token)) {
      viHits += 1;
    }
  }
  if (viHits >= 2) {
    return "vi";
  }
  return "en";
}

const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>()"']+/gi;
const PHONE_PATTERN =
  /(?:(?:\+|00)\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}/g;

/**
 * Scrub PII (emails, phone numbers, URLs) and control chars from visitor text
 * before storage or forwarding to the owner (§5.3.4).
 */
export function scrubVisitorText(input: string, maxLength = 500): string {
  let text = input
    .normalize("NFKC")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(URL_PATTERN, "[link]")
    .replace(EMAIL_PATTERN, "[email]");

  text = text.replace(PHONE_PATTERN, (match) => {
    const digits = match.replace(/\D/g, "");
    // Avoid scrubbing legitimate prices/areas/years (< 8 digits)
    if (digits.length >= 8 && digits.length <= 15) {
      return "[phone]";
    }
    return match;
  });

  text = text.replace(/\s+/g, " ").trim();
  if (text.length > maxLength) {
    text = text.slice(0, maxLength).trim();
  }
  return text;
}

/**
 * Reject obviously unsafe raw HTML/script payloads in owner-authored text (§3.4.5, §3.4.8).
 */
export function containsUnsafeHtml(input: string): boolean {
  return /<\s*\/?\s*[a-z][^>]*>/i.test(input) || /javascript:/i.test(input);
}

/**
 * Escape text strictly for HTML contexts (emails, rendered templates).
 */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
