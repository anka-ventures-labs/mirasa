/**
 * The listing's title and description, written from its confirmed facts. Nothing here is
 * typed by hand for one home: a fact that is unknown or withheld leaves its sentence out,
 * and the unit number is never part of either.
 */
import { getCopy, interpolate } from "./copy";
import { confirmedNumber, formatListingDate, formatMoneyCompact, placeName } from "./format";
import type { ListingV1 } from "./schema";
import { factValueText, type ListingView } from "./view-model";

/** The sentences say "căn hộ" and "flat". A house gets those that do not. */
const isFlat = (d: ListingV1) => d.property_sub_type === "Apartment" || d.property_sub_type === "Condominium";

/** When the building or the project is withheld, the title names the area instead. */
export function listingHeadline(dossier: ListingV1, view: ListingView): string {
  const P = getCopy(view.locale).portal;
  const f = dossier.fields;
  const lease = dossier.property_type === "ResidentialLease";
  const beds = confirmedNumber(dossier, "bedrooms_total");
  const building = placeName(f.building_name, view.locale);
  const project = placeName(f.subdivision_name, view.locale);
  if (!building || !project || !isFlat(dossier)) {
    return [building, project, placeName(f.district, view.locale), placeName(f.city, view.locale)].filter(Boolean).join(", ") || view.shareTitle;
  }
  if (beds === null) return interpolate(lease ? P.title_lease_basic : P.title_sale_basic, { building, project });
  return interpolate(lease ? P.title_lease : P.title_sale, { beds, building, project });
}

/** `brief` is for a card, which already shows the title, price, rooms, area and place. */
export function describeListing(dossier: ListingV1, view: ListingView, brief = false): string[] {
  const { locale } = view;
  const P = getCopy(locale).portal;
  const f = dossier.fields;
  const lease = dossier.property_type === "ResidentialLease";
  const text = (key: string) => (f[key]?.state === "confirmed" || f[key]?.state === "excluded" ? factValueText(key, f[key]!, locale) : null);
  const number = (key: string) => confirmedNumber(dossier, key);
  const out: string[] = [];
  const say = (template: string, values: Record<string, string | number | null>) => {
    if (Object.values(values).every((v) => v !== null && v !== "")) out.push(interpolate(template, values as Record<string, string | number>));
  };

  if (!brief && isFlat(dossier)) say(P.d_intro, {
    beds: number("bedrooms_total"),
    baths: number("bathrooms_total_integer"),
    building: text("building_name"),
    project: text("subdivision_name"),
    district: text("district"),
    city: text("city"),
  });
  const area = f.living_area;
  if (!brief) say(area?.state === "confirmed" && area.provenance === "verified_plan" ? P.d_area_plan : P.d_area, { area: text("living_area") });
  say(P.d_floor, { floor: text("floor_level") ?? text("floor_band") });
  say(P.d_furnishing, { furnishing: text("furnishing_level") });
  if (!brief && view.price) say(lease ? P.d_price_lease : P.d_price_sale, { price: `${view.price.headline}${view.price.suffix ?? ""}` });
  // The owner's own sentence about fees, never a general one: who pays differs per home.
  if (!brief) {
    if (view.feeNote?.text) out.push(view.feeNote.text);
    else if (f.taxes_and_fees_included?.state === "confirmed") out.push(P.d_fees_included);
  }
  const total = dossier.calc.move_in_total;
  if (lease && total) {
    say(P.d_movein, {
      total: formatMoneyCompact(total.value, total.currency ?? "VND", locale),
      deposit: number("deposit_months"),
      advance: number("advance_payment_months"),
    });
  }
  if (lease) say(P.d_min_term, { months: number("min_lease_months") });
  if (f.availability_date?.state === "confirmed" && typeof f.availability_date.value === "string") {
    say(P.d_available, { date: formatListingDate(f.availability_date.value, locale) });
  }
  if (lease) say(P.d_pets, { policy: text("pet_policy") });
  if (view.photos.length) say(view.video && view.tour ? P.d_media_all : P.d_media_photos, { photos: view.photos.length });
  return out;
}
