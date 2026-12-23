import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import { z } from "zod";
import {
  authorizeOpsRequest,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import {
  describePublicationFailure,
  lockPropertyOfListing,
  recompilePropertyDossiers,
} from "@/lib/questions/dossier-builder";
import { sha256Buffer } from "@/lib/security/verify";
import {
  buildPublicTourKey,
  canonicalizeJson,
  getStorageDriver,
  resolveStorageConfig,
  TourBundleManifestSchema,
  type StoragePort,
} from "@/lib/storage";
import {
  buildDossierMediaAndTour,
  isValidSlug,
  OPS_REQUEST_ID_RE,
  opsJson,
  resolveOpsPool,
  runWithOpsTransaction,
} from "../../../jobs/shared";

const RollbackRequestSchema = z
  .object({
    to_version: z.number().int().min(1),
    expected_current_version: z.number().int().min(1).optional(),
    reason: z.string().max(500).optional(),
    request_id: z.string().regex(OPS_REQUEST_ID_RE).optional(),
  })
  .strict();

export interface OpsListingRollbackDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
  storage?: StoragePort;
  publicBucket?: string;
}

/**
 * `POST /api/ops/listings/[slug]/rollback` (`ops.listing.manage`, §7.2 step 6, §7.4):
 *
 * Points the home behind a published listing back at an earlier approved, non-withdrawn
 * bundle, and with it every live offer of that home. Each gets a fresh dossier compiled
 * from current facts, so newer owner answers, privacy and paused states are kept. Bundle
 * versions are numbered per home. Never touches entitlement credits.
 */
