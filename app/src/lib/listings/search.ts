/**
 * Search over the public catalogue: the home page's query string in, matching homes out.
 *
 * Pure functions of public dossiers. A home whose fact is unknown or withheld never matches a
 * filter on that fact: the page must not hint at what the owner chose not to say.
 */
import { interpolate, type CopyDictionary } from "./copy";
import { confirmedNumber, PLACE_KEYS, placeName } from "./format";
import type { ListingV1 } from "./schema";

type PortalCopy = CopyDictionary["portal"];
type Raw = Record<string, string | string[] | undefined>;

export const DEALS = ["rent", "sale"] as const;
export type Deal = (typeof DEALS)[number];
export const SORTS = ["newest", "price_low", "price_high"] as const;
export type Sort = (typeof SORTS)[number];
export const HOME_TYPES = ["Apartment", "Condominium", "Townhouse", "SingleFamilyResidence"] as const;

/** Bands are written `from-to`; the lower end is included, the upper is not. */
const PRICE_BANDS: Record<Deal, string[]> = { rent: ["0-10", "10-15", "15-20", "20-"], sale: ["0-3", "3-5", "5-10", "10-"] };
const PRICE_UNIT: Record<Deal, number> = { rent: 1e6, sale: 1e9 };
const AREA_BANDS = ["0-50", "50-80", "80-100", "100-"];
const BEDS = ["1", "2", "3", "4+"];

export type SearchQuery = {
  deal: Deal;
  q: string;
  type: string;
  price: string;
  area: string;
  beds: string;
  tour: boolean;
  sort: Sort;
};

export type Option = { value: string; label: string };

const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
const pick = <T extends string>(v: string, allowed: readonly T[]): T | "" => ((allowed as readonly string[]).includes(v) ? (v as T) : "");

export function parseSearch(sp: Raw): SearchQuery {
  const deal = pick(one(sp.deal), DEALS) || "rent";
  return {
    deal,
    q: one(sp.q).slice(0, 80),
    type: pick(one(sp.type), HOME_TYPES),
    price: pick(one(sp.price), PRICE_BANDS[deal]),
    area: pick(one(sp.area), AREA_BANDS),
    beds: pick(one(sp.beds), BEDS),
    tour: one(sp.tour) === "1",
    sort: pick(one(sp.sort), SORTS) || "newest",
  };
}

export function isFiltered(s: SearchQuery): boolean {
  return Boolean(s.q || s.type || s.price || s.area || s.beds || s.tour);
}

/** Query string of a search, defaults left out. `patch` changes or clears single filters. */
export function searchParams(s: SearchQuery, patch: Partial<SearchQuery> = {}): string {
  const next = { ...s, ...patch };
  const p = new URLSearchParams();
  if (next.deal !== "rent") p.set("deal", next.deal);
  for (const k of ["q", "type", "price", "area", "beds"] as const) if (next[k]) p.set(k, next[k]);
  if (next.tour) p.set("tour", "1");
  if (next.sort !== "newest") p.set("sort", next.sort);
  return p.toString();
}

function bandLabel(band: string, copy: { under: string; range: string; over: string }): string {
  const [a, b] = band.split("-") as [string, string];
  if (a === "0") return interpolate(copy.under, { n: b });
  return b ? interpolate(copy.range, { a, b }) : interpolate(copy.over, { n: a });
}

export function searchOptions(deal: Deal, P: PortalCopy, typeLabels: Record<string, string>): Record<"type" | "price" | "area" | "beds", Option[]> {
  const price =
    deal === "rent"
      ? { under: P.price_under_m, range: P.price_range_m, over: P.price_over_m }
      : { under: P.price_under_b, range: P.price_range_b, over: P.price_over_b };
  const area = { under: P.area_under, range: P.area_range, over: P.area_over };
  return {
    type: HOME_TYPES.map((value) => ({ value, label: typeLabels[value] ?? value })),
    price: PRICE_BANDS[deal].map((value) => ({ value, label: bandLabel(value, price) })),
    area: AREA_BANDS.map((value) => ({ value, label: bandLabel(value, area) })),
    beds: BEDS.map((value) => ({ value, label: interpolate(value.endsWith("+") ? P.beds_plus : P.beds_n, { n: value.replace("+", "") }) })),
  };
}

/** Vietnamese is often typed without marks: `gia lam` finds Gia Lâm. */
export function plain(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[đĐ]/g, "d").toLowerCase();
}

export function dealOf(d: ListingV1): Deal {
  return d.property_type === "ResidentialLease" ? "rent" : "sale";
}

function inBand(value: number | null, band: string, unit = 1): boolean {
  if (!band) return true;
  if (value === null) return false;
  const [a, b] = band.split("-") as [string, string];
  return value >= Number(a) * unit && (!b || value < Number(b) * unit);
}

/** The price in VND, which the bands are in. Another currency is no answer to a band in millions. */
function priceVnd(d: ListingV1): number | null {
  const fact = d.fields.list_price;
  return fact?.state === "confirmed" && (fact.currency ?? "VND") === "VND" ? confirmedNumber(d, "list_price") : null;
}

function areaSqm(d: ListingV1): number | null {
  const fact = d.fields.living_area;
  const area = confirmedNumber(d, "living_area");
  return area !== null && fact?.state === "confirmed" && fact.units === "SquareFeet" ? area * 0.09290304 : area;
}

export function matches(d: ListingV1, s: SearchQuery): boolean {
  if (dealOf(d) !== s.deal) return false;
  if (s.type && d.property_sub_type !== s.type) return false;
  if (s.tour && !d.tour) return false;
  if (!inBand(priceVnd(d), s.price, PRICE_UNIT[s.deal])) return false;
  if (!inBand(areaSqm(d), s.area)) return false;
  if (s.beds) {
    const beds = confirmedNumber(d, "bedrooms_total");
    if (beds === null || (s.beds.endsWith("+") ? beds < parseInt(s.beds, 10) : beds !== Number(s.beds))) return false;
  }
  if (s.q) {
    const place = plain(PLACE_KEYS.flatMap((k) => [placeName(d.fields[k], "vi"), placeName(d.fields[k], "en")]).filter(Boolean).join(" "));
    if (!plain(s.q).split(/[\s,.]+/).filter(Boolean).every((word) => place.includes(word))) return false;
  }
  return true;
}

export function searchListings(all: readonly ListingV1[], s: SearchQuery): ListingV1[] {
  const found = all.filter((d) => matches(d, s));
  if (s.sort === "newest") return found; // The catalogue is already newest first.
  const dir = s.sort === "price_low" ? 1 : -1;
  // A home without a stated price in VND goes last either way.
  return [...found].sort((a, b) => {
    const [x, y] = [priceVnd(a), priceVnd(b)];
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return (x - y) * dir;
  });
}
