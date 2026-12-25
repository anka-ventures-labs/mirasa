/**
 * Page view model: every string `/p/[slug]` renders, derived from the *public* dossier
 * (output of `toPublicDossier`) plus locked copy. Components only lay this out, so the
 * privacy test can assert on one serialisable object as well as on the rendered HTML.
 */
import { fieldApplies, fieldLabel, getCopy, getFieldRegistry, interpolate, type CopyDictionary } from "./copy";
import type { ListingPageConfig } from "./config";
import {
  bytesToMb,
  factDisplay,
  factNote,
  formatListingDate,
  formatMoney,
  formatMoneyCompact,
  formatNumber,
  PLACE_KEY_SET,
  placeName,
} from "./format";
import { bundleUrl, mediaLabel, photoId, posterUrl, stillUrl, videoPosterUrl } from "./media";
import { listingDisplayTitle } from "./projection";
import type { FactEntry, ListingV1, Locale, MediaEntry } from "./schema";

export type FactRow = {
  key: string;
  label: string;
  value?: string;
  note?: string;
  provenance?: string;
};

export type PhotoView = {
  id: string;
  mediaKey: string;
  src: string;
  width: number;
  height: number;
  label: string;
  viewId: string | null;
  viewLabel: string | null;
};

export type TourView = { id: string; label: string };

export type ListingView = {
  locale: Locale;
  slug: string;
  title: string;
  shareTitle: string;
  eyebrow: string;
  location: string;
  dealLabel: string | null;
  price: { headline: string; suffix: string | null; exact: string | null; provenance: string | null } | null;
  terms: Array<{ label: string; value: string }>;
  moveIn: { label: string; value: string } | null;
  feeNote: { prefix: string; badge: string; text: string | null } | null;
  keyStats: Array<{ label: string; value: string }>;
  plan: {
    status: "verified" | "estimated";
    label: string;
    tooltip: string;
    source: { label: string; value: string } | null;
    stack: { label: string; value: string } | null;
  };
  dimensionCaveat: string;
  badges: string[];
  facts: { confirmed: FactRow[]; excluded: FactRow[]; unknown: FactRow[]; withheld: FactRow[] };
  photos: PhotoView[];
  video: { src: string; label: string; width: number | null; height: number | null; poster: string | null } | null;
  tour: {
    src: string;
    sizeMb: number | null;
    views: TourView[];
    /** A real photo. */
    poster: string | null;
    /** A picture taken inside the tour; the only one that may be labelled 3D. */
    still: string | null;
    bundleSha: string;
  } | null;
  faq: Array<{ id: string; question: string; answer: string }>;
};

/** Hero/headline fields that are rendered elsewhere rather than as fact rows. */
const NOT_A_ROW = new Set(["plan_status", "property_type", "property_sub_type"]);

type LabelTable = Record<string, string>;

function enumLabelTable(key: string, copy: CopyDictionary): LabelTable | null {
  const fs = copy.listing.fact_states;
  switch (key) {
    case "floor_band":
      return fs.floor_band_labels;
    case "furnishing_level":
      return fs.furnishing_labels;
    case "pet_policy":
      return fs.pet_policy_labels;
    case "parking_policy":
      return fs.parking_policy_labels;
    case "legal_status":
      return fs.legal_status_labels;
    case "balcony_direction":
    case "main_door_direction":
      return fs.direction_labels;
    case "smoking_policy":
      return fs.smoking_policy_labels;
    case "sublease_policy":
      return fs.sublease_policy_labels;
    default:
      return null;
  }
}

/** Locked labels for a field's stored options, or null when it has none. */
export function factOptionLabels(key: string, locale: Locale): Record<string, string> | null {
  const copy = getCopy(locale);
  if (key === "utilities") return copy.listing.fact_states.utilities_labels;
  if (key === "building_amenities") return copy.listing.fact_states.building_amenities_labels;
  if (key === "property_type") return copy.listing.fact_states.property_type_labels;
  if (key === "property_sub_type") return copy.listing.fact_states.property_sub_type_labels;
  return enumLabelTable(key, copy);
}

