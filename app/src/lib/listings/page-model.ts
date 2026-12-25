/**
 * Layout model for `/p/[slug]`: decides where each fact lives so that it is stated once.
 *
 * Input is the privacy-filtered dossier and its `ListingView`; nothing here reads the raw
 * dossier. Three tiers govern what an *unknown* fact does:
 *   A  decision-critical: shown in its own section with "Ask owner"
 *   B  secondary: collected under one "{count} details not provided yet" disclosure
 *   C  catalogue detail: not mentioned until someone provides it
 * Confirmed, excluded and withheld facts always appear in their own section.
 */
import { fieldApplies, fieldLabel, getCopy, interpolate } from "./copy";
import { describeListing, listingHeadline } from "./describe";
import { confirmedNumber, factNote, formatListingDate, formatMoney, placeName } from "./format";
import type { FactEntry, ListingV1, Locale } from "./schema";
import { factValueText, roomLabel, type ListingView, type PhotoView } from "./view-model";

export type UnknownTier = "A" | "B" | "C";

export const TIER_A = [
  "management_fee_vnd",
  "utilities",
  "min_lease_months",
  "availability_date",
  "furnishing_level",
  "pet_policy",
  "parking_policy",
] as const;
export const TIER_B = ["balcony_direction", "main_door_direction", "parking_total", "smoking_policy", "sublease_policy"] as const;
export const TIER_C = ["furniture_items", "appliance_items", "stories_total", "building_amenities", "ward"] as const;

const TIER_A_SET: ReadonlySet<string> = new Set(TIER_A);
const TIER_B_SET: ReadonlySet<string> = new Set(TIER_B);
const TIER_C_SET: ReadonlySet<string> = new Set(TIER_C);

/** Tier of an unknown field, or null when the field is handled elsewhere (price, headline). */
export function unknownTier(key: string, locale: Locale, propertyType: string): UnknownTier | null {
  if (!fieldApplies(key, propertyType)) return null;
  // English readers are usually the ones who need residence registration.
  if (key === "foreigner_registration_supported") return locale === "en" ? "A" : "B";
  // Sale-only: ownership papers decide a purchase, and buyers weigh orientation heavily.
  if (key === "legal_status") return "A";
  if (propertyType === "Residential" && (key === "balcony_direction" || key === "main_door_direction")) return "A";
  if (TIER_A_SET.has(key)) return "A";
  if (TIER_B_SET.has(key)) return "B";
  if (TIER_C_SET.has(key)) return "C";
  return null;
}

export type DetailRow = {
  key: string;
  label: string;
  state: "confirmed" | "excluded" | "unknown" | "withheld";
  value: string | null;
  note: string | null;
  /** Shown only where it differs from the page-wide provenance note. */
  source: string | null;
  /** Prefilled question for "Ask owner" on unknown rows. */
  question: string | null;
};

export type KeyFact = { key: string; label: string; value: string; note: string | null };

export type Room = {
  id: string;
  label: string;
  /** Tour view that "Stand here in 3D" opens. */
  viewId: string | null;
  photos: PhotoView[];
};

export type PageModel = {
  headline: string;
  breadcrumb: string[];
  status: string;
  updated: string | null;
  planStamp: { status: "verified" | "estimated"; label: string; source: string | null; tooltip: string };
  renderCaption: string;
  keyFacts: KeyFact[];
  price: {
    label: string;
    headline: string | null;
    suffix: string | null;
    exact: string | null;
    perSqm: string | null;
    askLabel: string;
    askQuestion: string;
    fees: { state: "excluded" | "confirmed" | "unknown"; badge: string; text: string | null } | null;
    moveIn: { rows: Array<{ label: string; value: string }>; total: string | null } | null;
  };
  /** Building, project, district and city, as far as they are public. */
  address: string;
  description: string[];
  /** The description without what a card already shows. */
  summary: string[];
  /** Every stated fact, once, in the order a visitor decides by. */
  facts: DetailRow[];
  /** What nobody has stated yet, most important first; each with a question for the owner. */
  missing: DetailRow[];
  mapHref: string | null;
  /** Joined Tier A questions, for "ask about everything that is missing". */
  missingQuestion: string | null;
  rooms: Room[];
  /** Tour stops with no photograph; offered as 3D-only links. */
  roomsWithoutPhotos: Room[];
};

const HOME_KEYS = ["furnishing_level", "furniture_items", "appliance_items", "balcony_direction", "main_door_direction", "legal_status"];
const COST_KEYS = [
  "management_fee_vnd",
  "utilities",
  "min_lease_months",
  "availability_date",
  "pet_policy",
  "foreigner_registration_supported",
  "smoking_policy",
  "sublease_policy",
];
const BUILDING_KEYS = ["parking_policy", "parking_total", "building_amenities", "stories_total"];

