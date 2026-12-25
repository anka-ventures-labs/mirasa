import type { PoolClient } from "pg";
import { z } from "zod";
import { toPublicDossier } from "@/lib/listings/privacy";
import type { ListingV1 } from "@/lib/listings/schema";
import { getFieldDefinition, getLocaleCopy } from "@/lib/mira/contracts";
import { containsUnsafeHtml } from "@/lib/mira/normalize";
import type {
  ConfirmedFactEntry,
  ExcludedFactEntry,
  FactEntry,
  FaqEntry,
  FieldDefinition,
  I18nText,
  ListingDossierV1,
} from "@/lib/mira/types";
import { sha256Hex } from "@/lib/security/verify";
import { canonicalizeJson, type TourBundleManifest } from "@/lib/storage/bundle";

const i18nTextSchema = z
  .object({
    vi: z.string().min(1).max(1000),
    en: z.string().min(1).max(1000),
  })
  .strict();

const provenanceSchema = z.enum([
  "owner_intake",
  "owner_qa_reply",
  "verified_plan",
  "media_observed",
  "operator",
  "system_default",
]);

const itemEntrySchema = z
  .object({
    item: z.string().min(1).max(120),
    quantity: z.number().int().min(1).max(99).optional(),
    note: z.string().max(240).optional(),
  })
  .strict();

const confirmedValueSchema = z.union([
  z.number(),
  z.string().min(1).max(500),
  z.literal(true),
  i18nTextSchema,
  z.array(z.union([z.string().min(1).max(120), itemEntrySchema])).min(1),
]);

const noteSchema = z.union([z.string().min(1).max(500), i18nTextSchema]);

const factEntrySchema = z.union([
  z
    .object({
      state: z.literal("confirmed"),
      value: confirmedValueSchema,
      provenance: provenanceSchema,
      display: i18nTextSchema.optional(),
      note: noteSchema.optional(),
      note_ref: z
        .string()
        .regex(/^[a-z][a-z0-9_]{1,63}$/)
        .optional(),
      confirmed_at: z.string().optional(),
      source_ref: z.string().min(1).max(256).optional(),
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .optional(),
      frequency: z
        .enum(["Monthly", "OneTime", "Quarterly", "Annually"])
        .optional(),
      units: z.enum(["SquareMeters", "SquareFeet"]).optional(),
      stack: z.string().min(1).max(32).optional(),
      source: z.string().min(1).max(500).optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal("excluded"),
      value: z.union([z.literal(false), z.null()]).optional(),
      provenance: provenanceSchema,
      display: i18nTextSchema.optional(),
      note: noteSchema.optional(),
      note_ref: z
        .string()
        .regex(/^[a-z][a-z0-9_]{1,63}$/)
        .optional(),
      confirmed_at: z.string().optional(),
      source_ref: z.string().min(1).max(256).optional(),
    })
    .strict(),
  z.object({ state: z.literal("unknown") }).strict(),
  z.object({ state: z.literal("withheld") }).strict(),
]);

const calcEntrySchema = z
  .object({
    inputs: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,63}$/)).min(1),
    value: z.number().min(0),
    currency: z.string().regex(/^[A-Z]{3}$/),
    display: i18nTextSchema.optional(),
    note_ref: z
      .string()
      .regex(/^[a-z][a-z0-9_]{1,63}$/)
      .optional(),
  })
  .strict();

