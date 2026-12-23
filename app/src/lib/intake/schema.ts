import { z } from "zod";
import type { MediaAssetStatus, MediaKind } from "@/lib/uploads";

/**
 * Canonical Zod schemas for broker/landlord intake drafts, partial autosave
 * patches, checklist evaluation, and frozen `mirasa.intake/1` bundles
 * (docs/APP_ARCHITECTURE_PLAN.md §3.5, §5.4–5.5; contracts/mirasa.intake-1.schema.json).
 *
 * Pure TypeScript + Zod — zero LLM / AI dependency.
 */

export const INTAKE_INTENTS = ["rent", "sale"] as const;
export type IntakeIntent = (typeof INTAKE_INTENTS)[number];

export const PROPERTY_TYPES = ["ResidentialLease", "Residential"] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

export const PROPERTY_SUB_TYPES = [
  "Apartment",
  "Condominium",
  "Townhouse",
  "SingleFamilyResidence",
] as const;
export type PropertySubType = (typeof PROPERTY_SUB_TYPES)[number];

export const INTAKE_UNIT_PRECISIONS = [
  "exact",
  "floor_band",
  "building_only",
  "hidden",
] as const;
export type IntakeUnitPrecision = (typeof INTAKE_UNIT_PRECISIONS)[number];

export const LISTER_KINDS = ["owner", "broker", "agency"] as const;
export type ListerKind = (typeof LISTER_KINDS)[number];

export const TOUR_JOB_STATUSES = [
  "submitted",
  "accepted",
  "in_progress",
  "needs_info",
  "review",
  "published",
  "rejected",
  "cancelled",
] as const;
export type TourJobStatus = (typeof TOUR_JOB_STATUSES)[number];

export const ACTIVE_TOUR_JOB_STATUSES: readonly TourJobStatus[] = [
  "submitted",
  "accepted",
  "in_progress",
  "needs_info",
  "review",
] as const;

/**
 * Canonical RESO DD 2.0 + Vietnam portal field keys from `contracts/listing-fields.seed.json`.
 */
export const KNOWN_LISTING_FIELD_KEYS = [
  "property_type",
  "property_sub_type",
  "list_price",
  "deposit_months",
  "advance_payment_months",
  "taxes_and_fees_included",
  "fee_responsibility_note",
  "management_fee_vnd",
  "utilities",
  "min_lease_months",
  "availability_date",
  "living_area",
  "bedrooms_total",
  "bathrooms_total_integer",
  "floor_level",
  "floor_band",
  "unit_number",
  "balcony_direction",
  "main_door_direction",
  "plan_status",
  "furnishing_level",
  "furniture_items",
  "appliance_items",
  "building_name",
  "subdivision_name",
  "stories_total",
  "parking_policy",
  "parking_total",
  "building_amenities",
  "city",
  "district",
  "ward",
  "pet_policy",
  "foreigner_registration_supported",
  "smoking_policy",
  "sublease_policy",
  "legal_status",
] as const;

export type KnownListingFieldKey = (typeof KNOWN_LISTING_FIELD_KEYS)[number];

export const REQUIRED_LOCATION_FIELDS = [
  "address",
  "building",
  "floor",
  "unit",
] as const;

export type RequiredLocationField = (typeof REQUIRED_LOCATION_FIELDS)[number];

