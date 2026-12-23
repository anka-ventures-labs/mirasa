/**
 * PR2 Slice B1 gate (plan §8.3): the entitlement ledger, signup completion and
 * referral rewards, proven against a real PostgreSQL 17 cluster under real
 * concurrent connections.
 *
 * The suite boots an ephemeral cluster provisioned like production
 * (`infra/asus/bootstrap-pg17.sh`: NOLOGIN owner, a migration role, three
 * runtime roles, scram auth), runs `scripts/migrate.mjs`, and connects as each
 * role. Nothing is mocked.
 *
 *   PG17_BIN            directory holding initdb/pg_ctl (auto-detected)
 *   MIRASA_B1_PG_TMP    where the throwaway cluster lives
 *   MIRASA_REQUIRE_PG17 set to 1 (or run with CI set) to fail instead of skip
 *                       when PostgreSQL 17 is not installed
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { deriveReferralCode } from "@anka-ventures/expert-commerce";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  chatTurnScope,
  getAccountBalances,
  releaseEntitlement,
  reserveEntitlement,
  settleEntitlement,
  tourJobScope,
  type EntitlementKind,
  type ReserveEntitlementResult,
} from "@/lib/ledger";
import {
  expireDueEntitlementHolds,
  getEntitlementDrift,
  grantOperatorEntitlement,
  revokeOperatorEntitlement,
} from "@/lib/ledger/ops";
import {
  completeAccountSignup,
  getReferralSummary,
  REFERRAL_CODE_LENGTH,
  REFERRAL_CODE_PREFIX,
  REFERRAL_CODE_SALT,
  type CompleteAccountSignupResult,
} from "@/lib/referrals";
import {
  decideHeldReferral,
} from "@/lib/referrals/ops";
import { computeIdentityClaimHash } from "@/lib/auth/email-canonical";
import { loadMigrationFiles, runMigrations } from "../scripts/migrate.mjs";

// ---------------------------------------------------------------------------
// PostgreSQL 17 discovery
// ---------------------------------------------------------------------------
function isPg17(binDir: string): boolean {
  try {
    const initdb = path.join(binDir, "initdb");
    if (!existsSync(initdb) || !existsSync(path.join(binDir, "pg_ctl"))) return false;
    return /\b17\.\d+/.test(execFileSync(initdb, ["--version"], { encoding: "utf8" }));
  } catch {
    return false;
  }
}

function findPg17Bin(): string | null {
  const candidates = [
    process.env.PG17_BIN,
    "/opt/homebrew/opt/postgresql@17/bin",
    "/usr/local/opt/postgresql@17/bin",
    "/usr/lib/postgresql/17/bin",
    "/usr/pgsql-17/bin",
    ...(process.env.PATH ?? "").split(path.delimiter),
  ];
  for (const candidate of candidates) {
    if (candidate && isPg17(candidate)) return candidate;
  }
  return null;
}

const PG_BIN = findPg17Bin();
const PG17_REQUIRED =
  process.env.MIRASA_REQUIRE_PG17 === "1" || Boolean(process.env.CI);

const APP_DIR = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(APP_DIR, "database/migrations");
const BASE_DIR = process.env.MIRASA_B1_PG_TMP ?? path.join(os.tmpdir(), "mirasa-b1-pg");

const TEST_PEPPER = "b1-test-identity-pepper-0123456789abcdef";
const ORIGIN = "https://mirasa.test";
const PARALLEL = 50;

const LEDGER_TABLES = [
  "entitlement_balances",
  "entitlement_holds",
  "entitlement_ledger",
  "referral_codes",
  "referrals",
] as const;

// ---------------------------------------------------------------------------
// Ephemeral cluster
// ---------------------------------------------------------------------------
interface Cluster {
  runDir: string;
  dataDir: string;
  port: number;
  password: string;
  /** Superuser over the 0700 unix socket: fixtures and assertions only. */
  su: Pool;
  /** The object owner (`mirasa_migrate`), as the migration runs in production. */
  owner: Pool;
  app: Pool;
  auth: Pool;
  ops: Pool;
  /** A login role with no grants: it holds PUBLIC privileges only. */
  outsider: Pool;
}

let cluster: Cluster | null = null;
let stopped = false;

function c(): Cluster {
  if (!cluster) throw new Error("PostgreSQL test cluster is not running.");
  return cluster;
}

function pgBin(tool: string): string {
  if (!PG_BIN) throw new Error("PostgreSQL 17 binaries not found.");
  return path.join(PG_BIN, tool);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function stopClusterSync(): void {
  if (stopped || !cluster) return;
  stopped = true;
  try {
    execFileSync(pgBin("pg_ctl"), ["-D", cluster.dataDir, "-m", "immediate", "-w", "stop"], {
      stdio: "ignore",
    });
  } catch {
    // Already down.
  }
  rmSync(cluster.runDir, { recursive: true, force: true });
  try {
    rmdirSync(BASE_DIR); // only succeeds when no other run is using it
  } catch {
    // Not empty: another run owns it.
  }
}

function roleUrl(role: string, database: string): string {
  const { password, port } = c();
  return `postgresql://${role}:${password}@127.0.0.1:${port}/${database}`;
}

function rolePool(role: string, max: number): Pool {
  return new Pool({ connectionString: roleUrl(role, "mirasa"), max });
}

function runMigrateCli(database: string): string {
  return execFileSync(process.execPath, ["scripts/migrate.mjs"], {
    cwd: APP_DIR,
    encoding: "utf8",
    env: { ...process.env, MIGRATION_DATABASE_URL: roleUrl("mirasa_migrate", database) },
  });
}

const migrationLog: {
  pr1?: { newlyApplied: number; skipped: number; total: number };
  upgradeFirst?: string;
  upgradeSecond?: string;
  cleanFirst?: string;
  cleanSecond?: string;
} = {};
let pilot: Fixture | null = null;

async function startCluster(): Promise<void> {
  mkdirSync(BASE_DIR, { recursive: true });

  const runDir = mkdtempSync(path.join(BASE_DIR, "r-"));
  const dataDir = path.join(runDir, "data");
  const port = await freePort();
  const password = randomBytes(18).toString("hex");

  execFileSync(
    pgBin("initdb"),
    [
      "-D", dataDir,
      "-U", "postgres",
      "--encoding=UTF8",
      "--locale=C",
      "--auth-local=trust",
      "--auth-host=scram-sha-256",
      "--no-sync",
    ],
    { stdio: "ignore" },
  );
  appendFileSync(
    path.join(dataDir, "postgresql.conf"),
    [
      "",
      "# ledger-concurrency.test.ts (throwaway cluster)",
      "listen_addresses = '127.0.0.1'",
      `port = ${port}`,
      `unix_socket_directories = '${runDir}'`,
      "unix_socket_permissions = 0700",
      "max_connections = 240",
      "shared_buffers = 64MB",
      "fsync = off",
      "synchronous_commit = off",
      "full_page_writes = off",
      "password_encryption = 'scram-sha-256'",
      // Surface a deadlock quickly instead of hiding it behind a slow test.
      "deadlock_timeout = 200ms",
      "",
    ].join("\n"),
  );

  cluster = {
    runDir,
    dataDir,
    port,
    password,
    su: null as unknown as Pool,
    owner: null as unknown as Pool,
    app: null as unknown as Pool,
    auth: null as unknown as Pool,
    ops: null as unknown as Pool,
    outsider: null as unknown as Pool,
  };
  process.once("exit", stopClusterSync);

  execFileSync(
    pgBin("pg_ctl"),
    ["-D", dataDir, "-l", path.join(runDir, "postgres.log"), "-w", "-t", "60", "start"],
    { stdio: "ignore" },
  );

  // Provision roles and databases the way infra/asus/bootstrap-pg17.sh does.
  const bootstrap = new Pool({ host: runDir, port, user: "postgres", database: "postgres", max: 1 });
  try {
    await bootstrap.query(`
      CREATE ROLE mirasa_owner NOLOGIN;
      CREATE ROLE mirasa_migrate LOGIN PASSWORD '${password}' IN ROLE mirasa_owner;
      CREATE ROLE mirasa_app LOGIN PASSWORD '${password}';
      CREATE ROLE mirasa_ops LOGIN PASSWORD '${password}';
      CREATE ROLE mirasa_auth LOGIN PASSWORD '${password}';
      CREATE ROLE b1_outsider LOGIN PASSWORD '${password}';
    `);
    for (const database of ["mirasa", "mirasa_clean"]) {
      await bootstrap.query(
        `CREATE DATABASE ${database} OWNER mirasa_owner ENCODING 'UTF8' TEMPLATE template0`,
      );
      const db = new Pool({ host: runDir, port, user: "postgres", database, max: 1 });
      try {
        await db.query(`
          CREATE EXTENSION IF NOT EXISTS pgcrypto;
          CREATE EXTENSION IF NOT EXISTS citext;
          REVOKE CREATE ON SCHEMA public FROM PUBLIC;
          ALTER SCHEMA public OWNER TO mirasa_owner;
        `);
      } finally {
        await db.end();
      }
    }
  } finally {
    await bootstrap.end();
  }

  cluster.su = new Pool({ host: runDir, port, user: "postgres", database: "mirasa", max: 12 });
  cluster.owner = rolePool("mirasa_migrate", 4);
  cluster.app = rolePool("mirasa_app", 64);
  cluster.auth = rolePool("mirasa_auth", 64);
  cluster.ops = rolePool("mirasa_ops", 48);
  cluster.outsider = rolePool("b1_outsider", 2);

  // Previous-release upgrade: PR1 (001-003) with PR1-era data, then 004.
  const pr1Dir = path.join(runDir, "pr1-migrations");
  mkdirSync(pr1Dir);
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => /^00[123]_.*\.sql$/.test(f))) {
    copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(pr1Dir, file));
  }
  migrationLog.pr1 = await runMigrations({
    databaseUrl: roleUrl("mirasa_migrate", "mirasa"),
    dir: pr1Dir,
    logger: { log: () => undefined },
  });
  // A pilot owner who signed in under PR1 and is still pending (§8.1).
  pilot = await createPendingAccount({ email: "pilot.owner@example.test" });

  migrationLog.upgradeFirst = runMigrateCli("mirasa");
  migrationLog.upgradeSecond = runMigrateCli("mirasa");
  migrationLog.cleanFirst = runMigrateCli("mirasa_clean");
  migrationLog.cleanSecond = runMigrateCli("mirasa_clean");
}

async function stopCluster(): Promise<void> {
  if (!cluster) return;
  const pools = [cluster.su, cluster.owner, cluster.app, cluster.auth, cluster.ops, cluster.outsider];
  await Promise.all(pools.map((pool) => pool?.end().catch(() => undefined)));
  stopClusterSync();
}

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------
interface Fixture {
  accountId: string;
  authUserId: string;
  email: string;
}