export async function handleOpsListingRollbackPost(
  request: Request,
  slug: string,
  deps: OpsListingRollbackDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.listing.manage",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  if (!isValidSlug(slug)) {
    return opsJson({ ok: false, error: "invalid_slug" }, 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return opsJson({ ok: false, error: "invalid_json" }, 400);
  }

  const parsed = RollbackRequestSchema.safeParse(rawBody);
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
  const pool = resolveOpsPool(deps.pool);
  if (!pool) {
    return opsJson({ ok: false, error: "database_unconfigured" }, 503);
  }

  const storage = deps.storage ?? getStorageDriver();
  const publicBucket =
    deps.publicBucket ?? resolveStorageConfig().publicBucket;

  // Pre-read listing + target bundle to verify storage objects
  // outside the database row lock.
  const preListingRes = await pool.query<{
    id: string;
    property_id: string;
    status: string;
  }>(
    `SELECT id, property_id, status
       FROM public.listings
      WHERE slug = $1
      LIMIT 1`,
    [slug],
  );
  const preListing = preListingRes.rows[0];
  if (!preListing) {
    return opsJson({ ok: false, error: "listing_not_found" }, 404);
  }

  if (preListing.status === "archived") {
    return opsJson(
      {
        ok: false,
        error: "listing_withdrawn",
        message: "Cannot roll back an unpublished/withdrawn listing.",
      },
      409,
    );
  }
  if (preListing.status !== "published") {
    return opsJson(
      {
        ok: false,
        error: "listing_not_active",
        status: preListing.status,
      },
      409,
    );
  }

  const preTargetRes = await pool.query<{
    id: string;
    version: number;
    content_sha256: string;
    manifest: unknown;
    withdrawn_at: Date | null;
  }>(
    `SELECT id, version, content_sha256, manifest, withdrawn_at
       FROM public.tour_bundles
      WHERE property_id = $1::uuid AND version = $2::integer
      LIMIT 1`,
    [preListing.property_id, data.to_version],
  );
  const preTarget = preTargetRes.rows[0];
  if (!preTarget) {
    return opsJson({ ok: false, error: "bundle_not_found" }, 404);
  }

  if (preTarget.withdrawn_at) {
    return opsJson(
      {
        ok: false,
        error: "bundle_withdrawn",
        bundle_id: preTarget.id,
        to_version: data.to_version,
      },
      409,
    );
  }

  // Validate target bundle manifest and verify immutable objects still exist in public storage
  const parsedManifest = TourBundleManifestSchema.safeParse(preTarget.manifest);
  if (!parsedManifest.success) {
    return opsJson({ ok: false, error: "bundle_manifest_invalid" }, 422);
  }
  const targetManifest = parsedManifest.data;

  for (const fileEntry of targetManifest.files) {
    const key = buildPublicTourKey(
      preListing.property_id,
      preTarget.content_sha256,
      fileEntry.path,
    );
    const head = await storage.headObject({ bucket: publicBucket, key });
    if (!head) {
      return opsJson(
        {
          ok: false,
          error: "bundle_objects_missing",
          path: fileEntry.path,
        },
        422,
      );
    }
  }

  // Pointers and dossiers change together under the property lock
  const txResult = await runWithOpsTransaction(pool, async (client) => {
    const propertyId = await lockPropertyOfListing(client, preListing.id);
    const lockedRes = await client.query<{
      id: string;
      slug: string;
      status: string;
      current_bundle_id: string | null;
      dossier_version: number;
    }>(
      `SELECT id, slug, status, current_bundle_id, dossier_version
         FROM public.listings
        WHERE id = $1::uuid`,
      [preListing.id],
    );
    const locked = lockedRes.rows[0];
    if (!locked || !propertyId) {
      return { outcome: "listing_not_found" as const };
    }
    if (locked.status === "archived") {
      return { outcome: "listing_withdrawn" as const };
    }
    if (locked.status !== "published") {
      return { outcome: "listing_not_active" as const, status: locked.status };
    }

    let currentVersion: number | null = null;
    if (locked.current_bundle_id) {
      const curRes = await client.query<{ version: number }>(
        `SELECT version FROM public.tour_bundles WHERE id = $1::uuid LIMIT 1`,
        [locked.current_bundle_id],
      );
      currentVersion = curRes.rows[0] ? Number(curRes.rows[0].version) : null;
    }

    if (
      data.expected_current_version !== undefined &&
      currentVersion !== data.expected_current_version
    ) {
      return {
        outcome: "version_mismatch" as const,
        currentVersion,
      };
    }

    const targetRes = await client.query<{
      id: string;
      version: number;
      content_sha256: string;
      storage_prefix: string;
      withdrawn_at: Date | null;
    }>(
      `SELECT id, version, content_sha256, storage_prefix, withdrawn_at
         FROM public.tour_bundles
        WHERE property_id = $1::uuid AND version = $2::integer
        LIMIT 1`,
      [propertyId, data.to_version],
    );
    const target = targetRes.rows[0];
    if (!target) {
      return { outcome: "bundle_not_found" as const };
    }

    if (target.withdrawn_at) {
      return {
        outcome: "bundle_withdrawn" as const,
        bundleId: target.id,
      };
    }

    if (locked.current_bundle_id === target.id) {
      return {
        outcome: "idempotent" as const,
        listingId: locked.id,
        fromBundleId: locked.current_bundle_id,
        bundleId: target.id,
        bundleVersion: Number(target.version),
        bundleSha256: target.content_sha256,
        dossierVersion: Number(locked.dossier_version),
        storagePrefix: target.storage_prefix,
      };
    }

    const now = new Date();
    await client.query(
      `SELECT public.property_bundle_rollback($1::uuid, $2::uuid, $3::timestamptz)`,
      [propertyId, target.id, now.toISOString()],
    );
    const versions = await recompilePropertyDossiers(client, {
      propertyId,
      listingId: locked.id,
      now,
      buildMediaAndTour: buildDossierMediaAndTour,
    });
    const nextDossierVersion = versions.get(locked.id)!;

    await client.query(
      `INSERT INTO public.audit_events
        (actor, action, subject_type, subject_id, request_id, input_digest, result_ref, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (request_id) DO NOTHING`,
      [
        auth.token.name,
        "ops.listing.rollback",
        "listing",
        locked.id,
        data.request_id ?? null,
        sha256Buffer(
          canonicalizeJson({
            slug: locked.slug,
            to_version: data.to_version,
            reason: data.reason ?? null,
          }),
        ),
        target.id,
        JSON.stringify({
          slug: locked.slug,
          from_bundle_id: locked.current_bundle_id,
          from_version: currentVersion,
          to_bundle_id: target.id,
          to_version: Number(target.version),
          dossier_version: nextDossierVersion,
          recompiled_listing_ids: [...versions.keys()],
          reason: data.reason?.trim() || null,
        }),
      ],
    );

    return {
      outcome: "rolled_back" as const,
      listingId: locked.id,
      fromBundleId: locked.current_bundle_id,
      bundleId: target.id,
      bundleVersion: Number(target.version),
      bundleSha256: target.content_sha256,
      dossierVersion: nextDossierVersion,
      storagePrefix: target.storage_prefix,
    };
  }).catch((err: unknown) => {
    const failure = describePublicationFailure(err);
    if (!failure) throw err;
    return { outcome: "refused" as const, ...failure };
  });

  if (txResult.outcome === "refused") {
    return opsJson({ ok: false, error: txResult.error }, txResult.status);
  }
  if (txResult.outcome === "listing_not_found") {
    return opsJson({ ok: false, error: "listing_not_found" }, 404);
  }
  if (txResult.outcome === "bundle_not_found") {
    return opsJson({ ok: false, error: "bundle_not_found" }, 404);
  }
  if (txResult.outcome === "listing_withdrawn") {
    return opsJson({ ok: false, error: "listing_withdrawn" }, 409);
  }
  if (txResult.outcome === "listing_not_active") {
    return opsJson(
      { ok: false, error: "listing_not_active", status: txResult.status },
      409,
    );
  }
  if (txResult.outcome === "version_mismatch") {
    return opsJson(
      {
        ok: false,
        error: "version_mismatch",
        current_version: txResult.currentVersion,
      },
      409,
    );
  }
  if (txResult.outcome === "bundle_withdrawn") {
    return opsJson(
      {
        ok: false,
        error: "bundle_withdrawn",
        bundle_id: txResult.bundleId,
      },
      409,
    );
  }

  return opsJson({
    ok: true,
    idempotent: txResult.outcome === "idempotent",
    listing_id: txResult.listingId,
    slug,
    from_bundle_id: txResult.fromBundleId,
    bundle_id: txResult.bundleId,
    bundle_version: txResult.bundleVersion,
    bundle_sha256: txResult.bundleSha256,
    dossier_version: txResult.dossierVersion,
    storage_prefix: txResult.storagePrefix,
  });
}