/** Set-valued facts store enum keys; their recorded display may be the raw keys joined. */
function enumSetText(key: string, value: unknown, locale: Locale): string | null {
  const table = key === "utilities" || key === "building_amenities" ? factOptionLabels(key, locale) : null;
  if (!table || !Array.isArray(value) || !value.length) return null;
  const labels = value.map((v) => (typeof v === "string" ? table[v] : undefined));
  return labels.every((l): l is string => Boolean(l)) ? labels.join(", ") : null;
}

/** Item lists hold strings or `{ vi, en }`-style entries. */
function itemListText(value: unknown[], locale: Locale): string | null {
  const items = value.map((item) => {
    if (typeof item === "string") return item;
    if (!item || typeof item !== "object") return null;
    const r = item as Record<string, unknown>;
    const text = r.item ?? r[locale] ?? r[`label_${locale}`] ?? r[`name_${locale}`] ?? r.label ?? r.name;
    if (typeof text === "string") return text;
    const nested = text && typeof text === "object" ? (text as Record<string, unknown>)[locale] : null;
    return typeof nested === "string" ? nested : null;
  });
  const known = items.filter((i): i is string => Boolean(i));
  return known.length ? known.join(", ") : null;
}

/** Localised room name for a tour view: the locked table first, then the dossier's label. */
export function roomLabel(viewId: string, fallback: string, locale: Locale): string {
  return (getCopy(locale).listing.room_labels as LabelTable)[viewId] ?? fallback;
}

/** The fact's own locked display; else a registry label for enums; else the number. */
export function factValueText(key: string, fact: FactEntry, locale: Locale): string | null {
  if (fact.state === "confirmed") {
    const set = enumSetText(key, fact.value, locale);
    if (set) return set;
    // Recorded date displays are ISO strings.
    if (key === "availability_date" && typeof fact.value === "string") {
      const date = formatListingDate(fact.value, locale);
      if (date) return date;
    }
  }
  const display = factDisplay(fact, locale);
  if (display) return display;
  if (fact.state !== "confirmed") return null;
  const v = fact.value;
  if (Array.isArray(v)) return itemListText(v, locale);
  if (typeof v === "string") {
    if (PLACE_KEY_SET.has(key)) return v;
    const table = enumLabelTable(key, getCopy(locale));
    return table?.[v] ?? null;
  }
  if (typeof v === "number") return formatNumber(v, locale);
  if (v && typeof v === "object" && "vi" in v && "en" in v) {
    const t = v as { vi: unknown; en: unknown };
    return typeof t[locale] === "string" ? (t[locale] as string) : null;
  }
  return null;
}

/** Some published media carry the English caption in both languages. */
function untranslated(m: { short_description?: string; short_description_vi?: string }, locale: Locale): boolean {
  return locale === "vi" && (!m.short_description_vi || m.short_description_vi === m.short_description);
}

