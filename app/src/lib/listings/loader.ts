/**
 * Published listing loader for `/p/[slug]` (§3.4.4, §4.9).
 *
 * Production reads exactly one row from `public_listings_view` (listings anybody with the
 * link may open, joined to their current `listing_dossiers` body; never `listing_private` or
 * history). Lists of homes read `catalog_listings_v` and nothing else. Each dossier is
 * validated with Zod and goes through the unit-precision guard with the stricter of the DB
 * column and the dossier body.
 *
 * `MIRASA_FIXTURE_MODE=1` (refused when `MIRASA_ENV=production`) serves the checked-in
 * contract fixtures so the page renders and tests completely off-box before seeding.
 * Tests may inject any `ListingSource`.
 */
import { cache } from "react";
import zr3Fixture from "../../../../contracts/fixtures/zr3-1615.listing.json";
import brokerFixture from "../../../../contracts/fixtures/broker-floor-band.listing.json";
import { getPool } from "@/lib/db/pool";
import { isFixtureMode } from "./config";
import { toPublicDossier } from "./privacy";
import { listingV1, unitPrecision, type ListingV1, type UnitPrecision } from "./schema";

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{2,62}$/;

export type ListingRecord = {
  dossier: unknown;
  unitPrecision?: UnitPrecision | null;
  noindex?: boolean | null;
  dossierSha256?: string | null;
  /** Route key for media URLs (`listings.asset_route_key`). */
  assetKey?: string | null;
};

export interface ListingSource {
  readonly kind: "postgres" | "fixture" | "custom";
  findPublishedBySlug(slug: string): Promise<ListingRecord | null>;
  /** Slugs that may be indexed: `catalog_listings_v`, never an unlisted or private listing. */
  listIndexable?(): Promise<IndexableListing[]>;
  /** Indexable slugs to show off, best first. */
  listFeatured?(): Promise<string[]>;
  /** Single-query featured listing records, best first (avoids listFeatured + findPublishedBySlug waterfall). */
  findFeaturedRecords?(): Promise<Array<ListingRecord & { slug: string }>>;
  /** Every home in the public catalogue, newest first: the home page searches over these. */
  listCatalog?(): Promise<Array<ListingRecord & { slug: string }>>;
}

/** The home page filters in memory up to here. Move the filters into SQL before this fills. */
export const CATALOG_LIMIT = 200;

export type IndexableListing = { slug: string; modifiedAt: Date | null };

export type PublicListing = {
  dossier: ListingV1;
  source: ListingSource["kind"];
  dossierSha256: string | null;
};

const FIXTURES: Record<string, unknown> = {
  [zr3Fixture.slug]: zr3Fixture,
  [brokerFixture.slug]: brokerFixture,
};

export const FIXTURE_SLUGS = Object.freeze(Object.keys(FIXTURES));

export const fixtureListingSource: ListingSource = {
  kind: "fixture",
  async findPublishedBySlug(slug) {
    const dossier = FIXTURES[slug];
    return dossier ? { dossier } : null;
  },
  async listIndexable() {
    return Object.values(FIXTURES).flatMap((raw) => {
      const parsed = listingV1.safeParse(raw);
      if (!parsed.success || parsed.data.noindex || parsed.data.standard_status !== "Active") return [];
      return [{ slug: parsed.data.slug, modifiedAt: parsed.data.modification_timestamp ? new Date(parsed.data.modification_timestamp) : null }];
    });
  },
  async listFeatured() {
    return ((await this.listIndexable?.()) ?? []).map((l) => l.slug);
  },
  async listCatalog() {
    return ((await this.listIndexable?.()) ?? []).map((l) => ({ slug: l.slug, dossier: FIXTURES[l.slug] }));
  },
};

type ListingRow = {
  dossier_body: unknown;
  unit_precision: string | null;
  noindex: boolean | null;
  dossier_sha256: string | null;
  asset_key: string | null;
};

function recordOf(row: ListingRow): ListingRecord {
  const precision = unitPrecision.safeParse(row.unit_precision);
  return {
    dossier: row.dossier_body,
    // Unknown column values fail closed to the most private precision.
    unitPrecision: precision.success ? precision.data : "hidden",
    noindex: row.noindex,
    dossierSha256: row.dossier_sha256,
    assetKey: row.asset_key,
  };
}