export const listingDossierV1Schema = z
  .object({
    schema: z.literal("mirasa.listing/1"),
    listing_key: z.string().min(8).max(128),
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/),
    version: z.number().int().min(1),
    standard_status: z.enum([
      "Incomplete",
      "Active",
      "Hold",
      "Closed",
      "Withdrawn",
    ]),
    property_type: z.enum(["ResidentialLease", "Residential"]),
    property_sub_type: z
      .enum(["Apartment", "Condominium", "Townhouse", "SingleFamilyResidence"])
      .nullable()
      .optional(),
    unit_precision: z.enum(["exact", "floor_band", "building_only", "hidden"]),
    title: i18nTextSchema.optional(),
    published_at: z.string().nullable().optional(),
    modification_timestamp: z.string().optional(),
    noindex: z.boolean().optional(),
    coordinates: z
      .object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
      })
      .strict()
      .nullable()
      .optional(),
    fields: z.record(z.string().regex(/^[a-z][a-z0-9_]{1,63}$/), factEntrySchema),
    calc: z
      .object({
        move_in_total: calcEntrySchema.optional(),
        monthly_total: calcEntrySchema.optional(),
      })
      .strict(),
    media: z.array(
      z
        .object({
          media_key: z.string().min(4).max(128),
          media_category: z.enum([
            "Photo",
            "Video",
            "FloorPlan",
            "UnbrandedVirtualTour",
          ]),
          order: z.number().int().min(1),
          short_description: z.string().min(1).max(240).optional(),
          short_description_vi: z.string().min(1).max(240).optional(),
          media_type: z.string().min(3).max(100).optional(),
          image_width: z.number().int().min(1).optional(),
          image_height: z.number().int().min(1).optional(),
          path: z.string().regex(/^(?!\/)(?!.*\.\.)[A-Za-z0-9_./-]+$/),
          photo_id: z.string().regex(/^[0-9a-f]{64}$/).optional(),
          sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
          view_id: z
            .string()
            .regex(/^[a-z0-9_]+$/)
            .nullable()
            .optional(),
        })
        .strict(),
    ),
    tour: z
      .object({
        bundle_sha256: z.string().regex(/^[0-9a-f]{64}$/),
        initial_bytes: z.number().int().min(0).optional(),
        still: z.literal("tour-still.jpg").optional(),
        views: z
          .array(
            z
              .object({
                id: z.string().regex(/^[a-z0-9_]+$/),
                label: i18nTextSchema,
              })
              .strict(),
          )
          .min(1),
      })
      .strict(),
    caveats: z
      .object({
        dimensions: i18nTextSchema,
        floor_plan: i18nTextSchema.optional(),
      })
      .strict(),
    faq: z.array(
      z
        .object({
          id: z.string().min(4).max(128),
          field_key: z
            .string()
            .regex(/^[a-z][a-z0-9_]{1,63}$/)
            .nullable()
            .optional(),
          question: i18nTextSchema,
          answer: i18nTextSchema,
          answered_at: z.string(),
        })
        .strict(),
    ),
  })
  .strict()
  .superRefine((dossier, ctx) => {
    if (dossier.unit_precision !== "exact") {
      const unitField = dossier.fields.unit_number;
      if (unitField && unitField.state !== "withheld") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["fields", "unit_number"],
          message: "unit_number must remain withheld unless unit_precision is exact",
        });
      }
      const floorField = dossier.fields.floor_level;
      if (
        floorField &&
        floorField.state !== "withheld" &&
        floorField.state !== "unknown"
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["fields", "floor_level"],
          message: "floor_level must remain withheld or unknown unless unit_precision is exact",
        });
      }
      const planField = dossier.fields.plan_status;
      if (planField && planField.state === "confirmed" && planField.stack) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["fields", "plan_status", "stack"],
          message: "plan_status.stack must be omitted unless unit_precision is exact",
        });
      }
    }
  });

const PRIVACY_SENSITIVE_FIELDS = new Set(["unit_number", "floor_level"]);