export function buildListingView(
  dossier: ListingV1,
  locale: Locale,
  config: Pick<ListingPageConfig, "assetBase" | "toursOrigin">,
): ListingView {
  const copy = getCopy(locale);
  const L = copy.listing;
  const f = dossier.fields;
  const provLabel = (p: string | undefined) =>
    p ? ((L.fact_states.provenance_labels as LabelTable)[p] ?? null) : null;

  // Location line: project · district · city (building is part of the title).
  const location = ["subdivision_name", "district", "city"]
    .map((k) => placeName(f[k], locale))
    .filter((s): s is string => Boolean(s))
    .join(" · ");

  const dealLabel =
    [factDisplay(f.property_type, locale), factDisplay(f.property_sub_type, locale)]
      .filter(Boolean)
      .join(" · ") || null;

  // Price
  let price: ListingView["price"] = null;
  const pf = f.list_price;
  if (pf?.state === "confirmed" && typeof pf.value === "number") {
    const monthly = pf.frequency === "Monthly";
    price = {
      headline: formatMoneyCompact(pf.value, pf.currency ?? "VND", locale),
      suffix: monthly ? L.hero.price_suffix_monthly : null,
      exact: factDisplay(pf, locale) ?? formatMoney(pf.value, pf.currency ?? "VND", locale),
      provenance: provLabel(pf.provenance),
    };
  }

  const terms: ListingView["terms"] = [];
  for (const key of ["deposit_months", "advance_payment_months", "min_lease_months"]) {
    const fact = f[key];
    if (fact?.state === "confirmed" && fieldApplies(key, dossier.property_type)) {
      const value = factValueText(key, fact, locale);
      if (value) terms.push({ label: fieldLabel(key, locale), value });
    }
  }

  const calc = dossier.calc.move_in_total;
  const moveIn = calc?.display ? { label: L.hero.move_in_total_label, value: calc.display[locale] } : null;

  // Fee note: excluded/confirmed taxes-and-fees, with the owner's referenced sentence.
  let feeNote: ListingView["feeNote"] = null;
  const fees = f.taxes_and_fees_included;
  const consumedNotes = new Set<string>();
  if (fees && (fees.state === "excluded" || fees.state === "confirmed")) {
    const badge = factDisplay(fees, locale) ?? fieldLabel("taxes_and_fees_included", locale);
    let text: string | null = null;
    if (fees.note_ref) {
      text = factValueText(fees.note_ref, f[fees.note_ref] ?? { state: "unknown" }, locale);
      if (text) consumedNotes.add(fees.note_ref);
    }
    text = text ?? factNote(fees, locale);
    feeNote = { prefix: L.hero.fee_caveat_prefix, badge, text };
  }

  const keyStats: ListingView["keyStats"] = [];
  for (const key of ["bedrooms_total", "bathrooms_total_integer", "living_area", "floor_level", "floor_band"]) {
    const fact = f[key];
    if (fact?.state !== "confirmed") continue;
    if (key === "floor_band" && f.floor_level?.state === "confirmed") continue;
    const value = factValueText(key, fact, locale);
    if (value) keyStats.push({ label: fieldLabel(key, locale), value });
  }

  // Plan badge: `verified` only when the operator recorded a verified plan.
  const ps = f.plan_status;
  const verified = ps?.state === "confirmed" && ps.value === "verified";
  const plan: ListingView["plan"] = {
    status: verified ? "verified" : "estimated",
    label: verified ? L.plan_badge.verified_label : L.plan_badge.estimated_label,
    tooltip: verified ? L.plan_badge.verified_tooltip : L.plan_badge.estimated_tooltip,
    source:
      verified && ps?.state === "confirmed" && ps.source
        ? { label: L.plan_badge.source_label, value: ps.source }
        : null,
    stack:
      verified && dossier.unit_precision === "exact" && ps?.state === "confirmed" && ps.stack
        ? { label: L.plan_badge.stack_label, value: ps.stack }
        : null,
  };

  // Fact rows grouped by state, in registry order.
  const facts: ListingView["facts"] = { confirmed: [], excluded: [], unknown: [], withheld: [] };
  for (const entry of getFieldRegistry()) {
    const key = entry.key;
    if (!fieldApplies(key, dossier.property_type) || NOT_A_ROW.has(key) || consumedNotes.has(key)) continue;
    const fact: FactEntry = f[key] ?? { state: "unknown" };
    const label = fieldLabel(key, locale);
    if (fact.state === "confirmed" || fact.state === "excluded") {
      const row: FactRow = { key, label };
      const value = factValueText(key, fact, locale);
      if (value) row.value = value;
      let note = factNote(fact, locale);
      if (!note && fact.note_ref && !consumedNotes.has(fact.note_ref)) {
        note = factValueText(fact.note_ref, f[fact.note_ref] ?? { state: "unknown" }, locale);
      }
      if (key === "taxes_and_fees_included" && feeNote?.text) note = feeNote.text;
      if (note) row.note = note;
      const prov = provLabel(fact.provenance);
      if (prov) row.provenance = prov;
      (fact.state === "confirmed" ? facts.confirmed : facts.excluded).push(row);
    } else if (fact.state === "withheld") {
      facts.withheld.push({ key, label });
    } else {
      // A confirmed exact floor makes the unknown band redundant (and vice versa).
      if (key === "floor_band" && f.floor_level?.state === "confirmed") continue;
      if (key === "floor_level" && f.floor_band?.state === "confirmed") continue;
      facts.unknown.push({ key, label });
    }
  }

  // Media (single pass over dossier.media)
  const views = dossier.tour?.views ?? [];
  const viewLabels = new Map(views.map((v) => [v.id, roomLabel(v.id, v.label[locale], locale)]));
  const photoEntries: MediaEntry[] = [];
  let videoMedia: MediaEntry | undefined;
  let tourMedia: MediaEntry | undefined;
  for (const m of dossier.media) {
    if (m.media_category === "Photo") {
      photoEntries.push(m);
    } else if (m.media_category === "Video") {
      if (!videoMedia || m.order < videoMedia.order) videoMedia = m;
    } else if (m.media_category === "UnbrandedVirtualTour") {
      if (!tourMedia || m.order < tourMedia.order) tourMedia = m;
    }
  }
  photoEntries.sort((a, b) => a.order - b.order);

  const photos: PhotoView[] = [];
  for (const m of photoEntries) {
    const id = photoId(m);
    const src = bundleUrl(dossier, config.assetBase, m.path);
    if (!id || !src) continue;
    const viewId = m.view_id && viewLabels.has(m.view_id) ? m.view_id : null;
    photos.push({
      id,
      mediaKey: m.media_key,
      src,
      width: m.image_width ?? 1600,
      height: m.image_height ?? 1200,
      label: (untranslated(m, locale) ? null : mediaLabel(m, locale)) || (viewId ? viewLabels.get(viewId)! : mediaLabel(m, locale)),
      viewId,
      viewLabel: viewId ? viewLabels.get(viewId)! : null,
    });
  }

  const videoSrc = videoMedia ? bundleUrl(dossier, config.assetBase, videoMedia.path) : null;
  const video =
    videoMedia && videoSrc
      ? {
          src: videoSrc,
          label: mediaLabel(videoMedia, locale),
          width: videoMedia.image_width ?? null,
          height: videoMedia.image_height ?? null,
          poster: videoPosterUrl(dossier, config.assetBase, videoMedia),
        }
      : null;

  const tourPath = tourMedia?.path ?? "godot/index.html";
  const tourSrc = dossier.tour ? bundleUrl(dossier, config.toursOrigin, tourPath) : null;
  const tour =
    dossier.tour && tourSrc
      ? {
          src: tourSrc,
          sizeMb: bytesToMb(dossier.tour.initial_bytes),
          views: views.map((v) => ({ id: v.id, label: viewLabels.get(v.id)! })),
          poster: posterUrl(dossier, config.assetBase),
          still: stillUrl(dossier, config.assetBase),
          bundleSha: dossier.tour.bundle_sha256,
        }
      : null;

  const badges: string[] = [];
  if (tour) badges.push(L.hero.tour_ready_badge);
  if (photos.length) badges.push(interpolate(L.hero.photos_count, { count: photos.length }));
  if (video) badges.push(L.hero.video_available);

  const shareTitle = listingDisplayTitle(dossier, locale);

  return {
    locale,
    slug: dossier.slug,
    title: dossier.title?.[locale] ?? shareTitle,
    shareTitle,
    eyebrow: L.hero.eyebrow,
    location,
    dealLabel,
    price,
    terms,
    moveIn,
    feeNote,
    keyStats,
    plan,
    dimensionCaveat: dossier.caveats.dimensions?.[locale] ?? L.hero.dimension_caveat,
    badges,
    facts,
    photos,
    video,
    tour,
    faq: dossier.faq.map((q) => ({ id: q.id, question: q.question[locale], answer: q.answer[locale] })),
  };
}
