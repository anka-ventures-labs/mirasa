/**
 * Slice E4 gates (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §4, §6.6), migration 020.
 *
 * Runs on a real PostgreSQL 17 cluster with the real login roles. Members sign in with a
 * real Better Auth session (email OTP) and use the HTTP routes and pages; visitors go
 * through the real middleware. The main database is a 001..018 + 021 install with listings
 * from before E4, upgraded to 020; a second one is a clean install.
 * Skipped without PG17 binaries locally; required when CI or MIRASA_REQUIRE_PG17=1.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { Pool, type PoolClient } from "pg";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import { handleCompleteSignupPost } from "@/app/api/account/complete-signup/handler";
import { handleListingStillGet } from "@/app/api/account/listings/[shortId]/media/[still]/handler";
import { POST as commandPost } from "@/app/api/account/listings/[shortId]/route";
import { GET as summaryGet } from "@/app/api/account/summary/route";
import { POST as authPost } from "@/app/api/auth/[...all]/route";
import { buildDossierMediaAndTour } from "@/app/api/ops/jobs/shared";
import ManagePage from "@/app/account/listings/[shortId]/page";
import PreviewPage from "@/app/account/listings/[shortId]/preview/page";
import QuestionPage from "@/app/account/questions/[id]/page";
import ListingPage, { generateMetadata as listingMetadata } from "@/app/p/[slug]/page";
import { buildSitemap } from "@/app/sitemap";
import { termsPatch, termValues } from "@/components/account/ManageListing";
import type { ManagedListing } from "@/lib/account/listings";
import { listingActions, questionsToAnswer, stateBadge } from "@/lib/account/listing-state";
import { getManageCopy } from "@/lib/account/manage-copy";
import { resetBetterAuthForTest, setOtpSenderForTest } from "@/lib/auth/better-auth";
import { closeAllPools } from "@/lib/db/pool";
import { loadFeaturedListing, loadPublishedListing, postgresListingSource } from "@/lib/listings/loader";
import { handleMiraQuickPost } from "@/lib/mira/quick-handler";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { recompilePropertyDossiers } from "@/lib/questions/dossier-builder";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import { sha256Hex } from "@/lib/security/verify";
import { computeBundleSha256, contentTypeForAssetPath, MemoryStorageDriver, type TourBundleManifest } from "@/lib/storage";
import { handleMediaRequest } from "@/lib/storage/media-handler";
import { middleware } from "@/middleware";
import { createPgTurnStore } from "@/lib/turn/store";
import { loadMigrationFiles, runMigrations } from "../scripts/migrate.mjs";

(globalThis as unknown as { React: typeof React }).React = React;
const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => requestHeaders.current }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
}));

const PG_BINS = [
  process.env.PG17_BIN,
  process.env.PG_BIN,
  "/opt/homebrew/opt/postgresql@17/bin",
  "/usr/local/opt/postgresql@17/bin",
  "/usr/lib/postgresql/17/bin",
].filter((d): d is string => Boolean(d));
const pgBin = (name: string) => PG_BINS.map((d) => path.join(d, name)).find((p) => existsSync(p)) ?? null;
const PG_AVAILABLE = ["initdb", "pg_ctl", "psql", "pg_dump"].every(pgBin);
if (!PG_AVAILABLE) {
  if (process.env.CI || process.env.MIRASA_REQUIRE_PG17 === "1") {
    throw new Error("PostgreSQL 17 binaries are required for the E4 visibility gates.");
  }
  console.warn("[e4-visibility-selfserve] PostgreSQL 17 not found; skipping.");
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

const SRC = path.resolve(__dirname, "../src");
const MIGRATIONS = path.resolve(__dirname, "../database/migrations");
const E4 = "020_visibility_catalog.sql";
const silent = { log: () => undefined };
const ORIGIN = "http://127.0.0.1:3110";
const PEPPER = "e4-test-identity-pepper-0123456789";
const BUCKET = "e4-public";
const NOT_FOUND = { code: "MR010", message: "not_found" };
const conflict = (message: string) => ({ code: "MR011", message });
const rejected = (message: string) => ({ code: "MR012", message });

/** A tour with two photographs. */
function makeBundle(listingKey: string, variant: string) {
  const buffers = new Map<string, Buffer>(
    ["godot/index.html", "godot/index.js", "godot/index.wasm", "godot/index.pck", "godot/blueprint.png", "poster.jpg", "og.jpg"]
      .map((p) => [p, Buffer.from(`${p} ${variant}`)]));
  const photoIds = [1, 2].map((n) => {
    const body = Buffer.from(`photo ${n} ${variant}`);
    buffers.set(`godot/photos/${sha256Hex(body)}.jpg`, body);
    return sha256Hex(body);
  });
  const file = (p: string) => ({ sha256: sha256Hex(buffers.get(p)!), bytes: buffers.get(p)!.byteLength });
  const manifest: TourBundleManifest = {
    schema: "mirasa.tour-bundle/1", listing_key: listingKey, site_id: "vn-hn-e4",
    engine: { name: "godot", version: "4.7.2" }, bridge_protocol: "mirasa.tour/1", source_commit: "49a3d09",
    created_at: "2026-12-21T09:00:00+07:00", initial_bytes: 100,
    plan: { status: "verified", source: { title: "Published sheet", stack: "CH07", checked_at: "2026-12-21" } },
    views: [{ id: "living", index: 0, label: { vi: "Phòng khách", en: "Living room" } }],
    photos: photoIds.map((id, i) => ({
      id, order: i + 1, path: `godot/photos/${id}.jpg`, ...file(`godot/photos/${id}.jpg`), width: 1600, height: 1200,
      label: { vi: "Phòng khách", en: "Living room" }, view_id: "living", sanitized: true, exif_stripped: true,
    })),
    poster: { path: "poster.jpg", ...file("poster.jpg"), width: 1280, height: 720 },
    og_image: { path: "og.jpg", ...file("og.jpg"), width: 1200, height: 630 },
    files: [...buffers.keys()].sort().map((p) => ({ path: p, ...file(p), content_type: contentTypeForAssetPath(p) })),
  };
  return { manifest, sha: computeBundleSha256(manifest), photoIds, buffers };
}

// ---------------------------------------------------------------------------
// Gate 5 needs no database
// ---------------------------------------------------------------------------
describe("E4 gate 5: the public listing page cannot know who is asking", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = path.join(dir, name);
      return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(name) ? [p] : [];
    });
  const resolveModule = (from: string, spec: string): string | null => {
    const base = spec.startsWith("@/") ? path.join(SRC, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
    if (!base) return null;
    const hit = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]
      .find((p) => existsSync(p) && statSync(p).isFile());
    if (!hit) throw new Error(`cannot resolve ${spec} from ${from}`);
    return /\.tsx?$/.test(hit) ? hit : null;
  };
  /** What a module loads at run time, and whether its code names the ops role or its URL. */
  const analyse = (file: string, text = readFileSync(file, "utf8")) => {
    const imports: string[] = [];
    let ops = false;
    const visit = (node: ts.Node) => {
      const typeOnly = (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) || (ts.isExportDeclaration(node) && node.isTypeOnly);
      if (typeOnly || ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return;
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        imports.push((node.moduleSpecifier as ts.StringLiteral).text);
      }
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require")) {
        const [arg] = node.arguments;
        if (!arg || !ts.isStringLiteralLike(arg)) throw new Error(`${file}: a dynamic import must name its module`);
        imports.push(arg.text);
      }
      if (ts.isStringLiteralLike(node) && node.text === "ops") ops = true;
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === "OPS_DATABASE_URL") ops = true;
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
    return { imports, ops };
  };
  /** Every module reachable from the roots, with the file that first led to it. */
  const reach = (roots: string[]) => {
    const seen = new Map<string, string | null>(roots.map((r) => [r, null]));
    const offenders: string[] = [];
    for (const [file] of seen) {
      const { imports, ops } = analyse(file);
      if (ops && file !== path.join(SRC, "lib/db/pool.ts")) {
        let chain = "";
        for (let f: string | null = file; f; f = seen.get(f) ?? null) chain += `${chain && " <- "}${path.relative(SRC, f)}`;
        offenders.push(chain);
      }
      for (const spec of imports) {
        const next = resolveModule(file, spec);
        if (next && !seen.has(next)) seen.set(next, file);
      }
    }
    return { seen, offenders };
  };

  /** Reasons a module could read a session: what it is, or what it names. */
  const readsSession = (file: string, text = readFileSync(file, "utf8")): string[] => {
    const name = path.relative(SRC, file);
    const found: string[] = [];
    if (/^lib\/auth\//.test(name) || name === "app/api/account/_lib/session.ts") found.push(name);
    const { imports } = analyse(file, text);
    if (imports.some((i) => i === "better-auth" || i.startsWith("better-auth/"))) found.push("better-auth");
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && (node.moduleSpecifier as ts.StringLiteral).text === "next/headers") {
        const named = node.importClause?.namedBindings;
        if (!named || !ts.isNamedImports(named)) found.push("next/headers *");
        else for (const e of named.elements) found.push(`next/headers ${(e.propertyName ?? e.name).text}`);
      }
      if (ts.isStringLiteralLike(node) && /session_token|^(set-)?cookie$|^authorization$/i.test(node.text)) found.push(`"${node.text}"`);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
    return found;
  };
  const tree = files(path.join(SRC, "app/p"));

  it("imports no session helper, no cookie reader and no request headers, directly or indirectly", () => {
    const { seen } = reach(tree);
    for (const must of ["app/p/[slug]/page.tsx", "lib/listings/loader.ts", "lib/listings/projection.ts", "components/listing/OwnerBar.tsx"]) {
      expect(seen.has(path.join(SRC, must)), must).toBe(true);
    }
    expect([...seen.keys()].flatMap((f) => readsSession(f).map((r) => `${path.relative(SRC, f)}: ${r}`))).toEqual([]);
  });

  it("the gate in front of it does not either", () => {
    // It strips cookies on the tours host, so the middleware itself names them.
    const { seen } = reach([path.join(SRC, "lib/listings/slug-gate.ts")]);
    // `verify.ts` also holds the bearer check for service secrets; the gate takes only the client IP helper from it.
    expect([...seen.keys()].flatMap((f) => readsSession(f).map((r) => `${path.relative(SRC, f)}: ${r}`))).toEqual(['lib/security/verify.ts: "authorization"']);
    expect(readFileSync(path.join(SRC, "lib/listings/slug-gate.ts"), "utf8")).not.toMatch(/cookie|authorization|bearer/i);
  });

  it("the check sees what it looks for", () => {
    const account = reach([path.join(SRC, "app/account/page.tsx")]);
    expect([...account.seen.keys()].flatMap((f) => readsSession(f))).toEqual(expect.arrayContaining(["app/api/account/_lib/session.ts", "lib/auth/better-auth.ts", "next/headers headers"]));
    for (const text of [`import { cookies } from "next/headers";`, `import * as h from "next/headers";`, `const a = req.headers.get("cookie");`]) {
      expect(readsSession("x.tsx", text), text).toHaveLength(1);
    }
  });
});