interface VerifiedFixture extends Fixture {
  referralCode: string;
}

let emailSeq = 0;
function nextEmail(tag = "user"): string {
  emailSeq += 1;
  return `${tag}${emailSeq}.${randomBytes(4).toString("hex")}@example.test`;
}

/** A pending account created exactly as the Better Auth bridge creates one. */
async function createPendingAccount(
  options: {
    email?: string;
    refCode?: string | null;
    emailVerified?: boolean;
    ipHash?: Buffer | null;
    deviceHash?: Buffer | null;
  } = {},
): Promise<Fixture> {
  const email = options.email ?? nextEmail();
  const authUserId = `ba_${randomUUID()}`;
  await c().auth.query(
    `INSERT INTO public.ba_user (id, name, email, email_verified) VALUES ($1, $2, $3, $4)`,
    [authUserId, "Test User", email, options.emailVerified ?? true],
  );
  const result = await c().auth.query<{ id: string }>(
    `SELECT public.auth_bootstrap_pending_account($1, $2, $3, 'vi', $4, $5, $6) AS id`,
    [
      authUserId,
      email,
      "Test User",
      options.refCode ?? null,
      options.ipHash ?? null,
      options.deviceHash ?? null,
    ],
  );
  return { accountId: result.rows[0]!.id, authUserId, email };
}

function signup(fixture: Fixture): Promise<CompleteAccountSignupResult> {
  return completeAccountSignup(
    {
      accountId: fixture.accountId,
      verifiedEmail: fixture.email,
      verifiedVia: "email_otp",
      identityPepper: TEST_PEPPER,
    },
    { db: c().auth },
  );
}

type Completed = Extract<CompleteAccountSignupResult, { kind: "completed" }>;

function completed(result: CompleteAccountSignupResult): Completed {
  if (result.kind !== "completed") {
    throw new Error(`Expected a completed signup, got ${JSON.stringify(result)}`);
  }
  return result;
}

async function createVerifiedAccount(
  options: Parameters<typeof createPendingAccount>[0] = {},
): Promise<VerifiedFixture> {
  const fixture = await createPendingAccount(options);
  const result = completed(await signup(fixture));
  expect(result.source).toBe("executed");
  expect(result.grantStatus).toBe("granted");
  return { ...fixture, referralCode: result.referralCode! };
}

function balances(accountId: string) {
  return getAccountBalances(accountId, { db: c().app });
}

let requestSeq = 0;
function requestId(tag: string): string {
  requestSeq += 1;
  return `req-${tag}-${requestSeq}-${randomBytes(4).toString("hex")}`;
}

function topUp(accountId: string, kind: EntitlementKind, amount: number) {
  return grantOperatorEntitlement(
    { requestId: requestId("topup"), actor: "ops:test", accountId, kind, amount },
    { db: c().ops },
  );
}

function reserveChat(accountId: string, ttlSeconds?: number, turnId: string = randomUUID()) {
  return reserveEntitlement(
    { accountId, kind: "chat_message", scopeKey: chatTurnScope(turnId), ttlSeconds },
    { db: c().app },
  );
}

function acquired(result: ReserveEntitlementResult) {
  if (result.kind !== "acquired") {
    throw new Error(`Expected an acquired hold, got ${JSON.stringify(result)}`);
  }
  return result.hold;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function expectNoDrift(): Promise<void> {
  expect(await getEntitlementDrift({ db: c().ops })).toEqual([]);
}

async function scalar<T>(sql: string, params: unknown[] = []): Promise<T> {
  const result = await c().su.query<{ v: T }>(sql, params);
  return result.rows[0]!.v;
}

async function expectPgError(promise: Promise<unknown>, code: string): Promise<void> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  expect(error, `expected SQLSTATE ${code} but the statement succeeded`).toBeDefined();
  expect((error as { code?: string }).code).toBe(code);
}

async function waitForLockWaiters(expected: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const waiting = await scalar<number>(
      `SELECT count(*)::int AS v FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (waiting >= expected) return;
    if (Date.now() > deadline) {
      throw new Error(`Only ${waiting} of ${expected} backends reached the lock gate.`);
    }
    await sleep(15);
  }
}

/**
 * Proves real contention: holds the account rows every contender needs first,
 * waits until `waiters` separate backends are blocked on them, then lets them
 * all go at once. Any rejected call (a deadlock, a constraint error) fails the
 * test.
 */
async function releaseTogether<T>(
  accountIds: string[],
  waiters: number,
  fire: () => Promise<T>[],
): Promise<T[]> {
  const gate = await c().su.connect();
  let calls: Promise<T>[] = [];
  try {
    await gate.query("BEGIN");
    await gate.query(
      `SELECT id FROM public.accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [accountIds],
    );
    calls = fire();
    for (const call of calls) call.catch(() => undefined);
    await waitForLockWaiters(waiters);
    await gate.query("COMMIT");
  } catch (error) {
    await gate.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    gate.release();
  }
  return Promise.all(calls);
}

