/**
 * Slice E1 gates (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §6.6), migrations 013-015.
 *
 * Runs on a real PostgreSQL 17 cluster with the real login roles. The main database is a
 * 001..011 install holding the live pilot row, upgraded by migrate.mjs. A second one is a
 * clean install, and a third holds contradicting data that 014 has to refuse.
 * Skipped without PG17 binaries locally; required when CI or MIRASA_REQUIRE_PG17=1.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import brokerFixtureJson from "../../contracts/fixtures/broker-floor-band.listing.json";
import zr3FixtureJson from "../../contracts/fixtures/zr3-1615.listing.json";
import { buildDossierMediaAndTour } from "@/app/api/ops/jobs/shared";
import { handleOpsListingRollbackPost } from "@/app/api/ops/listings/[slug]/rollback/handler";
import { handleOpsListingUnpublishPost } from "@/app/api/ops/listings/[slug]/unpublish/handler";
import { handlePilotPublishPost } from "@/app/api/ops/pilot/publish/handler";
import { closeAllPools } from "@/lib/db/pool";
import { loadPublishedListing, postgresListingSource } from "@/lib/listings/loader";
import { getFieldDefinition } from "@/lib/mira/contracts";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { createInMemoryOutboxStore, createNotifyPort, createPgNotificationContextResolver, processOutboxBatch } from "@/lib/notify/outbox-worker";
import { OPS_INGRESS_HEADER } from "@/lib/ops/auth";
import { compileListingDossier, readCompileStates, recompilePropertyDossiers } from "@/lib/questions/dossier-builder";
import { generateReplyTokenPair } from "@/lib/questions/reply-token";
import { saveReplyTokenHash } from "@/lib/questions/reply-token-ops";
import { createPgQuestionStore, type OwnerReplyInput } from "@/lib/questions/service";
import { sha256Hex } from "@/lib/security/verify";
import { canonicalizeJson, computeBundleSha256, contentTypeForAssetPath, MemoryStorageDriver, type TourBundleManifest } from "@/lib/storage";
import { handleMediaRequest } from "@/lib/storage/media-handler";
import { loadMigrationFiles, runMigrations } from "../scripts/migrate.mjs";
import { answerByLink, seedSession } from "./session-fixture";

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
    throw new Error("PostgreSQL 17 binaries are required for the E1 property gates.");
  }
  console.warn("[e1-property-split] PostgreSQL 17 not found; skipping.");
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
const E0 = "012_app_grants_tighten.sql";
const E1 = ["013_properties_expand.sql", "014_properties_backfill.sql", "015_properties_switch.sql"];
const silent = { log: () => undefined };
const BUCKET = "mirasa-public";
const PRIVATE = "mirasa-private";
const INGRESS = "e1-ops-ingress-secret-0123456789abcdef";
const CHECK = { code: "23514" };
const FK = { code: "23503" };
const DENIED = { code: "42501" };

const ZR3 = zr3FixtureJson as unknown as ListingDossierV1;
const BROKER = brokerFixtureJson as unknown as ListingDossierV1;
const PILOT = ZR3.listing_key;
const BROKER_ID = BROKER.listing_key;
const GONE_ID = "0194b8e0-dead-7000-8000-000000000003";
const PILOT_SITE = "vn-hn-vop-zr3-1615";
const NEW_TABLES = ["sites", "buildings", "properties", "property_private", "property_facts", "tour_bundle_promotions"];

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

describe.skipIf(!PG_AVAILABLE)("E1 property / listing split on real PG17", () => {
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
  let legacyFactId = "";
  let answeredQuestionId = "";
  let before: Snapshot;
  let viewBefore: unknown[];
  let bucketBefore: string[];
  const storage = new MemoryStorageDriver();
  const v1 = makeBundle(PILOT, PILOT_SITE, "pilot-1");

  const pool = (user: string, name = "mirasa", max = 6) => {
    const p = new Pool({ connectionString: url(user, name), max });
    pools.push(p);
    return p;
  };
  const migrate = (name: string, dir = MIGRATIONS) =>
    runMigrations({ databaseUrl: url("mirasa_migrate", name), dir, logger: silent });

  type Snapshot = Record<string, string>;
  /** Every pre-E1 value a reader or a stored reference depends on, as exact text. */
  async function snapshot(p: Pool): Promise<Snapshot> {
    const res = await p.query<{ k: string; v: string }>(`
      SELECT 'dossier ' || listing_id || ' ' || version AS k, body::text || sha256 || created_at::text AS v FROM public.listing_dossiers
      UNION ALL SELECT 'bundle ' || id, concat_ws('|', listing_id, version, content_sha256, storage_prefix, manifest, initial_bytes, publication_key, approved_input_sha256, created_at) FROM public.tour_bundles
      UNION ALL SELECT 'media ' || id, concat_ws('|', listing_id, bundle_id, storage_key, sha256) FROM public.listing_media
      UNION ALL SELECT 'listing ' || id, concat_ws('|', slug, owner_account_id, site_id, status, title, property_type, unit_precision, plan_status, current_bundle_id, dossier_version, list_price, living_area, entry_level, published_at, modification_timestamp) FROM public.listings
      UNION ALL SELECT 'question ' || id, concat_ws('|', listing_id, field_key, status, answer_fact_id, answer_faq_id, answer_text) FROM public.listing_questions
      UNION ALL SELECT 'private ' || listing_id, concat_ws('|', unit_number, unparsed_address, stack, owner_notes) FROM public.listing_private`);
    return Object.fromEntries(res.rows.map((r) => [r.k, r.v]));
  }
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
    rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-e1-"));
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

    // The database as it is in production before E1.
    const dir011 = path.join(rootDir, "migrations-011");
    mkdirSync(dir011);
    for (const f of loadMigrationFiles(MIGRATIONS)) if (f.version < E0) copyFileSync(f.fullPath, path.join(dir011, f.version));
    expect(await migrate("mirasa", dir011)).toMatchObject({ newlyApplied: 11 });
    const seed = new Pool({ connectionString: url("mirasa_super"), max: 1 });
    const accounts = await seed.query<{ id: string }>(
      `INSERT INTO public.accounts (email, status) VALUES ('owner@example.com', 'verified'), ('broker@example.com', 'verified') RETURNING id`);
    [ownerId, brokerId] = accounts.rows.map((r) => r.id) as [string, string];
    // The pilot has a few fact rows and a much richer dossier, as in production.
    const pilotBody = { ...ZR3, tour: { ...ZR3.tour, bundle_sha256: v1.sha } } as ListingDossierV1;
    await seedListing(seed, pilotBody, ownerId, PILOT_SITE, "1615", "CH15", ["living_area", "bedrooms_total", "list_price"]);
    await seedBundle(seed, PILOT, 1, v1, true);
    await seed.query(`INSERT INTO public.leads (listing_id, visitor_id, name, phone_e164, source,
       consent_notice_version, consent_notice_digest, consented_at, contact_hash)
       VALUES ($1, gen_random_uuid(), 'Pilot', '+84900000000', 'page_form', 'v1', 'd', now(), sha256('pilot'))`, [PILOT]);
    const vb = makeBundle(BROKER_ID, "vn-hn-mwh-westb", "broker-1");
    await seedListing(seed, { ...BROKER, tour: { ...BROKER.tour, bundle_sha256: vb.sha } } as ListingDossierV1, brokerId, "vn-hn-mwh-westb", "B-1207", "B07", ["list_price"]);
    await seedBundle(seed, BROKER_ID, 1, vb, true);
    // Unpublished before E1: withdrawal existed only as audit detail and the objects are gone.
    await seed.query(`INSERT INTO public.listings (id, slug, owner_account_id, site_id, status, title, property_type) VALUES ($1, 'old-gone', $2, 'old-gone', 'archived', 'Gone', 'Residential')`, [GONE_ID, ownerId]);
    const goneBundle = await seedBundle(seed, GONE_ID, 1, makeBundle(GONE_ID, "old-gone", "gone"), false);
    await seed.query(`INSERT INTO public.audit_events (actor, action, subject_type, subject_id, detail) VALUES ('ops', 'ops.listing.unpublish', 'listing', $1, $2)`,
      [GONE_ID, JSON.stringify({ withdrawn_bundle_ids: [goneBundle] })]);
    // An answered question that points at a physical fact, and an open one.
    legacyFactId = (await seed.query<{ id: string }>(`SELECT id FROM public.listing_facts WHERE listing_id = $1 AND field_key = 'living_area'`, [PILOT])).rows[0]!.id;
    answeredQuestionId = (await seed.query<{ id: string }>(
      `INSERT INTO public.listing_questions (listing_id, field_key, question_text, dedupe_hash, status, answer_text, answer_fact_id, answered_at)
       VALUES ($1, 'living_area', 'Diện tích?', '\\x01', 'answered', '74,6 m²', $2, now()) RETURNING id`, [PILOT, legacyFactId])).rows[0]!.id;
    await seed.query(`INSERT INTO public.listing_questions (listing_id, question_text, dedupe_hash) VALUES ($1, 'Có ban công?', '\\x02')`, [PILOT]);
    await seed.query(`INSERT INTO public.app_config (key, value) VALUES ('pilot_listing_slug', '"zr3-1615"') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    await putObjects(`public/tours/${PILOT}/${v1.sha}/`, v1);
    await putObjects(`public/tours/${BROKER_ID}/${vb.sha}/`, vb);

    before = await snapshot(seed);
    viewBefore = await viewShape(seed);
    bucketBefore = storage.listKeys(BUCKET).sort();
    await seed.end();
    psql("postgres", "CREATE DATABASE mirasa_conflict TEMPLATE mirasa OWNER mirasa_owner");

    expect(await migrate("mirasa")).toMatchObject({ newlyApplied: loadMigrationFiles(MIGRATIONS).length - 11 });
    db = pool("mirasa_super");
    app = pool("mirasa_app");
    ops = pool("mirasa_ops");
    Object.assign(process.env, {
      MIRASA_ENV: "development",
      DATABASE_URL: url("mirasa_app"),
      AUTH_DATABASE_URL: url("mirasa_auth"),
      OPS_DATABASE_URL: url("mirasa_ops"),
      OPS_INGRESS_SECRET: INGRESS,
      S3_BUCKET_PUBLIC: BUCKET,
      S3_BUCKET_PRIVATE: PRIVATE,
    });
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
  });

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
  const media = (id: string, sha: string, asset = "godot/index.wasm", init: RequestInit = {}) =>
    handleMediaRequest(new Request(`https://m.test/api/media/tours/${id}/${sha}/${asset}`, init), ["tours", id, sha, ...asset.split("/")], { storage, publicBucket: BUCKET });
  const opsDeps = () => ({
    lookupToken: async () => ({ id: randomUUID(), name: "e1-operator", capabilities: ["ops.listing.manage", "ops.pilot.publish"] }),
    pool: ops, storage, publicBucket: BUCKET, privateBucket: PRIVATE,
  });
  const opsRequest = (body: unknown) =>
    new Request("https://m.test/api/ops", { method: "POST", headers: { [OPS_INGRESS_HEADER]: INGRESS, Authorization: "Bearer token" }, body: JSON.stringify(body) });
  const rollback = (slug: string, version: number) => handleOpsListingRollbackPost(opsRequest({ to_version: version }), slug, opsDeps());
  const unpublish = (slug: string, extra = {}) => handleOpsListingUnpublishPost(opsRequest({ reason: "test", ...extra }), slug, opsDeps());

  async function publishPilot(b: ReturnType<typeof makeBundle>, dossier?: unknown) {
    const staging = `staging/e1-${b.sha.slice(0, 12)}/`;
    await putObjects(staging, b, PRIVATE);
    return handlePilotPublishPost(opsRequest({ slug: "zr3-1615", staging_prefix: staging, manifest: b.manifest, ...(dossier ? { dossier } : {}) }), opsDeps());
  }

  /** Two offers on one home whose id is neither of theirs, sharing one tour. */
  async function coListing(tag: string) {
    const [property, lease, sale] = [randomUUID(), randomUUID(), randomUUID()];
    const site = await one<{ site_id: string }>(`SELECT site_id FROM public.properties WHERE id = $1`, [PILOT]);
    await db.query(`INSERT INTO public.properties (id, site_id, unit_precision, created_by_account_id) VALUES ($1, $2, 'floor_band', $3)`, [property, site.site_id, ownerId]);
    await db.query(`INSERT INTO public.property_private (property_id, unit_number, stack) VALUES ($1, 'T-0907', 'CH07')`, [property]);
    await db.query(
      `INSERT INTO public.listings (id, property_id, slug, owner_account_id, site_id, title, property_type, unit_precision, lifecycle)
       VALUES ($1, $3, $4, $6, 'vn-hn-shared', 'Lease', 'ResidentialLease', 'floor_band', 'draft'), ($2, $3, $5, $7, 'vn-hn-shared', 'Sale', 'Residential', 'exact', 'draft')`,
      [lease, sale, property, `${tag}-lease`, `${tag}-sale`, ownerId, brokerId]);
    const bundles = [makeBundle(lease, "vn-hn-shared", `${tag}-1`), makeBundle(lease, "vn-hn-shared", `${tag}-2`, "estimated")] as const;
    const publish = async (b: ReturnType<typeof makeBundle>, include: string[]) =>
      tx(async (c) => {
        const now = new Date();
        const key = `${tag}-${b.sha}`;
        const r = await c.query<{ outcome: string }>(`SELECT outcome FROM public.bundle_promotion_reserve($1, $2, NULL, $3, 'e1', NULL)`, [key, lease, b.sha]);
        expect(r.rows[0]!.outcome).toBe("reserved");
        await c.query(`SELECT * FROM public.property_bundle_publish($1, $2, $3, $4, $3, $5)`, [key, lease, b.sha, JSON.stringify(b.manifest), now]);
        for (const id of include) await recompilePropertyDossiers(c, { propertyId: property, listingId: id, now, buildMediaAndTour: buildDossierMediaAndTour });
      });
    for (const [key, entry] of Object.entries({
      living_area: { state: "confirmed", value: 62, units: "SquareMeters", provenance: "verified_plan" },
      unit_number: { state: "confirmed", value: "T-0907", provenance: "owner_intake" },
      floor_level: { state: "confirmed", value: 9, provenance: "owner_intake" },
      plan_status: { state: "confirmed", value: "verified", stack: "CH07", provenance: "verified_plan" },
    })) await ops.query(`SELECT * FROM public.fact_record($1, $2, $3, NULL, now())`, [lease, key, JSON.stringify(entry)]);
    await ops.query(`SELECT * FROM public.fact_record($1, 'list_price', $2, NULL, now())`, [lease, JSON.stringify({ state: "confirmed", value: 12_000_000, currency: "VND", frequency: "Monthly", provenance: "owner_intake" })]);
    await ops.query(`SELECT * FROM public.fact_record($1, 'list_price', $2, NULL, now())`, [sale, JSON.stringify({ state: "confirmed", value: 4_000_000_000, currency: "VND", frequency: "OneTime", provenance: "owner_intake" })]);
    await publish(bundles[0], [lease]);
    // The second offer joins the home: active, on the home's bundle, with its own dossier.
    await tx(async (c) => {
      await c.query(`UPDATE public.listings SET lifecycle = 'active', visibility = 'public', published_at = now(), current_bundle_id = (SELECT current_bundle_id FROM public.properties WHERE id = $2) WHERE id = $1`, [sale, property]);
      await recompilePropertyDossiers(c, { propertyId: property, listingId: sale, now: new Date(), buildMediaAndTour: buildDossierMediaAndTour });
    }, db);
    await putObjects(`public/tours/${property}/${bundles[0].sha}/`, bundles[0]);
    await putObjects(`public/tours/${property}/${bundles[1].sha}/`, bundles[1]);
    return { property, lease, sale, leaseSlug: `${tag}-lease`, saleSlug: `${tag}-sale`, bundles, publish };
  }

  /** An open question with a reply link, answered through the real store. */
  async function openQuestion(listingId: string, fieldKey: string | null, text = "Hỏi?"): Promise<{ id: string; rawToken: string }> {
    const q = await one<{ id: string }>(`INSERT INTO public.listing_questions (listing_id, field_key, question_text, dedupe_hash) VALUES ($1, $2, $3, $4) RETURNING id`,
      [listingId, fieldKey, text, Buffer.from(randomUUID())]);
    const owner = await one<{ owner_account_id: string }>(`SELECT owner_account_id FROM public.listings WHERE id = $1`, [listingId]);
    const pair = generateReplyTokenPair();
    await saveReplyTokenHash({ tokenHash: pair.tokenHash, questionId: q.id, listingId, ownerAccountId: owner.owner_account_id,
      expiresAt: new Date(Date.now() + 3_600_000), usedAt: null, createdAt: new Date() });
    return { id: q.id, rawToken: pair.rawToken };
  }
  /**
   * Answered by the offer's lister. These gates are about the home's facts reaching every
   * offer, so the lister is confirmed as an owner first (E3 lets only owners publish them).
   */
  const answer = async (listingId: string, rawToken: string, factValue: unknown, over: Partial<OwnerReplyInput> = {}) => {
    const l = await one<{ v: number; property_id: string; account: string }>(
      `SELECT dossier_version AS v, property_id, lister_account_id AS account FROM public.listings WHERE id = $1`, [listingId]);
    await ops.query(`SELECT public.property_owner_confirm($1, $2, 'e1-operator', 'test')`, [l.property_id, l.account]);
    return answerByLink(createPgQuestionStore(), {
      sessionToken: await seedSession(db, l.account), rawToken, answerText: "Trả lời", promote: true, factValue, expectedDossierVersion: l.v, ...over,
    });
  };
  const live = async (slug: string) =>
    (await app.query<{ id: string; current_bundle_id: string; dossier_body: ListingDossierV1; dossier_sha256: string; dossier_version: number; unit_precision: string; entry_level: number | null }>(
      `SELECT * FROM public.public_listings_view WHERE slug = $1`, [slug])).rows[0];
  /** Offers of a home that are live but do not show its current facts and bundle. */
  const inconsistent = async (property: string) =>
    (await db.query(
      `SELECT l.slug FROM public.listings l JOIN public.properties p ON p.id = l.property_id
         LEFT JOIN public.listing_dossiers d ON d.listing_id = l.id AND d.version = l.dossier_version
         LEFT JOIN public.tour_bundles b ON b.id = l.current_bundle_id
        WHERE p.id = $1 AND l.lifecycle IN ('active', 'under_offer', 'paused')
          AND (d.property_facts_version IS DISTINCT FROM p.facts_version OR l.current_bundle_id IS DISTINCT FROM p.current_bundle_id
               OR d.body #>> '{tour,bundle_sha256}' IS DISTINCT FROM b.content_sha256)`, [property])).rows;

  // -------------------------------------------------------------------------
  // Gate 1: install and upgrade
  // -------------------------------------------------------------------------
  it("gate 1: installs 001..015 cleanly, and a second run is a no-op on both databases", async () => {
    const total = loadMigrationFiles(MIGRATIONS).length;
    expect(loadMigrationFiles(MIGRATIONS).slice(12, 15).map((f) => f.version)).toEqual(E1);
    expect(await migrate("mirasa_clean")).toEqual({ newlyApplied: total, skipped: 0, total });
    for (const name of ["mirasa_clean", "mirasa"]) {
      expect(await migrate(name)).toEqual({ newlyApplied: 0, skipped: total, total });
    }
    const clean = pool("mirasa_super", "mirasa_clean", 1);
    expect(await viewShape(clean)).toEqual(viewBefore);
    // One explicit scope per registry key, on a clean install too.
    const scopes = await clean.query<{ scope: string; n: number }>(`SELECT scope, count(*)::int AS n FROM public.listing_fields GROUP BY scope ORDER BY scope`);
    expect(scopes.rows).toEqual([{ scope: "listing", n: 19 }, { scope: "property", n: 18 }]);
  }, 120_000);

  it("checks effective definer grants and confirms the undeclared pilot owner after the whole upgrade", async () => {
    const unsafe = await db.query(`SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
        AND (NOT COALESCE('search_path=pg_catalog, public, pg_temp' = ANY(p.proconfig), false)
             OR EXISTS (SELECT FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                         WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))`);
    expect(unsafe.rows).toEqual([]);
    const pilot = () => one(`SELECT m.role, ld.retain_until > now() AS retained
      FROM public.public_listings_view v JOIN public.leads ld ON ld.listing_id = v.id
      JOIN public.property_members m ON m.property_id = v.id AND m.status = 'active'
      WHERE v.slug = 'zr3-1615' AND m.account_id = $1`, [ownerId]);
    expect(await pilot()).toEqual({ role: "authorized_agent", retained: true });
    await ops.query("SELECT public.property_owner_confirm($1,$2,'e1-operator','verified pilot')", [PILOT, ownerId]);
    expect(await pilot()).toEqual({ role: "property_owner", retained: true });
  });

  it("gate 1: refuses contradicting live data, names it without its value, and changes nothing", async () => {
    const conflict = pool("mirasa_super", "mirasa_conflict", 1);
    await conflict.query(`UPDATE public.listings SET living_area = 80 WHERE id = $1`, [PILOT]);
    await conflict.query(`UPDATE public.listing_private SET unit_number = '9999' WHERE listing_id = $1`, [PILOT]);
    const snap = await snapshot(conflict);
    const error = await migrate("mirasa_conflict").then(() => null, (e: Error) => e);
    expect(error?.message).toContain(`${PILOT} living_area: hot column and fact disagree`);
    expect(error?.message).toContain(`${PILOT} unit_number: unit differs from the private row`);
    expect(error?.message).not.toMatch(/9999|\b80\b|\b1615\b(?!-7000)/);
    expect(await snapshot(conflict)).toEqual(snap);
    expect((await conflict.query(`SELECT 1 FROM public.properties`)).rowCount).toBe(0);
    // Repairing the data is enough to continue.
    await conflict.query(`UPDATE public.listings SET living_area = 74.6 WHERE id = $1`, [PILOT]);
    await conflict.query(`UPDATE public.listing_private SET unit_number = '1615' WHERE listing_id = $1`, [PILOT]);
    expect((await migrate("mirasa_conflict")).newlyApplied).toBeGreaterThanOrEqual(2);
  }, 60_000);

  // -------------------------------------------------------------------------
  // Gate 2: nothing published changed
  // -------------------------------------------------------------------------
  it("gate 2: keeps every stored byte: dossiers, digests, bundles, slugs, IDs, private rows", async () => {
    expect(await snapshot(db)).toEqual(before);
    const pilot = await one<{ body: unknown; sha256: string; property_facts_version: number; digest_scheme: string | null }>(
      `SELECT body, sha256, property_facts_version, digest_scheme FROM public.listing_dossiers WHERE listing_id = $1`, [PILOT]);
    expect(pilot.sha256).toBe(sha256Hex(JSON.stringify({ ...ZR3, tour: { ...ZR3.tour, bundle_sha256: v1.sha } })));
    expect(pilot).toMatchObject({ property_facts_version: 1, digest_scheme: null });
    expect(await viewShape(db)).toEqual(viewBefore);
  });

  it("gate 2: backfills homes with the listing ID and moves no object", async () => {
    const rows = await db.query(
      `SELECT l.id, l.slug, p.id AS property_id, l.lifecycle, l.transaction_type, l.lister_account_id = l.owner_account_id AS own,
              p.current_bundle_id IS NOT DISTINCT FROM l.current_bundle_id AS same_bundle, s.legacy_site_key = l.site_id AS same_site
         FROM public.listings l JOIN public.properties p ON p.id = l.property_id JOIN public.sites s ON s.id = p.site_id ORDER BY l.slug`);
    expect(rows.rows).toEqual([
      { id: BROKER_ID, slug: BROKER.slug, property_id: BROKER_ID, lifecycle: "active", transaction_type: "lease", own: true, same_bundle: true, same_site: true },
      { id: GONE_ID, slug: "old-gone", property_id: GONE_ID, lifecycle: "archived", transaction_type: "sale", own: true, same_bundle: true, same_site: true },
      { id: PILOT, slug: "zr3-1615", property_id: PILOT, lifecycle: "active", transaction_type: "lease", own: true, same_bundle: true, same_site: true },
    ]);
    const prefixes = await db.query(`SELECT 1 FROM public.tour_bundles WHERE storage_prefix <> 'public/tours/' || property_id || '/' || content_sha256 || '/'`);
    expect(prefixes.rowCount).toBe(0);
    expect(storage.listKeys(BUCKET).sort()).toEqual(bucketBefore);
    // A legacy site key can name the unit, so it is not used as a public slug.
    expect((await db.query(`SELECT slug FROM public.sites WHERE slug LIKE '%1615%'`)).rowCount).toBe(0);
    expect(await one(`SELECT unit_number, stack, unparsed_address FROM public.property_private WHERE property_id = $1`, [PILOT]))
      .toEqual({ unit_number: "1615", stack: "CH15", unparsed_address: "Private street" });
    // A bundle withdrawn before E1 is tombstoned.
    expect(await one(`SELECT withdrawn_at IS NOT NULL AS gone FROM public.tour_bundles WHERE property_id = $1`, [GONE_ID])).toEqual({ gone: true });
  });

  it("gate 2: the old public URL serves the same bytes through the database", async () => {
    const res = await media(PILOT, v1.sha);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("wasm-pilot-1");
    const page = await loadPublishedListing("zr3-1615", postgresListingSource);
    expect(page?.dossier.fields).toEqual(ZR3.fields);
  });

  it("gate 2: facts keep their answers, and the facts alone rebuild the pilot dossier", async () => {
    // The old pointer still resolves; the physical fact now also lives with the home.
    expect(await one(`SELECT q.answer_fact_id, f.superseded_at IS NOT NULL AS superseded, p.value AS copied
                        FROM public.listing_questions q JOIN public.listing_facts f ON f.id = q.answer_fact_id
                        JOIN public.property_facts p ON p.source_fact_id = f.id AND p.superseded_at IS NULL WHERE q.id = $1`, [answeredQuestionId]))
      .toEqual({ answer_fact_id: legacyFactId, superseded: true, copied: 74.6 });
    for (const [id, fixture] of [[PILOT, ZR3], [BROKER_ID, BROKER]] as const) {
      const now = new Date("2026-12-22T00:00:00Z");
      const state = await tx(async (c) => (await readCompileStates(c, id, id, now)).get(id)!);
      const rebuilt = compileListingDossier({ listingId: id, state: { ...state, dossier: { ...state.dossier!, fields: {}, faq: [] } }, now });
      expect(rebuilt).toEqual({ ...fixture, tour: rebuilt.tour, version: fixture.version + 1, modification_timestamp: now.toISOString() });
    }
    expect((await db.query(`SELECT 1 FROM public.listing_dossiers WHERE listing_id IN ($1, $2)`, [PILOT, BROKER_ID])).rowCount).toBe(2);
  });

  it("gate 2: running the backfill file again changes nothing", async () => {
    const all = async () => (await one<{ h: string }>(
      `SELECT md5(string_agg(x, '|' ORDER BY x)) AS h FROM (
         SELECT p::text AS x FROM public.properties p UNION ALL SELECT f::text FROM public.property_facts f
         UNION ALL SELECT s::text FROM public.sites s UNION ALL SELECT l::text FROM public.listings l
         UNION ALL SELECT f::text FROM public.listing_facts f UNION ALL SELECT d::text FROM public.listing_dossiers d) t`)).h;
    const hash = await all();
    await tx((c) => c.query(readFileSync(path.join(MIGRATIONS, E1[1]!), "utf8")), pool("mirasa_migrate", "mirasa", 1));
    expect(await all()).toBe(hash);
  });

  it("gate 2: PostgreSQL and TypeScript canonicalize JSON to the same bytes", async () => {
    const vectors: unknown[] = [
      ZR3, BROKER, v1.manifest, {}, [], null, true, "", 0, -1, 74.6, 1e12, 0.1,
      { b: 1, a: { d: [3, { z: null, y: "\u0000".length }], c: false }, A: "x", _: 1, a1: 2 },
      { text: 'quote " slash \\ / newline \n tab \t bell \u0007 del \u007f nbsp \u00a0 ls \u2028 emoji 🏠 Phòng' },
    ];
    for (const v of vectors) {
      expect((await one<{ c: string }>(`SELECT public.jsonb__canonical($1::jsonb) AS c`, [JSON.stringify(v)])).c).toBe(canonicalizeJson(v));
    }
  });

  // -------------------------------------------------------------------------
  // Gate 3: two offers on one home
  // -------------------------------------------------------------------------
  it("gate 3: one twin serves both offers, under listing IDs only", async () => {
    const h = await coListing("shared");
    const sha = h.bundles[0].sha;
    for (const id of [h.lease, h.sale]) {
      expect((await media(id, sha)).status).toBe(200);
      const head = await media(id, sha, "godot/index.wasm", { method: "HEAD" });
      expect([head.status, head.headers.get("content-length")]).toEqual([200, "13"]);
      const range = await media(id, sha, "godot/index.wasm", { headers: { Range: "bytes=0-3" } });
      expect([range.status, await range.text()]).toEqual([206, "wasm"]);
      expect(JSON.stringify([...range.headers])).not.toContain("public/tours");
      expect((await media(id, sha, "godot/index.wasm", { headers: { "If-None-Match": range.headers.get("etag")! } })).status).toBe(304);
      // Not in the manifest: refused before any conditional, HEAD or Range handling.
      await storage.putObject({ bucket: BUCKET, key: `public/tours/${h.property}/${sha}/godot/secret.js`, body: Buffer.from("x"), contentType: "text/javascript" });
      for (const init of [{}, { method: "HEAD" }, { headers: { "If-None-Match": "*" } }, { headers: { Range: "bytes=0-1" } }] as RequestInit[]) {
        expect((await media(id, sha, "godot/secret.js", init)).status).toBe(404);
      }
      expect((await media(id, sha, "bundle.json")).status).toBe(404);
      expect((await media(id, h.bundles[1].sha)).status).toBe(404); // not the current bundle
    }
    expect((await media(h.property, sha)).status).toBe(404); // a home is not a public route
    expect((await media(PILOT, sha)).status).toBe(404); // another home's bundle

    // Each offer has its own terms and privacy; the home's facts are shared.
    const [lease, sale] = [await live(h.leaseSlug), await live(h.saleSlug)];
    expect(lease!.dossier_body.fields.list_price).toMatchObject({ value: 12_000_000, frequency: "Monthly" });
    expect(sale!.dossier_body.fields.list_price).toMatchObject({ value: 4_000_000_000, frequency: "OneTime" });
    expect(sale!.dossier_body.fields.living_area).toEqual(lease!.dossier_body.fields.living_area);
    // The sale offer asked for `exact`, the home allows `floor_band`: the stricter one wins.
    for (const row of [lease!, sale!]) {
      expect(row).toMatchObject({ unit_precision: "floor_band", entry_level: null });
      expect(row.dossier_body.unit_precision).toBe("floor_band");
      expect(JSON.stringify(row.dossier_body)).not.toMatch(/T-0907|CH07|"value":9\b/);
      expect(row.dossier_sha256).toBe(sha256Hex(canonicalizeJson(row.dossier_body)));
    }
  });

  it("gate 3: unpublishing one offer leaves the twin and the other offer alone, even against a forged purge", async () => {
    const h = await coListing("leave");
    const sha = h.bundles[0].sha;
    const objects = storage.listKeys(BUCKET, `public/tours/${h.property}/`);
    const res = await unpublish(h.leaseSlug);
    expect(await res.json()).toMatchObject({ ok: true, status: "archived", property_withdrawn: false, purge_queued: false, purged_objects: 0, withdrawn_bundle_ids: [] });
    expect((await media(h.lease, sha)).status).toBe(404);
    expect(await live(h.leaseSlug)).toBeUndefined();
    expect((await media(h.sale, sha)).status).toBe(200);
    expect(await live(h.saleSlug)).toBeDefined();

    // A purge row queued by the old build, naming the shared bundle (published by the lease).
    const store = createInMemoryOutboxStore();
    const bundleIds = (await db.query<{ id: string }>(`SELECT id FROM public.tour_bundles WHERE property_id = $1`, [h.property])).rows.map((r) => r.id);
    await store.enqueue({ channel: "email", template: "ops_listing_object_purge", payload: { listing_id: h.lease, withdrawn_bundle_ids: bundleIds }, dedupeKey: "forged" } as never);
    const summary = await processOutboxBatch({ store, storage, resolver: createPgNotificationContextResolver(), notifyPort: createNotifyPort({ store, channels: [] }) });
    expect(summary).toMatchObject({ sent: 1, failed: 0 });
    expect(storage.listKeys(BUCKET, `public/tours/${h.property}/`)).toEqual(objects);
    expect((await media(h.sale, sha)).status).toBe(200);
  });

  it("gate 3: withdrawing the home ends every offer, purges once, and cannot be undone", async () => {
    const h = await coListing("down");
    await h.publish(h.bundles[1], [h.lease]);
    const pending = makeBundle(h.lease, "vn-hn-shared", "down-3");
    await ops.query(`SELECT * FROM public.bundle_promotion_reserve('down-pending', $1, NULL, $2, 'e1', NULL)`, [h.lease, pending.sha]);
    const body = await (await unpublish(h.saleSlug, { withdraw_property: true })).json();
    expect(body).toMatchObject({ property_withdrawn: true, purge_queued: true, purge_errors: [] });
    expect(body.withdrawn_bundle_ids).toHaveLength(2);
    expect(storage.listKeys(BUCKET, `public/tours/${h.property}/`)).toEqual([]);
    for (const slug of [h.leaseSlug, h.saleSlug]) expect(await live(slug)).toBeUndefined();
    expect(await one(`SELECT status FROM public.tour_bundle_promotions WHERE publication_key = 'down-pending'`)).toEqual({ status: "cancelled" });
    const reserve = await one<{ outcome: string }>(`SELECT outcome FROM public.bundle_promotion_reserve('down-again', $1, NULL, $2, 'e1', NULL)`, [h.lease, h.bundles[0].sha], ops);
    expect(reserve.outcome).toBe("property_withdrawn");
    await expect(ops.query(`SELECT public.property_bundle_rollback($1, $2, now())`, [h.property, body.withdrawn_bundle_ids[0]])).rejects.toMatchObject({ code: "MR004" });
    // The pilot's own twin was never in scope.
    expect((await media(PILOT, v1.sha)).status).toBe(200);
  });

  it("gate 3: PostgreSQL rejects every cross-home reference", async () => {
    const h = await coListing("cross");
    const own = (await one<{ id: string }>(`SELECT current_bundle_id AS id FROM public.properties WHERE id = $1`, [h.property])).id;
    const foreign = (await one<{ id: string }>(`SELECT current_bundle_id AS id FROM public.properties WHERE id = $1`, [PILOT])).id;
    await expect(db.query(`UPDATE public.listings SET current_bundle_id = $1 WHERE id = $2`, [foreign, h.lease])).rejects.toMatchObject({ ...FK, constraint: "listings_property_bundle_fkey" });
    await expect(db.query(`UPDATE public.properties SET current_bundle_id = $1 WHERE id = $2`, [foreign, h.property])).rejects.toMatchObject({ ...FK, constraint: "properties_current_bundle_fkey" });
    await expect(db.query(`UPDATE public.listing_media SET property_id = $1 WHERE bundle_id = $2`, [PILOT, own])).rejects.toMatchObject({ ...FK, constraint: "listing_media_property_bundle_fkey" });
    const sha = "f".repeat(64);
    await expect(db.query(
      `INSERT INTO public.tour_bundles (property_id, listing_id, version, content_sha256, storage_prefix, manifest, initial_bytes, publication_key, approved_input_sha256)
       VALUES ($1, $2, 90, $3, $4, '{}', 0, 'cross-origin', $3)`, [PILOT, h.lease, sha, `public/tours/${PILOT}/${sha}/`])).rejects.toMatchObject({ ...FK, constraint: "tour_bundles_origin_fkey" });
    await expect(db.query(`UPDATE public.tour_bundles SET storage_prefix = $1 WHERE id = $2`, [`public/tours/${PILOT}/${h.bundles[0].sha}/`, own])).rejects.toMatchObject(CHECK);
    await expect(db.query(`UPDATE public.listings SET property_id = $1 WHERE id = $2`, [PILOT, h.lease])).rejects.toMatchObject(CHECK);
    // One live offer per lister, type and home.
    await expect(db.query(
      `INSERT INTO public.listings (property_id, slug, owner_account_id, site_id, title, property_type, lifecycle) VALUES ($1, 'cross-twice', $2, 'x', 'x', 'ResidentialLease', 'active')`,
      [h.property, ownerId])).rejects.toMatchObject({ code: "23505", constraint: "listings_one_live_offer" });
    // An answer points at one fact of its own home, field and scope.
    const q = await openQuestion(h.lease, "living_area");
    const fact = async (id: string, key: string) => (await one<{ id: string }>(`SELECT id FROM public.property_facts WHERE property_id = $1 AND field_key = $2 AND superseded_at IS NULL`, [id, key])).id;
    const set = (col: string, id: string) => db.query(`UPDATE public.listing_questions SET ${col} = $1 WHERE id = $2`, [id, q.id]);
    await expect(set("answer_property_fact_id", await fact(PILOT, "living_area"))).rejects.toMatchObject(CHECK);
    await expect(set("answer_property_fact_id", await fact(h.property, "floor_level"))).rejects.toMatchObject(CHECK);
    await expect(set("answer_fact_id", legacyFactId)).rejects.toMatchObject(CHECK);
    await set("answer_property_fact_id", await fact(h.property, "living_area"));
    await expect(db.query(`UPDATE public.listing_questions SET answer_fact_id = $1 WHERE id = $2`, [legacyFactId, q.id])).rejects.toMatchObject(CHECK);
  });

  it("gate 3: scope, offer type, and lifecycle cannot drift", async () => {
    const h = await coListing("scope");
    await expect(db.query(`INSERT INTO public.listing_facts (listing_id, field_key, state) VALUES ($1, 'living_area', 'unknown')`, [h.lease])).rejects.toMatchObject(FK);
    await expect(db.query(`INSERT INTO public.property_facts (property_id, field_key, state) VALUES ($1, 'list_price', 'unknown')`, [h.property])).rejects.toMatchObject(FK);
    await expect(db.query(`UPDATE public.listing_fields SET scope = 'listing' WHERE key = 'living_area'`)).rejects.toMatchObject(FK);
    await expect(db.query(`UPDATE public.listings SET property_type = 'Residential', transaction_type = 'sale' WHERE id = $1`, [h.lease])).rejects.toMatchObject(CHECK);
    await expect(ops.query(`SELECT * FROM public.fact_record($1, 'property_type', '{"state":"confirmed","value":"Residential","provenance":"operator"}', NULL, now())`, [h.lease])).rejects.toMatchObject({ code: "22023" });
    await expect(ops.query(`SELECT * FROM public.fact_record($1, 'list_price', '{"state":"confirmed","value":5,"frequency":"Monthly","provenance":"operator"}', NULL, now())`, [h.sale])).rejects.toMatchObject({ code: "22023" });

    const state = () => one<{ status: string; lifecycle: string; standard_status: string }>(`SELECT status, lifecycle, standard_status FROM public.listings WHERE id = $1`, [h.sale]);
    for (const [set, expected] of [
      ["lifecycle = 'under_offer'", { status: "published", lifecycle: "under_offer", standard_status: "Active" }],
      ["status = 'published', title = 'same status'", { status: "published", lifecycle: "under_offer", standard_status: "Active" }],
      ["status = 'paused'", { status: "paused", lifecycle: "paused", standard_status: "Hold" }],
      ["status = 'published'", { status: "published", lifecycle: "active", standard_status: "Active" }],
      ["status = 'closed'", { status: "closed", lifecycle: "sold", standard_status: "Closed" }],
      ["lifecycle = 'expired'", { status: "archived", lifecycle: "expired", standard_status: "Withdrawn" }],
    ] as const) {
      await db.query(`UPDATE public.listings SET ${set} WHERE id = $1`, [h.sale]);
      expect(await state(), set).toEqual(expected);
    }
    await expect(db.query(`UPDATE public.listings SET status = 'published', lifecycle = 'paused' WHERE id = $1`, [h.sale])).rejects.toMatchObject(CHECK);
    await expect(db.query(`UPDATE public.listings SET lifecycle = 'rented' WHERE id = $1`, [h.sale])).rejects.toMatchObject(CHECK);
  });

  // -------------------------------------------------------------------------
  // Gate 4: concurrency under the property lock
  // -------------------------------------------------------------------------
  it("gate 4: an answer about the home reaches every offer, an answer about terms only its own", async () => {
    const h = await coListing("fanout");
    const saleBefore = (await live(h.saleSlug))!.dossier_version;
    const area = await openQuestion(h.lease, "living_area");
    const res = await answer(h.lease, area.rawToken, 63.5);
    expect(res).toMatchObject({ ok: true, action: "published" });
    for (const slug of [h.leaseSlug, h.saleSlug]) {
      expect((await live(slug))!.dossier_body.fields.living_area).toMatchObject({ value: 63.5, provenance: "owner_qa_reply" });
    }
    expect(await one(`SELECT answer_fact_id, answer_property_fact_id IS NOT NULL AS home FROM public.listing_questions WHERE id = $1`, [area.id])).toEqual({ answer_fact_id: null, home: true });
    expect((await one<{ a: string }>(`SELECT living_area AS a FROM public.listings WHERE id = $1`, [h.sale])).a).toBe("63.50");
    expect((await live(h.leaseSlug))!.dossier_body.faq).toHaveLength(1);
    expect((await live(h.saleSlug))!.dossier_body.faq).toHaveLength(0);

    const pets = await openQuestion(h.lease, "pet_policy");
    expect(await answer(h.lease, pets.rawToken, "allowed")).toMatchObject({ ok: true });
    expect((await live(h.saleSlug))!.dossier_version).toBe(saleBefore + 1);
    expect(await one(`SELECT answer_fact_id IS NOT NULL AS offer, answer_property_fact_id FROM public.listing_questions WHERE id = $1`, [pets.id])).toEqual({ offer: true, answer_property_fact_id: null });

    // The private unit cannot be published through an answer, and nothing half-written stays.
    const leak = await openQuestion(h.lease, "parking_policy");
    const facts = await one(`SELECT facts_version FROM public.properties WHERE id = $1`, [h.property]);
    expect(await answer(h.lease, leak.rawToken, "included", { answerText: "Căn T-0907" })).toMatchObject({ ok: false, status: 400, error: "private_answer_content" });
    const status = await openQuestion(h.lease, "plan_status");
    expect(await answer(h.lease, status.rawToken, "verified")).toMatchObject({ ok: false, status: 400, error: "field_not_editable" });
    expect(await one(`SELECT facts_version FROM public.properties WHERE id = $1`, [h.property])).toEqual(facts);
  });

  it("gate 4: concurrent answers, a rollback and a publication all survive", async () => {
    const h = await coListing("race");
    await h.publish(h.bundles[1], [h.lease]);
    expect((await live(h.saleSlug))!.dossier_body.fields.plan_status).toEqual({ state: "unknown" }); // bundle 2 is an estimate
    const third = makeBundle(h.lease, "vn-hn-shared", "race-3");
    const questions = [
      { id: h.lease, q: await openQuestion(h.lease, "living_area"), key: "living_area", value: 64 },
      { id: h.sale, q: await openQuestion(h.sale, "bedrooms_total"), key: "bedrooms_total", value: 2 },
      { id: h.lease, q: await openQuestion(h.lease, "pet_policy"), key: "pet_policy", value: "cats_only" },
      { id: h.sale, q: await openQuestion(h.sale, "legal_status"), key: "legal_status", value: "pink_book" },
    ];
    // Owners retry on a stale version, as the reply page does.
    const reply = async (r: (typeof questions)[number]) => {
      for (let i = 0; i < 20; i += 1) {
        const res = await answer(r.id, r.q.rawToken, r.value);
        if (res.ok) return "ok";
        expect(res).toMatchObject({ status: 409, error: "stale_dossier_version" });
      }
      return "starved";
    };
    const outcomes = await Promise.all([
      ...questions.map(reply),
      rollback(h.leaseSlug, 1).then((r) => r.status),
      h.publish(third, [h.lease]).then(() => "ok"),
      rollback(h.saleSlug, 2).then((r) => r.status),
    ]);
    expect(outcomes).toEqual(["ok", "ok", "ok", "ok", 200, "ok", 200]);
    expect(await inconsistent(h.property)).toEqual([]);
    const [lease, sale] = [(await live(h.leaseSlug))!, (await live(h.saleSlug))!];
    for (const row of [lease, sale]) {
      expect(row.dossier_body.fields).toMatchObject({ living_area: { value: 64 }, bedrooms_total: { value: 2 } });
    }
    // A fact of the home, shown only where the registry says it applies (sales).
    expect(sale.dossier_body.fields.legal_status).toMatchObject({ value: "pink_book" });
    expect(lease.dossier_body.fields.legal_status).toBeUndefined();
    expect(lease.dossier_body.fields.pet_policy).toMatchObject({ value: "cats_only" });
    expect(lease.current_bundle_id).toBe(sale.current_bundle_id);
    // Versions are gapless: no writer overwrote or skipped another's dossier.
    const versions = await db.query<{ ok: boolean }>(`SELECT count(*) = max(version) AND max(version) = max(l.dossier_version) AS ok FROM public.listing_dossiers d JOIN public.listings l ON l.id = d.listing_id WHERE l.property_id = $1 GROUP BY l.id`, [h.property]);
    expect(versions.rows).toEqual([{ ok: true }, { ok: true }]);
  }, 60_000);

  it("gate 4: publishing the pilot through the real handler keeps a concurrent owner answer", async () => {
    const v2 = makeBundle(PILOT, PILOT_SITE, "pilot-2");
    const q = await openQuestion(PILOT, "pet_policy");
    // The operator's prepared dossier predates the owner's answer.
    const [published, replied] = await Promise.all([
      publishPilot(v2, ZR3),
      (async () => {
        for (;;) {
          const r = await answer(PILOT, q.rawToken, "allowed");
          if (r.ok || r.error !== "stale_dossier_version") return r;
        }
      })(),
    ]);
    expect([published.status, replied.ok]).toEqual([201, true]);
    const body = await published.json();
    expect(body).toMatchObject({ version: 2, bundle_sha256: v2.sha, storage_prefix: `public/tours/${PILOT}/${v2.sha}/` });
    // If the publication came second it saw the answer and kept it; replaying the older
    // dossier afterwards must keep it too.
    const v3 = makeBundle(PILOT, PILOT_SITE, "pilot-3");
    expect((await publishPilot(v3, ZR3)).status).toBe(201);
    const row = (await live("zr3-1615"))!;
    expect(row.dossier_body.fields.pet_policy).toMatchObject({ value: "allowed", provenance: "owner_qa_reply" });
    expect(row.dossier_body.fields.list_price).toEqual(ZR3.fields.list_price);
    expect(row.dossier_body.tour.bundle_sha256).toBe(v3.sha);
    expect(await inconsistent(PILOT)).toEqual([]);
    // Same input again: the original receipt, nothing new.
    expect(await (await publishPilot(v3, ZR3)).json()).toMatchObject({ idempotent: true, version: 3 });
    expect((await publishPilot(v3, { ...ZR3, noindex: true })).status).toBe(409);
    // A noindex override cannot silently make an indexed URL unlisted without rotating it.
    expect((await publishPilot(makeBundle(PILOT, PILOT_SITE, "pilot-noindex"), { ...ZR3, noindex: true })).status).toBe(422);
    expect(await one("SELECT visibility FROM public.listings WHERE id = $1", [PILOT])).toEqual({ visibility: "public" });
    // A dossier that contradicts the listing is refused, and leaves no trace in the database.
    const bad = await publishPilot(makeBundle(PILOT, PILOT_SITE, "pilot-4"), { ...ZR3, property_type: "Residential" });
    expect([bad.status, (await bad.json()).error]).toEqual([422, "invalid_dossier"]);
    expect((await live("zr3-1615"))!.dossier_version).toBe(row.dossier_version);
    // Rolling back restores the first tour, keeps the answer, and never drops the history.
    expect((await rollback("zr3-1615", 1)).status).toBe(200);
    expect((await live("zr3-1615"))!.dossier_body).toMatchObject({ tour: { bundle_sha256: v1.sha }, fields: { pet_policy: { value: "allowed" }, plan_status: ZR3.fields.plan_status } });
    expect((await media(PILOT, v1.sha)).status).toBe(200);
  }, 60_000);

  it("gate 4: a stale or incomplete recompile cannot commit", async () => {
    const h = await coListing("stale");
    const now = new Date();
    const compiled = await tx(async (c) => {
      const state = (await readCompileStates(c, h.property, h.lease, now)).get(h.lease)!;
      return { state, dossier: compileListingDossier({ listingId: h.lease, state, now }) };
    });
    const commit = (c: Pool | PoolClient, body: unknown, state = compiled.state) =>
      c.query(`SELECT public.listing_dossier_commit($1, $2, $3, $4, now())`, [h.lease, state.dossier_version, state.facts_version, JSON.stringify(body)]);
    // A body that shows the unit, an unknown fact or the wrong tour is refused.
    const { fields } = compiled.dossier;
    for (const [change, what] of [
      [{ fields: { ...fields, unit_number: { state: "confirmed", value: "T-0907", provenance: "owner_intake" } } }, "unit_number"],
      [{ fields: { ...fields, living_area: { ...fields.living_area, value: 99 } } }, "fields"],
      [{ fields: {} }, "fields"],
      [{ tour: { ...compiled.dossier.tour, bundle_sha256: v1.sha } }, "tour"],
      [{ unit_precision: "exact" }, "unit_precision"],
    ] as const) {
      await expect(commit(ops, { ...compiled.dossier, ...change })).rejects.toMatchObject({ ...CHECK, message: expect.stringContaining(what) });
    }
    // Facts moved on: the old compilation is worthless.
    const area = await openQuestion(h.sale, "living_area");
    expect(await answer(h.sale, area.rawToken, 65)).toMatchObject({ ok: true });
    await expect(commit(ops, compiled.dossier)).rejects.toMatchObject({ code: "MR003" });
    // Changing the home without recompiling its offers fails at COMMIT.
    await expect(tx((c) => c.query(`SELECT * FROM public.fact_record($1, 'living_area', '{"state":"unknown"}', NULL, now())`, [h.lease]))).rejects.toMatchObject(CHECK);
    expect((await live(h.leaseSlug))!.dossier_body.fields.living_area).toMatchObject({ value: 65 });
    // The public view needs a matching version, whatever a writer does.
    await tx(async (c) => {
      await c.query(`UPDATE public.properties SET facts_version = facts_version + 1 WHERE id = $1`, [h.property]);
      expect((await c.query(`SELECT 1 FROM public.public_listings_view WHERE slug = $1`, [h.leaseSlug])).rowCount).toBe(0);
      await c.query(`UPDATE public.properties SET facts_version = facts_version - 1 WHERE id = $1`, [h.property]);
    }, db);
  });

  it("gate 4: a visitor's lead or question waits for the property lock and sees the result", async () => {
    const h = await coListing("wait");
    const locker = await ops.connect();
    await locker.query("BEGIN");
    await locker.query(`SELECT public.listing_unpublish($1, now())`, [h.lease]);
    const lead = app.query(`SELECT * FROM public.lead_create($1,NULL,$2,'Lan','+84911111111',NULL,NULL,NULL,NULL,'page_form',NULL,NULL,'v1',$3,$4,$5,'vi')`,
      [h.leaseSlug, randomUUID(), "d".repeat(64), Buffer.alloc(32, 1), Buffer.alloc(32, 2)]);
    const question = app.query(`SELECT * FROM public.question_create_or_join($1,NULL,$2,NULL,'Hỏi?','hoi?',NULL,'vi',NULL,NULL,NULL)`, [h.leaseSlug, randomUUID()]);
    for (let waiting = 0; waiting < 2; ) {
      waiting = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'mirasa_app' AND wait_event_type = 'Lock'`)).n;
    }
    await locker.query("COMMIT");
    locker.release();
    expect([(await lead).rowCount, (await question).rowCount]).toEqual([0, 0]);
    expect((await db.query(`SELECT 1 FROM public.leads WHERE listing_id = $1`, [h.lease])).rowCount).toBe(0);
  });

  it("gate 4: at most 16 live offers per home", async () => {
    const h = await coListing("cap");
    const add = async (i: number) => {
      const acct = await one<{ id: string }>(`INSERT INTO public.accounts (status) VALUES ('verified') RETURNING id`);
      return db.query(`INSERT INTO public.listings (property_id, slug, owner_account_id, site_id, title, property_type, lifecycle) VALUES ($1, $2, $3, 'x', 'x', 'Residential', 'paused')`, [h.property, `cap-${i}`, acct.id]);
    };
    for (let i = 0; i < 14; i += 1) await add(i);
    await expect(add(14)).rejects.toMatchObject(CHECK);
  });

  // -------------------------------------------------------------------------
  // Gate 5: privileges
  // -------------------------------------------------------------------------
  it("gate 5: mirasa_app and mirasa_auth cannot read or run anything new, and E0 still holds", async () => {
    const auth = pool("mirasa_auth", "mirasa", 1);
    for (const role of [app, auth]) {
      for (const table of [...NEW_TABLES, "listing_private"]) {
        await expect(role.query(`SELECT 1 FROM public.${table} LIMIT 1`), table).rejects.toMatchObject(DENIED);
        await expect(role.query(`DELETE FROM public.${table}`), table).rejects.toMatchObject(DENIED);
      }
      for (const call of [
        `property_lock(NULL, '${PILOT}')`, `property_compile_state('${PILOT}', NULL, now())`, `fact_record('${PILOT}', 'ward', '{}', NULL, now())`,
        `listing_dossier_commit('${PILOT}', 1, 1, '{}', now())`, `bundle_promotion_reserve('k', '${PILOT}', NULL, 'x', 'x', 1)`, `listing_unpublish('${PILOT}', now())`,
        `property_withdraw('${PILOT}', now())`, `property_bundle_rollback('${PILOT}', '${PILOT}', now())`, `property_bundle_publish('k', '${PILOT}', 'x', '{}', 'x', now())`,
        `bundle_purge_targets('{}')`, `listing__adopt_dossier('${PILOT}', now())`, `fact__apply('${PILOT}', 'ward', '{}', NULL, now())`,
      ]) await expect(role.query(`SELECT public.${call}`), call).rejects.toMatchObject(DENIED);
    }
    for (const table of ["leads", "listing_questions", "question_askers", "listings", "listing_facts", "listing_dossiers"]) {
      await expect(app.query(`SELECT 1 FROM public.${table} LIMIT 1`), table).rejects.toMatchObject(DENIED);
    }
    await expect(app.query(`SELECT email FROM public.accounts LIMIT 1`)).rejects.toMatchObject(DENIED);
    await expect(app.query(`SELECT unit_number FROM public.property_private LIMIT 1`)).rejects.toMatchObject(DENIED);
    expect((await app.query(`SELECT slug FROM public.public_listings_view WHERE slug = 'zr3-1615'`)).rowCount).toBe(1);
  });

  it("gate 5: mirasa_ops writes offers, facts, dossiers and bundles only through the commands", async () => {
    for (const sql of [
      `UPDATE public.listings SET title = 'x'`, `UPDATE public.listings SET status = 'archived'`, `UPDATE public.listings SET list_price = 1`,
      `UPDATE public.listing_facts SET superseded_at = now()`, `UPDATE public.properties SET facts_version = 9`, `UPDATE public.property_private SET unit_number = 'x'`,
      `INSERT INTO public.listing_dossiers (listing_id, version, body, sha256) VALUES ('${PILOT}', 99, '{}', 'x')`,
      `INSERT INTO public.listing_facts (listing_id, field_key, state) VALUES ('${PILOT}', 'utilities', 'unknown')`,
      `INSERT INTO public.property_facts (property_id, field_key, state) VALUES ('${PILOT}', 'ward', 'unknown')`,
      `DELETE FROM public.tour_bundles`, `SELECT public.fact__apply('${PILOT}', 'ward', '{}', NULL, now())`,
    ]) await expect(ops.query(sql), sql).rejects.toMatchObject(DENIED);
  });

  it("every registry field in TypeScript has the scope the database gives it", async () => {
    const rows = await db.query<{ key: string }>(`SELECT key FROM public.listing_fields`);
    expect(rows.rows).toHaveLength(37);
    for (const { key } of rows.rows) expect(getFieldDefinition(key), key).toBeDefined();
  });
});
