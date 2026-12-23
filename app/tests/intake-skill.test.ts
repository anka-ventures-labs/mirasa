import { execFile, execFileSync } from "node:child_process";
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
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import type { OpenRouterChatRequest } from "@anka-ventures/expert-runtime";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import zr3FixtureJson from "../../contracts/fixtures/zr3-1615.listing.json";
import { parseIntakeMiraResponse, toIntakeMiraTurnWire } from "@/components/intake/intake-client";
import { handleIntakeMiraTurnPost, intakeMiraTurnRequestSchema } from "@/app/api/intake/mira/turn/handler";
import {
  createInMemoryIntakeStore,
  createPgIntakeStore,
  getOrCreateOpenDraft,
  saveDraftPatch,
} from "@/lib/intake";
import { getAccountBalances } from "@/lib/ledger";
import { getEntitlementDrift } from "@/lib/ledger/ops";
import {
  buildRedactedChecklistSummary,
  collectSensitiveUnitsFromDraft,
  createPgIntakeTurnStore,
  executeIntakeTool,
  executeIntakeTurn,
  INTAKE_CARD_KINDS,
  INTAKE_SKILL_ID,
  redactIntakeText,
  verifyIntakeDraft,
} from "@/lib/mira/skills/intake";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import { completeAccountSignup } from "@/lib/referrals";
import {
  createPgBudgetPort,
  createPgTurnStore,
  createRecordingTransport,
  executeVerifiedTurn,
  getBudgetRestingNotice,
  getCheckedFallback,
  recordConsentReceipt,
} from "@/lib/turn";
import { runMigrations } from "../scripts/migrate.mjs";

const ZR3_DOSSIER = zr3FixtureJson as unknown as ListingDossierV1;
const TEST_PEPPER = "c3-test-pepper-0123456789abcdef";
const TEST_HMAC_SECRET = "c3-test-hmac-secret-0123456789abcdef";
const TEST_ORIGIN = "https://mirasa.atumplatform.com";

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
    await execFileAsync(initdb, [
      "-D",
      dataDir,
      "--username",
      superUser,
      "--encoding=UTF8",
      "--locale=C",
      "--auth=trust",
      "--no-sync",
    ]);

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

    await execFileAsync(pgCtl, ["-D", dataDir, "-l", logFile, "-w", "start"]);

    await execFileAsync(psql, [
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
    ]);

    await execFileAsync(psql, [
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
    ]);

    await execFileAsync(psql, [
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
    ]);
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

