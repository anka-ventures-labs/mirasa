/**
 * Locked bilingual copy loader (contracts/copy.json, contracts/listing-fields.seed.json).
 *
 * Every user-facing string on the public listing page comes from these two files,
 * verbatim. The JSON is imported statically so it is bundled into the standalone
 * build; the build context therefore needs `contracts/` next to `app/`.
 *
 * Server code resolves a locale dictionary and passes only the slices a client
 * component needs as props, so the full 380-string table never ships to browsers.
 */
import copyJson from "../../../../contracts/copy.json";
import fieldsSeed from "../../../../contracts/listing-fields.seed.json";
import type { Locale } from "./schema";

export type { Locale } from "./schema";

export type CopyDictionary = (typeof copyJson)["locales"]["en"];
export type ListingCopy = CopyDictionary["listing"];
export type MiraCopy = CopyDictionary["mira"];
export type HudCopy = CopyDictionary["hud"];
export type CommonCopy = CopyDictionary["common"];

export const DEFAULT_LOCALE: Locale = "vi";
export const COPY_SCHEMA = copyJson.schema;
export const COPY_VERSION = copyJson.version;

const dictionaries: Record<Locale, CopyDictionary> = {
  // The VI table mirrors the EN key set (asserted in tests).
  vi: copyJson.locales.vi as unknown as CopyDictionary,
  en: copyJson.locales.en,
};

export function isLocale(value: unknown): value is Locale {
  return value === "vi" || value === "en";
}

/** `vi` by default; `?lang=en` (any case, first value wins) selects English. */
export function resolveLocale(param: string | string[] | undefined | null): Locale {
  const raw = Array.isArray(param) ? param[0] : param;
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return isLocale(normalized) ? normalized : DEFAULT_LOCALE;
}

export function getCopy(locale: Locale): CopyDictionary {
  return dictionaries[locale] ?? dictionaries[DEFAULT_LOCALE];
}

export { interpolate, type InterpolationValues } from "./interpolate";

// ---------------------------------------------------------------------------
// Field registry (labels, groups, applicability, sort)
// ---------------------------------------------------------------------------

export type FieldRegistryEntry = {
  key: string;
  group_key: string;
  category: string;
  value_kind: string;
  applies_to: string[];
  private_default: boolean;
  label_vi: string;
  label_en: string;
  sort: number;
};

const registry: FieldRegistryEntry[] = (fieldsSeed.fields as FieldRegistryEntry[])
  .map((f) => ({
    key: f.key,
    group_key: f.group_key,
    category: f.category,
    value_kind: f.value_kind,
    applies_to: f.applies_to,
    private_default: f.private_default,
    label_vi: f.label_vi,
    label_en: f.label_en,
    sort: f.sort,
  }))
  .sort((a, b) => a.sort - b.sort);

const registryByKey = new Map(registry.map((f) => [f.key, f]));

export function getFieldRegistry(): readonly FieldRegistryEntry[] {
  return registry;
}

export function getFieldEntry(key: string): FieldRegistryEntry | undefined {
  return registryByKey.get(key);
}

export function fieldLabel(key: string, locale: Locale): string {
  const entry = registryByKey.get(key);
  if (!entry) return key;
  return locale === "en" ? entry.label_en : entry.label_vi;
}

/** Applicability by listing type: `ResidentialLease` → lease, `Residential` → sale. */
export function fieldApplies(key: string, propertyType: string): boolean {
  const entry = registryByKey.get(key);
  if (!entry) return false;
  const kind = propertyType === "ResidentialLease" ? "lease" : "sale";
  return entry.applies_to.includes(kind);
}
