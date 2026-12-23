import { containsExactUnitToken } from "@/lib/intake/schema";
import { stricterPrecision } from "@/lib/listings/privacy";
import type { UnitPrecision } from "@/lib/listings/schema";
import { generateOpaqueSlug, SlugPrivacyError } from "@/lib/listings/slug";
import { getFieldDefinition } from "@/lib/mira/contracts";
import type { FactEntry, ListingDossierV1 } from "@/lib/mira/types";
import {
  compileListingDossier,
  describePublicationFailure,
  recompilePropertyDossiers,
} from "@/lib/questions/dossier-builder";
import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import { z } from "zod";
import {
  authorizeOpsRequest,
  type OpsAuditInput,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import { sha256Buffer } from "@/lib/security/verify";
import {
  buildPublicTourPrefix,
  canonicalizeJson,
  computeBundleSha256,
  computePublicationKey,
  getStorageDriver,
  parseStagingPrefix,
  resolveStorageConfig,
  StorageKeyError,
  TourBundleManifestSchema,
  type StoragePort,
} from "@/lib/storage";
import { promoteVerifiedBundle, verifyStagedBundle } from "@/lib/storage/publish-bundle";
import {
  buildDossierMediaAndTour,
  isValidUuid,
  OPS_REQUEST_ID_RE,
  opsJson,
  resolveOpsPool,
  runWithOpsTransaction,
  SLUG_RE,
  writeOpsAudit,
} from "../../shared";

/**
 * Trace-sourced facts allowed from `--facts` (§7.2):
 * operator trace may only supply physical/plan fields and NEVER overrides
 * owner terms, pricing, privacy, or `owner_intake` / `owner_qa_reply` facts.
 */
const ALLOWED_TRACE_FACT_KEYS = new Set([
  "living_area",
  "bedrooms_total",
  "bathrooms_total_integer",
  "entry_level",
  "stories_total",
  "balcony_direction",
  "direction_faces",
  "property_sub_type",
]);

const JobPublishRequestSchema = z
  .object({
    expected_revision: z.number().int().min(1),
    staging_prefix: z.string().min(10).max(200),
    manifest: TourBundleManifestSchema,
    // Accepted from older tools and ignored: the server generates every slug.
    slug: z.string().regex(SLUG_RE).optional(),
    title: z.string().min(1).max(200).optional(),
    facts: z.record(z.string(), z.unknown()).optional(),
    dossier: z.record(z.string(), z.unknown()).optional(),
    publication_key: z.string().min(8).max(255).optional(),
    request_id: z.string().regex(OPS_REQUEST_ID_RE).optional(),
    // Optional cross-check. The server reads the engine from the player itself.
    engine_id: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  })
  .strict();

export interface OpsJobPublishDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
  storage?: StoragePort;
  privateBucket?: string;
  publicBucket?: string;
  recordAudit?: (input: OpsAuditInput) => Promise<void>;
}

/**
 * The public name of a new listing. The owner's `slug_hint` and an operator's `slug` are
 * ignored: either could name the unit, and a URL cannot be taken back once shared.
 */
