import { z } from "zod";
import { sha256Hex } from "@/lib/security/verify";
import { canonicalizeJson } from "@/lib/storage";
import {
  parseDraftAssetS3Key,
  type MediaAssetStatus,
  type MediaKind,
} from "@/lib/uploads";
import {
  containsExactUnitToken,
  IntakeFieldEntrySchema,
  IntakeFloorSchema,
  INTAKE_UNIT_PRECISIONS,
  intentToPropertyType,
  LISTER_KINDS,
  PROPERTY_SUB_TYPES,
  PROPERTY_TYPES,
  resolveDefaultUnitPrecision,
  type IntakeDraftPayload,
  type IntakeFieldEntry,
  type ListerKind,
} from "./schema";

/**
 * Deterministic `mirasa.intake/1` frozen bundle generator
 * (contracts/mirasa.intake-1.schema.json, docs/APP_ARCHITECTURE_PLAN.md §5.5).
 *
 * Guarantees:
 *   - 100% compatible with `pipeline/intake.py` (`site.{address,building,floor,unit}`
 *     and `trace.owner_unit`, media extensions matching `TYPES`).
 *   - Zero personal contact details (emails, phones, Zalo handles, display names).
 *   - Zero original client filenames (opaque `media/<kind>-<nn>-<sha8>.<ext>` names).
 *   - Exact unit never embedded in `site.address` or `site.building`.
 *   - Canonical sorted-key JSON + SHA-256 digest.
 */

export const MIRASA_INTAKE_SCHEMA_ID = "mirasa.intake/1" as const;
export const DEFAULT_RIGHTS_NOTICE_VERSION = "mirasa-intake-rights/1" as const;
export const DEFAULT_RIGHTS_NOTICE_DIGEST = sha256Hex(
  "mirasa-intake-rights/1:rights_attestation_and_data_retention_notice",
);

const SHA256_RE = /^[0-9a-f]{64}$/;
const FIELD_KEY_RE = /^[a-z][a-z0-9_]{1,63}$/;
const SLUG_HINT_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()"']+/gi;
const VN_PHONE_RE =
  /(?:(?:\+|00)84|0)(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9[0-9])(?:[\s.-]?\d){7}\b/g;
const GENERIC_PHONE_RE =
  /(?:(?:\+|00)\d{1,3}[\s.-]?)(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}/g;
const ZALO_HANDLE_RE =
  /(?<![\p{L}\d])(?:zalo|zl)\s*[:#-]?\s*(?:\+?\d[\d\s.-]{7,14}|@[a-z0-9._-]{3,32})(?![\p{L}\d])/giu;
const CCCD_12_RE =
  /\b0\d{11}\b|(?<![\p{L}\d])(?:cccd|căn\s+cước|can\s+cuoc|cmnd)\s*[:#-]?\s*\d{9,13}\b/giu;

/**
 * Scrub personal contact details and URLs from free-text intake notes before
 * freezing `mirasa.intake/1` (§5.5).
 */
export function scrubIntakePii(raw: string, maxLength = 2000): string {
  const cleaned = raw
    .normalize("NFC")
    .replace(CONTROL_CHARS_RE, " ")
    .replace(EMAIL_RE, "[redacted]")
    .replace(URL_RE, "[redacted]")
    .replace(ZALO_HANDLE_RE, "[redacted]")
    .replace(VN_PHONE_RE, "[redacted]")
    .replace(GENERIC_PHONE_RE, "[redacted]")
    .replace(CCCD_12_RE, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, maxLength);
}

const PHOTO_FILE_RE =
  /^media\/photo-[0-9]{2}-[0-9a-f]{8}\.(jpeg|jpg|png|webp|heic|avif)$/;
const VIDEO_FILE_RE =
  /^media\/video-[0-9]{2}-[0-9a-f]{8}\.(mov|mp4|m4v|webm)$/;
const DOCUMENT_FILE_RE =
  /^media\/document-[0-9]{2}-[0-9a-f]{8}\.(pdf|dwg|dxf)$/;

const FrozenMediaItemSchema = z
  .object({
    file: z.string(),
    kind: z.enum(["photo", "video", "document"]),
    sha256: z.string().regex(SHA256_RE),
    bytes: z.number().int().min(1),
    content_type: z.string().min(3).max(120).optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    const pattern =
      item.kind === "photo"
        ? PHOTO_FILE_RE
        : item.kind === "video"
          ? VIDEO_FILE_RE
          : DOCUMENT_FILE_RE;
    if (!pattern.test(item.file)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["file"],
        message: `Media file '${item.file}' does not match allowed pattern for kind '${item.kind}'.`,
      });
    }
  });