const FIELD_KEY_RE = /^[a-z][a-z0-9_]{1,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SLUG_HINT_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

const nonEmptyTrimmed = (min: number, max: number) =>
  z.string().trim().min(min).max(max);

export const IntakeI18nTextSchema = z
  .object({
    vi: nonEmptyTrimmed(1, 1000),
    en: nonEmptyTrimmed(1, 1000),
  })
  .strict();

export const IntakeItemEntrySchema = z
  .object({
    item: nonEmptyTrimmed(1, 120),
    quantity: z.number().int().min(1).max(99).optional(),
    note: z.string().trim().max(240).optional(),
  })
  .strict();

const IntakeConfirmedValueSchema = z.union([
  z.number().finite(),
  nonEmptyTrimmed(1, 500),
  z.literal(true),
  IntakeI18nTextSchema,
  z
    .array(z.union([nonEmptyTrimmed(1, 120), IntakeItemEntrySchema]))
    .min(1),
]);

export const IntakeConfirmedFieldSchema = z
  .object({
    state: z.literal("confirmed"),
    value: IntakeConfirmedValueSchema,
    currency: z.string().regex(CURRENCY_RE).optional(),
    frequency: z
      .enum(["Monthly", "OneTime", "Quarterly", "Annually"])
      .optional(),
    units: z.enum(["SquareMeters", "SquareFeet"]).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const IntakeExcludedFieldSchema = z
  .object({
    state: z.literal("excluded"),
    value: z.union([z.literal(false), z.null()]).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const IntakeFieldEntrySchema = z.discriminatedUnion("state", [
  IntakeConfirmedFieldSchema,
  IntakeExcludedFieldSchema,
]);
export type IntakeFieldEntry = z.infer<typeof IntakeFieldEntrySchema>;

export const IntakeFloorSchema = z.union([
  z.number().int().min(-5).max(200),
  nonEmptyTrimmed(1, 16),
]);

export const IntakeSiteDraftSchema = z
  .object({
    address: z.string().trim().max(240).nullable().optional(),
    building: z.string().trim().max(120).nullable().optional(),
    floor: IntakeFloorSchema.nullable().optional(),
    unit: z.string().trim().max(32).nullable().optional(),
    city: z.string().trim().max(120).nullable().optional(),
    development: z.string().trim().max(160).nullable().optional(),
    tower: z.string().trim().max(64).nullable().optional(),
    district: z.string().trim().max(120).nullable().optional(),
    ward: z.string().trim().max(120).nullable().optional(),
  })
  .strict();
export type IntakeSiteDraft = z.infer<typeof IntakeSiteDraftSchema>;

export const IntakePublicationDraftSchema = z
  .object({
    unit_precision: z.enum(INTAKE_UNIT_PRECISIONS).optional(),
    slug_hint: z.string().trim().regex(SLUG_HINT_RE).nullable().optional(),
  })
  .strict();
export type IntakePublicationDraft = z.infer<
  typeof IntakePublicationDraftSchema
>;

export const IntakeAttestationDraftSchema = z
  .object({
    rights_attested: z.boolean().optional(),
    rights_notice_version: nonEmptyTrimmed(1, 64).optional(),
    rights_notice_digest: z.string().regex(SHA256_RE).optional(),
    attested_at: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
export type IntakeAttestationDraft = z.infer<
  typeof IntakeAttestationDraftSchema
>;

/**
 * Stored draft JSON payload (`listing_drafts.payload_json`).
 */
export const IntakeDraftPayloadSchema = z
  .object({
    intent: z.enum(INTAKE_INTENTS).optional(),
    property_type: z.enum(PROPERTY_TYPES).optional(),
    property_sub_type: z.enum(PROPERTY_SUB_TYPES).nullable().optional(),
    site: IntakeSiteDraftSchema.optional(),
    fields: z
      .record(z.string().regex(FIELD_KEY_RE), IntakeFieldEntrySchema)
      .optional(),
    renovation_notes: z.string().max(2000).optional(),
    publication: IntakePublicationDraftSchema.optional(),
    attestation: IntakeAttestationDraftSchema.optional(),
  })
  .strict();
export type IntakeDraftPayload = z.infer<typeof IntakeDraftPayloadSchema>;

/**
 * Autosave PATCH request payload (`PATCH /api/intake/draft/[draftId]`).
 * Passing `null` for an individual field key removes it (reverts to blank/unknown).
 */
export const IntakeDraftPatchSchema = z
  .object({
    intent: z.enum(INTAKE_INTENTS).optional(),
    property_type: z.enum(PROPERTY_TYPES).optional(),
    property_sub_type: z.enum(PROPERTY_SUB_TYPES).nullable().optional(),
    site: IntakeSiteDraftSchema.optional(),
    fields: z
      .record(
        z.string().regex(FIELD_KEY_RE),
        z.union([IntakeFieldEntrySchema, z.null()]),
      )
      .optional(),
    renovation_notes: z.string().max(2000).nullable().optional(),
    publication: IntakePublicationDraftSchema.optional(),
    attestation: IntakeAttestationDraftSchema.optional(),
  })
  .strict();
export type IntakeDraftPatch = z.infer<typeof IntakeDraftPatchSchema>;

/**
 * Optional POST body for `POST /api/intake/draft/[draftId]/submit`.
 */
export const IntakeSubmitRequestSchema = z
  .object({
    idempotency_key: nonEmptyTrimmed(8, 255).optional(),
    rights_attested: z.boolean().optional(),
    rights_notice_version: nonEmptyTrimmed(1, 64).optional(),
    rights_notice_digest: z.string().regex(SHA256_RE).optional(),
  })
  .strict();
export type IntakeSubmitRequest = z.infer<typeof IntakeSubmitRequestSchema>;

export function intentToPropertyType(intent: IntakeIntent): PropertyType {
  return intent === "sale" ? "Residential" : "ResidentialLease";
}

export function propertyTypeToIntent(propertyType: PropertyType): IntakeIntent {
  return propertyType === "Residential" ? "sale" : "rent";
}

/**
 * Resolve default public unit precision.
 * Brokers/agencies (and unspecified accounts) default to `'floor_band'` (§5.4, D-6).
 */
export function resolveDefaultUnitPrecision(
  listerKind?: ListerKind | null,
): IntakeUnitPrecision {
  if (listerKind === "owner") {
    return "floor_band";
  }
  return "floor_band";
}

/**
 * Normalize a raw `payload_json` object from Postgres into a clean `IntakeDraftPayload`.
 */
export function normalizeDraftPayload(
  raw: Record<string, unknown> | null | undefined,
  listerKind?: ListerKind | null,
): IntakeDraftPayload {
  const parsed = IntakeDraftPayloadSchema.safeParse(raw ?? {});
  const base: IntakeDraftPayload = parsed.success ? parsed.data : {};

  let intent = base.intent;
  let propertyType = base.property_type;
  if (intent && !propertyType) {
    propertyType = intentToPropertyType(intent);
  } else if (propertyType && !intent) {
    intent = propertyTypeToIntent(propertyType);
  }

  return {
    ...base,
    ...(intent ? { intent } : {}),
    ...(propertyType ? { property_type: propertyType } : {}),
    publication: {
      unit_precision:
        base.publication?.unit_precision ??
        resolveDefaultUnitPrecision(listerKind),
      ...(base.publication?.slug_hint !== undefined
        ? { slug_hint: base.publication.slug_hint }
        : {}),
    },
  };
}

/**
 * Deep-merge an autosave `IntakeDraftPatch` into an existing `IntakeDraftPayload`.
 */
export function mergeDraftPayload(
  existing: IntakeDraftPayload,
  patch: IntakeDraftPatch,
  listerKind?: ListerKind | null,
): IntakeDraftPayload {
  const current = normalizeDraftPayload(existing, listerKind);

  let intent = patch.intent ?? current.intent;
  let propertyType = patch.property_type ?? current.property_type;
  if (patch.intent && !patch.property_type) {
    propertyType = intentToPropertyType(patch.intent);
  } else if (patch.property_type && !patch.intent) {
    intent = propertyTypeToIntent(patch.property_type);
  }

  const mergedSite: IntakeSiteDraft = { ...(current.site ?? {}) };
  if (patch.site) {
    for (const [k, v] of Object.entries(patch.site) as Array<
      [keyof IntakeSiteDraft, unknown]
    >) {
      if (v === null || v === "") {
        delete mergedSite[k];
      } else if (v !== undefined) {
        (mergedSite as Record<string, unknown>)[k] = v;
      }
    }
  }

  const mergedFields: Record<string, IntakeFieldEntry> = {
    ...(current.fields ?? {}),
  };
  if (patch.fields) {
    for (const [k, v] of Object.entries(patch.fields)) {
      if (v === null) {
        delete mergedFields[k];
      } else if (v !== undefined) {
        mergedFields[k] = v;
      }
    }
  }

  const mergedPublication: IntakePublicationDraft = {
    unit_precision:
      patch.publication?.unit_precision ??
      current.publication?.unit_precision ??
      resolveDefaultUnitPrecision(listerKind),
  };
  if (patch.publication && "slug_hint" in patch.publication) {
    mergedPublication.slug_hint = patch.publication.slug_hint;
  } else if (
    current.publication &&
    current.publication.slug_hint !== undefined
  ) {
    mergedPublication.slug_hint = current.publication.slug_hint;
  }

  const mergedAttestation: IntakeAttestationDraft = {
    ...(current.attestation ?? {}),
    ...(patch.attestation ?? {}),
  };
  if (
    patch.attestation?.rights_attested === true &&
    !mergedAttestation.attested_at
  ) {
    mergedAttestation.attested_at = new Date().toISOString();
  }

  const renovationNotes =
    patch.renovation_notes === null
      ? ""
      : (patch.renovation_notes ?? current.renovation_notes ?? "");

  return {
    ...(intent ? { intent } : {}),
    ...(propertyType ? { property_type: propertyType } : {}),
    ...(patch.property_sub_type !== undefined
      ? { property_sub_type: patch.property_sub_type }
      : current.property_sub_type !== undefined
        ? { property_sub_type: current.property_sub_type }
        : {}),
    ...(Object.keys(mergedSite).length > 0 ? { site: mergedSite } : {}),
    ...(Object.keys(mergedFields).length > 0 ? { fields: mergedFields } : {}),
    renovation_notes: renovationNotes,
    publication: mergedPublication,
    ...(Object.keys(mergedAttestation).length > 0
      ? { attestation: mergedAttestation }
      : {}),
  };
}

export interface ChecklistMediaAsset {
  readonly id: string;
  readonly kind: MediaKind;
  readonly status: MediaAssetStatus;
  readonly sizeBytes: number;
  readonly sha256: string | null;
}

export type IntakeChecklistStep =
  | "collect_location"
  | "upload_media"
  | "attest_rights"
  | "ready";

export interface DraftChecklistStatus {
  readonly step: IntakeChecklistStep;
  readonly readyToSubmit: boolean;
  readonly missing: readonly string[];
  readonly missingLocationFields: readonly RequiredLocationField[];
  readonly warnings: readonly string[];
  readonly mediaCounts: {
    readonly photo: number;
    readonly video: number;
    readonly document: number;
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Checks whether a development/building label accidentally embeds the exact unit
 * identifier (which would leak into `pipeline/intake.py`'s `plan_query`, §5.5).
 */
export function containsExactUnitToken(
  label: string | null | undefined,
  unit: string | null | undefined,
): boolean {
  if (!label || !unit) return false;
  const trimmedUnit = unit.trim();
  if (trimmedUnit.length < 2) return false;
  const re = new RegExp(
    `(?<![A-Za-z0-9])${escapeRegExp(trimmedUnit)}(?![A-Za-z0-9])`,
    "i",
  );
  return re.test(label);
}

/**
 * Deterministic checklist evaluator (zero LLM).
 * Mirrors `pipeline/intake.py` location rules + C2 submission gates:
 *   1. All 4 location fields present (`address`, `building`, `floor`, `unit`)
 *      and `address`/`building` do not embed the exact `unit`.
 *   2. At least 1 completed photo uploaded (`status` in `uploaded`|`verified`,
 *      valid SHA-256 and `sizeBytes > 0`).
 *   3. `rights_attested === true`.
 */
export function evaluateDraftChecklist(
  rawPayload: IntakeDraftPayload,
  assets: readonly ChecklistMediaAsset[],
  options: { rightsAttestedOverride?: boolean } = {},
): DraftChecklistStatus {
  const site = rawPayload.site ?? {};
  const missingLocationFields: RequiredLocationField[] = [];

  if (!site.address || site.address.trim().length < 2) {
    missingLocationFields.push("address");
  }
  if (!site.building || site.building.trim().length < 1) {
    missingLocationFields.push("building");
  }
  if (
    site.floor === null ||
    site.floor === undefined ||
    String(site.floor).trim().length === 0
  ) {
    missingLocationFields.push("floor");
  }
  if (!site.unit || site.unit.trim().length < 1) {
    missingLocationFields.push("unit");
  }

  const completedAssets = assets.filter(
    (a) =>
      (a.status === "uploaded" || a.status === "verified") &&
      a.sizeBytes > 0 &&
      typeof a.sha256 === "string" &&
      SHA256_RE.test(a.sha256),
  );

  const mediaCounts = {
    photo: completedAssets.filter((a) => a.kind === "photo").length,
    video: completedAssets.filter((a) => a.kind === "video").length,
    document: completedAssets.filter((a) => a.kind === "document").length,
  };

  const missing: string[] = missingLocationFields.map((f) => `site.${f}`);
  const warnings: string[] = [];

  if (
    site.unit &&
    (containsExactUnitToken(site.address, site.unit) ||
      containsExactUnitToken(site.building, site.unit))
  ) {
    missing.push("site.address_must_exclude_unit");
    warnings.push("address_contains_unit");
  }

  if (mediaCounts.photo < 1) {
    missing.push("media.photo");
  }
  if (mediaCounts.video < 1) {
    warnings.push("missing_walkthrough_video");
  }
  if (mediaCounts.document < 1) {
    warnings.push("missing_floor_plan");
  }

  const attested =
    options.rightsAttestedOverride === true ||
    rawPayload.attestation?.rights_attested === true;
  if (!attested) {
    missing.push("attestation.rights_attested");
  }

  let step: IntakeChecklistStep;
  if (
    missingLocationFields.length > 0 ||
    missing.includes("site.address_must_exclude_unit")
  ) {
    step = "collect_location";
  } else if (mediaCounts.photo < 1) {
    step = "upload_media";
  } else if (!attested) {
    step = "attest_rights";
  } else {
    step = "ready";
  }

  return {
    step,
    readyToSubmit: missing.length === 0,
    missing,
    missingLocationFields,
    warnings,
    mediaCounts,
  };
}