/** Tour stops that belong to the same physical room. */
const ROOM_GROUPS: ReadonlyArray<readonly string[]> = [
  ["living_dining", "living", "dining", "tea"],
  ["kitchen", "galley"],
  ["balcony", "skyline"],
  ["master_bedroom", "master", "master_alcove", "alcove_shelf"],
  ["master_ensuite", "ensuite", "shower"],
  ["bedroom_2", "bedroom", "wardrobe"],
  ["bedroom_3"],
  ["common_wc", "common", "bathroom"],
  ["loggia"],
  ["entry", "console"],
];

const KNOWN_ROOM_IDS: ReadonlySet<string> = new Set(ROOM_GROUPS.flat());
const PLURAL_RE = /\(s\)/g;
const PLAN_SOURCE_PRIVATE_RE = /\d|floor|tầng|stack|trục/i;
const PLAN_SOURCE_PUBLISHED_RE = /^Published (.+?) sheet(?:, floors? (.+))?$/i;
const PLAN_SOURCE_AND_RE = /\s+and\s+/g;
const VI_CHARS_RE = /[À-ỹĐđ]/;

/** Locked English strings use "month(s)"; pick the right form for the number. */
function plural(text: string, n: number): string {
  return text.replace(PLURAL_RE, n === 1 ? "" : "s");
}

/**
 * Plan sources are recorded in English. Vietnamese pages translate the standard
 * "Published X sheet, floors …" form and otherwise fall back to the provenance label.
 * When the exact floor is private, a source naming floors would narrow it down: drop it.
 */
export function localizedPlanSource(source: string | null, locale: Locale, exact: boolean): string | null {
  if (!source) return null;
  if (!exact && PLAN_SOURCE_PRIVATE_RE.test(source)) return null;
  if (locale === "en") return source;
  const m = PLAN_SOURCE_PUBLISHED_RE.exec(source);
  if (m) return `Mặt bằng ${m[1]}${m[2] ? `, tầng ${m[2].replace(PLAN_SOURCE_AND_RE, " và ")}` : ""}`;
  if (VI_CHARS_RE.test(source)) return source;
  return getCopy("vi").listing.fact_states.provenance_labels.verified_plan;
}

export function groupRooms(view: ListingView, locale: Locale): { rooms: Room[]; roomsWithoutPhotos: Room[] } {
  const viewLabelById = new Map<string, string>();
  for (const v of view.tour?.views ?? []) {
    viewLabelById.set(v.id, v.label);
  }
  const photosByViewId = new Map<string, PhotoView[]>();
  const orphanPhotos: PhotoView[] = [];
  for (const p of view.photos) {
    if (!p.viewId) {
      orphanPhotos.push(p);
      continue;
    }
    let list = photosByViewId.get(p.viewId);
    if (!list) {
      list = [];
      photosByViewId.set(p.viewId, list);
    }
    list.push(p);
  }

  const extraIds = new Set<string>();
  for (const id of viewLabelById.keys()) {
    if (!KNOWN_ROOM_IDS.has(id)) extraIds.add(id);
  }
  for (const id of photosByViewId.keys()) {
    if (!KNOWN_ROOM_IDS.has(id)) extraIds.add(id);
  }

  const roomsWithPhotos: Room[] = [];
  const roomsWithoutPhotos: Room[] = [];
  const pushGroup = (group: readonly string[]) => {
    const photos: PhotoView[] = [];
    let firstPhotoId: string | null = null;
    let firstTourId: string | null = null;
    for (const id of group) {
      const gp = photosByViewId.get(id);
      if (gp?.length) {
        if (!firstPhotoId) firstPhotoId = id;
        photos.push(...gp);
      }
      if (!firstTourId && viewLabelById.has(id)) {
        firstTourId = id;
      }
    }
    if (!photos.length && !firstTourId) return;
    // Name the room after its photo when there is one, else after its main tour stop.
    const nameId = firstPhotoId ?? firstTourId!;
    const fallback = viewLabelById.get(nameId) ?? photos[0]?.label ?? nameId;
    const hasPrimaryPhoto = Boolean(photosByViewId.get(group[0]!)?.length);
    const room: Room = {
      id: group[0]!,
      label: roomLabel(group.length > 1 && !hasPrimaryPhoto ? nameId : group[0]!, fallback, locale),
      viewId: viewLabelById.has(nameId) ? nameId : firstTourId,
      photos,
    };
    if (photos.length) roomsWithPhotos.push(room);
    else roomsWithoutPhotos.push(room);
  };

  for (const group of ROOM_GROUPS) pushGroup(group);
  for (const id of extraIds) pushGroup([id]);
  for (const p of orphanPhotos) {
    roomsWithPhotos.push({ id: `photo-${p.id.slice(0, 12)}`, label: p.label, viewId: null, photos: [p] });
  }
  return { rooms: roomsWithPhotos, roomsWithoutPhotos };
}

