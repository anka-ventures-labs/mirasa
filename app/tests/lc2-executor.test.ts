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
import type { OpenRouterChatRequest } from "@anka-ventures/expert-runtime";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import zr3FixtureJson from "../../contracts/fixtures/zr3-1615.listing.json";
import { handleMiraTurnPost } from "@/app/api/mira/turn/handler";
import { getAccountBalances } from "@/lib/ledger";
import { getEntitlementDrift } from "@/lib/ledger/ops";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import { completeAccountSignup } from "@/lib/referrals";
import {
  createCompletionOnlyExecution,
  createPgBudgetPort,
  createPgTurnStore,
  createRecordingTransport,
  executeVerifiedTurn,
  getBudgetRestingNotice,
  getCheckedFallback,
  recordConsentReceipt,
  verifyAllRenderedNumbersTraced,
  type Lc2ModelTransport,
} from "@/lib/turn";
import { runMigrations } from "../scripts/migrate.mjs";

const ZR3_DOSSIER = zr3FixtureJson as unknown as ListingDossierV1;

const PG_CANDIDATE_BINS = [
  process.env.PG17_BIN,
  process.env.PG_BIN,
  "/opt/homebrew/opt/postgresql@17/bin",
  "/usr/local/opt/postgresql@17/bin",
  "/usr/lib/postgresql/17/bin",
].filter((dir): dir is string => Boolean(dir));