function makeIntakeTurnRequest(
  body: Record<string, unknown>,
  origin: string | null = TEST_ORIGIN,
): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (origin !== null) {
    headers.Origin = origin;
  }
  return new Request(`${TEST_ORIGIN}/api/intake/mira/turn`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function assertCapturedIntakeRequestsClean(
  requests: readonly OpenRouterChatRequest[],
  forbiddenStrings: readonly string[],
): void {
  expect(requests.length).toBeGreaterThan(0);
  for (const req of requests) {
    expect(req.provider.data_collection).toBe("deny");
    expect(req.provider.allow_fallbacks).toBe(false);
    expect(req.usage.include).toBe(true);

    const serialized = JSON.stringify(req);
    // Strip valid UUIDs so random UUID segments never collide with short numeric strings
    const withoutUuids = serialized.replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      "<uuid>",
    );

    // ZERO host UI card payloads in model requests
    expect(withoutUuids).not.toContain('"intake.form_card"');

    // ZERO exact unit strings or PII in model requests
    for (const forbidden of forbiddenStrings) {
      expect(withoutUuids.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  }
}

// ===========================================================================
// 1. Unit Tests: Redaction, Gate, and All 4 Validated Intake Tools
// ===========================================================================

describe("PR3 Slice C3: mira.intake Redaction, Gate & 4 Validated Tools (Unit)", () => {
  it("redacts exact unit numbers, tower-unit codes, alphanumeric units, and PII while preserving metrics", () => {
    const draftUnits = collectSensitiveUnitsFromDraft({
      site: {
        tower: "ZR3",
        building: "Zurich 3",
        unit: "1615",
      },
      publication: { unit_precision: "floor_band", slug_hint: "zr3-1615" },
    });

    const res = redactIntakeText(
      "Mình đăng căn ZR3-1615 (hoặc 1615B, mã căn 12A05, số 1615) tầng 16, diện tích 74.6 m2, giá 15 triệu/tháng, liên hệ 0912345678 hoặc broker@example.com.",
      { sensitiveUnitStrings: draftUnits },
    );

    expect(res.redactedUnit).toBe(true);
    expect(res.redactedPii).toBe(true);
    expect(res.text).not.toContain("1615");
    expect(res.text).not.toContain("1615B");
    expect(res.text).not.toContain("ZR3-1615");
    expect(res.text).not.toContain("12A05");
    expect(res.text).not.toContain("0912345678");
    expect(res.text).not.toContain("broker@example.com");
    // Legitimate non-unit property facts survive intact
    expect(res.text).toContain("tầng 16");
    expect(res.text).toContain("74.6 m2");
    expect(res.text).toContain("15 triệu/tháng");
  });

  it("gate rejects exact unit leaks, PII, tool-name leaks, false auto-submit claims, and Vietnamese-in-English leaks", () => {
    expect(
      verifyIntakeDraft(
        "Bạn vui lòng mở thẻ vị trí để nhập mã căn và tải thêm ảnh các phòng nhé.",
        { locale: "vi", stage: "stage_a", sensitiveUnitStrings: ["1615"] },
      ).ok,
    ).toBe(true);

    const unitLeak = verifyIntakeDraft("Đã lưu căn hộ 1615 cho bạn rồi nhé.", {
      locale: "vi",
      stage: "stage_a",
      sensitiveUnitStrings: ["1615"],
    });
    expect(unitLeak.ok).toBe(false);
    expect(unitLeak.reasons.some((r) => r.startsWith("pii_or_unit_leak:"))).toBe(
      true,
    );

    const autoSubmitClaim = verifyIntakeDraft(
      "Mira đã tự động gửi hồ sơ dựng tour 3D của bạn lên hệ thống rồi nhé.",
      { locale: "vi", stage: "stage_a", sensitiveUnitStrings: [] },
    );
    expect(autoSubmitClaim.ok).toBe(false);
    expect(autoSubmitClaim.reasons).toContain(
      "forbidden_claim:false_auto_submit_claim",
    );

    const toolLeak = verifyIntakeDraft(
      "Tôi đã gọi request_form_card để mở thẻ tải ảnh cho bạn.",
      { locale: "vi", stage: "stage_a", sensitiveUnitStrings: [] },
    );
    expect(toolLeak.ok).toBe(false);
    expect(toolLeak.reasons).toContain("tool_or_prompt_leak");

    const enWithVi = verifyIntakeDraft(
      "Please upload photos of căn hộ phòng ngủ and confirm rights.",
      { locale: "en", stage: "stage_b", sensitiveUnitStrings: [] },
    );
    expect(enWithVi.ok).toBe(false);
    expect(enWithVi.reasons).toContain("vietnamese_leak_in_english");
  });

  it("validates all 4 tools strictly, rejects exact-unit writes, emits clean form cards, and never auto-submits", async () => {
    const store = createInMemoryIntakeStore();
    const accountId = randomUUID();
    store.seedAccount({ id: accountId, status: "verified", listerKind: "broker", tourCredits: 1 });

    const created = await getOrCreateOpenDraft({ accountId }, { store });
    const draftId = created.draft.id;

    // Directly save an exact unit on the draft (simulating the client's direct location_unit card)
    const withUnit = await saveDraftPatch(
      {
        accountId,
        draftId,
        patch: {
          site: {
            address: "Vinhomes Ocean Park, Gia Lâm, Hà Nội",
            building: "Zurich 3",
            tower: "ZR3",
            floor: 16,
            unit: "1615",
          },
          renovation_notes: "Call owner 0912345678 before visit",
        },
      },
      { store },
    );
    expect(withUnit.draft.payload.site?.unit).toBe("1615");

    const ctx = {
      turnId: randomUUID(),
      accountId,
      draftId,
      locale: "vi" as const,
      intakeStore: store,
      getTourCreditBalance: async (accId: string) =>
        store.getAccountCredits(accId),
    };

    // 1. get_intake_checklist: returns redacted summary, ZERO exact unit or PII
    const checklistRes = await executeIntakeTool(
      "get_intake_checklist",
      { draft_id: draftId },
      ctx,
    );
    expect(checklistRes.ok).toBe(true);
    expect(checklistRes.effects).toEqual([]);
    const checklistSerialized = JSON.stringify(checklistRes.toModel);
    expect(checklistSerialized).not.toContain("1615");
    expect(checklistSerialized).not.toContain("0912345678");
    expect(
      (checklistRes.toModel.checklist as ReturnType<typeof buildRedactedChecklistSummary>)
        .site_presence.unit,
    ).toBe("provided");

    // Cross-draft ID rejected
    const wrongDraftChecklist = await executeIntakeTool(
      "get_intake_checklist",
      { draft_id: randomUUID() },
      ctx,
    );
    expect(wrongDraftChecklist.ok).toBe(false);
    expect(wrongDraftChecklist.toModel.reason).toBe("draft_id_mismatch");

    // 2. patch_intake_fields: refuses exact `site.unit`, `fields.unit_number`, `attestation`, and unit smuggling
    const unitSiteAttempt = await executeIntakeTool(
      "patch_intake_fields",
      { draft_id: draftId, patch: { site: { unit: "9999B" } } },
      ctx,
    );
    expect(unitSiteAttempt.ok).toBe(false);
    expect(unitSiteAttempt.toModel.reason).toBe("exact_unit_forbidden");
    expect(unitSiteAttempt.effects).toEqual([]);

    const unitFieldAttempt = await executeIntakeTool(
      "patch_intake_fields",
      {
        draft_id: draftId,
        patch: {
          fields: {
            unit_number: { state: "confirmed", value: "9999B" },
          },
        },
      },
      ctx,
    );
    expect(unitFieldAttempt.ok).toBe(false);
    expect(unitFieldAttempt.toModel.reason).toBe("exact_unit_forbidden");

    const attestationAttempt = await executeIntakeTool(
      "patch_intake_fields",
      {
        draft_id: draftId,
        patch: {
          attestation: { rights_attested: true },
        },
      },
      ctx,
    );
    expect(attestationAttempt.ok).toBe(false);
    expect(attestationAttempt.toModel.reason).toBe(
      "attestation_forbidden_in_model_tool",
    );

    const smuggledUnitAttempt = await executeIntakeTool(
      "patch_intake_fields",
      {
        draft_id: draftId,
        patch: {
          site: { address: "Vinhomes Ocean Park ZR3-1615" },
        },
      },
      ctx,
    );
    expect(smuggledUnitAttempt.ok).toBe(false);
    expect(smuggledUnitAttempt.toModel.reason).toBe(
      "sensitive_unit_or_pii_rejected",
    );

    // Safe non-unit patch succeeds and leaves existing `site.unit = "1615"` intact
    const safePatchRes = await executeIntakeTool(
      "patch_intake_fields",
      {
        draft_id: draftId,
        patch: {
          intent: "rent",
          fields: {
            list_price: {
              state: "confirmed",
              value: 15_000_000,
              currency: "VND",
              frequency: "Monthly",
            },
            taxes_and_fees_included: { state: "excluded", value: false },
            living_area: {
              state: "confirmed",
              value: 74.6,
              units: "SquareMeters",
            },
          },
          renovation_notes: "Đã thay tủ bếp mới năm ngoái",
        },
      },
      ctx,
    );
    expect(safePatchRes.ok).toBe(true);
    expect(JSON.stringify(safePatchRes.toModel)).not.toContain("1615");
    const afterPatch = await store.getDraftWithAssets(draftId);
    expect((afterPatch?.draft.payloadJson as { site?: { unit?: string } }).site?.unit).toBe(
      "1615",
    );
    expect((afterPatch?.draft.payloadJson as { intent?: string }).intent).toBe("rent");

    // 3. request_form_card: all 5 card kinds emit structured effects while keeping `toModel` card-free
    for (const cardKind of INTAKE_CARD_KINDS) {
      const cardRes = await executeIntakeTool(
        "request_form_card",
        { card_kind: cardKind },
        ctx,
      );
      expect(cardRes.ok).toBe(true);
      expect(cardRes.toModel).toEqual({
        ok: true,
        card_kind: cardKind,
        state: "card_requested",
      });
      expect(cardRes.effects).toHaveLength(1);
      expect(cardRes.effects[0]).toMatchObject({
        type: "intake.form_card",
        card_kind: cardKind,
        draft_id: draftId,
      });
      const target = { location_unit: "location", pricing_terms: "terms", media_upload: "media",
        rights_attestation: "review", review_submit: "review" }[cardKind];
      expect(parseIntakeMiraResponse(200, { ok: true, effects: cardRes.effects }))
        .toMatchObject({ kind: "answered", cards: [target] });
      expect(cardRes.effects[0].title.length).toBeGreaterThan(0);
      expect(cardRes.effects[0].subtitle.length).toBeGreaterThan(0);
    }

    const badCard = await executeIntakeTool(
      "request_form_card",
      { card_kind: "auto_submit_now" },
      ctx,
    );
    expect(badCard.ok).toBe(false);
    expect(badCard.effects).toEqual([]);

    // 4. check_submit_readiness: missing photo & rights attestation first
    const notReady = await executeIntakeTool(
      "check_submit_readiness",
      { draft_id: draftId },
      ctx,
    );
    expect(notReady.ok).toBe(true);
    expect(notReady.toModel.ready_to_submit).toBe(false);
    expect(notReady.toModel.auto_submitted).toBe(false);
    expect(notReady.toModel.blockers).toContain("media.photo");
    expect(notReady.toModel.blockers).toContain("attestation.rights_attested");
    expect(notReady.toModel.recommended_card).toBe("media_upload");

    // Seed 1 uploaded photo + direct rights attestation -> ready, STILL never auto-submitted!
    store.seedAsset({
      id: randomUUID(),
      draftId,
      accountId,
      kind: "photo",
      s3Key: `private/drafts/${draftId}/photo-1.jpg`,
      originalFilename: null,
      declaredMime: "image/jpeg",
      detectedMime: "image/jpeg",
      sizeBytes: 123_456,
      sha256: "a".repeat(64),
      status: "uploaded",
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    });
    await saveDraftPatch(
      {
        accountId,
        draftId,
        patch: {
          attestation: {
            rights_attested: true,
            rights_notice_version: "mirasa-intake/1",
            rights_notice_digest: "b".repeat(64),
          },
        },
      },
      { store },
    );

    const ready = await executeIntakeTool(
      "check_submit_readiness",
      { draft_id: draftId },
      ctx,
    );
    expect(ready.ok).toBe(true);
    expect(ready.toModel.ready_to_submit).toBe(true);
    expect(ready.toModel.has_tour_credit).toBe(true);
    expect(ready.toModel.tour_credits_available).toBe(1);
    expect(ready.toModel.recommended_card).toBe("review_submit");
    expect(ready.toModel.auto_submitted).toBe(false);
    expect(ready.toModel.requires_direct_user_submit).toBe(true);

    // Confirm ZERO auto-submission occurred
    expect(await store.listJobsByAccount(accountId)).toHaveLength(0);
    expect(store.getAccountCredits(accountId)).toBe(1);
    expect((await store.getDraftWithAssets(draftId))?.draft.status).toBe("open");
  });
});

// ===========================================================================
// 2. Real PostgreSQL 17 End-to-End Tests: Multi-Turn Redaction, Route Guards,
//    Shared 10-Message Cap, Replay Idempotency, Repair/Fallback & Budgets
// ===========================================================================

describe("PR3 Slice C3: mira.intake Route & LC2 Executor E2E (Real PG17)", () => {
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
        referralCodeSalt: "c3-test-salt",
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

  it("redacts exact unit numbers (ZR3-1615, 1615B, saved draft unit 1615) and PII across a multi-turn conversation — 100% absent from every captured model request", async () => {
    const brokerId = await createVerifiedAccountWithConsent("broker-multiturn");
    const intakeStore = createPgIntakeStore({ pool: cluster.appPool });
    const turnStore = createPgIntakeTurnStore(cluster.appPool);
    const budget = createPgBudgetPort({ client: cluster.appPool });
    const rateLimiter = createInMemoryRateLimitExecutor();

    // Open draft & pre-save exact unit "1615" directly on draft (as entered via direct form card)
    const opened = await getOrCreateOpenDraft(
      { accountId: brokerId },
      { store: intakeStore },
    );
    const draftId = opened.draft.id;

    await saveDraftPatch(
      {
        accountId: brokerId,
        draftId,
        patch: {
          site: {
            address: "Vinhomes Ocean Park, Gia Lâm, Hà Nội",
            building: "Zurich 3",
            tower: "ZR3",
            floor: 16,
            unit: "1615",
          },
          renovation_notes: "Liên hệ chủ nhà 0912345678 hoặc owner@example.com",
        },
      },
      { store: intakeStore },
    );

    const { transport, capturedRequests } = createRecordingTransport(
      async (req, ctx) => {
        if (ctx.stage === "localizer") {
          return {
            content:
              "Your draft is ready for final review. Please check the summary card and click submit whenever you are ready.",
            usage: { promptTokens: 80, completionTokens: 25, costUsd: 0.0001 },
          };
        }

        const userMsgs = req.messages.filter((m) => m.role === "user");
        const lastUser = String(userMsgs[userMsgs.length - 1]?.content ?? "");
        const toolMsgs = req.messages.filter((m) => m.role === "tool");

        // Turn 1: inspect checklist + patch safe pricing + request location_unit card
        if (lastUser.includes("cho thuê") && toolMsgs.length === 0) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_1a",
                name: "get_intake_checklist",
                argumentsJson: JSON.stringify({ draft_id: draftId }),
              },
              {
                id: "tc_1b",
                name: "patch_intake_fields",
                argumentsJson: JSON.stringify({
                  draft_id: draftId,
                  patch: {
                    intent: "rent",
                    fields: {
                      list_price: {
                        state: "confirmed",
                        value: 15_000_000,
                        currency: "VND",
                        frequency: "Monthly",
                      },
                      deposit_months: { state: "confirmed", value: 1 },
                      advance_payment_months: { state: "confirmed", value: 3 },
                      taxes_and_fees_included: {
                        state: "excluded",
                        value: false,
                      },
                    },
                  },
                }),
              },
              {
                id: "tc_1c",
                name: "request_form_card",
                argumentsJson: JSON.stringify({ card_kind: "location_unit" }),
              },
            ],
            usage: { promptTokens: 200, completionTokens: 60, costUsd: 0.0003 },
          };
        }

        if (lastUser.includes("cho thuê")) {
          return {
            content:
              "Mira đã ghi nhận giá thuê và điều kiện thanh toán. Để bảo mật mã căn, bạn kiểm tra hoặc cập nhật trực tiếp trong thẻ Vị trí căn hộ bên dưới, sau đó tải ảnh từng phòng và video quay chậm liền mạch nhé.",
            usage: { promptTokens: 280, completionTokens: 55, costUsd: 0.0003 },
          };
        }

        // Turn 2: rogue model tries to write `site.unit = "1615"` (MUST be rejected AND scrubbed from Round 1!),
        // then requests media_upload card
        if (lastUser.includes("đủ ảnh") && toolMsgs.length === 0) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_2a",
                name: "patch_intake_fields",
                argumentsJson: JSON.stringify({
                  draft_id: draftId,
                  patch: { site: { unit: "1615" } },
                }),
              },
              {
                id: "tc_2b",
                name: "check_submit_readiness",
                argumentsJson: JSON.stringify({ draft_id: draftId }),
              },
              {
                id: "tc_2c",
                name: "request_form_card",
                argumentsJson: JSON.stringify({ card_kind: "media_upload" }),
              },
            ],
            usage: { promptTokens: 240, completionTokens: 50, costUsd: 0.0003 },
          };
        }

        if (lastUser.includes("đủ ảnh")) {
          return {
            content:
              "Hồ sơ của bạn hiện cần thêm ảnh thực tế các phòng (gồm đủ hai nhà vệ sinh) và xác nhận quyền chia sẻ tư liệu. Bạn dùng thẻ tải ảnh và video quay liền mạch bên dưới nhé.",
            usage: { promptTokens: 320, completionTokens: 50, costUsd: 0.0003 },
          };
        }

        // Turn 3 (English): check readiness + request review_submit card (never auto-submit!)
        if (toolMsgs.length === 0) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_3a",
                name: "check_submit_readiness",
                argumentsJson: JSON.stringify({ draft_id: draftId }),
              },
              {
                id: "tc_3b",
                name: "request_form_card",
                argumentsJson: JSON.stringify({ card_kind: "review_submit" }),
              },
            ],
            usage: { promptTokens: 260, completionTokens: 40, costUsd: 0.0002 },
          };
        }

        return {
          content:
            "Hồ sơ của bạn đã đủ điều kiện để kiểm tra lần cuối. Bạn mở thẻ xác nhận bên dưới và bấm nút gửi khi sẵn sàng nhé.",
          usage: { promptTokens: 320, completionTokens: 40, costUsd: 0.0002 },
        };
      },
    );

    const routeOpts = {
      resolveSession: async () => ({ accountId: brokerId }),
      allowedOrigins: [TEST_ORIGIN],
      rateLimitExecutor: rateLimiter,
      turnStore,
      intakeStore,
      budget,
      transport,
      requestHmacSecret: TEST_HMAC_SECRET,
    };

    // Turn 1: user types exact unit codes (`ZR3-1615`, `1615B`) + phone + email in chat
    const res1 = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftId,
        client_turn_id: "intake-turn-1",
        text: "Mình muốn cho thuê căn ZR3-1615 (1615B) giá 15 triệu/tháng, cọc 1 đóng 3, liên hệ 0912345678 hoặc broker@example.com",
        locale: "vi",
      }),
      routeOpts,
    );
    expect(res1.status).toBe(200);
    const body1 = await res1.json();
    expect(body1.ok).toBe(true);
    expect(body1.skill).toBe(INTAKE_SKILL_ID);
    expect(body1.completion_only).toBe(true);
    expect(body1.charged).toBe(true);
    expect(body1.messages_remaining).toBe(9);
    expect(body1.effects).toHaveLength(1);
    expect(body1.effects[0].card_kind).toBe("location_unit");
    expect(parseIntakeMiraResponse(res1.status, body1)).toMatchObject({ kind: "answered", cards: ["location"] });
    const conversationId = body1.conversation_id as string;
    const wire = toIntakeMiraTurnWire({ draftId, conversationId, clientTurnId: randomUUID(),
      locale: "vi", text: "Mã căn 1615", unit: "1615" });
    expect(intakeMiraTurnRequestSchema.parse(wire)).toEqual(wire);

    // Turn 2 (same conversation_id, exercising multi-turn history redaction + rogue unit patch rejection)
    const res2 = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftId,
        conversation_id: conversationId,
        client_turn_id: "intake-turn-2",
        text: "Căn 1615 của mình đã đủ ảnh chưa? Số cũ là 1615B và mail là second@example.com",
        locale: "vi",
      }),
      routeOpts,
    );
    expect(res2.status).toBe(200);
    const body2 = await res2.json();
    expect(body2.ok).toBe(true);
    expect(body2.charged).toBe(true);
    expect(body2.messages_remaining).toBe(8);
    expect(body2.effects[0].card_kind).toBe("media_upload");

    // Directly upload 1 photo + attest rights via C2 before Turn 3
    await cluster.appPool.query(
      `INSERT INTO public.media_assets (
         draft_id, account_id, kind, s3_key, declared_mime, detected_mime,
         size_bytes, sha256, status, completed_at
       )
       VALUES ($1::uuid, $2::uuid, 'photo', $3, 'image/jpeg', 'image/jpeg', 65432, $4, 'uploaded', now())`,
      [
        draftId,
        brokerId,
        `private/drafts/${draftId}/${randomUUID()}.jpg`,
        "c".repeat(64),
      ],
    );
    await saveDraftPatch(
      {
        accountId: brokerId,
        draftId,
        patch: {
          attestation: {
            rights_attested: true,
            rights_notice_version: "mirasa-intake/1",
            rights_notice_digest: "d".repeat(64),
          },
        },
      },
      { store: intakeStore },
    );

    // Turn 3 (English): check readiness + review_submit card, zero auto-submit!
    const res3 = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftId,
        conversation_id: conversationId,
        client_turn_id: "intake-turn-3",
        text: "Is unit 1615 ready to submit now?",
        locale: "en",
      }),
      routeOpts,
    );
    expect(res3.status).toBe(200);
    const body3 = await res3.json();
    expect(body3.ok).toBe(true);
    expect(body3.locale).toBe("en");
    expect(body3.charged).toBe(true);
    expect(body3.messages_remaining).toBe(7);
    expect(body3.effects[0].card_kind).toBe("review_submit");

    // Scan EVERY captured model request across all 3 turns (writer + localizer)
    expect(capturedRequests.length).toBeGreaterThanOrEqual(7);
    assertCapturedIntakeRequestsClean(capturedRequests, [
      "1615",
      "1615b",
      "zr3-1615",
      "0912345678",
      "broker@example.com",
      "owner@example.com",
      "second@example.com",
    ]);

    // Verify stored DB `user_text_redacted` also contains ZERO exact units or PII
    const storedTurns = await cluster.appPool.query<{
      user_text_redacted: string | null;
    }>(
      `SELECT user_text_redacted FROM public.conversation_turns WHERE conversation_id = $1::uuid`,
      [conversationId],
    );
    expect(storedTurns.rows).toHaveLength(3);
    for (const row of storedTurns.rows) {
      const txt = (row.user_text_redacted ?? "").toLowerCase();
      expect(txt).not.toContain("1615");
      expect(txt).not.toContain("0912345678");
      expect(txt).not.toContain("broker@example.com");
      expect(txt).not.toContain("second@example.com");
    }

    // Confirm NEVER auto-submitted: draft still open, zero jobs, 1 tour credit intact
    expect(await intakeStore.listJobsByAccount(brokerId)).toHaveLength(0);
    const balances = await getAccountBalances(brokerId, { db: cluster.appPool });
    expect(balances.tour_credit.available).toBe(1);
    expect(balances.chat_message.available).toBe(7);
    expect(balances.chat_message.consumed).toBe(3);
  });

  it("enforces authentication (401), Origin check (403), draft ownership (403), cross-surface conversation isolation (403), and rate limit (429)", async () => {
    const brokerA = await createVerifiedAccountWithConsent("broker-sec-a");
    const brokerB = await createVerifiedAccountWithConsent("broker-sec-b");
    const intakeStore = createPgIntakeStore({ pool: cluster.appPool });
    const turnStore = createPgIntakeTurnStore(cluster.appPool);
    const budget = createPgBudgetPort({ client: cluster.appPool });
    const draftA = (await getOrCreateOpenDraft({ accountId: brokerA }, { store: intakeStore })).draft.id;

    let modelCalls = 0;
    const { transport } = createRecordingTransport(async () => {
      modelCalls += 1;
      return {
        content: "Bạn có thể bắt đầu bằng cách nhập thông tin tòa nhà nhé.",
        usage: { promptTokens: 50, completionTokens: 20, costUsd: 0.0001 },
      };
    });

    // 1. Anonymous request -> 401, zero model calls
    const anonRes = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftA,
        client_turn_id: "anon-1",
        text: "Xin chào",
      }),
      {
        resolveSession: async () => null,
        allowedOrigins: [TEST_ORIGIN],
        turnStore,
        intakeStore,
        budget,
        transport,
      },
    );
    expect(anonRes.status).toBe(401);
    expect(modelCalls).toBe(0);

    // 2. Bad Origin -> 403, zero model calls
    const badOriginRes = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest(
        { draft_id: draftA, client_turn_id: "bad-orig", text: "Xin chào" },
        "https://evil.example.com",
      ),
      {
        resolveSession: async () => ({ accountId: brokerA }),
        allowedOrigins: [TEST_ORIGIN],
        turnStore,
        intakeStore,
        budget,
        transport,
      },
    );
    expect(badOriginRes.status).toBe(403);
    expect(modelCalls).toBe(0);

    // 3. Broker B trying to chat on Broker A's draft -> 403 forbidden, zero model calls
    const crossDraftRes = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftA,
        client_turn_id: "cross-draft-1",
        text: "Xem hồ sơ này giúp mình",
      }),
      {
        resolveSession: async () => ({ accountId: brokerB }),
        allowedOrigins: [TEST_ORIGIN],
        rateLimitExecutor: createInMemoryRateLimitExecutor(),
        turnStore,
        intakeStore,
        budget,
        transport,
      },
    );
    expect(crossDraftRes.status).toBe(403);
    expect((await crossDraftRes.json()).error).toBe("forbidden");
    expect(modelCalls).toBe(0);

    // 4. Passing a `listing_public` conversation_id into intake turn -> 403 conversation_forbidden
    const publicConvRes = await cluster.appPool.query<{ id: string }>(
      `INSERT INTO public.conversations (account_id, listing_id, draft_id, surface, skill, locale)
       VALUES ($1::uuid, $2::uuid, NULL, 'listing_public', 'mira.listing', 'vi')
       RETURNING id`,
      [brokerA, listingId],
    );
    const crossSurfaceRes = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftA,
        conversation_id: publicConvRes.rows[0].id,
        client_turn_id: "cross-surface-1",
        text: "Tiếp tục hội thoại cũ",
      }),
      {
        resolveSession: async () => ({ accountId: brokerA }),
        allowedOrigins: [TEST_ORIGIN],
        rateLimitExecutor: createInMemoryRateLimitExecutor(),
        turnStore,
        intakeStore,
        budget,
        transport,
      },
    );
    expect(crossSurfaceRes.status).toBe(403);
    expect((await crossSurfaceRes.json()).error).toBe("conversation_forbidden");
    expect(modelCalls).toBe(0);

    // 5. Rate limit exceeded (mira_turn = 6/min): 7th call returns 429
    const rl = createInMemoryRateLimitExecutor();
    for (let i = 1; i <= 6; i += 1) {
      const okRes = await handleIntakeMiraTurnPost(
        makeIntakeTurnRequest({
          draft_id: draftA,
          client_turn_id: `rl-turn-${i}`,
          text: `Tin nhắn ${i}`,
        }),
        {
          resolveSession: async () => ({ accountId: brokerA }),
          allowedOrigins: [TEST_ORIGIN],
          rateLimitExecutor: rl,
          turnStore,
          intakeStore,
          budget,
          transport,
          requestHmacSecret: TEST_HMAC_SECRET,
        },
      );
      expect(okRes.status).toBe(200);
    }
    const seventhRes = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftA,
        client_turn_id: "rl-turn-7",
        text: "Tin nhắn 7",
      }),
      {
        resolveSession: async () => ({ accountId: brokerA }),
        allowedOrigins: [TEST_ORIGIN],
        rateLimitExecutor: rl,
        turnStore,
        intakeStore,
        budget,
        transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );
    expect(seventhRes.status).toBe(429);
    expect((await seventhRes.json()).error).toBe("rate_limited");
  });

  it("handles bounded repair, honest fallback (zero charge), English localization failure (I3), and daily budget exhaustion", async () => {
    const brokerId = await createVerifiedAccountWithConsent("broker-gate");
    const intakeStore = createPgIntakeStore({ pool: cluster.appPool });
    const turnStore = createPgIntakeTurnStore(cluster.appPool);
    const budget = createPgBudgetPort({ client: cluster.appPool });
    const draftId = (await getOrCreateOpenDraft({ accountId: brokerId }, { store: intakeStore })).draft.id;

    // 1. Writer leaks tool name on attempt 1 -> repair succeeds -> charged 1
    const repairTransport = createRecordingTransport(async (_req, ctx) => {
      if (ctx.stage === "writer") {
        return {
          content: "Tôi đã gọi patch_intake_fields để lưu giúp bạn.",
          usage: { promptTokens: 60, completionTokens: 20, costUsd: 0.0001 },
        };
      }
      return {
        content:
          "Mira đã lưu thông tin cơ bản giúp bạn. Bạn tiếp tục tải ảnh thực tế các phòng nhé.",
        usage: { promptTokens: 70, completionTokens: 25, costUsd: 0.0001 },
      };
    });

    const repaired = await executeIntakeTurn(
      {
        accountId: brokerId,
        draftId,
        clientTurnId: "repair-1",
        text: "Lưu giúp mình thông tin cơ bản",
        locale: "vi",
      },
      {
        turnStore,
        intakeStore,
        budget,
        transport: repairTransport.transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );
    expect(repaired.kind).toBe("completed");
    if (repaired.kind === "completed") {
      expect(repaired.status).toBe("committed");
      expect(repaired.gateOutcome).toBe("repaired");
      expect(repaired.charged).toBe(true);
    }

    // 2. Both writer & repair violate gate -> honest fallback, ZERO charge, effects discarded
    const doubleFailTransport = createRecordingTransport(async () => ({
      content: "Mira đã tự động gửi hồ sơ căn 1615B cho bạn rồi nhé.",
      usage: { promptTokens: 60, completionTokens: 20, costUsd: 0.0001 },
    }));

    const fallbackRes = await executeIntakeTurn(
      {
        accountId: brokerId,
        draftId,
        clientTurnId: "fallback-1",
        text: "Gửi hồ sơ giúp mình",
        locale: "vi",
      },
      {
        turnStore,
        intakeStore,
        budget,
        transport: doubleFailTransport.transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );
    expect(fallbackRes.kind).toBe("completed");
    if (fallbackRes.kind === "completed") {
      expect(fallbackRes.status).toBe("fallback");
      expect(fallbackRes.gateOutcome).toBe("fallback");
      expect(fallbackRes.charged).toBe(false);
      expect(fallbackRes.effects).toEqual([]);
      expect(fallbackRes.text).toBe(getCheckedFallback("vi"));
    }

    // 3. English localization failure (Vietnamese leaks into EN) -> checked EN fallback (I3), ZERO charge
    const badEnLocTransport = createRecordingTransport(async (_req, ctx) => {
      if (ctx.stage === "localizer") {
        return {
          content: "Please upload ảnh thực tế căn hộ phòng ngủ right now.",
          usage: { promptTokens: 50, completionTokens: 20, costUsd: 0.0001 },
        };
      }
      return {
        content: "Bạn hãy tải thêm ảnh thực tế các phòng và video đi một vòng nhé.",
        usage: { promptTokens: 60, completionTokens: 20, costUsd: 0.0001 },
      };
    });

    const badEnRes = await executeIntakeTurn(
      {
        accountId: brokerId,
        draftId,
        clientTurnId: "bad-en-1",
        text: "What media should I upload?",
        locale: "en",
      },
      {
        turnStore,
        intakeStore,
        budget,
        transport: badEnLocTransport.transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );
    expect(badEnRes.kind).toBe("completed");
    if (badEnRes.kind === "completed") {
      expect(badEnRes.status).toBe("fallback");
      expect(badEnRes.charged).toBe(false);
      expect(badEnRes.text).toBe(getCheckedFallback("en"));
    }

    // 4. Exhaust account daily budget -> resting notice, ZERO model calls, ZERO charge
    await cluster.migratePool.query(
      `INSERT INTO public.llm_budget_daily (budget_date, scope, cap_microusd, spent_microusd, reserved_microusd)
       VALUES ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $1, 1000000, 1000000, 0)
       ON CONFLICT (budget_date, scope) DO UPDATE
       SET spent_microusd = public.llm_budget_daily.cap_microusd`,
      [`account:${brokerId}`],
    );

    const zeroBudgetTransport = createRecordingTransport(async () => {
      throw new Error("should_never_dispatch_when_budget_exhausted");
    });
    const restingRes = await executeIntakeTurn(
      {
        accountId: brokerId,
        draftId,
        clientTurnId: "budget-zero-1",
        text: "Kiểm tra tiến độ giúp mình",
        locale: "vi",
      },
      {
        turnStore,
        intakeStore,
        budget,
        transport: zeroBudgetTransport.transport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );
    expect(zeroBudgetTransport.capturedRequests).toHaveLength(0);
    expect(restingRes.kind).toBe("completed");
    if (restingRes.kind === "completed") {
      expect(restingRes.status).toBe("fallback");
      expect(restingRes.resting).toBe(true);
      expect(restingRes.charged).toBe(false);
      expect(restingRes.text).toBe(getBudgetRestingNotice("vi"));
    }

    // Only the 1 repaired turn was charged out of 4 attempts!
    const balances = await getAccountBalances(brokerId, { db: cluster.appPool });
    expect(balances.chat_message.consumed).toBe(1);
    expect(balances.chat_message.available).toBe(9);
    expect(balances.chat_message.reserved).toBe(0);
  });

  it("enforces the shared 10-message cap across mira.listing + mira.intake (11th refused with zero model calls) and replay idempotency charges zero extra messages", async () => {
    const brokerId = await createVerifiedAccountWithConsent("broker-cap10");
    const intakeStore = createPgIntakeStore({ pool: cluster.appPool });
    const intakeTurnStore = createPgIntakeTurnStore(cluster.appPool);
    const listingTurnStore = createPgTurnStore(cluster.appPool);
    const budget = createPgBudgetPort({ client: cluster.appPool });
    const draftId = (await getOrCreateOpenDraft({ accountId: brokerId }, { store: intakeStore })).draft.id;

    // Step 1: Consume 3 messages on public listing (`mira.listing` via B3 executor)
    const listingTransport = createRecordingTransport(async (req) => {
      const hasTool = req.messages.some((m) => m.role === "tool");
      if (!hasTool) {
        return {
          content: "",
          toolCalls: [
            {
              id: "tc_list",
              name: "get_listing_facts",
              argumentsJson: JSON.stringify({ field_keys: ["list_price"] }),
            },
          ],
          usage: { promptTokens: 100, completionTokens: 20, costUsd: 0.0001 },
        };
      }
      return {
        content: "Giá thuê đã xác nhận là {{fact:list_price}}.",
        usage: { promptTokens: 140, completionTokens: 20, costUsd: 0.0001 },
      };
    });

    for (let i = 1; i <= 3; i += 1) {
      const res = await executeVerifiedTurn(
        {
          accountId: brokerId,
          listingId,
          clientTurnId: `public-msg-${i}`,
          text: `Giá thuê căn này sao ạ (${i})?`,
          locale: "vi",
        },
        {
          store: listingTurnStore,
          budget,
          transport: listingTransport.transport,
          requestHmacSecret: TEST_HMAC_SECRET,
        },
      );
      expect(res.kind).toBe("completed");
      expect(res.charged).toBe(true);
    }

    // Step 2: Consume remaining 7 messages on intake (`POST /api/intake/mira/turn` / `mira.intake`)
    const { transport: intakeTransport, capturedRequests } =
      createRecordingTransport(async () => ({
        content:
          "Mira đã ghi nhận câu hỏi của bạn. Bạn kiểm tra các thẻ thông tin bên dưới nhé.",
        usage: { promptTokens: 80, completionTokens: 25, costUsd: 0.0001 },
      }));

    // Custom high-limit rate limiter so we test the 10-message ledger cap directly
    const permissiveRl = { hit: async () => true };
    let conversationId: string | undefined;

    for (let i = 1; i <= 7; i += 1) {
      const res = await handleIntakeMiraTurnPost(
        makeIntakeTurnRequest({
          draft_id: draftId,
          ...(conversationId ? { conversation_id: conversationId } : {}),
          client_turn_id: `intake-cap-${i}`,
          text: `Hướng dẫn giúp mình bước ${i}`,
          locale: "vi",
        }),
        {
          resolveSession: async () => ({ accountId: brokerId }),
          allowedOrigins: [TEST_ORIGIN],
          rateLimitExecutor: permissiveRl,
          turnStore: intakeTurnStore,
          intakeStore,
          budget,
          transport: intakeTransport,
          requestHmacSecret: TEST_HMAC_SECRET,
        },
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.charged).toBe(true);
      expect(body.messages_remaining).toBe(7 - i);
      conversationId = body.conversation_id;
    }

    const callsAfterTen = capturedRequests.length;
    expect(callsAfterTen).toBe(7);

    // Step 3: Replay idempotency (both direct replay AND `retry_of`) charges ZERO extra messages & ZERO model calls!
    const replayRes = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftId,
        client_turn_id: "intake-cap-1",
        text: "Hướng dẫn giúp mình bước 1",
        locale: "vi",
      }),
      {
        resolveSession: async () => ({ accountId: brokerId }),
        allowedOrigins: [TEST_ORIGIN],
        rateLimitExecutor: permissiveRl,
        turnStore: intakeTurnStore,
        intakeStore,
        budget,
        transport: intakeTransport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );
    expect(replayRes.status).toBe(200);
    const replayBody = await replayRes.json();
    expect(replayBody.ok).toBe(true);
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.charged).toBe(false);
    expect(capturedRequests.length).toBe(callsAfterTen);

    const retryOfRes = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftId,
        conversation_id: conversationId,
        client_turn_id: "intake-cap-7-retry-sdk",
        retry_of: "intake-cap-7",
        text: "Hướng dẫn giúp mình bước 7",
        locale: "vi",
      }),
      {
        resolveSession: async () => ({ accountId: brokerId }),
        allowedOrigins: [TEST_ORIGIN],
        rateLimitExecutor: permissiveRl,
        turnStore: intakeTurnStore,
        intakeStore,
        budget,
        transport: intakeTransport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );
    expect(retryOfRes.status).toBe(200);
    const retryOfBody = await retryOfRes.json();
    expect(retryOfBody.replayed).toBe(true);
    expect(retryOfBody.charged).toBe(false);
    expect(capturedRequests.length).toBe(callsAfterTen);

    // Conflicting replay (same client_turn_id with different text) -> 409
    const conflictRes = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftId,
        conversation_id: conversationId,
        client_turn_id: "intake-cap-7",
        text: "Nội dung khác hoàn toàn",
        locale: "vi",
      }),
      {
        resolveSession: async () => ({ accountId: brokerId }),
        allowedOrigins: [TEST_ORIGIN],
        rateLimitExecutor: permissiveRl,
        turnStore: intakeTurnStore,
        intakeStore,
        budget,
        transport: intakeTransport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json()).error).toBe("input_fingerprint_mismatch");
    expect(capturedRequests.length).toBe(callsAfterTen);

    // Step 4: 11th fresh message is cleanly refused with 429 quota_exhausted and ZERO model calls!
    const eleventhRes = await handleIntakeMiraTurnPost(
      makeIntakeTurnRequest({
        draft_id: draftId,
        conversation_id: conversationId,
        client_turn_id: "intake-cap-11",
        text: "Câu hỏi thứ 11",
        locale: "vi",
      }),
      {
        resolveSession: async () => ({ accountId: brokerId }),
        allowedOrigins: [TEST_ORIGIN],
        rateLimitExecutor: permissiveRl,
        turnStore: intakeTurnStore,
        intakeStore,
        budget,
        transport: intakeTransport,
        requestHmacSecret: TEST_HMAC_SECRET,
      },
    );
    expect(eleventhRes.status).toBe(429);
    const eleventhBody = await eleventhRes.json();
    expect(eleventhBody.ok).toBe(false);
    expect(eleventhBody.error).toBe("quota_exhausted");
    expect(eleventhBody.charged).toBe(false);
    expect(capturedRequests.length).toBe(callsAfterTen);

    // Confirm exact shared ledger totals & zero drift!
    const balances = await getAccountBalances(brokerId, { db: cluster.appPool });
    expect(balances.chat_message.available).toBe(0);
    expect(balances.chat_message.reserved).toBe(0);
    expect(balances.chat_message.consumed).toBe(10);

    const drift = await getEntitlementDrift({ db: cluster.opsPool });
    expect(drift).toEqual([]);
  });
});
