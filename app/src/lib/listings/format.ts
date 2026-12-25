/**
 * Deterministic number and fact formatting. Formatting renders numbers in the
 * locale's convention; it never adds wording. Wording comes from copy.json or
 * from the fact's own `display` strings.
 */
import type { FactEntry, ListingV1, Locale } from "./schema";

const NUMBER_FMT: Record<Locale, Intl.NumberFormat> = {
  vi: new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 }),
  en: new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }),
};

const COMPACT_FMT: Record<Locale, Intl.NumberFormat> = {
  vi: new Intl.NumberFormat("vi-VN", {
    notation: "compact",
    compactDisplay: "long",
    maximumFractionDigits: 1,
  }),
  en: new Intl.NumberFormat("en-US", {
    notation: "compact",
    compactDisplay: "long",
    maximumFractionDigits: 1,
  }),
};

const EN_DATE_FMT = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });
const ISO_DATE_RE = /^(\d{4}-\d{2}-\d{2})/;

export function formatNumber(value: number, locale: Locale): string {
  return NUMBER_FMT[locale].format(value);
}

/** `15.000.000 đ` / `15,000,000 VND` — the convention used by the locked fact displays. */
export function formatMoney(value: number, currency: string, locale: Locale): string {
  const n = NUMBER_FMT[locale].format(value);
  if (currency === "VND") return locale === "vi" ? `${n} đ` : `${n} VND`;
  return `${n} ${currency}`;
}

/** Headline price: `15 triệu` / `15 million VND`. */
export function formatMoneyCompact(value: number, currency: string, locale: Locale): string {
  const compact = COMPACT_FMT[locale].format(value);
  if (currency === "VND") return locale === "vi" ? compact : `${compact} VND`;
  return `${compact} ${currency}`;
}

export function factDisplay(fact: FactEntry | undefined, locale: Locale): string | null {
  if (!fact || (fact.state !== "confirmed" && fact.state !== "excluded")) return null;
  return fact.display ? fact.display[locale] : null;
}

/** Names of places are the same in both languages, so a fact without `display` is still a name. */
export const PLACE_KEYS = ["building_name", "subdivision_name", "ward", "district", "city"];
export const PLACE_KEY_SET: ReadonlySet<string> = new Set(PLACE_KEYS);

export function placeName(fact: FactEntry | undefined, locale: Locale): string | null {
  return factDisplay(fact, locale) ?? (fact?.state === "confirmed" && typeof fact.value === "string" ? fact.value : null);
}

export function factNote(fact: FactEntry | undefined, locale: Locale): string | null {
  if (!fact || (fact.state !== "confirmed" && fact.state !== "excluded") || !fact.note) return null;
  return typeof fact.note === "string" ? fact.note : fact.note[locale];
}

export function confirmedNumber(dossier: ListingV1, key: string): number | null {
  const fact = dossier.fields[key];
  if (!fact || fact.state !== "confirmed" || typeof fact.value !== "number") return null;
  return fact.value;
}

export function confirmedString(dossier: ListingV1, key: string): string | null {
  const fact = dossier.fields[key];
  if (!fact || fact.state !== "confirmed" || typeof fact.value !== "string") return null;
  return fact.value;
}

/** The date part of an ISO timestamp as written (keeps the listing's own offset). */
export function isoDatePart(value: string | undefined): string | null {
  if (!value) return null;
  const match = ISO_DATE_RE.exec(value);
  return match ? match[1] : null;
}

export function bytesToMb(bytes: number | undefined): number | null {
  if (!bytes || bytes <= 0) return null;
  return Math.round(bytes / (1024 * 1024));
}

/** `21/12/2026` in Vietnamese, `December 21, 2026` in English. */
export function formatListingDate(timestamp: string | undefined, locale: Locale): string | null {
  const date = isoDatePart(timestamp);
  if (!date) return null;
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  if (locale === "vi") return `${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}/${y}`;
  return EN_DATE_FMT.format(new Date(Date.UTC(y, m - 1, d)));
}
