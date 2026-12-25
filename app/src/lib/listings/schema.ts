/**
 * Zod schema for the public `mirasa.listing/1` dossier (§3.4, contracts/mirasa.listing-1.schema.json).
 *
 * This is the read-side validator used by the public page loader. It is intentionally
 * strict about the shapes the page renders (fact states, media, tour) so a malformed
 * dossier fails closed (404) instead of rendering partial or private data.
 */
import { z } from "zod";

export const LOCALES = ["vi", "en"] as const;
export type Locale = (typeof LOCALES)[number];

export const i18nText = z.object({
  vi: z.string().min(1).max(2000),
  en: z.string().min(1).max(2000),
});
export type I18nText = z.infer<typeof i18nText>;

export const provenance = z.enum([
  "owner_intake",
  "owner_qa_reply",
  "verified_plan",
  "media_observed",
  "operator",
  "system_default",
]);
export type Provenance = z.infer<typeof provenance>;

const note = z.union([z.string().min(1).max(500), i18nText]);
const fieldRef = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

const confirmedValue = z.union([
  z.string().min(1),
  z.number(),
  z.literal(true),
  i18nText,
  z.array(z.union([z.string(), z.object({}).passthrough()])),
  z.object({}).passthrough(),
]);

export const confirmedFact = z
  .object({
    state: z.literal("confirmed"),
    value: confirmedValue,
    provenance,
    display: i18nText.optional(),
    note: note.optional(),
    note_ref: fieldRef.optional(),
    confirmed_at: z.string().optional(),
    source_ref: z.string().min(1).max(256).optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    frequency: z.enum(["Monthly", "OneTime", "Quarterly", "Annually"]).optional(),
    units: z.enum(["SquareMeters", "SquareFeet"]).optional(),
    stack: z.string().min(1).max(32).optional(),
    source: z.string().min(1).max(500).optional(),
  })
  .strict();

export const excludedFact = z
  .object({
    state: z.literal("excluded"),
    value: z.union([z.literal(false), z.null()]).optional(),
    provenance,
    display: i18nText.optional(),
    note: note.optional(),
    note_ref: fieldRef.optional(),
    confirmed_at: z.string().optional(),
    source_ref: z.string().min(1).max(256).optional(),
  })
  .strict();

export const unknownFact = z.object({ state: z.literal("unknown") }).strict();
export const withheldFact = z.object({ state: z.literal("withheld") }).strict();

export const factEntry = z.discriminatedUnion("state", [
  confirmedFact,
  excludedFact,
  unknownFact,
  withheldFact,
]);
export type FactEntry = z.infer<typeof factEntry>;
export type ConfirmedFact = z.infer<typeof confirmedFact>;
export type ExcludedFact = z.infer<typeof excludedFact>;
export type FactState = FactEntry["state"];

export const mediaEntry = z
  .object({
    media_key: z.string().min(4).max(128),
    media_category: z.enum(["Photo", "Video", "FloorPlan", "UnbrandedVirtualTour"]),
    order: z.number().int().min(1),
    short_description: z.string().min(1).max(240).optional(),
    short_description_vi: z.string().min(1).max(240).optional(),
    media_type: z.string().min(3).max(100).optional(),
    image_width: z.number().int().min(1).optional(),
    image_height: z.number().int().min(1).optional(),
    path: z.string().regex(/^(?!\/)(?!.*\.\.)[A-Za-z0-9_./-]+$/),
    photo_id: sha256.optional(),
    sha256: sha256.optional(),
    view_id: z.string().regex(/^[a-z0-9_]+$/).nullable().optional(),
    // A video's own still: a bundle path or an absolute https URL. Never the tour poster.
    poster_url: z.string().min(1).max(1024).optional(),
    thumbnail_url: z.string().min(1).max(1024).optional(),
  })
  .strict();
export type MediaEntry = z.infer<typeof mediaEntry>;

export const tourSummary = z
  .object({
    bundle_sha256: sha256,
    /** Random route key for media URLs. Added by the loader, never stored in a dossier. */
    asset_key: z.string().uuid().optional(),
    initial_bytes: z.number().int().min(0).optional(),
    /** Set when the bundle has a picture taken inside the tour. */
    still: z.literal("tour-still.jpg").optional(),
    views: z
      .array(
        z
          .object({ id: z.string().regex(/^[a-z0-9_]+$/), label: i18nText })
          .strict(),
      )
      .min(1),
  })
  .strict();
export type TourSummary = z.infer<typeof tourSummary>;

export const calcEntry = z
  .object({
    inputs: z.array(fieldRef),
    value: z.number(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    note_ref: fieldRef.optional(),
    display: i18nText.optional(),
  })
  .passthrough();

export const faqEntry = z
  .object({
    id: z.string().min(4).max(128),
    field_key: fieldRef.nullable().optional(),
    question: i18nText,
    answer: i18nText,
    answered_at: z.string(),
  })
  .strict();
export type FaqEntry = z.infer<typeof faqEntry>;

export const unitPrecision = z.enum(["exact", "floor_band", "hidden"]);
export type UnitPrecision = z.infer<typeof unitPrecision>;

export const listingV1 = z
  .object({
    schema: z.literal("mirasa.listing/1"),
    listing_key: z.string().uuid(),
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/),
    version: z.number().int().min(1),
    standard_status: z.string().min(1),
    property_type: z.enum(["ResidentialLease", "Residential"]),
    property_sub_type: z.string().optional(),
    unit_precision: unitPrecision,
    title: i18nText.optional(),
    published_at: z.string().optional(),
    modification_timestamp: z.string().optional(),
    noindex: z.boolean().optional(),
    coordinates: z
      .object({ latitude: z.number(), longitude: z.number() })
      .nullable()
      .optional(),
    fields: z.record(fieldRef, factEntry),
    calc: z.record(fieldRef, calcEntry),
    media: z.array(mediaEntry),
    tour: tourSummary.nullable(),
    caveats: z.record(z.string(), i18nText),
    faq: z.array(faqEntry),
  })
  .passthrough();

export type ListingV1 = z.infer<typeof listingV1>;

export function parseListing(input: unknown): ListingV1 {
  return listingV1.parse(input);
}
