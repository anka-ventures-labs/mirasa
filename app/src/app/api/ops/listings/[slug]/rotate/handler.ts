import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import { z } from "zod";
import { containsExactUnitToken } from "@/lib/intake/schema";
import { stricterPrecision } from "@/lib/listings/privacy";
import { unitPrecision, type UnitPrecision } from "@/lib/listings/schema";
import { generateOpaqueSlug, SlugPrivacyError, slugifyName } from "@/lib/listings/slug";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { authorizeOpsRequest, type OpsTokenLookup } from "@/lib/ops/auth";
import {
  describePublicationFailure,
  recompilePropertyDossiers,
} from "@/lib/questions/dossier-builder";
import {
  buildDossierMediaAndTour,
  isValidSlug,
  OPS_REQUEST_ID_RE,
  opsJson,
  resolveOpsPool,
  runWithOpsTransaction,
} from "../../../jobs/shared";

const RotateRequestSchema = z
  .object({
    /** `gone`: the old URL answers 410 for good. `redirect`: it answers 301. */
    disposition: z.enum(["redirect", "gone"]),
    /** Can only become stricter, for the home and all its offers. Needs `gone`. */
    unit_precision: unitPrecision.optional(),
    /** Replaces the title in both languages. By default parts naming the unit are dropped. */
    title: z.string().trim().min(1).max(200).optional(),
    reason: z.string().trim().min(1).max(500),
    /**
     * Needed with a stricter precision: the bundle whose photos, plan image and tour the
     * operator has checked for the unit, floor and stack. Software cannot see those.
     */
    reviewed_bundle_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    request_id: z.string().regex(OPS_REQUEST_ID_RE).optional(),
  })
  .strict();

export interface OpsListingRotateDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
}

interface ListingRow {
  id: string;
  title: string;
  status: string;
  short_id: string;
  property_sub_type: string | null;
  bedrooms_total: number | null;
  subdivision_name: string | null;
  listing_precision: UnitPrecision;
  property_precision: UnitPrecision;
  unit_number: string | null;
  stack: string | null;
  unparsed_address: string | null;
  floor_level: string | null;
  bundle_sha256: string | null;
  dossier: ListingDossierV1 | null;
}

/** "Zurich 3 · 1615" without the parts that name the unit, stack or floor. */
function withoutPrivateParts(title: string, secrets: readonly (string | null)[]): string {
  const names = new Set(secrets.map((s) => slugifyName(s ?? "")).filter(Boolean));
  return title
    .split(" · ")
    .filter((part) => !slugifyName(part).split("-").some((word) => names.has(word)) && !names.has(slugifyName(part)))
    .join(" · ");
}

/** Thrown inside the transaction so that the rotation rolls back. */
class UnitStillPublic extends Error {}

/**
 * `POST /api/ops/listings/[slug]/rotate` (`ops.listing.manage`, OD-E1):
 *
 * Gives a listing a new generated slug and retires the old one for good. With `gone` it
 * also gets a new short ID and media route key, so no saved URL leads to it any more.
 * Slug, IDs, precision, `pilot_listing_slug`, audit event and dossiers change in one
 * transaction. The home's stored objects stay where they are.
 */
