/**
 * Slice E0 gates (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §6.6), migration 012.
 *
 * Everything runs on a real PostgreSQL 17 cluster with the real login roles: the
 * "app" assertions connect AS mirasa_app. Two databases share the cluster: a clean
 * 001..012 install, and an 001..011 database with live rows that is upgraded.
 * Skipped without PG17 binaries locally; required when CI or MIRASA_REQUIRE_PG17=1.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import zr3FixtureJson from "../../contracts/fixtures/zr3-1615.listing.json";
import { resolveAuthSessionFromHeaders, type AuthSession } from "@/app/api/account/_lib/session";
import { createPgAccountStore } from "@/app/api/account/_lib/store";
import { handleCompleteSignupPost } from "@/app/api/account/complete-signup/handler";
import { handleAccountSummaryGet } from "@/app/api/account/summary/handler";
import { POST as authPost } from "@/app/api/auth/[...all]/route";
import { handleBudgetAlertCron } from "@/app/api/cron/budget-alert/handler";
import { handleMiraTurnPost } from "@/app/api/mira/turn/handler";
import { resetBetterAuthForTest, setOtpSenderForTest } from "@/lib/auth/better-auth";
import { closeAllPools } from "@/lib/db/pool";
import { createPgIntakeStore } from "@/lib/intake/store";
import { handleLeadsPost, loadOwnerLead } from "@/lib/leads/service";
import { getAccountBalances } from "@/lib/ledger";
import { normalizeForMatching } from "@/lib/mira/normalize";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { handleOutboxCronPost } from "@/lib/notify/cron-handler";
import { computeQuestionDedupeHash, createPgQuestionStore, handleQuestionsPost } from "@/lib/questions/service";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import { createRecordingTransport } from "@/lib/turn";
import { createPgUploadStore } from "@/lib/uploads/store";
import { loadMigrationFiles, runMigrations } from "../scripts/migrate.mjs";
import { answerByLink } from "./session-fixture";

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
    throw new Error("PostgreSQL 17 binaries are required for the E0 grant gates.");
  }
  console.warn("[e0-grants] PostgreSQL 17 not found; skipping.");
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
const silent = { log: () => undefined };
const HTTP_ORIGIN = "http://127.0.0.1:3110";
const HTTPS_ORIGIN = "https://mirasa.test";
const PEPPER = "e0-test-identity-pepper-0123456789";
const CRON_SECRET = "e0-test-cron-secret-0123456789abcdef";
const DIGEST = "d".repeat(64);
const DENIED = { code: "42501" };
const NO_SESSION = { code: "28000", message: "session_invalid" };
const ZR3 = zr3FixtureJson as unknown as ListingDossierV1;
const token = () => randomBytes(24).toString("base64url");

const LEAD_SQL = `SELECT * FROM public.lead_create($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`;
interface LeadArgs {
  slug: string; session: string | null; visitor: string | null; name: string; phone: string | null; email: string | null;
  context: Record<string, unknown> | null; conversation: string | null; noticeVersion: string | null; digest: string | null; hash: Buffer;
}
function leadParams(over: Partial<LeadArgs> = {}): unknown[] {
  const a: LeadArgs = {
    slug: "e0-live", session: null, visitor: randomUUID(), name: "Lan", phone: "+84911111111", email: null,
    context: null, conversation: null, noticeVersion: "v1", digest: DIGEST, hash: randomBytes(32), ...over,
  };
  return [a.slug, a.session, a.visitor, a.name, a.phone, a.email, null, null, null, "page_form", a.context, a.conversation,
    a.noticeVersion, a.digest, a.hash, randomBytes(32), "vi"];
}

const QUESTION_SQL = `SELECT * FROM public.question_create_or_join($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`;
interface QuestionArgs {
  slug: string; session: string | null; visitor: string | null; conversation: string | null; text: string; field: string | null; email: string | null;
}
function questionParams(over: Partial<QuestionArgs> = {}): unknown[] {
  const a: QuestionArgs = { slug: "e0-live", session: null, visitor: randomUUID(), conversation: null, text: "Phí quản lý?", field: null, email: null, ...over };
  return [a.slug, a.session, a.visitor, a.conversation, a.text, normalizeForMatching(a.text), a.field, "vi", a.email,
    a.email && "notify/1", a.email && DIGEST];
}

describe.skipIf(!PG_AVAILABLE)("E0 grant hygiene on real PG17", () => {
  const saved = { ...process.env };
  let rootDir = "";
  let dataDir = "";
  let url: (user: string, db?: string) => string;
  const pools: Pool[] = [];
  let superPool: Pool;
  let app: Pool;
  let auth: Pool;
  let ops: Pool;
  let owner: Person;
  let other: Person;
  let liveId = "";
  let otherListingId = "";
  const rateLimitExecutor = createInMemoryRateLimitExecutor();
  let ipSeq = 1;

  interface Person { userId: string; email: string; cookie: string; token: string; accountId: string }

  const pool = (user: string, db = "mirasa", max = 10) => {
    const p = new Pool({ connectionString: url(user, db), max });
    pools.push(p);
    return p;
  };

  beforeAll(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-e0-"));
    dataDir = path.join(rootDir, "pgdata");
    const sock = path.join(rootDir, "sock");
    mkdirSync(sock, { mode: 0o700 });
    const port = await freePort();
    execFileSync(pgBin("initdb")!, ["-D", dataDir, "-U", "mirasa_super", "--encoding=UTF8", "--locale=C", "--auth=trust"], { stdio: "pipe" });
    writeFileSync(
      path.join(dataDir, "postgresql.auto.conf"),
      [`listen_addresses = '127.0.0.1'`, `port = ${port}`, `unix_socket_directories = '${sock}'`, "max_connections = 80", "fsync = off", "synchronous_commit = off", "full_page_writes = off"].join("\n") + "\n",
    );
    execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-l", path.join(rootDir, "pg.log"), "-w", "start"], { stdio: "pipe" });
    const psql = (db: string, sql: string) =>
      execFileSync(pgBin("psql")!, ["-h", "127.0.0.1", "-p", String(port), "-U", "mirasa_super", "-d", db, "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: "pipe" });
    // Same role layout as the deployment bootstrap: plain logins, no shared membership.
    psql("postgres", `CREATE ROLE mirasa_owner NOLOGIN; CREATE ROLE mirasa_migrate LOGIN IN ROLE mirasa_owner;
      CREATE ROLE mirasa_app LOGIN; CREATE ROLE mirasa_ops LOGIN; CREATE ROLE mirasa_auth LOGIN;`);
    for (const db of ["mirasa", "mirasa_upgrade"]) {
      psql("postgres", `CREATE DATABASE ${db} OWNER mirasa_owner`);
      psql(db, "CREATE EXTENSION pgcrypto; CREATE EXTENSION citext; REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO mirasa_owner;");
    }
    url = (user, db = "mirasa") => `postgresql://${user}@127.0.0.1:${port}/${db}`;
    await runMigrations({ databaseUrl: url("mirasa_migrate"), dir: MIGRATIONS, logger: silent });
    superPool = pool("mirasa_super");
    app = pool("mirasa_app");
    auth = pool("mirasa_auth");
    ops = pool("mirasa_ops");

    Object.assign(process.env, {
      MIRASA_ENV: "development",
      BETTER_AUTH_SECRET: "e0-e2e-better-auth-secret-32chars-min",
      MIRASA_PILOT_OWNER_ONLY: "0",
      DATABASE_URL: url("mirasa_app"),
      AUTH_DATABASE_URL: url("mirasa_auth"),
      OPS_DATABASE_URL: url("mirasa_ops"),
      IDENTITY_PEPPER: PEPPER,
      CRON_SECRET,
    });
    for (const key of ["TURNSTILE_SECRET_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "RESEND_API_KEY"]) delete process.env[key];
    useOrigin(HTTP_ORIGIN);

    owner = await signUp();
    other = await signUp();
    liveId = await listing("e0-live", owner.accountId);
    otherListingId = await listing("e0-other", other.accountId);
  }, 120_000);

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

  function useOrigin(origin: string) {
    process.env.APP_ORIGIN = origin;
    process.env.BETTER_AUTH_URL = origin;
    resetBetterAuthForTest();
  }

  /** Real email OTP sign-in through the Better Auth route; returns the browser cookie. */
  async function signIn(origin: string, email = `u-${randomUUID().slice(0, 8)}@example.com`): Promise<Person> {
    let otp = "";
    setOtpSenderForTest(async (p) => {
      otp = p.otp;
    });
    const headers = { Origin: origin, "Content-Type": "application/json", "x-forwarded-for": `198.51.100.${ipSeq++}` };
    const post = (route: string, body: unknown) =>
      authPost(new Request(`${origin}/api/auth/${route}`, { method: "POST", headers, body: JSON.stringify(body) }));
    expect((await post("email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(200);
    const res = await post("sign-in/email-otp", { email, otp });
    expect(res.status).toBe(200);
    const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const row = await auth.query<{ token: string; user_id: string }>(
      `SELECT s.token, s.user_id FROM public.ba_session s JOIN public.ba_user u ON u.id = s.user_id WHERE u.email = $1 ORDER BY s.created_at DESC LIMIT 1`,
      [email],
    );
    return { userId: row.rows[0]!.user_id, email, cookie, token: row.rows[0]!.token, accountId: "" };
  }

  async function signUp(origin = HTTP_ORIGIN): Promise<Person> {
    const person = await signIn(origin);
    const res = await handleCompleteSignupPost(
      new Request(`${origin}/api/account/complete-signup`, {
        method: "POST",
        headers: { origin, cookie: person.cookie, "x-forwarded-for": `203.0.113.${ipSeq++}` },
        body: JSON.stringify({ locale: "vi" }),
      }),
      { rateLimitExecutor, rateLimitSecret: PEPPER },
    );
    expect(await res.json()).toMatchObject({ ok: true, grant_status: "granted" });
    const account = await app.query<{ id: string }>(`SELECT id FROM public.accounts WHERE auth_user_id = $1`, [person.userId]);
    return { ...person, accountId: account.rows[0]!.id };
  }

  async function listing(slug: string, ownerId: string, { status = "published", dossier = true } = {}, db = superPool): Promise<string> {
    const res = await db.query<{ id: string }>(
      `INSERT INTO public.listings (slug, owner_account_id, site_id, status, title, property_type, dossier_version)
       VALUES ($1, $2, $1, $3, $1, 'ResidentialLease', 1) RETURNING id`,
      [slug, ownerId, status],
    );
    const id = res.rows[0]!.id;
    if (dossier) {
      await db.query(`INSERT INTO public.listing_dossiers (listing_id, version, body, sha256) VALUES ($1, 1, $2, $3)`, [id, JSON.stringify({ ...ZR3, listing_key: id, slug, version: 1 }), DIGEST]);
      // A page is only served together with the tour it was compiled from (migration 020).
      const sha = ZR3.tour!.bundle_sha256;
      await db.query(
        `WITH b AS (INSERT INTO public.tour_bundles (listing_id, version, content_sha256, storage_prefix, manifest, initial_bytes, publication_key, approved_input_sha256)
           VALUES ($1::uuid, 1, $2, $3, '{"files": []}', 1, $4, $2) RETURNING id)
         UPDATE public.listings SET current_bundle_id = b.id FROM b WHERE listings.id = $1::uuid`, [id, sha, `public/tours/${id}/${sha}/`, `e0-${id}`]);
    }
    return id;
  }

  async function conversation(accountId: string, listingId: string): Promise<string> {
    const res = await app.query<{ id: string }>(`INSERT INTO public.conversations (account_id, listing_id) VALUES ($1, $2) RETURNING id`, [accountId, listingId]);
    return res.rows[0]!.id;
  }

  const resolveSession = (req: Request) => resolveAuthSessionFromHeaders(req.headers);
  const postOptions = () => ({
    turnstileVerifier: async () => ({ ok: true as const, mode: "verified" as const }),
    rateLimitExecutor: createInMemoryRateLimitExecutor(),
    rateLimitSecret: PEPPER,
    resolveSession,
  });
  const request = (route: string, body: Record<string, unknown>, cookie?: string) =>
    new Request(`${HTTP_ORIGIN}/api/${route}`, {
      method: "POST",
      headers: { Origin: HTTP_ORIGIN, "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ turnstile_token: "stub", ...body }),
    });
  const postLead = (body: Record<string, unknown>, cookie?: string) =>
    handleLeadsPost(request("leads", { slug: "e0-live", name: "Lan", consent_accepted: true, ...body }, cookie), postOptions());
  const postQuestion = (body: Record<string, unknown>, cookie?: string) =>
    handleQuestionsPost(request("questions", { slug: "e0-live", ...body }, cookie), postOptions());
  const summary = async (cookie: string, origin = HTTP_ORIGIN) =>
    (await handleAccountSummaryGet(new Request(`${origin}/api/account/summary?account_id=${other?.accountId}`, { headers: { cookie } }))).json();
  const count = async (table: string, where = "true", params: unknown[] = []) =>
    (await superPool.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table} WHERE ${where}`, params)).rows[0]!.n;

  // -------------------------------------------------------------------------
  // Migration
  // -------------------------------------------------------------------------

  /** Every privilege held by a runtime role or PUBLIC, one string per grant. */
  async function acl(db: Pool): Promise<Set<string>> {
    const res = await db.query<{ line: string }>(
      `WITH grants AS (
         SELECT c.relname::text AS object, a.grantee, a.privilege_type
           FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = 'public'::regnamespace
         UNION ALL
         SELECT c.relname::text || '.' || t.attname, a.grantee, a.privilege_type
           FROM pg_class c JOIN pg_attribute t ON t.attrelid = c.oid, aclexplode(t.attacl) a WHERE c.relnamespace = 'public'::regnamespace
         UNION ALL
         SELECT p.oid::regprocedure::text, a.grantee, a.privilege_type
           FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
          WHERE p.pronamespace = 'public'::regnamespace
            AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e'))
       SELECT CASE WHEN grantee = 0 THEN 'PUBLIC' ELSE grantee::regrole::text END || ' ' || privilege_type || ' ' || object AS line
         FROM grants WHERE grantee = 0 OR grantee::regrole::text IN ('mirasa_app', 'mirasa_auth', 'mirasa_ops')`,
    );
    return new Set(res.rows.map((r) => r.line));
  }

  it("clean 001..012 is idempotent on a second run", async () => {
    const files = loadMigrationFiles(MIGRATIONS);
    expect(files.at(11)?.version).toBe(E0);
    expect(await runMigrations({ databaseUrl: url("mirasa_migrate"), dir: MIGRATIONS, logger: silent })).toEqual({
      newlyApplied: 0, skipped: files.length, total: files.length,
    });
  });

  it("upgrades a live 001..011 database, refuses ACL drift, and changes exactly the intended privileges", async () => {
    const dir011 = path.join(rootDir, "migrations-011");
    const dir012 = path.join(rootDir, "migrations-012");
    mkdirSync(dir011);
    mkdirSync(dir012);
    for (const f of loadMigrationFiles(MIGRATIONS).filter((m) => m.version <= E0)) {
      if (f.version < E0) copyFileSync(f.fullPath, path.join(dir011, f.version));
      copyFileSync(f.fullPath, path.join(dir012, f.version));
    }
    const migrate = (dir: string) => runMigrations({ databaseUrl: url("mirasa_migrate", "mirasa_upgrade"), dir, logger: silent });
    expect(await migrate(dir011)).toMatchObject({ newlyApplied: 11 });
    const db = pool("mirasa_super", "mirasa_upgrade", 2);
    const oldApp = pool("mirasa_app", "mirasa_upgrade", 2);

    // Rows written by the pre-E0 app: direct inserts, app-side dedupe hash.
    const acct = await db.query<{ id: string }>(`INSERT INTO public.accounts (email, status) VALUES ('old@example.com', 'verified') RETURNING id`);
    const id = await listing("old-live", acct.rows[0]!.id, {}, db);
    const text = "Có chỗ để xe đạp không?";
    const oldQuestion = await oldApp.query<{ id: string }>(
      `INSERT INTO public.listing_questions (listing_id, question_text, dedupe_hash) VALUES ($1, $2, $3) RETURNING id`,
      [id, text, computeQuestionDedupeHash({ fieldKey: null, scrubbedText: text, dossierVersion: 1 })],
    );
    const hash = randomBytes(32);
    await oldApp.query(
      `INSERT INTO public.leads (listing_id, visitor_id, name, phone_e164, source, consent_notice_version, consent_notice_digest, consented_at, contact_hash)
       VALUES ($1, gen_random_uuid(), 'Old', '+84900000000', 'page_form', 'v1', 'd', now(), $2)`,
      [id, hash],
    );
    expect((await oldApp.query(`SELECT phone_e164 FROM public.leads`)).rows).toHaveLength(1); // the hole being closed

    // A manual grant the migrations do not know about must stop the cutover whole.
    await db.query(`GRANT SELECT (phone_e164) ON public.leads TO PUBLIC`);
    await expect(migrate(dir012)).rejects.toThrow(/mirasa_app still has privileges on public\.leads/);
    expect((await db.query(`SELECT to_regprocedure('public.account_list_listings(text)') AS f`)).rows[0]).toEqual({ f: null });
    await db.query(`REVOKE SELECT (phone_e164) ON public.leads FROM PUBLIC`);

    const before = await acl(db);
    expect(await migrate(dir012)).toMatchObject({ newlyApplied: 1, skipped: 11 });
    expect(await migrate(dir012)).toMatchObject({ newlyApplied: 0, skipped: 12 });
    const after = await acl(db);

    // mirasa_auth, mirasa_ops and PUBLIC appear in neither list: nothing changed for them.
    expect([...after].filter((g) => !before.has(g)).sort()).toEqual([
      "mirasa_app EXECUTE account_list_leads(text,integer)",
      "mirasa_app EXECUTE account_list_listings(text)",
      "mirasa_app EXECUTE lead_create(text,text,uuid,text,text,text,text,text,text,text,jsonb,uuid,text,text,bytea,bytea,text)",
      "mirasa_app EXECUTE question_create_or_join(text,text,uuid,uuid,text,text,text,text,text,text,text)",
      "mirasa_app SELECT accounts.auth_user_id",
      "mirasa_app SELECT accounts.grant_status",
      "mirasa_app SELECT accounts.id",
      "mirasa_app SELECT accounts.lister_kind",
      "mirasa_app SELECT accounts.role",
      "mirasa_app SELECT accounts.status",
    ]);
    expect([...before].filter((g) => !after.has(g)).sort()).toEqual([
      "mirasa_app EXECUTE account_list_owned_listings(uuid)",
      "mirasa_app EXECUTE account_list_recent_leads(uuid,integer)",
      "mirasa_app EXECUTE lock_question_listing(text)",
      "mirasa_app INSERT leads",
      "mirasa_app INSERT listing_questions",
      "mirasa_app INSERT question_askers",
      "mirasa_app SELECT accounts",
      "mirasa_app SELECT leads",
      "mirasa_app SELECT listing_questions",
      "mirasa_app SELECT question_askers",
      "mirasa_app UPDATE question_askers.notice_digest",
      "mirasa_app UPDATE question_askers.notice_version",
      "mirasa_app UPDATE question_askers.notify_consented_at",
      "mirasa_app UPDATE question_askers.notify_email",
    ]);

    // Existing rows keep deduplicating through the new entry points.
    expect((await oldApp.query(QUESTION_SQL, questionParams({ slug: "old-live", text }))).rows[0]).toMatchObject({ question_id: oldQuestion.rows[0]!.id, created: false });
    expect((await oldApp.query(LEAD_SQL, leadParams({ slug: "old-live", hash }))).rows).toEqual([{ created: false, lead_id: null }]);
  });

  // -------------------------------------------------------------------------
  // Gates 1-4: direct access
  // -------------------------------------------------------------------------

  it.each([
    `SELECT phone_e164 FROM public.leads`,
    `SELECT count(*) FROM public.leads`,
    `INSERT INTO public.leads (name) VALUES ('x')`,
    `UPDATE public.leads SET status = 'spam'`,
    `SELECT email FROM public.accounts`,
    `SELECT * FROM public.accounts`,
    `SELECT id FROM public.accounts WHERE email = 'a@example.com'`,
    `SELECT display_name, signup_ip_hash FROM public.accounts`,
    `SELECT notify_email FROM public.question_askers`,
    `SELECT asker_key FROM public.question_askers`,
    `UPDATE public.question_askers SET notify_email = 'evil@example.com'`,
    `SELECT * FROM public.listing_questions`,
    `SELECT id FROM public.listing_questions`,
    `INSERT INTO public.listing_questions (question_text) VALUES ('x')`,
    `SELECT * FROM public.account_list_owned_listings(gen_random_uuid())`,
    `SELECT * FROM public.account_list_recent_leads(gen_random_uuid(), 5)`,
    `SELECT * FROM public.lock_question_listing('e0-live')`,
    `SELECT public.auth_session_account('x')`,
    `SELECT public.auth_session_account_locked('x')`,
    `SELECT token FROM public.ba_session`,
  ])("mirasa_app is refused with 42501: %s", async (sql) => {
    await expect(app.query(sql)).rejects.toMatchObject(DENIED);
  });

  it("runs those checks as mirasa_app, which inherits nothing and can still read its six account columns", async () => {
    expect((await app.query(`SELECT current_user AS u, session_user AS s`)).rows).toEqual([{ u: "mirasa_app", s: "mirasa_app" }]);
    expect((await app.query(`SELECT id, auth_user_id, status, role, lister_kind, grant_status FROM public.accounts`)).rows.length).toBeGreaterThan(1);
    const memberships = await superPool.query(`SELECT 1 FROM pg_auth_members WHERE member IN ('mirasa_app'::regrole, 'mirasa_auth'::regrole, 'mirasa_ops'::regrole)`);
    expect(memberships.rows).toEqual([]);
  });

  it("hardens every new function and leaves PUBLIC with nothing in the schema", async () => {
    const fns = await superPool.query<{ proname: string; prosecdef: boolean; proconfig: string[] }>(
      `SELECT proname, prosecdef, proconfig FROM pg_proc
        WHERE proname IN ('auth_session_account', 'auth_session_account_locked', 'lead_create', 'question_create_or_join', 'account_list_listings', 'account_list_leads')`,
    );
    expect(fns.rows).toHaveLength(6);
    for (const fn of fns.rows) {
      expect(fn.prosecdef, fn.proname).toBe(true);
      expect(fn.proconfig, fn.proname).toEqual(["search_path=pg_catalog, public, pg_temp"]);
    }
    expect([...(await acl(superPool))].filter((g) => g.startsWith("PUBLIC "))).toEqual([]);
    for (const role of [auth, ops]) {
      await expect(role.query(`SELECT * FROM public.account_list_listings('x')`)).rejects.toMatchObject(DENIED);
      await expect(role.query(LEAD_SQL, leadParams())).rejects.toMatchObject(DENIED);
      await expect(role.query(QUESTION_SQL, questionParams())).rejects.toMatchObject(DENIED);
    }
  });

  // -------------------------------------------------------------------------
  // Gate 5: leads
  // -------------------------------------------------------------------------

  it("creates a lead once, answers a duplicate identically, and returns nothing about the first", async () => {
    const phone = "0912345601";
    const first = await postLead({ phone, name: "Victim", email: "victim@example.com", intent: "viewing" });
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    const dup = await postLead({ phone, name: "Someone Else", email: "else@example.com" });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual(firstBody);

    const rows = await superPool.query(`SELECT id, name, email::text, account_id, visitor_id IS NOT NULL AS anon, context, status, consented_at IS NOT NULL AS consented FROM public.leads WHERE phone_e164 = '+84912345601'`);
    expect(rows.rows).toEqual([
      { id: expect.any(String), name: "Victim", email: "victim@example.com", account_id: null, anon: true, context: { intent: "viewing" }, status: "new", consented: true },
    ]);
    const outbox = await superPool.query(`SELECT recipient_account_id, recipient_address, template, payload FROM public.notification_outbox WHERE dedupe_key = $1`, [`owner_new_lead:${rows.rows[0].id}`]);
    expect(outbox.rows).toEqual([
      { recipient_account_id: owner.accountId, recipient_address: null, template: "owner_new_lead", payload: { listing_id: liveId, listing_slug: "e0-live", locale: "vi", lead_id: rows.rows[0].id } },
    ]);

    // The function itself, not only the HTTP layer, withholds the first lead's id.
    const hash = randomBytes(32);
    const created = await app.query(LEAD_SQL, leadParams({ hash }));
    expect(created.rows).toEqual([{ created: true, lead_id: expect.any(String) }]);
    expect((await app.query(LEAD_SQL, leadParams({ hash, name: "Probe" }))).rows).toEqual([{ created: false, lead_id: null }]);
  });

  it("inserts one row when the same contact submits eight times at once", async () => {
    const hash = randomBytes(32);
    const res = await Promise.all(Array.from({ length: 8 }, () => app.query(LEAD_SQL, leadParams({ hash }))));
    expect(res.filter((r) => r.rows[0].created)).toHaveLength(1);
    expect(await count("leads", "contact_hash = $1", [hash])).toBe(1);
  });

  it("rejects unavailable listings and missing consent without writing or echoing contacts", async () => {
    await listing("e0-draft", owner.accountId, { status: "draft" });
    await listing("e0-paused", owner.accountId, { status: "paused" });
    await listing("e0-nodossier", owner.accountId, { dossier: false });
    const before = await count("leads");
    for (const slug of ["e0-draft", "e0-paused", "e0-nodossier", "e0-unknown"]) {
      const res = await postLead({ slug, phone: "0912345602" });
      expect(res.status, slug).toBe(404);
      expect(await res.json()).toEqual({ ok: false, error: "listing_not_found" });
    }
    for (const bad of [{ noticeVersion: null }, { noticeVersion: " " }, { digest: null }, { digest: "short" }, { phone: null }, { name: " " }, { visitor: null }]) {
      const error = await app.query(LEAD_SQL, leadParams({ name: "Secretname", ...bad })).then(() => null, (e: unknown) => e as Error & { code: string; detail?: string });
      expect(error?.code, JSON.stringify(bad)).toBe("22023");
      expect(`${error?.message} ${error?.detail}`).not.toMatch(/Secretname|\+8491/);
    }
    expect((await postLead({ phone: "0912345602", consent_accepted: false })).status).toBe(400);
    expect(await count("leads")).toBe(before);
  });

  it("takes the account from the session, checks conversation ownership, and ignores both for visitors", async () => {
    const own = await conversation(other.accountId, liveId);
    const foreign = await conversation(owner.accountId, liveId);
    const wrongListing = await conversation(other.accountId, otherListingId);

    expect((await postLead({ phone: "0912345603", visitor_id: randomUUID(), context: { view_id: "kitchen", conversation_id: own } }, other.cookie)).status).toBe(200);
    const signedIn = await superPool.query(`SELECT account_id, visitor_id, context FROM public.leads WHERE phone_e164 = '+84912345603'`);
    expect(signedIn.rows).toEqual([{ account_id: other.accountId, visitor_id: null, context: { view_id: "kitchen", conversation_id: own } }]);

    for (const conversation_id of [foreign, wrongListing, randomUUID()]) {
      const res = await postLead({ phone: "0912345604", context: { conversation_id } }, other.cookie);
      expect([res.status, await res.json()]).toEqual([404, { ok: false, error: "conversation_not_found" }]);
    }
    expect(await count("leads", "phone_e164 = '+84912345604'")).toBe(0);

    // A visitor's conversation claim is dropped, and so are unknown context keys.
    expect((await postLead({ phone: "0912345605", context: { photo_id: "p1", conversation_id: foreign } })).status).toBe(200);
    expect((await superPool.query(`SELECT account_id, context FROM public.leads WHERE phone_e164 = '+84912345605'`)).rows).toEqual([{ account_id: null, context: { photo_id: "p1" } }]);
    const hash = randomBytes(32);
    await app.query(LEAD_SQL, leadParams({ hash, conversation: foreign, context: { view_id: "a", conversation_id: foreign, admin: true } }));
    expect((await superPool.query(`SELECT context FROM public.leads WHERE contact_hash = $1`, [hash])).rows[0].context).toEqual({ view_id: "a" });
  });

  it("keeps the public forms working for someone who has not finished signing up, without account authority", async () => {
    const pending = await signIn(HTTP_ORIGIN);
    expect((await postLead({ phone: "0912345606" }, pending.cookie)).status).toBe(200);
    expect(await count("leads", "phone_e164 = '+84912345606' AND account_id IS NULL AND visitor_id IS NOT NULL")).toBe(1);
    expect((await postQuestion({ question_text: "Pending user question?" }, pending.cookie)).status).toBe(200);
  });

  it("honours a suspension that commits while the write waits for the account lock", async () => {
    const person = await signUp();
    const hash = randomBytes(32);
    const tx: PoolClient = await superPool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query(`UPDATE public.accounts SET status = 'suspended' WHERE id = $1`, [person.accountId]);
      const write = app.query(LEAD_SQL, leadParams({ hash, session: person.token })).then(() => null, (e: unknown) => e);
      const deadline = Date.now() + 5_000;
      for (;;) {
        if (Date.now() > deadline) throw new Error("lead_create never waited for the account lock");
        const waiting = await superPool.query(`SELECT 1 FROM pg_stat_activity WHERE usename = 'mirasa_app' AND wait_event_type = 'Lock' AND query LIKE '%lead_create%'`);
        if (waiting.rows.length) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      await tx.query("COMMIT");
      expect(await write).toMatchObject(NO_SESSION);
    } finally {
      tx.release();
    }
    expect(await count("leads", "contact_hash = $1", [hash])).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Gate 6: questions
  // -------------------------------------------------------------------------

  it("opens a question once, joins later askers, and queues one owner notice", async () => {
    const first = await (await postQuestion({ question_text: "Phí quản lý mỗi tháng bao nhiêu?", visitor_id: randomUUID(), notify_email: "one@example.com" })).json();
    expect(first).toMatchObject({ ok: true, field_key: "management_fee_vnd", notify_subscribed: true });
    const second = await (await postQuestion({ question_text: "How much is the monthly management fee?", locale: "en", visitor_id: randomUUID() })).json();
    expect(second).toMatchObject({ question_id: first.question_id, notify_subscribed: false });
    expect(JSON.stringify(second)).not.toContain("one@example.com");
    expect(await count("question_askers", "question_id = $1", [first.question_id])).toBe(2);
    const outbox = await superPool.query(`SELECT recipient_account_id, template, payload FROM public.notification_outbox WHERE dedupe_key = $1`, [`owner_question:${first.question_id}`]);
    expect(outbox.rows).toEqual([
      { recipient_account_id: owner.accountId, template: "owner_first_question", payload: { listing_id: liveId, listing_slug: "e0-live", locale: "vi", question_id: first.question_id } },
    ]);

    // SQL and TypeScript hash the same bytes, for registry and Vietnamese free-text questions.
    const text = "Ban công có lưới an toàn không ạ?!";
    const free = await app.query(QUESTION_SQL, questionParams({ text }));
    const hashes = await superPool.query<{ id: string; dedupe_hash: Buffer }>(`SELECT id, dedupe_hash FROM public.listing_questions WHERE id = ANY($1)`, [[first.question_id, free.rows[0].question_id]]);
    const byId = new Map(hashes.rows.map((r) => [r.id, r.dedupe_hash]));
    expect(byId.get(first.question_id)).toEqual(computeQuestionDedupeHash({ fieldKey: "management_fee_vnd", scrubbedText: "", dossierVersion: 1 }));
    expect(byId.get(free.rows[0].question_id)).toEqual(computeQuestionDedupeHash({ fieldKey: null, scrubbedText: text, dossierVersion: 1 }));

    // A closed question does not absorb new askers.
    await superPool.query(`UPDATE public.listing_questions SET status = 'dismissed' WHERE id = $1`, [free.rows[0].question_id]);
    expect((await app.query(QUESTION_SQL, questionParams({ text }))).rows[0]).toMatchObject({ created: true });
  });

  it("opens one question when eight visitors ask it at once", async () => {
    const text = "Có thang máy chở hàng không?";
    const res = await Promise.all(Array.from({ length: 8 }, () => app.query(QUESTION_SQL, questionParams({ text }))));
    expect(res.filter((r) => r.rows[0].created)).toHaveLength(1);
    expect(new Set(res.map((r) => r.rows[0].question_id)).size).toBe(1);
    expect(await count("question_askers", "question_id = $1", [res[0]!.rows[0].question_id])).toBe(8);
    expect(await count("notification_outbox", "dedupe_key = $1", [`owner_question:${res[0]!.rows[0].question_id}`])).toBe(1);
  });

  it("never lets a visitor UUID change or reveal somebody else's subscription", async () => {
    const text = "Cửa sổ phòng ngủ có kính hai lớp không?";
    const uuid = randomUUID();
    const opened = await app.query(QUESTION_SQL, questionParams({ text, visitor: uuid, email: "victim@example.com" }));
    const questionId = opened.rows[0].question_id;
    const victimRow = async () =>
      (await superPool.query(`SELECT * FROM public.question_askers WHERE question_id = $1 AND asker_key = $2`, [questionId, `visitor:${uuid}`])).rows;
    const original = await victimRow();
    expect(original).toHaveLength(1);

    const attack = await postQuestion({ question_text: text, visitor_id: uuid, notify_email: "attacker@example.com" });
    const attackBody = await attack.json();
    await postQuestion({ question_text: text, visitor_id: uuid, notify_opt_in: false });
    await app.query(QUESTION_SQL, questionParams({ text, visitor: uuid, email: "VICTIM@example.com" }));
    expect(await victimRow()).toEqual(original);

    // Same answer as an unused UUID gets, so the reply is not an oracle either.
    const control = await (await postQuestion({ question_text: text, visitor_id: randomUUID(), notify_email: "attacker@example.com" })).json();
    expect(attackBody).toEqual(control);
    expect(JSON.stringify(attackBody)).not.toContain("victim@");
    const emails = await superPool.query(`SELECT notify_email::text AS e FROM public.question_askers WHERE question_id = $1 AND visitor_id = $2 ORDER BY 1`, [questionId, uuid]);
    expect(emails.rows).toEqual([{ e: "attacker@example.com" }, { e: "victim@example.com" }]);

    // Opting in later still works for a visitor who had not left an email.
    const later = randomUUID();
    await app.query(QUESTION_SQL, questionParams({ text, visitor: later }));
    await app.query(QUESTION_SQL, questionParams({ text, visitor: later, email: "later@example.com" }));
    expect((await superPool.query(`SELECT asker_key, notify_email::text AS e FROM public.question_askers WHERE visitor_id = $1`, [later])).rows).toEqual([{ asker_key: `visitor:${later}`, e: "later@example.com" }]);
  });

  it("scopes signed-in askers to their own row and rejects bad input, listings and conversations", async () => {
    const text = "Có được sơn lại tường không?";
    const foreign = await conversation(owner.accountId, liveId);
    const refused = await postQuestion({ question_text: text, conversation_id: foreign }, other.cookie);
    expect([refused.status, await refused.json()]).toEqual([404, { ok: false, error: "conversation_not_found" }]);
    expect(await count("listing_questions", "question_text = $1", [text])).toBe(0);

    const asked = await (await postQuestion({ question_text: text, notify_email: "first@example.com" }, other.cookie)).json();
    await postQuestion({ question_text: text, notify_email: "second@example.com" }, other.cookie);
    // Knowing the account id does not help an anonymous caller.
    await postQuestion({ question_text: text, visitor_id: other.accountId, notify_email: "evil@example.com" });
    const rows = await superPool.query(`SELECT asker_key, account_id, visitor_id, notify_email::text AS e FROM public.question_askers WHERE question_id = $1 AND account_id IS NOT NULL`, [asked.question_id]);
    expect(rows.rows).toEqual([{ asker_key: `account:${other.accountId}`, account_id: other.accountId, visitor_id: null, e: "second@example.com" }]);

    expect((await postQuestion({ slug: "e0-draft", question_text: text })).status).toBe(404);
    expect((await app.query(QUESTION_SQL, questionParams({ slug: "e0-unknown" }))).rows).toEqual([]);
    for (const params of [questionParams({ text: "x".repeat(501) }), questionParams({ visitor: null }), [...questionParams({ email: "a@example.com" }).slice(0, 9), null, null]]) {
      await expect(app.query(QUESTION_SQL, params)).rejects.toMatchObject({ code: "22023" });
    }
  });

  // -------------------------------------------------------------------------
  // Gate 7: sessions and the dashboard
  // -------------------------------------------------------------------------

  it("rejects every unusable session token with one indistinguishable error", async () => {
    const session = async (userId: string, expires = "now() + interval '1 hour'") => {
      const t = token();
      await auth.query(`INSERT INTO public.ba_session (id, token, user_id, expires_at) VALUES ($1, $2, $3, ${expires})`, [randomUUID(), t, userId]);
      return t;
    };
    const person = async (status: string, verified = true) => {
      const id = `ba_${randomUUID()}`;
      await auth.query(`INSERT INTO public.ba_user (id, name, email, email_verified) VALUES ($1, 'x', $2, $3)`, [id, `${id}@example.com`, verified]);
      await superPool.query(`INSERT INTO public.accounts (auth_user_id, status) VALUES ($1, $2)`, [id, status]);
      return session(id);
    };
    const bad: Record<string, string> = {
      forged: token(),
      empty: "",
      expired: await session(owner.userId, "now() - interval '1 second'"),
      pending: await person("pending"),
      suspended: await person("suspended"),
      unverifiedEmail: await person("verified", false),
      accountId: owner.accountId,
      authUserId: owner.userId,
      signedCookieValue: decodeURIComponent(owner.cookie.split("session_token=")[1]!.split(";")[0]!),
      sqlText: "' OR '1'='1",
    };
    for (const [kind, t] of Object.entries(bad)) {
      await expect(app.query(`SELECT * FROM public.account_list_listings($1)`, [t]), kind).rejects.toMatchObject(NO_SESSION);
      await expect(app.query(`SELECT * FROM public.account_list_leads($1, 5)`, [t]), kind).rejects.toMatchObject(NO_SESSION);
      await expect(app.query(LEAD_SQL, leadParams({ session: t })), kind).rejects.toMatchObject(NO_SESSION);
      await expect(app.query(QUESTION_SQL, questionParams({ session: t })), kind).rejects.toMatchObject(NO_SESSION);
    }
    await expect(app.query(`SELECT * FROM public.account_list_listings(NULL)`)).rejects.toMatchObject(NO_SESSION);
    // Control: a second live session of the same person does work.
    expect((await app.query(`SELECT slug FROM public.account_list_listings($1)`, [await session(owner.userId)])).rows.length).toBeGreaterThan(0);
  });

  it.each([
    [HTTP_ORIGIN, "mirasa.session_token"],
    [HTTPS_ORIGIN, "__Secure-mirasa.session_token"],
  ])("goes from the real browser cookie to the session's own rows only (%s)", async (origin, cookieName) => {
    useOrigin(origin);
    try {
      const me = await signUp(origin);
      expect(me.cookie).toMatch(new RegExp(`(^|; )${cookieName.replace(".", "\\.")}=`));
      const slug = `mine-${randomUUID().slice(0, 8)}`;
      await listing(slug, me.accountId);
      await app.query(LEAD_SQL, leadParams({ slug, name: "Mine" }));
      await app.query(LEAD_SQL, leadParams({ slug: "e0-other", name: "Not mine" }));

      const body = await summary(me.cookie, origin);
      expect(body).toMatchObject({ completed: true, owner_dashboard: "ready", owned_listings: [{ slug, lead_count: 1 }], recent_leads: [{ name: "Mine", listing_slug: slug }] });
      expect(body.owned_listings).toHaveLength(1);
      expect(body.recent_leads).toHaveLength(1);
      expect(JSON.stringify(body)).not.toMatch(/\+8491|e0-other|Not mine/);
      expect(JSON.stringify(body)).not.toContain(me.token);

      const tampered = me.cookie.replace(me.token.slice(0, 6), "AAAAAA");
      expect(tampered).not.toBe(me.cookie);
      expect(await summary(tampered, origin)).toEqual({ authenticated: false });

      // Sign-out revokes the token inside PostgreSQL as well as the cookie.
      const out = await authPost(new Request(`${origin}/api/auth/sign-out`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", cookie: me.cookie }, body: "{}" }));
      expect(out.status).toBe(200);
      expect(await summary(me.cookie, origin)).toEqual({ authenticated: false });
      await expect(app.query(`SELECT * FROM public.account_list_leads($1)`, [me.token])).rejects.toMatchObject(NO_SESSION);
    } finally {
      useOrigin(HTTP_ORIGIN);
    }
  });

  it("isolates the dashboard even if the app mixes up accounts", async () => {
    const store = createPgAccountStore();
    const slugs = async (t: string) => (await store.listOwnedListings(t)).map((l) => l.slug);
    expect(await slugs(owner.token)).toContain("e0-live");
    expect(await slugs(owner.token)).not.toContain("e0-other");
    expect(await slugs(other.token)).toEqual(["e0-other"]);
    expect((await store.listRecentLeads(other.token)).every((l) => l.listing_slug === "e0-other")).toBe(true);
    // The handler's session belongs to `owner` but names `other` as the user: the rows follow the token.
    const mixed: AuthSession = { sessionToken: owner.token, userId: other.userId, user: { id: other.userId, email: other.email, emailVerified: true, name: null } };
    const body = await (await handleAccountSummaryGet(new Request(`${HTTP_ORIGIN}/api/account/summary`), { resolveSession: async () => mixed })).json();
    expect(body.owned_listings.map((l: { slug: string }) => l.slug)).not.toContain("e0-other");
  });

  // -------------------------------------------------------------------------
  // Gate 8: the rest of the product under the tightened grants
  // -------------------------------------------------------------------------

  it("keeps signup, consent, credits, uploads and intake reads working as their real roles", async () => {
    const boot = await auth.query<{ id: string }>(`SELECT public.auth_bootstrap_pending_account($1, 'p@example.com', NULL) AS id`, [`ba_${randomUUID()}`]);
    const pendingRow = await app.query(`SELECT status, grant_status FROM public.accounts WHERE id = $1`, [boot.rows[0]!.id]);
    expect(pendingRow.rows).toEqual([{ status: "pending", grant_status: null }]);

    const person = await signUp();
    expect(await getAccountBalances(person.accountId, { db: app })).toMatchObject({ tour_credit: { available: 1 }, chat_message: { available: 10 } });
    expect(await count("consent_receipts", "account_id = $1", [person.accountId])).toBeGreaterThan(0);

    const uploads = createPgUploadStore();
    expect(await uploads.findAccountByAuthUserId(person.userId)).toMatchObject({ id: person.accountId, status: "verified", role: "lister" });
    expect(await uploads.findAccountById(person.accountId)).toMatchObject({ id: person.accountId });
    const intake = createPgIntakeStore();
    expect(await intake.findAccountByAuthUserId(person.userId)).toMatchObject({ id: person.accountId });
    expect(await intake.findAccountById(person.accountId)).toMatchObject({ id: person.accountId });
    const draft = await intake.getOrCreateOpenDraft(person.accountId);
    expect((await uploads.getOrCreateOpenDraft(person.accountId)).id).toBe(draft.id);
  });

  it("runs a Mira turn that escalates through the session RPC, then answers only the people who agreed to email", async () => {
    const asker = await signUp();
    const formUser = await signUp();
    const listingId = await listing("e0-mira", owner.accountId);
    const question = "Có nuôi mèo được không?";
    const { transport, capturedRequests } = createRecordingTransport(async (_req, ctx) =>
      ctx.round === 0
        ? {
            content: "",
            toolCalls: [{ id: "tc_1", name: "record_unanswered_question", argumentsJson: JSON.stringify({ question_summary: question, field_keys: ["pet_policy"] }) }],
            usage: { promptTokens: 100, completionTokens: 10, costUsd: 0.001 },
          }
        : { content: "{{unknown:pet_policy}}", usage: { promptTokens: 100, completionTokens: 10, costUsd: 0.001 } },
    );
    const res = await handleMiraTurnPost(
      new Request(`${HTTP_ORIGIN}/api/mira/turn`, {
        method: "POST",
        headers: { Origin: HTTP_ORIGIN, "Content-Type": "application/json", cookie: asker.cookie },
        body: JSON.stringify({ slug: "e0-mira", client_turn_id: "e0-turn-1", text: question, locale: "vi" }),
      }),
      { transport, rateLimitExecutor: createInMemoryRateLimitExecutor(), rateLimitSecret: PEPPER, requestHmacSecret: PEPPER },
    );
    const turn = await res.json();
    expect([res.status, turn.charged]).toEqual([200, true]);
    expect(JSON.stringify([turn, capturedRequests])).not.toContain(asker.token);
    const stored = await superPool.query(
      `SELECT q.id, a.account_id, a.conversation_id, a.notify_email FROM public.listing_questions q JOIN public.question_askers a ON a.question_id = q.id WHERE q.listing_id = $1`,
      [listingId],
    );
    expect(stored.rows).toEqual([{ id: expect.any(String), account_id: asker.accountId, conversation_id: turn.conversation_id, notify_email: null }]);

    // Same question from the form: one opted-in visitor, one signed-in person who did not opt in.
    const ask = (body: Record<string, unknown>, cookie?: string) => postQuestion({ slug: "e0-mira", question_text: question, field_key: "pet_policy", ...body }, cookie);
    expect(await (await ask({ notify_email: "optin@example.com" })).json()).toMatchObject({ question_id: stored.rows[0].id, notify_subscribed: true });
    expect(await (await ask({}, formUser.cookie)).json()).toMatchObject({ question_id: stored.rows[0].id, notify_subscribed: false });

    // Cron delivers the owner notices as mirasa_ops, then the owner answers from the link.
    const delivered: { to: string | null; template: string; url: string | null }[] = [];
    const cron = async () => {
      const out = await handleOutboxCronPost(new Request(`${HTTP_ORIGIN}/api/cron/outbox`, { method: "POST", headers: { authorization: `Bearer ${CRON_SECRET}` } }), {
        batchSize: 200,
        now: () => new Date(Date.now() + 1_000),
        notifyPort: {
          enqueue: async () => ({ id: null, enqueued: false }),
          dispatch: async (ctx) => {
            delivered.push({ to: ctx.recipientEmail, template: ctx.template, url: ctx.ctaUrl ?? null });
            return { ok: true, channel: "email", attemptedChannels: ["email"] };
          },
        },
      });
      expect(out.status).toBe(200);
    };
    await postLead({ slug: "e0-mira", phone: "0912345607", name: "Cron Lead" });
    await cron();
    expect(delivered.find((d) => d.template === "owner_new_lead")?.to).toBe(owner.email);
    const leadId = (await superPool.query(`SELECT id FROM public.leads WHERE name = 'Cron Lead'`)).rows[0].id;
    expect(await loadOwnerLead(leadId, owner.token)).toMatchObject({ phone_e164: "+84912345607" });
    expect(await loadOwnerLead(leadId, other.token)).toBeNull();

    const tokenRow = await superPool.query(`SELECT token_hash FROM public.question_reply_tokens WHERE question_id = $1`, [stored.rows[0].id]);
    expect(tokenRow.rows).toHaveLength(1);
    const questions = createPgQuestionStore();
    let rawToken = "";
    for (const d of delivered.filter((x) => x.template === "owner_first_question")) {
      const candidate = new URL(d.url!).pathname.split("/").at(-1)!;
      const view = await questions.getReplyView(owner.token, candidate);
      if (view?.questionId === stored.rows[0].id) rawToken = candidate;
    }
    expect(await answerByLink(questions, {
      sessionToken: owner.token, rawToken, answerText: "Được nuôi mèo.", expectedDossierVersion: 1,
    })).toMatchObject({ ok: true, action: "answered", notifiedAskersCount: 2 });
    delivered.length = 0;
    await cron();
    expect(delivered.filter((d) => d.template === "asker_answer").map((d) => d.to).sort()).toEqual([asker.email, "optin@example.com"].sort());

    const budget = await handleBudgetAlertCron(new Request(`${HTTP_ORIGIN}/api/cron/budget-alert`, { method: "POST", headers: { authorization: `Bearer ${CRON_SECRET}` } }), { log: () => undefined });
    expect(budget.status).toBe(200);
    expect((await ops.query(`SELECT * FROM public.entitlement_drift`)).rows).toEqual([]);
  });
});
