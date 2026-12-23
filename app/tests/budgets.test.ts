import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleBudgetAlertCron } from "@/app/api/cron/budget-alert/handler";
import {
  APPROVED_MODEL_PRICING,
  computeActualMicroUsdFromTokens,
  estimateWorstCaseMicroUsd,
  reconcileLlmUsage,
  releaseLlmBudget,
  resolveConservativeUnknownCostMicroUsd,
  takeLlmBudget,
} from "@/lib/budgets";
import {
  checkBudgetAlertThresholds,
  getDailyBudgetSnapshots,
  sweepExpiredLlmBudgets,
} from "@/lib/budgets/ops";
import { closeAllPools } from "@/lib/db/pool";
import { runMigrations } from "../scripts/migrate.mjs";

const PG_CANDIDATE_BINS = [
  process.env.PG_BIN,
  "/opt/homebrew/opt/postgresql@17/bin",
  "/usr/local/opt/postgresql@17/bin",
  "/usr/lib/postgresql/17/bin",
].filter((dir): dir is string => Boolean(dir));

function resolvePgBinary(name: "initdb" | "pg_ctl" | "psql"): string {
  for (const dir of PG_CANDIDATE_BINS) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return name;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (!address || typeof address === "string") {
        srv.close();
        reject(new Error("Failed to allocate ephemeral TCP port."));
        return;
      }
      const { port } = address;
      srv.close(() => resolve(port));
    });
  });
}

interface EphemeralPgCluster {
  rootDir: string;
  dataDir: string;
  socketDir: string;
  port: number;
  superUrl: string;
  migrateUrl: string;
  appUrl: string;
  opsUrl: string;
  authUrl: string;
  stopAndCleanup: () => void;
}

async function startEphemeralPg17(): Promise<EphemeralPgCluster> {
  const initdb = resolvePgBinary("initdb");
  const pgCtl = resolvePgBinary("pg_ctl");
  const psql = resolvePgBinary("psql");

  const rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-"));
  const dataDir = path.join(rootDir, "pgdata");
  const socketDir = path.join(rootDir, "sock");
  const logFile = path.join(rootDir, "postgres.log");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });

  const port = await getFreePort();
  const superUser = "mirasa_super";
  const migratePass = randomBytes(12).toString("hex");
  const appPass = randomBytes(12).toString("hex");
  const opsPass = randomBytes(12).toString("hex");
  const authPass = randomBytes(12).toString("hex");

  let stopped = false;
  const stopAndCleanup = () => {
    if (stopped) return;
    stopped = true;
    try {
      execFileSync(pgCtl, ["-D", dataDir, "-m", "immediate", "stop"], {
        stdio: "ignore",
      });
    } catch {
      // Cluster may already be stopped
    }
    try {
      rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  };

  try {
    execFileSync(
      initdb,
      [
        "-D",
        dataDir,
        "--username",
        superUser,
        "--encoding=UTF8",
        "--locale=C",
        "--auth=trust",
      ],
      { stdio: "pipe" },
    );

    const confPath = path.join(dataDir, "postgresql.auto.conf");
    writeFileSync(
      confPath,
      [
        `listen_addresses = '127.0.0.1'`,
        `port = ${port}`,
        `unix_socket_directories = '${socketDir}'`,
        `max_connections = 60`,
        `shared_buffers = 32MB`,
        `fsync = off`,
        `synchronous_commit = off`,
        `full_page_writes = off`,
        `timezone = 'Asia/Ho_Chi_Minh'`,
      ].join("\n") + "\n",
      "utf8",
    );

    execFileSync(pgCtl, ["-D", dataDir, "-l", logFile, "-w", "start"], {
      stdio: "pipe",
    });

    const rolesSql = `
      CREATE ROLE mirasa_owner NOLOGIN;
      CREATE ROLE mirasa_migrate LOGIN PASSWORD '${migratePass}' IN ROLE mirasa_owner;
      CREATE ROLE mirasa_app LOGIN PASSWORD '${appPass}';
      CREATE ROLE mirasa_ops LOGIN PASSWORD '${opsPass}';
      CREATE ROLE mirasa_auth LOGIN PASSWORD '${authPass}';
    `;
    execFileSync(
      psql,
      [
        "-h",
        socketDir,
        "-p",
        String(port),
        "-U",
        superUser,
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        rolesSql,
      ],
      { stdio: "pipe" },
    );

    execFileSync(
      psql,
      [
        "-h",
        socketDir,
        "-p",
        String(port),
        "-U",
        superUser,
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "CREATE DATABASE mirasa OWNER mirasa_owner ENCODING 'UTF8';",
      ],
      { stdio: "pipe" },
    );

    const extSql = `
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      CREATE EXTENSION IF NOT EXISTS citext;
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO mirasa_owner;
    `;
    execFileSync(
      psql,
      [
        "-h",
        socketDir,
        "-p",
        String(port),
        "-U",
        superUser,
        "-d",
        "mirasa",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        extSql,
      ],
      { stdio: "pipe" },
    );
  } catch (error) {
    stopAndCleanup();
    throw error;
  }

  return {
    rootDir,
    dataDir,
    socketDir,
    port,
    superUrl: `postgresql://${superUser}@127.0.0.1:${port}/mirasa`,
    migrateUrl: `postgresql://mirasa_migrate:${migratePass}@127.0.0.1:${port}/mirasa`,
    appUrl: `postgresql://mirasa_app:${appPass}@127.0.0.1:${port}/mirasa`,
    opsUrl: `postgresql://mirasa_ops:${opsPass}@127.0.0.1:${port}/mirasa`,
    authUrl: `postgresql://mirasa_auth:${authPass}@127.0.0.1:${port}/mirasa`,
    stopAndCleanup,
  };
}

