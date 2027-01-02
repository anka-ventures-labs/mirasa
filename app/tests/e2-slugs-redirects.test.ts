/**
 * Slice E2 gates (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §6.6), migration 016.
 *
 * Runs on a real PostgreSQL 17 cluster with the real login roles. The main database is a
 * 001..015 + 021 install holding the live pilot, upgraded to 016 by migrate.mjs; a second
 * one is a clean install. Requests go through the real middleware and media handler.
 * Skipped without PG17 binaries locally; required when CI or MIRASA_REQUIRE_PG17=1.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import brokerFixtureJson from "../../contracts/fixtures/broker-floor-band.listing.json";
import zr3FixtureJson from "../../contracts/fixtures/zr3-1615.listing.json";
import { buildDossierMediaAndTour } from "@/app/api/ops/jobs/shared";
import { handleOpsListingRotatePost } from "@/app/api/ops/listings/[slug]/rotate/handler";
import { handleOpsListingUnpublishPost } from "@/app/api/ops/listings/[slug]/unpublish/handler";
import { buildSitemap } from "@/app/sitemap";
import { closeAllPools } from "@/lib/db/pool";
import { getListingPageConfig } from "@/lib/listings/config";
import { fixtureListingSource, loadFeaturedListing, loadPublishedListing, postgresListingSource } from "@/lib/listings/loader";
import { ogImageUrl } from "@/lib/listings/media";
import { GENERATED_SLUG_RE, generateOpaqueSlug, generateShortId, RESERVED_SLUGS, SHORT_ID_RE, SlugPrivacyError } from "@/lib/listings/slug";
import { gateListingRequest, resolveSlugFromDatabase, sanitizeListingQuery } from "@/lib/listings/slug-gate";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { OPS_INGRESS_HEADER } from "@/lib/ops/auth";
import { recompilePropertyDossiers } from "@/lib/questions/dossier-builder";
import { createInMemoryRateLimitExecutor, RATE_LIMIT_RULES } from "@/lib/ratelimit";
import { sha256Hex } from "@/lib/security/verify";
import { canonicalizeJson, computeBundleSha256, contentTypeForAssetPath, MemoryStorageDriver, type TourBundleManifest } from "@/lib/storage";
import { handleMediaRequest } from "@/lib/storage/media-handler";
import { middleware } from "@/middleware";
import { loadMigrationFiles, runMigrations } from "../scripts/migrate.mjs";

const PG_BINS = [
  process.env.PG17_BIN,
  process.env.PG_BIN,
  "/opt/homebrew/opt/postgresql@17/bin",
  "/usr/local/opt/postgresql@17/bin",
  "/usr/lib/postgresql/17/bin",
].filter((d): d is string => Boolean(d));
const pgBin = (name: string) => PG_BINS.map((d) => path.join(d, name)).find((p) => existsSync(p)) ?? null;
const PG_AVAILABLE = Boolean(pgBin("initdb") && pgBin("pg_ctl") && pgBin("psql"));
if (!PG_AVAILABLE) {
  if (process.env.CI || process.env.MIRASA_REQUIRE_PG17 === "1") {
    throw new Error("PostgreSQL 17 binaries are required for the E2 slug gates.");
  }
  console.warn("[e2-slugs-redirects] PostgreSQL 17 not found; skipping.");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") return reject(new Error("no port"));
      srv.close(() => resolve(addr.port));
    });
  });
}

const MIGRATIONS = path.resolve(__dirname, "../database/migrations");
const E2 = "016_slugs_redirects.sql";
const silent = { log: () => undefined };
const BUCKET = "mirasa-public";
const INGRESS = "e2-ops-ingress-secret-0123456789abcdef";
const ORIGIN = "https://mirasa.atumplatform.com";
const DENIED = { code: "42501" };

const ZR3 = zr3FixtureJson as unknown as ListingDossierV1;
const BROKER = brokerFixtureJson as unknown as ListingDossierV1;
const PILOT = ZR3.listing_key;
const BROKER_ID = BROKER.listing_key;
const PILOT_SITE = "vn-hn-vop-zr3-1615";
const NEW_TABLES = ["slug_claims", "reserved_slugs", "listing_slug_redirects", "short_id_claims"];
const PRIVATE_ZR3 = ["1615", "CH15", 16, "Toà ZR3, 25 Hải Âu 7, S2.05 Vinhomes Ocean Park, Gia Lâm"];

describe("slug generator", () => {
  it("gate 2: 100 slugs name nothing private or reserved and end in a 10-character short ID", () => {
    // Short names count as whole words only; two letters can occur inside a random ID.
    const forbidden = /1615|ch15|zr3|hai-au|(^|-)(s2|16|25|7|2|05|15)(-|$)/;
    const seen = new Set<string>();
    for (let i = 0; i < 100; i += 1) {
      const slug = generateOpaqueSlug({
        propertySubType: ["Apartment", "Condominium", "Townhouse", "SingleFamilyResidence", null][i % 5],
        bedrooms: [1, 2, 3, 16, null][i % 4],
        // Every third name tries to smuggle the unit or stack in.
        siteSlug: ["Vinhomes Ocean Park", "Vinhomes Ocean Park 1615", "Trục CH15 Zurich", "Khu đô thị Vinhomes Ocean Park Gia Lâm Hà Nội mở rộng"][i % 4],
        unitPrecision: (["exact", "floor_band", "hidden"] as const)[i % 3]!,
        privateTokens: PRIVATE_ZR3,
      });
      expect(slug).toMatch(GENERATED_SLUG_RE);
      expect(slug).toMatch(/^[a-z0-9][a-z0-9-]{2,62}$/);
      expect(slug.slice(-11)).toMatch(/^-[0-9a-hjkmnp-tv-z]{10}$/);
      expect(slug).not.toMatch(forbidden);
      expect(RESERVED_SLUGS.has(slug)).toBe(false);
      if (i % 3 === 2) expect(slug).not.toMatch(/vinhomes|truc|khu/);
      seen.add(slug.slice(-10));
    }
    expect(seen.size).toBe(100);
  });

  it("gate 2: builds the documented shape and drops only what is unsafe", () => {
    const base = { propertySubType: "Apartment", bedrooms: 2, siteSlug: "Vinhomes Ocean Park", unitPrecision: "floor_band" as const, shortId: "k7m4x9p2qd", privateTokens: [] as string[] };
    expect(generateOpaqueSlug(base)).toBe("can-ho-2pn-vinhomes-ocean-park-k7m4x9p2qd");
    expect(generateOpaqueSlug({ ...base, unitPrecision: "hidden" })).toBe("can-ho-2pn-k7m4x9p2qd");
    expect(generateOpaqueSlug({ ...base, siteSlug: "Tháp Đông 12A", privateTokens: ["12A"] })).toBe("can-ho-2pn-k7m4x9p2qd");
    expect(generateOpaqueSlug({ ...base, privateTokens: ["2PN"] })).toBe("can-ho-k7m4x9p2qd");
    expect(generateOpaqueSlug({ ...base, siteSlug: "a".repeat(80) })).toHaveLength(63);
    expect(() => generateOpaqueSlug({ ...base, privateTokens: ["x9p"] })).toThrow(SlugPrivacyError);
    expect(() => generateOpaqueSlug({ ...base, shortId: "ilou000000" })).toThrow();
    for (let i = 0; i < 200; i += 1) expect(generateShortId()).toMatch(SHORT_ID_RE);
  });

  it("keeps only the page's own query parameters, in valid form", () => {
    const photo = "a".repeat(64);
    const clean = (q: string) => sanitizeListingQuery(new URLSearchParams(q));
    expect(clean(`utm_source=x&photo=${photo}&view=living&lang=en&ref=ABC&next=//evil.test`)).toBe(`?lang=en&view=living&photo=${photo}`);
    expect(clean("lang=fr&view=../x&photo=1615")).toBe("");
    expect(clean("view=a%0d%0aSet-Cookie:x")).toBe("");
  });

  it("limits lookups per address and never caches or indexes the refusal", async () => {
    const deps = { resolve: async () => ({ outcome: "not_found" as const }), rateLimitExecutor: createInMemoryRateLimitExecutor(() => 0) };
    const visit = (ip: string) => gateListingRequest(new Request(`${ORIGIN}/p/some-guess`, { headers: { "cf-connecting-ip": ip } }), deps);
    for (let i = 0; i < RATE_LIMIT_RULES.slug_lookup.limit; i += 1) expect(await visit("203.0.113.1")).toMatchObject({ status: 404 });
    const refused = (await visit("203.0.113.1")) as Response;
    expect(refused.status).toBe(429);
    expect(Object.fromEntries(refused.headers)).toMatchObject({ "cache-control": "no-store", "x-robots-tag": "noindex, nofollow", "retry-after": "60" });
    expect(await visit("203.0.113.2")).toMatchObject({ status: 404 });
  });

  it("features the first indexable fixture off-box, and nothing when the database is down", async () => {
    expect((await loadFeaturedListing(fixtureListingSource))?.dossier.slug).toBe("zr3-1615");
    expect(await loadFeaturedListing({ ...fixtureListingSource, listFeatured: async () => Promise.reject(new Error("down")) })).toBeNull();
    expect(await loadFeaturedListing({ ...fixtureListingSource, listFeatured: async () => [] })).toBeNull();
  });
});

/** SOI, JFIF, SOF0, SOS, EOI: enough for the staged-photo check. */
function jpeg(width: number, height: number): Buffer {
  const u16 = (n: number) => [n >> 8, n & 0xff];
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xc0, 0, 17, 8, ...u16(height), ...u16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0, 0, 0xff, 0xd9,
  ]);
}