/**
 * Strict Zod mirror of `contracts/mirasa.intake-1.schema.json`.
 */
export const FrozenIntakeBundleSchema = z
  .object({
    schema: z.literal(MIRASA_INTAKE_SCHEMA_ID),
    job_id: z.string().min(8).max(128),
    draft_id: z.string().min(8).max(128),
    submitted_at: z.string().datetime({ offset: true }),
    site: z
      .object({
        address: z.string().min(2).max(240),
        building: z.string().min(1).max(120),
        floor: IntakeFloorSchema,
        unit: z.string().min(1).max(32),
        city: z.string().min(1).max(120).optional(),
        development: z.string().min(1).max(160).optional(),
        tower: z.string().min(1).max(64).optional(),
        district: z.string().min(1).max(120).optional(),
        ward: z.string().min(1).max(120).optional(),
      })
      .strict(),
    trace: z
      .object({
        owner_unit: z.string().min(1).max(32),
        video_unit: z.string().min(1).max(32).nullable().optional(),
        source: z.string().min(1).max(500).nullable().optional(),
        stack: z.string().min(1).max(32).nullable().optional(),
        area_m2: z.number().positive().max(10_000).nullable().optional(),
        identity_confirmed: z.boolean().nullable().optional(),
      })
      .strict(),
    property_type: z.enum(PROPERTY_TYPES),
    property_sub_type: z.enum(PROPERTY_SUB_TYPES).nullable().optional(),
    fields: z.record(z.string().regex(FIELD_KEY_RE), IntakeFieldEntrySchema),
    renovation_notes: z.string().max(2000),
    publication: z
      .object({
        unit_precision: z.enum(INTAKE_UNIT_PRECISIONS),
        slug_hint: z.string().regex(SLUG_HINT_RE).nullable().optional(),
      })
      .strict(),
    media: z.array(FrozenMediaItemSchema),
    lister: z
      .object({
        account_id: z.string().min(8).max(128),
        kind: z.enum(LISTER_KINDS),
      })
      .strict(),
    attestation: z
      .object({
        rights_notice_version: z.string().min(1).max(64).optional(),
        rights_notice_digest: z.string().regex(SHA256_RE),
        attested_at: z.string().datetime({ offset: true }),
      })
      .strict(),
  })
  .strict();

export type FrozenIntakeBundle = z.infer<typeof FrozenIntakeBundleSchema>;

export interface UploadedBundleAssetInput {
  readonly id: string;
  readonly kind: MediaKind;
  readonly s3Key: string;
  readonly status: MediaAssetStatus;
  readonly sizeBytes: number;
  readonly sha256: string | null;
  readonly detectedMime?: string | null;
  readonly declaredMime?: string | null;
  readonly createdAt?: string;
}

export interface BuildFrozenIntakeBundleInput {
  readonly jobId: string;
  readonly draftId: string;
  readonly submittedAt: string;
  readonly accountId: string;
  readonly listerKind?: ListerKind | null;
  readonly payload: IntakeDraftPayload;
  readonly uploadedAssets: readonly UploadedBundleAssetInput[];
  readonly rightsNoticeVersion?: string;
  readonly rightsNoticeDigest?: string;
  readonly attestedAt?: string;
}

export interface BuiltFrozenIntakeBundle {
  readonly bundle: FrozenIntakeBundle;
  readonly canonicalJson: string;
  readonly sha256: string;
}

export class IntakeBundleValidationError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "IntakeBundleValidationError";
    this.code = code;
    this.details = details;
  }
}

