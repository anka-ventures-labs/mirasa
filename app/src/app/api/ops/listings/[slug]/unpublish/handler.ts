import { randomUUID } from "node:crypto";
import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import { z } from "zod";
import {
  authorizeOpsRequest,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import { lockPropertyOfListing } from "@/lib/questions/dossier-builder";
import { purgeWithdrawnBundles } from "@/lib/notify/outbox-worker";
import { sha256Buffer } from "@/lib/security/verify";
import {
  canonicalizeJson,
  getStorageDriver,
  resolveStorageConfig,
  type StoragePort,
} from "@/lib/storage";
import {
  isValidSlug,
  OPS_REQUEST_ID_RE,
  opsJson,
  resolveOpsPool,
  runWithOpsTransaction,
} from "../../../jobs/shared";

const UnpublishRequestSchema = z
  .object({
    reason: z.string().trim().min(1).max(500),
    request_id: z.string().regex(OPS_REQUEST_ID_RE).optional(),
    /**
     * Take the whole home down: end every offer on it and delete its tours for good.
     * Without this only the named listing ends and the tours are kept.
     */
    withdraw_property: z.boolean().optional(),
  })
  .strict();

export interface OpsListingUnpublishDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
  storage?: StoragePort;
  publicBucket?: string;
}

/**
 * `POST /api/ops/listings/[slug]/unpublish` (`ops.listing.manage`, §7.2 step 6, §7.4):
 *
 * Ends public access to one listing (page, chat, media) at once. Its home, the tour and any
 * other offer on that home are untouched: the twin is shared and can be used again.
 *
 * With `withdraw_property: true` the home itself is taken down: every offer ends, all its
 * bundles are tombstoned so that no rollback or publication can bring them back, and
 * their objects are deleted now, with a durable outbox task that retries what failed.
 */
export async function handleOpsListingUnpublishPost(
  request: Request,
  slug: string,
  deps: OpsListingUnpublishDeps = {},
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

  const parsed = UnpublishRequestSchema.safeParse(rawBody);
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

  const { reason, request_id, withdraw_property: withdrawProperty = false } = parsed.data;
  const pool = resolveOpsPool(deps.pool);
  if (!pool) {
    return opsJson({ ok: false, error: "database_unconfigured" }, 503);
  }

  const txResult = await runWithOpsTransaction(pool, async (client) => {
    const found = await client.query<{ id: string }>(
      `SELECT id FROM public.listings WHERE slug = $1`,
      [slug],
    );
    const listingId = found.rows[0]?.id;
    const propertyId = listingId ? await lockPropertyOfListing(client, listingId) : null;
    if (!listingId || !propertyId) {
      return { outcome: "listing_not_found" as const };
    }
    const lockedRes = await client.query<{
      id: string;
      slug: string;
      status: string;
      current_bundle_id: string | null;
    }>(
      `SELECT id, slug, status, current_bundle_id FROM public.listings WHERE id = $1::uuid`,
      [listingId],
    );
    const listing = lockedRes.rows[0];
    const now = new Date().toISOString();

    let withdrawnBundleIds: string[] = [];
    let purgeDedupeKey: string | null = null;
    if (withdrawProperty) {
      const res = await client.query<{ bundle_ids: string[] }>(
        `SELECT public.property_withdraw($1::uuid, $2::timestamptz) AS bundle_ids`,
        [propertyId, now],
      );
      withdrawnBundleIds = res.rows[0].bundle_ids;
      if (withdrawnBundleIds.length > 0) {
        purgeDedupeKey = `ops_property_purge:${propertyId}:${request_id ?? randomUUID()}`;
        await client.query(
          `INSERT INTO public.notification_outbox (
             recipient_account_id, recipient_address, channel, template, payload,
             dedupe_key, status, next_attempt_at
           )
           VALUES (NULL, NULL, 'email', 'ops_property_object_purge', $1::jsonb, $2, 'pending', now())
           ON CONFLICT (dedupe_key) DO NOTHING`,
          [
            JSON.stringify({ property_id: propertyId, withdrawn_bundle_ids: withdrawnBundleIds }),
            purgeDedupeKey,
          ],
        );
      }
    } else {
      await client.query(`SELECT public.listing_unpublish($1::uuid, $2::timestamptz)`, [
        listingId,
        now,
      ]);
    }

    await client.query(
      `INSERT INTO public.audit_events
        (actor, action, subject_type, subject_id, request_id, input_digest, result_ref, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (request_id) DO NOTHING`,
      [
        auth.token.name,
        "ops.listing.unpublish",
        "listing",
        listing.id,
        request_id ?? null,
        sha256Buffer(
          canonicalizeJson({
            slug: listing.slug,
            reason,
            withdrawn_bundle_ids: withdrawnBundleIds,
          }),
        ),
        listing.id,
        JSON.stringify({
          slug: listing.slug,
          previous_status: listing.status,
          property_id: propertyId,
          previous_bundle_id: listing.current_bundle_id,
          property_withdrawn: withdrawProperty,
          withdrawn_bundle_ids: withdrawnBundleIds,
          purge_dedupe_key: purgeDedupeKey,
          reason,
        }),
      ],
    );

    return {
      outcome: "unpublished" as const,
      listingId: String(listing.id),
      previousStatus: listing.status,
      withdrawnBundleIds,
      purgeDedupeKey,
    };
  });

  if (txResult.outcome === "listing_not_found") {
    return opsJson({ ok: false, error: "listing_not_found" }, 404);
  }

  // Delete after the commit. Whatever fails here is retried by the outbox task.
  let purgedObjects = 0;
  let purgeErrors: string[] = [];
  if (txResult.withdrawnBundleIds.length > 0) {
    const purge = await purgeWithdrawnBundles(
      pool,
      txResult.withdrawnBundleIds,
      deps.storage ?? getStorageDriver(),
      deps.publicBucket ?? resolveStorageConfig().publicBucket,
    );
    purgedObjects = purge.deleted;
    purgeErrors = purge.errors;
  }

  return opsJson({
    ok: true,
    listing_id: txResult.listingId,
    slug,
    previous_status: txResult.previousStatus,
    status: "archived",
    withdrawn_bundle_ids: txResult.withdrawnBundleIds,
    property_withdrawn: withdrawProperty,
    purge_queued: txResult.purgeDedupeKey !== null,
    purge_dedupe_key: txResult.purgeDedupeKey,
    purged_objects: purgedObjects,
    purge_errors: purgeErrors,
  });
}