/** A complete export; `variant` changes one file and therefore the bundle digest. */
function makeBundle(listingKey: string, siteId: string, variant: string, plan: "verified" | "estimated" = "verified") {
  const buffers = new Map<string, Buffer>([
    ["godot/index.html", Buffer.from("<!doctype html>")],
    ["godot/index.js", Buffer.from("1;")],
    ["godot/index.wasm", Buffer.from(`wasm-${variant}`)],
    ["godot/index.pck", Buffer.from("pck")],
    ["godot/blueprint.png", Buffer.from("png")],
    ["poster.jpg", jpeg(1280, 720)],
    ["og.jpg", jpeg(1200, 630)],
  ]);
  const file = (p: string) => ({ sha256: sha256Hex(buffers.get(p)!), bytes: buffers.get(p)!.byteLength });
  const manifest: TourBundleManifest = {
    schema: "mirasa.tour-bundle/1",
    listing_key: listingKey,
    site_id: siteId,
    engine: { name: "godot", version: "4.7.2" },
    bridge_protocol: "mirasa.tour/1",
    source_commit: "49a3d09",
    created_at: "2026-12-21T09:00:00+07:00",
    initial_bytes: 100,
    plan: { status: plan, source: plan === "verified" ? { title: "Published sheet", stack: "CH15", checked_at: "2026-12-21" } : null },
    views: [{ id: "living", index: 0, label: { vi: "Phòng khách", en: "Living room" } }],
    photos: [],
    poster: { path: "poster.jpg", ...file("poster.jpg"), width: 1280, height: 720 },
    og_image: { path: "og.jpg", ...file("og.jpg"), width: 1200, height: 630 },
    files: [...buffers.keys()].sort().map((p) => ({ path: p, ...file(p), content_type: contentTypeForAssetPath(p) })),
  };
  return { buffers, manifest, sha: computeBundleSha256(manifest) };
}