describe("listing management rules", () => {
  const base = { lifecycle: "active" as const, transaction_type: "lease" as const, expired: false, owner_paused: false, is_lister: true, is_agent: false, is_owner: false };

  it("offers each role only what the database would accept", () => {
    expect(listingActions(base)).toEqual(["under_offer", "pause", "rented", "renew", "archive"]);
    expect(listingActions({ ...base, transaction_type: "sale", lifecycle: "under_offer" })).toEqual(["available", "pause", "sold", "renew", "archive"]);
    expect(listingActions({ ...base, lifecycle: "draft" })).toEqual(["publish", "archive"]);
    expect(listingActions({ ...base, lifecycle: "paused", owner_paused: true })).toEqual(["renew", "archive"]);
    expect(listingActions({ ...base, lifecycle: "paused", expired: true })).toEqual(["renew", "archive"]);
    expect(listingActions({ ...base, is_lister: false, is_agent: true })).toEqual(["pause"]);
    expect(listingActions({ ...base, is_lister: false, is_owner: true, lifecycle: "paused", owner_paused: true })).toEqual(["release_hold", "archive"]);
    expect(listingActions({ ...base, is_lister: false })).toEqual([]);
  });

  it("never calls a page live that a visitor cannot open", () => {
    const copy = getManageCopy("vi");
    const live = { lifecycle: "active" as const, visibility: "public" as const, expired: false, reachable: true };
    expect(stateBadge(live, copy).label).toBe("Đang hiển thị");
    for (const l of [{ ...live, reachable: false }, { ...live, visibility: "private" as const, reachable: false }, { ...live, visibility: "unlisted" as const }, { ...live, expired: true, reachable: false }]) {
      expect(stateBadge(l, copy).label).not.toBe("Đang hiển thị");
    }
  });

  it("sends only the terms that changed", () => {
    const l = { list_price: 15_000_000, facts: {
      deposit_months: { state: "confirmed", value: 2 }, advance_payment_months: { state: "excluded", value: null },
      taxes_and_fees_included: { state: "excluded", value: false }, fee_responsibility_note: { state: "confirmed", value: { vi: "Khách trả phí", en: "Khách trả phí" } },
    } } as Pick<ManagedListing, "facts" | "list_price">;
    const before = termValues(l);
    expect(before).toMatchObject({ price: "15000000", deposit: "2", advance: "0", fees: "out", noteVi: "Khách trả phí", noteEn: "", pets: "" });
    expect(termsPatch(before, before)).toEqual({});
    expect(termsPatch(before, { ...before, price: "16.000.000", deposit: "", fees: "in", noteEn: "Tenant pays" })).toEqual({
      list_price: 16_000_000, deposit_months: null, taxes_and_fees_included: true, fee_responsibility_note: { vi: "Khách trả phí", en: "Tenant pays" },
    });
    expect(termsPatch(before, { ...before, price: "16 triệu" })).toEqual({ invalid: "invalid_money_vnd" });
    expect(termsPatch(before, { ...before, deposit: "1,5" })).toEqual({ invalid: "invalid_months" });
  });

  it("has every string in both languages", () => {
    const keys = (o: object, p = ""): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? keys(v, `${p}${k}.`) : [`${p}${k}`]));
    const [vi_, en] = [getManageCopy("vi"), getManageCopy("en")];
    expect(keys(vi_).sort()).toEqual(keys(en).sort());
    for (const text of [JSON.stringify(vi_), JSON.stringify(en)]) expect(text).not.toMatch(/""|·|→/);
  });
});