export function buildPageModel(dossier: ListingV1, view: ListingView): PageModel {
  const locale = view.locale;
  const copy = getCopy(locale);
  const L = copy.listing;
  const f = dossier.fields;
  const lease = dossier.property_type === "ResidentialLease";
  const exact = dossier.unit_precision === "exact";
  const prefill = L.ask_owner.prefill_questions as Record<string, string>;
  const question = (key: string) => prefill[key] ?? `${fieldLabel(key, locale)}?`;

  // The registry names a field for both kinds of listing. A visitor reads the word for this one.
  const rowLabel = (key: string) =>
    key === "list_price" ? (lease ? L.rent_price_label : L.sale_price_label) : key === "property_sub_type" ? copy.portal.search_type : fieldLabel(key === "floor_band" ? "floor_level" : key, locale);
  // The fee note stands beside the price and in the description. The table does not say it again.
  const rowNote = (fact: FactEntry) => {
    const note = factNote(fact, locale);
    return note === view.feeNote?.text ? null : note;
  };

  const row = (key: string): DetailRow | null => {
    if (!fieldApplies(key, dossier.property_type)) return null;
    const fact: FactEntry = f[key] ?? { state: "unknown" };
    const base = { key, label: rowLabel(key), note: null, source: null, question: null };
    if (fact.state === "withheld") return { ...base, state: "withheld", value: L.price_panel.not_shown_publicly };
    if (fact.state === "unknown") {
      return unknownTier(key, locale, dossier.property_type) === "A"
        ? { ...base, state: "unknown", value: null, question: question(key) }
        : null;
    }
    const source =
      fact.provenance === "owner_intake"
        ? null
        : ((L.fact_states.provenance_labels as Record<string, string>)[fact.provenance] ?? null);
    return {
      ...base,
      state: fact.state,
      value: factValueText(key, fact, locale) ?? (fact.state === "excluded" ? L.fact_states.excluded_badge : null),
      note: rowNote(fact),
      source,
    };
  };
  const rows = (keys: string[]) => keys.map(row).filter((r): r is DetailRow => r !== null && (r.value !== null || r.state === "unknown"));

  const building = placeName(f.building_name, locale) ?? "";
  const subdivision = placeName(f.subdivision_name, locale) ?? "";
  const breadcrumb = [placeName(f.city, locale), placeName(f.district, locale), subdivision, building].filter((s): s is string => Boolean(s));

  // Key facts strip. The label is beside it, so "2 bedrooms" is just "2".
  const compact = (key: string, value: string) => (key === "living_area" ? value : String(confirmedNumber(dossier, key) ?? value));
  const keyFacts: KeyFact[] = [];
  for (const key of ["bedrooms_total", "bathrooms_total_integer", "living_area"]) {
    const fact = f[key];
    if (fact?.state !== "confirmed") continue;
    const value = factValueText(key, fact, locale);
    if (value) keyFacts.push({ key, label: fieldLabel(key, locale), value: compact(key, value), note: key === "living_area" && fact.provenance === "verified_plan" ? L.sections.from_floor_plan_note : null });
  }
  const floorKey = f.floor_level?.state === "confirmed" ? "floor_level" : f.floor_band?.state === "confirmed" ? "floor_band" : null;
  if (floorKey) {
    const value = factValueText(floorKey, f[floorKey]!, locale);
    if (value) keyFacts.push({ key: floorKey, label: rowLabel(floorKey), value, note: null });
  }

  // Price rail.
  const pf = f.list_price;
  const priceValue = pf?.state === "confirmed" && typeof pf.value === "number" ? pf.value : null;
  const currency = (pf?.state === "confirmed" && pf.currency) || "VND";
  const area = confirmedNumber(dossier, "living_area");
  const fees = f.taxes_and_fees_included;
  const priceLabel = lease ? L.rent_price_label : L.sale_price_label;
  const moveInRows: Array<{ label: string; value: string }> = [];
  if (lease) {
    for (const [key, line] of [
      ["deposit_months", L.price_panel.deposit_line],
      ["advance_payment_months", L.price_panel.advance_line],
    ] as const) {
      const months = confirmedNumber(dossier, key);
      if (months === null) continue;
      moveInRows.push({
        label: priceValue !== null ? plural(interpolate(line, { months }), months) : fieldLabel(key, locale),
        value: priceValue !== null ? formatMoney(priceValue * months, currency, locale) : (factValueText(key, f[key]!, locale) ?? String(months)),
      });
    }
  }
  const calc = dossier.calc.move_in_total;

  // Deposit and advance live in the rail when known; an unknown one is worth asking about.
  const missingTerms = lease
    ? ["deposit_months", "advance_payment_months"]
        .filter((k) => (f[k]?.state ?? "unknown") === "unknown")
        .map((k): DetailRow => ({ key: k, label: fieldLabel(k, locale), state: "unknown", value: null, note: null, source: null, question: question(k) }))
    : [];

  const home = rows(HOME_KEYS);
  const unit = f.unit_number;
  if (exact && unit?.state === "confirmed") {
    const r = row("unit_number");
    if (r) home.unshift(r);
  }
  const subType = row("property_sub_type");
  if (subType?.state === "confirmed") home.unshift({ ...subType, source: null });
  if ((f.living_area?.state ?? "unknown") === "unknown") {
    home.push({ key: "living_area", label: fieldLabel("living_area", locale), state: "unknown", value: null, note: null, source: null, question: `${fieldLabel("living_area", locale)}?` });
  }
  const costs = [...missingTerms, ...rows(COST_KEYS)];

  const areaText = ["ward", "district", "city"].map((k) => placeName(f[k], locale)).filter(Boolean).join(", ");
  const buildingRows: DetailRow[] = [];
  for (const key of ["subdivision_name", "building_name"]) {
    const r = row(key);
    if (r?.state === "confirmed") buildingRows.push({ ...r, source: null });
  }
  if (areaText) buildingRows.push({ key: "area", label: L.sections.area_label, state: "confirmed", value: areaText, note: null, source: null, question: null });
  buildingRows.push(...rows(BUILDING_KEYS));

  const moreUnknown: DetailRow[] = [...TIER_B, "foreigner_registration_supported"]
    .filter((k) => (f[k]?.state ?? "unknown") === "unknown" && unknownTier(k, locale, dossier.property_type) === "B")
    .map((k) => ({ key: k, label: fieldLabel(k, locale), state: "unknown", value: null, note: null, source: null, question: question(k) }));

  const tierA = [...home, ...costs, ...buildingRows].filter((r) => r.state === "unknown");
  let missingQuestion = "";
  for (const r of tierA) {
    const next = missingQuestion ? `${missingQuestion}\n${r.question}` : r.question!;
    if (next.length > 500) break;
    missingQuestion = next;
  }

  const updated = formatListingDate(dossier.modification_timestamp, locale);
  const place = [building, subdivision, placeName(f.district, locale), placeName(f.city, locale)].filter(Boolean).join(", ");

  const known = (r: DetailRow | null): r is DetailRow => r !== null && r.state !== "unknown" && r.value !== null;
  const facts = [
    ...["list_price", "living_area", "bedrooms_total", "bathrooms_total_integer", f.floor_level?.state === "confirmed" || f.floor_band?.state !== "confirmed" ? "floor_level" : "floor_band"].map(row),
    ...(lease ? ["deposit_months", "advance_payment_months"].map(row) : []),
    row("taxes_and_fees_included"),
    ...home,
    ...costs,
    ...buildingRows,
  ].filter(known);

  return {
    headline: listingHeadline(dossier, view),
    breadcrumb,
    status: lease ? L.sections.status_for_rent : L.sections.status_for_sale,
    updated: updated ? interpolate(L.sections.updated_at, { date: updated }) : null,
    planStamp: {
      status: view.plan.status,
      label: view.plan.label,
      source: localizedPlanSource(view.plan.source?.value ?? null, locale, exact),
      tooltip: view.plan.tooltip,
    },
    renderCaption: view.plan.status === "verified" ? L.media.render_3d_plan_caption : L.media.render_3d_media_caption,
    keyFacts,
    price: {
      label: priceLabel,
      headline: view.price?.headline ?? null,
      suffix: view.price?.suffix ?? null,
      exact: view.price?.exact ?? null,
      perSqm: !lease && priceValue !== null && area ? interpolate(L.price_panel.price_per_sqm, { price: formatMoney(Math.round(priceValue / area), currency, locale) }) : null,
      askLabel: L.price_panel.price_ask_owner,
      askQuestion: `${priceLabel}?`,
      fees: view.feeNote
        ? { state: fees?.state === "confirmed" ? "confirmed" : "excluded", badge: view.feeNote.badge, text: view.feeNote.text }
        : priceValue !== null && (fees?.state ?? "unknown") === "unknown"
          ? { state: "unknown", badge: L.price_panel.fees_unclear, text: null }
          : null,
      moveIn: moveInRows.length
        ? { rows: moveInRows, total: calc && moveInRows.length === 2 ? formatMoney(calc.value, calc.currency ?? "VND", locale) : null }
        : null,
    },
    address: place,
    description: describeListing(dossier, view),
    summary: describeListing(dossier, view, true),
    facts,
    missing: [...tierA, ...moreUnknown],
    mapHref: place ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}` : null,
    missingQuestion: missingQuestion || null,
    ...groupRooms(view, locale),
  };
}