const TEST_CRON_SECRET = "test-b4-cron-secret-0123456789abcdef";
const ORIGINAL_ENV = { ...process.env };

describe("PR2 Slice B4: Atomic LLM Daily Budget Guard, Reconciliation & Spend Watchdog", () => {
  let cluster: EphemeralPgCluster;
  let adminPool: Pool;
  let appPool: Pool;
  let opsPool: Pool;
  let testAccountId: string;
  let testListingId: string;
  let secondListingId: string;

  beforeAll(async () => {
    cluster = await startEphemeralPg17();

    const silentLogger = { log: () => undefined };
    const migrationsDir = path.resolve(__dirname, "../database/migrations");

    // Apply migrations cleanly as mirasa_migrate (exact production role)
    const firstRun = await runMigrations({
      databaseUrl: cluster.migrateUrl,
      dir: migrationsDir,
      logger: silentLogger,
    });
    expect(firstRun.newlyApplied).toBeGreaterThanOrEqual(4);

    // Repeat run is a clean idempotent no-op
    const secondRun = await runMigrations({
      databaseUrl: cluster.migrateUrl,
      dir: migrationsDir,
      logger: silentLogger,
    });
    expect(secondRun.newlyApplied).toBe(0);
    expect(secondRun.skipped).toBe(firstRun.total);

    adminPool = new Pool({ connectionString: cluster.migrateUrl, max: 10 });
    appPool = new Pool({ connectionString: cluster.appUrl, max: 25 });
    opsPool = new Pool({ connectionString: cluster.opsUrl, max: 10 });

    // Seed an owner account and two listings for FK-backed tests
    const accRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.accounts (auth_user_id, email, display_name, status)
       VALUES ('ba-test-b4-owner', 'owner-b4@example.com', 'B4 Owner', 'verified')
       RETURNING id`,
    );
    testAccountId = accRes.rows[0]!.id;

    const list1 = await adminPool.query<{ id: string }>(
      `INSERT INTO public.listings (slug, owner_account_id, site_id, title, property_type)
       VALUES ('zr3-b4-test-1', $1, 'zr3-1615', 'ZR3 Test Listing 1', 'ResidentialLease')
       RETURNING id`,
      [testAccountId],
    );
    testListingId = list1.rows[0]!.id;

    const list2 = await adminPool.query<{ id: string }>(
      `INSERT INTO public.listings (slug, owner_account_id, site_id, title, property_type)
       VALUES ('zr3-b4-test-2', $1, 'zr3-1616', 'ZR3 Test Listing 2', 'ResidentialLease')
       RETURNING id`,
      [testAccountId],
    );
    secondListingId = list2.rows[0]!.id;
  }, 60_000);

  afterAll(async () => {
    await closeAllPools();
    await Promise.all([
      appPool?.end().catch(() => undefined),
      opsPool?.end().catch(() => undefined),
      adminPool?.end().catch(() => undefined),
    ]);
    cluster?.stopAndCleanup();
  }, 30_000);

  beforeEach(async () => {
    process.env = {
      ...ORIGINAL_ENV,
      DATABASE_URL: cluster.appUrl,
      OPS_DATABASE_URL: cluster.opsUrl,
      CRON_SECRET: TEST_CRON_SECRET,
      OPERATOR_ALERT_EMAIL: "ops-alerts@example.com",
    };

    // Reset budget state and defaults cleanly before each test
    await adminPool.query(`
      TRUNCATE public.llm_usage_events, public.llm_budget_daily, public.notification_outbox, public.audit_events;
      UPDATE public.app_config SET value = '3000000'::jsonb WHERE key = 'llm_budget_global_daily_microusd';
      UPDATE public.app_config SET value = '1000000'::jsonb WHERE key = 'llm_budget_listing_daily_microusd';
      UPDATE public.app_config SET value = '80'::jsonb WHERE key = 'llm_budget_alert_threshold_pct';
    `);
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("initializes D-4 defaults in app_config ($3.00 global, $1.00 listing)", async () => {
    const res = await opsPool.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM public.app_config
        WHERE key LIKE 'llm_budget_%'
        ORDER BY key ASC`,
    );
    const byKey = Object.fromEntries(res.rows.map((r) => [r.key, r.value]));
    expect(byKey).toEqual({
      llm_budget_alert_threshold_pct: 80,
      llm_budget_default_ttl_seconds: 120,
      llm_budget_global_daily_microusd: 3000000,
      llm_budget_listing_daily_microusd: 1000000,
    });
  });

  it("respects an environment stop even with a funded database", async () => {
    process.env.MIRA_DAILY_BUDGET_USD = "0";
    expect(await takeLlmBudget({ idempotencyKey: randomUUID(), modelRoute: "test", reserveMicroUsd: 100 },
      { client: appPool })).toMatchObject({ ok: false, reason: "global_budget_exhausted" });
  });

  it("refuses immediately when budget cap is 0 (zero model call permitted)", async () => {
    // 1. Global cap = 0
    await adminPool.query(
      `UPDATE public.app_config SET value = '0'::jsonb WHERE key = 'llm_budget_global_daily_microusd'`,
    );

    const globalBlocked = await takeLlmBudget(
      {
        idempotencyKey: `zero-global-${randomUUID()}`,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "openai/gpt-6-luna",
        reserveMicroUsd: 10_000,
      },
      { client: appPool },
    );

    expect(globalBlocked).toEqual({
      ok: false,
      usageId: null,
      reason: "global_budget_exhausted",
      globalRemainingMicroUsd: 0,
      listingRemainingMicroUsd: 1_000_000,
    });

    const eventsCount = await opsPool.query<{ count: string }>(
      "SELECT count(*) AS count FROM public.llm_usage_events",
    );
    expect(Number(eventsCount.rows[0]?.count)).toBe(0);

    // 2. Global cap restored, listing cap = 0 -> refuses listing without reserving global
    await adminPool.query(`
      TRUNCATE public.llm_budget_daily;
      UPDATE public.app_config SET value = '3000000'::jsonb WHERE key = 'llm_budget_global_daily_microusd';
      UPDATE public.app_config SET value = '0'::jsonb WHERE key = 'llm_budget_listing_daily_microusd';
    `);

    const listingBlocked = await takeLlmBudget(
      {
        idempotencyKey: `zero-listing-${randomUUID()}`,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "google/gemini-3.8-flash",
        reserveMicroUsd: 5_000,
      },
      { client: appPool },
    );

    expect(listingBlocked).toEqual({
      ok: false,
      usageId: null,
      reason: "listing_budget_exhausted",
      globalRemainingMicroUsd: 3_000_000,
      listingRemainingMicroUsd: 0,
    });

    const globalRow = await opsPool.query<{ reserved_microusd: string }>(
      `SELECT reserved_microusd FROM public.llm_budget_daily WHERE scope = 'global'`,
    );
    expect(Number(globalRow.rows[0]?.reserved_microusd)).toBe(0);
  });

  it("enforces exact cap with zero overspend under 20 parallel calls racing for the last $0.10", async () => {
    // Configure global cap to exactly $0.10 (100,000 microusd)
    await adminPool.query(
      `UPDATE public.app_config SET value = '100000'::jsonb WHERE key = 'llm_budget_global_daily_microusd'`,
    );

    // 20 concurrent calls across two listings, each asking for $0.025 (25,000 microusd)
    // Only 4 * 25,000 = 100,000 should win; 16 must be cleanly refused with zero deadlocks.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        takeLlmBudget(
          {
            idempotencyKey: `race-global-${i}-${randomUUID()}`,
            listingId: i % 2 === 0 ? testListingId : secondListingId,
            accountId: testAccountId,
            modelRoute: "openai/gpt-6-luna",
            reserveMicroUsd: 25_000,
          },
          { client: appPool },
        ),
      ),
    );

    const winners = results.filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);

    expect(winners).toHaveLength(4);
    expect(losers).toHaveLength(16);
    for (const loser of losers) {
      expect(loser.usageId).toBeNull();
      expect(loser.reason).toBe("global_budget_exhausted");
    }

    const globalRow = await opsPool.query<{
      cap_microusd: string;
      reserved_microusd: string;
      spent_microusd: string;
    }>(
      `SELECT cap_microusd, reserved_microusd, spent_microusd
         FROM public.llm_budget_daily
        WHERE scope = 'global'`,
    );
    expect(Number(globalRow.rows[0]?.cap_microusd)).toBe(100_000);
    expect(Number(globalRow.rows[0]?.reserved_microusd)).toBe(100_000);
    expect(Number(globalRow.rows[0]?.spent_microusd)).toBe(0);

    const usageAgg = await opsPool.query<{ cnt: string; total: string }>(
      `SELECT count(*) AS cnt, COALESCE(sum(reserved_microusd), 0) AS total
         FROM public.llm_usage_events`,
    );
    expect(Number(usageAgg.rows[0]?.cnt)).toBe(4);
    expect(Number(usageAgg.rows[0]?.total)).toBe(100_000);

    // Also race 20 parallel calls on a single listing's last $0.10 while global has $3.00
    await adminPool.query(`
      TRUNCATE public.llm_usage_events, public.llm_budget_daily;
      UPDATE public.app_config SET value = '3000000'::jsonb WHERE key = 'llm_budget_global_daily_microusd';
      UPDATE public.app_config SET value = '100000'::jsonb WHERE key = 'llm_budget_listing_daily_microusd';
    `);

    const listingRace = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        takeLlmBudget(
          {
            idempotencyKey: `race-listing-${i}-${randomUUID()}`,
            listingId: testListingId,
            accountId: testAccountId,
            modelRoute: "google/gemini-3.8-flash",
            reserveMicroUsd: 20_000, // 5 * 20,000 = 100,000
          },
          { client: appPool },
        ),
      ),
    );

    expect(listingRace.filter((r) => r.ok)).toHaveLength(5);
    expect(listingRace.filter((r) => !r.ok)).toHaveLength(15);

    const rows = await opsPool.query<{
      scope: string;
      reserved_microusd: string;
    }>(`SELECT scope, reserved_microusd FROM public.llm_budget_daily ORDER BY scope ASC`);
    const map = Object.fromEntries(
      rows.rows.map((r) => [r.scope, Number(r.reserved_microusd)]),
    );
    expect(map.global).toBe(100_000);
    expect(map[`listing:${testListingId}`]).toBe(100_000);
  });

  it("reconciles actual cost cleanly and settles unknown provider cost conservatively (never 0)", async () => {
    // 1. Known actual cost < reserved -> refunds difference to remaining budget
    const take1 = await takeLlmBudget(
      {
        idempotencyKey: `reconcile-known-${randomUUID()}`,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "openai/gpt-6-luna",
        reserveMicroUsd: 50_000,
      },
      { client: appPool },
    );
    expect(take1.ok).toBe(true);
    expect(take1.usageId).toBeTruthy();

    const rec1 = await reconcileLlmUsage(
      {
        usageId: take1.usageId!,
        actualMicroUsd: 12_500,
        inputTokens: 1200,
        outputTokens: 350,
        unknownCost: false,
      },
      { client: appPool },
    );
    expect(rec1).toEqual({
      ok: true,
      status: "settled",
      settledMicroUsd: 12_500,
      unknownCost: false,
      reason: "settled",
    });

    // Repeat reconciliation is idempotent (does not double-count spend)
    const rec1Repeat = await reconcileLlmUsage(
      {
        usageId: take1.usageId!,
        actualMicroUsd: 12_500,
        unknownCost: false,
      },
      { client: appPool },
    );
    expect(rec1Repeat.ok).toBe(true);
    expect(rec1Repeat.reason).toBe("already_settled");
    expect(rec1Repeat.settledMicroUsd).toBe(12_500);

    // 2. Unknown provider cost with actualMicroUsd = 0 or null -> settles at reserved_microusd (never 0!)
    const take2 = await takeLlmBudget(
      {
        idempotencyKey: `reconcile-unknown-${randomUUID()}`,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "openai/gpt-6-luna",
        reserveMicroUsd: 40_000,
      },
      { client: appPool },
    );
    expect(take2.ok).toBe(true);

    const rec2 = await reconcileLlmUsage(
      {
        usageId: take2.usageId!,
        actualMicroUsd: 0,
        unknownCost: true,
      },
      { client: appPool },
    );
    expect(rec2).toEqual({
      ok: true,
      status: "settled",
      settledMicroUsd: 40_000,
      unknownCost: true,
      reason: "settled_unknown_cost",
    });

    // Verify daily totals: reserved = 0, spent = 12,500 + 40,000 = 52,500
    const snapshots = await getDailyBudgetSnapshots(null, { client: opsPool });
    const globalSnap = snapshots.find((s) => s.scope === "global");
    const listingSnap = snapshots.find(
      (s) => s.scope === `listing:${testListingId}`,
    );

    expect(globalSnap?.reservedMicroUsd).toBe(0);
    expect(globalSnap?.spentMicroUsd).toBe(52_500);
    expect(listingSnap?.reservedMicroUsd).toBe(0);
    expect(listingSnap?.spentMicroUsd).toBe(52_500);
  });

  it("handles retry idempotency without double-reserving, clean releases, and expired hold sweeps", async () => {
    const idemKey = `retry-idem-${randomUUID()}`;

    // Sequential + concurrent replays of the exact same idempotency_key
    const first = await takeLlmBudget(
      {
        idempotencyKey: idemKey,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "google/gemini-3.8-flash",
        reserveMicroUsd: 30_000,
        ttlSeconds: 120,
      },
      { client: appPool },
    );
    expect(first.ok).toBe(true);
    expect(first.reason).toBe("reserved");

    const replays = await Promise.all(
      Array.from({ length: 5 }, () =>
        takeLlmBudget(
          {
            idempotencyKey: idemKey,
            listingId: testListingId,
            accountId: testAccountId,
            modelRoute: "google/gemini-3.8-flash",
            reserveMicroUsd: 30_000,
            ttlSeconds: 120,
          },
          { client: appPool },
        ),
      ),
    );

    for (const replay of replays) {
      expect(replay.ok).toBe(true);
      expect(replay.usageId).toBe(first.usageId);
      expect(replay.reason).toBe("idempotent_replay");
    }

    // Reserved total must still be 30,000 (not 180,000!)
    const snapAfterReplay = await getDailyBudgetSnapshots(null, {
      client: opsPool,
    });
    expect(
      snapAfterReplay.find((s) => s.scope === "global")?.reservedMicroUsd,
    ).toBe(30_000);

    // Release restores budget cleanly and is idempotent
    const rel = await releaseLlmBudget(
      { usageId: first.usageId!, reason: "provider_502" },
      { client: appPool },
    );
    expect(rel).toEqual({
      ok: true,
      status: "released",
      releasedMicroUsd: 30_000,
      reason: "released",
    });

    const relRepeat = await releaseLlmBudget(
      { usageId: first.usageId!, reason: "provider_502" },
      { client: appPool },
    );
    expect(relRepeat.ok).toBe(true);
    expect(relRepeat.releasedMicroUsd).toBe(0);
    expect(relRepeat.reason).toBe("already_released");

    // Replaying a released idempotency_key returns ok=false without double-reserving
    const replayAfterRelease = await takeLlmBudget(
      {
        idempotencyKey: idemKey,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "google/gemini-3.8-flash",
        reserveMicroUsd: 30_000,
      },
      { client: appPool },
    );
    expect(replayAfterRelease.ok).toBe(false);
    expect(replayAfterRelease.usageId).toBe(first.usageId);
    expect(replayAfterRelease.reason).toBe("reservation_released");

    // Expired hold swept cleanly by llm_budget_sweep_expired()
    const staleKey = `stale-hold-${randomUUID()}`;
    const staleTake = await takeLlmBudget(
      {
        idempotencyKey: staleKey,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "openai/gpt-6-luna",
        reserveMicroUsd: 80_000,
        ttlSeconds: 1,
      },
      { client: appPool },
    );
    expect(staleTake.ok).toBe(true);

    // Force expires_at into the past so test doesn't sleep
    await adminPool.query(
      `UPDATE public.llm_usage_events
          SET expires_at = now() - interval '5 seconds'
        WHERE id = $1`,
      [staleTake.usageId],
    );

    const sweep = await sweepExpiredLlmBudgets({ client: opsPool });
    expect(sweep).toEqual({
      expiredCount: 1,
      releasedMicroUsd: 80_000,
    });

    // Global & listing reserved_microusd both returned to 0
    const snapAfterSweep = await getDailyBudgetSnapshots(null, {
      client: opsPool,
    });
    expect(
      snapAfterSweep.find((s) => s.scope === "global")?.reservedMicroUsd,
    ).toBe(0);
    expect(
      snapAfterSweep.find((s) => s.scope === `listing:${testListingId}`)
        ?.reservedMicroUsd,
    ).toBe(0);

    // Replaying expired key refuses cleanly without re-reserving
    const replayExpired = await takeLlmBudget(
      {
        idempotencyKey: staleKey,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "openai/gpt-6-luna",
        reserveMicroUsd: 80_000,
      },
      { client: appPool },
    );
    expect(replayExpired.ok).toBe(false);
    expect(replayExpired.usageId).toBe(staleTake.usageId);
    expect(replayExpired.reason).toBe("reservation_expired");

    // Inline sweep inside llm_budget_take reclaims an expired hold even before cron runs
    await adminPool.query(
      `UPDATE public.llm_budget_daily
          SET cap_microusd = 50000
        WHERE scope = 'global'`,
    );
    const inlineExpiredKey = `inline-expired-${randomUUID()}`;
    const heldFullCap = await takeLlmBudget(
      {
        idempotencyKey: inlineExpiredKey,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "google/gemini-3.8-flash",
        reserveMicroUsd: 50_000,
        ttlSeconds: 1,
      },
      { client: appPool },
    );
    expect(heldFullCap.ok).toBe(true);

    await adminPool.query(
      `UPDATE public.llm_usage_events
          SET expires_at = now() - interval '5 seconds'
        WHERE id = $1`,
      [heldFullCap.usageId],
    );

    // Replaying the stale key itself expires it inline and refuses rather than re-using expired hold
    const staleReplay = await takeLlmBudget(
      {
        idempotencyKey: inlineExpiredKey,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "google/gemini-3.8-flash",
        reserveMicroUsd: 50_000,
      },
      { client: appPool },
    );
    expect(staleReplay.ok).toBe(false);
    expect(staleReplay.reason).toBe("reservation_expired");

    // A fresh call can now immediately reserve the reclaimed $0.05 cap
    const freshAfterInlineSweep = await takeLlmBudget(
      {
        idempotencyKey: `fresh-after-inline-${randomUUID()}`,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "google/gemini-3.8-flash",
        reserveMicroUsd: 50_000,
      },
      { client: appPool },
    );
    expect(freshAfterInlineSweep.ok).toBe(true);
    expect(freshAfterInlineSweep.reason).toBe("reserved");

    // Fails closed when database pool is unconfigured
    delete process.env.DATABASE_URL;
    await closeAllPools();
    const unconfiguredTake = await takeLlmBudget({
      idempotencyKey: `unconfigured-${randomUUID()}`,
      modelRoute: "google/gemini-3.8-flash",
      reserveMicroUsd: 1_000,
    });
    expect(unconfiguredTake).toEqual({
      ok: false,
      usageId: null,
      reason: "budget_unavailable",
      globalRemainingMicroUsd: 0,
      listingRemainingMicroUsd: null,
    });
  });

  it("denies direct INSERT/UPDATE/SELECT by mirasa_app on budget tables in Postgres", async () => {
    const assertDenied = async (sql: string, params: unknown[] = []) => {
      await expect(appPool.query(sql, params)).rejects.toThrow(
        /permission denied/i,
      );
    };

    await assertDenied(
      `INSERT INTO public.llm_budget_daily (budget_date, scope, cap_microusd)
       VALUES (CURRENT_DATE, 'global', 999999999)`,
    );
    await assertDenied(
      `UPDATE public.llm_budget_daily SET cap_microusd = 999999999 WHERE scope = 'global'`,
    );
    await assertDenied(`SELECT * FROM public.llm_budget_daily`);
    await assertDenied(
      `INSERT INTO public.llm_usage_events
         (idempotency_key, budget_date, scope, model_route, reserved_microusd, expires_at)
       VALUES ('tamper', CURRENT_DATE, 'global', 'x', 1, now() + interval '1 minute')`,
    );
    await assertDenied(
      `UPDATE public.llm_usage_events SET actual_microusd = 0`,
    );
    await assertDenied(`SELECT * FROM public.llm_usage_events`);
    await assertDenied(`SELECT * FROM public.llm_budget_sweep_expired()`);
    await assertDenied(`SELECT * FROM public.llm_budget_claim_alerts()`);

    // mirasa_ops can SELECT, but CANNOT directly mutate llm_budget_daily or llm_usage_events
    await expect(
      opsPool.query(
        `UPDATE public.llm_budget_daily SET cap_microusd = 999999999`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      opsPool.query(`DELETE FROM public.llm_usage_events`),
    ).rejects.toThrow(/permission denied/i);
  });

  it("/api/cron/budget-alert rejects missing/wrong cron secret and alerts exactly once at >=80% spend", async () => {
    // 1. Missing cron secret -> 401
    const noSecretReq = new Request(
      "http://127.0.0.1:3110/api/cron/budget-alert",
      { method: "POST" },
    );
    const noSecretRes = await handleBudgetAlertCron(noSecretReq, {
      client: opsPool,
    });
    expect(noSecretRes.status).toBe(401);

    // 2. Wrong cron secret -> 401
    const wrongSecretReq = new Request(
      "http://127.0.0.1:3110/api/cron/budget-alert",
      {
        method: "POST",
        headers: { "X-Mirasa-Cron-Secret": "wrong-secret" },
      },
    );
    const wrongSecretRes = await handleBudgetAlertCron(wrongSecretReq, {
      client: opsPool,
    });
    expect(wrongSecretRes.status).toBe(401);

    // 3. Unconfigured CRON_SECRET -> 503 fail closed
    delete process.env.CRON_SECRET;
    const unconfRes = await handleBudgetAlertCron(
      new Request("http://127.0.0.1:3110/api/cron/budget-alert", {
        method: "POST",
        headers: { "X-Mirasa-Cron-Secret": TEST_CRON_SECRET },
      }),
      { client: opsPool },
    );
    expect(unconfRes.status).toBe(503);
    process.env.CRON_SECRET = TEST_CRON_SECRET;

    // 4. Below 80% spend (70% on listing: 700,000 / 1,000,000) -> zero alerts
    const tBelow = await takeLlmBudget(
      {
        idempotencyKey: `cron-below-${randomUUID()}`,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "openai/gpt-6-luna",
        reserveMicroUsd: 700_000,
      },
      { client: appPool },
    );
    expect(tBelow.ok).toBe(true);
    await reconcileLlmUsage(
      { usageId: tBelow.usageId!, actualMicroUsd: 700_000 },
      { client: appPool },
    );

    const logs: Record<string, unknown>[] = [];
    const validReq = () =>
      new Request("http://127.0.0.1:3110/api/cron/budget-alert", {
        method: "POST",
        headers: { "X-Mirasa-Cron-Secret": TEST_CRON_SECRET },
      });

    const belowRes = await handleBudgetAlertCron(validReq(), {
      client: opsPool,
      log: (e) => logs.push(e),
    });
    expect(belowRes.status).toBe(200);
    const belowBody = (await belowRes.json()) as {
      ok: boolean;
      alertsTriggeredCount: number;
    };
    expect(belowBody.ok).toBe(true);
    expect(belowBody.alertsTriggeredCount).toBe(0);
    expect(logs).toHaveLength(0);

    // 5. Cross 80% on listing (700k + 150k = 850k / 1,000k = 85%)
    //    AND add an expired hold that cron should sweep cleanly first
    const tCross = await takeLlmBudget(
      {
        idempotencyKey: `cron-cross-${randomUUID()}`,
        listingId: testListingId,
        accountId: testAccountId,
        modelRoute: "openai/gpt-6-luna",
        reserveMicroUsd: 150_000,
      },
      { client: appPool },
    );
    expect(tCross.ok).toBe(true);
    await reconcileLlmUsage(
      { usageId: tCross.usageId!, actualMicroUsd: 150_000 },
      { client: appPool },
    );

    const tExpired = await takeLlmBudget(
      {
        idempotencyKey: `cron-expired-${randomUUID()}`,
        listingId: secondListingId,
        accountId: testAccountId,
        modelRoute: "google/gemini-3.8-flash",
        reserveMicroUsd: 50_000,
        ttlSeconds: 1,
      },
      { client: appPool },
    );
    expect(tExpired.ok).toBe(true);
    await adminPool.query(
      `UPDATE public.llm_usage_events
          SET expires_at = now() - interval '10 seconds'
        WHERE id = $1`,
      [tExpired.usageId],
    );

    const firstAlertRes = await handleBudgetAlertCron(validReq(), {
      client: opsPool,
      log: (e) => logs.push(e),
    });
    expect(firstAlertRes.status).toBe(200);
    expect(firstAlertRes.headers.get("cache-control")).toBe("no-store");

    const firstAlertBody = (await firstAlertRes.json()) as {
      ok: boolean;
      expiredReservations: number;
      releasedMicroUsd: number;
      alertsTriggeredCount: number;
      alertsTriggered: Array<{
        scope: string;
        utilizationPct: number;
        outboxId: string | null;
      }>;
    };

    expect(firstAlertBody.ok).toBe(true);
    expect(firstAlertBody.expiredReservations).toBe(1);
    expect(firstAlertBody.releasedMicroUsd).toBe(50_000);
    expect(firstAlertBody.alertsTriggeredCount).toBe(1);
    expect(firstAlertBody.alertsTriggered[0]?.scope).toBe(
      `listing:${testListingId}`,
    );
    expect(firstAlertBody.alertsTriggered[0]?.utilizationPct).toBe(85);
    expect(firstAlertBody.alertsTriggered[0]?.outboxId).toBeTruthy();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.event).toBe("llm_budget_alert_80");

    // Verify notification_outbox + audit_events got exactly 1 alert row
    const outboxRes = await opsPool.query<{
      template: string;
      channel: string;
      recipient_address: string | null;
      status: string;
    }>(
      `SELECT template, channel, recipient_address, status
         FROM public.notification_outbox`,
    );
    expect(outboxRes.rows).toHaveLength(1);
    expect(outboxRes.rows[0]).toEqual({
      template: "ops_alert",
      channel: "email",
      recipient_address: "ops-alerts@example.com",
      status: "pending",
    });

    // 6. Calling cron a second time on the same day emits ZERO duplicate alerts!
    const secondAlertRes = await handleBudgetAlertCron(validReq(), {
      client: opsPool,
      log: (e) => logs.push(e),
    });
    expect(secondAlertRes.status).toBe(200);
    const secondAlertBody = (await secondAlertRes.json()) as {
      ok: boolean;
      alertsTriggeredCount: number;
    };
    expect(secondAlertBody.ok).toBe(true);
    expect(secondAlertBody.alertsTriggeredCount).toBe(0);
    expect(logs).toHaveLength(1); // still only 1 log entry

    const outboxCountAfter = await opsPool.query<{ count: string }>(
      "SELECT count(*) AS count FROM public.notification_outbox",
    );
    expect(Number(outboxCountAfter.rows[0]?.count)).toBe(1);

    // Direct direct call to checkBudgetAlertThresholds also returns []
    const directCheck = await checkBudgetAlertThresholds({}, { client: opsPool });
    expect(directCheck).toEqual([]);
  });

  it("computes conservative worst-case pricing bounds and fails closed on unapproved routes", () => {
    const lunaBound = estimateWorstCaseMicroUsd({
      modelRoute: "openai/gpt-6-luna",
      maxInputTokens: 4_000,
      maxOutputTokens: 1_000,
    });
    // (4000*2.5 + 1000*10 + 500) * 1.15 = 20500 * 1.15 = 23575
    expect(lunaBound).toBe(23_575);

    const flashBound = estimateWorstCaseMicroUsd({
      modelRoute: "google/gemini-3.8-flash",
      maxInputTokens: 2_000,
      maxOutputTokens: 500,
    });
    // (2000*0.5 + 500*3 + 200) * 1.15 = 2700 * 1.15 = 3105
    expect(flashBound).toBe(3_105);

    expect(() =>
      estimateWorstCaseMicroUsd({
        modelRoute: "unapproved/provider-model",
        maxInputTokens: 1000,
        maxOutputTokens: 500,
      }),
    ).toThrow(/unapproved model route/i);

    expect(() =>
      estimateWorstCaseMicroUsd({
        modelRoute: "openai/gpt-6-luna",
        maxInputTokens: 0,
        maxOutputTokens: 500,
      }),
    ).toThrow(/positive finite numbers/i);

    expect(
      computeActualMicroUsdFromTokens({
        modelRoute: "google/gemini-3.8-flash",
        inputTokens: 1_000,
        outputTokens: 200,
      }),
    ).toBe(1_300);

    expect(
      resolveConservativeUnknownCostMicroUsd({
        modelRoute: "openai/gpt-6-luna",
        reservedMicroUsd: 10_000,
      }),
    ).toBe(APPROVED_MODEL_PRICING["openai/gpt-6-luna"]!.unknownCostFallbackMicroUsd);

    expect(
      resolveConservativeUnknownCostMicroUsd({
        modelRoute: "openai/gpt-6-luna",
        reservedMicroUsd: 90_000,
      }),
    ).toBe(90_000);
  });
});