function generateSlugForJob(
  frozenBundle: Record<string, unknown>,
  facts: Record<string, Record<string, unknown>>,
  precision: UnitPrecision,
): string {
  const site = (frozenBundle.site ?? {}) as Record<string, unknown>;
  const trace = (frozenBundle.trace ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" || typeof v === "number" ? v : null);
  return generateOpaqueSlug({
    propertySubType: text(frozenBundle.property_sub_type)?.toString(),
    bedrooms: typeof facts.bedrooms_total?.value === "number" ? facts.bedrooms_total.value : null,
    siteSlug: text(site.development)?.toString(),
    unitPrecision: precision,
    privateTokens: [site.unit, site.floor, site.address, trace.stack, facts.floor_level?.value, facts.unit_number?.value].map(text),
  });
}

function deriveSafeTitleFromBundle(
  frozenBundle: Record<string, unknown>,
): string {
  const site =
    frozenBundle.site && typeof frozenBundle.site === "object"
      ? (frozenBundle.site as Record<string, unknown>)
      : {};
  const building =
    typeof site.building === "string" && site.building.trim().length > 0
      ? site.building.trim()
      : "Mirasa Residence";
  const development =
    typeof site.development === "string" && site.development.trim().length > 0
      ? site.development.trim()
      : null;
  const fields =
    frozenBundle.fields && typeof frozenBundle.fields === "object"
      ? (frozenBundle.fields as Record<string, Record<string, unknown>>)
      : {};
  const beds = fields.bedrooms_total?.value;
  const bedLabel =
    typeof beds === "number" && Number.isFinite(beds) && beds > 0
      ? `${beds}PN`
      : null;

  return [building, development, bedLabel].filter(Boolean).join(" · ").slice(0, 200);
}

/**
 * Merge `owner_intake` facts from the frozen bundle with optional operator trace facts.
 * Trace facts are restricted to `ALLOWED_TRACE_FACT_KEYS` and never overwrite owner facts (§7.2);
 * on a republish the database enforces that against the current facts. Fields of an operator
 * dossier are facts too. Every value is a complete `mirasa.listing/1` field entry.
 */
function buildPublishFacts(
  frozenBundle: Record<string, unknown>,
  traceFacts: Record<string, unknown> | undefined,
  isInitialPublish: boolean,
  overrideDossier: Record<string, unknown> | undefined,
): Record<string, Record<string, unknown>> {
  const merged: Record<string, Record<string, unknown>> = {};

  if (isInitialPublish) {
    const rawIntakeFields =
      frozenBundle.fields && typeof frozenBundle.fields === "object"
        ? (frozenBundle.fields as Record<string, unknown>)
        : {};
    for (const [key, raw] of Object.entries(rawIntakeFields)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      const state = obj.state;
      if (state !== "confirmed" && state !== "excluded") continue;
      const entry: Record<string, unknown> = {
        state,
        value: state === "excluded" ? false : obj.value,
        provenance: "owner_intake",
        ...i18n("display", obj.display_vi, obj.display_en),
        ...(typeof obj.note === "string" && obj.note.trim().length > 0
          ? i18n("note", obj.note.trim(), obj.note.trim())
          : {}),
      };
      if (state === "confirmed") {
        for (const attr of ["currency", "frequency", "units"]) {
          if (obj[attr]) entry[attr] = obj[attr];
        }
        if (key === "list_price" && !entry.frequency && frozenBundle.property_type === "Residential") {
          entry.frequency = "OneTime";
        }
      }
      merged[key] = entry;
    }
  }

  if (traceFacts) {
    for (const [key, entry] of Object.entries(traceFacts)) {
      if (!ALLOWED_TRACE_FACT_KEYS.has(key)) continue;
      // Never override an owner_intake fact
      if (merged[key]) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const state = obj.state === "confirmed" ? "confirmed" : null;
      if (!state || obj.value === undefined || obj.value === null) continue;
      const provenance =
        obj.provenance === "verified_plan" ||
        obj.provenance === "media_observed" ||
        obj.provenance === "operator"
          ? obj.provenance
          : "verified_plan";
      merged[key] = {
        state: "confirmed",
        value: obj.value,
        provenance,
        ...i18n("display", obj.display_vi, obj.display_en),
        ...(typeof obj.source_ref === "string" ? { source_ref: obj.source_ref } : {}),
      };
    }
  }

  if (overrideDossier?.fields && typeof overrideDossier.fields === "object") {
    Object.assign(merged, overrideDossier.fields);
  }
  // Keys outside the registry have nowhere to be stored, so they are not published either.
  return Object.fromEntries(Object.entries(merged).filter(([key]) => getFieldDefinition(key)));
}

function i18n(name: "display" | "note", vi: unknown, en: unknown): Record<string, unknown> {
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const [v, e] = [text(vi) ?? text(en), text(en) ?? text(vi)];
  return v ? { [name]: { vi: v, en: e } } : {};
}

/**
 * `POST /api/ops/jobs/[id]/publish` (`ops.job.publish`, §7.2 step 5, §7.4):
 *
 * - Validates staged `bundle.json`, every object's byte length & SHA-256, Brotli siblings,
 *   the shared engine, and zero-EXIF/GPS/XMP/IPTC/COM hygiene on every photo, poster, and
 *   OG image (`verifyStagedBundle`).
 * - Reserves the property and listing IDs, then promotes immutable objects to
 *   `public/tours/<propertyId>/<bundleSha>/` and reads them back before any pointer changes.
 * - In one transaction: `public.publish_listing_job` (idempotent `publication_key`, settles
 *   the held `tour_credit` once on initial publish, never on republish) and a recompile of
 *   every live offer of the home.
 */
export async function handleOpsJobPublishPost(
  request: Request,
  jobId: string,
  deps: OpsJobPublishDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.job.publish",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  if (!isValidUuid(jobId)) {
    return opsJson({ ok: false, error: "invalid_job_id" }, 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return opsJson({ ok: false, error: "invalid_json" }, 400);
  }

  const parsed = JobPublishRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return opsJson(
      {
        ok: false,
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
      400,
    );
  }

  const data = parsed.data;
  const manifest = data.manifest;

  let normalizedStagingPrefix: string;
  try {
    normalizedStagingPrefix = parseStagingPrefix(data.staging_prefix).prefix;
  } catch (err) {
    const message =
      err instanceof StorageKeyError ? err.message : "Invalid staging prefix";
    return opsJson(
      { ok: false, error: "invalid_staging_prefix", message },
      400,
    );
  }

  const pool = resolveOpsPool(deps.pool);
  if (!pool) {
    return opsJson({ ok: false, error: "database_unconfigured" }, 503);
  }

  // Load job & any existing listing / dossier
  const jobRes = await pool.query<{
    id: string;
    draft_id: string;
    account_id: string;
    listing_id: string | null;
    status: string;
    operator: string | null;
    revision: number;
    frozen_bundle_json: Record<string, unknown>;
    frozen_bundle_sha256: string;
  }>(
    `SELECT id, draft_id, account_id, listing_id, status, operator, revision,
            frozen_bundle_json, frozen_bundle_sha256
       FROM public.tour_jobs
      WHERE id = $1::uuid
      LIMIT 1`,
    [jobId],
  );
  const job = jobRes.rows[0];
  if (!job) {
    return opsJson({ ok: false, error: "job_not_found" }, 404);
  }

  if (job.operator && job.operator !== auth.token.name) {
    return opsJson(
      {
        ok: false,
        error: "operator_conflict",
        assigned_operator: job.operator,
      },
      409,
    );
  }

  const bundleSha256 = computeBundleSha256(manifest);
  const publicationKey =
    data.publication_key ?? computePublicationKey(job.id, bundleSha256);

  // Fast-path idempotency / conflict check before touching S3
  const existingBundleRes = await pool.query<{
    id: string;
    listing_id: string;
    job_id: string | null;
    version: number;
    content_sha256: string;
    storage_prefix: string;
    slug: string;
    dossier_version: number;
  }>(
    `SELECT tb.id, tb.listing_id, tb.job_id, tb.version, tb.content_sha256,
            tb.storage_prefix, l.slug, l.dossier_version
       FROM public.tour_bundles AS tb
       JOIN public.listings AS l ON l.id = tb.listing_id
      WHERE tb.publication_key = $1
      LIMIT 1`,
    [publicationKey],
  );
  const existingBundle = existingBundleRes.rows[0];
  if (existingBundle) {
    if (
      existingBundle.job_id !== job.id ||
      existingBundle.content_sha256 !== bundleSha256
    ) {
      return opsJson(
        {
          ok: false,
          error: "publication_conflict",
          publication_key: publicationKey,
        },
        409,
      );
    }
    return opsJson(
      {
        ok: true,
        idempotent: true,
        job_id: job.id,
        listing_id: existingBundle.listing_id,
        slug: existingBundle.slug,
        bundle_id: existingBundle.id,
        bundle_version: Number(existingBundle.version),
        dossier_version: Number(existingBundle.dossier_version),
        revision: Number(job.revision),
        bundle_sha256: existingBundle.content_sha256,
        publication_key: publicationKey,
        storage_prefix: existingBundle.storage_prefix,
        credit_settled: false,
      },
      200,
    );
  }

  if (Number(job.revision) !== data.expected_revision) {
    return opsJson(
      {
        ok: false,
        error: "revision_mismatch",
        current_status: job.status,
        current_revision: Number(job.revision),
      },
      409,
    );
  }

  const isInitialPublish = job.status === "review" && job.listing_id === null;
  const isRepublish = job.status === "published" && job.listing_id !== null;
  if (!isInitialPublish && !isRepublish) {
    return opsJson(
      {
        ok: false,
        error: "invalid_status",
        current_status: job.status,
      },
      409,
    );
  }

  if (manifest.listing_key !== (job.listing_id ?? job.id)) {
    return opsJson({ ok: false, error: "listing_key_mismatch" }, 422);
  }

  // Load existing listing metadata if republishing
  let existingListing: {
    id: string;
    slug: string;
    title: string;
    site_id: string;
    property_type: string;
    unit_precision: UnitPrecision;
    property_precision: UnitPrecision;
  } | null = null;
  if (job.listing_id) {
    const lRes = await pool.query<{
      id: string;
      slug: string;
      title: string;
      site_id: string;
      property_type: string;
      unit_precision: UnitPrecision;
      property_precision: UnitPrecision;
    }>(
      `SELECT l.id, l.slug, l.title, l.site_id, l.property_type, l.unit_precision,
              p.unit_precision AS property_precision
         FROM public.listings AS l
         JOIN public.properties AS p ON p.id = l.property_id
        WHERE l.id = $1::uuid
        LIMIT 1`,
      [job.listing_id],
    );
    existingListing = lRes.rows[0] ?? null;
    if (existingListing?.site_id !== manifest.site_id) {
      return opsJson({ ok: false, error: "site_id_mismatch" }, 422);
    }
  }

  const title =
    data.title?.trim() ||
    existingListing?.title ||
    deriveSafeTitleFromBundle(job.frozen_bundle_json);

  // Verify staged manifest & every staged object in privateBucket before committing
  const storage = deps.storage ?? getStorageDriver();
  const config = resolveStorageConfig();
  const privateBucket = deps.privateBucket ?? config.privateBucket;
  const publicBucket = deps.publicBucket ?? config.publicBucket;

  const staged = {
    storage,
    privateBucket,
    publicBucket,
    stagingPrefix: normalizedStagingPrefix,
    manifest,
    bundleSha256,
    engineId: data.engine_id,
  };
  const verified = await verifyStagedBundle(staged);
  if (!verified.ok) return opsJson({ ok: false, ...verified.body }, verified.status);

  const publishFacts = buildPublishFacts(
    job.frozen_bundle_json,
    data.facts,
    isInitialPublish,
    data.dossier,
  );

  // The offer type and the privacy level were set by the owner; an operator dossier can
  // only repeat them.
  const frozenType =
    job.frozen_bundle_json.property_type === "Residential" ? "Residential" : "ResidentialLease";
  const propertyType = existingListing?.property_type ?? frozenType;
  const requested = (job.frozen_bundle_json.publication as { unit_precision?: UnitPrecision })
    ?.unit_precision ?? "floor_band";
  const precision = existingListing
    ? stricterPrecision(existingListing.property_precision, existingListing.unit_precision)
    : requested;
  const unit = (job.frozen_bundle_json.site as { unit?: string })?.unit;
  let slug: string;
  try {
    slug = existingListing?.slug ?? generateSlugForJob(job.frozen_bundle_json, publishFacts, precision);
  } catch (err) {
    if (!(err instanceof SlugPrivacyError)) throw err;
    return opsJson({ ok: false, error: "slug_would_name_unit" }, 422);
  }
  if (
    (data.dossier?.property_type ?? propertyType) !== propertyType ||
    Object.keys((data.dossier?.fields as object | undefined) ?? {}).some((key) => !getFieldDefinition(key))
  ) {
    return opsJson({ ok: false, error: "invalid_dossier" }, 422);
  }
  if (
    (data.dossier?.unit_precision ?? precision) !== precision ||
    (precision !== "exact" &&
      containsExactUnitToken(
        JSON.stringify({ slug, title, dossier: data.dossier, facts: publishFacts, manifest }),
        unit,
      ))
  ) {
    return opsJson({ ok: false, error: "publication_privacy_mismatch" }, 422);
  }

  const now = new Date();
  const base = data.dossier as Partial<ListingDossierV1> | undefined;
  if (isInitialPublish) {
    // Everything the first dossier contains is known here, so refuse a bad one before
    // copying anything to the public bucket.
    try {
      compileListingDossier({
        listingId: job.id,
        now,
        base,
        buildMediaAndTour: buildDossierMediaAndTour,
        state: {
          slug,
          title,
          lifecycle: "active",
          standard_status: "Active",
          property_type: frozenType,
          property_sub_type:
            job.frozen_bundle_json.property_sub_type as ListingDossierV1["property_sub_type"],
          unit_precision: precision,
          dossier_version: 0,
          facts_version: 0,
          published_at: null,
          dossier: null,
          current: false,
          bundle: { id: "", sha256: bundleSha256, manifest },
          fields: publishFacts as unknown as Record<string, FactEntry>,
          faq: [],
          secrets: { ...(unit ? { unit_number: unit } : {}) },
        },
      });
    } catch (err) {
      const failure = describePublicationFailure(err);
      if (!failure) throw err;
      return opsJson({ ok: false, error: failure.error }, failure.status);
    }
  }

  // Record the intent and learn the object prefix before copying anything. The reservation
  // also keeps a concurrent purge away from this prefix.
  const reserveRes = await pool.query<{ outcome: string; property_id: string }>(
    `SELECT outcome, property_id
       FROM public.bundle_promotion_reserve($1, NULL, $2::uuid, $3, $4, $5::integer)`,
    [publicationKey, job.id, bundleSha256, auth.token.name, data.expected_revision],
  );
  const reservation = reserveRes.rows[0];
  if (reservation.outcome === "publication_conflict") {
    return opsJson(
      { ok: false, error: "publication_conflict", publication_key: publicationKey },
      409,
    );
  }
  if (reservation.outcome === "reserved") {
    const refused = await promoteVerifiedBundle({
      ...staged,
      etags: verified.etags,
      propertyId: reservation.property_id,
    });
    if (refused) return opsJson({ ok: false, ...refused.body }, refused.status);
  } else if (reservation.outcome !== "replayed") {
    return opsJson({ ok: false, error: reservation.outcome }, 409);
  }

  const publishRow = await runWithOpsTransaction(pool, async (client) => {
    const res = await client.query<{
      outcome: string;
      replayed: boolean;
      job_id: string | null;
      listing_id: string | null;
      bundle_id: string | null;
      bundle_version: number | null;
      dossier_version: number | null;
      revision: number | null;
      credit_settled: boolean;
    }>(
      `SELECT outcome, replayed, job_id, listing_id, bundle_id, bundle_version,
              dossier_version, revision, credit_settled
         FROM public.publish_listing_job(
           $1::uuid, $2::integer, $3::text, $4::text, $5::text, $6::jsonb, $7::text, $8::text,
           NULL, $9::jsonb
         )`,
      [
        job.id,
        data.expected_revision,
        auth.token.name,
        publicationKey,
        bundleSha256,
        JSON.stringify(manifest),
        slug,
        title,
        JSON.stringify(
          Object.fromEntries(Object.entries(publishFacts).map(([key, entry]) => [key, { entry }])),
        ),
      ],
    );

    const row = res.rows[0];
    if (!row) {
      throw new Error("publish_listing_job returned no row");
    }
    if (row.outcome === "published") {
      await recompilePropertyDossiers(client, {
        propertyId: reservation.property_id,
        listingId: row.listing_id,
        now,
        base,
        buildMediaAndTour: buildDossierMediaAndTour,
      });
    }
    // A replay keeps the slug of the first attempt, not the one generated just now.
    const stored = await client.query<{ slug: string }>(
      `SELECT slug FROM public.listings WHERE id = $1::uuid`,
      [row.listing_id],
    );
    return { ...row, slug: stored.rows[0]?.slug };
  }).catch((err: unknown) => {
    const failure = describePublicationFailure(err);
    if (!failure) throw err;
    return failure;
  });

  if ("error" in publishRow) {
    return opsJson({ ok: false, error: publishRow.error }, publishRow.status);
  }
  if (publishRow.outcome === "not_found") {
    return opsJson({ ok: false, error: "job_not_found" }, 404);
  }
  if (publishRow.outcome === "publication_conflict") {
    return opsJson(
      { ok: false, error: "publication_conflict", publication_key: publicationKey },
      409,
    );
  }
  if (publishRow.outcome === "revision_mismatch") {
    return opsJson(
      {
        ok: false,
        error: "revision_mismatch",
        current_revision: publishRow.revision,
      },
      409,
    );
  }
  if (publishRow.outcome === "invalid_status" || publishRow.outcome === "listing_closed") {
    return opsJson({ ok: false, error: publishRow.outcome }, 409);
  }

  const listingId = String(publishRow.listing_id);
  const storagePrefix = buildPublicTourPrefix(reservation.property_id, bundleSha256);

  if (data.request_id) {
    await writeOpsAudit(
      {
        actor: auth.token.name,
        action: "ops.job.publish",
        subjectType: "tour_job",
        subjectId: job.id,
        requestId: data.request_id,
        inputDigest: sha256Buffer(
          canonicalizeJson({
            job_id: job.id,
            bundle_sha256: bundleSha256,
            publication_key: publicationKey,
          }),
        ),
        resultRef: `bundle:${publishRow.bundle_id}`,
        detail: {
          listing_id: listingId,
          slug: publishRow.slug,
          bundle_id: publishRow.bundle_id,
          bundle_version: publishRow.bundle_version,
          dossier_version: publishRow.dossier_version,
          credit_settled: Boolean(publishRow.credit_settled),
          replayed: Boolean(publishRow.replayed),
        },
      },
      { pool, recordAudit: deps.recordAudit },
    );
  }

  return opsJson(
    {
      ok: true,
      idempotent: Boolean(publishRow.replayed),
      job_id: String(publishRow.job_id),
      listing_id: listingId,
      slug: publishRow.slug,
      bundle_id: String(publishRow.bundle_id),
      bundle_version: Number(publishRow.bundle_version),
      dossier_version: Number(publishRow.dossier_version),
      revision: Number(publishRow.revision),
      bundle_sha256: bundleSha256,
      publication_key: publicationKey,
      storage_prefix: storagePrefix,
      credit_settled: Boolean(publishRow.credit_settled),
    },
    publishRow.replayed ? 200 : 201,
  );
}
