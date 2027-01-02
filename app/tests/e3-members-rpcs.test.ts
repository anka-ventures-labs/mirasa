/**
 * Slice E3 gates (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §3.4, §3.5, §6.6), migrations 017-018.
 *
 * Runs on a real PostgreSQL 17 cluster with the real login roles. Every member assertion
 * connects AS mirasa_app with the token of a real Better Auth session (email OTP). The main
 * database is a 001..016 + 021 install holding legacy listings, upgraded to 017-018; a
 * second one is a clean install.
 * Skipped without PG17 binaries locally; required when CI or MIRASA_REQUIRE_PG17=1.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import { handleCompleteSignupPost } from "@/app/api/account/complete-signup/handler";
import { POST as authPost } from "@/app/api/auth/[...all]/route";
import { buildDossierMediaAndTour } from "@/app/api/ops/jobs/shared";
import { POST as replyPost } from "@/app/api/questions/reply/route";
import QuestionPage from "@/app/account/questions/[id]/page";
import OwnerReplyPage from "@/app/reply/[token]/page";
import { resetBetterAuthForTest, setOtpSenderForTest } from "@/lib/auth/better-auth";
import { closeAllPools } from "@/lib/db/pool";
import { loadOwnerLead } from "@/lib/leads/service";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { createPgNotificationContextResolver, createPgOutboxStore } from "@/lib/notify/outbox-worker";
import { compileListingDossier, listingDossierV1Schema, readCompileStates, recompilePropertyDossiers } from "@/lib/questions/dossier-builder";
import { generateReplyTokenPair } from "@/lib/questions/reply-token";
import { saveReplyTokenHash } from "@/lib/questions/reply-token-ops";
import { createPgQuestionStore } from "@/lib/questions/service";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import { sha256Hex } from "@/lib/security/verify";
import { computeBundleSha256, contentTypeForAssetPath, type TourBundleManifest } from "@/lib/storage";
import { loadMigrationFiles, runMigrations } from "../scripts/migrate.mjs";
import { answerByLink } from "./session-fixture";

(globalThis as unknown as { React: typeof React }).React = React;
const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => requestHeaders.current }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); },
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
    throw new Error("PostgreSQL 17 binaries are required for the E3 member gates.");
  }
  console.warn("[e3-members-rpcs] PostgreSQL 17 not found; skipping.");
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
/** E3 and what was built on it, applied together to a database from before E3. */
const E3 = ["017_members_orgs.sql", "018_session_rpcs.sql", "020_visibility_catalog.sql", "022_atum_id_and_lifecycle.sql"];
const silent = { log: () => undefined };
const ORIGIN = "http://127.0.0.1:3110";
const PEPPER = "e3-test-identity-pepper-0123456789";
const DIGEST = "d".repeat(64);
const DENIED = { code: "42501" };
const NOT_FOUND = { code: "MR010", message: "not_found" };
const conflict = (message: string) => ({ code: "MR011", message });
const rejected = (message: string) => ({ code: "MR012", message });

function makeBundle(listingKey: string, variant: string) {
  const buffers = new Map<string, Buffer>(
    ["godot/index.html", "godot/index.js", "godot/index.wasm", "godot/index.pck", "godot/blueprint.png", "poster.jpg", "og.jpg"]
      .map((p) => [p, Buffer.from(`${p} ${variant}`)]));
  const file = (p: string) => ({ sha256: sha256Hex(buffers.get(p)!), bytes: buffers.get(p)!.byteLength });
  const manifest: TourBundleManifest = {
    schema: "mirasa.tour-bundle/1", listing_key: listingKey, site_id: "vn-hn-e3",
    engine: { name: "godot", version: "4.7.2" }, bridge_protocol: "mirasa.tour/1", source_commit: "49a3d09",
    created_at: "2026-12-21T09:00:00+07:00", initial_bytes: 100,
    plan: { status: "verified", source: { title: "Published sheet", stack: "CH07", checked_at: "2026-12-21" } },
    views: [{ id: "living", index: 0, label: { vi: "Phòng khách", en: "Living room" } }], photos: [],
    poster: { path: "poster.jpg", ...file("poster.jpg"), width: 1280, height: 720 },
    og_image: { path: "og.jpg", ...file("og.jpg"), width: 1200, height: 630 },
    files: [...buffers.keys()].sort().map((p) => ({ path: p, ...file(p), content_type: contentTypeForAssetPath(p) })),
  };
  return { manifest, sha: computeBundleSha256(manifest) };
}

// ---------------------------------------------------------------------------
// The ops pool boundary needs no database
// ---------------------------------------------------------------------------
describe("E3 gate 4: public routes cannot reach the ops pool", () => {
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
  const entry = files(path.join(SRC, "app"));
  const isPrivileged = (f: string) => /^app\/api\/(ops|cron)\//.test(path.relative(SRC, f));

  it("no module reachable from a page, public API route or middleware names the ops role", () => {
    // Everything under src/app counts as public unless it is /api/ops or /api/cron.
    const roots = [...entry.filter((f) => !isPrivileged(f)), path.join(SRC, "middleware.ts")];
    const { seen, offenders } = reach(roots);
    for (const must of ["app/page.tsx", "app/p/[slug]/page.tsx", "app/account/page.tsx", "app/account/leads/[id]/page.tsx", "app/signin/page.tsx",
      "app/create/page.tsx", "app/intake/[draftId]/page.tsx", "app/reply/[token]/page.tsx", "app/api/leads/route.ts", "app/api/questions/route.ts",
      "app/api/questions/reply/route.ts", "app/api/account/summary/route.ts", "app/api/mira/turn/route.ts", "app/api/intake/draft/route.ts",
      "app/api/uploads/multipart/create/route.ts", "lib/db/pool.ts", "lib/leads/service.ts", "lib/questions/service.ts"]) {
      expect(seen.has(path.join(SRC, must)), must).toBe(true);
    }
    expect(offenders).toEqual([]);
  });

  it("the check sees what it looks for", () => {
    const ops = reach(entry.filter(isPrivileged));
    expect(ops.offenders.some((o) => o.startsWith("lib/questions/reply-token-ops.ts"))).toBe(true);
    for (const text of [`getPool("ops")`, "getPool(`ops`)", "const role = 'ops';", "process.env.OPS_DATABASE_URL", `process.env["OPS_DATABASE_URL"]`]) {
      expect(analyse("x.ts", text).ops, text).toBe(true);
    }
    expect(analyse("x.ts", `// getPool("ops")\ntype R = "ops"; const a = "app";`).ops).toBe(false);
    expect(analyse("x.ts", `await import("./y"); export * from "./z"; import type { T } from "./t";`).imports).toEqual(["./y", "./z"]);
  });
});