function scrubFieldEntry(entry: IntakeFieldEntry): IntakeFieldEntry {
  if (entry.state === "excluded") {
    const scrubbedNote = entry.note ? scrubIntakePii(entry.note, 500) : "";
    return {
      state: "excluded",
      ...(entry.value !== undefined ? { value: entry.value } : {}),
      ...(scrubbedNote.length > 0 ? { note: scrubbedNote } : {}),
    };
  }

  let value = entry.value;
  if (typeof value === "string") {
    value = scrubIntakePii(value, 500) || value.trim();
  } else if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  ) {
    value = {
      vi: scrubIntakePii(value.vi, 1000) || value.vi.trim(),
      en: scrubIntakePii(value.en, 1000) || value.en.trim(),
    };
  } else if (Array.isArray(value)) {
    value = value.map((item) => {
      if (typeof item === "string") {
        return scrubIntakePii(item, 120) || item.trim();
      }
      const scrubbedItemNote = item.note ? scrubIntakePii(item.note, 240) : "";
      return {
        item: scrubIntakePii(item.item, 120) || item.item.trim(),
        ...(item.quantity !== undefined ? { quantity: item.quantity } : {}),
        ...(scrubbedItemNote.length > 0 ? { note: scrubbedItemNote } : {}),
      };
    });
  }

  const scrubbedNote = entry.note ? scrubIntakePii(entry.note, 500) : "";
  return {
    state: "confirmed",
    value,
    ...(entry.currency ? { currency: entry.currency } : {}),
    ...(entry.frequency ? { frequency: entry.frequency } : {}),
    ...(entry.units ? { units: entry.units } : {}),
    ...(scrubbedNote.length > 0 ? { note: scrubbedNote } : {}),
  };
}

const KIND_ORDER: Record<MediaKind, number> = {
  photo: 0,
  video: 1,
  document: 2,
};

function extractExtensionFromAsset(asset: UploadedBundleAssetInput): string {
  const parsed = parseDraftAssetS3Key(asset.s3Key);
  if (parsed) {
    return parsed.ext;
  }
  const dotIdx = asset.s3Key.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < asset.s3Key.length - 1) {
    return asset.s3Key.slice(dotIdx + 1).toLowerCase();
  }
  throw new IntakeBundleValidationError(
    "invalid_media_key",
    `Asset ${asset.id} has an invalid storage key extension.`,
  );
}

/**
 * Deterministically build and validate a canonical `mirasa.intake/1` frozen bundle
 * and compute its SHA-256 digest.
 */