export async function handleOpsListingRotatePost(
  request: Request,
  slug: string,
  deps: OpsListingRotateDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.listing.manage",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) return auth.response;
  if (!isValidSlug(slug)) return opsJson({ ok: false, error: "invalid_slug" }, 400);

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return opsJson({ ok: false, error: "invalid_json" }, 400);
  }
  const parsed = RotateRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return opsJson(
      {
        ok: false,
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      },
      400,
    );
  }
  const data = parsed.data;

  const pool = resolveOpsPool(deps.pool);
  if (!pool) return opsJson({ ok: false, error: "database_unconfigured" }, 503);

  const listingRes = await pool.query<ListingRow>(
    `SELECT l.id, l.title, l.status, l.short_id, p.property_sub_type, l.bedrooms_total, l.subdivision_name,
            l.unit_precision AS listing_precision, p.unit_precision AS property_precision,
            s.unit_number, s.stack, s.unparsed_address, f.value #>> '{}' AS floor_level,
            b.content_sha256 AS bundle_sha256, d.body AS dossier
       FROM public.listings l
       JOIN public.properties p ON p.id = l.property_id
       LEFT JOIN public.property_private s ON s.property_id = p.id
       LEFT JOIN public.property_facts f ON f.property_id = p.id AND f.field_key = 'floor_level'
        AND f.state = 'confirmed' AND f.superseded_at IS NULL
       LEFT JOIN public.tour_bundles b ON b.id = l.current_bundle_id
       LEFT JOIN public.listing_dossiers d ON d.listing_id = l.id AND d.version = l.dossier_version
      WHERE l.slug = $1`,
    [slug],
  );
  const listing = listingRes.rows[0];
  if (!listing) {
    // Most likely a retry after a lost response.
    const retired = await pool.query<{ slug: string }>(
      `SELECT l.slug FROM public.listing_slug_redirects r JOIN public.listings l ON l.id = r.listing_id
        WHERE r.old_slug = $1`,
      [slug],
    );
    return retired.rows[0]
      ? opsJson({ ok: false, error: "slug_retired", current_slug: retired.rows[0].slug }, 409)
      : opsJson({ ok: false, error: "listing_not_found" }, 404);
  }

  const before = stricterPrecision(listing.property_precision, listing.listing_precision);
  const after = stricterPrecision(before, data.unit_precision);
  if (after !== before && listing.bundle_sha256 && data.reviewed_bundle_sha256 !== listing.bundle_sha256) {
    return opsJson(
      { ok: false, error: "bundle_review_required", current_bundle_sha256: listing.bundle_sha256 },
      422,
    );
  }

  const secrets = [listing.unit_number, listing.stack, listing.floor_level];
  const scrub = (text: string) => (after === "exact" ? text : withoutPrivateParts(text, secrets));
  const title = data.title ?? scrub(listing.title);
  if (!title) return opsJson({ ok: false, error: "title_required" }, 422);
  const publicTitle = data.title
    ? { vi: data.title, en: data.title }
    : { vi: scrub(listing.dossier?.title?.vi ?? "") || title, en: scrub(listing.dossier?.title?.en ?? "") || title };

  let newSlug: string;
  try {
    newSlug = generateOpaqueSlug({
      propertySubType: listing.property_sub_type,
      bedrooms: listing.bedrooms_total,
      siteSlug: listing.subdivision_name,
      unitPrecision: after,
      shortId: data.disposition === "gone" ? undefined : listing.short_id,
      privateTokens: [...secrets, listing.unparsed_address],
    });
  } catch (err) {
    if (!(err instanceof SlugPrivacyError)) throw err;
    return opsJson({ ok: false, error: "slug_would_name_unit" }, 422);
  }
  if (newSlug === slug) return opsJson({ ok: false, error: "slug_unchanged" }, 409);

  const now = new Date();
  try {
    const rotated = await runWithOpsTransaction(pool, async (client) => {
      const res = await client.query<{ property_id: string; short_id: string; asset_route_key: string; ids_rotated: boolean; unit_precision: UnitPrecision }>(
        `SELECT property_id, short_id, asset_route_key, ids_rotated, unit_precision
           FROM public.listing_rotate_slug($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)`,
        [listing.id, slug, newSlug, data.disposition, data.unit_precision ?? null, title, data.reason,
          auth.token.name, data.request_id ?? null, now.toISOString()],
      );
      const row = res.rows[0]!;
      // A withdrawn or closed offer has no public dossier to refresh.
      const versions = await recompilePropertyDossiers(client, {
        propertyId: row.property_id,
        listingId: listing.status === "archived" ? null : listing.id,
        now,
        base: listing.dossier ? { ...listing.dossier, title: publicTitle } : undefined,
        buildMediaAndTour: buildDossierMediaAndTour,
      });
      if (row.unit_precision !== "exact" && versions.size > 0) {
        const bodies = await client.query<{ body: string }>(
          `SELECT d.body::text AS body FROM public.listings l
             JOIN public.listing_dossiers d ON d.listing_id = l.id AND d.version = l.dossier_version
            WHERE l.id = ANY ($1::uuid[])`,
          [[...versions.keys()]],
        );
        // Two characters also occur as ordinary numbers ("12 months"), so those are left
        // to the field filter.
        const names = [listing.unit_number, listing.stack].filter((s) => (s?.trim().length ?? 0) >= 3);
        if (bodies.rows.some(({ body }) => names.some((name) => containsExactUnitToken(body, name)))) {
          throw new UnitStillPublic();
        }
      }
      return { ...row, dossier_version: versions.get(listing.id) ?? null, recompiled_listing_ids: [...versions.keys()] };
    });
    return opsJson({
      ok: true,
      listing_id: listing.id,
      old_slug: slug,
      slug: newSlug,
      disposition: data.disposition,
      title,
      ...rotated,
    });
  } catch (err) {
    if (err instanceof UnitStillPublic) return opsJson({ ok: false, error: "unit_still_public" }, 422);
    const { code, message } = err as { code?: string; message?: string };
    if (code === "22023") return opsJson({ ok: false, error: "rotation_refused", message }, 422);
    if (code === "23505") return opsJson({ ok: false, error: "rotation_conflict" }, 409);
    const failure = describePublicationFailure(err);
    if (!failure) throw err;
    return opsJson({ ok: false, error: failure.error }, failure.status);
  }
}
