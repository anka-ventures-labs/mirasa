/**
 * Search and share projection (§3.4.8): Schema.org JSON-LD and Open Graph / Twitter tags.
 *
 * Pure functions of the *public* dossier (always pass the output of `toPublicDossier`).
 * Only `confirmed` facts are emitted; `excluded` only where Schema.org has a negative
 * (`valueAddedTaxIncluded: false`, `petsAllowed: false`); `unknown` and `withheld` are
 * omitted, never defaulted.
 */
import type { Metadata } from "next";
import { getCopy, interpolate } from "./copy";
import { DEFAULT_PROJECTION_CONFIG, type ProjectionConfig } from "./config";
import { confirmedNumber, confirmedString, factDisplay, formatMoney, formatNumber, isoDatePart, placeName } from "./format";
import { ogImageUrl } from "./media";
import type { ListingV1, Locale } from "./schema";

// Schema.org / GoodRelations vocabulary (machine terms, not user-facing copy).
const LEASE_OUT = "http://purl.org/goodrelations/v1#LeaseOut";
const SELL = "http://purl.org/goodrelations/v1#Sell";

/**
 * Connective words for the Vietnamese JSON-LD `name`/`description`, fixed by the
 * checked-in expectation `contracts/fixtures/zr3-1615.jsonld.expected.json`.
 * TODO(A2/Neon): lock these as `listing.jsonld_templates` in copy.json; the VI
 * `og_templates.lease_title` uses " · " where the JSON-LD fixture uses ", ".
 */
const JSONLD_VI = {
  leaseName: "Cho thuê căn hộ {beds}PN {title}, {subdivision}",
  saleName: "Bán căn hộ {beds}PN {title}, {subdivision}",
  apartment: "Căn hộ",
  at: "tại",
  rent: "Giá thuê",
  salePrice: "Giá bán",
  deposit: "đặt cọc",
  advance: "thanh toán trước",
} as const;

export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;

export function canonicalUrl(dossier: ListingV1, config: ProjectionConfig, locale: Locale = "vi"): string {
  const base = `${config.appOrigin.replace(/\/+$/, "")}/p/${dossier.slug}`;
  return locale === "en" ? `${base}?lang=en` : base;
}

function isLease(dossier: ListingV1): boolean {
  return dossier.property_type === "ResidentialLease";
}

function hasExactUnit(dossier: ListingV1): boolean {
  return dossier.unit_precision === "exact" && Boolean(dossier.title);
}

/** Building, project, district, city — confirmed displays, in that order. */
function locationParts(dossier: ListingV1, locale: Locale): string[] {
  return ["building_name", "subdivision_name", "district", "city"]
    .map((k) => factDisplay(dossier.fields[k], locale))
    .filter((s): s is string => Boolean(s));
}