describe.skipIf(!PG_AVAILABLE)("E2 slugs and redirects on real PG17", () => {
  const saved = { ...process.env };
  let rootDir = "";
  let dataDir = "";
  let url: (user: string, db?: string) => string;
  let psql: (db: string, sql: string) => Buffer;
  const pools: Pool[] = [];
  let db: Pool; // superuser on the upgraded database
  let app: Pool;
  let ops: Pool;
  let ownerId = "";
  let brokerId = "";
  let dossiersBefore: unknown[];
  let viewBefore: unknown[];
  const storage = new MemoryStorageDriver();
  const v1 = makeBundle(PILOT, PILOT_SITE, "pilot-1");
  const vb = makeBundle(BROKER_ID, "vn-hn-mwh-westb", "broker-1");

  const pool = (user: string, name = "mirasa", max = 6) => {
    const p = new Pool({ connectionString: url(user, name), max });
    pools.push(p);
    return p;
  };
  const migrate = (name: string, dir = MIGRATIONS) =>
    runMigrations({ databaseUrl: url("mirasa_migrate", name), dir, logger: silent });
  const storedDossiers = async (p: Pool) =>
    (await p.query(`SELECT listing_id, version, body::text, sha256 FROM public.listing_dossiers ORDER BY listing_id, version`)).rows;
  const viewShape = async (p: Pool) =>
    (await p.query(`SELECT attnum, attname, format_type(atttypid, atttypmod) AS type FROM pg_attribute
                     WHERE attrelid = 'public.public_listings_view'::regclass AND attnum > 0 ORDER BY attnum`)).rows;

  /** A listing as the pre-E1 application left it: hot columns, facts, dossier, private row. */
  async function seedListing(p: Pool, d: ListingDossierV1, account: string, site: string, unit: string, stack: string, factKeys: string[]) {
    const value = (key: string) => {
      const f = d.fields[key];
      return f && (f.state === "confirmed" || f.state === "excluded") ? (f.value ?? null) : null;
    };
    await p.query(
      `INSERT INTO public.listings (id, slug, owner_account_id, site_id, status, title, property_type, property_sub_type, unit_precision,
         plan_status, plan_source, dossier_version, published_at, list_price, list_price_frequency, deposit_months, advance_payment_months,
         taxes_and_fees_included, living_area, bedrooms_total, bathrooms_total_integer, entry_level, floor_band, building_name, subdivision_name, city, district)
       VALUES ($1,$2,$3,$4,'published',$5,$6,$7,$8,$9,'{"title":"Published sheet"}',$10,$11,$12,'Monthly',$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
      [d.listing_key, d.slug, account, site, d.title!.vi, d.property_type, d.property_sub_type, d.unit_precision, value("plan_status") ?? "estimated",
        d.version, d.published_at, value("list_price"), value("deposit_months"), value("advance_payment_months"), value("taxes_and_fees_included"),
        value("living_area"), value("bedrooms_total"), value("bathrooms_total_integer"), value("floor_level"), value("floor_band"),
        value("building_name"), value("subdivision_name"), value("city"), value("district")],
    );
    await p.query(
      `INSERT INTO public.listing_private (listing_id, unit_number, unparsed_address, stack, owner_notes) VALUES ($1, $2, 'Private street', $3, 'keys at desk')`,
      [d.listing_key, unit, stack],
    );
    for (const key of factKeys) {
      const f = d.fields[key]!;
      if (f.state !== "confirmed" && f.state !== "excluded") throw new Error(`fixture field ${key}`);
      await p.query(
        `INSERT INTO public.listing_facts (listing_id, field_key, state, value, display_vi, display_en, provenance, confirmed_by, confirmed_at)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,'2026-12-21')`,
        [d.listing_key, key, f.state, f.value === undefined ? null : JSON.stringify(f.value), f.display?.vi, f.display?.en, f.provenance, account],
      );
    }
    await p.query(`INSERT INTO public.listing_dossiers (listing_id, version, body, sha256, created_at) VALUES ($1,$2,$3,$4,'2026-12-21')`,
      [d.listing_key, d.version, JSON.stringify(d), sha256Hex(JSON.stringify(d))]);
  }

  async function seedBundle(p: Pool, listingId: string, version: number, b: ReturnType<typeof makeBundle>, current: boolean): Promise<string> {
    const prefix = `public/tours/${listingId}/${b.sha}/`;
    const res = await p.query<{ id: string }>(
      `INSERT INTO public.tour_bundles (listing_id, version, content_sha256, storage_prefix, manifest, initial_bytes, publication_key, approved_input_sha256)
       VALUES ($1,$2,$3,$4,$5,100,$6,$3) RETURNING id`,
      [listingId, version, b.sha, prefix, JSON.stringify(b.manifest), `seed-${b.sha}`],
    );
    await p.query(
      `INSERT INTO public.listing_media (listing_id, bundle_id, media_category, media_order, media_type, storage_key, sha256)
       VALUES ($1, $2, 'UnbrandedVirtualTour', 1, 'text/html', $3, $4)`,
      [listingId, res.rows[0]!.id, `${prefix}godot/index.html`, "e".repeat(64)],
    );
    if (current) await p.query(`UPDATE public.listings SET current_bundle_id = $2 WHERE id = $1`, [listingId, res.rows[0]!.id]);
    return res.rows[0]!.id;
  }
  async function putObjects(prefix: string, b: ReturnType<typeof makeBundle>, bucket = BUCKET) {
    for (const [p, body] of b.buffers) await storage.putObject({ bucket, key: `${prefix}${p}`, body, contentType: contentTypeForAssetPath(p) });
    await storage.putObject({ bucket, key: `${prefix}bundle.json`, body: Buffer.from(canonicalizeJson(b.manifest)), contentType: "application/json" });
  }

  beforeAll(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-e2-"));
    dataDir = path.join(rootDir, "pgdata");
    const sock = path.join(rootDir, "sock");
    mkdirSync(sock, { mode: 0o700 });
    const port = await freePort();
    execFileSync(pgBin("initdb")!, ["-D", dataDir, "-U", "mirasa_super", "--encoding=UTF8", "--locale=C", "--auth=trust"], { stdio: "pipe" });
    writeFileSync(
      path.join(dataDir, "postgresql.auto.conf"),
      [`listen_addresses = '127.0.0.1'`, `port = ${port}`, `unix_socket_directories = '${sock}'`, "max_connections = 60", "fsync = off", "synchronous_commit = off", "full_page_writes = off"].join("\n") + "\n",
    );
    execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-l", path.join(rootDir, "pg.log"), "-w", "start"], { stdio: "pipe" });
    psql = (name, sql) =>
      execFileSync(pgBin("psql")!, ["-h", "127.0.0.1", "-p", String(port), "-U", "mirasa_super", "-d", name, "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: "pipe" });
    url = (user, name = "mirasa") => `postgresql://${user}@127.0.0.1:${port}/${name}`;
    psql("postgres", `CREATE ROLE mirasa_owner NOLOGIN; CREATE ROLE mirasa_migrate LOGIN IN ROLE mirasa_owner;
      CREATE ROLE mirasa_app LOGIN; CREATE ROLE mirasa_ops LOGIN; CREATE ROLE mirasa_auth LOGIN;`);
    for (const name of ["mirasa", "mirasa_clean"]) {
      psql("postgres", `CREATE DATABASE ${name} OWNER mirasa_owner`);
      psql(name, "CREATE EXTENSION pgcrypto; CREATE EXTENSION citext; REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO mirasa_owner;");
    }

    // Production before this slice: E0, E1 and E5 are applied and the pilot is live.
    const upTo = (name: string, keep: (version: string) => boolean) => {
      const dir = path.join(rootDir, name);
      mkdirSync(dir);
      for (const f of loadMigrationFiles(MIGRATIONS)) if (keep(f.version)) copyFileSync(f.fullPath, path.join(dir, f.version));
      return dir;
    };
    await migrate("mirasa", upTo("migrations-012", (v) => v < "013"));
    const seed = new Pool({ connectionString: url("mirasa_super"), max: 1 });
    const accounts = await seed.query<{ id: string }>(
      `INSERT INTO public.accounts (email, status) VALUES ('owner@example.com', 'verified'), ('broker@example.com', 'verified') RETURNING id`);
    [ownerId, brokerId] = accounts.rows.map((r) => r.id) as [string, string];
    await seedListing(seed, { ...ZR3, tour: { ...ZR3.tour, bundle_sha256: v1.sha } } as ListingDossierV1, ownerId, PILOT_SITE, "1615", "CH15", ["living_area", "bedrooms_total", "list_price"]);
    await seedBundle(seed, PILOT, 1, v1, true);
    await seedListing(seed, { ...BROKER, tour: { ...BROKER.tour, bundle_sha256: vb.sha } } as ListingDossierV1, brokerId, "vn-hn-mwh-westb", "B-1207", "B07", ["list_price"]);
    await seedBundle(seed, BROKER_ID, 1, vb, true);
    await seed.query(`INSERT INTO public.app_config (key, value) VALUES ('pilot_listing_slug', '"zr3-1615"') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    await putObjects(`public/tours/${PILOT}/${v1.sha}/`, v1);
    await putObjects(`public/tours/${BROKER_ID}/${vb.sha}/`, vb);
    expect(await migrate("mirasa", upTo("migrations-before", (v) => v < E2 || v.startsWith("021")))).toMatchObject({ newlyApplied: 4 });
    dossiersBefore = await storedDossiers(seed);
    viewBefore = await viewShape(seed);
    await seed.end();

    // 016, then the slices built on it.
    expect(await migrate("mirasa")).toMatchObject({ newlyApplied: loadMigrationFiles(MIGRATIONS).length - 16 });
    db = pool("mirasa_super");
    app = pool("mirasa_app");
    ops = pool("mirasa_ops");
    Object.assign(process.env, {
      MIRASA_ENV: "development",
      APP_ORIGIN: ORIGIN,
      DATABASE_URL: url("mirasa_app"),
      AUTH_DATABASE_URL: url("mirasa_auth"),
      OPS_DATABASE_URL: url("mirasa_ops"),
      OPS_INGRESS_SECRET: INGRESS,
      S3_BUCKET_PUBLIC: BUCKET,
    });
    delete process.env.MIRASA_FIXTURE_MODE;
  }, 180_000);

  afterAll(async () => {
    await closeAllPools();
    await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    if (dataDir) {
      try {
        execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-m", "immediate", "stop"], { stdio: "ignore" });
      } catch {
        /* never started */
      }
    }
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  }, 60_000);

  // -------------------------------------------------------------------------
  // Helpers for the running system
  // -------------------------------------------------------------------------
  const one = async <T extends object>(sql: string, params: unknown[] = [], p: Pool = db) => (await p.query<T>(sql, params)).rows[0]!;
  async function tx<T>(work: (c: PoolClient) => Promise<T>, p: Pool = ops): Promise<T> {
    const c = await p.connect();
    try {
      await c.query("BEGIN");
      const out = await work(c);
      await c.query("COMMIT");
      return out;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }
  const media = async (key: string, sha: string) =>
    (await handleMediaRequest(new Request(`https://m.test/api/media/tours/${key}/${sha}/godot/index.wasm`), ["tours", key, sha, "godot", "index.wasm"], { storage, publicBucket: BUCKET })).status;
  const opsDeps = () => ({
    lookupToken: async () => ({ id: randomUUID(), name: "e2-operator", capabilities: ["ops.listing.manage"] }),
    pool: ops, storage, publicBucket: BUCKET,
  });
  const opsRequest = (body: unknown) =>
    new Request("https://m.test/api/ops", { method: "POST", headers: { [OPS_INGRESS_HEADER]: INGRESS, Authorization: "Bearer token" }, body: JSON.stringify(body) });
  const rotate = async (slug: string, body: object) => {
    const res = await handleOpsListingRotatePost(opsRequest({ reason: "test", ...body }), slug, opsDeps());
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };
  const unpublish = async (slug: string) => (await handleOpsListingUnpublishPost(opsRequest({ reason: "test" }), slug, opsDeps())).status;
  let visitor = 0;
  /** A request through the real middleware, each from its own address. */
  const visit = async (pathAndQuery: string) =>
    middleware(new NextRequest(new URL(`${ORIGIN}${pathAndQuery}`), { headers: { host: new URL(ORIGIN).host, "x-forwarded-for": `198.51.100.${(visitor += 1)}` } }));
  const resolve = resolveSlugFromDatabase;
  const identity = (slug: string) =>
    one<{ id: string; property_id: string; short_id: string; asset_route_key: string; legacy_asset_route: boolean; unit_precision: string }>(
      `SELECT id, property_id, short_id, asset_route_key, legacy_asset_route, unit_precision FROM public.listings WHERE slug = $1`, [slug]);

  /** A live offer with a generated slug, published the way the job handler does it. */
  let homes = 0;
  async function offer(over: { slug?: string; unit?: string; precision?: string; property?: string; type?: string } = {}) {
    const n = (homes += 1);
    const [id, property] = [randomUUID(), over.property ?? randomUUID()];
    const slug = over.slug ?? generateOpaqueSlug({ propertySubType: "Apartment", bedrooms: 2, siteSlug: "Vinhomes Ocean Park", unitPrecision: "floor_band", privateTokens: [over.unit ?? `T-9${n}8`] });
    const siteKey = `vn-hn-e2-${n}`;
    if (!over.property) {
      await db.query(
        `WITH s AS (SELECT site_id FROM public.properties WHERE id = $1)
         INSERT INTO public.properties (id, site_id, property_sub_type, unit_precision, created_by_account_id) SELECT $2, site_id, 'Apartment', $3, $4 FROM s`,
        [BROKER_ID, property, over.precision ?? "floor_band", ownerId]);
      await db.query(`INSERT INTO public.property_private (property_id, unit_number, stack, unparsed_address) VALUES ($1, $2, 'QZ44', '88 Phố Mới')`, [property, over.unit ?? `T-9${n}8`]);
    }
    await db.query(
      `INSERT INTO public.listings (id, property_id, slug, owner_account_id, site_id, title, property_type, unit_precision, bedrooms_total, subdivision_name, lifecycle)
       VALUES ($1, $2, $3, $4, $5, 'Căn hộ 2PN', $6, $7, 2, 'Vinhomes Ocean Park', 'draft')`,
      [id, property, slug, ownerId, siteKey, over.type ?? "ResidentialLease", over.precision ?? "floor_band"]);
    const b = makeBundle(id, siteKey, `e2-${n}`);
    await tx(async (c) => {
      const now = new Date();
      await c.query(`SELECT public.bundle_promotion_reserve($1, $2, NULL, $3, 'e2', NULL)`, [`e2-${b.sha}`, id, b.sha]);
      await c.query(`SELECT public.property_bundle_publish($1, $2, $3, $4, $3, $5)`, [`e2-${b.sha}`, id, b.sha, JSON.stringify(b.manifest), now]);
      await recompilePropertyDossiers(c, { propertyId: property, listingId: id, now, buildMediaAndTour: buildDossierMediaAndTour });
    });
    await putObjects(`public/tours/${property}/${b.sha}/`, b);
    return { property, slug, sha: b.sha, ...(await identity(slug)) };
  }

  // -------------------------------------------------------------------------
  // Gate 1: install and upgrade
  // -------------------------------------------------------------------------
  it("gate 1: a clean install and an upgrade end up identical, and a second run is a no-op", async () => {
    const total = loadMigrationFiles(MIGRATIONS).length;
    expect(loadMigrationFiles(MIGRATIONS).map((f) => f.version)).toEqual(expect.arrayContaining([E2, "021_retention.sql"]));
    expect(await migrate("mirasa_clean")).toEqual({ newlyApplied: total, skipped: 0, total });
    for (const name of ["mirasa_clean", "mirasa"]) expect(await migrate(name)).toEqual({ newlyApplied: 0, skipped: total, total });
    const clean = pool("mirasa_super", "mirasa_clean", 1);
    const schema = async (p: Pool) => (await p.query<{ x: string }>(
      `SELECT 'fn ' || p.oid::regprocedure || md5(pg_get_functiondef(p.oid)) || p.proacl::text AS x FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
        WHERE p.pronamespace = 'public'::regnamespace AND r.rolname = 'mirasa_migrate' OR p.proname IN ('slug_resolve', 'listing_rotate_slug')
       UNION ALL SELECT 'col ' || a.attrelid::regclass || '.' || a.attname || format_type(a.atttypid, a.atttypmod) || a.attnotnull || COALESCE(a.attacl::text, '')
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v') AND a.attnum > 0 AND NOT a.attisdropped
       UNION ALL SELECT 'con ' || conrelid::regclass || conname || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
       UNION ALL SELECT 'trg ' || tgrelid::regclass || pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
       UNION ALL SELECT 'acl ' || oid::regclass || COALESCE(relacl::text, '') FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'v') ORDER BY 1`)).rows.map((r) => r.x);
    const expected = await schema(clean);
    expect(expected.length).toBeGreaterThan(500);
    expect(await schema(db)).toEqual(expected);
    expect(await viewShape(db)).toEqual(viewBefore);
  }, 120_000);

  it("gate 1: the backfill identifies every row and changes nothing that was published", async () => {
    expect(await storedDossiers(db)).toEqual(dossiersBefore);
    const rows = await db.query<{ slug: string; short_id: string; property_short_id: string; asset_route_key: string; legacy_asset_route: boolean }>(
      `SELECT l.slug, l.short_id, p.short_id AS property_short_id, l.asset_route_key, l.legacy_asset_route
         FROM public.listings l JOIN public.properties p ON p.id = l.property_id ORDER BY l.slug`);
    expect(rows.rows.map((r) => r.slug)).toEqual([BROKER.slug, "zr3-1615"]);
    const ids = rows.rows.flatMap((r) => [r.short_id, r.property_short_id]);
    for (const id of ids) expect(id).toMatch(SHORT_ID_RE);
    expect(new Set(ids).size).toBe(4);
    for (const r of rows.rows) expect(r).toMatchObject({ legacy_asset_route: true, asset_route_key: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect((await db.query(`SELECT slug, kind FROM public.slug_claims WHERE kind <> 'reserved' ORDER BY slug`)).rows)
      .toEqual([{ slug: BROKER.slug, kind: "canonical" }, { slug: "zr3-1615", kind: "canonical" }]);
    expect((await db.query(`SELECT short_id FROM public.short_id_claims ORDER BY 1`)).rows.map((r) => r.short_id)).toEqual([...ids].sort());
    // Everything the pilot's visitors have saved still works, and pages use the new key.
    expect((await visit("/p/zr3-1615")).headers.get("x-middleware-next")).toBe("1");
    const page = (await loadPublishedListing("zr3-1615", postgresListingSource))!.dossier;
    const key = (await identity("zr3-1615")).asset_route_key;
    expect(ogImageUrl(page, "https://t.test")).toBe(`https://t.test/tours/${key}/${v1.sha}/og.jpg`);
    expect(JSON.stringify(page)).not.toContain(PILOT);
    expect([await media(PILOT, v1.sha), await media(key, v1.sha), await media(randomUUID(), v1.sha)]).toEqual([200, 200, 404]);
    expect((await loadFeaturedListing(postgresListingSource))?.dossier.slug).toBe("zr3-1615");
  });

  it("gate 2: PostgreSQL reads slugs, private names and reserved words as TypeScript does", async () => {
    const reserved = await db.query<{ slug: string }>(`SELECT slug FROM public.reserved_slugs`);
    expect(new Set(reserved.rows.map((r) => r.slug))).toEqual(new Set(RESERVED_SLUGS));
    const samples = ["zr3-1615", "can-ho-k7m4x9p2qd", "can-ho-2pn-k7m4x9p2qd", "can-ho-2pn-a-b-k7m4x9p2qd", "nha-rieng-x-k7m4x9p2qd", "nha-k7m4x9p2ql", "nha--k7m4x9p2qd", "can-ho-2pn", `nha-${"a".repeat(60)}-k7m4x9p2qd`];
    for (let i = 0; i < 100; i += 1) samples.push(generateOpaqueSlug({ propertySubType: "Apartment", bedrooms: 2, siteSlug: "Vinhomes Ocean Park 16", unitPrecision: "exact", privateTokens: PRIVATE_ZR3 }));
    const parsed = await db.query<{ s: string; parts: string[] | null; leaks: boolean }>(
      `SELECT s, public.slug__parts(s) AS parts, public.property__names_unit($2, s, true) AS leaks FROM unnest($1::text[]) WITH ORDINALITY AS x(s, n) ORDER BY n`, [samples, PILOT]);
    for (const { s, parts, leaks } of parsed.rows) {
      const m = s.length <= 63 ? GENERATED_SLUG_RE.exec(s) : null;
      expect(parts, s).toEqual(m ? [m[1], m[2] ?? null, m[3] ?? null, m[4]] : null);
      expect(leaks, s).toBe(s === "zr3-1615");
    }
  });

  // -------------------------------------------------------------------------
  // Gate 3: the resolver table, §2.3 in order
  // -------------------------------------------------------------------------
  it("gate 3: every branch of the resolver answers with the documented status", async () => {
    const live = await offer();
    const other = await offer();
    const down = await offer();
    expect(await unpublish(down.slug)).toBe(200);
    // Three names in a row: 2 bedrooms, 3 bedrooms, 4 bedrooms.
    const moved = await offer();
    const names = [moved.slug];
    for (const beds of [3, 4]) {
      await db.query(`UPDATE public.listings SET bedrooms_total = $2 WHERE id = $1`, [moved.id, beds]);
      const r = await rotate(names.at(-1)!, { disposition: "redirect" });
      expect(r).toMatchObject({ status: 200, body: { ids_rotated: false, short_id: moved.short_id, asset_route_key: moved.asset_route_key } });
      names.push(r.body.slug!);
    }
    const lost = await offer();
    await db.query(`UPDATE public.listings SET bedrooms_total = 3 WHERE id = $1`, [lost.id]);
    const lostNew = (await rotate(lost.slug, { disposition: "redirect" })).body.slug!;
    expect(await unpublish(lostNew)).toBe(200);
    const retired = await offer();
    const retiredNew = (await rotate(retired.slug, { disposition: "gone" })).body.slug!;
    // A tombstone whose suffix is a current short ID: 410 must win over the alias rule.
    const trap = `nha-${other.short_id}`;
    await db.query(`INSERT INTO public.listing_slug_redirects (old_slug, listing_id, disposition) VALUES ($1, $2, 'gone')`, [trap, other.id]);
    const hidden = await offer({ precision: "hidden", slug: `can-ho-2pn-${generateShortId()}` });

    const query = `?utm_source=x&lang=en&view=living&photo=nope&next=https://evil.test`;
    const table: Array<[label: string, slug: string, status: number, target?: string]> = [
      ["reachable canonical", live.slug, 200],
      ["reachable canonical without generated slug", BROKER.slug, 200],
      ["unreachable canonical", down.slug, 404],
      ["gone", retired.slug, 410],
      ["gone wins over a current short ID", trap, 410],
      ["redirect, oldest name", names[0]!, 301, names[2]!],
      ["redirect, middle name", names[1]!, 301, names[2]!],
      ["redirect to an unreachable listing", lost.slug, 404],
      ["reserved", "admin", 404],
      ["alias with current short ID", `nha-${live.short_id}`, 301, live.slug],
      ["alias with other bedrooms", `can-ho-5pn-vinhomes-ocean-park-${live.short_id}`, 301, live.slug],
      ["alias with foreign words", `can-ho-lua-dao-${live.short_id}`, 404],
      ["alias naming a site for a hidden listing", `can-ho-vinhomes-ocean-park-${hidden.short_id}`, 404],
      ["alias of an unreachable listing", `nha-${down.short_id}`, 404],
      ["alias with a retired short ID", `nha-${retired.short_id}`, 404],
      ["alias of a listing whose slug was not generated", `nha-${(await identity(BROKER.slug)).short_id}`, 404],
      ["bare short ID", live.short_id, 404],
      ["unknown", "khong-ton-tai", 404],
      ["malformed", "UPPER_case", 404],
    ];
    for (const [label, slug, status, target] of table) {
      const res = await visit(`/p/${slug}${query}`);
      expect(res.status, label).toBe(status);
      // Next renders the page itself; everything else is finished in the middleware.
      expect(res.headers.get("x-middleware-next"), label).toBe(status === 200 ? "1" : null);
      if (status === 200 || status === 404) expect(Boolean(await loadPublishedListing(slug, postgresListingSource)), label).toBe(status === 200);
      expect(res.headers.get("location"), label).toBe(target ? `${ORIGIN}/p/${target}?lang=en&view=living` : null);
      expect(res.headers.get("cache-control"), label).toBe("no-store");
      expect(res.headers.get("x-robots-tag"), label).toBe(status === 200 ? null : "noindex, nofollow");
      // One hop: wherever a redirect leads is a page.
      if (target) expect(await resolve(target), label).toEqual({ outcome: "render", canonicalSlug: target, visibility: "public" });
    }
    const gone = await (await visit(`/p/${retired.slug}`)).text();
    expect(gone).toContain("Không tìm thấy trang này");
    for (const secret of [retiredNew, retired.slug, retired.id]) expect(gone).not.toContain(secret);

    // A trailing slash is one hop too, and never Next's 308.
    expect((await visit(`/p/${live.slug}/`)).headers.get("location")).toBe(`${ORIGIN}/p/${live.slug}`);
    expect((await visit(`/p/${names[0]}/`)).headers.get("location")).toBe(`${ORIGIN}/p/${names[2]}`);
    expect((await visit(`/p/${retired.slug}/`)).status).toBe(410);
    const plain = await visit("//evil.test/create/?a=1");
    expect([plain.status, plain.headers.get("location")]).toEqual([308, `${ORIGIN}/evil.test/create?a=1`]);
  }, 60_000);

  // -------------------------------------------------------------------------
  // Gate 4: OD-E1
  // -------------------------------------------------------------------------
  it("gate 4: refuses an unsafe or outdated rotation and changes nothing", async () => {
    const before = await identity("zr3-1615");
    const tighten = { disposition: "gone", unit_precision: "floor_band" };
    expect(await rotate("zr3-1615", tighten)).toMatchObject({ status: 422, body: { error: "bundle_review_required", current_bundle_sha256: v1.sha } });
    const ok = { ...tighten, reviewed_bundle_sha256: v1.sha };
    for (const [body, message] of [
      [{ ...ok, disposition: "redirect" }, "disposition gone"],
      [{ ...ok, title: "Zurich 3 căn 1615" }, "title names the unit"],
    ] as const) expect(await rotate("zr3-1615", body)).toMatchObject({ status: 422, body: { error: "rotation_refused", message: expect.stringContaining(message) } });
    expect(await rotate("khong-ton-tai", ok)).toMatchObject({ status: 404 });
    expect((await handleOpsListingRotatePost(opsRequest({ ...ok, reason: "x" }), "zr3-1615", { ...opsDeps(), lookupToken: async () => ({ id: "x", name: "x", capabilities: ["ops.read"] }) })).status).toBe(403);
    // A rotation without the recompile cannot commit.
    await expect(tx((c) => c.query(`SELECT public.listing_rotate_slug($1, 'zr3-1615', $2, 'gone', NULL, NULL, 'r', 'a', NULL, now())`, [PILOT, `can-ho-${generateShortId()}`])))
      .rejects.toMatchObject({ code: "23514" });
    await expect(db.query(`UPDATE public.listings SET slug = 'other-name' WHERE id = $1`, [PILOT])).rejects.toMatchObject({ code: "23514" });
    expect(await identity("zr3-1615")).toEqual(before);
  });

  it("gate 4: rotates zr3-1615 to floor_band and leaves no public trace of the unit", async () => {
    const before = await identity("zr3-1615");
    const results = await Promise.all([1, 2].map(() => rotate("zr3-1615", { disposition: "gone", unit_precision: "floor_band", reviewed_bundle_sha256: v1.sha, reason: "OD-E1" })));
    // Two operators at once: one wins, the other learns that the name changed.
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const { body } = results.find((r) => r.status === 200)!;
    expect(body).toMatchObject({ old_slug: "zr3-1615", ids_rotated: true, unit_precision: "floor_band", title: "Zurich 3" });
    const slug = body.slug!;
    expect(slug).toMatch(GENERATED_SLUG_RE);
    expect(slug).toMatch(/^can-ho-2pn-vinhomes-ocean-park-/);
    const after = await identity(slug);
    expect(after).toMatchObject({ id: PILOT, property_id: before.property_id, unit_precision: "floor_band", legacy_asset_route: false });
    expect(after.short_id).not.toBe(before.short_id);
    expect(after.asset_route_key).not.toBe(before.asset_route_key);
    expect(slug.endsWith(after.short_id)).toBe(true);

    // Old names are dead, the new one works.
    const old = await visit("/p/zr3-1615?lang=en");
    expect([old.status, old.headers.get("location")]).toEqual([410, null]);
    expect(await resolve(`nha-${before.short_id}`)).toEqual({ outcome: "not_found" });
    expect(await resolve(slug)).toEqual({ outcome: "render", canonicalSlug: slug, visibility: "public" });
    expect([await media(PILOT, v1.sha), await media(before.asset_route_key, v1.sha), await media(after.asset_route_key, v1.sha)]).toEqual([404, 404, 200]);

    // Nothing the public role can read about this page names the unit, stack or floor.
    const page = (await loadPublishedListing(slug, postgresListingSource))!.dossier;
    const row = (await app.query(`SELECT to_jsonb(v) - 'id' AS v FROM public.public_listings_view v WHERE slug = $1`, [slug])).rows[0].v;
    for (const text of [JSON.stringify(page), JSON.stringify(row)]) {
      expect(text).not.toMatch(/1615|CH ?15|(Tầng|Floor) 16/i);
      expect(text).not.toContain(PILOT);
    }
    expect(page.fields).toMatchObject({ unit_number: { state: "withheld" }, floor_level: { state: "withheld" }, living_area: { state: "confirmed", value: 74.6 } });
    expect(page.title).toEqual({ vi: "Zurich 3", en: "Zurich 3" });
    expect(page.media.map((m) => m.media_key)).toContain(`${slug}-photo-01`);
    expect(ogImageUrl(page, getListingPageConfig().assetBase)).toContain(`/tours/${after.asset_route_key}/${v1.sha}/og.jpg`);
    expect(row.entry_level).toBeNull();

    // The rest of the system follows.
    expect((await one<{ value: string }>(`SELECT value FROM public.app_config WHERE key = 'pilot_listing_slug'`)).value).toBe(slug);
    expect((await loadFeaturedListing(postgresListingSource))?.dossier.slug).toBe(slug);
    expect(await one(`SELECT disposition, reason, created_by FROM public.listing_slug_redirects WHERE old_slug = 'zr3-1615'`)).toEqual({ disposition: "gone", reason: "OD-E1", created_by: "e2-operator" });
    const audit = await db.query(`SELECT actor, detail FROM public.audit_events WHERE action = 'ops.listing.rotate_slug' AND subject_id = $1`, [PILOT]);
    expect(audit.rows).toEqual([{ actor: "e2-operator", detail: expect.objectContaining({ old_slug: "zr3-1615", new_slug: slug, unit_precision_before: "exact", unit_precision_after: "floor_band" }) }]);
    expect((await one<{ retired: boolean }>(`SELECT retired_at IS NOT NULL AS retired FROM public.short_id_claims WHERE short_id = $1`, [before.short_id])).retired).toBe(true);

    // A lost response can be recovered, and precision never loosens again.
    expect(await rotate("zr3-1615", { disposition: "gone" })).toMatchObject({ status: 409, body: { error: "slug_retired", current_slug: slug } });
    expect(await rotate(slug, { disposition: "gone", unit_precision: "exact" })).toMatchObject({ status: 422, body: { error: "rotation_refused" } });
  }, 60_000);

  it("gate 4: a legacy listing can be renamed with a 301 and keeps its old media URLs", async () => {
    const before = await identity(BROKER.slug);
    const r = await rotate(BROKER.slug, { disposition: "redirect" });
    expect(r).toMatchObject({ status: 200, body: { ids_rotated: false } });
    expect((await visit(`/p/${BROKER.slug}`)).headers.get("location")).toBe(`${ORIGIN}/p/${r.body.slug}`);
    expect([await media(BROKER_ID, vb.sha), await media(before.asset_route_key, vb.sha)]).toEqual([200, 200]);
    expect(await rotate(r.body.slug!, { disposition: "redirect" })).toMatchObject({ status: 409, body: { error: "slug_unchanged" } });
    // `gone` later also ends the older redirect.
    const next = await rotate(r.body.slug!, { disposition: "gone" });
    expect(next.status).toBe(200);
    for (const slug of [BROKER.slug, r.body.slug]) expect((await visit(`/p/${slug}`)).status).toBe(410);
    expect(await media(BROKER_ID, vb.sha)).toBe(404);
  });

  it("gate 4: a stricter home applies to every offer of it", async () => {
    const lease = await offer({ unit: "K-777" });
    const sale = await offer({ property: lease.property, type: "Residential" });
    const current = await one<{ sha: string }>(`SELECT b.content_sha256 AS sha FROM public.listings l JOIN public.tour_bundles b ON b.id = l.current_bundle_id WHERE l.id = $1`, [lease.id]);
    const hide = { disposition: "gone", unit_precision: "hidden", reviewed_bundle_sha256: current.sha };
    // The other offer's URL still names the site.
    expect(await rotate(lease.slug, hide)).toMatchObject({ status: 422, body: { message: expect.stringContaining("other offers") } });
    await db.query(`UPDATE public.listings SET subdivision_name = NULL WHERE id = $1`, [sale.id]);
    expect((await rotate(sale.slug, { disposition: "gone" })).status).toBe(200);
    const r = await rotate(lease.slug, hide);
    expect(r).toMatchObject({ status: 200, body: { unit_precision: "hidden" } });
    expect(r.body.slug).toMatch(/^can-ho-2pn-[0-9a-z]{10}$/);
    const precisions = await app.query(`SELECT DISTINCT unit_precision FROM public.public_listings_view WHERE id IN ($1, $2)`, [lease.id, sale.id]);
    expect(precisions.rows).toEqual([{ unit_precision: "hidden" }]);
  });

  // -------------------------------------------------------------------------
  // Gate 5: sitemap and the claim registry
  // -------------------------------------------------------------------------
  it("gate 5: the sitemap lists exactly the canonical reachable slugs", async () => {
    const urls = (await buildSitemap(postgresListingSource, ORIGIN)).map((e) => e.url).filter((u) => u.includes("/p/"));
    const rows = await db.query<{ slug: string }>(`SELECT slug FROM public.listings WHERE lifecycle IN ('active', 'under_offer') ORDER BY slug`);
    expect(urls.sort()).toEqual(rows.rows.map((r) => `${ORIGIN}/p/${r.slug}`).sort());
    expect(urls.length).toBeGreaterThan(5);
    for (const u of urls) expect((await resolve(u.split("/p/")[1]!)).outcome).toBe("render");
    const claimed = await db.query<{ slug: string }>(`SELECT slug FROM public.slug_claims WHERE kind <> 'canonical'`);
    for (const { slug } of claimed.rows) expect(urls).not.toContain(`${ORIGIN}/p/${slug}`);
  });

  it("gate 5: no name or short ID is ever used twice, and redirects cannot loop", async () => {
    const a = await offer();
    const insert = (slug: string, shortId: string | null = null) => db.query(
      `INSERT INTO public.listings (property_id, slug, owner_account_id, site_id, title, property_type, lifecycle, short_id) VALUES ($1, $2, $3, 'x', 'x', 'Residential', 'draft', $4)`,
      [a.property, slug, ownerId, shortId]);
    const retiredId = (await one<{ short_id: string }>(`SELECT short_id FROM public.short_id_claims WHERE retired_at IS NOT NULL LIMIT 1`)).short_id;
    for (const slug of ["zr3-1615", a.slug, "admin", "toa-nha", `can-ho-${a.short_id}`, `nha-${retiredId}`]) {
      await expect(insert(slug), slug).rejects.toMatchObject({ code: "23505" });
    }
    await expect(insert("fresh-name", retiredId)).rejects.toMatchObject({ code: "23505" });
    // Not even the listing that once had the name gets it back.
    await expect(tx((c) => c.query(`UPDATE public.listings SET slug = 'zr3-1615' WHERE id = $1`, [PILOT]), db)).rejects.toMatchObject({ code: "23505" });
    // A redirect cannot start from a name in use, one of another listing, or a reserved one.
    for (const slug of [a.slug, "zr3-1615", "admin"]) {
      await expect(db.query(`INSERT INTO public.listing_slug_redirects (old_slug, listing_id, disposition) VALUES ($1, $2, 'redirect')`, [slug, a.id]), slug).rejects.toMatchObject({ code: "23505" });
    }
    // Every retired name has a disposition, and none is also a live one.
    expect((await db.query(`SELECT 1 FROM public.listing_slug_redirects r JOIN public.listings l ON l.slug = r.old_slug`)).rowCount).toBe(0);
    expect((await db.query(`SELECT 1 FROM public.slug_claims c LEFT JOIN public.listing_slug_redirects r ON r.old_slug = c.slug WHERE (c.kind = 'historical') <> (r.old_slug IS NOT NULL)`)).rowCount).toBe(0);
    expect((await db.query(`SELECT 1 FROM public.slug_claims c FULL JOIN public.listings l ON l.slug = c.slug AND l.id = c.listing_id AND c.kind = 'canonical' WHERE (c.kind = 'canonical' OR c.kind IS NULL) AND (l.id IS NULL OR c.slug IS NULL)`)).rowCount).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Gate 6: privileges
  // -------------------------------------------------------------------------
  it("gate 6: the public role resolves slugs and can touch nothing else", async () => {
    const auth = pool("mirasa_auth", "mirasa", 1);
    for (const [name, role] of [["app", app], ["auth", auth], ["ops", ops]] as const) {
      for (const table of NEW_TABLES) {
        for (const sql of [`INSERT INTO public.${table} DEFAULT VALUES`, `DELETE FROM public.${table}`, `TRUNCATE public.${table}`]) {
          await expect(role.query(sql), `${name}: ${sql}`).rejects.toMatchObject(DENIED);
        }
        if (name !== "ops" || table !== "listing_slug_redirects") {
          await expect(role.query(`SELECT 1 FROM public.${table}`), `${name}: ${table}`).rejects.toMatchObject(DENIED);
        }
      }
      for (const sql of [
        `UPDATE public.listing_slug_redirects SET disposition = 'redirect'`, `UPDATE public.listings SET slug = 'x-y-z'`, `UPDATE public.listings SET asset_route_key = gen_random_uuid()`,
        `UPDATE public.app_config SET value = '"x"' WHERE key = 'pilot_listing_slug'`, `SELECT public.short_id__generate()`, `SELECT public.slug__parts('x')`,
        `SELECT public.property__names_unit('${PILOT}', '1615', true)`, `SELECT public.listing__public_key('${PILOT}')`,
      ]) await expect(role.query(sql), `${name}: ${sql}`).rejects.toMatchObject(DENIED);
    }
    for (const role of [app, auth]) {
      await expect(role.query(`SELECT public.listing_rotate_slug('${PILOT}', 'a', 'b', 'gone', NULL, NULL, 'r', 'a', NULL, now())`)).rejects.toMatchObject(DENIED);
      await expect(role.query(`SELECT short_id, asset_route_key FROM public.listings`)).rejects.toMatchObject(DENIED);
      await expect(role.query(`SELECT short_id FROM public.properties`)).rejects.toMatchObject(DENIED);
    }
    for (const fn of ["slug_resolve('zr3-1615')", `listing_asset_key('${PILOT}')`, `asset_route_resolve('${PILOT}')`]) {
      expect((await app.query(`SELECT public.${fn}`)).rowCount).toBe(1);
      for (const role of [auth, ops]) await expect(role.query(`SELECT public.${fn}`), fn).rejects.toMatchObject(DENIED);
    }
  });
});
