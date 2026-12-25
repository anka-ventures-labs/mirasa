/**
 * Unit-precision privacy guard (§3.4.4).
 *
 * Every public projection (page DOM, JSON-LD, Open Graph, client props) is built from
 * the output of `toPublicDossier`, never from the raw dossier. When the lister has not
 * chosen `unit_precision = "exact"`, the guard withholds the unit number, the exact
 * floor and the plan stack even if an upstream writer mistakenly left them confirmed,
 * and scrubs any lister text that would reveal them. `hidden` also withholds the band and
 * the position on the map.
 */
import type { FactEntry, ListingV1, UnitPrecision } from "./schema";

const WITHHELD: FactEntry = { state: "withheld" };

/** The stricter of two precisions (DB column vs dossier body). */
export function stricterPrecision(a: UnitPrecision, b: UnitPrecision | null | undefined): UnitPrecision {
  const rank: Record<UnitPrecision, number> = { exact: 0, floor_band: 1, hidden: 2 };
  if (!b) return a;
  return rank[a] >= rank[b] ? a : b;
}

function secretStrings(dossier: ListingV1): Secrets {
  const out = new Set<string>();
  const unit = dossier.fields.unit_number;
  if (unit && unit.state === "confirmed") {
    if (typeof unit.value === "string") out.add(unit.value);
    if (unit.display) {
      out.add(unit.display.vi);
      out.add(unit.display.en);
    }
  }
  const plan = dossier.fields.plan_status;
  if (plan && plan.state === "confirmed" && plan.stack) out.add(plan.stack);
  // Very short tokens (e.g. "7") cannot be scrubbed safely from prose; they are
  // still withheld as facts, which is where they would otherwise be rendered.
  const words = [...out].map((s) => s.trim()).filter((s) => s.length >= 2);
  return { words, floor: floorPattern(dossier) };
}

type Secrets = { words: string[]; floor: RegExp };

/**
 * A sentence that names the floor: `tầng 16`, `lầu 16`, `floor 16`, `16th floor`. With the floor
 * known only that number counts, so a shop on the ground floor may stay. When an upstream writer
 * already took the floor out, nobody can tell, and any single floor counts. A range is a band.
 */
function floorPattern(dossier: ListingV1): RegExp {
  const fact = dossier.fields.floor_level;
  const known = fact?.state === "confirmed" ? /\d{1,3}[a-z]?/i.exec(String(fact.value))?.[0] : undefined;
  const n = known ?? "\\d{1,3}[a-z]?";
  const range = "\\s*(?:[-–—]|đến|tới|to)\\s*\\d";
  const before = `(?:tầng|tang|lầu|lau|floor|level|storey|fl\\.?)\\s*(?:thứ|số|no\\.?|number|:|#)?\\s*${n}(?![\\p{L}\\p{N}])(?!${range})`;
  const after = `(?<!\\d\\s*(?:[-–—]|to)\\s*)(?<![\\p{L}\\p{N}])${n}(?:st|nd|rd|th)[\\s-]*(?:floor|level|storey)`;
  return new RegExp(`(?<![\\p{L}\\p{N}])${before}|${after}`, "iu");
}

function containsAny(text: string | undefined, secrets: Secrets): boolean {
  if (!text) return false;
  const lower = text.normalize("NFC").toLowerCase();
  return secrets.words.some((s) => lower.includes(s.toLowerCase())) || secrets.floor.test(lower);
}

function i18nContains(value: { vi: string; en: string } | undefined, secrets: Secrets) {
  return Boolean(value) && (containsAny(value!.vi, secrets) || containsAny(value!.en, secrets));
}

/**
 * Returns a deep-copied dossier safe for public projection.
 * Pure and idempotent; the input is never mutated.
 */
export function toPublicDossier(
  input: ListingV1,
  dbPrecision?: UnitPrecision | null,
): ListingV1 {
  const dossier: ListingV1 = structuredClone(input);
  const precision = stricterPrecision(dossier.unit_precision, dbPrecision ?? null);
  dossier.unit_precision = precision;
  if (precision === "exact") return dossier;

  const secrets = secretStrings(input);

  dossier.fields.unit_number = WITHHELD;
  dossier.fields.floor_level = WITHHELD;
  if (precision === "hidden") {
    dossier.fields.floor_band = WITHHELD;
    delete dossier.coordinates;
  }

  const plan = dossier.fields.plan_status;
  if (plan && plan.state === "confirmed") {
    delete plan.stack;
    if (plan.display && i18nContains(plan.display, secrets)) delete plan.display;
    if (plan.source && containsAny(plan.source, secrets)) delete plan.source;
  }

  // Lister-provided prose that would reveal a withheld identifier is dropped; the
  // page falls back to building/project wording assembled from safe facts.
  if (dossier.title && i18nContains(dossier.title, secrets)) delete dossier.title;

  for (const [key, fact] of Object.entries(dossier.fields)) {
    if (fact.state !== "confirmed" && fact.state !== "excluded") continue;
    if (fact.display && i18nContains(fact.display, secrets)) {
      dossier.fields[key] = WITHHELD;
      continue;
    }
    if (fact.note) {
      const n = fact.note;
      if (typeof n === "string" ? containsAny(n, secrets) : i18nContains(n, secrets)) delete fact.note;
    }
    if (fact.state === "confirmed" && typeof fact.value === "object" && fact.value !== null) {
      if (containsAny(JSON.stringify(fact.value), secrets)) dossier.fields[key] = WITHHELD;
    } else if (fact.state === "confirmed" && typeof fact.value === "string" && containsAny(fact.value, secrets)) {
      dossier.fields[key] = WITHHELD;
    }
  }

  for (const media of dossier.media) {
    if (containsAny(media.short_description, secrets)) delete media.short_description;
    if (containsAny(media.short_description_vi, secrets)) delete media.short_description_vi;
    if (containsAny(media.poster_url, secrets)) delete media.poster_url;
    if (containsAny(media.thumbnail_url, secrets)) delete media.thumbnail_url;
  }
  if (dossier.tour) {
    dossier.tour.views = dossier.tour.views.map((v) =>
      i18nContains(v.label, secrets) ? { ...v, label: { vi: v.id, en: v.id } } : v,
    );
  }
  for (const [key, calc] of Object.entries(dossier.calc)) {
    if (calc.display && i18nContains(calc.display, secrets)) delete dossier.calc[key].display;
  }
  dossier.faq = dossier.faq.filter(
    (f) => !i18nContains(f.question, secrets) && !i18nContains(f.answer, secrets),
  );
  for (const [key, caveat] of Object.entries(dossier.caveats)) {
    if (i18nContains(caveat, secrets)) delete dossier.caveats[key];
  }
  return dossier;
}