function feeNoteText(dossier: ListingV1, locale: Locale): string | null {
  const fees = dossier.fields.taxes_and_fees_included;
  if (!fees || (fees.state !== "confirmed" && fees.state !== "excluded")) return null;
  if (fees.note_ref) {
    const referenced = factDisplay(dossier.fields[fees.note_ref], locale);
    if (referenced) return referenced;
  }
  return factDisplay(fees, locale);
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export function buildJsonLd(
  dossier: ListingV1,
  config: ProjectionConfig = DEFAULT_PROJECTION_CONFIG,
): Record<string, Json> | null {
  if (dossier.noindex) return null;
  const url = canonicalUrl(dossier, config);
  const apartmentId = `${url}#apartment`;
  const f = dossier.fields;
  const lease = isLease(dossier);

  const beds = confirmedNumber(dossier, "bedrooms_total");
  const baths = confirmedNumber(dossier, "bathrooms_total_integer");
  const area = confirmedNumber(dossier, "living_area");
  const price = confirmedNumber(dossier, "list_price");
  const priceFact = f.list_price?.state === "confirmed" ? f.list_price : null;
  const currency = priceFact?.currency ?? "VND";
  const building = confirmedString(dossier, "building_name");
  const subdivision = confirmedString(dossier, "subdivision_name");
  const district = confirmedString(dossier, "district");
  const city = confirmedString(dossier, "city");

  // name
  let name: string;
  const subdivisionDisplay = placeName(f.subdivision_name, "vi") ?? subdivision ?? "";
  if (beds !== null && hasExactUnit(dossier)) {
    name = interpolate(lease ? JSONLD_VI.leaseName : JSONLD_VI.saleName, {
      beds,
      title: dossier.title!.vi,
      subdivision: subdivisionDisplay,
    });
  } else if (beds !== null) {
    const og = getCopy("vi").listing.og_templates;
    name = interpolate(lease ? og.lease_title_no_unit : og.sale_title_no_unit, {
      beds,
      building: placeName(f.building_name, "vi") ?? "",
      subdivision: subdivisionDisplay,
    });
  } else {
    name = locationParts(dossier, "vi").join(", ");
  }

  // description
  const sentences: string[] = [];
  const sizeParts = ["bedrooms_total", "bathrooms_total_integer", "living_area"]
    .map((k) => factDisplay(f[k], "vi"))
    .filter((s): s is string => Boolean(s));
  const location = locationParts(dossier, "vi").join(", ");
  if (sizeParts.length || location) {
    const head = [JSONLD_VI.apartment, sizeParts.join(", ")].filter(Boolean).join(" ");
    sentences.push(location ? `${head} ${JSONLD_VI.at} ${location}.` : `${head}.`);
  }
  const priceDisplay = factDisplay(f.list_price, "vi");
  if (priceDisplay) {
    const parts = [`${lease ? JSONLD_VI.rent : JSONLD_VI.salePrice} ${priceDisplay}`];
    const dep = lease ? factDisplay(f.deposit_months, "vi") : null;
    const adv = lease ? factDisplay(f.advance_payment_months, "vi") : null;
    if (dep && f.deposit_months?.state === "confirmed") parts.push(`${JSONLD_VI.deposit} ${dep}`);
    if (adv && f.advance_payment_months?.state === "confirmed") parts.push(`${JSONLD_VI.advance} ${adv}`);
    sentences.push(`${parts.join(", ")}.`);
  }
  const fee = feeNoteText(dossier, "vi");
  if (fee) sentences.push(/[.!?]$/.test(fee) ? fee : `${fee}.`);

  const apartment: Record<string, Json> = {
    "@type": "Apartment",
    "@id": apartmentId,
    name: dossier.title?.vi ?? name,
  };
  if (beds !== null) apartment.numberOfBedrooms = beds;
  if (baths !== null) apartment.numberOfBathroomsTotal = baths;
  if (area !== null) {
    const units = f.living_area?.state === "confirmed" ? f.living_area.units : undefined;
    apartment.floorSize = {
      "@type": "QuantitativeValue",
      value: area,
      unitCode: units === "SquareFeet" ? "FTK" : "MTK",
    };
  }
  const floor = confirmedNumber(dossier, "floor_level");
  if (dossier.unit_precision === "exact" && floor !== null) apartment.floorLevel = String(floor);

  const pets = f.pet_policy;
  if (pets?.state === "excluded") apartment.petsAllowed = false;
  else if (pets?.state === "confirmed" && typeof pets.value === "string") {
    if (pets.value === "not_allowed") apartment.petsAllowed = false;
    else if (["allowed", "cats_only", "small_pets"].includes(pets.value)) apartment.petsAllowed = true;
  }

  const street = [building, subdivision].filter(Boolean).join(", ");
  const address: Record<string, Json> = { "@type": "PostalAddress" };
  if (street) address.streetAddress = street;
  if (district) address.addressLocality = district;
  if (city) address.addressRegion = city;
  address.addressCountry = "VN";
  apartment.address = address;

  const ld: Record<string, Json> = {
    "@context": "https://schema.org",
    "@type": "RealEstateListing",
    "@id": url,
    url,
    name,
  };
  if (sentences.length) ld.description = sentences.join(" ");
  ld.inLanguage = "vi";
  const posted = isoDatePart(dossier.published_at);
  if (posted) ld.datePosted = posted;
  const image = ogImageUrl(dossier, config.assetBase);
  if (image) ld.image = [image];
  ld.mainEntity = apartment;

  if (price !== null && priceFact) {
    const monthly = priceFact.frequency === "Monthly";
    const rent: Record<string, Json> = {
      "@type": "UnitPriceSpecification",
      name: lease ? "Monthly rent" : "List price",
      price,
      priceCurrency: currency,
    };
    if (monthly) rent.unitCode = "MON";
    const fees = f.taxes_and_fees_included;
    if (fees?.state === "excluded") rent.valueAddedTaxIncluded = false;
    else if (fees?.state === "confirmed" && fees.value === true) rent.valueAddedTaxIncluded = true;
    const specs: Json[] = [rent];
    if (lease && monthly) {
      const dep = confirmedNumber(dossier, "deposit_months");
      const adv = confirmedNumber(dossier, "advance_payment_months");
      const months = (n: number) => `${n} ${n === 1 ? "month" : "months"}`;
      if (dep !== null)
        specs.push({
          "@type": "PriceSpecification",
          name: `Security deposit (${months(dep)})`,
          price: dep * price,
          priceCurrency: currency,
        });
      if (adv !== null)
        specs.push({
          "@type": "PriceSpecification",
          name: `Rent paid in advance (${months(adv)})`,
          price: adv * price,
          priceCurrency: currency,
        });
    }
    ld.offers = {
      "@type": "Offer",
      itemOffered: { "@id": apartmentId },
      businessFunction: lease ? LEASE_OUT : SELL,
      priceSpecification: specs,
    };
  }
  return ld;
}

/**
 * Serialize JSON for insertion inside `<script type="application/ld+json">`.
 * Escapes `<`, `>`, `&` and the JS line separators so no owner-provided string can
 * close the script element or open a new one.
 */
export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

// ---------------------------------------------------------------------------
// Open Graph / Twitter
// ---------------------------------------------------------------------------

export type ShareMetadata = {
  title: string;
  description: string;
  canonical: string;
  alternates: { vi: string; en: string };
  robots: "index,follow" | "noindex,nofollow";
  og: {
    type: "website";
    title: string;
    description: string;
    url: string;
    site_name: string;
    locale: "vi_VN" | "en_US";
    locale_alternate: "vi_VN" | "en_US";
    image: { url: string; width: number; height: number } | null;
  };
  twitter: { card: "summary_large_image"; title: string; description: string; image: string | null };
};

export function listingDisplayTitle(dossier: ListingV1, locale: Locale): string {
  const t = getCopy(locale).listing.og_templates;
  const f = dossier.fields;
  const beds = confirmedNumber(dossier, "bedrooms_total");
  const lease = isLease(dossier);
  const subdivision = placeName(f.subdivision_name, locale) ?? "";
  const building = placeName(f.building_name, locale) ?? "";
  if (beds === null) {
    return (hasExactUnit(dossier) ? dossier.title![locale] : null) ?? [building, subdivision].filter(Boolean).join(", ");
  }
  if (hasExactUnit(dossier)) {
    return interpolate(lease ? t.lease_title : t.sale_title, {
      beds,
      title: dossier.title![locale],
      subdivision,
    });
  }
  return interpolate(lease ? t.lease_title_no_unit : t.sale_title_no_unit, { beds, building, subdivision });
}

export function listingShareDescription(dossier: ListingV1, locale: Locale): string {
  const copy = getCopy(locale).listing;
  const t = copy.og_templates;
  const beds = confirmedNumber(dossier, "bedrooms_total");
  const baths = confirmedNumber(dossier, "bathrooms_total_integer");
  const area = confirmedNumber(dossier, "living_area");
  const location = locationParts(dossier, locale).join(", ");
  if (beds === null || baths === null || area === null) {
    return [copy.hero.eyebrow, location].filter(Boolean).join(" · ");
  }
  const priceFact = dossier.fields.list_price;
  const fee = feeNoteText(dossier, locale);
  const base = { beds, baths, area: formatNumber(area, locale), location };
  if (
    isLease(dossier) &&
    priceFact?.state === "confirmed" &&
    typeof priceFact.value === "number" &&
    priceFact.frequency === "Monthly" &&
    fee
  ) {
    const feeShort = factDisplay(dossier.fields.taxes_and_fees_included, locale) ?? fee;
    return interpolate(t.lease_description_with_price, {
      ...base,
      price: formatMoney(priceFact.value, priceFact.currency ?? "VND", locale),
      fee_note: feeShort,
    });
  }
  return interpolate(t.lease_description_no_price, base);
}

export function buildShareMetadata(
  dossier: ListingV1,
  locale: Locale,
  config: ProjectionConfig = DEFAULT_PROJECTION_CONFIG,
): ShareMetadata {
  const title = listingDisplayTitle(dossier, locale);
  const description = listingShareDescription(dossier, locale);
  const canonical = canonicalUrl(dossier, config, locale);
  const image = ogImageUrl(dossier, config.assetBase);
  const siteName = getCopy(locale).listing.og_templates.site_name;
  return {
    title,
    description,
    canonical,
    alternates: { vi: canonicalUrl(dossier, config, "vi"), en: canonicalUrl(dossier, config, "en") },
    robots: dossier.noindex ? "noindex,nofollow" : "index,follow",
    og: {
      type: "website",
      title,
      description,
      url: canonical,
      site_name: siteName,
      locale: locale === "en" ? "en_US" : "vi_VN",
      locale_alternate: locale === "en" ? "vi_VN" : "en_US",
      image: image ? { url: image, width: OG_IMAGE_WIDTH, height: OG_IMAGE_HEIGHT } : null,
    },
    twitter: { card: "summary_large_image", title, description, image },
  };
}

/** Flat `<meta>` list, used by tests and by the checked-in expectation comparison. */
export function shareMetaTags(meta: ShareMetadata): Array<{ key: string; content: string }> {
  const tags: Array<{ key: string; content: string }> = [
    { key: "og:type", content: meta.og.type },
    { key: "og:title", content: meta.og.title },
    { key: "og:description", content: meta.og.description },
    { key: "og:url", content: meta.og.url },
    { key: "og:site_name", content: meta.og.site_name },
    { key: "og:locale", content: meta.og.locale },
    { key: "og:locale:alternate", content: meta.og.locale_alternate },
  ];
  if (meta.og.image) {
    tags.push(
      { key: "og:image", content: meta.og.image.url },
      { key: "og:image:width", content: String(meta.og.image.width) },
      { key: "og:image:height", content: String(meta.og.image.height) },
    );
  }
  tags.push(
    { key: "twitter:card", content: meta.twitter.card },
    { key: "twitter:title", content: meta.twitter.title },
    { key: "twitter:description", content: meta.twitter.description },
  );
  if (meta.twitter.image) tags.push({ key: "twitter:image", content: meta.twitter.image });
  return tags;
}

export function toNextMetadata(meta: ShareMetadata, appOrigin: string): Metadata {
  const noindex = meta.robots.startsWith("noindex");
  return {
    metadataBase: new URL(appOrigin),
    title: meta.title,
    description: meta.description,
    alternates: { canonical: meta.canonical, languages: { vi: meta.alternates.vi, en: meta.alternates.en } },
    robots: noindex ? { index: false, follow: false } : { index: true, follow: true },
    openGraph: {
      type: "website",
      title: meta.og.title,
      description: meta.og.description,
      url: meta.og.url,
      siteName: meta.og.site_name,
      locale: meta.og.locale,
      alternateLocale: [meta.og.locale_alternate],
      images: meta.og.image ? [meta.og.image] : undefined,
    },
    twitter: {
      card: "summary_large_image",
      title: meta.twitter.title,
      description: meta.twitter.description,
      images: meta.twitter.image ? [meta.twitter.image] : undefined,
    },
  };
}