export function buildFrozenIntakeBundle(
  input: BuildFrozenIntakeBundleInput,
): BuiltFrozenIntakeBundle {
  const site = input.payload.site;
  if (!site) {
    throw new IntakeBundleValidationError(
      "missing_location",
      "Location fields (address, building, floor, unit) are required.",
    );
  }

  const address = scrubIntakePii(site.address ?? "", 240);
  const building = scrubIntakePii(site.building ?? "", 120);
  const unit = (site.unit ?? "").trim();
  const floor = site.floor;

  if (
    address.length < 2 ||
    building.length < 1 ||
    unit.length < 1 ||
    floor === null ||
    floor === undefined ||
    String(floor).trim().length === 0
  ) {
    throw new IntakeBundleValidationError(
      "missing_location",
      "All four location fields (address, building, floor, unit) are required.",
    );
  }

  // Enforce pipeline/intake.py plan_query privacy rule (§5.4–5.5):
  // exact unit must NEVER appear inside address or building.
  if (
    containsExactUnitToken(address, unit) ||
    containsExactUnitToken(building, unit)
  ) {
    throw new IntakeBundleValidationError(
      "site_contains_unit",
      "Site address and building must contain only development/building labels, never the exact unit.",
    );
  }

  const normalizedSite: FrozenIntakeBundle["site"] = {
    address,
    building,
    floor: typeof floor === "string" ? floor.trim() : floor,
    unit,
  };

  const optionalSiteStrings: Array<
    ["city" | "development" | "tower" | "district" | "ward", number]
  > = [
    ["city", 120],
    ["development", 160],
    ["tower", 64],
    ["district", 120],
    ["ward", 120],
  ];
  for (const [key, maxLen] of optionalSiteStrings) {
    const rawVal = site[key];
    if (typeof rawVal === "string" && rawVal.trim().length > 0) {
      const cleaned = scrubIntakePii(rawVal, maxLen);
      if (cleaned.length > 0) {
        normalizedSite[key] = cleaned;
      }
    }
  }

  // Filter & deterministically order completed private media assets
  const readyAssets = input.uploadedAssets
    .filter(
      (a) =>
        (a.status === "uploaded" || a.status === "verified") &&
        a.sizeBytes > 0 &&
        typeof a.sha256 === "string" &&
        SHA256_RE.test(a.sha256),
    )
    .slice()
    .sort((a, b) => {
      const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
      if (kindDiff !== 0) return kindDiff;
      const timeA = a.createdAt ?? "";
      const timeB = b.createdAt ?? "";
      if (timeA !== timeB) return timeA.localeCompare(timeB);
      return a.id.localeCompare(b.id);
    });

  const photoCount = readyAssets.filter((a) => a.kind === "photo").length;
  if (photoCount < 1) {
    throw new IntakeBundleValidationError(
      "missing_photo",
      "At least one uploaded photo is required before submitting.",
    );
  }

  const perKindCounter: Record<MediaKind, number> = {
    photo: 0,
    video: 0,
    document: 0,
  };

  const media: FrozenIntakeBundle["media"] = readyAssets.map((asset) => {
    perKindCounter[asset.kind] += 1;
    const seq = String(perKindCounter[asset.kind]).padStart(2, "0");
    const sha256 = asset.sha256 as string;
    const sha8 = sha256.slice(0, 8);
    const ext = extractExtensionFromAsset(asset);
    const contentType = (asset.detectedMime ?? asset.declaredMime ?? "").trim();

    return {
      file: `media/${asset.kind}-${seq}-${sha8}.${ext}`,
      kind: asset.kind,
      sha256,
      bytes: asset.sizeBytes,
      ...(contentType.length >= 3 && contentType.length <= 120
        ? { content_type: contentType }
        : {}),
    };
  });

  // Sort field keys deterministically and scrub any PII in notes/strings
  const rawFields = input.payload.fields ?? {};
  const scrubbedFields: Record<string, IntakeFieldEntry> = {};
  for (const key of Object.keys(rawFields).sort()) {
    // Never leak exact unit_number inside fields if not explicitly exact; unit lives in site.unit
    const entry = rawFields[key];
    if (!entry) continue;
    scrubbedFields[key] = scrubFieldEntry(entry);
  }

  const propertyType =
    input.payload.property_type ??
    (input.payload.intent
      ? intentToPropertyType(input.payload.intent)
      : "ResidentialLease");

  const unitPrecision =
    input.payload.publication?.unit_precision ??
    resolveDefaultUnitPrecision(input.listerKind);

  const publication: FrozenIntakeBundle["publication"] = {
    unit_precision: unitPrecision,
    ...(input.payload.publication?.slug_hint !== undefined
      ? { slug_hint: input.payload.publication.slug_hint }
      : {}),
  };

  const rightsNoticeDigest =
    input.rightsNoticeDigest ??
    input.payload.attestation?.rights_notice_digest ??
    DEFAULT_RIGHTS_NOTICE_DIGEST;

  const rightsNoticeVersion =
    input.rightsNoticeVersion ??
    input.payload.attestation?.rights_notice_version ??
    DEFAULT_RIGHTS_NOTICE_VERSION;

  const attestedAt =
    input.attestedAt ??
    input.payload.attestation?.attested_at ??
    input.submittedAt;

  const candidate: FrozenIntakeBundle = {
    schema: MIRASA_INTAKE_SCHEMA_ID,
    job_id: input.jobId,
    draft_id: input.draftId,
    submitted_at: input.submittedAt,
    site: normalizedSite,
    trace: {
      owner_unit: unit,
    },
    property_type: propertyType,
    ...(input.payload.property_sub_type !== undefined
      ? { property_sub_type: input.payload.property_sub_type }
      : {}),
    fields: scrubbedFields,
    renovation_notes: scrubIntakePii(input.payload.renovation_notes ?? "", 2000),
    publication,
    media,
    lister: {
      account_id: input.accountId,
      kind: input.listerKind ?? "broker",
    },
    attestation: {
      ...(rightsNoticeVersion
        ? { rights_notice_version: rightsNoticeVersion }
        : {}),
      rights_notice_digest: rightsNoticeDigest,
      attested_at: attestedAt,
    },
  };

  const parsed = FrozenIntakeBundleSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new IntakeBundleValidationError(
      "invalid_bundle",
      "Generated mirasa.intake/1 bundle failed schema validation.",
      { issues: parsed.error.issues },
    );
  }

  const canonicalJson = canonicalizeJson(parsed.data);
  const sha256 = sha256Hex(canonicalJson);

  return {
    bundle: parsed.data,
    canonicalJson,
    sha256,
  };
}