/** The offer type is fixed, and the plan status follows the approved tour bundle. */
const NOT_OWNER_EDITABLE = new Set(["property_type", "plan_status"]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const itemListSchema = z
  .array(z.union([z.string().min(1).max(120), itemEntrySchema]))
  .min(1);

const VND_FMT: Record<"vi" | "en", Intl.NumberFormat> = {
  vi: new Intl.NumberFormat("vi-VN"),
  en: new Intl.NumberFormat("en-US"),
};

function formatVnd(amount: number, locale: "vi" | "en"): string {
  const formatted = VND_FMT[locale].format(Math.round(amount));
  return locale === "vi" ? `${formatted} đ` : `${formatted} VND`;
}

const ENUM_LABEL_MAP: Record<
  string,
  { vi: Record<string, string>; en: Record<string, string> }
> = (() => {
  const viLabels = getLocaleCopy("vi").listing.fact_states;
  const enLabels = getLocaleCopy("en").listing.fact_states;
  return {
    floor_band: { vi: viLabels.floor_band_labels, en: enLabels.floor_band_labels },
    furnishing_level: { vi: viLabels.furnishing_labels, en: enLabels.furnishing_labels },
    pet_policy: { vi: viLabels.pet_policy_labels, en: enLabels.pet_policy_labels },
    parking_policy: { vi: viLabels.parking_policy_labels, en: enLabels.parking_policy_labels },
    legal_status: { vi: viLabels.legal_status_labels, en: enLabels.legal_status_labels },
    balcony_direction: { vi: viLabels.direction_labels, en: enLabels.direction_labels },
    main_door_direction: { vi: viLabels.direction_labels, en: enLabels.direction_labels },
    smoking_policy: { vi: viLabels.smoking_policy_labels, en: enLabels.smoking_policy_labels },
    sublease_policy: { vi: viLabels.sublease_policy_labels, en: enLabels.sublease_policy_labels },
  };
})();

function deriveEnumDisplay(field: FieldDefinition, value: string): I18nText {
  const map = ENUM_LABEL_MAP[field.key];
  if (map && map.vi[value] && map.en[value]) {
    return { vi: map.vi[value], en: map.en[value] };
  }
  return { vi: value, en: value };
}

export interface PromotedFactInput {
  fieldKey: string;
  state: "confirmed" | "excluded";
  value?: unknown;
  answerText: string;
  noteVi?: string;
  noteEn?: string;
  unitPrecision: ListingDossierV1["unit_precision"];
  propertyType: ListingDossierV1["property_type"];
  questionId: string;
  confirmedDate: string;
}

export type PromotedFactValidationResult =
  | {
      ok: true;
      fieldDef: FieldDefinition;
      entry: ConfirmedFactEntry | ExcludedFactEntry;
      dbValue: unknown;
      displayVi: string;
      displayEn: string;
      noteVi: string | null;
      noteEn: string | null;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Validate and format a promoted fact from an owner Q&A reply strictly per §3.4.5 & §5.3.4.
 */
export function validateAndFormatPromotedFact(
  input: PromotedFactInput,
): PromotedFactValidationResult {
  const fieldDef = getFieldDefinition(input.fieldKey);
  if (!fieldDef) {
    return { ok: false, error: "unknown_field_key" };
  }
  if (NOT_OWNER_EDITABLE.has(fieldDef.key)) {
    return { ok: false, error: "field_not_editable" };
  }

  if (
    input.unitPrecision !== "exact" &&
    PRIVACY_SENSITIVE_FIELDS.has(fieldDef.key)
  ) {
    return { ok: false, error: "privacy_change_forbidden" };
  }

  const listingKind =
    input.propertyType === "ResidentialLease" ? "lease" : "sale";
  if (!fieldDef.applies_to.includes(listingKind)) {
    return { ok: false, error: "field_not_applicable_to_listing" };
  }

  const noteVi = input.noteVi?.trim() || null;
  const noteEn = input.noteEn?.trim() || null;
  if (
    (noteVi && containsUnsafeHtml(noteVi)) ||
    (noteEn && containsUnsafeHtml(noteEn)) ||
    containsUnsafeHtml(input.answerText)
  ) {
    return { ok: false, error: "unsafe_text" };
  }

  if (input.state === "excluded") {
    const dbVal = fieldDef.value_kind === "boolean" ? false : null;
    const viDefault =
      getLocaleCopy("vi").listing.fact_states.excluded_badge;
    const enDefault =
      getLocaleCopy("en").listing.fact_states.excluded_badge;
    const displayVi = noteVi || input.answerText.trim() || viDefault;
    const displayEn = noteEn || input.answerText.trim() || enDefault;

    const entry: ExcludedFactEntry = {
      state: "excluded",
      value: dbVal,
      provenance: "owner_qa_reply",
      confirmed_at: input.confirmedDate,
      source_ref: input.questionId,
      display: { vi: displayVi, en: displayEn },
      ...(noteVi || noteEn
        ? { note: { vi: noteVi ?? displayVi, en: noteEn ?? displayEn } }
        : {}),
    };

    return {
      ok: true,
      fieldDef,
      entry,
      dbValue: dbVal,
      displayVi,
      displayEn,
      noteVi,
      noteEn,
    };
  }

  // Confirmed state: strictly validate value by fieldDef.value_kind
  let rawVal = input.value;
  if (rawVal === undefined || rawVal === null || rawVal === false) {
    if (fieldDef.value_kind === "text" || fieldDef.value_kind === "text_i18n") {
      rawVal = input.answerText.trim();
    } else {
      return { ok: false, error: "confirmed_fact_requires_positive_value" };
    }
  }

  let normalizedValue: ConfirmedFactEntry["value"];
  let displayVi: string;
  let displayEn: string;
  let extraProps: Partial<ConfirmedFactEntry> = {};

  switch (fieldDef.value_kind) {
    case "money_vnd": {
      const n = typeof rawVal === "number" ? rawVal : Number(rawVal);
      if (!Number.isFinite(n) || n <= 0 || n > 1_000_000_000_000) {
        return { ok: false, error: "invalid_money_vnd" };
      }
      normalizedValue = Math.round(n);
      const isSalePrice = fieldDef.key === "list_price" && listingKind === "sale";
      const isMonthly =
        !isSalePrice &&
        (fieldDef.key === "list_price" || fieldDef.key === "management_fee_vnd");
      const suffixVi = isMonthly ? "/tháng" : "";
      const suffixEn = isMonthly ? "/month" : "";
      displayVi = `${formatVnd(normalizedValue, "vi")}${suffixVi}`;
      displayEn = `${formatVnd(normalizedValue, "en")}${suffixEn}`;
      extraProps = {
        currency: "VND",
        ...(fieldDef.key === "list_price"
          ? { frequency: isSalePrice ? ("OneTime" as const) : ("Monthly" as const) }
          : {}),
      };
      break;
    }
    case "integer": {
      const n = typeof rawVal === "number" ? rawVal : Number(rawVal);
      if (!Number.isInteger(n) || n < 0 || n > 1000) {
        return { ok: false, error: "invalid_integer" };
      }
      normalizedValue = n;
      displayVi = String(n);
      displayEn = String(n);
      break;
    }
    case "decimal":
    case "area": {
      const n = typeof rawVal === "number" ? rawVal : Number(rawVal);
      if (!Number.isFinite(n) || n <= 0 || n > 10000) {
        return { ok: false, error: "invalid_numeric" };
      }
      normalizedValue = n;
      if (fieldDef.value_kind === "area") {
        displayVi = `${String(n).replace(".", ",")} m²`;
        displayEn = `${n} m²`;
        extraProps = { units: "SquareMeters" };
      } else {
        displayVi = String(n);
        displayEn = String(n);
      }
      break;
    }
    case "months": {
      const n = typeof rawVal === "number" ? rawVal : Number(rawVal);
      if (!Number.isFinite(n) || n <= 0 || n > 120) {
        return { ok: false, error: "invalid_months" };
      }
      normalizedValue = n;
      displayVi =
        fieldDef.key === "min_lease_months"
          ? `Tối thiểu ${n} tháng`
          : `${n} tháng`;
      displayEn =
        fieldDef.key === "min_lease_months"
          ? `Minimum ${n} ${n === 1 ? "month" : "months"}`
          : `${n} ${n === 1 ? "month" : "months"}`;
      break;
    }
    case "boolean": {
      if (rawVal !== true) {
        return { ok: false, error: "boolean_confirmed_must_be_true" };
      }
      normalizedValue = true;
      displayVi = "Có hỗ trợ";
      displayEn = "Supported";
      break;
    }
    case "enum": {
      if (typeof rawVal !== "string") {
        return { ok: false, error: "invalid_enum_value" };
      }
      if (fieldDef.enum_values && !fieldDef.enum_values.includes(rawVal)) {
        return { ok: false, error: "invalid_enum_value" };
      }
      normalizedValue = rawVal;
      const d = deriveEnumDisplay(fieldDef, rawVal);
      displayVi = d.vi;
      displayEn = d.en;
      break;
    }
    case "enum_set": {
      if (!Array.isArray(rawVal) || rawVal.length === 0) {
        return { ok: false, error: "invalid_enum_set" };
      }
      const items = rawVal.map(String);
      if (
        fieldDef.enum_values &&
        items.some((item) => !fieldDef.enum_values!.includes(item))
      ) {
        return { ok: false, error: "invalid_enum_set" };
      }
      normalizedValue = items;
      displayVi = items.join(", ");
      displayEn = items.join(", ");
      break;
    }
    case "date": {
      if (typeof rawVal !== "string" || !ISO_DATE_RE.test(rawVal)) {
        return { ok: false, error: "invalid_date" };
      }
      normalizedValue = rawVal;
      displayVi = rawVal;
      displayEn = rawVal;
      break;
    }
    case "item_list": {
      if (!Array.isArray(rawVal) || rawVal.length === 0) {
        return { ok: false, error: "invalid_item_list" };
      }
      const parsedItems = itemListSchema.safeParse(rawVal);
      if (!parsedItems.success) {
        return { ok: false, error: "invalid_item_list" };
      }
      normalizedValue = parsedItems.data;
      const names = parsedItems.data.map((i) =>
        typeof i === "string" ? i : i.item,
      );
      if (names.some((n) => containsUnsafeHtml(n))) {
        return { ok: false, error: "unsafe_text" };
      }
      displayVi = names.join(", ");
      displayEn = names.join(", ");
      break;
    }
    case "text_i18n": {
      if (typeof rawVal === "string") {
        const trimmed = rawVal.trim();
        if (!trimmed || trimmed.length > 500 || containsUnsafeHtml(trimmed)) {
          return { ok: false, error: "invalid_text" };
        }
        normalizedValue = { vi: trimmed, en: trimmed };
        displayVi = trimmed;
        displayEn = trimmed;
      } else {
        const parsedI18n = i18nTextSchema.safeParse(rawVal);
        if (
          !parsedI18n.success ||
          containsUnsafeHtml(parsedI18n.data.vi) ||
          containsUnsafeHtml(parsedI18n.data.en)
        ) {
          return { ok: false, error: "invalid_text_i18n" };
        }
        normalizedValue = parsedI18n.data;
        displayVi = parsedI18n.data.vi;
        displayEn = parsedI18n.data.en;
      }
      break;
    }
    case "text":
    default: {
      if (typeof rawVal !== "string") {
        return { ok: false, error: "invalid_text" };
      }
      const trimmed = rawVal.trim();
      if (!trimmed || trimmed.length > 500 || containsUnsafeHtml(trimmed)) {
        return { ok: false, error: "invalid_text" };
      }
      normalizedValue = trimmed;
      displayVi = trimmed;
      displayEn = trimmed;
      break;
    }
  }

  const entry: ConfirmedFactEntry = {
    state: "confirmed",
    value: normalizedValue,
    provenance: "owner_qa_reply",
    confirmed_at: input.confirmedDate,
    source_ref: input.questionId,
    display: { vi: displayVi, en: displayEn },
    ...extraProps,
    ...(noteVi || noteEn
      ? { note: { vi: noteVi ?? noteEn ?? "", en: noteEn ?? noteVi ?? "" } }
      : {}),
  };

  return {
    ok: true,
    fieldDef,
    entry,
    dbValue: normalizedValue,
    displayVi,
    displayEn,
    noteVi,
    noteEn,
  };
}

/**
 * Totals are derived, never carried over: `move_in_total` needs its three confirmed
 * inputs on a monthly VND lease.
 */
function computeMoveInTotal(
  propertyType: ListingDossierV1["property_type"],
  fields: Record<string, FactEntry>,
): ListingDossierV1["calc"]["move_in_total"] {
  const price = fields.list_price;
  const deposit = fields.deposit_months;
  const advance = fields.advance_payment_months;
  if (
    propertyType !== "ResidentialLease" ||
    price?.state !== "confirmed" ||
    typeof price.value !== "number" ||
    (price.currency ?? "VND") !== "VND" ||
    (price.frequency ?? "Monthly") !== "Monthly" ||
    deposit?.state !== "confirmed" ||
    typeof deposit.value !== "number" ||
    advance?.state !== "confirmed" ||
    typeof advance.value !== "number"
  ) {
    return undefined;
  }
  const total = Math.round((deposit.value + advance.value) * price.value);
  return {
    inputs: ["list_price", "deposit_months", "advance_payment_months"],
    value: total,
    currency: "VND",
    ...(price.note_ref ? { note_ref: price.note_ref } : {}),
    display: {
      vi: `${formatVnd(total, "vi")} (${deposit.value} tháng đặt cọc + ${advance.value} tháng thanh toán trước)`,
      en: `${formatVnd(total, "en")} (${deposit.value} ${deposit.value === 1 ? "month" : "months"} deposit + ${advance.value} ${advance.value === 1 ? "month" : "months"} paid in advance)`,
    },
  };
}

/**
 * Apply one promotion to an in-memory dossier. Only the in-memory question store and tests
 * use this; everything stored in PostgreSQL goes through `recompilePropertyDossiers`.
 */
export function rebuildListingDossier(input: {
  previousDossier: ListingDossierV1;
  nextVersion: number;
  updatedFields?: Record<string, FactEntry>;
  appendedFaq?: FaqEntry;
  now?: Date;
}): { dossier: ListingDossierV1; sha256: string } {
  const now = input.now ?? new Date();
  const nextFields: Record<string, FactEntry> = {
    ...input.previousDossier.fields,
    ...(input.updatedFields ?? {}),
  };

  const nextCalc: ListingDossierV1["calc"] = { ...input.previousDossier.calc };
  const moveInTotal = computeMoveInTotal(input.previousDossier.property_type, nextFields);
  if (moveInTotal) nextCalc.move_in_total = moveInTotal;
  else delete nextCalc.move_in_total;

  const nextFaq = input.appendedFaq
    ? [...input.previousDossier.faq, input.appendedFaq]
    : [...input.previousDossier.faq];

  const candidate: ListingDossierV1 = {
    ...input.previousDossier,
    version: input.nextVersion,
    modification_timestamp: now.toISOString(),
    fields: nextFields,
    calc: nextCalc,
    faq: nextFaq,
  };

  // Validate before returning; throws on any contract violation so SQL rolls back
  const validated = listingDossierV1Schema.parse(candidate) as ListingDossierV1;
  const sha256 = sha256Hex(JSON.stringify(validated));

  return { dossier: validated, sha256 };
}

// ---------------------------------------------------------------------------
// Property-aware compiler (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §1.5)
// ---------------------------------------------------------------------------

/** One row of `public.property_compile_state`. */
export interface CompileState {
  slug: string;
  /** The offer's public key: its media route key, or its ID while old URLs still work. */
  listing_key?: string;
  title: string;
  lifecycle: string;
  standard_status: ListingDossierV1["standard_status"];
  property_type: ListingDossierV1["property_type"];
  property_sub_type: ListingDossierV1["property_sub_type"];
  unit_precision: "exact" | "floor_band" | "hidden";
  dossier_version: number;
  facts_version: number;
  published_at: string | null;
  /** Anything but `public` keeps the page out of search. Absent means public. */
  visibility?: "public" | "unlisted" | "private";
  /** The stored dossier, if any. */
  dossier: ListingDossierV1 | null;
  /** The stored dossier was compiled from the home's current facts and bundle. */
  current: boolean;
  bundle: { id: string; sha256: string; manifest: TourBundleManifest } | null;
  fields: Record<string, FactEntry>;
  faq: FaqEntry[];
  secrets: { unit_number?: string; stack?: string };
}

export type BuildMediaAndTour = (
  slug: string,
  manifest: TourBundleManifest,
  bundleSha256: string,
) => { media: Array<Record<string, unknown>>; tour: Record<string, unknown> };

/** The compiled dossier breaks the public contract. Nothing was stored. */
export class DossierCompileError extends Error {
  constructor(readonly issues: string[]) {
    super(`dossier does not satisfy mirasa.listing/1: ${issues.join("; ")}`);
    this.name = "DossierCompileError";
  }
}

/** Dossier content that is not a fact and has no column of its own. */
type DossierBase = Partial<
  Pick<ListingDossierV1, "title" | "published_at" | "noindex" | "coordinates" | "caveats" | "calc" | "fields">
>;

/**
 * Compile one listing's public dossier from current facts. Fields, FAQ, status, precision
 * and totals always come from the database, so a removed fact or answer cannot survive in
 * a copy of the previous dossier. Unless the effective precision is exact, the public
 * privacy filter runs before anything is stored.
 */
export function compileListingDossier(input: {
  listingId: string;
  state: CompileState;
  now: Date;
  base?: DossierBase;
  buildMediaAndTour?: BuildMediaAndTour;
}): ListingDossierV1 {
  const { state } = input;
  const base: DossierBase = input.base ?? state.dossier ?? {};
  // A stored `noindex` only echoes an earlier visibility. One an operator supplies stands.
  // PostgreSQL's dossier__compile follows the same rule.
  const noindex =
    state.visibility && state.visibility !== "public"
      ? true
      : input.base || base.noindex === undefined
        ? base.noindex
        : false;
  const previous = state.dossier;

  // Media keys start with the slug, so they change with it.
  let media: unknown = previous?.media.map((m) =>
    previous.slug !== state.slug && m.media_key?.startsWith(`${previous.slug}-`)
      ? { ...m, media_key: `${state.slug}${m.media_key.slice(previous.slug.length)}` }
      : m,
  );
  let tour: unknown = previous?.tour;
  if (state.bundle && previous?.tour?.bundle_sha256 !== state.bundle.sha256) {
    if (!input.buildMediaAndTour) {
      throw new DossierCompileError(["tour: the stored dossier shows another bundle"]);
    }
    ({ media, tour } = input.buildMediaAndTour(state.slug, state.bundle.manifest, state.bundle.sha256));
  }

  const calc: ListingDossierV1["calc"] = {};
  const moveInTotal = computeMoveInTotal(state.property_type, state.fields);
  if (moveInTotal) calc.move_in_total = moveInTotal;
  // An operator-supplied total stands only while every input is what it was.
  const monthly = base.calc?.monthly_total;
  if (
    monthly &&
    state.property_type === "ResidentialLease" &&
    monthly.inputs.every(
      (key) =>
        state.fields[key] !== undefined &&
        canonicalizeJson(state.fields[key]) === canonicalizeJson(base.fields?.[key] ?? null),
    )
  ) {
    calc.monthly_total = monthly;
  }

  const candidate: Record<string, unknown> = {
    schema: "mirasa.listing/1",
    listing_key: state.listing_key ?? input.listingId,
    slug: state.slug,
    version: state.dossier_version + 1,
    standard_status: state.standard_status,
    property_type: state.property_type,
    ...(state.property_sub_type ? { property_sub_type: state.property_sub_type } : {}),
    unit_precision: state.unit_precision,
    ...(base.title ? { title: base.title } : {}),
    ...(base.published_at ? { published_at: base.published_at } : {}),
    modification_timestamp: input.now.toISOString(),
    ...(noindex !== undefined ? { noindex } : {}),
    ...(base.coordinates !== undefined ? { coordinates: base.coordinates } : {}),
    fields: state.fields,
    calc,
    media,
    tour,
    caveats: base.caveats ?? {
      dimensions: {
        vi: getLocaleCopy("vi").listing.hero.dimension_caveat,
        en: getLocaleCopy("en").listing.hero.dimension_caveat,
      },
    },
    faq: state.faq,
  };

  const parsed = listingDossierV1Schema.safeParse(
    state.unit_precision === "exact" ? candidate : withoutSecrets(candidate, state),
  );
  if (!parsed.success) {
    throw new DossierCompileError(
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    );
  }
  return parsed.data as ListingDossierV1;
}

/** Run the page's own privacy filter, told the real unit and stack from the private row. */
function withoutSecrets(
  candidate: Record<string, unknown>,
  state: CompileState,
): Record<string, unknown> {
  const fields: Record<string, FactEntry> = { ...state.fields };
  const { unit_number: unit, stack } = state.secrets;
  if (unit) {
    fields.unit_number = { state: "confirmed", value: unit, provenance: "owner_intake" };
  }
  const plan = fields.plan_status;
  if (stack && plan?.state === "confirmed") fields.plan_status = { ...plan, stack };
  return toPublicDossier({ ...candidate, fields } as unknown as ListingV1) as unknown as Record<string, unknown>;
}

/** Lock a home and its listings; returns the property id, or null for an unknown listing. */
export async function lockPropertyOfListing(
  client: PoolClient,
  listingId: string,
): Promise<string | null> {
  const res = await client.query<{ property_id: string | null }>(
    `SELECT public.property_lock(NULL, $1::uuid) AS property_id`,
    [listingId],
  );
  return res.rows[0]?.property_id ?? null;
}

/** Everything compiled dossiers depend on, read under the property lock. */
export async function readCompileStates(
  client: PoolClient,
  propertyId: string,
  includeListingId: string | null,
  now: Date,
): Promise<Map<string, CompileState>> {
  const res = await client.query<{ listing_id: string; state: CompileState }>(
    `SELECT listing_id, state FROM public.property_compile_state($1::uuid, $2::uuid, $3::timestamptz)`,
    [propertyId, includeListingId, now.toISOString()],
  );
  return new Map(res.rows.map((row) => [row.listing_id, row.state]));
}

/**
 * Bring every offer of a home up to date after a change, in the caller's transaction.
 * `listingId` is always recompiled; siblings only when the home itself changed. Returns
 * the new dossier version per recompiled listing. Any failure must roll the caller back.
 */
export async function recompilePropertyDossiers(
  client: PoolClient,
  input: {
    propertyId: string;
    listingId: string | null;
    now: Date;
    base?: DossierBase;
    buildMediaAndTour?: BuildMediaAndTour;
  },
): Promise<Map<string, number>> {
  const states = await readCompileStates(client, input.propertyId, input.listingId, input.now);
  const versions = new Map<string, number>();
  for (const [listingId, state] of states) {
    const isTarget = listingId === input.listingId;
    if (state.current && !isTarget) continue;
    const dossier = compileListingDossier({
      listingId,
      state,
      now: input.now,
      base: isTarget ? input.base : undefined,
      buildMediaAndTour: input.buildMediaAndTour,
    });
    await client.query(
      `SELECT public.listing_dossier_commit($1::uuid, $2::integer, $3::integer, $4::jsonb, $5::timestamptz)`,
      [listingId, state.dossier_version, state.facts_version, JSON.stringify(dossier), input.now.toISOString()],
    );
    versions.set(listingId, dossier.version);
  }
  return versions;
}

/**
 * The HTTP answer for a publish, rollback or withdrawal that the database or the compiler
 * refused. Null means the error is unexpected and must keep propagating.
 */
export function describePublicationFailure(
  error: unknown,
): { status: 409 | 422; error: string } | null {
  if (error instanceof DossierCompileError) return { status: 422, error: "invalid_dossier" };
  const { code, constraint } = (error ?? {}) as { code?: string; constraint?: string };
  switch (code) {
    case "MR003":
      return { status: 409, error: "stale_dossier" };
    case "MR004":
      return { status: 409, error: "bundle_withdrawn" };
    case "MR005":
      return { status: 409, error: "property_withdrawn" };
    case "MR006":
      return { status: 409, error: "slug_changed" };
    case "22023":
      return { status: 422, error: "invalid_dossier" };
    case "23505":
      return constraint === "listings_one_live_offer"
        ? { status: 409, error: "offer_already_live" }
        : null;
    default:
      return null;
  }
}