describe.skipIf(!PG_AVAILABLE)("E4 visibility and self-serve on real PG17", () => {
  const saved = { ...process.env };
  const storage = new MemoryStorageDriver();
  let rootDir = "";
  let dataDir = "";
  let port = 0;
  let url: (user: string, db?: string) => string;
  const pools: Pool[] = [];
  let db: Pool; // superuser
  let app: Pool;
  let ops: Pool;
  let ipSeq = 1;
  let before020: string[] = [];

  interface Person { email: string; cookie: string; token: string; accountId: string; userId: string }
  let owner: Person;
  let broker: Person;
  let agent: Person;
  let viewer: Person;
  let visitor: Person;

  const pool = (user: string, name = "mirasa", max = 8) => {
    const p = new Pool({ connectionString: url(user, name), max });
    pools.push(p);
    return p;
  };
  const migrate = (name: string, dir = MIGRATIONS) => runMigrations({ databaseUrl: url("mirasa_migrate", name), dir, logger: silent });
  const one = async <T extends object>(sql: string, params: unknown[] = [], p: Pool | PoolClient = db) => (await p.query<T>(sql, params)).rows[0]!;

  /** Real email OTP sign-in and sign-up through the public routes. */
  async function signUp(name: string): Promise<Person> {
    const email = `${name}-${randomUUID().slice(0, 8)}@example.com`;
    let otp = "";
    setOtpSenderForTest(async (p) => { otp = p.otp; });
    const headers = { Origin: ORIGIN, "Content-Type": "application/json", "x-forwarded-for": `198.51.100.${ipSeq++}` };
    const post = (route: string, body: unknown) =>
      authPost(new Request(`${ORIGIN}/api/auth/${route}`, { method: "POST", headers, body: JSON.stringify(body) }));
    expect((await post("email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(200);
    const res = await post("sign-in/email-otp", { email, otp });
    expect(res.status).toBe(200);
    const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const signup = await handleCompleteSignupPost(
      new Request(`${ORIGIN}/api/account/complete-signup`, {
        method: "POST", headers: { origin: ORIGIN, cookie, "x-forwarded-for": `203.0.113.${ipSeq++}` }, body: JSON.stringify({ locale: "vi" }),
      }),
      { rateLimitExecutor: createInMemoryRateLimitExecutor(), rateLimitSecret: PEPPER },
    );
    expect(await signup.json()).toMatchObject({ ok: true });
    const session = await resolveAuthSessionFromHeaders(new Headers({ cookie }));
    const account = await one<{ id: string }>(`SELECT id FROM public.accounts WHERE auth_user_id = $1`, [session!.userId]);
    return { email, cookie, token: session!.sessionToken, userId: session!.userId, accountId: account.id };
  }

  const dump = (name: string) =>
    execFileSync(pgBin("pg_dump")!, ["-h", "127.0.0.1", "-p", String(port), "-U", "mirasa_super", "-s", name], { maxBuffer: 64 << 20 })
      .toString().split("\n").filter((l) => !l.startsWith("\\")).join("\n");


  /** A published listing as it was before E3: the pilot, with an owner who is its lister. */
  async function legacyListing(p: Pool, slug: string, visibility: "public" | "unlisted" | "public-no-tour"): Promise<string> {
    const account = (await one<{ id: string }>(`INSERT INTO public.accounts (email, status, lister_kind) VALUES ($1, 'verified', 'owner') RETURNING id`, [`${slug}@example.com`], p)).id;
    const id = (await one<{ id: string }>(
      `INSERT INTO public.listings (slug, owner_account_id, site_id, status, title, property_type, noindex, list_price)
       VALUES ($1, $2, 'vn-hn-e4', 'draft', 'Căn hộ cũ', 'ResidentialLease', false, 12000000) RETURNING id`, [slug, account], p)).id;
    const b = makeBundle(id, slug);
    const c = await p.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT * FROM public.bundle_promotion_reserve($1, $2, NULL, $1, 'e4', NULL)`, [b.sha, id]);
      await c.query(`SELECT * FROM public.property_bundle_publish($1, $2, $1, $3, $1, now())`, [b.sha, id, JSON.stringify(b.manifest)]);
      const property = (await one<{ property_id: string }>(`SELECT property_id FROM public.listings WHERE id = $1`, [id], c)).property_id;
      await recompilePropertyDossiers(c, { propertyId: property, listingId: id, now: new Date(), buildMediaAndTour: buildDossierMediaAndTour });
      if (visibility === "unlisted") await c.query(`UPDATE public.listings SET visibility = 'unlisted' WHERE id = $1`, [id]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    return id;
  }

  beforeAll(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-e4-"));
    dataDir = path.join(rootDir, "pgdata");
    const sock = path.join(rootDir, "sock");
    mkdirSync(sock, { mode: 0o700 });
    port = await freePort();
    execFileSync(pgBin("initdb")!, ["-D", dataDir, "-U", "mirasa_super", "--encoding=UTF8", "--locale=C", "--auth=trust"], { stdio: "pipe" });
    writeFileSync(
      path.join(dataDir, "postgresql.auto.conf"),
      [`listen_addresses = '127.0.0.1'`, `port = ${port}`, `unix_socket_directories = '${sock}'`, "max_connections = 60", "fsync = off", "synchronous_commit = off", "full_page_writes = off"].join("\n") + "\n",
    );
    execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-l", path.join(rootDir, "pg.log"), "-w", "start"], { stdio: "pipe" });
    const psql = (name: string, sql: string) =>
      execFileSync(pgBin("psql")!, ["-h", "127.0.0.1", "-p", String(port), "-U", "mirasa_super", "-d", name, "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: "pipe" });
    url = (user, name = "mirasa") => `postgresql://${user}@127.0.0.1:${port}/${name}`;
    psql("postgres", `CREATE ROLE mirasa_owner NOLOGIN; CREATE ROLE mirasa_migrate LOGIN IN ROLE mirasa_owner;
      CREATE ROLE mirasa_app LOGIN; CREATE ROLE mirasa_ops LOGIN; CREATE ROLE mirasa_auth LOGIN;`);
    for (const name of ["mirasa", "mirasa_clean"]) {
      psql("postgres", `CREATE DATABASE ${name} OWNER mirasa_owner`);
      psql(name, "CREATE EXTENSION pgcrypto; CREATE EXTENSION citext; REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO mirasa_owner;");
    }


    // Production before E4: 001..018 and 021, with a public and an unlisted page.
    const before = path.join(rootDir, "migrations-018");
    mkdirSync(before);
    const all = loadMigrationFiles(MIGRATIONS);
    expect(all.map((f) => f.version)).toEqual(expect.arrayContaining(["018_session_rpcs.sql", E4, "021_retention.sql"]));
    for (const f of all) if (f.version !== E4) copyFileSync(f.fullPath, path.join(before, f.version));
    expect(await migrate("mirasa", before)).toMatchObject({ newlyApplied: all.length - 1 });
    db = pool("mirasa_super");
    await legacyListing(db, "legacy-public", "public");
    await legacyListing(db, "legacy-unlisted", "unlisted");
    before020 = (await db.query<{ slug: string }>(`SELECT slug FROM public.public_listings_view ORDER BY slug`)).rows.map((r) => r.slug);
    expect(await migrate("mirasa")).toEqual({ newlyApplied: 1, skipped: all.length - 1, total: all.length });

    app = pool("mirasa_app");
    ops = pool("mirasa_ops");
    Object.assign(process.env, {
      MIRASA_ENV: "development", BETTER_AUTH_SECRET: "e4-e2e-better-auth-secret-32chars-min", MIRASA_PILOT_OWNER_ONLY: "0",
      DATABASE_URL: url("mirasa_app"), AUTH_DATABASE_URL: url("mirasa_auth"), IDENTITY_PEPPER: PEPPER, APP_ORIGIN: ORIGIN, BETTER_AUTH_URL: ORIGIN,
      // Public code that reaches for the ops pool fails here.
      OPS_DATABASE_URL: url("mirasa_ops_must_not_be_used"),
    });
    for (const key of ["TURNSTILE_SECRET_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "RESEND_API_KEY", "MIRASA_FIXTURE_MODE"]) delete process.env[key];
    resetBetterAuthForTest();
    owner = await signUp("owner");
    broker = await signUp("broker");
    agent = await signUp("agent");
    viewer = await signUp("viewer");
    visitor = await signUp("visitor");
  }, 180_000);

  afterAll(async () => {
    setOtpSenderForTest(null);
    resetBetterAuthForTest();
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
  // A published home, and the ways people reach it
  // -------------------------------------------------------------------------
  interface Home { property: string; sale: string; saleSlug: string; lease: string; leaseSlug: string; bundle: ReturnType<typeof makeBundle> }
  /** `owner` owns a home and sells it; `broker` is their agent and runs a public lease on it. */
  async function home(precision: "exact" | "floor_band" | "hidden" = "floor_band"): Promise<Home> {
    const property = randomUUID();
    const sale = randomUUID();
    const tag = `e4-${sale.slice(0, 8)}`;
    const site = await one<{ site_id: string }>(`SELECT p.site_id FROM public.properties p JOIN public.listings l ON l.property_id = p.id WHERE l.slug = 'legacy-public'`);
    await db.query(`INSERT INTO public.properties (id, site_id, unit_precision, created_by_account_id) VALUES ($1, $2, $3, $4)`, [property, site.site_id, precision, owner.accountId]);
    await db.query(`INSERT INTO public.property_private (property_id, unit_number, unparsed_address, stack) VALUES ($1, 'T-0907', '12 Private Street', 'CH07')`, [property]);
    await db.query(
      `INSERT INTO public.listings (id, property_id, slug, owner_account_id, site_id, title, property_type, unit_precision, lifecycle, latitude, longitude)
       VALUES ($1, $2, $3, $4, 'vn-hn-e4', 'Bán căn hộ', 'Residential', $5, 'draft', 20.99, 105.94)`, [sale, property, tag, owner.accountId, precision]);
    await ops.query(`SELECT public.property_owner_confirm($1, $2, 'e4-operator', 'checked the title deed')`, [property, owner.accountId]);
    const fact = (key: string, entry: object) => ops.query(`SELECT 1 FROM public.fact_record($1, $2, $3, NULL, now())`, [sale, key, JSON.stringify({ state: "confirmed", provenance: "verified_plan", ...entry })]);
    await fact("living_area", { value: 62, units: "SquareMeters" });
    await fact("bedrooms_total", { value: 2 });
    await fact("unit_number", { value: "T-0907" });
    await fact("floor_level", { value: 9 });
    await fact("floor_band", { value: "low" });
    await fact("building_name", { value: "Zurich 3" });
    await fact("subdivision_name", { value: "Vinhomes Ocean Park" });
    await fact("district", { value: "Gia Lâm" });
    await fact("city", { value: "Hà Nội" });
    await fact("list_price", { value: 4_000_000_000, currency: "VND", frequency: "OneTime", provenance: "owner_intake" });
    const b = makeBundle(sale, tag);
    const c = await ops.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT * FROM public.bundle_promotion_reserve($1, $2, NULL, $1, 'e4', NULL)`, [b.sha, sale]);
      await c.query(`SELECT * FROM public.property_bundle_publish($1, $2, $1, $3, $1, now())`, [b.sha, sale, JSON.stringify(b.manifest)]);
      await recompilePropertyDossiers(c, { propertyId: property, listingId: sale, now: new Date(), buildMediaAndTour: buildDossierMediaAndTour });
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK");
      throw error;
    } finally {
      c.release();
    }
    for (const [p, bytes] of b.buffers) await storage.putObject({ bucket: BUCKET, key: `public/tours/${property}/${b.sha}/${p}`, body: bytes, contentType: contentTypeForAssetPath(p) });
    await join(owner, { property }, "authorized_agent", broker);
    const created = await one<{ listing_id: string; slug: string }>(
      `SELECT * FROM public.listing_create_from_property($1, $2, 'lease', 'Căn hộ hai phòng ngủ', 15000000, false)`, [broker.token, property], app);
    const lease = created.listing_id;
    expect(await act(broker, lease, { action: "transition", to: "active" })).toMatchObject({ status: 200 });
    expect(await act(broker, lease, { action: "visibility", visibility: "public" })).toMatchObject({ status: 200, body: { link_replaced: false } });
    return { property, sale, saleSlug: tag, lease, leaseSlug: created.slug, bundle: b };
  }
  async function join(by: Person, scope: { property?: string; listing?: string }, role: string, who: Person) {
    const i = await one<{ invite_token: string }>(`SELECT * FROM public.property_member_invite($1, $2, $3, $4, $5, false, NULL)`,
      [by.token, scope.property ?? null, scope.listing ?? null, role, who.email], app);
    await app.query(`SELECT * FROM public.property_member_accept($1, $2)`, [who.token, i.invite_token]);
  }

  interface Row { slug: string; short_id: string; lifecycle: string; visibility: string; noindex: boolean; revision: number; dossier_version: number; expires_at: Date | null; asset_route_key: string; title: string; current_bundle_id: string; slug_was_public: boolean }
  const row = (id: string) => one<Row>(`SELECT * FROM public.listings WHERE id = $1`, [id]);

  /** One request to `POST /api/account/listings/<shortId>`, with the browser's cookie. */
  const command = async (who: Person | null, shortId: string, body: object, origin: string | null = ORIGIN) => {
    const res = await commandPost(
      new Request(`${ORIGIN}/api/account/listings/${shortId}`, {
        method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}), ...(who ? { cookie: who.cookie } : {}) }, body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ shortId }) });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    return { status: res.status, body: (await res.json()) as { ok: boolean; error?: string; slug?: string; short_id?: string; revision?: number; expires_at?: string; link_replaced?: boolean } };
  };
  /** The same, from the listing's current state. */
  const act = async (who: Person | null, id: string, body: object) => {
    const l = await row(id);
    const versioned = (body as { action: string }).action !== "relist";
    return command(who, l.short_id, versioned ? { revision: l.revision, ...body } : body);
  };

  let visitorIp = 0;
  /** What a browser gets from the middleware. A page that Next renders has no body here. */
  const visit = (pathAndQuery: string, headers: Record<string, string> = {}) =>
    Promise.resolve(middleware(new NextRequest(new URL(`${ORIGIN}${pathAndQuery}`), {
      headers: { host: new URL(ORIGIN).host, "x-forwarded-for": `198.51.${100 + ((visitorIp += 1) >> 8)}.${visitorIp & 255}`, ...headers } })));
  const answer = async (res: Response) => ({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
  const media = async (key: string, sha: string, file = "poster.jpg") =>
    handleMediaRequest(new Request(`https://m.test/api/media/tours/${key}/${sha}/${file}`), ["tours", key, sha, ...file.split("/")], { storage, publicBucket: BUCKET });

  type Page<P> = (props: { params: Promise<P>; searchParams: Promise<Record<string, string>> }) => Promise<React.ReactNode>;
  const render = async <P,>(page: Page<P>, params: P, who: Person | null, sp: Record<string, string> = {}) => {
    requestHeaders.current = new Headers(who ? { cookie: who.cookie } : {});
    return page({ params: Promise.resolve(params), searchParams: Promise.resolve(sp) }).then((el) => renderToStaticMarkup(el), (e: Error) => e.message);
  };
  const manage = async (who: Person, id: string) =>
    (await one<{ l: ManagedListing }>(`SELECT public.account_get_listing_manage($1, $2) AS l`, [who.token, (await row(id)).short_id], app)).l;
  const catalog = async () => (await app.query<{ slug: string; id: string }>(`SELECT * FROM public.catalog_listings_v`)).rows;
  const sitemap = async () => (await buildSitemap(postgresListingSource, ORIGIN)).map((e) => e.url);
  const live = async (slug: string) =>
    (await app.query<Record<string, unknown> & { dossier_body: ListingDossierV1 }>(`SELECT * FROM public.public_listings_view WHERE slug = $1`, [slug])).rows[0];
  async function question(slug: string, field: string | null, text = "Hỏi?"): Promise<string> {
    return (await one<{ question_id: string }>(`SELECT * FROM public.question_create_or_join($1,NULL,$2,NULL,$3,$3,$4,'vi',NULL,NULL,NULL)`,
      [slug, randomUUID(), `${text} ${randomUUID().slice(0, 4)}`, field], app)).question_id;
  }

  // -------------------------------------------------------------------------
  // Gate 1: install and upgrade
  // -------------------------------------------------------------------------
  it("gate 1: a clean install and an upgrade end in the same schema, and a second run changes nothing", async () => {
    const total = loadMigrationFiles(MIGRATIONS).length;
    expect(await migrate("mirasa_clean")).toEqual({ newlyApplied: total, skipped: 0, total });
    for (const name of ["mirasa", "mirasa_clean"]) expect(await migrate(name)).toEqual({ newlyApplied: 0, skipped: total, total });
    expect(dump("mirasa") === dump("mirasa_clean")).toBe(true);
  }, 120_000);

  it("gate 1: the upgrade keeps every page, gives none an expiry, and knows which addresses were public", async () => {
    expect(before020).toEqual(["legacy-public", "legacy-unlisted"]);
    expect((await db.query(`SELECT slug FROM public.public_listings_view WHERE slug LIKE 'legacy-%' ORDER BY slug`)).rows.map((r) => r.slug)).toEqual(before020);
    expect((await db.query(`SELECT slug, expires_at, noindex FROM public.listings WHERE slug LIKE 'legacy-%' ORDER BY slug`)).rows).toEqual([
      { slug: "legacy-public", expires_at: null, noindex: false }, { slug: "legacy-unlisted", expires_at: null, noindex: true }]);
    // The unlisted one was public a moment earlier; nothing before 020 recorded that.
    expect((await db.query(`SELECT slug, slug_was_public AS was FROM public.listings WHERE slug LIKE 'legacy-%' ORDER BY slug`)).rows).toEqual([
      { slug: "legacy-public", was: true }, { slug: "legacy-unlisted", was: false }]);
    expect((await catalog()).map((r) => r.slug)).toContain("legacy-public");
    expect((await catalog()).map((r) => r.slug)).not.toContain("legacy-unlisted");
  });

  it("gate 1: refuses to run when a page that is public now would disappear", async () => {
    execFileSync(pgBin("psql")!, ["-h", "127.0.0.1", "-p", String(port), "-U", "mirasa_super", "-d", "postgres", "-c", "CREATE DATABASE mirasa_broken OWNER mirasa_owner"], { stdio: "pipe" });
    const broken = pool("mirasa_super", "mirasa_broken", 2);
    await broken.query("CREATE EXTENSION pgcrypto; CREATE EXTENSION citext; REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO mirasa_owner;");
    await migrate("mirasa_broken", path.join(rootDir, "migrations-018"));
    const id = await legacyListing(broken, "legacy-broken", "public");
    await broken.query(`ALTER TABLE public.tour_bundles DISABLE TRIGGER USER; UPDATE public.tour_bundles SET withdrawn_at = now() WHERE listing_id = '${id}'; ALTER TABLE public.tour_bundles ENABLE TRIGGER USER`);
    await expect(migrate("mirasa_broken")).rejects.toThrow(/1 public pages would disappear/);
    expect((await broken.query(`SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = 'public.listings'::regclass AND attname = 'expires_at'`)).rows).toEqual([{ n: 0 }]);
  }, 120_000);

  it("gate 1: mirasa_app reads pages through the views and functions only, and noindex cannot drift", async () => {
    for (const table of ["tour_bundles", "listing_media", "listing_faq", "listings", "listing_dossiers", "properties", "listing_facts", "short_id_claims"]) {
      await expect(app.query(`SELECT 1 FROM public.${table} LIMIT 1`), table).rejects.toMatchObject({ code: "42501" });
    }
    for (const call of ["listing__state(gen_random_uuid())", "listing__by_short_id(gen_random_uuid(), 'x')", "listing__fresh_slug(gen_random_uuid(), 'exact')", "listing__editable_fields()", "listing__next_expiry()"]) {
      await expect(app.query(`SELECT public.${call}`), call).rejects.toMatchObject({ code: "42501" });
      await expect(ops.query(`SELECT public.${call}`), call).rejects.toMatchObject({ code: "42501" });
    }
    await expect(ops.query(`SELECT public.account_get_listing_manage('x', 'y')`)).rejects.toMatchObject({ code: "42501" });
    // Whatever a writer says about noindex, the column follows visibility.
    const id = (await one<{ id: string }>(`SELECT id FROM public.listings WHERE slug = 'legacy-unlisted'`)).id;
    await db.query(`UPDATE public.listings SET noindex = false WHERE id = $1`, [id]);
    expect(await row(id)).toMatchObject({ visibility: "unlisted", noindex: true });
    await expect(db.query(`ALTER TABLE public.listings DISABLE TRIGGER listings_sync_visibility; UPDATE public.listings SET noindex = false WHERE id = '${id}'`)).rejects.toMatchObject({ code: "23514" });
    expect((await one<{ e: string }>(`SELECT tgenabled AS e FROM pg_trigger WHERE tgname = 'listings_sync_visibility'`)).e).toBe("O");
  });

  // -------------------------------------------------------------------------
  // Gate 2: no existence oracle
  // -------------------------------------------------------------------------
  it("gate 2: every address without a page answers with the same bytes, headers included", async () => {
    const closed: Array<[string, string]> = [["never existed", "can-ho-2pn-khong-co-0000000000"], ["reserved", "admin"], ["malformed", "UPPER_case"]];
    const add = async (label: string, change: (h: Home) => Promise<unknown>) => {
      const h = await home();
      expect((await visit(`/p/${h.leaseSlug}`)).status, label).toBe(200);
      await change(h);
      closed.push([label, h.leaseSlug]);
      return h;
    };
    const ok = async (p: ReturnType<typeof act>) => expect(await p).toMatchObject({ status: 200 });
    await add("private", (h) => ok(act(broker, h.lease, { action: "visibility", visibility: "private" })));
    await add("paused", (h) => ok(act(broker, h.lease, { action: "transition", to: "paused" })));
    await add("rented", (h) => ok(act(broker, h.lease, { action: "transition", to: "rented" })));
    await add("archived", (h) => ok(act(broker, h.lease, { action: "transition", to: "archived" })));
    const lapsed = await add("expired by date", (h) => db.query(`UPDATE public.listings SET expires_at = now() - interval '1 second' WHERE id = $1`, [h.lease]));
    await add("expired by state", (h) => db.query(`UPDATE public.listings SET lifecycle = 'expired' WHERE id = $1`, [h.lease]));
    await add("lister without authority", (h) => db.query(`UPDATE public.property_members SET status = 'revoked', revoked_at = now() WHERE property_id = $1 AND account_id = $2`, [h.property, broker.accountId]));
    const sold = await home();
    await ok(act(owner, sold.sale, { action: "transition", to: "sold", confirm: true }));
    closed.push(["sold", sold.saleSlug], ["closed because the home was sold", sold.leaseSlug]);

    for (const lang of ["", "?lang=en"]) {
      const expected = await answer(await visit(`/p/khong-ton-tai${lang}`));
      expect(expected).toMatchObject({ status: 404, headers: { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow", "content-type": "text/html; charset=utf-8" } });
      expect(expected.headers).not.toHaveProperty("set-cookie");
      expect(expected.body).toContain('<meta name="robots" content="noindex, nofollow">');
      for (const [label, slug] of closed) {
        expect(await answer(await visit(`/p/${slug}${lang}`)), label).toEqual(expected);
        // Nor does being signed in, even as the lister, change the public address.
        expect(await answer(await visit(`/p/${slug}${lang}`, { cookie: broker.cookie })), label).toEqual(expected);
      }
      for (const [label, slug] of closed) {
        if (/^[0-9a-hjkmnp-tv-z]{10}$/.test(slug.slice(-10))) expect(await answer(await visit(`/p/nha-${slug.slice(-10)}${lang}`)), `alias of ${label}`).toEqual(expected);
      }
    }
    // The page itself agrees with the middleware, and so do the photographs.
    for (const [label, slug] of closed) expect(await render(ListingPage as Page<{ slug: string }>, { slug }, broker), label).toBe("NOT_FOUND");
    expect((await media((await row(lapsed.lease)).asset_route_key, lapsed.bundle.sha)).status).toBe(404);
    for (const slug of closed.map(([, s]) => s)) expect((await catalog()).map((r) => r.slug)).not.toContain(slug);
    expect((await visit("/p/khong-ton-tai", {})).headers.get("x-middleware-next")).toBeNull();
  }, 120_000);

  it("gate 2: a private listing has no public media route, and the same answer as no listing", async () => {
    const h = await home();
    const key = (await row(h.lease)).asset_route_key;
    const open = await media(key, h.bundle.sha);
    expect([open.status, open.headers.get("cache-control"), open.headers.get("x-robots-tag")]).toEqual([200, "private, no-store", "noindex, nofollow"]);
    await act(broker, h.lease, { action: "visibility", visibility: "private" });
    const missing = await answer(await media(randomUUID(), h.bundle.sha));
    for (const file of ["poster.jpg", "og.jpg", "godot/index.html", `godot/photos/${h.bundle.photoIds[0]}.jpg`]) {
      expect(await answer(await media(key, h.bundle.sha, file)), file).toEqual(missing);
    }
    expect(missing).toMatchObject({ status: 404, headers: { "cache-control": "private, no-store" } });
    // The sale of the same home, with the same files, is still public under its own key.
    expect((await media((await row(h.sale)).asset_route_key, h.bundle.sha)).status).toBe(200);
  }, 60_000);

  // -------------------------------------------------------------------------
  // Gate 3: unlisted
  // -------------------------------------------------------------------------
  it("gate 3: public and unlisted pages carry the documented headers and metadata", async () => {
    const h = await home();
    const open = await visit(`/p/${h.leaseSlug}`);
    expect([open.status, open.headers.get("cache-control"), open.headers.get("x-robots-tag"), open.headers.get("referrer-policy")]).toEqual([200, "no-store", null, "strict-origin-when-cross-origin"]);
    const publicHtml = await render(ListingPage as Page<{ slug: string }>, { slug: h.leaseSlug }, null);
    expect(publicHtml).toContain('type="application/ld+json"');
    const props = (slug: string) => ({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) });
    expect(await listingMetadata(props(h.leaseSlug))).toMatchObject({ robots: { index: true, follow: true }, openGraph: { url: `${ORIGIN}/p/${h.leaseSlug}` } });
    expect((await catalog()).map((r) => r.slug)).toContain(h.leaseSlug);
    expect(await sitemap()).toContain(`${ORIGIN}/p/${h.leaseSlug}`);

    const { body } = await act(broker, h.lease, { action: "visibility", visibility: "unlisted" });
    const slug = body.slug!;
    const res = await visit(`/p/${slug}`);
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject({ "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow", "referrer-policy": "no-referrer" });
    expect(res.headers.get("set-cookie")).toBeNull();
    const html = await render(ListingPage as Page<{ slug: string }>, { slug }, null);
    expect(html).toContain('data-testid="price-block"');
    expect(html).not.toContain("ld+json");
    expect(html).not.toContain("schema.org");
    const meta = await listingMetadata(props(slug));
    expect(meta).toMatchObject({ robots: { index: false, follow: false }, openGraph: { url: `${ORIGIN}/p/${slug}`, title: expect.any(String) } });
    expect(meta.openGraph?.images).toHaveLength(1);
    // An alias of an unlisted page is as private as the page.
    const alias = await visit(`/p/nha-${body.short_id}`);
    expect([alias.status, alias.headers.get("location"), alias.headers.get("x-robots-tag"), alias.headers.get("cache-control")]).toEqual([301, `${ORIGIN}/p/${slug}`, "noindex, nofollow", "private, no-store"]);

    // It is in no list, however hard the listing tries to be featured.
    await db.query(`UPDATE public.app_config SET value = to_jsonb($1::text) WHERE key = 'pilot_listing_slug'`, [slug]);
    expect((await catalog()).some((r) => r.id === h.lease)).toBe(false);
    expect((await sitemap()).join()).not.toContain(slug);
    expect((await loadFeaturedListing(postgresListingSource))?.dossier.slug).not.toBe(slug);
    expect((await postgresListingSource.listFeatured!())).not.toContain(slug);
  }, 60_000);

  it("gate 3: the home page and the sitemap are never stored, and account pages are private", async () => {
    for (const p of ["/", "/?lang=en", "/sitemap.xml"]) expect((await visit(p)).headers.get("cache-control"), p).toBe("no-store");
    for (const p of ["/", "/sitemap.xml", "/create"]) expect((await visit(p)).headers.get("x-robots-tag"), p).toBeNull();
    for (const p of ["/account", "/account/listings/x/preview", "/account/questions/1", "/reply/token", "/api/account/summary", "/api/leads"]) {
      const res = await visit(p);
      expect([res.headers.get("cache-control"), res.headers.get("x-robots-tag")], p).toEqual(["private, no-store", "noindex, nofollow"]);
      if (!p.startsWith("/api")) expect(res.headers.get("referrer-policy"), p).toBe("no-referrer");
    }
    // Only the exact names, not everything that starts like them.
    expect((await visit("/accounting")).headers.get("x-robots-tag")).toBeNull();
    const post = await Promise.resolve(middleware(new NextRequest(new URL(`${ORIGIN}/p/legacy-public`), { method: "POST" })));
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
  });

  it("gate 3: the view hides what the home's precision hides, for every offer", async () => {
    const secret = /T-0907|0907|CH07|Private Street/;
    const band = await home("floor_band");
    const b = (await live(band.leaseSlug))!;
    expect(b).toMatchObject({ unit_precision: "floor_band", entry_level: null, building_name: "Zurich 3", floor_band: "low" });
    expect(JSON.stringify(b)).not.toMatch(secret);
    // The offer says exact; the home is stricter and wins.
    const hidden = await home("floor_band");
    await db.query(`UPDATE public.listings SET unit_precision = 'exact', entry_level = 9 WHERE id = $1`, [hidden.lease]);
    expect((await live(hidden.leaseSlug))!).toMatchObject({ unit_precision: "floor_band", entry_level: null });
    await db.query(`UPDATE public.listings SET unit_precision = 'hidden' WHERE id = $1`, [hidden.lease]);
    const x = (await live(hidden.leaseSlug))!;
    expect(x).toMatchObject({ unit_precision: "hidden", entry_level: null, floor_band: null, building_name: null, subdivision_name: null, latitude: null, longitude: null, site_id: null, ward: null, district: "Gia Lâm", city: "Hà Nội" });
    const { dossier_body: _body, ...columns } = x;
    expect(JSON.stringify(columns)).not.toMatch(secret);
    const c = (await app.query(`SELECT * FROM public.catalog_listings_v WHERE id = $1`, [hidden.lease])).rows[0];
    expect(c).toMatchObject({ building_id: null, building_name: null, subdivision_name: null, district: "Gia Lâm" });
    expect(await postgresListingSource.listFeatured!()).not.toContain(hidden.leaseSlug);
    expect((await loadPublishedListing(hidden.leaseSlug, postgresListingSource))!.dossier.coordinates).toBeUndefined();
  }, 60_000);

  // -------------------------------------------------------------------------
  // Gate 4: public to unlisted
  // -------------------------------------------------------------------------
  it("gate 4: going from public to unlisted retires the old address and everything under it", async () => {
    const h = await home();
    const before = await row(h.lease);
    const { status, body } = await act(broker, h.lease, { action: "visibility", visibility: "unlisted" });
    expect(status).toBe(200);
    const after = await row(h.lease);
    expect(body).toMatchObject({ ok: true, link_replaced: true, slug: after.slug, short_id: after.short_id, revision: after.revision });
    expect(after.slug).not.toBe(before.slug);
    expect(after.slug.endsWith(after.short_id)).toBe(true);
    expect(after.short_id).not.toBe(before.short_id);
    expect(after.asset_route_key).not.toBe(before.asset_route_key);
    expect(after).toMatchObject({ visibility: "unlisted", noindex: true, slug_was_public: false });

    const old = await answer(await visit(`/p/${before.slug}`));
    expect(old).toMatchObject({ status: 410, headers: { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" } });
    expect(old.body).not.toContain(after.short_id);
    expect(old.headers).not.toHaveProperty("location");
    expect((await visit(`/p/nha-${before.short_id}`)).status).toBe(404);
    expect((await visit(`/p/${after.slug}`)).status).toBe(200);
    expect([(await media(before.asset_route_key, h.bundle.sha)).status, (await media(after.asset_route_key, h.bundle.sha)).status]).toEqual([404, 200]);
    const turns = createPgTurnStore(app);
    for (const listingId of [h.lease, before.asset_route_key]) expect(await turns.loadPublicListing({ listingId })).toBeNull();
    expect(await turns.loadPublicListing({ listingId: after.asset_route_key })).toMatchObject({ slug: after.slug });
    // Nothing on the new page leads back to the old name.
    const page = JSON.stringify((await live(after.slug))!.dossier_body);
    for (const gone of [before.slug, before.short_id, before.asset_route_key]) expect(page).not.toContain(gone);

    // A member's bookmark finds the listing; nobody else learns that it moved.
    expect(await render(ManagePage as Page<{ shortId: string }>, { shortId: before.short_id }, broker)).toBe(`REDIRECT /account/listings/${after.short_id}`);
    expect(await render(ManagePage as Page<{ shortId: string }>, { shortId: before.short_id }, visitor)).toBe("NOT_FOUND");

    // Unlisted to private and back keeps the unlisted address, which was never public.
    await act(broker, h.lease, { action: "visibility", visibility: "private" });
    expect((await visit(`/p/${after.slug}`)).status).toBe(404);
    expect(await act(broker, h.lease, { action: "visibility", visibility: "unlisted" })).toMatchObject({ status: 200, body: { link_replaced: false, slug: after.slug } });
    // Public again, then private: the address was public, so unlisted replaces it once more.
    await act(broker, h.lease, { action: "visibility", visibility: "public" });
    expect((await live(after.slug))!.dossier_body.noindex).not.toBe(true);
    await act(broker, h.lease, { action: "visibility", visibility: "private" });
    expect(await manage(broker, h.lease)).toMatchObject({ link_will_change: true, share_path: null });
    expect(await act(broker, h.lease, { action: "visibility", visibility: "unlisted" })).toMatchObject({ body: { link_replaced: true } });
    expect((await visit(`/p/${after.slug}`)).status).toBe(410);
  }, 60_000);

  it("gate 4: a paused listing is renamed too, and resumes under the new name", async () => {
    const h = await home();
    await act(broker, h.lease, { action: "transition", to: "paused" });
    const { body } = await act(broker, h.lease, { action: "visibility", visibility: "unlisted" });
    expect(body.link_replaced).toBe(true);
    expect((await visit(`/p/${body.slug}`)).status).toBe(404);
    expect(await act(broker, h.lease, { action: "transition", to: "active" })).toMatchObject({ status: 200 });
    expect((await visit(`/p/${body.slug}`)).status).toBe(200);
    expect((await visit(`/p/${h.leaseSlug}`)).status).toBe(410);
    // Two people at once: one change, one refusal, one new name.
    const two = await home();
    const l = await row(two.lease);
    const both = await Promise.all([0, 1].map(() => command(broker, l.short_id, { action: "visibility", visibility: "unlisted", revision: l.revision })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await db.query(`SELECT 1 FROM public.listing_slug_redirects WHERE listing_id = $1`, [two.lease])).rowCount).toBe(1);
  }, 60_000);

  // -------------------------------------------------------------------------
  // Gate 6: self-serve
  // -------------------------------------------------------------------------
  it("gate 6: pause, resume, under offer, renew and rented, each as the lister through the public route", async () => {
    const h = await home();
    const days = (d: Date | null) => Math.round((d!.getTime() - Date.now()) / 86_400_000);
    expect(days((await row(h.lease)).expires_at)).toBe(60);
    const status = async () => (await visit(`/p/${h.leaseSlug}`)).status;
    for (const [to, page] of [["paused", 404], ["active", 200], ["under_offer", 200], ["active", 200]] as const) {
      expect(await act(broker, h.lease, { action: "transition", to }), to).toMatchObject({ status: 200 });
      expect(await status(), to).toBe(page);
    }
    // Pausing does not stop the clock, and resuming does not wind it back.
    await db.query(`UPDATE public.listings SET expires_at = now() + interval '3 days' WHERE id = $1`, [h.lease]);
    await act(broker, h.lease, { action: "transition", to: "paused" });
    await act(broker, h.lease, { action: "transition", to: "active" });
    expect(days((await row(h.lease)).expires_at)).toBe(3);
    const renewed = await act(broker, h.lease, { action: "renew" });
    expect(renewed).toMatchObject({ status: 200, body: { slug: h.leaseSlug } });
    expect(days(new Date(renewed.body.expires_at!))).toBe(60);

    // Once it has run out, only a renewal brings it back.
    await db.query(`UPDATE public.listings SET expires_at = now() - interval '1 second' WHERE id = $1`, [h.lease]);
    expect(await status()).toBe(404);
    expect(await manage(broker, h.lease)).toMatchObject({ expired: true, share_path: null });
    expect(await act(broker, h.lease, { action: "transition", to: "under_offer" })).toMatchObject({ status: 409, body: { error: "listing_expired" } });
    expect(await act(broker, h.lease, { action: "renew" })).toMatchObject({ status: 200 });
    expect(await status()).toBe(200);
    await db.query(`UPDATE public.listings SET lifecycle = 'expired', expires_at = now() - interval '1 day' WHERE id = $1`, [h.lease]);
    expect(await act(broker, h.lease, { action: "renew" })).toMatchObject({ status: 200 });
    expect(await row(h.lease)).toMatchObject({ lifecycle: "active" });
    expect(days((await row(h.lease)).expires_at)).toBe(60);
    expect(await status()).toBe(200);

    expect(await act(broker, h.lease, { action: "transition", to: "rented" })).toMatchObject({ status: 200 });
    expect(await status()).toBe(404);
    expect(await act(broker, h.lease, { action: "renew" })).toMatchObject({ status: 409, body: { error: "invalid_transition" } });
    expect(await act(broker, h.lease, { action: "transition", to: "active" })).toMatchObject({ status: 409, body: { error: "invalid_transition" } });
    const audit = await db.query<{ action: string; actor: string }>(`SELECT DISTINCT action, actor FROM public.audit_events WHERE subject_id = $1 ORDER BY action`, [h.lease]);
    expect(audit.rows).toEqual(["listing.create", "listing.renew", "listing.transition", "listing.visibility"].map((action) => ({ action, actor: `account:${broker.accountId}` })));
  }, 60_000);

  it("gate 6: an edited price and its terms are on the page, in the view and in Mira's answer at once", async () => {
    const h = await home();
    const before = await row(h.lease);
    const saleBefore = await row(h.sale);
    const patch = {
      list_price: 16_500_000, deposit_months: 2, advance_payment_months: 0, availability_date: "2027-02-01", furnishing_level: "full",
      pet_policy: "cats_only", parking_policy: "paid_available", taxes_and_fees_included: false,
      fee_responsibility_note: { vi: "Khách thuê trả phí quản lý.", en: "The tenant pays the management fee." },
    };
    expect(await act(broker, h.lease, { action: "facts", patch })).toMatchObject({ status: 200, body: { slug: h.leaseSlug } });
    const after = await row(h.lease);
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.dossier_version).toBe(before.dossier_version + 1);
    const v = (await live(h.leaseSlug))!;
    expect(v).toMatchObject({ list_price: "16500000", deposit_months: "2.0", furnishing_level: "full", pet_policy: "cats_only", parking_policy: "paid_available" });
    const f = v.dossier_body.fields;
    expect(f).toMatchObject({
      list_price: { state: "confirmed", value: 16_500_000, currency: "VND", frequency: "Monthly", provenance: "owner_intake" },
      deposit_months: { state: "confirmed", value: 2 },
      advance_payment_months: { state: "excluded", display: { vi: "Không cần trả trước", en: "No advance payment" } },
      availability_date: { state: "confirmed", value: "2027-02-01" },
      pet_policy: { state: "confirmed", value: "cats_only", display: { vi: "Chỉ cho nuôi mèo", en: "Cats only" } },
      taxes_and_fees_included: { state: "excluded", value: false, note_ref: "fee_responsibility_note" },
      fee_responsibility_note: { state: "confirmed", value: patch.fee_responsibility_note },
      living_area: { state: "confirmed", value: 62 },
    });
    for (const fact of Object.values(f)) expect(fact).not.toHaveProperty("source_ref", null);
    const html = await render(ListingPage as Page<{ slug: string }>, { slug: h.leaseSlug }, null);
    expect(html).toContain("16,5 triệu");
    expect(html).toContain("Khách thuê trả phí quản lý.");
    expect(html).not.toContain("15 triệu");
    const mira = await handleMiraQuickPost(new Request(`${ORIGIN}/api/mira/quick`, {
      method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json", "x-forwarded-for": "203.0.113.250" },
      body: JSON.stringify({ slug: h.leaseSlug, locale: "vi", text: "Giá thuê bao nhiêu một tháng?" }) }), { rateLimitExecutor: createInMemoryRateLimitExecutor() });
    const said = JSON.stringify(await mira.json());
    expect(mira.status, said).toBe(200);
    expect(said).toMatch(/16[.,]5(00\.000)?/);

    // The same again changes nothing. One field changes one field.
    expect(await act(broker, h.lease, { action: "facts", patch })).toMatchObject({ status: 200, body: { revision: after.revision } });
    expect((await row(h.lease)).dossier_version).toBe(after.dossier_version);
    expect(await act(broker, h.lease, { action: "facts", patch: { deposit_months: null } })).toMatchObject({ status: 200 });
    const again = (await live(h.leaseSlug))!.dossier_body.fields;
    expect(again.deposit_months).toEqual({ state: "unknown" });
    expect(again.list_price).toEqual(f.list_price);
    // The other offer on the home keeps its own terms and its own page.
    expect(await row(h.sale)).toMatchObject({ dossier_version: saleBefore.dossier_version, revision: saleBefore.revision });
    expect((await live(h.saleSlug))!.dossier_body.fields.list_price).toMatchObject({ value: 4_000_000_000 });
    // And the form reads back what it wrote.
    expect(termValues(await manage(broker, h.lease))).toMatchObject({ price: "16500000", deposit: "", advance: "0", available: "2027-02-01", pets: "cats_only", fees: "out", noteEn: patch.fee_responsibility_note.en });
  }, 60_000);

  it("gate 6: an edit cannot carry anything but terms, or land on a listing that changed", async () => {
    const h = await home();
    const l = await row(h.lease);
    const facts = (patch: unknown, revision = l.revision) => command(broker, l.short_id, { action: "facts", revision, patch });
    expect(await facts({}, 2_147_483_648)).toMatchObject({ status: 400 });
    expect(await facts({ pet_policy: "x".repeat(16 * 1024) })).toMatchObject({ status: 413 });
    for (const patch of [{ dossier: {} }, { living_area: 99 }, { unit_number: "1" }, { list_price: null }, { list_price: "1" }, { list_price: 1.5 }, { list_price: { value: 1, state: "confirmed" } }, { deposit_months: -1 }, { fee_responsibility_note: { vi: "x" } }]) {
      expect(await facts(patch), JSON.stringify(patch)).toMatchObject({ status: 400, body: { error: "validation_error" } });
    }
    for (const [patch, error] of [
      [{}, "invalid_patch"], [{ pet_policy: "dragons" }, "invalid_enum_value"], [{ availability_date: "2027-02-31" }, "invalid_date"],
      [{ fee_responsibility_note: { vi: "Gọi 0912 345 678", en: "Call" } }, "private_answer_content"],
      [{ fee_responsibility_note: { vi: "Phí của căn T-0907", en: "Fees" } }, "private_answer_content"],
      [{ fee_responsibility_note: { vi: "<script>alert(1)</script>", en: "x" } }, "unsafe_text"],
    ] as const) expect(await facts(patch), JSON.stringify(patch)).toMatchObject({ status: 400, body: { error } });
    // PostgreSQL holds the same line for a caller that skips the route.
    const sql = (patch: object, id = h.lease, revision = l.revision) => app.query(`SELECT public.account_update_listing_facts($1, $2, $3, $4)`, [broker.token, id, revision, JSON.stringify(patch)]);
    for (const [patch, message] of [
      [{ living_area: 99 }, "invalid_patch"], [{ list_price: null }, "price_missing"], [{ list_price: { state: "confirmed" } }, "invalid_money_vnd"],
      [{ pet_policy: { value: "allowed", display: { vi: "x", en: "y" }, state: "x" } }, "invalid_patch"], [{ taxes_and_fees_included: "yes" }, "invalid_fact_value"],
      [{ pet_policy: { value: "allowed", display: { vi: "Gọi 0912345678", en: "Yes" } } }, "private_answer_content"],
      [{ fee_responsibility_note: "căn T-0907" }, "private_answer_content"],
    ] as const) await expect(sql(patch), JSON.stringify(patch)).rejects.toMatchObject(rejected(message));
    await expect(app.query(`SELECT public.account_update_listing_facts($1, $2, $3, '{"deposit_months": 1}')`, [owner.token, h.sale, (await row(h.sale)).revision])).rejects.toMatchObject(rejected("field_not_applicable_to_listing"));
    expect(await row(h.lease)).toEqual(l);

    // A stale screen: the second of two edits is refused, not merged.
    const race = await Promise.all([16_000_000, 17_000_000].map((list_price) => facts({ list_price })));
    expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(race.find((r) => r.status === 409)!.body.error).toBe("listing_changed");
    await act(broker, h.lease, { action: "transition", to: "rented" });
    expect(await act(broker, h.lease, { action: "facts", patch: { list_price: 1_000_000 } })).toMatchObject({ status: 409, body: { error: "listing_closed" } });
  }, 60_000);

  it("gate 6: relisting makes a private draft on the same home and copies no files", async () => {
    const h = await home();
    await act(broker, h.lease, { action: "transition", to: "rented" });
    const bundles = async () => (await db.query(`SELECT id, content_sha256, storage_prefix FROM public.tour_bundles WHERE property_id = $1`, [h.property])).rows;
    const files = await bundles();
    const puts = vi.spyOn(storage, "putObject");
    const copies = vi.spyOn(storage, "copyObject");
    const { status, body } = await act(broker, h.lease, { action: "relist", transaction_type: "lease", title: "Căn hộ hai phòng ngủ", list_price: 15_500_000 });
    expect(status).toBe(200);
    const id = (await one<{ id: string }>(`SELECT id FROM public.listings WHERE short_id = $1`, [body.short_id])).id;
    expect(await row(id)).toMatchObject({ lifecycle: "draft", visibility: "private", current_bundle_id: (await row(h.lease)).current_bundle_id, expires_at: null });
    expect(await one(`SELECT property_id FROM public.listings WHERE id = $1`, [id])).toEqual({ property_id: h.property });
    expect(await bundles()).toEqual(files);
    expect(puts).not.toHaveBeenCalled();
    expect(copies).not.toHaveBeenCalled();
    expect((await visit(`/p/${body.slug}`)).status).toBe(404);
    expect(await act(broker, h.lease, { action: "relist", transaction_type: "lease", title: "Lần nữa", list_price: 1_000_000 })).toMatchObject({ status: 409, body: { error: "offer_already_exists" } });
    // Edited as a draft, published, opened to everyone: a page with the home's facts and the new price.
    expect(await act(broker, id, { action: "facts", patch: { deposit_months: 1 } })).toMatchObject({ status: 200 });
    expect(await act(broker, id, { action: "transition", to: "active" })).toMatchObject({ status: 200 });
    expect(await act(broker, id, { action: "visibility", visibility: "public" })).toMatchObject({ status: 200, body: { slug: body.slug } });
    expect((await live(body.slug!))!.dossier_body.fields).toMatchObject({ list_price: { value: 15_500_000 }, deposit_months: { value: 1 }, living_area: { value: 62 } });
    expect((await visit(`/p/${h.leaseSlug}`)).status).toBe(404);
  }, 60_000);

  it("gate 6: members preview a private listing with session-checked photographs only", async () => {
    const h = await home();
    await join(broker, { listing: h.lease }, "viewer", viewer);
    await act(broker, h.lease, { action: "visibility", visibility: "private" });
    const l = await row(h.lease);
    const preview = (who: Person | null, shortId = l.short_id) => render(PreviewPage as Page<{ shortId: string }>, { shortId }, who);
    for (const who of [broker, owner, viewer]) {
      const html = await preview(who);
      expect(html).toContain('data-testid="listing-preview"');
      expect(html).toContain("15 triệu");
      expect(html).toContain(`src="/api/account/listings/${l.short_id}/media/${h.bundle.photoIds[0]}"`);
      // No tour, no program, no public media address, no public page address.
      expect(html).not.toMatch(/<iframe|index\.html|index\.wasm|\/tours\/|\/api\/media\/|og\.jpg/);
      for (const key of [l.asset_route_key, h.bundle.sha, h.property, h.lease]) expect(html).not.toContain(key);
      expect(html).not.toMatch(/T-0907|CH07/);
      expect(html).not.toContain("data-ask-field");
    }
    expect(await preview(visitor)).toBe("NOT_FOUND");
    expect(await preview(visitor, "0000000000")).toBe("NOT_FOUND");
    expect(await preview(null)).toBe(`REDIRECT /signin?next=${encodeURIComponent(`/account/listings/${l.short_id}/preview`)}`);

    const still = async (who: Person | null, name: string, shortId = l.short_id) =>
      answer(await handleListingStillGet(new Request(`${ORIGIN}/api/account/listings/${shortId}/media/${name}`, { headers: who ? { cookie: who.cookie } : {} }), shortId, name, { storage, publicBucket: BUCKET }));
    const photo = h.bundle.photoIds[1]!;
    const own = await still(viewer, photo);
    expect(own).toMatchObject({ status: 200, headers: { "content-type": "image/jpeg", "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" } });
    expect(own.body).toContain("photo 2");
    expect((await still(broker, "poster")).status).toBe(200);
    const none = await still(null, photo);
    expect(none.status).toBe(404);
    for (const [who, name, id] of [[visitor, photo], [broker, "f".repeat(64)], [broker, "../godot/index.html"], [broker, "index.wasm"], [broker, "og"], [broker, photo, "0000000000"]] as const) {
      expect(await still(who, name, id), name).toEqual(none);
    }
  }, 60_000);

  it("gate 6: a preview shows every state, compiles what is out of date, and writes nothing", async () => {
    const h = await home();
    const snapshot = async () => (await db.query(
      `SELECT (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM public.listings l WHERE l.property_id = $1) AS l,
              (SELECT count(*) FROM public.listing_dossiers d JOIN public.listings l ON l.id = d.listing_id WHERE l.property_id = $1) AS d,
              (SELECT count(*) FROM public.property_facts WHERE property_id = $1) AS p, (SELECT facts_version FROM public.properties WHERE id = $1) AS v,
              (SELECT count(*) FROM public.listing_facts f JOIN public.listings l ON l.id = f.listing_id WHERE l.property_id = $1) AS f`, [h.property])).rows[0];
    const preview = async (who: Person, id: string) => render(PreviewPage as Page<{ shortId: string }>, { shortId: (await row(id)).short_id }, who);
    await act(broker, h.lease, { action: "transition", to: "rented" });
    const { body } = await act(broker, h.lease, { action: "relist", transaction_type: "lease", title: "Căn mới", list_price: 19_000_000 });
    const draft = (await one<{ id: string }>(`SELECT id FROM public.listings WHERE short_id = $1`, [body.short_id])).id;
    const before = await snapshot();
    // A draft has no stored page yet.
    expect(await row(draft)).toMatchObject({ lifecycle: "draft" });
    expect(await preview(broker, draft)).toContain("19 triệu");
    expect(await preview(broker, h.lease)).toContain('data-testid="listing-preview"');
    expect(await snapshot()).toEqual(before);
    for (const to of ["paused", "archived"]) {
      await act(owner, h.sale, { action: "transition", to });
      expect(await preview(owner, h.sale), to).toContain("4 tỷ");
    }
  }, 60_000);

  it("gate 6: the management page and every change are for the people the home or the offer names", async () => {
    const h = await home();
    await join(broker, { listing: h.lease }, "authorized_agent", agent);
    await join(broker, { listing: h.lease }, "viewer", viewer);
    const q = await question(h.leaseSlug, "deposit_months", "Cọc mấy tháng?");
    await question(h.leaseSlug, "living_area", "Bao nhiêu mét?");
    const { short_id: shortId } = await row(h.lease);
    const page = (who: Person | null, sp: Record<string, string> = {}) => render(ManagePage as Page<{ shortId: string }>, { shortId }, who, sp);

    const lister = await page(broker);
    for (const text of ["Đang hiển thị", "Công khai", "Chỉ ai có liên kết", "chuyển tiếp cho người khác", "Riêng tư", "Gia hạn 60 ngày", "Tạm dừng", "Đã cho thuê", "Lưu trữ", "Cọc mấy tháng?", `${ORIGIN}/p/${h.leaseSlug}`]) expect(lister, text).toContain(text);
    expect(lister).toContain(`href="/account/questions/${q}"`);
    expect(lister).toContain(`href="/account/listings/${shortId}/preview"`);
    expect(await page(broker, { lang: "en" })).toContain("Anyone with the link");
    const asOwner = await page(owner);
    expect(asOwner).toContain('data-action="archive"');
    expect(asOwner).not.toContain('data-action="rented"');
    // The owner learns which fact is missing, not what visitors wrote to somebody else.
    expect(asOwner).toContain('data-testid="manage-questions"');
    expect(asOwner).not.toMatch(/Cọc mấy tháng|Bao nhiêu mét/);
    expect(asOwner).not.toContain('data-testid="terms-form"');
    const asAgent = await page(agent);
    expect(asAgent).toContain('data-testid="terms-form"');
    expect(asAgent).not.toContain('data-testid="manage-visibility"');
    const asViewer = await page(viewer);
    expect(asViewer).not.toMatch(/data-action=|terms-form|manage-visibility|Cọc mấy tháng/);
    expect(await page(visitor)).toBe("NOT_FOUND");
    expect(await page(null)).toBe(`REDIRECT /signin?next=${encodeURIComponent(`/account/listings/${shortId}`)}`);

    // The route: who may do what. Nobody else learns whether the listing exists.
    const { revision } = await row(h.lease);
    const all = [
      { action: "transition", to: "paused", revision }, { action: "visibility", visibility: "private", revision }, { action: "renew", revision },
      { action: "facts", patch: { list_price: 1_000_000 }, revision }, { action: "release_hold", revision },
      { action: "relist", transaction_type: "sale", title: "Của tôi", list_price: 1_000_000 },
    ];
    for (const body of all) {
      const missing = await command(visitor, "0000000000", body);
      expect(missing, body.action).toEqual({ status: 404, body: { ok: false, error: "not_found" } });
      expect(await command(visitor, shortId, body), body.action).toEqual(missing);
      expect(await command(viewer, shortId, body), body.action).toEqual(missing);
      expect(await command(null, shortId, body), body.action).toEqual({ status: 401, body: { ok: false, error: "signin_required" } });
      for (const origin of ["https://evil.test", null]) expect(await command(broker, shortId, body, origin), body.action).toEqual({ status: 403, body: { ok: false, error: "invalid_origin" } });
    }
    expect(await command(agent, shortId, all[1]!)).toMatchObject({ status: 404 });
    expect(await command(agent, shortId, all[2]!)).toMatchObject({ status: 404 });
    expect(await command(owner, shortId, all[3]!)).toMatchObject({ status: 404 });
    expect(await command(broker, shortId, { ...all[0], account_id: owner.accountId })).toMatchObject({ status: 400 });
    expect((await row(h.lease)).revision).toBe(revision);
    expect(await command(agent, shortId, { action: "facts", patch: { deposit_months: 3 }, revision })).toMatchObject({ status: 200 });
    // An owner's pause holds even if the broker paused it first.
    expect(await act(broker, h.lease, { action: "transition", to: "paused" })).toMatchObject({ status: 200 });
    expect(await page(owner)).toContain('data-action="pause"');
    expect(await act(owner, h.lease, { action: "transition", to: "paused" })).toMatchObject({ status: 200 });
    expect(await act(broker, h.lease, { action: "transition", to: "active" })).toMatchObject({ status: 409, body: { error: "owner_hold" } });
    expect(await page(broker)).toContain("Chủ nhà đang tạm dừng tin này");
    expect(await command(owner, shortId, { action: "release_hold", revision })).toMatchObject({ status: 409 });
    const released = await act(owner, h.lease, { action: "release_hold" });
    expect(released).toMatchObject({ status: 200, body: { revision: (await row(h.lease)).revision } });
    expect(await act(broker, h.lease, { action: "transition", to: "active" })).toMatchObject({ status: 200 });
    // The functions themselves, with a stolen ID and no session.
    for (const token of [null, "", randomUUID()]) {
      await expect(app.query(`SELECT public.account_get_listing_manage($1, $2)`, [token, shortId])).rejects.toMatchObject(NOT_FOUND);
      await expect(app.query(`SELECT public.account_get_listing_preview($1, $2)`, [token, shortId])).rejects.toMatchObject(NOT_FOUND);
      await expect(app.query(`SELECT public.account_renew_listing($1, $2, 1)`, [token, h.lease])).rejects.toMatchObject(NOT_FOUND);
    }
    await expect(app.query(`SELECT public.account_renew_listing($1, $2, 1)`, [broker.token, h.lease])).rejects.toMatchObject(conflict("listing_changed"));
  }, 90_000);

  it("gate 6: questions are answered in the account, and the dashboard leads there", async () => {
    const h = await home();
    const q = await question(h.leaseSlug, "pet_policy", "Nuôi mèo được không?");
    const page = (who: Person | null, id = q) => render(QuestionPage as Page<{ id: string }>, { id }, who);
    expect(await page(broker)).toContain("Nuôi mèo được không?");
    for (const who of [visitor, owner]) expect(await page(who)).toBe("NOT_FOUND");
    expect(await page(broker, randomUUID())).toBe("NOT_FOUND");
    expect(await page(null)).toBe(`REDIRECT /signin?next=${encodeURIComponent(`/account/questions/${q}`)}`);

    const res = await summaryGet(new Request(`${ORIGIN}/api/account/summary`, { headers: { cookie: broker.cookie } }));
    const { owned_listings: owned } = (await res.json()) as { owned_listings: Array<Record<string, unknown>> };
    const l = await row(h.lease);
    expect(owned.find((o) => o.id === h.lease)).toMatchObject({ short_id: l.short_id, lifecycle: "active", visibility: "public", reachable: true, open_question_count: 1, can_answer: true, expires_at: expect.stringMatching(/Z$/) });
    // The home's owner sees that visitors asked, but is not told to answer what only the lister can.
    const theirs = (await (await summaryGet(new Request(`${ORIGIN}/api/account/summary`, { headers: { cookie: owner.cookie } }))).json()) as { owned_listings: Array<{ id: string; can_answer: boolean; open_question_count: number }> };
    const offer = theirs.owned_listings.find((o) => o.id === h.lease)!;
    expect(offer).toMatchObject({ open_question_count: 1, can_answer: false });
    expect(questionsToAnswer(offer)).toBe(0);
    await act(broker, h.lease, { action: "visibility", visibility: "private" });
    const again = (await (await summaryGet(new Request(`${ORIGIN}/api/account/summary`, { headers: { cookie: broker.cookie } }))).json()) as { owned_listings: Array<Record<string, unknown>> };
    expect(again.owned_listings.find((o) => o.id === h.lease)).toMatchObject({ visibility: "private", reachable: false });
  }, 60_000);
});