export const postgresListingSource: ListingSource = {
  kind: "postgres",
  async findPublishedBySlug(slug) {
    const pool = getPool("app");
    if (!pool) return null;
    const res = await pool.query<ListingRow>(
      `SELECT dossier_body, unit_precision, noindex, dossier_sha256,
              public.listing_asset_key(id) AS asset_key
         FROM public_listings_view
        WHERE slug = $1
        LIMIT 1`,
      [slug],
    );
    const row = res.rows[0];
    return row ? recordOf(row) : null;
  },
  async listIndexable() {
    const pool = getPool("app");
    if (!pool) return [];
    const res = await pool.query<{ slug: string; modification_timestamp: Date | null }>(
      `SELECT slug, modification_timestamp
         FROM public.catalog_listings_v
        ORDER BY slug
        LIMIT 5000`,
    );
    return res.rows.map((r) => ({ slug: r.slug, modifiedAt: r.modification_timestamp }));
  },
  async listFeatured() {
    const pool = getPool("app");
    if (!pool) return [];
    // The pilot first while it is public, then the newest. A home whose building is withheld
    // is not shown off (§4.2).
    const res = await pool.query<{ slug: string }>(
      `SELECT v.slug
         FROM public.catalog_listings_v v
         LEFT JOIN app_config c ON c.key = 'pilot_listing_slug' AND c.value = to_jsonb(v.slug)
        WHERE v.unit_precision <> 'hidden'
        ORDER BY (c.key IS NOT NULL) DESC, v.published_at DESC NULLS LAST, v.id
        LIMIT 5`,
    );
    return res.rows.map((r) => r.slug);
  },
  async findFeaturedRecords() {
    const pool = getPool("app");
    if (!pool) return [];
    const res = await pool.query<ListingRow & { slug: string }>(
      `SELECT p.slug, p.dossier_body, p.unit_precision, p.noindex, p.dossier_sha256,
              public.listing_asset_key(p.id) AS asset_key
         FROM public.catalog_listings_v v
         JOIN public_listings_view p ON p.id = v.id
         LEFT JOIN app_config c ON c.key = 'pilot_listing_slug' AND c.value = to_jsonb(v.slug)
        WHERE v.unit_precision <> 'hidden'
        ORDER BY (c.key IS NOT NULL) DESC, v.published_at DESC NULLS LAST, v.id
        LIMIT 5`,
    );
    return res.rows.map((r) => ({ slug: r.slug, ...recordOf(r) }));
  },
  async listCatalog() {
    const pool = getPool("app");
    if (!pool) return [];
    const res = await pool.query<ListingRow & { slug: string }>(
      `SELECT p.slug, p.dossier_body, p.unit_precision, p.noindex, p.dossier_sha256,
              public.listing_asset_key(p.id) AS asset_key
         FROM public.catalog_listings_v v
         JOIN public_listings_view p ON p.id = v.id
        ORDER BY v.published_at DESC NULLS LAST, v.id
        LIMIT ${CATALOG_LIMIT}`,
    );
    return res.rows.map((r) => ({ slug: r.slug, ...recordOf(r) }));
  },
};

export function defaultListingSource(env: NodeJS.ProcessEnv = process.env): ListingSource {
  return isFixtureMode(env) ? fixtureListingSource : postgresListingSource;
}

/** Validate, cross-check and privacy-filter a raw record. Returns null when unsafe. */
export function toPublicListing(
  slug: string,
  record: ListingRecord,
  kind: ListingSource["kind"],
): PublicListing | null {
  const parsed = listingV1.safeParse(record.dossier);
  if (!parsed.success) return null;
  const dossier = parsed.data;
  if (dossier.slug !== slug) return null;
  if (dossier.standard_status !== "Active") return null;
  const safe = toPublicDossier(dossier, record.unitPrecision ?? null);
  if (record.noindex) safe.noindex = true;
  if (record.assetKey) {
    // The page never carries the database ID of the listing.
    safe.listing_key = record.assetKey;
    if (safe.tour) safe.tour.asset_key = record.assetKey;
  }
  return { dossier: safe, source: kind, dossierSha256: record.dossierSha256 ?? null };
}

export async function loadPublishedListing(
  slug: string,
  source: ListingSource = defaultListingSource(),
): Promise<PublicListing | null> {
  if (!SLUG_PATTERN.test(slug)) return null;
  let record: ListingRecord | null;
  try {
    record = await source.findPublishedBySlug(slug);
  } catch (error) {
    console.error("[listings] load failed", { slug, error: error instanceof Error ? error.name : "unknown" });
    throw new Error("listing_load_failed");
  }
  if (!record) return null;
  return toPublicListing(slug, record, source.kind);
}

/**
 * The home shown on the landing page, `/create` and an empty `/account`: the first featured
 * listing that renders. Null when there is none; callers then leave the section out.
 */
export async function loadFeaturedListing(
  source: ListingSource = defaultListingSource(),
): Promise<PublicListing | null> {
  try {
    if (source.findFeaturedRecords) {
      for (const record of await source.findFeaturedRecords()) {
        const listing = toPublicListing(record.slug, record, source.kind);
        if (listing && !listing.dossier.noindex) return listing;
      }
      return null;
    }
    for (const slug of (await source.listFeatured?.()) ?? []) {
      const listing = await loadPublishedListing(slug, source);
      if (listing && !listing.dossier.noindex) return listing;
    }
  } catch (error) {
    console.error("[listings] featured unavailable", { error: error instanceof Error ? error.name : "unknown" });
  }
  return null;
}

/** The public catalogue, newest first. Null when it cannot be read, which is not "no homes". */
export async function loadCatalog(source: ListingSource = defaultListingSource()): Promise<PublicListing[] | null> {
  try {
    return ((await source.listCatalog?.()) ?? []).flatMap((record) => {
      const listing = toPublicListing(record.slug, record, source.kind);
      if (!listing || listing.dossier.noindex) return [];
      // As in catalog_listings_v: a list, and a search over it, names no building at `hidden`.
      if (listing.dossier.unit_precision === "hidden") {
        for (const key of ["building_name", "subdivision_name", "ward"]) listing.dossier.fields[key] = { state: "withheld" };
      }
      return [listing];
    });
  } catch (error) {
    console.error("[listings] catalogue unavailable", { error: error instanceof Error ? error.name : "unknown" });
    return null;
  }
}

/** Per-request memoised loader shared by `generateMetadata` and the page. */
export const getPublishedListing = cache((slug: string) => loadPublishedListing(slug));