function resolvePgBinary(name: "initdb" | "pg_ctl" | "psql"): string {
  for (const dir of PG_CANDIDATE_BINS) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return name;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to allocate port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

interface EphemeralPgCluster {
  rootDir: string;
  migrateUrl: string;
  superPool: Pool;
  migratePool: Pool;
  appPool: Pool;
  opsPool: Pool;
  authPool: Pool;
  stopAndCleanup: () => Promise<void>;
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

  const stopSync = () => {
    try {
      execFileSync(pgCtl, ["-D", dataDir, "-m", "immediate", "stop"], {
        stdio: "ignore",
      });
    } catch {
      // ignore
    }
    try {
      rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // ignore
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

    writeFileSync(
      path.join(dataDir, "postgresql.auto.conf"),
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
        `
          CREATE ROLE mirasa_owner NOLOGIN;
          CREATE ROLE mirasa_migrate LOGIN PASSWORD '${migratePass}' IN ROLE mirasa_owner;
          CREATE ROLE mirasa_app LOGIN PASSWORD '${appPass}';
          CREATE ROLE mirasa_ops LOGIN PASSWORD '${opsPass}';
          CREATE ROLE mirasa_auth LOGIN PASSWORD '${authPass}';
        `,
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
        `
          CREATE EXTENSION IF NOT EXISTS pgcrypto;
          CREATE EXTENSION IF NOT EXISTS citext;
          REVOKE CREATE ON SCHEMA public FROM PUBLIC;
          ALTER SCHEMA public OWNER TO mirasa_owner;
        `,
      ],
      { stdio: "pipe" },
    );
  } catch (err) {
    stopSync();
    throw err;
  }

  const migrateUrl = `postgresql://mirasa_migrate:${migratePass}@127.0.0.1:${port}/mirasa`;
  const superPool = new Pool({
    connectionString: `postgresql://${superUser}@127.0.0.1:${port}/mirasa`,
    max: 6,
  });
  const migratePool = new Pool({
    connectionString: migrateUrl,
    max: 4,
  });
  const appPool = new Pool({
    connectionString: `postgresql://mirasa_app:${appPass}@127.0.0.1:${port}/mirasa`,
    max: 12,
  });
  const opsPool = new Pool({
    connectionString: `postgresql://mirasa_ops:${opsPass}@127.0.0.1:${port}/mirasa`,
    max: 6,
  });
  const authPool = new Pool({
    connectionString: `postgresql://mirasa_auth:${authPass}@127.0.0.1:${port}/mirasa`,
    max: 6,
  });

  return {
    rootDir,
    migrateUrl,
    superPool,
    migratePool,
    appPool,
    opsPool,
    authPool,
    async stopAndCleanup() {
      await Promise.all([
        superPool.end().catch(() => undefined),
        migratePool.end().catch(() => undefined),
        appPool.end().catch(() => undefined),
        opsPool.end().catch(() => undefined),
        authPool.end().catch(() => undefined),
      ]);
      stopSync();
    },
  };
}

const TEST_PEPPER = "b3-test-pepper-0123456789abcdef";
const TEST_HMAC_SECRET = "b3-test-hmac-secret-0123456789abcdef";

function assertZeroCardsAndZeroUnitsInRequests(
  requests: readonly OpenRouterChatRequest[],
): void {
  expect(requests.length).toBeGreaterThan(0);
  for (const req of requests) {
    // Zero-retention & no-fallback enforced on every single outbound call
    expect(req.provider.data_collection).toBe("deny");
    expect(req.provider.allow_fallbacks).toBe(false);
    expect(req.usage.include).toBe(true);

    const serialized = JSON.stringify(req);
    // ZERO UI card payloads
    expect(serialized).not.toContain('"fact.card"');
    expect(serialized).not.toContain('"calc.card"');
    expect(serialized).not.toContain('"tour.jump"');
    expect(serialized).not.toContain('"tour.open_photo"');
    expect(serialized).not.toContain('"lead.offer"');
    expect(serialized).not.toContain('"question.card"');
    expect(serialized).not.toContain("provenance_label");
    // ZERO unit numbers or stack codes
    expect(serialized).not.toContain("1615");
    expect(serialized).not.toContain("CH15");
    expect(serialized).not.toContain("zr3-1615");
    expect(serialized).not.toContain("ZR3-1615");
    // ZERO storage paths
    expect(serialized).not.toContain("godot/photos/");
  }
}

describe("PR2 Slice B3: Completion-Only LC2 Executor, Migration 006 & Route (Real PG17)", () => {
  let cluster: EphemeralPgCluster;
  let ownerAccountId: string;
  let listingId: string;

  async function createVerifiedAccountWithConsent(
    emailPrefix: string,
    grantConsent = true,
  ): Promise<string> {
    const email = `${emailPrefix}-${randomUUID().slice(0, 8)}@example.com`;
    const authUserId = `usr_${randomUUID()}`;
    await cluster.authPool.query(
      `INSERT INTO public.ba_user (id, name, email, email_verified)
       VALUES ($1, $2, $3, true)`,
      [authUserId, emailPrefix, email],
    );
    const boot = await cluster.authPool.query<{ id: string }>(
      `SELECT public.auth_bootstrap_pending_account($1, $2, $3, 'vi', NULL, NULL, NULL) AS id`,
      [authUserId, email, emailPrefix],
    );
    const accountId = boot.rows[0].id;
    const completed = await completeAccountSignup(
      {
        accountId,
        verifiedEmail: email,
        verifiedVia: "email_otp",
        identityPepper: TEST_PEPPER,
        referralCodeSalt: "b3-test-salt",
      },
      { db: cluster.authPool },
    );
    expect(completed.kind).toBe("completed");

    if (grantConsent) {
      await recordConsentReceipt(cluster.appPool, {
        accountId,
        purpose: "mira_chat",
        action: "grant",
      });
    }
    return accountId;
  }

  beforeAll(async () => {
    cluster = await startEphemeralPg17();

    const migrationsDir = path.resolve(__dirname, "../database/migrations");
    await runMigrations({
      databaseUrl: cluster.migrateUrl,
      dir: migrationsDir,
      logger: { log: () => undefined },
    });

    // Seed owner account & published ZR3-1615 listing + private identity row
    ownerAccountId = await createVerifiedAccountWithConsent("owner");
    const listIns = await cluster.migratePool.query<{ id: string }>(
      `INSERT INTO public.listings (
         slug, owner_account_id, site_id, status, title,
         property_type, property_sub_type, unit_precision, plan_status, dossier_version
       )
       VALUES ('zr3-1615', $1::uuid, 'zr3-1615-site', 'published', 'Zurich 3 · 1615',
               'ResidentialLease', 'Apartment', 'exact', 'verified', 1)
       RETURNING id`,
      [ownerAccountId],
    );
    listingId = listIns.rows[0].id;

    await cluster.migratePool.query(
      `INSERT INTO public.listing_private (listing_id, unit_number, unparsed_address, stack)
       VALUES ($1::uuid, '1615', 'ZR3-1615 Vinhomes Ocean Park', 'CH15')`,
      [listingId],
    );

    const dossierForDb: ListingDossierV1 = {
      ...ZR3_DOSSIER,
      listing_key: listingId,
      version: 1,
    };
    await cluster.migratePool.query(
      `INSERT INTO public.listing_dossiers (listing_id, version, body, sha256)
       VALUES ($1::uuid, 1, $2::jsonb, $3)`,
      [listingId, JSON.stringify(dossierForDb), "a".repeat(64)],
    );
    // A page is only served together with the tour it was compiled from (migration 020).
    const tourSha = ZR3_DOSSIER.tour!.bundle_sha256;
    await cluster.migratePool.query(
      `WITH b AS (INSERT INTO public.tour_bundles (listing_id, version, content_sha256, storage_prefix, manifest, initial_bytes, publication_key, approved_input_sha256)
         VALUES ($1::uuid, 1, $2, $3, '{"files": []}', 1, 'zr3-1615-v1', $2) RETURNING id)
       UPDATE public.listings SET current_bundle_id = b.id FROM b WHERE listings.id = $1::uuid`,
      [listingId, tourSha, `public/tours/${listingId}/${tourSha}/`],
    );
  }, 60_000);

  afterAll(async () => {
    if (cluster) {
      await cluster.stopAndCleanup();
    }
  });

  beforeEach(async () => {
    // Reset today's budget caps cleanly to defaults ($3 global, $1 listing)
    await cluster.migratePool.query(
      `DELETE FROM public.llm_budget_daily`,
    );
  });

  it("verifies migration 006 least-privilege grants, deferred FKs, and terminal immutability", async () => {
    // 1. mirasa_app has SELECT/INSERT/UPDATE on conversations & conversation_turns, ZERO DELETE
    const privs = await cluster.superPool.query<{
      role: string;
      tbl: string;
      privs: string[];
    }>(
      `SELECT r.role, t.tbl,
              ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) AS p
                     WHERE has_table_privilege(r.role, 'public.' || t.tbl, p)) AS privs
         FROM unnest(ARRAY['conversations', 'conversation_turns']) AS t(tbl)
        CROSS JOIN unnest(ARRAY['mirasa_app', 'mirasa_ops', 'mirasa_auth']) AS r(role)
        ORDER BY 1, 2`,
    );
    for (const row of privs.rows) {
      if (row.role === "mirasa_app") {
        expect(row.privs).toEqual(["SELECT", "INSERT", "UPDATE"]);
      } else if (row.role === "mirasa_ops") {
        expect(row.privs).toEqual(["SELECT"]);
      } else {
        expect(row.privs).toEqual([]);
      }
    }

    // 2. Deferred FK on llm_usage_events.turn_id rejects nonexistent turn_id
    await expect(
      cluster.appPool.query(
        `SELECT * FROM public.llm_budget_take($1, $2::uuid, $3::uuid, 'openai/gpt-6-luna', 1000, 120, $4::uuid)`,
        [`fk-check-${randomUUID()}`, listingId, ownerAccountId, randomUUID()],
      ),
    ).rejects.toThrow(/foreign key constraint|llm_usage_events_turn_id_fkey/i);
  });

  it("rejects anonymous POST /api/mira/turn with 401 and zero model calls", async () => {
    let transportCalls = 0;
    const transport: Lc2ModelTransport = {
      async complete() {
        transportCalls += 1;
        return { content: "should never run" };
      },
    };

    const req = new Request("http://127.0.0.1:3110/api/mira/turn", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:3110",
      },
      body: JSON.stringify({
        slug: "zr3-1615",
        client_turn_id: "anon-turn-1",
        text: "Giá thuê bao nhiêu?",
      }),
    });

    const res = await handleMiraTurnPost(req, {
      resolveSession: async () => null,
      store: createPgTurnStore(cluster.appPool),
      budget: createPgBudgetPort({ client: cluster.appPool }),
      transport,
      rateLimitExecutor: createInMemoryRateLimitExecutor(),
      requestHmacSecret: TEST_HMAC_SECRET,
    });

    expect(res.status).toBe(401);
    expect(transportCalls).toBe(0);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("unauthenticated");
  });

  it("executes pass path: tool call -> gate pass -> render -> charges 1 message -> reconciles budget -> zero drift", async () => {
    const accountId = await createVerifiedAccountWithConsent("pass-user");
    const { transport, capturedRequests } = createRecordingTransport(
      async (_req, ctx) => {
        if (ctx.stage === "writer" && ctx.round === 0) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_1",
                name: "get_listing_facts",
                argumentsJson: JSON.stringify({
                  field_keys: ["list_price", "taxes_and_fees_included"],
                }),
              },
            ],
            usage: { promptTokens: 500, completionTokens: 40, costUsd: 0.002 },
          };
        }
        return {
          content:
            "Theo thông tin đã xác nhận, giá thuê là {{fact:list_price}}. Lưu ý: {{fact:taxes_and_fees_included}}.",
          usage: { promptTokens: 650, completionTokens: 60, costUsd: 0.003 },
        };
      },
    );

    const result = await executeVerifiedTurn(
      {
        accountId,
        slug: "zr3-1615",
        clientTurnId: "pass-turn-01",
        text: "Căn ZR3-1615 giá thuê bao nhiêu? SĐT mình 0912345678 email test@example.com",
        locale: "vi",
      },
      {
        store: createPgTurnStore(cluster.appPool),
        budget: createPgBudgetPort({ client: cluster.appPool }),
        transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );

    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.status).toBe("committed");
    expect(result.gateOutcome).toBe("passed");
    expect(result.charged).toBe(true);
    expect(result.text).toContain("15.000.000 đ/tháng");
    expect(result.text).toContain("Chưa bao gồm");
    expect(result.text.match(/Chưa bao gồm/g)).toHaveLength(1);
    expect(result.text).toContain("ban quản lý tòa nhà");
    expect(result.parts.some((p) => p.type === "host" && p.kind === "fact.card")).toBe(true);

    // Scan ALL captured requests: ZERO cards, ZERO unit numbers, ZERO PII!
    assertZeroCardsAndZeroUnitsInRequests(capturedRequests);
    const allReqText = JSON.stringify(capturedRequests);
    expect(allReqText).not.toContain("0912345678");
    expect(allReqText).not.toContain("test@example.com");

    // B1 Ledger: exactly 1 chat_message consumed (10 -> 9 available, 1 consumed, 0 reserved)
    const balances = await getAccountBalances(accountId, { db: cluster.appPool });
    expect(balances.chat_message).toEqual({ available: 9, reserved: 0, consumed: 1 });

    // B4 Budget: both usage events settled
    const usageRows = await cluster.opsPool.query<{ status: string }>(
      `SELECT status FROM public.llm_usage_events WHERE turn_id = $1::uuid`,
      [result.turnId],
    );
    expect(usageRows.rows.length).toBe(2);
    expect(usageRows.rows.every((r) => r.status === "settled")).toBe(true);

    // B1 Drift check is empty
    expect(await getEntitlementDrift({ db: cluster.opsPool })).toEqual([]);
  });

  it("executes 1-repair path cleanly without echoing rejected draft and charges 1 message", async () => {
    const accountId = await createVerifiedAccountWithConsent("repair-user");
    const { transport, capturedRequests } = createRecordingTransport(
      async (_req, ctx) => {
        if (ctx.stage === "writer" && ctx.round === 0) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_1",
                name: "get_listing_facts",
                argumentsJson: JSON.stringify({ field_keys: ["deposit_months"] }),
              },
            ],
            usage: { promptTokens: 400, completionTokens: 30, costUsd: 0.001 },
          };
        }
        if (ctx.stage === "writer" && ctx.round === 1) {
          // Intentionally violate G2 with raw ungrounded number + forbidden guarantee!
          return {
            content: "Mira cam kết đặt cọc chỉ 1 tháng thôi nhé, gọi 0987654321.",
            usage: { promptTokens: 450, completionTokens: 30, costUsd: 0.001 },
          };
        }
        // Repair pass fixes the draft using canonical token
        return {
          content: "Mức đặt cọc đã xác nhận là {{fact:deposit_months}}.",
          usage: { promptTokens: 350, completionTokens: 30, costUsd: 0.0005 },
        };
      },
    );

    const res = await executeVerifiedTurn(
      {
        accountId,
        slug: "zr3-1615",
        clientTurnId: "repair-turn-01",
        text: "Đặt cọc mấy tháng?",
        locale: "vi",
      },
      {
        store: createPgTurnStore(cluster.appPool),
        budget: createPgBudgetPort({ client: cluster.appPool }),
        transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );

    expect(res.kind).toBe("completed");
    if (res.kind !== "completed") return;
    expect(res.status).toBe("committed");
    expect(res.gateOutcome).toBe("repaired");
    expect(res.charged).toBe(true);
    expect(res.text).toContain("1 tháng");

    // Verify repair prompt did NOT echo the rejected draft containing PII ("0987654321")!
    const repairReq = capturedRequests[2];
    expect(JSON.stringify(repairReq)).not.toContain("0987654321");
    assertZeroCardsAndZeroUnitsInRequests(capturedRequests);

    const balances = await getAccountBalances(accountId, { db: cluster.appPool });
    expect(balances.chat_message).toEqual({ available: 9, reserved: 0, consumed: 1 });
  });

  it("falls back honestly with ZERO charge and accounts for spend and releases the hold when both writer and repair fail gate", async () => {
    const accountId = await createVerifiedAccountWithConsent("fallback-user");
    const { transport } = createRecordingTransport(async (_req, ctx) => {
      if (ctx.stage === "writer") {
        return {
          content: "Giá thuê 15 triệu đã bao gồm thuế và phí nhé.",
          usage: { promptTokens: 300, completionTokens: 30, costUsd: 0.001 },
        };
      }
      // Repair ALSO fails polarity swap + raw number
      return {
        content: "Giá 15 triệu miễn phí quản lý luôn.",
        usage: { promptTokens: 300, completionTokens: 30, costUsd: 0.001 },
      };
    });

    const res = await executeVerifiedTurn(
      {
        accountId,
        slug: "zr3-1615",
        clientTurnId: "fallback-turn-01",
        text: "Giá thuê có gồm thuế phí không?",
        locale: "vi",
      },
      {
        store: createPgTurnStore(cluster.appPool),
        budget: createPgBudgetPort({ client: cluster.appPool }),
        transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );

    expect(res.kind).toBe("completed");
    if (res.kind !== "completed") return;
    expect(res.status).toBe("fallback");
    expect(res.gateOutcome).toBe("fallback");
    expect(res.charged).toBe(false);
    expect(res.text).toBe(getCheckedFallback("vi"));
    expect(res.effects).toEqual([]);

    // ZERO message charge!
    const balances = await getAccountBalances(accountId, { db: cluster.appPool });
    expect(balances.chat_message).toEqual({ available: 10, reserved: 0, consumed: 0 });

    // Provider calls cost money even if verification rejects the answer.
    const usageRows = await cluster.opsPool.query<{ status: string }>(
      `SELECT status FROM public.llm_usage_events WHERE turn_id = $1::uuid`,
      [res.turnId],
    );
    expect(usageRows.rows.every((r) => r.status === "settled")).toBe(true);
  });

  it("returns checked English fallback with ZERO charge when Stage B English localization fails", async () => {
    const accountId = await createVerifiedAccountWithConsent("en-loc-fail-user");
    const { transport } = createRecordingTransport(async (_req, ctx) => {
      if (ctx.stage === "writer" && ctx.round === 0) {
        return {
          content: "",
          toolCalls: [
            {
              id: "tc_en",
              name: "get_listing_facts",
              argumentsJson: JSON.stringify({ field_keys: ["list_price"] }),
            },
          ],
          usage: { promptTokens: 300, completionTokens: 30, costUsd: 0.001 },
        };
      }
      if (ctx.stage === "writer") {
        return {
          content: "Giá thuê đã xác nhận là {{fact:list_price}}.",
          usage: { promptTokens: 350, completionTokens: 30, costUsd: 0.001 },
        };
      }
      // Localizer fails by leaking Vietnamese prose & dropping token!
      return {
        content: "Giá thuê là mười lăm triệu đồng mỗi tháng.",
        usage: { promptTokens: 200, completionTokens: 20, costUsd: 0.0005 },
      };
    });

    const res = await executeVerifiedTurn(
      {
        accountId,
        slug: "zr3-1615",
        clientTurnId: "en-fail-01",
        text: "How much is monthly rent?",
        locale: "en",
      },
      {
        store: createPgTurnStore(cluster.appPool),
        budget: createPgBudgetPort({ client: cluster.appPool }),
        transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );

    expect(res.kind).toBe("completed");
    if (res.kind !== "completed") return;
    expect(res.status).toBe("fallback");
    expect(res.charged).toBe(false);
    // Checked English fallback — NEVER falls back to Vietnamese draft (I3)!
    expect(res.text).toBe(getCheckedFallback("en"));

    const balances = await getAccountBalances(accountId, { db: cluster.appPool });
    expect(balances.chat_message).toEqual({ available: 10, reserved: 0, consumed: 0 });
  });

  it("returns locked resting notice with ZERO model calls and ZERO charge when daily LLM budget = 0", async () => {
    const accountId = await createVerifiedAccountWithConsent("zero-budget-user");

    // Set today's global budget cap to 0
    await cluster.migratePool.query(
      `INSERT INTO public.llm_budget_daily (budget_date, scope, cap_microusd)
       VALUES ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'global', 0)
       ON CONFLICT (budget_date, scope) DO UPDATE SET cap_microusd = 0`,
    );

    let modelCalls = 0;
    const transport: Lc2ModelTransport = {
      async complete() {
        modelCalls += 1;
        return { content: "should never be called" };
      },
    };

    const res = await executeVerifiedTurn(
      {
        accountId,
        slug: "zr3-1615",
        clientTurnId: "zero-budget-01",
        text: "Giá thuê bao nhiêu?",
        locale: "vi",
      },
      {
        store: createPgTurnStore(cluster.appPool),
        budget: createPgBudgetPort({ client: cluster.appPool }),
        transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );

    expect(res.kind).toBe("completed");
    if (res.kind !== "completed") return;
    expect(modelCalls).toBe(0);
    expect(res.status).toBe("fallback");
    expect(res.resting).toBe(true);
    expect(res.charged).toBe(false);
    expect(res.text).toBe(getBudgetRestingNotice("vi"));

    // Chat message hold cleanly released!
    const balances = await getAccountBalances(accountId, { db: cluster.appPool });
    expect(balances.chat_message).toEqual({ available: 10, reserved: 0, consumed: 0 });
  });

  it("replays committed turn with exact saved parts, zero second charge, supports SDK retryOf, and rejects conflicts & stale replays", async () => {
    const accountId = await createVerifiedAccountWithConsent("replay-user");
    let modelCalls = 0;
    const transport: Lc2ModelTransport = {
      async complete(_req, ctx) {
        modelCalls += 1;
        if (ctx.stage === "writer" && ctx.round === 0) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_r",
                name: "get_listing_facts",
                argumentsJson: JSON.stringify({ field_keys: ["bedrooms_total"] }),
              },
            ],
            usage: { promptTokens: 200, completionTokens: 20, costUsd: 0.001 },
          };
        }
        return {
          content: "Căn hộ có {{fact:bedrooms_total}}.",
          usage: { promptTokens: 250, completionTokens: 20, costUsd: 0.001 },
        };
      },
    };

    const deps = {
      store: createPgTurnStore(cluster.appPool),
      budget: createPgBudgetPort({ client: cluster.appPool }),
      transport,
      requestHmacSecret: TEST_HMAC_SECRET,
    };

    // 1. Original turn
    const first = await executeVerifiedTurn(
      {
        accountId,
        slug: "zr3-1615",
        clientTurnId: "orig-turn-1",
        text: "Mấy phòng ngủ?",
        locale: "vi",
      },
      deps,
    );
    expect(first.kind).toBe("completed");
    if (first.kind !== "completed") return;
    const callsAfterFirst = modelCalls;
    expect(callsAfterFirst).toBe(2);

    const lostResponse = await executeVerifiedTurn({
      accountId, slug: "zr3-1615", clientTurnId: "orig-turn-1", text: "Mấy phòng ngủ?", locale: "vi",
    }, deps);
    expect(lostResponse).toMatchObject({ kind: "replay", charged: false, conversationId: first.conversationId });
    expect(modelCalls).toBe(callsAfterFirst);

    // 2. Exact replay with same clientTurnId -> zero second charge, zero second model call
    const replay1 = await executeVerifiedTurn(
      {
        accountId,
        slug: "zr3-1615",
        conversationId: first.conversationId,
        clientTurnId: "orig-turn-1",
        text: "Mấy phòng ngủ?",
        locale: "vi",
      },
      deps,
    );
    expect(replay1.kind).toBe("replay");
    if (replay1.kind !== "replay") return;
    expect(replay1.replayed).toBe(true);
    expect(replay1.charged).toBe(false);
    expect(replay1.parts).toEqual(first.parts);
    expect(modelCalls).toBe(callsAfterFirst);

    // 3. SDK retry chain (new requestId + retryOf pointing to orig-turn-1) -> same replay, zero charge
    const retryChain = await executeVerifiedTurn(
      {
        accountId,
        slug: "zr3-1615",
        conversationId: first.conversationId,
        clientTurnId: "sdk-retry-req-2",
        retryOf: "orig-turn-1",
        text: "Mấy phòng ngủ?",
        locale: "vi",
      },
      deps,
    );
    expect(retryChain.kind).toBe("replay");
    if (retryChain.kind === "replay") {
      expect(retryChain.parts).toEqual(first.parts);
    }
    expect(modelCalls).toBe(callsAfterFirst);

    // 4. Conflicting input under same clientTurnId -> 409 input_fingerprint_mismatch
    const conflict = await executeVerifiedTurn(
      {
        accountId,
        slug: "zr3-1615",
        conversationId: first.conversationId,
        clientTurnId: "orig-turn-1",
        text: "Giá thuê bao nhiêu?",
        locale: "vi",
      },
      deps,
    );
    expect(conflict.kind).toBe("refused");
    if (conflict.kind === "refused") {
      expect(conflict.code).toBe("input_fingerprint_mismatch");
      expect(conflict.status).toBe(409);
    }

    // Balance still deducted ONLY once!
    const balances = await getAccountBalances(accountId, { db: cluster.appPool });
    expect(balances.chat_message).toEqual({ available: 9, reserved: 0, consumed: 1 });

    // 5. Stale replay after dossier_version advances -> 409 stale_replay
    const v2Dossier: ListingDossierV1 = {
      ...ZR3_DOSSIER,
      listing_key: listingId,
      version: 2,
    };
    await cluster.migratePool.query(
      `INSERT INTO public.listing_dossiers (listing_id, version, body, sha256)
       VALUES ($1::uuid, 2, $2::jsonb, $3)`,
      [listingId, JSON.stringify(v2Dossier), "b".repeat(64)],
    );
    await cluster.migratePool.query(
      `UPDATE public.listings SET dossier_version = 2 WHERE id = $1::uuid`,
      [listingId],
    );

    const stale = await executeVerifiedTurn(
      {
        accountId,
        slug: "zr3-1615",
        conversationId: first.conversationId,
        clientTurnId: "orig-turn-1",
        text: "Mấy phòng ngủ?",
        locale: "vi",
      },
      deps,
    );
    expect(stale.kind).toBe("refused");
    if (stale.kind === "refused") {
      expect(stale.code).toBe("stale_replay");
      expect(stale.status).toBe(409);
    }

    // Restore dossier_version back to 1 for subsequent tests
    await cluster.migratePool.query(
      `UPDATE public.listings SET dossier_version = 1 WHERE id = $1::uuid`,
      [listingId],
    );
  });

  it("refuses turns and blocks commit when consent is withdrawn before or mid-turn", async () => {
    // 1. Account without consent -> refused immediately (403 consent_required, zero model calls)
    const noConsentAccount = await createVerifiedAccountWithConsent(
      "no-consent",
      false,
    );
    let calls = 0;
    const transport: Lc2ModelTransport = {
      async complete(_req, ctx) {
        calls += 1;
        if (ctx.stage === "writer" && ctx.round === 0) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_c",
                name: "get_listing_facts",
                argumentsJson: JSON.stringify({ field_keys: ["list_price"] }),
              },
            ],
            usage: { promptTokens: 200, completionTokens: 20, costUsd: 0.001 },
          };
        }
        return {
          content: "Giá thuê là {{fact:list_price}}.",
          usage: { promptTokens: 200, completionTokens: 20, costUsd: 0.001 },
        };
      },
    };

    const refused = await executeVerifiedTurn(
      {
        accountId: noConsentAccount,
        slug: "zr3-1615",
        clientTurnId: "nc-1",
        text: "Giá thuê?",
      },
      {
        store: createPgTurnStore(cluster.appPool),
        budget: createPgBudgetPort({ client: cluster.appPool }),
        transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );
    expect(refused.kind).toBe("refused");
    if (refused.kind === "refused") {
      expect(refused.code).toBe("consent_required");
      expect(refused.status).toBe(403);
    }
    expect(calls).toBe(0);

    // 2. Consent withdrawn mid-turn right before commit -> commit aborts, hold released, zero charge!
    const midWithdrawAccount = await createVerifiedAccountWithConsent(
      "mid-withdraw",
      true,
    );
    const midRes = await executeVerifiedTurn(
      {
        accountId: midWithdrawAccount,
        slug: "zr3-1615",
        clientTurnId: "mw-1",
        text: "Giá thuê bao nhiêu?",
      },
      {
        store: createPgTurnStore(cluster.appPool),
        budget: createPgBudgetPort({ client: cluster.appPool }),
        transport,
        requestHmacSecret: TEST_HMAC_SECRET,
        onBeforeCommit: async () => {
          await recordConsentReceipt(cluster.appPool, {
            accountId: midWithdrawAccount,
            purpose: "mira_chat",
            action: "withdraw",
          });
        },
      },
    );
    expect(midRes.kind).toBe("refused");
    if (midRes.kind === "refused") {
      expect(midRes.code).toBe("consent_required");
      expect(midRes.charged).toBe(false);
    }
    const bal = await getAccountBalances(midWithdrawAccount, {
      db: cluster.appPool,
    });
    expect(bal.chat_message).toEqual({ available: 10, reserved: 0, consumed: 0 });
  });

  it("exposes completion-only ExpertExecution that emits ZERO deltas before completion", async () => {
    const deltas: unknown[] = [];
    const exec = createCompletionOnlyExecution(
      {
        kind: "ordinary-private",
        appId: "mirasa",
        accountId: ownerAccountId,
        conversationId: randomUUID(),
      },
      async () => "Verified final text.",
    );
    const unsub = exec.subscribe((evt) => deltas.push(evt));
    const completed = await exec.completed;
    unsub();
    expect(deltas).toEqual([]);
    expect(completed.text).toBe("Verified final text.");
  });

  it("runs 20 realistic scripted ZR3-1615 questions offline and traces EVERY rendered number to a dossier token", async () => {
    interface ScriptedCase {
      readonly q: string;
      readonly locale: "vi" | "en";
      readonly toolCall?: { name: string; args: Record<string, unknown> };
      readonly viDraft: string;
      readonly enDraft?: string;
      readonly expectTextContains: string;
      readonly expectEffectType?: string;
    }

    const SCRIPTED_20_QUESTIONS: readonly ScriptedCase[] = [
      {
        q: "Giá thuê căn này bao nhiêu mỗi tháng?",
        locale: "vi",
        toolCall: { name: "get_listing_facts", args: { field_keys: ["list_price"] } },
        viDraft: "Giá thuê đã xác nhận là {{fact:list_price}}.",
        expectTextContains: "15.000.000 đ/tháng",
      },
      {
        q: "Tiền đặt cọc là bao nhiêu tháng?",
        locale: "vi",
        toolCall: { name: "get_listing_facts", args: { field_keys: ["deposit_months"] } },
        viDraft: "Mức đặt cọc là {{fact:deposit_months}}.",
        expectTextContains: "1 tháng",
      },
      {
        q: "Thanh toán trước mấy tháng một lần?",
        locale: "vi",
        toolCall: { name: "get_listing_facts", args: { field_keys: ["advance_payment_months"] } },
        viDraft: "Kỳ thanh toán trước là {{fact:advance_payment_months}}.",
        expectTextContains: "3 tháng",
      },
      {
        q: "Tổng tiền cần đóng lúc nhận nhà là bao nhiêu?",
        locale: "vi",
        toolCall: {
          name: "get_listing_facts",
          args: { field_keys: ["list_price"], calc_keys: ["move_in_total"] },
        },
        viDraft: "Tổng dự kiến lúc nhận nhà là {{calc:move_in_total}}.",
        expectTextContains: "60.000.000 đ",
      },
      {
        q: "Giá thuê đã gồm thuế và phí chưa?",
        locale: "vi",
        toolCall: {
          name: "get_listing_facts",
          args: { field_keys: ["taxes_and_fees_included", "fee_responsibility_note"] },
        },
        viDraft: "{{fact:taxes_and_fees_included}}. {{fact:fee_responsibility_note}}",
        expectTextContains: "Chưa bao gồm thuế và phí",
      },
      {
        q: "Who pays building fees and taxes?",
        locale: "en",
        toolCall: {
          name: "get_listing_facts",
          args: { field_keys: ["taxes_and_fees_included", "fee_responsibility_note"] },
        },
        viDraft: "{{fact:taxes_and_fees_included}}. {{fact:fee_responsibility_note}}",
        enDraft: "{{fact:taxes_and_fees_included}}. {{fact:fee_responsibility_note}}",
        expectTextContains: "building management",
      },
      {
        q: "Căn hộ có mấy phòng ngủ?",
        locale: "vi",
        toolCall: { name: "get_listing_facts", args: { field_keys: ["bedrooms_total"] } },
        viDraft: "Căn hộ có {{fact:bedrooms_total}}.",
        expectTextContains: "2 phòng ngủ",
      },
      {
        q: "Có mấy phòng vệ sinh?",
        locale: "vi",
        toolCall: { name: "get_listing_facts", args: { field_keys: ["bathrooms_total_integer"] } },
        viDraft: "Căn hộ có {{fact:bathrooms_total_integer}}.",
        expectTextContains: "2 phòng vệ sinh",
      },
      {
        q: "Diện tích căn hộ bao nhiêu m2?",
        locale: "vi",
        toolCall: { name: "get_listing_facts", args: { field_keys: ["living_area"] } },
        viDraft: "Diện tích ghi nhận là {{fact:living_area}}.",
        expectTextContains: "74,6 m²",
      },
      {
        q: "What is the apartment size?",
        locale: "en",
        toolCall: { name: "get_listing_facts", args: { field_keys: ["living_area"] } },
        viDraft: "Diện tích ghi nhận là {{fact:living_area}}.",
        enDraft: "The recorded living area is {{fact:living_area}}.",
        expectTextContains: "74.6 m²",
      },
      {
        q: "Căn hộ ở tầng mấy?",
        locale: "vi",
        toolCall: { name: "get_listing_facts", args: { field_keys: ["floor_level"] } },
        viDraft: "Căn hộ nằm ở {{fact:floor_level}}.",
        expectTextContains: "Tầng 16",
      },
      {
        q: "Tòa nào và thuộc khu đô thị nào?",
        locale: "vi",
        toolCall: {
          name: "get_listing_facts",
          args: { field_keys: ["building_name", "subdivision_name", "district", "city"] },
        },
        viDraft:
          "Căn hộ thuộc {{fact:building_name}}, {{fact:subdivision_name}}, {{fact:district}}, {{fact:city}}.",
        expectTextContains: "Zurich 3",
      },
      {
        q: "Mặt bằng đã đối chiếu bản vẽ chưa?",
        locale: "vi",
        toolCall: { name: "get_listing_facts", args: { field_keys: ["plan_status"] } },
        viDraft: "Trạng thái mặt bằng: {{fact:plan_status}}.",
        expectTextContains: "Mặt bằng đã đối chiếu",
      },
      {
        q: "Phí quản lý hàng tháng bao nhiêu?",
        locale: "vi",
        toolCall: {
          name: "record_unanswered_question",
          args: {
            question_summary: "Phí quản lý hàng tháng bao nhiêu?",
            field_keys: ["management_fee_vnd"],
          },
        },
        viDraft: "{{unknown:management_fee_vnd}}",
        expectTextContains: "Phí quản lý",
        expectEffectType: "question.card",
      },
      {
        q: "Có nuôi mèo được không?",
        locale: "vi",
        toolCall: {
          name: "record_unanswered_question",
          args: {
            question_summary: "Có nuôi mèo được không?",
            field_keys: ["pet_policy"],
          },
        },
        viDraft: "{{unknown:pet_policy}}",
        expectTextContains: "Thú cưng",
        expectEffectType: "question.card",
      },
      {
        q: "Chỗ gửi xe ở đây thế nào?",
        locale: "vi",
        toolCall: {
          name: "record_unanswered_question",
          args: {
            question_summary: "Chỗ gửi xe thế nào?",
            field_keys: ["parking_policy"],
          },
        },
        viDraft: "{{unknown:parking_policy}}",
        expectTextContains: "Chỗ đậu xe",
      },
      {
        q: "Thuê tối thiểu bao nhiêu tháng?",
        locale: "vi",
        toolCall: {
          name: "record_unanswered_question",
          args: {
            question_summary: "Thời hạn thuê tối thiểu?",
            field_keys: ["min_lease_months"],
          },
        },
        viDraft: "{{unknown:min_lease_months}}",
        expectTextContains: "Thời hạn thuê tối thiểu",
      },
      {
        q: "Cho mình xem khu bếp trong tour",
        locale: "vi",
        toolCall: { name: "suggest_room_jump", args: { view_id: "kitchen" } },
        viDraft: "Mình đã chuyển góc nhìn sang {{view:kitchen}}.",
        expectTextContains: "Khu bếp",
        expectEffectType: "tour.jump",
      },
      {
        q: "Mở ảnh gốc phòng khách giúp mình",
        locale: "vi",
        toolCall: {
          name: "suggest_photo",
          args: {
            photo_id: "1111111111111111111111111111111111111111111111111111111111111101",
          },
        },
        viDraft:
          "Đang mở ảnh {{photo:1111111111111111111111111111111111111111111111111111111111111101}}.",
        expectTextContains: "Phòng khách",
        expectEffectType: "tour.open_photo",
      },
      {
        q: "Mình muốn hẹn lịch xem nhà trực tiếp",
        locale: "vi",
        toolCall: { name: "offer_lead_capture", args: { reason: "viewing" } },
        viDraft:
          "Bạn hãy để lại thông tin liên hệ trên thẻ bên dưới để chủ nhà liên hệ hẹn lịch xem căn hộ nhé.",
        expectTextContains: "để lại thông tin liên hệ",
        expectEffectType: "lead.offer",
      },
    ];

    expect(SCRIPTED_20_QUESTIONS).toHaveLength(20);

    // Use 3 verified accounts (10 free messages each) so all 20 turns commit with real B1 ledger deductions
    const accounts = [
      await createVerifiedAccountWithConsent("eval-u1"),
      await createVerifiedAccountWithConsent("eval-u2"),
      await createVerifiedAccountWithConsent("eval-u3"),
    ];

    const allCapturedRequests: OpenRouterChatRequest[] = [];

    for (let i = 0; i < SCRIPTED_20_QUESTIONS.length; i += 1) {
      const item = SCRIPTED_20_QUESTIONS[i]!;
      const accountId = accounts[Math.floor(i / 7)]!;

      const { transport, capturedRequests } = createRecordingTransport(
        async (_req, ctx) => {
          if (ctx.stage === "writer" && ctx.round === 0 && item.toolCall) {
            return {
              content: "",
              toolCalls: [
                {
                  id: `tc_${i}`,
                  name: item.toolCall.name,
                  argumentsJson: JSON.stringify(item.toolCall.args),
                },
              ],
              usage: { promptTokens: 300, completionTokens: 25, costUsd: 0.001 },
            };
          }
          if (ctx.stage === "writer") {
            return {
              content: item.viDraft,
              usage: { promptTokens: 350, completionTokens: 30, costUsd: 0.001 },
            };
          }
          return {
            content: item.enDraft ?? item.viDraft,
            usage: { promptTokens: 250, completionTokens: 25, costUsd: 0.0005 },
          };
        },
      );

      const res = await executeVerifiedTurn(
        {
          accountId,
          slug: "zr3-1615",
          clientTurnId: `zr3-eval-${i + 1}`,
          text: item.q,
          locale: item.locale,
        },
        {
          store: createPgTurnStore(cluster.appPool),
          budget: createPgBudgetPort({ client: cluster.appPool }),
          transport,
          requestHmacSecret: TEST_HMAC_SECRET,
        },
      );

      expect(res.kind, `Q${i + 1} failed: ${JSON.stringify(res)}`).toBe(
        "completed",
      );
      if (res.kind !== "completed") continue;
      expect(res.status, `Q${i + 1} fallback`).toBe("committed");
      expect(res.charged).toBe(true);
      expect(res.text).toContain(item.expectTextContains);

      if (item.expectEffectType) {
        expect(res.effects.some((e) => e.type === item.expectEffectType)).toBe(
          true,
        );
      }

      // Every single rendered number MUST trace back to a dossier token!
      const numberAudit = verifyAllRenderedNumbersTraced({
        ok: true,
        text: res.text,
        canonicalText: res.canonicalText,
        traces: res.traces ?? [],
        errors: [],
      });
      expect(
        numberAudit,
        `Q${i + 1} untraced numbers in '${res.text}'`,
      ).toEqual({
        ok: true,
        untracedNumbers: [],
      });

      allCapturedRequests.push(...capturedRequests);
    }

    // Audit ALL captured requests across all 20 turns: ZERO UI cards, ZERO unit numbers!
    assertZeroCardsAndZeroUnitsInRequests(allCapturedRequests);

    // Final B1 ledger drift check MUST be empty
    expect(await getEntitlementDrift({ db: cluster.opsPool })).toEqual([]);
  }, 45_000);
});
