import { NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { z } from "zod";
import { getPool, withTransaction } from "@/lib/db/pool";
import type { FactEntry, ListingDossierV1 } from "@/lib/mira/types";
import { authorizeOpsRequest, type OpsTokenLookup } from "@/lib/ops/auth";
import {
  describePublicationFailure,
  DossierCompileError,
  lockPropertyOfListing,
  readCompileStates,
  recompilePropertyDossiers,
} from "@/lib/questions/dossier-builder";
import { sha256Buffer, sha256Hex } from "@/lib/security/verify";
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
  type TourBundleManifest,
} from "@/lib/storage";
import {
  promoteVerifiedBundle,
  verifyStagedBundle,
  type BundleRejection,
} from "@/lib/storage/publish-bundle";
import { buildDossierMediaAndTour } from "../../jobs/shared";

const PilotPublishRequestSchema = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/),
    staging_prefix: z.string().min(10).max(200),
    manifest: TourBundleManifestSchema,
    dossier: z.record(z.string(), z.unknown()).optional(),
    request_id: z.string().min(8).max(128).optional(),
    // Optional cross-check. The server reads the engine from the player itself.
    engine_id: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  })
  .strict();

export interface PilotListingRow {
  id: string;
  /** The home; its ID names the storage prefix. */
  propertyId: string;
  slug: string;
  siteId: string;
  status: string;
  currentBundleId: string | null;
  dossierVersion: number;
}

export interface ExistingBundleRow {
  id: string;
  listingId: string;
  version: number;
  contentSha256: string;
  storagePrefix: string;
  publicationKey: string;
  approvedInputSha256: string;
  initialBytes: number;
}

export interface PilotPublishCommitInput {
  listingId: string;
  propertyId: string;
  slug: string;
  actor: string;
  bundleSha256: string;
  publicPrefix: string;
  publicationKey: string;
  approvedInputSha256: string;
  manifest: TourBundleManifest;
  dossierOverride?: Record<string, unknown>;
  requestId?: string;
}

export type PilotPublishCommitResult =
  | {
      outcome: "created" | "idempotent";
      bundleId: string;
      version: number;
      dossierVersion: number;
      bundleSha256: string;
      publicationKey: string;
      storagePrefix: string;
    }
  | {
      outcome: "conflict";
    }
  | {
      outcome: "refused";
      status: 409 | 422;
      error: string;
    };

export interface PilotPromotionInput {
  publicationKey: string;
  listingId: string;
  bundleSha256: string;
  actor: string;
}

export interface PilotPublishRepo {
  getPilotListingSlug(): Promise<string | null>;
  findListingBySlug(slug: string): Promise<PilotListingRow | null>;
  findBundleByPublicationKey(
    publicationKey: string,
  ): Promise<ExistingBundleRow | null>;
  /**
   * Record the intent to publish before objects are copied. Returns `reserved`, `replayed`
   * (already published) or the reason it is refused.
   */
  reservePromotion(input: PilotPromotionInput): Promise<string>;
  commitPilotPublish(
    input: PilotPublishCommitInput,
  ): Promise<PilotPublishCommitResult>;
}

export interface PilotPublishDeps {
  lookupToken?: OpsTokenLookup;
  repo?: PilotPublishRepo;
  storage?: StoragePort;
  privateBucket?: string;
  publicBucket?: string;
}

/**
 * Default Postgres implementation of `PilotPublishRepo` using the `ops` pool.
 */