/** Runs fixture SQL as superuser with triggers and FK checks off (corruption, backdating). */
async function asReplica<T>(work: (query: Pool["query"]) => Promise<T>, commit: boolean): Promise<T> {
  const client = await c().su.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const result = await work(client.query.bind(client) as Pool["query"]);
    await client.query(commit ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function count<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  return items.filter(predicate).length;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
describe.skipIf(Boolean(PG_BIN))("B1 ledger gate prerequisites", () => {
  it("needs PostgreSQL 17 binaries (set PG17_BIN)", () => {
    if (PG17_REQUIRED) {
      throw new Error(
        "PostgreSQL 17 (initdb, pg_ctl) was not found. The B1 gate must run against real PG17: install it or set PG17_BIN.",
      );
    }
    console.warn(
      "[ledger-concurrency] SKIPPED: PostgreSQL 17 not found. Set PG17_BIN, or MIRASA_REQUIRE_PG17=1 to fail instead.",
    );
  });
});

describe.skipIf(!PG_BIN)("PR2 B1: entitlement ledger on real PostgreSQL 17", { timeout: 120_000 }, () => {
  beforeAll(startCluster, 180_000);
  afterAll(stopCluster, 60_000);

  // -------------------------------------------------------------------------
  describe("migrations", () => {
    it("runs on PostgreSQL 17", async () => {
      const version = await scalar<string>(`SELECT current_setting('server_version_num') AS v`);
      expect(Math.floor(Number(version) / 10_000)).toBe(17);
    });

    it("upgrades a PR1 database and is a no-op when migrate.mjs runs again", () => {
      const total = loadMigrationFiles(MIGRATIONS_DIR).length;
      expect(migrationLog.pr1).toEqual({ newlyApplied: 3, skipped: 0, total: 3 });
      expect(migrationLog.upgradeFirst).toContain("APPLIED: 004_ledger_signup_referrals.sql");
      expect(migrationLog.upgradeFirst).toContain(
        `Migrations complete: ${total - 3} applied, 3 verified/skipped.`,
      );
      expect(migrationLog.upgradeSecond).not.toContain("APPLIED");
      expect(migrationLog.upgradeSecond).toContain(
        `Migrations complete: 0 applied, ${total} verified/skipped.`,
      );
    });

    it("installs all migrations on a clean database and is a no-op when migrate.mjs runs again", () => {
      const total = loadMigrationFiles(MIGRATIONS_DIR).length;
      expect(migrationLog.cleanFirst).toContain(
        `Migrations complete: ${total} applied, 0 verified/skipped.`,
      );
      expect(migrationLog.cleanSecond).not.toContain("APPLIED");
      expect(migrationLog.cleanSecond).toContain(
        `Migrations complete: 0 applied, ${total} verified/skipped.`,
      );
    });

    it("records PR1 and B1 migrations once in order", async () => {
      const expected = loadMigrationFiles(MIGRATIONS_DIR).map((f) => f.version);
      const rows = await c().su.query<{ version: string }>(
        `SELECT version FROM public.schema_migrations ORDER BY version`,
      );
      expect(rows.rows.map((row) => row.version)).toEqual(expected);
      expect(expected.slice(0, 4)).toEqual([
        "001_core_auth_consent.sql",
        "002_listings_media_questions_outbox.sql",
        "003_pr1_roles_grants.sql",
        "004_ledger_signup_referrals.sql",
      ]);
    });
  });

  // -------------------------------------------------------------------------
  describe("signup completion", () => {
    it("50 parallel completions of one account grant exactly once (1 tour credit, 10 messages)", async () => {
      const account = pilot!; // the PR1-era pending pilot owner, completed once in B1
      const results = await releaseTogether([account.accountId], PARALLEL, () =>
        Array.from({ length: PARALLEL }, () => signup(account)),
      );

      const done = results.map(completed);
      expect(count(done, (r) => r.source === "executed")).toBe(1);
      expect(count(done, (r) => r.source === "replayed")).toBe(PARALLEL - 1);
      for (const result of done) {
        // A replay reports the original outcome, never a second grant.
        expect(result.grantStatus).toBe("granted");
        expect(result.granted).toEqual({ tourCredits: 1, chatMessages: 10 });
        expect(result.referral).toBeNull();
        expect(result.referralCode).toBe(done[0]!.referralCode);
      }

      expect(await balances(account.accountId)).toEqual({
        tour_credit: { available: 1, reserved: 0, consumed: 0 },
        chat_message: { available: 10, reserved: 0, consumed: 0 },
      });
      const ledger = await c().su.query<{ kind: string; entry_type: string; amount: number; reason: string }>(
        `SELECT kind, entry_type, amount, reason FROM public.entitlement_ledger
          WHERE account_id = $1 ORDER BY kind`,
        [account.accountId],
      );
      expect(ledger.rows).toEqual([
        { kind: "chat_message", entry_type: "grant", amount: 10, reason: "signup" },
        { kind: "tour_credit", entry_type: "grant", amount: 1, reason: "signup" },
      ]);
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM public.identity_claims WHERE account_id = $1`,
          [account.accountId],
        ),
      ).toBe(1);
      const row = await c().su.query(
        `SELECT status, grant_status, verified_via, verified_at IS NOT NULL AS stamped
           FROM public.accounts WHERE id = $1`,
        [account.accountId],
      );
      expect(row.rows[0]).toEqual({
        status: "verified",
        grant_status: "granted",
        verified_via: "email_otp",
        stamped: true,
      });
      await expectNoDrift();
    });

    it("refuses an account whose provider email is not verified, and unknown accounts", async () => {
      const unverified = await createPendingAccount({ emailVerified: false });
      expect(await signup(unverified)).toEqual({ kind: "refused", reason: "not_verified" });
      expect(
        await signup({ accountId: randomUUID(), authUserId: "none", email: nextEmail() }),
      ).toEqual({ kind: "refused", reason: "not_found" });
      expect(await signup({ ...unverified, email: "not-an-email" })).toEqual({
        kind: "refused",
        reason: "invalid_email",
      });
      expect((await balances(unverified.accountId)).tour_credit.available).toBe(0);
      expect(
        await scalar<string>(`SELECT status AS v FROM public.accounts WHERE id = $1`, [
          unverified.accountId,
        ]),
      ).toBe("pending");
    });

    it("leaves no trace on a referral-code collision and retries with a fresh salt", async () => {
      const taken = await createVerifiedAccount();
      const fresh = await createPendingAccount();
      const hash = computeIdentityClaimHash("email", fresh.email, TEST_PEPPER);

      // Raw call with another account's code: clean refusal, nothing written.
      const raw = await c().auth.query<{ outcome: string }>(
        `SELECT outcome FROM public.account_complete_signup($1, $2, 'email_otp', $3)`,
        [fresh.accountId, hash, taken.referralCode],
      );
      expect(raw.rows[0]!.outcome).toBe("code_collision");
      expect(
        await scalar<string>(`SELECT status AS v FROM public.accounts WHERE id = $1`, [fresh.accountId]),
      ).toBe("pending");
      expect(
        await scalar<number>(
          `SELECT (SELECT count(*) FROM public.identity_claims WHERE account_id = $1)::int
                + (SELECT count(*) FROM public.entitlement_ledger WHERE account_id = $1)::int AS v`,
          [fresh.accountId],
        ),
      ).toBe(0);

      // Adapter: the first derived code is occupied, so it retries with a new salt.
      const squatter = await createPendingAccount();
      const firstCode = await deriveReferralCode(fresh.accountId, {
        prefix: REFERRAL_CODE_PREFIX,
        length: REFERRAL_CODE_LENGTH,
        salt: REFERRAL_CODE_SALT,
      });
      const retryCode = await deriveReferralCode(fresh.accountId, {
        prefix: REFERRAL_CODE_PREFIX,
        length: REFERRAL_CODE_LENGTH,
        salt: `${REFERRAL_CODE_SALT}:retry-1`,
      });
      await c().su.query(`INSERT INTO public.referral_codes (account_id, code) VALUES ($1, $2)`, [
        squatter.accountId,
        firstCode,
      ]);
      const result = completed(await signup(fresh));
      expect(result.source).toBe("executed");
      expect(result.referralCode).toBe(retryCode);
      expect(result.granted).toEqual({ tourCredits: 1, chatMessages: 10 });
      await expectNoDrift();
    });
  });

  // -------------------------------------------------------------------------
  describe("reserve under contention", () => {
    it("50 parallel reserves on a balance of 1 succeed exactly once", async () => {
      const account = await createVerifiedAccount();
      const results = await releaseTogether([account.accountId], PARALLEL, () =>
        Array.from({ length: PARALLEL }, () =>
          reserveEntitlement(
            { accountId: account.accountId, kind: "tour_credit", scopeKey: tourJobScope(randomUUID()) },
            { db: c().app },
          ),
        ),
      );

      expect(count(results, (r) => r.kind === "acquired")).toBe(1);
      expect(count(results, (r) => r.kind === "refused" && r.reason === "insufficient")).toBe(
        PARALLEL - 1,
      );
      expect((await balances(account.accountId)).tour_credit).toEqual({
        available: 0,
        reserved: 1,
        consumed: 0,
      });
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM public.entitlement_holds WHERE account_id = $1`,
          [account.accountId],
        ),
      ).toBe(1);
      await expectNoDrift();
    });

    it("50 parallel reserves on a balance of 10 succeed exactly 10 times", async () => {
      const account = await createVerifiedAccount();
      const results = await releaseTogether([account.accountId], PARALLEL, () =>
        Array.from({ length: PARALLEL }, () => reserveChat(account.accountId)),
      );
      expect(count(results, (r) => r.kind === "acquired")).toBe(10);
      expect(count(results, (r) => r.kind === "refused" && r.reason === "insufficient")).toBe(40);
      expect((await balances(account.accountId)).chat_message).toEqual({
        available: 0,
        reserved: 10,
        consumed: 0,
      });
      await expectNoDrift();
    });

    it("50 parallel reserves of the same scope create one hold and 49 replays", async () => {
      const account = await createVerifiedAccount();
      const turnId = randomUUID();
      const results = await releaseTogether([account.accountId], PARALLEL, () =>
        Array.from({ length: PARALLEL }, () => reserveChat(account.accountId, 300, turnId)),
      );

      expect(count(results, (r) => r.kind === "acquired")).toBe(1);
      expect(count(results, (r) => r.kind === "replay")).toBe(PARALLEL - 1);
      const holdIds = new Set(results.map((r) => (r.kind === "refused" ? "refused" : r.hold.holdId)));
      expect(holdIds.size).toBe(1);
      expect((await balances(account.accountId)).chat_message).toEqual({
        available: 9,
        reserved: 1,
        consumed: 0,
      });
      await expectNoDrift();
    });

    it("refuses a scope held by another account, and accounts that are not verified", async () => {
      const first = await createVerifiedAccount();
      const second = await createVerifiedAccount();
      const pending = await createPendingAccount();
      const turnId = randomUUID();

      acquired(await reserveChat(first.accountId, 300, turnId));
      expect(await reserveChat(second.accountId, 300, turnId)).toEqual({
        kind: "refused",
        reason: "scope_conflict",
        available: null,
      });
      expect((await reserveChat(pending.accountId)).kind).toBe("refused");
      expect(await reserveChat(randomUUID())).toMatchObject({
        kind: "refused",
        reason: "account_ineligible",
      });
      expect((await balances(second.accountId)).chat_message.available).toBe(10);
      await expectNoDrift();
    });

    it("rejects malformed reserve requests", async () => {
      const account = await createVerifiedAccount();
      const call = (kind: string, scope: string, amount: number, ttl: number | null) =>
        c().app.query(`SELECT * FROM public.entitlement_reserve($1, $2, $3, $4, $5)`, [
          account.accountId, kind, scope, amount, ttl,
        ]);
      await expectPgError(call("chat_message", "tour_job:x", 1, null), "22023"); // wrong purpose
      await expectPgError(call("tour_credit", "tour_job:x", 2, null), "22023"); // amount
      await expectPgError(call("tour_credit", "tour_job:x", 1, 60), "22023"); // tour holds never expire
      await expectPgError(call("chat_message", "chat_turn:x", 1, 3600), "22023"); // ttl bound
      await expectPgError(call("gold_bar", "chat_turn:x", 1, null), "22023");
      expect(() => chatTurnScope("has space")).toThrow();
    });
  });

  // -------------------------------------------------------------------------
  describe("hold lifecycle", () => {
    it("settle consumes once; release is refused afterwards", async () => {
      const account = await createVerifiedAccount();
      const hold = acquired(await reserveChat(account.accountId, 300));
      const input = { accountId: account.accountId, holdId: hold.holdId };

      expect(await settleEntitlement(input, { db: c().app })).toEqual({
        kind: "settled",
        source: "executed",
        holdId: hold.holdId,
      });
      expect(await settleEntitlement(input, { db: c().app })).toMatchObject({
        kind: "settled",
        source: "replayed",
      });
      expect(await releaseEntitlement(input, { db: c().app })).toEqual({
        kind: "refused",
        reason: "hold_settled",
      });
      expect((await balances(account.accountId)).chat_message).toEqual({
        available: 9,
        reserved: 0,
        consumed: 1,
      });
      // "Appends a negative ledger entry": the settle moves the spendable balance down by one.
      const entries = await c().su.query<{ entry_type: string; delta: number }>(
        `SELECT entry_type, delta FROM public.entitlement_ledger WHERE hold_id = $1 ORDER BY id`,
        [hold.holdId],
      );
      expect(entries.rows).toEqual([
        { entry_type: "reserve", delta: 0 },
        { entry_type: "settle", delta: -1 },
      ]);
      await expectNoDrift();
    });

    it("release restores the balance, is idempotent, and blocks a later settle", async () => {
      const account = await createVerifiedAccount();
      const hold = acquired(await reserveChat(account.accountId, 300));
      const input = { accountId: account.accountId, holdId: hold.holdId };

      expect(await releaseEntitlement({ ...input, reason: "turn_failed" }, { db: c().app })).toEqual({
        kind: "compensated",
        source: "executed",
        holdId: hold.holdId,
        holdStatus: "released",
      });
      expect(await releaseEntitlement(input, { db: c().app })).toMatchObject({
        kind: "compensated",
        source: "replayed",
        holdStatus: "released",
      });
      expect(await settleEntitlement(input, { db: c().app })).toEqual({
        kind: "refused",
        reason: "hold_released",
      });
      expect((await balances(account.accountId)).chat_message).toEqual({
        available: 10,
        reserved: 0,
        consumed: 0,
      });
      // The scope stays spent: a replayed reserve reports the closed hold, it does not re-hold.
      await expectNoDrift();
    });

    it("refuses to settle an expired hold, before and after the sweep", async () => {
      const account = await createVerifiedAccount();
      const turnId = randomUUID();
      const hold = acquired(await reserveChat(account.accountId, 1, turnId));
      const swept = acquired(await reserveChat(account.accountId, 1));
      const input = { accountId: account.accountId, holdId: hold.holdId };
      await sleep(1_200);

      // Past expiry but not yet swept: refused, and the refusal writes nothing.
      expect(await settleEntitlement(input, { db: c().app })).toEqual({
        kind: "refused",
        reason: "hold_expired",
      });
      expect((await balances(account.accountId)).chat_message).toEqual({
        available: 8,
        reserved: 2,
        consumed: 0,
      });

      // The failing turn releases its hold: it closes as expired.
      expect(await releaseEntitlement(input, { db: c().app })).toMatchObject({
        kind: "compensated",
        source: "executed",
        holdStatus: "expired",
      });
      expect(await releaseEntitlement(input, { db: c().app })).toMatchObject({
        source: "replayed",
        holdStatus: "expired",
      });
      expect(await settleEntitlement(input, { db: c().app })).toEqual({
        kind: "refused",
        reason: "hold_expired",
      });

      // The sweeper closes the other one; settle is still refused.
      expect(await expireDueEntitlementHolds(100, { db: c().ops })).toBeGreaterThanOrEqual(1);
      expect(
        await settleEntitlement(
          { accountId: account.accountId, holdId: swept.holdId },
          { db: c().app },
        ),
      ).toEqual({ kind: "refused", reason: "hold_expired" });

      // A replayed reserve of the expired turn reports it; it never holds again.
      const replay = await reserveChat(account.accountId, 300, turnId);
      expect(replay).toMatchObject({ kind: "replay", hold: { holdId: hold.holdId, status: "expired" } });
      expect((await balances(account.accountId)).chat_message).toEqual({
        available: 10,
        reserved: 0,
        consumed: 0,
      });
      await expectNoDrift();
    });

    it("never expires a tour credit hold and hides other accounts' holds", async () => {
      const account = await createVerifiedAccount();
      const stranger = await createVerifiedAccount();
      const hold = acquired(
        await reserveEntitlement(
          { accountId: account.accountId, kind: "tour_credit", scopeKey: tourJobScope(randomUUID()) },
          { db: c().app },
        ),
      );
      expect(hold.expiresAt).toBeNull();
      expect(await expireDueEntitlementHolds(100, { db: c().ops })).toBe(0);

      const foreign = { accountId: stranger.accountId, holdId: hold.holdId };
      expect(await settleEntitlement(foreign, { db: c().app })).toEqual({
        kind: "refused",
        reason: "not_found",
      });
      expect(await releaseEntitlement(foreign, { db: c().app })).toEqual({
        kind: "refused",
        reason: "not_found",
      });
      expect(
        await settleEntitlement({ accountId: account.accountId, holdId: randomUUID() }, { db: c().app }),
      ).toEqual({ kind: "refused", reason: "not_found" });
      expect((await balances(account.accountId)).tour_credit).toEqual({
        available: 0,
        reserved: 1,
        consumed: 0,
      });
      await expectNoDrift();
    });

    it("settle racing release (cancel) on one hold: exactly one wins, every time", async () => {
      const account = await createVerifiedAccount();
      await topUp(account.accountId, "chat_message", 30);
      let settledWins = 0;
      let releasedWins = 0;

      for (let round = 0; round < 30; round += 1) {
        const hold = acquired(await reserveChat(account.accountId, 300));
        const input = { accountId: account.accountId, holdId: hold.holdId };
        const fire = () => {
          const settle = settleEntitlement(input, { db: c().app });
          const release = releaseEntitlement(input, { db: c().app });
          return round % 2 === 0 ? [settle, release] : [release, settle];
        };
        const outcomes = await releaseTogether<{ kind: string; reason?: string }>(
          [account.accountId],
          2,
          fire,
        );
        const settled = outcomes.find((o) => o.kind === "settled");
        const compensated = outcomes.find((o) => o.kind === "compensated");
        expect(Boolean(settled) !== Boolean(compensated)).toBe(true);
        if (settled) {
          settledWins += 1;
          expect(outcomes.find((o) => o.kind === "refused")?.reason).toBe("hold_settled");
        } else {
          releasedWins += 1;
          expect(outcomes.find((o) => o.kind === "refused")?.reason).toBe("hold_released");
        }
      }

      expect(settledWins + releasedWins).toBe(30);
      expect((await balances(account.accountId)).chat_message).toEqual({
        available: 40 - settledWins,
        reserved: 0,
        consumed: settledWins,
      });
      await expectNoDrift();
    });

    it("settle racing the expiry sweeper never both consumes and refunds", async () => {
      const account = await createVerifiedAccount();
      const holds = [];
      for (let i = 0; i < 8; i += 1) holds.push(acquired(await reserveChat(account.accountId, 1)));
      await sleep(900); // settles and sweeps straddle the expiry instant

      const outcomes = await Promise.all([
        ...holds.map((hold) =>
          settleEntitlement({ accountId: account.accountId, holdId: hold.holdId }, { db: c().app }),
        ),
        ...Array.from({ length: 6 }, async (_, i) => {
          await sleep(i * 40);
          return expireDueEntitlementHolds(100, { db: c().ops });
        }),
      ]);
      await sleep(400);
      await expireDueEntitlementHolds(100, { db: c().ops });

      const settled = count(outcomes, (o) => typeof o === "object" && o.kind === "settled");
      expect((await balances(account.accountId)).chat_message).toEqual({
        available: 10 - settled,
        reserved: 0,
        consumed: settled,
      });
      await expectNoDrift();
    });
  });

  // -------------------------------------------------------------------------
  describe("interleaved operations", () => {
    it("leaves entitlement_drift empty under mixed concurrent reserve, settle, release, expiry, grant, revoke and signup", async () => {
      const seed = Number.parseInt(process.env.B1_STRESS_SEED ?? "", 10) || Date.now() % 1_000_000;
      const random = mulberry32(seed);
      const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

      const accounts: VerifiedFixture[] = [];
      for (let i = 0; i < 6; i += 1) {
        const account = await createVerifiedAccount();
        await topUp(account.accountId, "chat_message", 20);
        await topUp(account.accountId, "tour_credit", 2);
        accounts.push(account);
      }
      const referees: Fixture[] = [];
      for (let i = 0; i < 12; i += 1) {
        referees.push(await createPendingAccount({ refCode: accounts[i % 3]!.referralCode }));
      }

      const tally = { acquired: 0, insufficient: 0, settled: 0, released: 0, expired: 0, refused: 0 };
      const driftSamples: number[] = [];
      let running = true;

      const chatTurn = async (accountId: string): Promise<void> => {
        const ttl = pick([1, 1, 2, 300, 300, 300]);
        const action = pick(["settle", "settle", "release", "abandon", "race", "double", "replay"] as const);
        const jitter = Math.floor(random() * 40);
        const turnId = randomUUID();
        const reserved = await reserveChat(accountId, ttl, turnId);
        if (reserved.kind !== "acquired") {
          if (reserved.kind === "refused" && reserved.reason === "insufficient") tally.insufficient += 1;
          return;
        }
        tally.acquired += 1;
        const input = { accountId, holdId: reserved.hold.holdId };
        await sleep(jitter);

        const outcomes: Array<{ kind: string; holdStatus?: string }> = [];
        if (action === "settle") {
          outcomes.push(await settleEntitlement(input, { db: c().app }));
        } else if (action === "release") {
          outcomes.push(await releaseEntitlement(input, { db: c().app }));
        } else if (action === "race") {
          outcomes.push(
            ...(await Promise.all([
              settleEntitlement(input, { db: c().app }),
              releaseEntitlement(input, { db: c().app }),
            ])),
          );
        } else if (action === "double") {
          outcomes.push(
            ...(await Promise.all([
              settleEntitlement(input, { db: c().app }),
              settleEntitlement(input, { db: c().app }),
            ])),
          );
        } else if (action === "replay") {
          const again = await reserveChat(accountId, ttl, turnId);
          expect(again.kind).toBe("replay");
          outcomes.push(await settleEntitlement(input, { db: c().app }));
        }
        for (const outcome of outcomes) {
          if (outcome.kind === "settled") tally.settled += 1;
          else if (outcome.kind === "compensated" && outcome.holdStatus === "released") tally.released += 1;
          else if (outcome.kind === "compensated") tally.expired += 1;
          else tally.refused += 1;
        }
      };

      const tourJob = async (accountId: string): Promise<void> => {
        const reserved = await reserveEntitlement(
          { accountId, kind: "tour_credit", scopeKey: tourJobScope(randomUUID()) },
          { db: c().app },
        );
        if (reserved.kind !== "acquired") return;
        const input = { accountId, holdId: reserved.hold.holdId };
        if (random() < 0.5) await settleEntitlement(input, { db: c().app });
        else await releaseEntitlement({ ...input, reason: "job_rejected" }, { db: c().app });
      };

      const adjust = async (accountId: string): Promise<void> => {
        const kind = pick(["chat_message", "tour_credit"] as const);
        const input = { requestId: requestId("stress"), actor: "ops:stress", accountId, kind, amount: 1 };
        if (random() < 0.5) await grantOperatorEntitlement(input, { db: c().ops });
        else await revokeOperatorEntitlement(input, { db: c().ops });
      };

      const sweeper = (async () => {
        while (running) {
          await expireDueEntitlementHolds(50, { db: c().ops });
          await sleep(20);
        }
      })();
      const sampler = (async () => {
        // Each read is one snapshot: drift must be empty at every instant, not only at rest.
        while (running) {
          driftSamples.push((await getEntitlementDrift({ db: c().ops })).length);
          // Sample continuously during the burst, including on fast hosts.
          if (driftSamples.length >= 6) await sleep(25);
        }
      })();

      const work: Promise<unknown>[] = [];
      for (const account of accounts) {
        for (let i = 0; i < 60; i += 1) work.push(chatTurn(account.accountId));
        for (let i = 0; i < 8; i += 1) work.push(tourJob(account.accountId));
        for (let i = 0; i < 6; i += 1) work.push(adjust(account.accountId));
      }
      for (const referee of referees) work.push(signup(referee));
      try {
        await Promise.all(work); // any rejection (deadlock, constraint) fails the test
      } finally {
        running = false;
        await Promise.all([sweeper, sampler]);
      }

      await sleep(2_200); // the longest short TTL
      while ((await expireDueEntitlementHolds(200, { db: c().ops })) > 0) {
        // drain
      }

      expect(driftSamples.length).toBeGreaterThan(5);
      expect(driftSamples.every((rows) => rows === 0), `drift seen mid-flight (seed ${seed})`).toBe(true);
      await expectNoDrift();

      // Independent of the view: conservation and hold accounting per balance row.
      const broken = await c().su.query(
        `SELECT b.account_id, b.kind
           FROM public.entitlement_balances b
          WHERE b.available + b.reserved + b.consumed <> (
                  SELECT COALESCE(SUM(CASE l.entry_type WHEN 'grant' THEN l.amount
                                                         WHEN 'revoke' THEN -l.amount ELSE 0 END), 0)
                    FROM public.entitlement_ledger l
                   WHERE l.account_id = b.account_id AND l.kind = b.kind)
             OR b.reserved <> (SELECT count(*) FROM public.entitlement_holds h
                                WHERE h.account_id = b.account_id AND h.kind = b.kind
                                  AND h.status = 'active')
             OR b.consumed <> (SELECT count(*) FROM public.entitlement_holds h
                                WHERE h.account_id = b.account_id AND h.kind = b.kind
                                  AND h.status = 'settled')`,
      );
      expect(broken.rows, `seed ${seed}`).toEqual([]);
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM public.entitlement_holds
            WHERE status = 'active' AND expires_at <= now()`,
        ),
      ).toBe(0);

      // The run really exercised every path.
      expect(tally.acquired, `seed ${seed}`).toBeGreaterThan(100);
      for (const key of ["insufficient", "settled", "released", "refused"] as const) {
        expect(tally[key], `${key} (seed ${seed})`).toBeGreaterThan(0);
      }
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM public.entitlement_holds WHERE status = 'expired'`,
        ),
      ).toBeGreaterThan(0);
    });
  });

  // -------------------------------------------------------------------------
  describe("referral identity rules", () => {
    it("a Gmail dot/plus alias of the referrer's own identity earns nothing", async () => {
      const tag = randomBytes(4).toString("hex");
      const referrer = await createVerifiedAccount({ email: `mi.ra${tag}@gmail.com` });
      const alias = await createPendingAccount({
        email: `mira${tag}+promo@googlemail.com`,
        refCode: referrer.referralCode,
      });

      const result = completed(await signup(alias));
      expect(result).toMatchObject({
        source: "executed",
        grantStatus: "duplicate_identity",
        granted: { tourCredits: 0, chatMessages: 0 },
        referral: "ineligible",
        referralCode: null,
      });
      // The second account works, but nobody earned anything.
      expect(
        await scalar<string>(`SELECT status AS v FROM public.accounts WHERE id = $1`, [alias.accountId]),
      ).toBe("verified");
      expect(await balances(alias.accountId)).toEqual({
        tour_credit: { available: 0, reserved: 0, consumed: 0 },
        chat_message: { available: 0, reserved: 0, consumed: 0 },
      });
      expect((await balances(referrer.accountId)).tour_credit.available).toBe(1);
      expect(
        await scalar<string>(`SELECT hold_reason AS v FROM public.referrals WHERE referee_id = $1`, [
          alias.accountId,
        ]),
      ).toBe("self_referral");
      expect(await getReferralSummary(referrer.accountId, ORIGIN, { db: c().app })).toMatchObject({
        referredCount: 0,
        rewardedCount: 0,
        tourCreditsEarned: 0,
      });
      // A replay stays a no-grant.
      expect(completed(await signup(alias))).toMatchObject({
        source: "replayed",
        grantStatus: "duplicate_identity",
        granted: { tourCredits: 0, chatMessages: 0 },
      });
      expect((await reserveChat(alias.accountId)).kind).toBe("refused");
      await expectNoDrift();
    });

    it("an alias of an identity that already earned does not count as a referral", async () => {
      const tag = randomBytes(4).toString("hex");
      const referrer = await createVerifiedAccount();
      await createVerifiedAccount({ email: `first${tag}@gmail.com` });
      const alias = await createPendingAccount({
        email: `f.i.r.s.t${tag}+2@gmail.com`,
        refCode: referrer.referralCode,
      });

      expect(completed(await signup(alias))).toMatchObject({
        grantStatus: "duplicate_identity",
        referral: "ineligible",
      });
      expect((await balances(referrer.accountId)).tour_credit.available).toBe(1);
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM public.entitlement_ledger
            WHERE account_id = $1 AND reason = 'referral'`,
          [referrer.accountId],
        ),
      ).toBe(0);
      await expectNoDrift();
    });

    it("an account cannot refer itself", async () => {
      const account = await createPendingAccount();
      const ownCode = await deriveReferralCode(account.accountId, {
        prefix: REFERRAL_CODE_PREFIX,
        length: REFERRAL_CODE_LENGTH,
        salt: REFERRAL_CODE_SALT,
      });
      await c().su.query(`UPDATE public.accounts SET signup_ref_code = $2 WHERE id = $1`, [
        account.accountId,
        ownCode,
      ]);
      const result = completed(await signup(account));
      expect(result).toMatchObject({ grantStatus: "granted", referral: null, referralCode: ownCode });
      expect((await balances(account.accountId)).tour_credit.available).toBe(1);
      expect(
        await scalar<number>(`SELECT count(*)::int AS v FROM public.referrals WHERE referee_id = $1`, [
          account.accountId,
        ]),
      ).toBe(0);

      // And the table refuses it outright.
      await expectPgError(
        c().su.query(
          `INSERT INTO public.referrals (referee_id, referrer_id, code, status)
           VALUES ($1, $1, $2, 'held_review')`,
          [account.accountId, ownCode],
        ),
        "23514",
      );
    });

    it("two accounts racing to claim one canonical identity: one grant, no error", async () => {
      for (let round = 0; round < 8; round += 1) {
        const tag = randomBytes(4).toString("hex");
        const first = await createPendingAccount({ email: `race${tag}@gmail.com` });
        const second = await createPendingAccount({ email: `r.a.c.e${tag}+x@gmail.com` });
        const results = (
          await releaseTogether([first.accountId, second.accountId], 2, () => [
            signup(first),
            signup(second),
          ])
        ).map(completed);

        expect(count(results, (r) => r.grantStatus === "granted")).toBe(1);
        expect(count(results, (r) => r.grantStatus === "duplicate_identity")).toBe(1);
        expect(
          await scalar<number>(
            `SELECT COALESCE(SUM(amount), 0)::int AS v FROM public.entitlement_ledger
              WHERE account_id = ANY($1::uuid[]) AND kind = 'tour_credit'`,
            [[first.accountId, second.accountId]],
          ),
        ).toBe(1);
      }
      await expectNoDrift();
    });

    it("an unknown code, a suspended referrer and a no-grant referrer earn nothing", async () => {
      const unknown = await createPendingAccount({ refCode: "MIRA-0000000000000000" });
      expect(completed(await signup(unknown))).toMatchObject({ grantStatus: "granted", referral: null });

      const suspended = await createVerifiedAccount();
      await c().su.query(`UPDATE public.accounts SET status = 'suspended' WHERE id = $1`, [
        suspended.accountId,
      ]);
      const referee = await createPendingAccount({ refCode: suspended.referralCode });
      expect(completed(await signup(referee))).toMatchObject({
        grantStatus: "granted",
        granted: { tourCredits: 1, chatMessages: 10 },
        referral: "ineligible",
      });
      expect(
        await scalar<number>(
          `SELECT available AS v FROM public.entitlement_balances
            WHERE account_id = $1 AND kind = 'tour_credit'`,
          [suspended.accountId],
        ),
      ).toBe(1);
      // A suspended account cannot spend, and cannot re-run signup.
      expect(await reserveChat(suspended.accountId)).toMatchObject({
        kind: "refused",
        reason: "account_ineligible",
      });
      expect(await signup(suspended)).toEqual({ kind: "refused", reason: "suspended" });
      await expectNoDrift();
    });
  });

  // -------------------------------------------------------------------------
  describe("referral caps", () => {
    async function referralRows(referrerId: string) {
      const rows = await c().su.query<{ status: string; hold_reason: string | null; n: number }>(
        `SELECT status, hold_reason, count(*)::int AS n FROM public.referrals
          WHERE referrer_id = $1 GROUP BY 1, 2 ORDER BY 1, 2`,
        [referrerId],
      );
      return rows.rows;
    }

    async function referralGrants(referrerId: string): Promise<number> {
      return scalar<number>(
        `SELECT COALESCE(SUM(amount), 0)::int AS v FROM public.entitlement_ledger
          WHERE account_id = $1 AND reason = 'referral'`,
        [referrerId],
      );
    }

    function ageRewards(referrerId: string) {
      return asReplica(
        (query) =>
          query(
            `UPDATE public.referrals SET rewarded_at = rewarded_at - interval '2 days'
              WHERE referrer_id = $1 AND status = 'rewarded'`,
            [referrerId],
          ),
        true,
      );
    }

    async function raceReferees(referrer: VerifiedFixture, n: number): Promise<Completed[]> {
      const referees: Fixture[] = [];
      for (let i = 0; i < n; i += 1) {
        referees.push(await createPendingAccount({ refCode: referrer.referralCode }));
      }
      // Every referee blocks on the referrer's row, then all are released at once.
      const results = await releaseTogether([referrer.accountId], n, () => referees.map(signup));
      return results.map(completed);
    }

    it("distinct referees racing the caps: 3 per day, 5 in total, the rest held, never over-rewarded", async () => {
      const referrer = await createVerifiedAccount();

      // Day 1: twelve referees at once. The daily cap admits exactly three.
      const dayOne = await raceReferees(referrer, 12);
      expect(dayOne.every((r) => r.grantStatus === "granted" && r.granted.tourCredits === 1)).toBe(true);
      expect(count(dayOne, (r) => r.referral === "rewarded")).toBe(3);
      expect(count(dayOne, (r) => r.referral === "held_review")).toBe(9);
      expect(await referralRows(referrer.accountId)).toEqual([
        { status: "held_review", hold_reason: "daily_auto_cap", n: 9 },
        { status: "rewarded", hold_reason: null, n: 3 },
      ]);
      expect(await referralGrants(referrer.accountId)).toBe(3);
      expect((await balances(referrer.accountId)).tour_credit.available).toBe(4);

      // Later: ten more at once. The lifetime cap of five admits exactly two.
      await ageRewards(referrer.accountId);
      const dayThree = await raceReferees(referrer, 10);
      expect(count(dayThree, (r) => r.referral === "rewarded")).toBe(2);
      expect(count(dayThree, (r) => r.referral === "held_review")).toBe(8);
      expect(await referralGrants(referrer.accountId)).toBe(5);

      // The sixth referral is held, however long the referrer waits.
      await ageRewards(referrer.accountId);
      const sixth = await raceReferees(referrer, 4);
      expect(sixth.every((r) => r.referral === "held_review")).toBe(true);
      expect(await referralRows(referrer.accountId)).toEqual([
        { status: "held_review", hold_reason: "auto_grant_cap", n: 12 },
        { status: "held_review", hold_reason: "daily_auto_cap", n: 9 },
        { status: "rewarded", hold_reason: null, n: 5 },
      ]);
      expect(await referralGrants(referrer.accountId)).toBe(5);
      expect((await balances(referrer.accountId)).tour_credit).toEqual({
        available: 6,
        reserved: 0,
        consumed: 0,
      });

      // The summary is a COUNT(*) over the attributions (§3.3).
      const summary = await getReferralSummary(referrer.accountId, ORIGIN, { db: c().app });
      expect(summary).toEqual({
        referralCode: referrer.referralCode,
        inviteLink: `${ORIGIN}/r/${referrer.referralCode}`,
        referredCount: 26,
        rewardedCount: 5,
        inReviewCount: 21,
        tourCreditsEarned: 5,
      });
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM public.referrals WHERE referrer_id = $1`,
          [referrer.accountId],
        ),
      ).toBe(summary.referredCount);
      await expectNoDrift();
    });

    it("holds a referral that shares a signup signal with the referrer or with two earlier referees", async () => {
      const referrerIp = randomBytes(32);
      const referrer = await createVerifiedAccount({ ipHash: referrerIp });
      const sameNetwork = await createPendingAccount({
        refCode: referrer.referralCode,
        ipHash: referrerIp,
      });
      expect(completed(await signup(sameNetwork)).referral).toBe("held_review");

      const other = await createVerifiedAccount();
      const device = randomBytes(32);
      const statuses: Array<string | null> = [];
      for (let i = 0; i < 3; i += 1) {
        const referee = await createPendingAccount({ refCode: other.referralCode, deviceHash: device });
        statuses.push(completed(await signup(referee)).referral);
      }
      expect(statuses).toEqual(["rewarded", "rewarded", "held_review"]);
      expect(await referralRows(other.accountId)).toEqual([
        { status: "held_review", hold_reason: "repeated_signal_among_referees", n: 1 },
        { status: "rewarded", hold_reason: null, n: 2 },
      ]);
      expect(await referralGrants(referrer.accountId)).toBe(0);
      await expectNoDrift();
    });

    it("mutual and chained referrers completing at once do not deadlock", async () => {
      const hubs: VerifiedFixture[] = [];
      for (let i = 0; i < 4; i += 1) hubs.push(await createVerifiedAccount());
      const referees: Fixture[] = [];
      for (let i = 0; i < 40; i += 1) {
        referees.push(await createPendingAccount({ refCode: hubs[i % 4]!.referralCode }));
      }
      // Hubs spend while their referees sign up and the sweeper runs: three
      // lock paths crossing the same account rows.
      const results = await Promise.all([
        ...referees.map(signup),
        ...hubs.flatMap((hub) => Array.from({ length: 10 }, () => reserveChat(hub.accountId, 1))),
        ...Array.from({ length: 10 }, () => expireDueEntitlementHolds(50, { db: c().ops })),
      ]);
      expect(results).toHaveLength(90);
      for (const hub of hubs) expect(await referralGrants(hub.accountId)).toBe(3);
      await expectNoDrift();
    });
  });

  // -------------------------------------------------------------------------
  describe("referral_decide", () => {
    async function heldReferees(n: number): Promise<{ referrer: VerifiedFixture; held: Fixture[] }> {
      const referrer = await createVerifiedAccount();
      const held: Fixture[] = [];
      for (let i = 0; i < 3 + n; i += 1) {
        const referee = await createPendingAccount({ refCode: referrer.referralCode });
        const status = completed(await signup(referee)).referral;
        if (status === "held_review") held.push(referee);
      }
      expect(held).toHaveLength(n);
      return { referrer, held };
    }

    const decide = (
      refereeAccountId: string,
      decision: "approve" | "reject",
      id = requestId("decide"),
      actor = "ops:reviewer",
    ) => decideHeldReferral({ requestId: id, actor, refereeAccountId, decision }, { db: c().ops });

    const tourAvailable = async (accountId: string) =>
      (await balances(accountId)).tour_credit.available;

    it("approve grants the referrer one credit exactly once; a replayed request changes nothing", async () => {
      const { referrer, held } = await heldReferees(1);
      const referee = held[0]!;
      const id = requestId("approve");
      expect(await tourAvailable(referrer.accountId)).toBe(4);

      expect(await decide(referee.accountId, "approve", id)).toEqual({
        kind: "completed",
        source: "executed",
        status: "rewarded",
        referrerAccountId: referrer.accountId,
      });
      expect(await tourAvailable(referrer.accountId)).toBe(5);

      // Same request again: the saved outcome, no second credit.
      expect(await decide(referee.accountId, "approve", id)).toMatchObject({
        kind: "completed",
        source: "replayed",
        status: "rewarded",
      });
      // Same id reused for a different payload or actor is refused.
      expect(await decide(referee.accountId, "reject", id)).toMatchObject({
        kind: "refused",
        reason: "request_conflict",
      });
      expect(await decide(referee.accountId, "approve", id, "ops:someone-else")).toMatchObject({
        kind: "refused",
        reason: "request_conflict",
      });
      // A new request for the same decision is a no-op; the opposite is a conflict.
      expect(await decide(referee.accountId, "approve")).toMatchObject({
        kind: "refused",
        reason: "already_decided",
      });
      expect(await decide(referee.accountId, "reject")).toMatchObject({
        kind: "refused",
        reason: "decision_conflict",
      });
      expect(await tourAvailable(referrer.accountId)).toBe(5);

      const row = await c().su.query(
        `SELECT status, decided_by, rewarded_at IS NOT NULL AS rewarded FROM public.referrals
          WHERE referee_id = $1`,
        [referee.accountId],
      );
      expect(row.rows[0]).toEqual({ status: "rewarded", decided_by: "ops:reviewer", rewarded: true });
      const audit = await c().su.query<{ actor: string; action: string; outcome: string }>(
        `SELECT actor, action, detail ->> 'outcome' AS outcome FROM public.audit_events
          WHERE request_id = $1`,
        [id],
      );
      expect(audit.rows).toEqual([
        { actor: "ops:reviewer", action: "referral_decide", outcome: "rewarded" },
      ]);
      await expectNoDrift();
    });

    it("30 parallel approvals of one held referral grant one credit", async () => {
      const { referrer, held } = await heldReferees(1);
      const referee = held[0]!;
      const results = await releaseTogether([referrer.accountId, referee.accountId], 30, () =>
        Array.from({ length: 30 }, () => decide(referee.accountId, "approve")),
      );
      expect(count(results, (r) => r.kind === "completed" && r.status === "rewarded")).toBe(1);
      expect(count(results, (r) => r.kind === "refused" && r.reason === "already_decided")).toBe(29);
      expect(await tourAvailable(referrer.accountId)).toBe(5);
      await expectNoDrift();
    });

    it("reject grants nothing and is final; approve racing reject has one winner", async () => {
      const { referrer, held } = await heldReferees(7);
      const rejected = held[0]!;
      expect(await decide(rejected.accountId, "reject")).toMatchObject({
        kind: "completed",
        status: "rejected",
      });
      expect(await decide(rejected.accountId, "reject")).toMatchObject({
        kind: "refused",
        reason: "already_decided",
      });
      expect(await decide(rejected.accountId, "approve")).toMatchObject({
        kind: "refused",
        reason: "decision_conflict",
      });
      expect(await tourAvailable(referrer.accountId)).toBe(4);

      let approvals = 0;
      for (const [index, referee] of held.slice(1).entries()) {
        const results = await releaseTogether([referrer.accountId, referee.accountId], 2, () => {
          const approve = decide(referee.accountId, "approve");
          const reject = decide(referee.accountId, "reject");
          return index % 2 === 0 ? [approve, reject] : [reject, approve];
        });
        const winners = results.filter((r) => r.kind === "completed");
        expect(winners).toHaveLength(1);
        expect(count(results, (r) => r.kind === "refused" && r.reason === "decision_conflict")).toBe(1);
        if (winners[0]!.kind === "completed" && winners[0]!.status === "rewarded") approvals += 1;
      }
      expect(await tourAvailable(referrer.accountId)).toBe(4 + approvals);
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM public.referrals
            WHERE referrer_id = $1 AND status = 'rewarded'`,
          [referrer.accountId],
        ),
      ).toBe(3 + approvals);
      await expectNoDrift();
    });

    it("refuses to reward a suspended referrer and non-reviewable referrals", async () => {
      const { referrer, held } = await heldReferees(2);
      const rewarded = await scalar<string>(
        `SELECT referee_id::text AS v FROM public.referrals
          WHERE referrer_id = $1 AND status = 'rewarded' LIMIT 1`,
        [referrer.accountId],
      );
      // An automatically rewarded referral is already decided.
      expect(await decide(rewarded, "approve")).toMatchObject({ reason: "already_decided" });
      expect(await decide(randomUUID(), "approve")).toMatchObject({ reason: "not_found" });

      await c().su.query(`UPDATE public.accounts SET status = 'suspended' WHERE id = $1`, [
        referrer.accountId,
      ]);
      expect(await decide(held[0]!.accountId, "approve")).toMatchObject({
        kind: "refused",
        reason: "ineligible",
      });
      expect(await decide(held[0]!.accountId, "reject")).toMatchObject({
        kind: "completed",
        status: "rejected",
      });
      expect(
        await scalar<number>(
          `SELECT available AS v FROM public.entitlement_balances
            WHERE account_id = $1 AND kind = 'tour_credit'`,
          [referrer.accountId],
        ),
      ).toBe(4);

      // An ineligible attribution (duplicate identity) is terminal.
      const tag = randomBytes(4).toString("hex");
      const owner = await createVerifiedAccount({ email: `dup${tag}@gmail.com` });
      const alias = await createPendingAccount({
        email: `d.u.p${tag}@gmail.com`,
        refCode: owner.referralCode,
      });
      await signup(alias);
      expect(await decide(alias.accountId, "approve")).toMatchObject({
        kind: "refused",
        reason: "not_reviewable",
      });
      expect(await tourAvailable(owner.accountId)).toBe(1);
      await expectNoDrift();
    });
  });

  // -------------------------------------------------------------------------
  describe("operator grant and revoke", () => {
    const grant = (
      accountId: string,
      amount: number,
      id: string,
      kind: EntitlementKind = "tour_credit",
      actor = "ops:minh",
    ) => grantOperatorEntitlement({ requestId: id, actor, accountId, kind, amount }, { db: c().ops });
    const revoke = (accountId: string, amount: number, id: string, kind: EntitlementKind = "tour_credit") =>
      revokeOperatorEntitlement(
        { requestId: id, actor: "ops:minh", accountId, kind, amount },
        { db: c().ops },
      );

    it("30 parallel grants with one request id apply once", async () => {
      const account = await createVerifiedAccount();
      const id = requestId("grant");
      const results = await releaseTogether([account.accountId], 30, () =>
        Array.from({ length: 30 }, () => grant(account.accountId, 2, id)),
      );
      expect(count(results, (r) => r.kind === "completed" && r.source === "executed")).toBe(1);
      expect(count(results, (r) => r.kind === "completed" && r.source === "replayed")).toBe(29);
      expect((await balances(account.accountId)).tour_credit.available).toBe(3);
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM public.entitlement_ledger WHERE idempotency_key = $1`,
          [`operator:${id}`],
        ),
      ).toBe(1);
      expect(
        await scalar<number>(`SELECT count(*)::int AS v FROM public.audit_events WHERE request_id = $1`, [
          id,
        ]),
      ).toBe(1);

      // The id is bound to its payload, actor and operation.
      expect(await grant(account.accountId, 3, id)).toMatchObject({ reason: "request_conflict" });
      expect(await grant(account.accountId, 2, id, "tour_credit", "ops:other")).toMatchObject({
        reason: "request_conflict",
      });
      expect(await revoke(account.accountId, 2, id)).toMatchObject({ reason: "request_conflict" });
      expect((await balances(account.accountId)).tour_credit.available).toBe(3);
      await expectNoDrift();
    });

    it("bounds the amount and refuses accounts that are not verified", async () => {
      const account = await createVerifiedAccount();
      const pending = await createPendingAccount();
      await expect(grant(account.accountId, 6, requestId("big"))).rejects.toMatchObject({ code: "22023" });
      await expect(grant(account.accountId, 0, requestId("zero"))).rejects.toMatchObject({ code: "22023" });
      await expect(
        grant(account.accountId, 101, requestId("big"), "chat_message"),
      ).rejects.toMatchObject({ code: "22023" });
      await expect(grant(account.accountId, 1, "short")).rejects.toMatchObject({ code: "22023" });

      const id = requestId("pending");
      expect(await grant(pending.accountId, 1, id)).toEqual({
        kind: "refused",
        source: "executed",
        reason: "account_ineligible",
      });
      expect(await grant(pending.accountId, 1, id)).toMatchObject({
        source: "replayed",
        reason: "account_ineligible",
      });
      expect(await grant(randomUUID(), 1, requestId("ghost"))).toMatchObject({ reason: "not_found" });
      expect((await balances(account.accountId)).tour_credit.available).toBe(1);
      await expectNoDrift();
    });

    it("revoke debits the available balance only and never goes negative", async () => {
      const account = await createVerifiedAccount();
      await topUp(account.accountId, "tour_credit", 3); // 4 available
      acquired(
        await reserveEntitlement(
          { accountId: account.accountId, kind: "tour_credit", scopeKey: tourJobScope(randomUUID()) },
          { db: c().app },
        ),
      ); // 3 available, 1 reserved

      const results = await releaseTogether([account.accountId], 20, () =>
        Array.from({ length: 20 }, () => revoke(account.accountId, 1, requestId("revoke"))),
      );
      expect(count(results, (r) => r.kind === "completed")).toBe(3);
      expect(count(results, (r) => r.kind === "refused" && r.reason === "insufficient")).toBe(17);
      // The held unit is untouched.
      expect((await balances(account.accountId)).tour_credit).toEqual({
        available: 0,
        reserved: 1,
        consumed: 0,
      });

      // A refusal is saved too: the same request stays refused after a top-up.
      const id = requestId("revoke-later");
      expect(await revoke(account.accountId, 2, id)).toMatchObject({
        kind: "refused",
        source: "executed",
        reason: "insufficient",
      });
      await topUp(account.accountId, "tour_credit", 5);
      expect(await revoke(account.accountId, 2, id)).toMatchObject({
        kind: "refused",
        source: "replayed",
        reason: "insufficient",
      });
      expect(await revoke(account.accountId, 2, requestId("revoke-now"))).toEqual({
        kind: "completed",
        source: "executed",
        amount: 2,
        available: 3,
      });
      const entry = await c().su.query(
        `SELECT entry_type, reason, actor, delta FROM public.entitlement_ledger
          WHERE account_id = $1 AND entry_type = 'revoke' ORDER BY id DESC LIMIT 1`,
        [account.accountId],
      );
      expect(entry.rows[0]).toEqual({ entry_type: "revoke", reason: "abuse", actor: "ops:minh", delta: -2 });
      await expectNoDrift();
    });
  });

  // -------------------------------------------------------------------------
  describe("suspension", () => {
    it("suspend racing signup: the account is either fully completed or untouched", async () => {
      const referrer = await createVerifiedAccount();
      let completedFirst = 0;
      let suspendedFirst = 0;

      for (let round = 0; round < 16; round += 1) {
        const account = await createPendingAccount({
          refCode: round < 2 ? referrer.referralCode : null,
        });
        const suspend = () =>
          c().su.query(`UPDATE public.accounts SET status = 'suspended' WHERE id = $1`, [
            account.accountId,
          ]);

        const gate = await c().su.connect();
        let calls: [Promise<CompleteAccountSignupResult>, Promise<unknown>];
        try {
          await gate.query("BEGIN");
          await gate.query(`SELECT 1 FROM public.accounts WHERE id = $1 FOR UPDATE`, [account.accountId]);
          // Alternate which contender queues first on the row.
          if (round % 2 === 0) {
            const first = signup(account);
            await waitForLockWaiters(1);
            calls = [first, suspend()];
          } else {
            const first = suspend();
            await waitForLockWaiters(1);
            calls = [signup(account), first];
          }
          await waitForLockWaiters(2);
          await gate.query("COMMIT");
        } finally {
          gate.release();
        }
        const [result] = await Promise.all(calls);

        const state = await c().su.query<{
          status: string;
          grant_status: string | null;
          claims: number;
          codes: number;
          ledger: number;
          referrals: number;
        }>(
          `SELECT a.status, a.grant_status,
                  (SELECT count(*)::int FROM public.identity_claims i WHERE i.account_id = a.id) AS claims,
                  (SELECT count(*)::int FROM public.referral_codes rc WHERE rc.account_id = a.id) AS codes,
                  (SELECT count(*)::int FROM public.entitlement_ledger l WHERE l.account_id = a.id) AS ledger,
                  (SELECT count(*)::int FROM public.referrals r WHERE r.referee_id = a.id) AS referrals
             FROM public.accounts a WHERE a.id = $1`,
          [account.accountId],
        );
        const row = state.rows[0]!;
        expect(row.status).toBe("suspended");

        if (result.kind === "completed") {
          completedFirst += 1;
          expect(result.source).toBe("executed");
          expect(row).toMatchObject({ grant_status: "granted", claims: 1, codes: 1, ledger: 2 });
        } else {
          suspendedFirst += 1;
          expect(result).toEqual({ kind: "refused", reason: "suspended" });
          expect(row).toMatchObject({ grant_status: null, claims: 0, codes: 0, ledger: 0, referrals: 0 });
        }
      }

      expect(completedFirst + suspendedFirst).toBe(16);
      expect(completedFirst, "signup-first ordering was never exercised").toBeGreaterThan(0);
      expect(suspendedFirst, "suspend-first ordering was never exercised").toBeGreaterThan(0);
      await expectNoDrift();
    });

    it("a suspended account keeps its accounting: active holds can still be closed", async () => {
      const account = await createVerifiedAccount();
      const first = acquired(await reserveChat(account.accountId, 300));
      const second = acquired(await reserveChat(account.accountId, 300));
      await c().su.query(`UPDATE public.accounts SET status = 'suspended' WHERE id = $1`, [
        account.accountId,
      ]);

      expect((await reserveChat(account.accountId)).kind).toBe("refused");
      expect(
        await settleEntitlement({ accountId: account.accountId, holdId: first.holdId }, { db: c().app }),
      ).toMatchObject({ kind: "settled" });
      expect(
        await releaseEntitlement({ accountId: account.accountId, holdId: second.holdId }, { db: c().app }),
      ).toMatchObject({ kind: "compensated" });
      await expectNoDrift();
    });
  });

  // -------------------------------------------------------------------------
  describe("least privilege", () => {
    const sampleGrant = `SELECT public.entitlement_grant($1::uuid, 'tour_credit', 100, 'operator', 'forged-key')`;

    it("mirasa_app cannot write or read the ledger tables, or mint", async () => {
      const account = await createVerifiedAccount();
      const victim = account.accountId;
      const app = c().app;

      await expectPgError(
        app.query(
          `INSERT INTO public.entitlement_ledger
             (account_id, kind, entry_type, amount, available_delta, reserved_delta, consumed_delta,
              reason, idempotency_key)
           VALUES ($1, 'tour_credit', 'grant', 100, 100, 0, 0, 'operator', 'forged')`,
          [victim],
        ),
        "42501",
      );
      await expectPgError(
        app.query(`UPDATE public.entitlement_balances SET available = 100 WHERE account_id = $1`, [victim]),
        "42501",
      );
      await expectPgError(
        app.query(
          `INSERT INTO public.entitlement_balances (account_id, kind, available) VALUES ($1, 'tour_credit', 100)`,
          [randomUUID()],
        ),
        "42501",
      );
      await expectPgError(
        app.query(
          `INSERT INTO public.referrals (referee_id, referrer_id, code, status, rewarded_at)
           VALUES ($1, $2, 'MIRA-AAAA', 'rewarded', now())`,
          [randomUUID(), victim],
        ),
        "42501",
      );
      await expectPgError(
        app.query(`UPDATE public.referrals SET status = 'rewarded' WHERE referrer_id = $1`, [victim]),
        "42501",
      );
      await expectPgError(
        app.query(`UPDATE public.entitlement_holds SET status = 'released' WHERE account_id = $1`, [victim]),
        "42501",
      );
      for (const table of LEDGER_TABLES) {
        await expectPgError(app.query(`DELETE FROM public.${table}`), "42501");
        await expectPgError(app.query(`SELECT 1 FROM public.${table} LIMIT 1`), "42501");
      }
      await expectPgError(app.query(`SELECT 1 FROM public.entitlement_drift LIMIT 1`), "42501");
      await expectPgError(app.query(`SELECT nextval('public.entitlement_ledger_id_seq')`), "42501");

      // The mint and every operator routine are out of reach.
      await expectPgError(app.query(sampleGrant, [victim]), "42501");
      await expectPgError(
        app.query(
          `SELECT * FROM public.entitlement_operator_grant('req-forged-1', 'app', $1, 'tour_credit', 1)`,
          [victim],
        ),
        "42501",
      );
      await expectPgError(
        app.query(`SELECT * FROM public.entitlement_revoke('req-forged-2', 'app', $1, 'tour_credit', 1)`, [
          victim,
        ]),
        "42501",
      );
      await expectPgError(
        app.query(`SELECT * FROM public.referral_decide('req-forged-3', 'app', $1, 'approve')`, [victim]),
        "42501",
      );
      await expectPgError(app.query(`SELECT public.entitlement_expire_due(10)`), "42501");
      await expectPgError(
        app.query(`SELECT * FROM public.account_complete_signup($1, $2, 'email_otp', 'MIRA-ABCD')`, [
          victim,
          randomBytes(32),
        ]),
        "42501",
      );
      await expectPgError(
        app.query(
          `SELECT public.entitlement__ledger_append($1, 'tour_credit', 'grant', 100, 'operator', 'k', NULL, 'app', NULL, NULL)`,
          [victim],
        ),
        "42501",
      );

      expect((await balances(victim)).tour_credit.available).toBe(1);
      await expectNoDrift();
    });

    it("mirasa_auth can only complete signups; mirasa_ops can review but never mint directly or write tables", async () => {
      const account = await createVerifiedAccount();
      const { auth, ops } = c();

      await expectPgError(auth.query(sampleGrant, [account.accountId]), "42501");
      await expectPgError(
        auth.query(`SELECT * FROM public.entitlement_reserve($1, 'chat_message', 'chat_turn:x')`, [
          account.accountId,
        ]),
        "42501",
      );
      await expectPgError(auth.query(`SELECT 1 FROM public.entitlement_ledger LIMIT 1`), "42501");
      await expectPgError(auth.query(`SELECT * FROM public.entitlement_balances_get($1)`, [account.accountId]), "42501");

      await expectPgError(ops.query(sampleGrant, [account.accountId]), "42501");
      await expectPgError(
        ops.query(`UPDATE public.entitlement_balances SET available = 100 WHERE account_id = $1`, [
          account.accountId,
        ]),
        "42501",
      );
      await expectPgError(ops.query(`DELETE FROM public.entitlement_ledger`), "42501");
      await expectPgError(
        ops.query(`UPDATE public.referrals SET status = 'rewarded' WHERE referrer_id = $1`, [account.accountId]),
        "42501",
      );
      await expectPgError(
        ops.query(`SELECT * FROM public.entitlement_reserve($1, 'chat_message', 'chat_turn:x')`, [
          account.accountId,
        ]),
        "42501",
      );
      await expectPgError(
        ops.query(`SELECT * FROM public.account_complete_signup($1, $2, 'email_otp', 'MIRA-ABCD')`, [
          account.accountId,
          randomBytes(32),
        ]),
        "42501",
      );
      // Ops may read the ledger for review.
      expect((await ops.query(`SELECT count(*) FROM public.entitlement_ledger`)).rows).toHaveLength(1);
      expect((await balances(account.accountId)).tour_credit.available).toBe(1);
    });

    it("a role holding only PUBLIC privileges can execute nothing and read nothing", async () => {
      const account = await createVerifiedAccount();
      const outsider = c().outsider;
      await expectPgError(outsider.query(sampleGrant, [account.accountId]), "42501");
      await expectPgError(
        outsider.query(`SELECT * FROM public.entitlement_reserve($1, 'chat_message', 'chat_turn:x')`, [
          account.accountId,
        ]),
        "42501",
      );
      await expectPgError(
        outsider.query(`SELECT * FROM public.account_complete_signup($1, $2, 'email_otp', 'MIRA-ABCD')`, [
          account.accountId,
          randomBytes(32),
        ]),
        "42501",
      );
      await expectPgError(outsider.query(`SELECT * FROM public.entitlement_balances_get($1)`, [account.accountId]), "42501");
      await expectPgError(outsider.query(`SELECT 1 FROM public.entitlement_ledger LIMIT 1`), "42501");
    });

    it("the catalog grant matrix is exactly the intended one", async () => {
      const functions = await c().su.query<{
        name: string;
        signature: string;
        definer: boolean;
        config: string[] | null;
        app: boolean;
        auth: boolean;
        ops: boolean;
        outsider: boolean;
      }>(
        `SELECT p.proname AS name,
                p.oid::regprocedure::text AS signature,
                p.prosecdef AS definer,
                p.proconfig AS config,
                has_function_privilege('mirasa_app', p.oid, 'EXECUTE') AS app,
                has_function_privilege('mirasa_auth', p.oid, 'EXECUTE') AS auth,
                has_function_privilege('mirasa_ops', p.oid, 'EXECUTE') AS ops,
                has_function_privilege('b1_outsider', p.oid, 'EXECUTE') AS outsider
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public'
            AND (p.proname LIKE 'entitlement%' OR p.proname LIKE 'referral%'
                 OR p.proname = 'account_complete_signup')
          ORDER BY p.proname`,
      );

      const executable = (role: "app" | "auth" | "ops" | "outsider") =>
        functions.rows.filter((row) => row[role]).map((row) => row.name).sort();

      expect(functions.rows).toHaveLength(19);
      expect(executable("outsider")).toEqual([]);
      expect(executable("auth")).toEqual(["account_complete_signup"]);
      expect(executable("app")).toEqual([
        "entitlement_balances_get",
        "entitlement_release",
        "entitlement_reserve",
        "entitlement_settle",
        "referral_summary_get",
      ]);
      expect(executable("ops")).toEqual([
        "entitlement_balances_get",
        "entitlement_expire_due",
        "entitlement_operator_grant",
        "entitlement_revoke",
        "referral_decide",
        "referral_summary_get",
      ]);

      // Every function pins its search path; no overload slipped through.
      expect(new Set(functions.rows.map((row) => row.name)).size).toBe(functions.rows.length);
      for (const row of functions.rows) {
        expect(row.config, row.signature).toEqual(["search_path=pg_catalog, public, pg_temp"]);
      }
      expect(functions.rows.filter((row) => row.definer).map((row) => row.name).sort()).toEqual([
        "account_complete_signup",
        "entitlement_balances_get",
        "entitlement_expire_due",
        "entitlement_grant",
        "entitlement_operator_grant",
        "entitlement_release",
        "entitlement_reserve",
        "entitlement_revoke",
        "entitlement_settle",
        "referral_decide",
        "referral_summary_get",
      ]);

      const tables = await c().su.query<{ rel: string; role: string; privileges: string[] }>(
        `SELECT t.rel, r.role,
                ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) AS p
                       WHERE has_table_privilege(r.role, 'public.' || t.rel, p)) AS privileges
           FROM unnest($1::text[]) AS t(rel)
          CROSS JOIN unnest(ARRAY['mirasa_app','mirasa_auth','mirasa_ops','b1_outsider']) AS r(role)
          ORDER BY 1, 2`,
        [[...LEDGER_TABLES, "entitlement_drift"]],
      );
      for (const row of tables.rows) {
        expect(row.privileges, `${row.role} on ${row.rel}`).toEqual(
          row.role === "mirasa_ops" ? ["SELECT"] : [],
        );
      }
    });

    it("even the table owner cannot rewrite history", async () => {
      const account = await createVerifiedAccount();
      const hold = acquired(await reserveChat(account.accountId, 300));
      await settleEntitlement({ accountId: account.accountId, holdId: hold.holdId }, { db: c().app });
      const owner = c().owner;

      await expectPgError(
        owner.query(`UPDATE public.entitlement_ledger SET amount = 99 WHERE account_id = $1`, [
          account.accountId,
        ]),
        "23000",
      );
      await expectPgError(
        owner.query(`DELETE FROM public.entitlement_ledger WHERE account_id = $1`, [account.accountId]),
        "23000",
      );
      await expectPgError(owner.query(`TRUNCATE public.entitlement_ledger CASCADE`), "23000");
      await expectPgError(
        owner.query(`UPDATE public.entitlement_holds SET status = 'active', closed_at = NULL WHERE id = $1`, [
          hold.holdId,
        ]),
        "23000",
      );
      await expectPgError(
        owner.query(`DELETE FROM public.entitlement_holds WHERE id = $1`, [hold.holdId]),
        "23000",
      );
      await expectPgError(
        owner.query(`DELETE FROM public.entitlement_balances WHERE account_id = $1`, [account.accountId]),
        "23000",
      );
      await expectPgError(
        owner.query(`UPDATE public.referral_codes SET code = 'MIRA-FFFF' WHERE account_id = $1`, [
          account.accountId,
        ]),
        "23000",
      );
      // Balances cannot go negative, whoever asks.
      await expectPgError(
        owner.query(`UPDATE public.entitlement_balances SET available = -1 WHERE account_id = $1`, [
          account.accountId,
        ]),
        "23514",
      );
      await expectNoDrift();
    });

    it("refuses to run outside READ COMMITTED", async () => {
      const account = await createVerifiedAccount();
      const client = await c().app.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await expectPgError(
          client.query(`SELECT * FROM public.entitlement_reserve($1, 'chat_message', 'chat_turn:rr')`, [
            account.accountId,
          ]),
          "0A000",
        );
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });
  });

  // -------------------------------------------------------------------------
  describe("entitlement_drift detects corruption", () => {
    it("reports wrong balances, missing rows and errors that cancel out", async () => {
      const referrer = await createVerifiedAccount();
      const referee = await createPendingAccount({ refCode: referrer.referralCode });
      expect(completed(await signup(referee)).referral).toBe("rewarded");
      const settledHold = acquired(await reserveChat(referrer.accountId, 300));
      const releasedHold = acquired(await reserveChat(referrer.accountId, 300));
      await settleEntitlement({ accountId: referrer.accountId, holdId: settledHold.holdId }, { db: c().app });
      await releaseEntitlement({ accountId: referrer.accountId, holdId: releasedHold.holdId }, { db: c().app });
      await expectNoDrift();

      const problems = (corrupt: string, params: unknown[]) =>
        asReplica(async (query) => {
          await query(corrupt, params);
          const rows = await query(
            `SELECT problem FROM public.entitlement_drift WHERE account_id = $1 ORDER BY 1`,
            [referrer.accountId],
          );
          return [...new Set(rows.rows.map((row: { problem: string }) => row.problem))];
        }, false);

      // A balance that disagrees with the ledger.
      expect(
        await problems(
          `UPDATE public.entitlement_balances SET available = available + 1
            WHERE account_id = $1 AND kind = 'tour_credit'`,
          [referrer.accountId],
        ),
      ).toEqual(["balance_mismatch"]);

      // A missing balance row.
      expect(
        await problems(
          `DELETE FROM public.entitlement_balances WHERE account_id = $1 AND kind = 'chat_message'`,
          [referrer.accountId],
        ),
      ).toEqual(["balance_mismatch"]);

      // A missing ledger row (the settle entry).
      expect(
        await problems(`DELETE FROM public.entitlement_ledger WHERE hold_id = $1 AND entry_type = 'settle'`, [
          settledHold.holdId,
        ]),
      ).toEqual(["balance_mismatch", "hold_entry_mismatch"]);

      // Cancelling errors: swap the two holds' terminal states. Every sum still
      // matches, so only the per-hold check can see it.
      expect(
        await problems(
          `UPDATE public.entitlement_holds
              SET status = CASE WHEN id = $2 THEN 'released' ELSE 'settled' END
            WHERE account_id = $1 AND id IN ($2, $3)`,
          [referrer.accountId, settledHold.holdId, releasedHold.holdId],
        ),
      ).toEqual(["hold_entry_mismatch"]);

      // A rewarded referral whose grant vanished, with the balance "fixed" to hide it.
      expect(
        await asReplica(async (query) => {
          await query(`DELETE FROM public.entitlement_ledger WHERE idempotency_key = $1`, [
            `referral:${referee.accountId}`,
          ]);
          await query(
            `UPDATE public.entitlement_balances SET available = available - 1
              WHERE account_id = $1 AND kind = 'tour_credit'`,
            [referrer.accountId],
          );
          const rows = await query(`SELECT problem FROM public.entitlement_drift WHERE account_id = $1`, [
            referrer.accountId,
          ]);
          return rows.rows.map((row: { problem: string }) => row.problem);
        }, false),
      ).toEqual(["referral_reward_mismatch"]);

      // Every corruption was rolled back.
      await expectNoDrift();
    });
  });

  // -------------------------------------------------------------------------
  describe("after everything", () => {
    it("the database never detected a deadlock and the ledger is drift-free", async () => {
      expect(
        await scalar<number>(
          `SELECT deadlocks::int AS v FROM pg_stat_database WHERE datname = current_database()`,
        ),
      ).toBe(0);
      await expectNoDrift();
      // Every balance is non-negative and equals grants minus revokes.
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM public.entitlement_balances b
            WHERE b.available < 0 OR b.reserved < 0 OR b.consumed < 0
               OR b.available + b.reserved + b.consumed <> (
                    SELECT COALESCE(SUM(l.available_delta + l.reserved_delta + l.consumed_delta), 0)
                      FROM public.entitlement_ledger l
                     WHERE l.account_id = b.account_id AND l.kind = b.kind)`,
        ),
      ).toBe(0);
      // No identity ever earned the signup allowance twice.
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM (
             SELECT account_id, kind FROM public.entitlement_ledger
              WHERE reason = 'signup' GROUP BY 1, 2 HAVING count(*) > 1) d`,
        ),
      ).toBe(0);
    });
  });
});