describe.skipIf(!PG_AVAILABLE)("E3 members and session RPCs on real PG17", () => {
  const saved = { ...process.env };
  let rootDir = "";
  let dataDir = "";
  let port = 0;
  let url: (user: string, db?: string) => string;
  const pools: Pool[] = [];
  let db: Pool; // superuser
  let app: Pool;
  let ops: Pool;
  let ipSeq = 1;
  const legacy: Record<string, { account: string; listing: string }> = {};

  interface Person { email: string; cookie: string; token: string; accountId: string; userId: string }
  let owner: Person;
  let broker: Person;
  let agent: Person;
  let listingViewer: Person;
  let viewer: Person;
  let otherAgent: Person;
  let visitor: Person;

  const pool = (user: string, name = "mirasa", max = 8) => {
    const p = new Pool({ connectionString: url(user, name), max });
    pools.push(p);
    return p;
  };
  const migrate = (name: string, dir = MIGRATIONS) => runMigrations({ databaseUrl: url("mirasa_migrate", name), dir, logger: silent });
  const one = async <T extends object>(sql: string, params: unknown[] = [], p: Pool | PoolClient = db) => (await p.query<T>(sql, params)).rows[0]!;
  const count = async (table: string, where = "true", params: unknown[] = []) =>
    (await one<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table} WHERE ${where}`, params)).n;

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

  beforeAll(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-e3-"));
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

    // Production before E3: 001..016 and 021, with listings of every kind of lister.
    const before = path.join(rootDir, "migrations-016");
    mkdirSync(before);
    const all = loadMigrationFiles(MIGRATIONS);
    for (const f of all) if (!E3.includes(f.version)) copyFileSync(f.fullPath, path.join(before, f.version));
    expect(await migrate("mirasa", before)).toMatchObject({ newlyApplied: all.length - E3.length });
    db = pool("mirasa_super");
    for (const kind of ["owner", "broker", "agency", "undeclared"]) {
      const account = (await one<{ id: string }>(`INSERT INTO public.accounts (email, status, lister_kind) VALUES ($1, 'verified', $2) RETURNING id`,
        [`legacy-${kind}@example.com`, kind === "undeclared" ? null : kind])).id;
      const listing = (await one<{ id: string }>(
        `INSERT INTO public.listings (slug, owner_account_id, site_id, status, title, property_type, noindex)
         VALUES ($1, $2, $1, 'published', $1, 'ResidentialLease', $3) RETURNING id`, [`legacy-${kind}`, account, kind === "agency"])).id;
      legacy[kind] = { account, listing };
    }
    expect(await migrate("mirasa")).toEqual({ newlyApplied: E3.length, skipped: all.length - E3.length, total: all.length });

    app = pool("mirasa_app");
    ops = pool("mirasa_ops");
    Object.assign(process.env, {
      MIRASA_ENV: "development", BETTER_AUTH_SECRET: "e3-e2e-better-auth-secret-32chars-min", MIRASA_PILOT_OWNER_ONLY: "0",
      DATABASE_URL: url("mirasa_app"), AUTH_DATABASE_URL: url("mirasa_auth"), IDENTITY_PEPPER: PEPPER, APP_ORIGIN: ORIGIN, BETTER_AUTH_URL: ORIGIN,
      // Public code that reaches for the ops pool fails here.
      OPS_DATABASE_URL: url("mirasa_ops_must_not_be_used"),
    });
    for (const key of ["TURNSTILE_SECRET_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "RESEND_API_KEY"]) delete process.env[key];
    resetBetterAuthForTest();
    owner = await signUp("owner");
    broker = await signUp("broker");
    agent = await signUp("agent");
    listingViewer = await signUp("listing-viewer");
    viewer = await signUp("viewer");
    otherAgent = await signUp("other-agent");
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

  /** Worker code, which may use the ops pool, for one call. No open pool outlives it. */
  async function asWorker<T>(work: () => Promise<T>): Promise<T> {
    const blocked = process.env.OPS_DATABASE_URL;
    process.env.OPS_DATABASE_URL = url("mirasa_ops");
    try {
      return await work();
    } finally {
      process.env.OPS_DATABASE_URL = blocked;
      await closeAllPools();
      resetBetterAuthForTest();
    }
  }

  // -------------------------------------------------------------------------
  // Calls as mirasa_app
  // -------------------------------------------------------------------------
  type Token = string | null;
  type Runner = Pool | PoolClient;
  const rows = async <T extends object = Record<string, unknown>>(sql: string, params: unknown[], c: Runner = app) => (await c.query<T>(sql, params)).rows;
  interface State { listing_id: string; slug: string; lifecycle: string; visibility: string; owner_paused: boolean; revision: number; also_archived: string[] }
  const revision = async (id: string) => (await one<{ revision: number }>(`SELECT revision FROM public.listings WHERE id = $1`, [id])).revision;
  const transition = async (t: Token, id: string, to: string, confirm = false, rev?: number, c: Runner = app) =>
    (await rows<{ r: State }>(`SELECT public.listing_transition($1, $2, $3, $4, $5) AS r`, [t, id, to, rev ?? (await revision(id)), confirm], c))[0]!.r;
  const setVisibility = async (t: Token, id: string, visibility: string, c: Runner = app) =>
    (await rows<{ r: State }>(`SELECT public.listing_set_visibility($1, $2, $3, $4) AS r`, [t, id, visibility, await revision(id)], c))[0]!.r;
  const createListing = async (t: Token, property: string, type: string, price = 15_000_000, confirm = false, c: Runner = app) =>
    (await rows<{ listing_id: string; slug: string; revision: number }>(
      `SELECT * FROM public.listing_create_from_property($1, $2, $3, 'Căn hộ hai phòng ngủ', $4, $5)`, [t, property, type, price, confirm], c))[0]!;
  const invite = async (t: Token, scope: { property?: string; listing?: string }, role: string, email: string, privateAccess = false, expires: Date | null = null, c: Runner = app) =>
    (await rows<{ grant_id: string; invite_token: string }>(`SELECT * FROM public.property_member_invite($1, $2, $3, $4, $5, $6, $7)`,
      [t, scope.property ?? null, scope.listing ?? null, role, email, privateAccess, expires], c))[0]!;
  const accept = (t: Token, secret: string, c: Runner = app) => rows(`SELECT * FROM public.property_member_accept($1, $2)`, [t, secret], c);
  const join = async (by: Person, scope: { property?: string; listing?: string }, role: string, who: Person, privateAccess = false) => {
    const i = await invite(by.token, scope, role, who.email, privateAccess);
    await accept(who.token, i.invite_token);
    return i.grant_id;
  };
  const revoke = (t: Token, grant: string, c: Runner = app) => rows(`SELECT public.property_member_revoke($1, $2)`, [t, grant], c);
  const getLead = (t: Token, id: string, c: Runner = app) => rows(`SELECT * FROM public.account_get_lead($1, $2)`, [t, id], c);
  const listQuestions = (t: Token, id: string, c: Runner = app) => rows(`SELECT * FROM public.account_list_questions($1, $2)`, [t, id], c);
  const listListings = (t: Token, c: Runner = app) =>
    rows<{ id: string; my_role: string; lead_count: string; open_question_count: string }>(`SELECT * FROM public.account_list_listings($1)`, [t], c);
  const listLeads = (t: Token, c: Runner = app) => rows<{ id: string }>(`SELECT * FROM public.account_list_leads($1, 50)`, [t], c);
  const getPrivate = (t: Token, id: string, c: Runner = app) => rows(`SELECT * FROM public.property_get_private($1, $2)`, [t, id], c);
  const answerSql = async (t: Token, question: string, action: string, over: Record<string, unknown> = {}, c: Runner = app) => {
    const q = await db.query<{ v: number; fact: string | null }>(
      `SELECT l.dossier_version AS v, COALESCE(p.id, f.id) AS fact FROM public.listing_questions q JOIN public.listings l ON l.id = q.listing_id
         LEFT JOIN public.property_facts p ON p.property_id = l.property_id AND p.field_key = q.field_key AND p.superseded_at IS NULL
         LEFT JOIN public.listing_facts f ON f.listing_id = l.id AND f.field_key = q.field_key AND f.superseded_at IS NULL WHERE q.id = $1`, [question]);
    const a = {
      key: randomUUID(), version: q.rows[0]?.v ?? 1, text: "Có, được." as string | null, state: null as string | null, value: null as unknown,
      fact: action === "publish" ? (q.rows[0]?.fact ?? null) : null, confirmation: null as string | null, ...over,
    };
    return (await rows<{ r: Record<string, unknown> & { outcome: string; confirmation: string; dossier_version: number } }>(
      `SELECT public.owner_answer_question($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NULL,NULL,NULL,NULL,$9,$10) AS r`,
      [t, question, a.key, action, a.version, a.text, a.state, a.value === null ? null : JSON.stringify(a.value), a.fact, a.confirmation], c))[0]!.r;
  };

  // -------------------------------------------------------------------------
  // A published home
  // -------------------------------------------------------------------------
  /** `owner` owns a home with their own live sale; `broker` is their agent and runs a live lease on it. */
  async function home(tag: string, precision: "floor_band" | "exact" = "floor_band") {
    const property = randomUUID();
    const sale = randomUUID();
    const site = await one<{ site_id: string }>(`SELECT p.site_id FROM public.properties p JOIN public.listings l ON l.property_id = p.id WHERE l.id = $1`, [legacy.owner!.listing]);
    await db.query(`INSERT INTO public.properties (id, site_id, unit_precision, created_by_account_id) VALUES ($1, $2, $3, $4)`, [property, site.site_id, precision, owner.accountId]);
    await db.query(`INSERT INTO public.property_private (property_id, unit_number, unparsed_address, stack) VALUES ($1, 'T-0907', '12 Private Street', 'CH07')`, [property]);
    await db.query(
      `INSERT INTO public.listings (id, property_id, slug, owner_account_id, site_id, title, property_type, unit_precision, lifecycle)
       VALUES ($1, $2, $3, $4, 'vn-hn-e3', 'Bán căn hộ', 'Residential', $5, 'draft')`, [sale, property, `${tag}-sale`, owner.accountId, precision]);
    await ops.query(`SELECT public.property_owner_confirm($1, $2, 'e3-operator', 'checked the title deed')`, [property, owner.accountId]);
    const fact = (key: string, entry: object) => ops.query(`SELECT 1 FROM public.fact_record($1, $2, $3, NULL, now())`, [sale, key, JSON.stringify(entry)]);
    await fact("living_area", { state: "confirmed", value: 62, units: "SquareMeters", provenance: "verified_plan" });
    await fact("bedrooms_total", { state: "confirmed", value: 2, provenance: "verified_plan" });
    await fact("unit_number", { state: "confirmed", value: "T-0907", provenance: "owner_intake" });
    await fact("list_price", { state: "confirmed", value: 4_000_000_000, currency: "VND", frequency: "OneTime", provenance: "owner_intake" });
    const publish = async (variant: string) => {
      const b = makeBundle(sale, `${tag}-${variant}`);
      const key = `${tag}-${b.sha}`;
      const c = await ops.connect();
      try {
        await c.query("BEGIN");
        await c.query(`SELECT * FROM public.bundle_promotion_reserve($1, $2, NULL, $3, 'e3', NULL)`, [key, sale, b.sha]);
        await c.query(`SELECT * FROM public.property_bundle_publish($1, $2, $3, $4, $3, now())`, [key, sale, b.sha, JSON.stringify(b.manifest)]);
        await recompilePropertyDossiers(c, { propertyId: property, listingId: sale, now: new Date(), buildMediaAndTour: buildDossierMediaAndTour });
        await c.query("COMMIT");
      } catch (error) {
        await c.query("ROLLBACK");
        throw error;
      } finally {
        c.release();
      }
      return b;
    };
    await publish("1");
    const brokerGrant = await join(owner, { property }, "authorized_agent", broker);
    const created = await createListing(broker.token, property, "lease");
    const lease = created.listing_id;
    await transition(broker.token, lease, "active");
    await setVisibility(broker.token, lease, "public");
    return { property, sale, lease, leaseSlug: created.slug, saleSlug: `${tag}-sale`, brokerGrant, publish };
  }
  async function lead(slug: string): Promise<string> {
    const phone = `+849${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
    await app.query(`SELECT * FROM public.lead_create($1,NULL,$2,'Lan',$3,'lan@example.com','0911111111','Tôi muốn xem nhà',NULL,'page_form',NULL,NULL,'v1',$4,$5,$6,'vi')`,
      [slug, randomUUID(), phone, DIGEST, randomBytes(32), randomBytes(32)]);
    return (await one<{ id: string }>(`SELECT d.id FROM public.leads d JOIN public.listings l ON l.id = d.listing_id WHERE l.slug = $1 ORDER BY d.created_at DESC LIMIT 1`, [slug])).id;
  }
  async function question(slug: string, field: string | null, text = "Hỏi?", email: string | null = null): Promise<string> {
    return (await one<{ question_id: string }>(`SELECT * FROM public.question_create_or_join($1,NULL,$2,NULL,$3,$3,$4,'vi',$5,$6,$7)`,
      [slug, randomUUID(), `${text} ${randomUUID().slice(0, 4)}`, field, email, email && "notify/1", email && DIGEST], app)).question_id;
  }
  async function link(questionId: string, expiresAt = new Date(Date.now() + 3_600_000)): Promise<string> {
    const q = await one<{ listing_id: string; lister_account_id: string }>(
      `SELECT q.listing_id, l.lister_account_id FROM public.listing_questions q JOIN public.listings l ON l.id = q.listing_id WHERE q.id = $1`, [questionId]);
    const pair = generateReplyTokenPair();
    await asWorker(() => saveReplyTokenHash({ tokenHash: pair.tokenHash, questionId, listingId: q.listing_id, ownerAccountId: q.lister_account_id,
      expiresAt, usedAt: null, createdAt: new Date() }));
    return pair.rawToken;
  }
  const live = async (slug: string) =>
    (await app.query<{ dossier_body: ListingDossierV1; dossier_version: number; noindex: boolean }>(`SELECT * FROM public.public_listings_view WHERE slug = $1`, [slug])).rows[0];

  // -------------------------------------------------------------------------
  // Gate 1: install and upgrade
  // -------------------------------------------------------------------------
  it("gate 1: a clean install and an upgrade end in the same schema, and a second run changes nothing", async () => {
    const total = loadMigrationFiles(MIGRATIONS).length;
    expect(await migrate("mirasa_clean")).toEqual({ newlyApplied: total, skipped: 0, total });
    for (const name of ["mirasa", "mirasa_clean"]) expect(await migrate(name)).toEqual({ newlyApplied: 0, skipped: total, total });
    expect(dump("mirasa") === dump("mirasa_clean")).toBe(true);
  }, 120_000);

  it("gate 1: the upgrade makes owners only of accounts that said so, and everybody keeps their listing", async () => {
    const grants = await rows<{ slug: string }>(
      `SELECT l.slug, m.role, m.status, m.verification, m.origin, m.parent_grant_id, l.visibility, l.noindex, l.lister_account_id = l.owner_account_id AS synced
         FROM public.listings l JOIN public.property_members m ON m.property_id = l.property_id AND m.account_id = l.lister_account_id
        WHERE l.slug LIKE 'legacy-%' ORDER BY l.slug`, [], db);
    const row = (kind: string, role: string, visibility = "public") => ({
      slug: `legacy-${kind}`, role, status: "active", verification: "self_declared", origin: "migration", parent_grant_id: null,
      visibility, noindex: visibility !== "public", synced: true,
    });
    expect(grants).toEqual([
      row("agency", "authorized_agent", "unlisted"), row("broker", "authorized_agent"), row("owner", "property_owner"), row("undeclared", "authorized_agent"),
    ]);
    expect(await count("organizations")).toBe(0);
    expect(await count("accounts", "broker_verification <> 'self_declared'")).toBe(0);
  });

  it("gate 1: mirasa_app has no table behind the RPCs, no private helper and no superseded function", async () => {
    for (const table of ["organizations", "organization_members", "property_members", "listing_members", "verification_requests", "question_answer_requests",
      "account_identities_v", "property_grants_current_v", "listing_authority_v", "listing_grants_current_v", "listing_contacts_v",
      "leads", "listing_questions", "question_askers", "question_reply_tokens", "listings", "properties", "property_private", "listing_private"]) {
      await expect(app.query(`SELECT * FROM public.${table}`), table).rejects.toMatchObject(DENIED);
    }
    for (const call of [
      `auth_session_account('x')`, `session__actor('x', false)`, `listing__roles(gen_random_uuid(), gen_random_uuid())`,
      `listing__transition(gen_random_uuid(), 'active', 1, true, true, true, true, 'x', now())`,
      `property__recompile(gen_random_uuid(), gen_random_uuid(), now())`, `property_owner_confirm(gen_random_uuid(), gen_random_uuid(), 'a', 'b')`,
      `property_transfer(gen_random_uuid(), gen_random_uuid(), 1, 'a', 'b')`, `ops_member_revoke(gen_random_uuid(), 'a', 'b')`,
      `account_list_owned_listings(gen_random_uuid())`, `account_list_recent_leads(gen_random_uuid(), 5)`,
    ]) {
      await expect(app.query(`SELECT public.${call}`), call).rejects.toMatchObject(DENIED);
    }
    // A compiled page can only come from PostgreSQL or the operator.
    await expect(app.query(`SELECT public.listing_dossier_commit(gen_random_uuid(), 1, 1, '{}', now())`)).rejects.toMatchObject(DENIED);
    // The operator role has its own commands and cannot act as a member.
    await expect(ops.query(`SELECT * FROM public.account_get_lead($1, $2)`, [broker.token, randomUUID()])).rejects.toMatchObject(DENIED);
    await expect(ops.query(`UPDATE public.listing_questions SET status = 'answered'`)).rejects.toMatchObject(DENIED);
  });

  // -------------------------------------------------------------------------
  // Gate 2: the authorization matrix
  // -------------------------------------------------------------------------
  it("gate 2: every cell of §3.4, with a real session per role", async () => {
    const h = await home("matrix");
    await join(owner, { property: h.property }, "viewer", viewer);
    await join(owner, { property: h.property }, "authorized_agent", otherAgent);
    await join(broker, { listing: h.lease }, "authorized_agent", agent);
    await join(broker, { listing: h.lease }, "viewer", listingViewer);
    const leadId = await lead(h.leaseSlug);
    const termsQ = await question(h.leaseSlug, "deposit_months");
    const homeQ = await question(h.leaseSlug, "living_area");
    const agentGrant = (await one<{ grant_id: string }>(`SELECT grant_id FROM public.listing_members WHERE listing_id = $1 AND account_id = $2`, [h.lease, agent.accountId])).grant_id;

    const roles: Record<string, Token> = {
      anonymous: null, visitor: visitor.token, viewer: viewer.token, listingViewer: listingViewer.token, listingAgent: agent.token,
      otherAgent: otherAgent.token, lister: broker.token, owner: owner.token,
    };
    /** Runs as mirasa_app inside a transaction that is always rolled back, so cells do not affect each other. */
    const cell = async (work: (c: PoolClient) => Promise<unknown>): Promise<unknown> => {
      const c = await app.connect();
      try {
        await c.query("BEGIN");
        return await work(c);
      } catch (error) {
        const { code, message } = error as { code: string; message: string };
        return code === "MR010" ? "404" : code === "28000" ? "signin" : message;
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
    };
    const mine = async (t: Token, id: string, c: PoolClient) => (await listListings(t, c)).find((l) => l.id === id);
    const actions: Record<string, (t: Token, c: PoolClient) => Promise<unknown>> = {
      "counts on the broker's lease": async (t, c) => {
        const l = await mine(t, h.lease, c);
        return l ? `${l.my_role} ${l.lead_count}/${l.open_question_count}` : "absent";
      },
      "lead in the list": async (t, c) => ((await listLeads(t, c)).some((l) => l.id === leadId) ? "yes" : "no"),
      "lead contact": async (t, c) => ((await getLead(t, leadId, c))[0]!.message === "Tôi muốn xem nhà" ? "yes" : "?"),
      "questions": async (t, c) => (await listQuestions(t, h.lease, c)).map((q) => q.kind).sort().join(),
      "answer privately": async (t, c) => (await answerSql(t, termsQ, "answer", {}, c)).outcome,
      "publish a term": async (t, c) => (await answerSql(t, termsQ, "publish", { state: "confirmed", value: 2 }, c)).outcome,
      "publish a fact of the home": async (t, c) => (await answerSql(t, homeQ, "publish", { state: "confirmed", value: 63.5 }, c)).outcome,
      "pause": async (t, c) => (await transition(t, h.lease, "paused", false, undefined, c)).lifecycle,
      "mark under offer": async (t, c) => (await transition(t, h.lease, "under_offer", false, undefined, c)).lifecycle,
      "mark rented": async (t, c) => (await transition(t, h.lease, "rented", false, undefined, c)).lifecycle,
      "archive": async (t, c) => (await transition(t, h.lease, "archived", false, undefined, c)).lifecycle,
      "change visibility": async (t, c) => (await setVisibility(t, h.lease, "private", c)).visibility,
      "read the private address": async (t, c) => (await getPrivate(t, h.property, c))[0]!.unit_number,
      "create a listing": async (t, c) => ((await createListing(t, h.property, "lease", 15_000_000, false, c)).slug ? "created" : "?"),
      "invite to the home": async (t, c) => ((await invite(t, { property: h.property }, "viewer", "new@example.com", false, null, c)).invite_token ? "invited" : "?"),
      "invite to the lease": async (t, c) => ((await invite(t, { listing: h.lease }, "authorized_agent", "new@example.com", false, null, c)).invite_token ? "invited" : "?"),
      "revoke the lister": async (t, c) => { await revoke(t, h.brokerGrant, c); return "revoked"; },
      "revoke the lister's agent": async (t, c) => { await revoke(t, agentGrant, c); return "revoked"; },
      "list members": async (t, c) => ((await rows(`SELECT * FROM public.property_list_members($1, $2)`, [t, h.property], c)).length === 6 ? "6" : "?"),
      "transfer the home": async (_t, c) => c.query(`SELECT public.property_transfer($1, $2, 1, 'a', 'b')`, [h.property, visitor.accountId]),
    };
    const actual: Record<string, Record<string, unknown>> = {};
    for (const [name, act] of Object.entries(actions)) {
      actual[name] = {};
      for (const [role, t] of Object.entries(roles)) actual[name][role] = await cell((c) => act(t, c));
    }
    const all = (value: unknown, over: Record<string, unknown> = {}) => ({ ...Object.fromEntries(Object.keys(roles).map((r) => [r, value])), ...over });
    const no = "404";
    expect(actual).toEqual({
      "counts on the broker's lease": all("absent", {
        anonymous: "signin", viewer: "viewer 1/2", listingViewer: "viewer 1/2", listingAgent: "authorized_agent 1/2", lister: "lister 1/2", owner: "property_owner 1/2" }),
      "lead in the list": all("no", { anonymous: "signin", listingAgent: "yes", lister: "yes" }),
      "lead contact": all(no, { listingAgent: "yes", lister: "yes" }),
      "questions": all(no, { listingAgent: "question,question", lister: "question,question", owner: "field_request" }),
      "answer privately": all(no, { listingAgent: "answered", lister: "answered" }),
      "publish a term": all(no, { listingAgent: "preview", lister: "preview" }),
      "publish a fact of the home": all(no, { listingAgent: "property_owner_required", lister: "property_owner_required" }),
      "pause": all(no, { listingAgent: "paused", lister: "paused", owner: "paused" }),
      "mark under offer": all(no, { lister: "under_offer" }),
      "mark rented": all(no, { lister: "rented" }),
      "archive": all(no, { lister: "archived", owner: "archived" }),
      "change visibility": all(no, { lister: "private", owner: "private" }),
      "read the private address": all(no, { owner: "T-0907" }),
      "create a listing": all(no, { otherAgent: "created", lister: "offer_already_exists", owner: "created" }),
      "invite to the home": all(no, { owner: "invited" }),
      "invite to the lease": all(no, { lister: "invited" }),
      "revoke the lister": all(no, { owner: "revoked" }),
      "revoke the lister's agent": all(no, { lister: "revoked", owner: "revoked" }),
      "list members": all(no, { owner: "6" }),
      "transfer the home": all("permission denied for function property_transfer"),
    });

    // The operator reaches the same state through audited commands, and only through those.
    const c = await ops.connect();
    try {
      await c.query("BEGIN");
      await expect(c.query(`SELECT public.ops_listing_transition($1, 'paused', $2, false, '', 'why')`, [h.lease, await revision(h.lease)])).rejects.toMatchObject({ code: "22023" });
      await c.query("ROLLBACK; BEGIN");
      const r = await rows<{ r: State }>(`SELECT public.ops_listing_transition($1, 'rented', $2, true, 'e3-operator', 'signed') AS r`, [h.lease, await revision(h.lease)], c);
      expect(r[0]!.r.lifecycle).toBe("rented");
      const v = await rows<{ r: State }>(`SELECT public.ops_listing_set_visibility($1, 'unlisted', $2, 'e3-operator', 'asked by phone') AS r`, [h.sale, await revision(h.sale)], c);
      expect(v[0]!.r.visibility).toBe("unlisted");
      await rows(`SELECT public.ops_member_revoke($1, 'e3-operator', 'left the agency')`, [agentGrant], c);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
    // Public actions work for everyone, signed in or not.
    for (const t of Object.values(roles)) {
      const q = await one<{ question_id: string }>(`SELECT * FROM public.question_create_or_join($1,$2,$3,NULL,'Có ban công không?','co ban cong khong',NULL,'vi',NULL,NULL,NULL)`,
        [h.leaseSlug, t, t ? null : randomUUID()], app);
      expect(q.question_id).toBeTruthy();
    }
  }, 60_000);

  it("gate 2 / OD-E5: an owner sees counts and can stop a broker's listing, but never reads its leads", async () => {
    const h = await home("ode5");
    const leadId = await lead(h.leaseSlug);
    const missing = randomUUID();
    const error = (p: Promise<unknown>) => p.then(() => null, (e: Error & { code: string; detail?: string; hint?: string }) => ({ code: e.code, message: e.message, detail: e.detail, hint: e.hint }));
    const denied = await error(getLead(owner.token, leadId));
    expect(denied).toMatchObject(NOT_FOUND);
    expect(denied).toEqual(await error(getLead(owner.token, missing)));
    expect(denied).toEqual(await error(getLead(broker.token, missing)));
    expect(await loadOwnerLead(leadId, owner.token)).toBeNull();
    expect(await loadOwnerLead(leadId, broker.token)).toMatchObject({ name: "Lan", email: "lan@example.com", zalo: "0911111111" });
    expect(await count("audit_events", "action = 'lead.viewed' AND subject_id = $1", [leadId])).toBe(1);
    expect((await one<{ actor: string }>(`SELECT actor FROM public.audit_events WHERE action = 'lead.viewed' AND subject_id = $1`, [leadId])).actor).toBe(`account:${broker.accountId}`);
    expect((await listListings(owner.token)).find((l) => l.id === h.lease)).toMatchObject({ my_role: "property_owner", lead_count: "1" });
    expect((await rows(`SELECT * FROM public.account_list_properties($1)`, [owner.token])).find((p) => p.id === h.property))
      .toMatchObject({ my_role: "property_owner", private_access: true, listing_count: "2", live_listing_count: "2", lead_count: "1" });
    // The owner's own listing is theirs to work.
    const own = await lead(h.saleSlug);
    expect(await loadOwnerLead(own, owner.token)).toMatchObject({ name: "Lan" });
    expect(await loadOwnerLead(own, broker.token)).toBeNull();

    // Even a listing invitation must not let the property owner read a broker's PII.
    await join(broker, { listing: h.lease }, "authorized_agent", owner);
    expect(await error(getLead(owner.token, leadId))).toEqual(denied);
    expect((await listLeads(owner.token)).some((l) => l.id === leadId)).toBe(false);

    // An owner's pause holds: neither the lister nor a delegate can undo it.
    expect(await transition(owner.token, h.lease, "paused")).toMatchObject({ lifecycle: "paused", owner_paused: true });
    expect(await live(h.leaseSlug)).toBeUndefined();
    await expect(transition(broker.token, h.lease, "active")).rejects.toMatchObject(conflict("owner_hold"));
    await rows(`SELECT public.listing_release_hold($1, $2, $3)`, [owner.token, h.lease, await revision(h.lease)]);
    await expect(rows(`SELECT public.listing_release_hold($1, $2, 1)`, [broker.token, h.lease])).rejects.toMatchObject(NOT_FOUND);
    expect(await transition(broker.token, h.lease, "active")).toMatchObject({ lifecycle: "active", owner_paused: false });
    expect(await live(h.leaseSlug)).toBeDefined();
    // The same for visibility.
    const { slug: unlistedSlug } = await setVisibility(owner.token, h.lease, "unlisted");
    await expect(setVisibility(broker.token, h.lease, "public")).rejects.toMatchObject(conflict("owner_hold"));
    expect(await live(h.leaseSlug)).toBeUndefined(); // the public address went with it (E4)
    expect(await live(unlistedSlug)).toMatchObject({ noindex: true });
    expect(await transition(owner.token, h.lease, "archived")).toMatchObject({ lifecycle: "archived" });

    // A lead past its retention date is gone for everybody, before the sweep removes it.
    await db.query(`UPDATE public.leads SET retain_until = now() - interval '1 second' WHERE id = $1`, [own]);
    expect(await error(getLead(owner.token, own))).toEqual(denied);
    expect((await listLeads(owner.token)).some((l) => l.id === own)).toBe(false);
  }, 60_000);

  it("gate 2: a bad session gets exactly the error of a missing row, from every row-level RPC", async () => {
    const h = await home("oracle");
    const leadId = await lead(h.leaseSlug);
    const questionId = await question(h.leaseSlug, "pet_policy");
    const raw = await link(questionId);
    const session = async (expires: string, userId = broker.userId) => {
      const t = randomBytes(24).toString("base64url");
      await db.query(`INSERT INTO public.ba_session (id, token, user_id, expires_at) VALUES ($1, $2, $3, now() + $4::interval)`, [randomUUID(), t, userId, expires]);
      return t;
    };
    const signedOut = await session("1 day");
    await getLead(signedOut, leadId);
    await db.query(`DELETE FROM public.ba_session WHERE token = $1`, [signedOut]);
    const bad: Token[] = [null, "", randomBytes(24).toString("base64url"), `${broker.token}x`, broker.token.slice(0, -1), await session("-1 second"), signedOut, visitor.token];
    const calls: Array<[string, (t: Token, id: string) => Promise<unknown>, string]> = [
      ["account_get_lead", (t, id) => getLead(t, id), leadId],
      ["account_list_questions", (t, id) => listQuestions(t, id), h.lease],
      ["owner_question_by_link", (t, id) => rows(`SELECT * FROM public.owner_question_by_link($1, $2)`, [t, id]), sha256Hex(raw)],
      ["owner_answer_question", (t, id) => rows(`SELECT public.owner_answer_question($1, $2, 'oracle-key', 'answer', 1, 'x')`, [t, id]), questionId],
      ["listing_transition", (t, id) => rows(`SELECT public.listing_transition($1, $2, 'paused', 1)`, [t, id]), h.lease],
      ["listing_set_visibility", (t, id) => rows(`SELECT public.listing_set_visibility($1, $2, 'private', 1)`, [t, id]), h.lease],
      ["listing_release_hold", (t, id) => rows(`SELECT public.listing_release_hold($1, $2, 1)`, [t, id]), h.lease],
      ["listing_create_from_property", (t, id) => createListing(t, id, "sale"), h.property],
      ["property_get_private", (t, id) => getPrivate(t, id), h.property],
      ["property_list_members", (t, id) => rows(`SELECT * FROM public.property_list_members($1, $2)`, [t, id]), h.property],
      ["property_member_invite", (t, id) => invite(t, { property: id }, "viewer", "a@example.com"), h.property],
      ["property_member_revoke", (t, id) => revoke(t, id), h.brokerGrant],
      ["property_member_accept", (t, id) => accept(t, id), "0".repeat(64)],
    ];
    for (const [name, call, id] of calls) {
      const outcome = (t: Token, target: string) => call(t, target).then(() => "ok", (e: Record<string, unknown>) =>
        ["code", "message", "detail", "hint", "table", "column", "constraint", "schema"].map((k) => e[k]).join("|"));
      const missing = await outcome(broker.token, id.length === 64 ? "f".repeat(64) : randomUUID());
      expect(missing, name).toBe("MR010|not_found||||||");
      for (const t of bad) expect(await outcome(t, id), `${name} with ${t === null ? "no" : "a bad"} session`).toBe(missing);
    }
    // Lists name no row, so they may say that sign-in is needed.
    for (const fn of ["account_get_self", "account_list_identities", "account_list_properties", "account_list_listings", "account_list_leads"]) {
      for (const t of bad.slice(0, -1)) await expect(rows(`SELECT * FROM public.${fn}($1)`, [t]), fn).rejects.toMatchObject({ code: "28000" });
    }
    // Suspension ends every session at once.
    await db.query(`UPDATE public.accounts SET status = 'suspended' WHERE id = $1`, [broker.accountId]);
    try {
      await expect(getLead(broker.token, leadId)).rejects.toMatchObject(NOT_FOUND);
      expect(await live(h.leaseSlug)).toBeUndefined();
    } finally {
      await db.query(`UPDATE public.accounts SET status = 'verified' WHERE id = $1`, [broker.accountId]);
    }
    expect(await getLead(broker.token, leadId)).toHaveLength(1);
  }, 60_000);

  it("gate 2: self and identities come from the session's own account", async () => {
    expect(await rows(`SELECT * FROM public.account_get_self($1)`, [broker.token])).toMatchObject([
      { id: broker.accountId, email: broker.email, status: "verified", broker_verification: "self_declared" }]);
    await db.query(`INSERT INTO public.ba_account (id, account_id, provider_id, user_id) VALUES ($1, 'google-subject', 'google', $2)`, [randomUUID(), broker.userId]);
    const identities = await rows(`SELECT * FROM public.account_list_identities($1)`, [broker.token]);
    expect(identities.map((i) => [i.provider, i.label, i.verified]).sort()).toEqual([["email_otp", broker.email, true], ["google", broker.email, true]]);
    expect(JSON.stringify(identities)).not.toContain("google-subject");
    expect(await rows(`SELECT * FROM public.account_list_identities($1)`, [owner.token])).toHaveLength(1);
  });

  it("gate 2: revoking the lister ends every grant that hangs from it and takes their listing down", async () => {
    const h = await home("revoke");
    const agentGrant = await join(broker, { listing: h.lease }, "authorized_agent", agent);
    const pending = await invite(broker.token, { listing: h.lease }, "viewer", viewer.email);
    const leadId = await lead(h.leaseSlug);
    expect(await getLead(agent.token, leadId)).toHaveLength(1);

    await revoke(owner.token, h.brokerGrant);
    for (const p of [broker, agent]) {
      await expect(getLead(p.token, leadId)).rejects.toMatchObject(NOT_FOUND);
      await expect(listQuestions(p.token, h.lease)).rejects.toMatchObject(NOT_FOUND);
      expect((await listListings(p.token)).some((l) => l.id === h.lease)).toBe(false);
    }
    await expect(transition(broker.token, h.lease, "active")).rejects.toMatchObject(NOT_FOUND);
    await expect(accept(viewer.token, pending.invite_token)).rejects.toMatchObject(NOT_FOUND);
    await expect(revoke(owner.token, agentGrant)).rejects.toMatchObject(NOT_FOUND); // already ended
    expect(await live(h.leaseSlug)).toBeUndefined();
    expect(await live(h.saleSlug)).toBeDefined();
    expect(await one(`SELECT lifecycle FROM public.listings WHERE id = $1`, [h.lease])).toEqual({ lifecycle: "paused" });
    expect(await count("listing_members", "listing_id = $1 AND status <> 'revoked'", [h.lease])).toBe(0);

    // A new grant does not bring the listing or the old delegates back.
    await join(owner, { property: h.property }, "authorized_agent", broker);
    expect(await live(h.leaseSlug)).toBeUndefined();
    await expect(getLead(agent.token, leadId)).rejects.toMatchObject(NOT_FOUND);
    expect(await transition(broker.token, h.lease, "active")).toMatchObject({ lifecycle: "active" });
    expect(await live(h.leaseSlug)).toBeDefined();
    // Grants are history: not even their owner role can rewrite or delete them.
    await expect(db.query(`DELETE FROM public.property_members WHERE grant_id = $1`, [h.brokerGrant])).rejects.toMatchObject({ code: "23514" });
    await expect(db.query(`UPDATE public.property_members SET status = 'active', revoked_at = NULL WHERE grant_id = $1`, [h.brokerGrant])).rejects.toMatchObject({ code: "23514" });
  }, 60_000);

  it("gate 2: an expired grant is fenced before any cleanup runs", async () => {
    const h = await home("expiry");
    const i = await invite(owner.token, { property: h.property }, "viewer", viewer.email, true, new Date(Date.now() + 1500));
    await accept(viewer.token, i.invite_token);
    expect(await getPrivate(viewer.token, h.property)).toMatchObject([{ unit_number: "T-0907", unparsed_address: "12 Private Street" }]);
    expect(await count("audit_events", "action = 'property.private_viewed' AND subject_id = $1", [h.property])).toBe(1);
    await new Promise((r) => setTimeout(r, 1600));
    await expect(getPrivate(viewer.token, h.property)).rejects.toMatchObject(NOT_FOUND);
    expect((await listListings(viewer.token)).some((l) => l.id === h.lease)).toBe(false);
  }, 30_000);

  it("gate 2: a handover raises the epoch and ends everything granted before it", async () => {
    const h = await home("epoch");
    await join(owner, { property: h.property }, "viewer", viewer);
    const pending = await invite(owner.token, { property: h.property }, "authorized_agent", otherAgent.email);
    const leadId = await lead(h.leaseSlug);
    await expect(ops.query(`SELECT public.property_transfer($1, $2, 7, 'e3-operator', 'sold')`, [h.property, visitor.accountId])).rejects.toMatchObject(conflict("property_changed"));
    expect(await one(`SELECT public.property_transfer($1, $2, 1, 'e3-operator', 'sold') AS epoch`, [h.property, visitor.accountId], ops)).toEqual({ epoch: 2 });

    for (const p of [owner, broker, viewer]) {
      await expect(getPrivate(p.token, h.property)).rejects.toMatchObject(NOT_FOUND);
      expect((await listListings(p.token)).some((l) => [h.lease, h.sale].includes(l.id))).toBe(false);
    }
    await expect(getLead(broker.token, leadId)).rejects.toMatchObject(NOT_FOUND);
    await expect(transition(owner.token, h.sale, "active")).rejects.toMatchObject(NOT_FOUND);
    await expect(accept(otherAgent.token, pending.invite_token)).rejects.toMatchObject(NOT_FOUND);
    for (const slug of [h.leaseSlug, h.saleSlug]) expect(await live(slug)).toBeUndefined();
    // The new owner has the home, not the old offers or their leads.
    expect(await getPrivate(visitor.token, h.property)).toHaveLength(1);
    await expect(getLead(visitor.token, leadId)).rejects.toMatchObject(NOT_FOUND);
    expect((await listListings(visitor.token)).some((l) => [h.lease, h.sale].includes(l.id))).toBe(false);
    const fresh = await createListing(visitor.token, h.property, "lease");
    await expect(transition(visitor.token, fresh.listing_id, "active")).rejects.toMatchObject(conflict("dossier_needs_publication"));
    // Even with every row put back by hand, the epoch alone keeps the old grants out.
    await db.query(`INSERT INTO public.property_members (property_id, account_id, role, status, ownership_epoch, origin) VALUES ($1, $2, 'viewer', 'active', 1, 'operator')`, [h.property, viewer.accountId]);
    expect((await rows(`SELECT * FROM public.account_list_properties($1)`, [viewer.token])).some((p) => p.id === h.property)).toBe(false);
    // The last owner cannot be removed.
    const grant = await one<{ grant_id: string }>(`SELECT grant_id FROM public.property_members WHERE property_id = $1 AND role = 'property_owner' AND status = 'active'`, [h.property]);
    await expect(ops.query(`SELECT public.ops_member_revoke($1, 'e3-operator', 'test')`, [grant.grant_id])).rejects.toMatchObject({ code: "23514" });
  }, 60_000);

  it("gate 2: nobody invites themselves, raises their own role, or uses somebody else's invitation", async () => {
    const h = await home("invite");
    await expect(invite(owner.token, { property: h.property }, "viewer", owner.email.toUpperCase())).rejects.toMatchObject(rejected("self_invite"));
    await expect(invite(owner.token, { property: h.property }, "property_owner", "x@example.com")).rejects.toMatchObject(rejected("invalid_role"));
    await expect(invite(broker.token, { listing: h.lease }, "authorized_agent", broker.email)).rejects.toMatchObject(rejected("self_invite"));
    // The owner has no way into the broker's listing, by any door.
    await expect(invite(owner.token, { listing: h.lease }, "authorized_agent", "friend@example.com")).rejects.toMatchObject(NOT_FOUND);
    await expect(invite(broker.token, { listing: h.lease }, "viewer", "x@example.com", true)).rejects.toMatchObject(rejected("property_owner_required"));
    await expect(invite(owner.token, { property: h.property }, "viewer", "x@example.com", false, new Date(0))).rejects.toMatchObject(rejected("invalid_expiry"));
    await expect(invite(owner.token, {}, "viewer", "x@example.com")).rejects.toMatchObject(rejected("invalid_scope"));

    const i = await invite(owner.token, { property: h.property }, "viewer", viewer.email);
    await expect(accept(visitor.token, i.invite_token)).rejects.toMatchObject(NOT_FOUND);
    await expect(accept(owner.token, i.invite_token)).rejects.toMatchObject(NOT_FOUND);
    expect(await accept(viewer.token, i.invite_token)).toMatchObject([{ grant_id: i.grant_id, property_id: h.property, listing_id: null, role: "viewer" }]);
    await expect(accept(viewer.token, i.invite_token)).rejects.toMatchObject(NOT_FOUND); // once
    const again = await invite(owner.token, { property: h.property }, "viewer", viewer.email);
    await expect(accept(viewer.token, again.invite_token)).rejects.toMatchObject(conflict("already_member"));
    // An owner can turn a viewer into an agent; the old grant ends.
    const up = await invite(owner.token, { property: h.property }, "authorized_agent", viewer.email);
    await accept(viewer.token, up.invite_token);
    expect(await count("property_members", "property_id = $1 AND account_id = $2 AND status = 'active'", [h.property, viewer.accountId])).toBe(1);
    // Neither the address nor the secret is stored, nor visible to the operator role.
    const stored = JSON.stringify(await rows(`SELECT to_jsonb(m) FROM public.property_members m WHERE property_id = $1`, [h.property], db))
      + JSON.stringify(await rows(`SELECT detail FROM public.audit_events WHERE action LIKE 'member.%'`, [], db));
    for (const secret of [i.invite_token, again.invite_token, viewer.email]) expect(stored).not.toContain(secret);
    await expect(ops.query(`SELECT invite_token_hash FROM public.property_members`)).rejects.toMatchObject(DENIED);
  }, 60_000);

  // -------------------------------------------------------------------------
  // Lifecycle, visibility and new offers
  // -------------------------------------------------------------------------
  it("a new offer starts private, shares the home's tour, and becomes a valid public page", async () => {
    const h = await home("create");
    await expect(createListing(otherAgent.token, h.property, "lease")).rejects.toMatchObject(NOT_FOUND);
    await join(owner, { property: h.property }, "authorized_agent", otherAgent);
    for (const [title, price, code] of [["Căn T-0907", 1e7, "invalid_title"], ["Gọi 0912345678", 1e7, "invalid_title"], ["<b>x</b>", 1e7, "invalid_title"], ["Căn đẹp", 1.5, "invalid_money_vnd"]] as const) {
      await expect(rows(`SELECT * FROM public.listing_create_from_property($1, $2, 'lease', $3, $4)`, [otherAgent.token, h.property, title, price])).rejects.toMatchObject(rejected(code));
    }
    const created = await createListing(otherAgent.token, h.property, "lease", 12_500_000);
    expect(created.slug).toMatch(/^[a-z0-9-]+$/);
    expect(created.slug).not.toMatch(/0907|ch07/i);
    expect(await live(created.slug)).toBeUndefined();
    await transition(otherAgent.token, created.listing_id, "active");
    expect(await live(created.slug)).toBeUndefined(); // still private
    expect(await setVisibility(otherAgent.token, created.listing_id, "unlisted")).toMatchObject({ visibility: "unlisted" });
    expect(await live(created.slug)).toMatchObject({ noindex: true });
    await setVisibility(otherAgent.token, created.listing_id, "public");
    const page = (await live(created.slug))!;
    expect(page.noindex).toBe(false);
    expect(page.dossier_body.noindex ?? false).toBe(false);
    expect(listingDossierV1Schema.safeParse(page.dossier_body).error?.issues ?? []).toEqual([]);
    expect(page.dossier_body.fields.list_price).toMatchObject({ state: "confirmed", value: 12_500_000, frequency: "Monthly" });
    expect(page.dossier_body.fields.living_area).toMatchObject({ value: 62 });
    expect(JSON.stringify(page.dossier_body)).not.toMatch(/T-0907|CH07|Private Street/);
    expect(page.dossier_body.tour).toEqual((await live(h.saleSlug))!.dossier_body.tour);
    expect(await live(h.saleSlug)).toBeDefined();
  }, 60_000);

  it("PostgreSQL and TypeScript compile the same page from the same state", async () => {
    for (const precision of ["floor_band", "exact"] as const) {
      const h = await home(`parity-${precision.slice(0, 2)}`, precision);
      const leaseQ = await question(h.leaseSlug, "deposit_months");
      const advanceQ = await question(h.leaseSlug, "advance_payment_months");
      for (const [q, value] of [[leaseQ, 2], [advanceQ, 1]] as const) {
        const input = { key: `parity-${q}`, state: "confirmed", value, text: "Theo hợp đồng" };
        const preview = await answerSql(broker.token, q, "publish", input);
        await answerSql(broker.token, q, "publish", { ...input, confirmation: preview.confirmation });
      }
      const c = await db.connect();
      try {
        for (const [listing, visibility] of [[h.sale, "public"], [h.lease, "public"], [h.lease, "unlisted"]] as const) {
          await c.query("BEGIN");
          await c.query(`UPDATE public.listings SET visibility = $2 WHERE id = $1`, [listing, visibility]);
          const now = new Date("2027-01-02T03:04:05.678Z");
          const state = (await readCompileStates(c, h.property, listing, now)).get(listing)!;
          const sql = await one<{ body: ListingDossierV1 }>(`SELECT public.dossier__compile($1::jsonb, NULL, $2) AS body`, [JSON.stringify(state), now], c);
          await c.query("ROLLBACK");
          expect(sql.body).toEqual(JSON.parse(JSON.stringify(compileListingDossier({ listingId: listing, state, now }))));
          if (listing === h.lease) expect(sql.body.calc.move_in_total).toMatchObject({ value: 45_000_000 });
          expect(sql.body.noindex ?? false).toBe(visibility !== "public");
        }
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
    }
  }, 60_000);

  it("a stale revision, an impossible move and the owner's closing of the home are all refused or complete", async () => {
    const h = await home("cycle");
    const seen = await revision(h.lease);
    await transition(broker.token, h.lease, "paused");
    await transition(broker.token, h.lease, "active");
    await expect(transition(broker.token, h.lease, "paused", false, seen)).rejects.toMatchObject(conflict("listing_changed"));
    await expect(transition(broker.token, h.lease, "sold")).rejects.toMatchObject(conflict("invalid_transition"));
    await expect(transition(broker.token, h.lease, "expired")).rejects.toMatchObject(rejected("invalid_transition"));

    // The owner's sale closes the home; the broker's lease goes with it, after a warning.
    await expect(transition(owner.token, h.sale, "sold")).rejects.toMatchObject(conflict("confirm_property_closure"));
    expect(await transition(owner.token, h.sale, "sold", true)).toMatchObject({ lifecycle: "sold", also_archived: [h.lease] });
    for (const slug of [h.saleSlug, h.leaseSlug]) expect(await live(slug)).toBeUndefined();
    await expect(createListing(broker.token, h.property, "lease")).rejects.toMatchObject(conflict("property_closed"));
    await expect(createListing(owner.token, h.property, "lease", 1e7, true)).rejects.toMatchObject(conflict("property_closed"));

    // A let home can be offered again once its owner says so; a broker cannot decide that.
    const r = await home("rented");
    const own = await createListing(owner.token, r.property, "lease");
    await transition(owner.token, own.listing_id, "active");
    expect(await transition(owner.token, own.listing_id, "rented", true)).toMatchObject({ lifecycle: "rented", also_archived: [r.lease] });
    expect(await live(r.saleSlug)).toBeDefined();
    await expect(createListing(broker.token, r.property, "lease", 1e7, true)).rejects.toMatchObject(conflict("property_closed"));
    await expect(createListing(owner.token, r.property, "lease")).rejects.toMatchObject(conflict("property_closed"));
    expect((await createListing(owner.token, r.property, "lease", 1e7, true)).listing_id).toBeTruthy();
    // A broker's own closed deal says nothing about the home.
    const b = await home("broker-let");
    expect(await transition(broker.token, b.lease, "rented")).toMatchObject({ lifecycle: "rented", also_archived: [] });
    expect(await one(`SELECT availability_hold FROM public.properties WHERE id = $1`, [b.property])).toEqual({ availability_hold: null });
  }, 60_000);

  // -------------------------------------------------------------------------
  // Answers
  // -------------------------------------------------------------------------
  it("answers are private by default, idempotent, previewed, and refuse stale or private content", async () => {
    const h = await home("answers");
    const version = (await live(h.leaseSlug))!.dossier_version;
    const privateQ = await question(h.leaseSlug, "pet_policy", "Nuôi mèo?", "asker@example.com");
    const key = "answer-key-0001";
    const first = await answerSql(broker.token, privateQ, "answer", { key });
    expect(first).toMatchObject({ outcome: "answered", dossier_version: version, notified_askers: 1, fact_id: null });
    expect(await answerSql(broker.token, privateQ, "answer", { key })).toEqual(first);
    await expect(answerSql(broker.token, privateQ, "answer", { key, text: "Khác" })).rejects.toMatchObject(conflict("idempotency_conflict"));
    await expect(answerSql(broker.token, privateQ, "answer")).rejects.toMatchObject(conflict("question_already_closed"));
    expect(await count("notification_outbox", "template = 'asker_answer' AND payload ->> 'question_id' = $1", [privateQ])).toBe(1);
    expect(JSON.stringify((await live(h.leaseSlug))!.dossier_body)).not.toContain("Có, được.");
    // A key belongs to its account; a retry needs the same authority as the first call.
    await expect(answerSql(owner.token, privateQ, "answer", { key })).rejects.toMatchObject(NOT_FOUND);

    const q = await question(h.leaseSlug, "deposit_months");
    const publish = (over: Record<string, unknown> = {}) => answerSql(broker.token, q, "publish", { key: "publish-key-01", state: "confirmed", value: 2, text: "Hai tháng", ...over });
    await expect(publish({ fact: randomUUID() })).rejects.toMatchObject(conflict("stale_fact"));
    await expect(publish({ version: version + 5 })).rejects.toMatchObject(conflict("stale_dossier_version"));
    for (const text of ["Gọi 0912 345 678", "a@b.vn", "Căn T-0907", "tầng của CH07", "https://x.vn"]) await expect(publish({ text }), text).rejects.toMatchObject(rejected("private_answer_content"));
    await expect(publish({ text: "<script>" })).rejects.toMatchObject(rejected("invalid_answer_text"));
    const preview = await publish();
    expect(preview).toMatchObject({ outcome: "preview", answer: "Hai tháng", display: { vi: expect.stringContaining("2"), en: expect.stringContaining("2") } });
    expect((await live(h.leaseSlug))!.dossier_version).toBe(version); // a preview writes nothing
    // The confirmation covers exactly what was shown, to exactly this account.
    await expect(publish({ text: "Ba tháng", confirmation: preview.confirmation })).rejects.toMatchObject(conflict("confirmation_mismatch"));
    const beforePublish = await revision(h.lease);
    const done = await publish({ confirmation: preview.confirmation });
    await expect(app.query("SELECT public.account_update_listing_facts($1,$2,$3,$4)",
      [broker.token, h.lease, beforePublish, { deposit_months: 3 }])).rejects.toMatchObject(conflict("listing_changed"));
    expect(done).toMatchObject({ outcome: "published", dossier_version: version + 1 });
    expect(await publish({ confirmation: preview.confirmation, version, fact: null }).catch((e: Error) => e.message)).toBe("idempotency_conflict");
    const page = (await live(h.leaseSlug))!.dossier_body;
    expect(page.fields.deposit_months).toMatchObject({ state: "confirmed", value: 2, provenance: "owner_qa_reply" });
    expect(page.faq.some((f) => f.answer.vi === "Hai tháng")).toBe(true);
    expect(await count("audit_events", "action = 'question.published' AND subject_id = $1", [q])).toBe(1);

    // Two people answering at once: one wins, the other hears that it is closed.
    await join(broker, { listing: h.lease }, "authorized_agent", agent);
    const raced = await question(h.leaseSlug, null, "Có ồn không?");
    const race = await Promise.allSettled([broker, agent].map((p) => answerSql(p.token, raced, "answer")));
    expect(race.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(race.find((r) => r.status === "rejected")).toMatchObject({ reason: conflict("question_already_closed") });
  }, 60_000);

  // -------------------------------------------------------------------------
  // Gate 3: OD-E6
  // -------------------------------------------------------------------------
  const page = async (raw: string, cookie: string | null, sp: Record<string, string> = {}) => {
    requestHeaders.current = new Headers(cookie ? { cookie } : {});
    return OwnerReplyPage({ params: Promise.resolve({ token: raw }), searchParams: Promise.resolve(sp) })
      .then((el) => renderToStaticMarkup(el), (e: Error) => e.message);
  };
  const questionPage = async (id: string, cookie: string | null) => {
    requestHeaders.current = new Headers(cookie ? { cookie } : {});
    return QuestionPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) })
      .then((el) => renderToStaticMarkup(el), (e: Error) => e.message);
  };
  const post = async (cookie: string | null, body: Record<string, unknown>) => {
    const res = await replyPost(new Request(`${ORIGIN}/api/questions/reply`, {
      method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
    }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("gate 3 / OD-E6: a reply link asks for sign-in and tells nobody else anything", async () => {
    const h = await home("reply");
    const q = await question(h.leaseSlug, "deposit_months", "Câu hỏi riêng tư");
    const raw = await link(q);
    const unknown = generateReplyTokenPair().rawToken;
    const expired = await link(q, new Date(Date.now() - 1000));
    for (const t of [raw, unknown, expired]) {
      expect(await page(t, null)).toBe(`REDIRECT /signin?next=${encodeURIComponent(`/reply/${t}`)}`);
      expect(await page(t, "better-auth.session_token=forged.signature")).toBe(`REDIRECT /signin?next=${encodeURIComponent(`/reply/${t}`)}`);
    }
    const dead = await page(unknown, visitor.cookie);
    expect(dead).toContain('data-testid="reply-expired"');
    const generic = (html: string, t: string) => html.replaceAll(t, "TOKEN");
    for (const [t, cookie] of [[raw, visitor.cookie], [raw, owner.cookie], [expired, broker.cookie], [unknown, broker.cookie]] as const) {
      const html = await page(t, cookie);
      expect(html).not.toMatch(/Câu hỏi riêng tư|deposit/);
      expect(generic(html, t)).toBe(generic(dead, unknown));
    }
    const body = { token: raw, action: "reply", answer_text: "Hai tháng", expected_dossier_version: 1, idempotency_key: "reply-key-0001" };
    const out = await post(null, body);
    expect(out).toMatchObject({ status: 401, body: { error: "signin_required" } });
    expect(await post(null, { ...body, token: unknown })).toEqual(out);
    const foreign = await post(visitor.cookie, body);
    expect(foreign).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect(await post(broker.cookie, { ...body, token: unknown })).toEqual(foreign);
    expect(await post(owner.cookie, body)).toEqual(foreign);
    // Reading changed nothing.
    expect(await one(`SELECT status, answer_text FROM public.listing_questions WHERE id = $1`, [q])).toEqual({ status: "open", answer_text: null });
    expect(await count("question_reply_tokens", "question_id = $1 AND used_at IS NOT NULL", [q])).toBe(0);
  }, 60_000);

  it("gate 3 / OD-E6: the lister publishes a confirmed term from the link, as mirasa_app", async () => {
    const h = await home("reply-ok");
    const q = await question(h.leaseSlug, "deposit_months", "Cọc mấy tháng?");
    const raw = await link(q);
    // The link leads its reader to the question in their account.
    expect(await page(raw, broker.cookie)).toBe(`REDIRECT /account/questions/${q}`);
    expect(await questionPage(q, broker.cookie)).toContain("Cọc mấy tháng?");
    const view = (await createPgQuestionStore().getReplyView(broker.token, raw))!;
    expect(view).toMatchObject({ canPublish: true, status: "open", fieldKey: "deposit_months" });
    const body = { token: raw, action: "reply", answer_text: "Hai tháng", promote: true, fact_state: "confirmed", fact_value: 2,
      expected_dossier_version: view.dossierVersion, expected_fact_id: view.currentFactId, idempotency_key: "reply-key-0002" };
    const preview = await post(broker.cookie, body);
    expect(preview).toMatchObject({ status: 200, body: { ok: true, action: "preview" } });
    const done = await post(broker.cookie, { ...body, confirmation: preview.body.confirmation });
    expect(done).toMatchObject({ status: 200, body: { ok: true, action: "published", dossier_version: view.dossierVersion + 1 } });
    // A double tap returns the first result.
    expect(await post(broker.cookie, { ...body, confirmation: preview.body.confirmation })).toEqual(done);
    expect((await live(h.leaseSlug))!.dossier_body.fields.deposit_months).toMatchObject({ state: "confirmed", value: 2 });
    expect((await one<{ actor: string }>(`SELECT actor FROM public.audit_events WHERE action = 'question.published' AND subject_id = $1`, [q])).actor).toBe(`account:${broker.accountId}`);
    // Opened again, it shows what was answered.
    expect(await page(raw, broker.cookie)).toBe(`REDIRECT /account/questions/${q}`);
    const closed = await questionPage(q, broker.cookie);
    expect(closed).toContain('data-testid="question-closed"');
    expect(closed).toContain("Hai tháng");
  }, 60_000);

  it("gate 3: a fact about the home needs its owner, and then reaches every offer", async () => {
    const h = await home("owner-fact");
    const brokerQ = await question(h.leaseSlug, "living_area");
    const brokerLink = await link(brokerQ);
    expect(await createPgQuestionStore().getReplyView(broker.token, brokerLink)).toMatchObject({ canPublish: false });
    const v = (await live(h.leaseSlug))!.dossier_version;
    expect(await answerByLink(createPgQuestionStore(), { sessionToken: broker.token, rawToken: brokerLink, answerText: "63,5 m²", promote: true, factValue: 63.5, expectedDossierVersion: v }))
      .toMatchObject({ ok: false, error: "property_owner_required" });
    const ownQ = await question(h.saleSlug, "living_area");
    const ownLink = await link(ownQ);
    const sale = (await live(h.saleSlug))!.dossier_version;
    expect(await answerByLink(createPgQuestionStore(), { sessionToken: owner.token, rawToken: ownLink, answerText: "63,5 m²", promote: true, factValue: 63.5, expectedDossierVersion: sale }))
      .toMatchObject({ ok: true, action: "published" });
    for (const slug of [h.saleSlug, h.leaseSlug]) expect((await live(slug))!.dossier_body.fields.living_area).toMatchObject({ value: 63.5 });
    expect((await live(h.leaseSlug))!.dossier_body.faq.some((f) => f.answer.vi === "63,5 m²")).toBe(false);
  }, 60_000);

  it("notifications go to the people who work the listing, and stop when they no longer do", async () => {
    const h = await home("notify");
    const agentGrant = await join(broker, { listing: h.lease }, "authorized_agent", agent);
    const leadId = await lead(h.leaseSlug);
    const q = await question(h.leaseSlug, "pet_policy");
    const sent = await rows<{ id: string; recipient_account_id: string; template: string; payload: Record<string, unknown> }>(
      `SELECT id, recipient_account_id, template, payload FROM public.notification_outbox WHERE payload ->> 'listing_id' = $1 AND template LIKE 'owner_%'`, [h.lease], db);
    const to = (template: string) => sent.filter((r) => r.template === template).map((r) => r.recipient_account_id).sort();
    expect(to("owner_new_lead")).toEqual([broker.accountId, agent.accountId].sort());
    expect(to("owner_first_question")).toEqual([broker.accountId, agent.accountId].sort());
    expect(sent.some((r) => r.recipient_account_id === owner.accountId)).toBe(false);

    await asWorker(async () => {
      const resolver = createPgNotificationContextResolver("ops");
      const claim = await createPgOutboxStore("ops").claimDue({ limit: 200, claimId: randomUUID(), leaseUntil: new Date(Date.now() + 60_000), now: new Date() });
      const row = (account: string) => claim.find((r) => r.recipient_account_id === account && r.payload.question_id === q)!;
      expect(await resolver.resolve(row(broker.accountId))).toMatchObject({ ok: true, context: { recipientEmail: broker.email } });
      expect(await resolver.resolve(row(agent.accountId))).toMatchObject({ ok: true, context: { recipientEmail: agent.email } });
      await revoke(broker.token, agentGrant);
      expect(await resolver.resolve(row(agent.accountId))).toMatchObject({ ok: false, retryable: false });
      const notice = claim.find((r) => r.recipient_account_id === broker.accountId && r.payload.lead_id === leadId)!;
      expect(await resolver.resolve(notice)).toMatchObject({ ok: true });
      await db.query("UPDATE public.leads SET retain_until = now() WHERE id = $1", [leadId]);
      expect(await resolver.resolve(notice)).toMatchObject({ ok: false, retryable: false });
      await db.query("UPDATE public.listing_questions SET first_asked_at = now() - interval '13 months' WHERE id = $1", [q]);
      expect(await resolver.resolve(row(broker.accountId))).toMatchObject({ ok: false, retryable: false });
      await expect(app.query("SELECT * FROM public.account_get_question($1, $2)", [broker.token, q])).rejects.toMatchObject(NOT_FOUND);
      expect((await rows("SELECT * FROM public.account_list_questions($1,$2)", [broker.token, h.lease])).some(r => r.question_id === q)).toBe(false);
      expect(await question(h.leaseSlug, "pet_policy")).not.toBe(q);
    });
  }, 60_000);
});