export function createPgPilotPublishRepo(): PilotPublishRepo {
  return {
    async getPilotListingSlug(): Promise<string | null> {
      const pool = getPool("ops");
      if (!pool) return null;
      const res = await pool.query<{ value: unknown }>(
        "SELECT value FROM public.app_config WHERE key = 'pilot_listing_slug' LIMIT 1",
      );
      const val = res.rows[0]?.value;
      return typeof val === "string" && val.length > 0 ? val : null;
    },

    async findListingBySlug(slug: string): Promise<PilotListingRow | null> {
      const pool = getPool("ops");
      if (!pool) return null;
      const res = await pool.query<{
        id: string;
        property_id: string;
        slug: string;
        site_id: string;
        status: string;
        current_bundle_id: string | null;
        dossier_version: number;
      }>(
        `SELECT
           l.id,
           l.property_id,
           l.slug,
           l.site_id,
           l.status,
           l.current_bundle_id,
           l.dossier_version
         FROM public.listings AS l
         WHERE l.slug = $1
         LIMIT 1`,
        [slug],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        id: String(row.id),
        propertyId: String(row.property_id),
        slug: String(row.slug),
        siteId: String(row.site_id),
        status: String(row.status),
        currentBundleId: row.current_bundle_id
          ? String(row.current_bundle_id)
          : null,
        dossierVersion: Number(row.dossier_version),
      };
    },

    async findBundleByPublicationKey(
      publicationKey: string,
    ): Promise<ExistingBundleRow | null> {
      const pool = getPool("ops");
      if (!pool) return null;
      const res = await pool.query<{
        id: string;
        listing_id: string;
        version: number;
        content_sha256: string;
        storage_prefix: string;
        publication_key: string;
        approved_input_sha256: string;
        initial_bytes: string | number;
      }>(
        `SELECT
           id,
           listing_id,
           version,
           content_sha256,
           storage_prefix,
           publication_key,
           approved_input_sha256,
           initial_bytes
         FROM public.tour_bundles
         WHERE publication_key = $1
         LIMIT 1`,
        [publicationKey],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        id: String(row.id),
        listingId: String(row.listing_id),
        version: Number(row.version),
        contentSha256: String(row.content_sha256),
        storagePrefix: String(row.storage_prefix),
        publicationKey: String(row.publication_key),
        approvedInputSha256: String(row.approved_input_sha256),
        initialBytes: Number(row.initial_bytes),
      };
    },

    async reservePromotion(input: PilotPromotionInput): Promise<string> {
      return withTransaction(async (client) => {
        const res = await client.query<{ outcome: string }>(
          `SELECT outcome FROM public.bundle_promotion_reserve($1, $2::uuid, NULL, $3, $4, NULL)`,
          [input.publicationKey, input.listingId, input.bundleSha256, input.actor],
        );
        return res.rows[0].outcome;
      }, "ops");
    },

    async commitPilotPublish(
      input: PilotPublishCommitInput,
    ): Promise<PilotPublishCommitResult> {
      const work = withTransaction<PilotPublishCommitResult>(async (client) => {
        // Property first: publications, rollbacks and owner answers on this home queue here.
        const propertyId = await lockPropertyOfListing(client, input.listingId);
        if (propertyId !== input.propertyId) {
          throw new Error(`Listing changed homes before commit: ${input.listingId}`);
        }

        // Re-check idempotency under lock
        const existingRes = await client.query<{
          id: string;
          version: number;
          content_sha256: string;
          storage_prefix: string;
          publication_key: string;
          approved_input_sha256: string;
          dossier_version: number;
        }>(
          `SELECT
             b.id,
             b.version,
             b.content_sha256,
             b.storage_prefix,
             b.publication_key,
             b.approved_input_sha256,
             l.dossier_version
           FROM public.tour_bundles b
           JOIN public.listings l ON l.id = b.listing_id
           WHERE b.publication_key = $1
           LIMIT 1`,
          [input.publicationKey],
        );

        const existing = existingRes.rows[0];
        if (existing) {
          if (existing.approved_input_sha256 !== input.approvedInputSha256) {
            return { outcome: "conflict" as const };
          }
          return {
            outcome: "idempotent" as const,
            bundleId: String(existing.id),
            version: Number(existing.version),
            dossierVersion: Number(existing.dossier_version),
            bundleSha256: String(existing.content_sha256),
            publicationKey: String(existing.publication_key),
            storagePrefix: String(existing.storage_prefix),
          };
        }

        const now = new Date();
        if (input.dossierOverride) {
          await recordOverrideFacts(client, propertyId, input.listingId, input.dossierOverride, now);
        }

        const publishedRes = await client.query<{
          outcome: string;
          bundle_id: string;
          bundle_version: number;
          storage_prefix: string;
        }>(
          `SELECT outcome, bundle_id, bundle_version, storage_prefix
             FROM public.property_bundle_publish($1, $2::uuid, $3, $4::jsonb, $5, $6::timestamptz)`,
          [
            input.publicationKey,
            input.listingId,
            input.bundleSha256,
            JSON.stringify(input.manifest),
            input.approvedInputSha256,
            now.toISOString(),
          ],
        );
        const published = publishedRes.rows[0];
        if (published.outcome !== "created") {
          throw new PublicationRefused(published.outcome);
        }
        const bundleId = published.bundle_id;
        const nextBundleVersion = Number(published.bundle_version);

        const versions = await recompilePropertyDossiers(client, {
          propertyId,
          listingId: input.listingId,
          now,
          base: input.dossierOverride as Partial<ListingDossierV1> | undefined,
          buildMediaAndTour: buildDossierMediaAndTour,
        });
        const nextDossierVersion = versions.get(input.listingId)!;

        await client.query(
          `INSERT INTO public.audit_events (
             actor,
             action,
             subject_type,
             subject_id,
             request_id,
             input_digest,
             result_ref,
             detail
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
          [
            input.actor,
            "ops.pilot.publish",
            "listing",
            input.listingId,
            input.requestId ?? null,
            sha256Buffer(input.approvedInputSha256),
            bundleId,
            JSON.stringify({
              slug: input.slug,
              bundle_version: nextBundleVersion,
              dossier_version: nextDossierVersion,
              bundle_sha256: input.bundleSha256,
              publication_key: input.publicationKey,
              file_count: input.manifest.files.length,
              plan_status: input.manifest.plan.status,
            }),
          ],
        );

        return {
          outcome: "created" as const,
          bundleId,
          version: nextBundleVersion,
          dossierVersion: nextDossierVersion,
          bundleSha256: input.bundleSha256,
          publicationKey: input.publicationKey,
          storagePrefix: published.storage_prefix,
        };
      }, "ops");
      return work.catch((err: unknown) => {
        if (err instanceof PublicationRefused) {
          return { outcome: "refused" as const, status: 409 as const, error: err.message };
        }
        const failure = describePublicationFailure(err);
        if (!failure) throw err;
        return { outcome: "refused" as const, ...failure };
      });
    },
  };
}

/** Thrown inside the commit so that facts already written roll back. */
class PublicationRefused extends Error {}

/**
 * Fields of an operator-supplied dossier are stored as facts, in the home or the offer.
 * An answer the owner gave through Q&A is newer than any prepared dossier and is kept.
 */
async function recordOverrideFacts(
  client: PoolClient,
  propertyId: string,
  listingId: string,
  override: Record<string, unknown>,
  now: Date,
): Promise<void> {
  const state = (await readCompileStates(client, propertyId, listingId, now)).get(listingId)!;
  for (const key of ["property_type", "unit_precision", "property_sub_type"] as const) {
    const supplied = override[key];
    if (supplied != null && state[key] != null && supplied !== state[key]) {
      throw new DossierCompileError([`${key}: does not match the listing`]);
    }
  }
  const fields = (override.fields ?? {}) as Record<string, FactEntry>;
  for (const [key, entry] of Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))) {
    const current = state.fields[key];
    if (current && "provenance" in current && current.provenance === "owner_qa_reply") continue;
    await client.query(
      `SELECT 1 FROM public.fact_record($1::uuid, $2, $3::jsonb, NULL, $4::timestamptz)`,
      [listingId, key, JSON.stringify(entry), now.toISOString()],
    );
  }
}

function rejectBundle({ status, body }: BundleRejection): NextResponse {
  return NextResponse.json(
    { ok: false, ...body },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * `POST /api/ops/pilot/publish` handler (§7.2 step 5, §7.4, §8.1).
 *
 * - Enforces dual-gate ops auth with capability `ops.pilot.publish`.
 * - Strictly scoped to `app_config['pilot_listing_slug']` (e.g. `zr3-1615`).
 * - Verifies staged manifest, object digests, Brotli siblings, shared engine and
 *   zero-EXIF/GPS/XMP photo hygiene (`verifyStagedBundle`).
 * - Reserves, then promotes immutable objects to `public/tours/<propertyId>/<bundleSha>/` and
 *   reads them back before anything points at them.
 * - Commits bundle, media, facts, dossiers of every live offer, and `audit_events` in one
 *   transaction with idempotent `publication_key` (`409` on payload mismatch).
 */
export async function handlePilotPublishPost(
  request: Request,
  deps: PilotPublishDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.pilot.publish",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid_json" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const parsed = PilotPublishRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const { slug, staging_prefix, manifest, dossier, request_id, engine_id } = parsed.data;

  // Validate staging prefix strictly matches `staging/<publicationId>/`
  let normalizedStagingPrefix: string;
  try {
    normalizedStagingPrefix = parseStagingPrefix(staging_prefix).prefix;
  } catch (err) {
    const message =
      err instanceof StorageKeyError ? err.message : "Invalid staging prefix";
    return NextResponse.json(
      { ok: false, error: "invalid_staging_prefix", message },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const repo = deps.repo ?? createPgPilotPublishRepo();
  const pilotSlug = await repo.getPilotListingSlug();
  if (!pilotSlug || slug !== pilotSlug) {
    return NextResponse.json(
      { ok: false, error: "pilot_slug_forbidden" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  const listing = await repo.findListingBySlug(slug);
  if (!listing) {
    return NextResponse.json(
      { ok: false, error: "listing_not_found" },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (manifest.listing_key !== listing.id || manifest.site_id !== listing.siteId) {
    return NextResponse.json(
      { ok: false, error: "manifest_listing_mismatch" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const bundleSha256 = computeBundleSha256(manifest);
  const publicationKey = computePublicationKey(listing.id, bundleSha256);
  const approvedInputSha256 = sha256Hex(
    canonicalizeJson({
      slug,
      listing_id: listing.id,
      manifest,
      dossier: dossier ?? null,
    }),
  );

  // Fast-path idempotency / conflict check before touching S3
  const existingBundle = await repo.findBundleByPublicationKey(publicationKey);
  if (existingBundle) {
    if (existingBundle.approvedInputSha256 !== approvedInputSha256) {
      return NextResponse.json(
        {
          ok: false,
          error: "publication_conflict",
          publication_key: publicationKey,
        },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }

    return NextResponse.json(
      {
        ok: true,
        idempotent: true,
        listing_id: listing.id,
        slug: listing.slug,
        bundle_id: existingBundle.id,
        version: existingBundle.version,
        dossier_version: listing.dossierVersion,
        bundle_sha256: existingBundle.contentSha256,
        publication_key: existingBundle.publicationKey,
        storage_prefix: existingBundle.storagePrefix,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  }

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
    engineId: engine_id,
  };
  const verified = await verifyStagedBundle(staged);
  if (!verified.ok) return rejectBundle(verified);

  const reservation = await repo.reservePromotion({
    publicationKey,
    listingId: listing.id,
    bundleSha256,
    actor: auth.token.name,
  });
  if (reservation !== "reserved" && reservation !== "replayed") {
    return NextResponse.json(
      { ok: false, error: reservation },
      { status: 409, headers: { "Cache-Control": "no-store" } },
    );
  }

  // Promote verified objects to immutable `public/tours/<propertyId>/<bundleSha>/`
  const publicPrefix = buildPublicTourPrefix(listing.propertyId, bundleSha256);

  if (reservation === "reserved") {
    const refused = await promoteVerifiedBundle({
      ...staged,
      etags: verified.etags,
      propertyId: listing.propertyId,
    });
    if (refused) return rejectBundle(refused);
  }

  // Commit atomically in DB
  const commitResult = await repo.commitPilotPublish({
    listingId: listing.id,
    propertyId: listing.propertyId,
    slug: listing.slug,
    actor: auth.token.name,
    bundleSha256,
    publicPrefix,
    publicationKey,
    approvedInputSha256,
    manifest,
    dossierOverride: dossier,
    requestId: request_id,
  });

  if (commitResult.outcome === "conflict") {
    return NextResponse.json(
      {
        ok: false,
        error: "publication_conflict",
        publication_key: publicationKey,
      },
      { status: 409, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (commitResult.outcome === "refused") {
    return NextResponse.json(
      { ok: false, error: commitResult.error },
      { status: commitResult.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      idempotent: commitResult.outcome === "idempotent",
      listing_id: listing.id,
      slug: listing.slug,
      bundle_id: commitResult.bundleId,
      version: commitResult.version,
      dossier_version: commitResult.dossierVersion,
      bundle_sha256: commitResult.bundleSha256,
      publication_key: commitResult.publicationKey,
      storage_prefix: commitResult.storagePrefix,
    },
    {
      status: commitResult.outcome === "created" ? 201 : 200,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
