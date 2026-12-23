import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleIntakeDraftPost } from "@/app/api/intake/draft/handler";
import {
  handleIntakeDraftGet,
  handleIntakeDraftPatch,
} from "@/app/api/intake/draft/[draftId]/handler";
import { handleIntakeDraftSubmitPost } from "@/app/api/intake/draft/[draftId]/submit/handler";
import { handleIntakeJobsGet } from "@/app/api/intake/jobs/handler";
import {
  buildFrozenIntakeBundle,
  createPgIntakeStore,
  DEFAULT_RIGHTS_NOTICE_DIGEST,
  evaluateDraftChecklist,
  IntakeBundleValidationError,
  type IntakeDraftPayload,
  type IntakeRouteOptions,
} from "@/lib/intake";
import { runMigrations } from "../scripts/migrate.mjs";

const APP_ORIGIN = "https://mirasa.atumplatform.com";
const MIGRATIONS_DIR = path.resolve(__dirname, "../database/migrations");
const REPO_ROOT = path.resolve(__dirname, "../..");
const INTAKE_PY_PATH = path.join(REPO_ROOT, "pipeline", "intake.py");

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function resolvePgBinary(name: "initdb" | "pg_ctl" | "psql"): string | null {
  const candidates: string[] = [];
  if (process.env.PG17_BIN) {
    candidates.push(path.join(process.env.PG17_BIN, name));
  }
  candidates.push(
    `/opt/homebrew/opt/postgresql@17/bin/${name}`,
    `/usr/local/opt/postgresql@17/bin/${name}`,
    `/usr/lib/postgresql/17/bin/${name}`,
  );

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  try {
    const resolved = execFileSync("which", [name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (resolved && existsSync(resolved)) {
      const version = execFileSync(resolved, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (/\b17\./.test(version)) return resolved;
    }
  } catch {
    // Ignore PATH lookup failure
  }
  return null;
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
  if (!initdb || !pgCtl || !psql) {
    throw new Error("PostgreSQL 17 binaries not found.");
  }

  // Each run owns exactly one directory. Never recursively delete a shared parent.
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
    rmSync(rootDir, { recursive: true, force: true });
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
        `max_connections = 80`,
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
  } catch (error) {
    stopAndCleanup();
    throw error;
  }

  return {
    rootDir,
    superUrl: `postgres://${superUser}@127.0.0.1:${port}/mirasa`,
    migrateUrl: `postgres://mirasa_migrate:${migratePass}@127.0.0.1:${port}/mirasa`,
    appUrl: `postgres://mirasa_app:${appPass}@127.0.0.1:${port}/mirasa`,
    opsUrl: `postgres://mirasa_ops:${opsPass}@127.0.0.1:${port}/mirasa`,
    authUrl: `postgres://mirasa_auth:${authPass}@127.0.0.1:${port}/mirasa`,
    stopAndCleanup,
  };
}

function makeJsonRequest(
  url: string,
  method: "GET" | "POST" | "PATCH",
  body?: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(method !== "GET" ? { origin: APP_ORIGIN } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function makeSampleBrokerPayload(): IntakeDraftPayload {
  return {
    intent: "rent",
    property_type: "ResidentialLease",
    property_sub_type: "Apartment",
    site: {
      address: "Vinhomes Ocean Park, Gia Lâm, Hà Nội",
      building: "Zurich 3",
      floor: 16,
      unit: "1615",
      city: "Hà Nội",
      development: "Vinhomes Ocean Park",
      tower: "ZR3",
      district: "Gia Lâm",
    },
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
        note: "Renter deals directly with building management.",
      },
      living_area: {
        state: "confirmed",
        value: 74.6,
        units: "SquareMeters",
      },
      bedrooms_total: { state: "confirmed", value: 2 },
      bathrooms_total_integer: { state: "confirmed", value: 2 },
    },
    renovation_notes:
      "Kitchen island added. Contact broker@example.com or 0912 345 678 for keys.",
    publication: {
      unit_precision: "floor_band",
    },
    attestation: {
      rights_attested: true,
      rights_notice_digest: DEFAULT_RIGHTS_NOTICE_DIGEST,
      attested_at: "2026-12-21T09:00:00.000Z",
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Live `pipeline/intake.py` Contract Test & Bundle Invariants
// ---------------------------------------------------------------------------
describe("mirasa.intake/1 frozen bundle & live pipeline/intake.py contract", () => {
  it("generates a canonical PII-free mirasa.intake/1 bundle accepted by live pipeline/intake.py", () => {
    const jobId = randomUUID();
    const draftId = randomUUID();
    const accountId = randomUUID();
    const photoAssetId = randomUUID();
    const videoAssetId = randomUUID();

    const photoSha = sha256Hex("living-room-photo-fixture");
    const videoSha = sha256Hex("walkthrough-video-fixture");

    const built = buildFrozenIntakeBundle({
      jobId,
      draftId,
      submittedAt: "2026-12-21T09:00:00.000Z",
      accountId,
      listerKind: "broker",
      payload: makeSampleBrokerPayload(),
      uploadedAssets: [
        {
          id: photoAssetId,
          kind: "photo",
          s3Key: `private/drafts/${draftId}/${photoAssetId}.jpg`,
          status: "uploaded",
          sizeBytes: 245_760,
          sha256: photoSha,
          detectedMime: "image/jpeg",
          createdAt: "2026-12-21T08:55:00.000Z",
        },
        {
          id: videoAssetId,
          kind: "video",
          s3Key: `private/drafts/${draftId}/${videoAssetId}.mp4`,
          status: "uploaded",
          sizeBytes: 12_345_678,
          sha256: videoSha,
          detectedMime: "video/mp4",
          createdAt: "2026-12-21T08:56:00.000Z",
        },
      ],
    });

    // Zero PII & zero original filenames in frozen bundle
    expect(built.bundle.schema).toBe("mirasa.intake/1");
    expect(built.bundle.publication.unit_precision).toBe("floor_band");
    expect(built.bundle.trace).toEqual({ owner_unit: "1615" });
    expect(built.bundle.lister).toEqual({
      account_id: accountId,
      kind: "broker",
    });
    expect(built.canonicalJson).not.toContain("broker@example.com");
    expect(built.canonicalJson).not.toContain("0912 345 678");
    expect(built.bundle.media).toEqual([
      {
        file: `media/photo-01-${photoSha.slice(0, 8)}.jpg`,
        kind: "photo",
        sha256: photoSha,
        bytes: 245_760,
        content_type: "image/jpeg",
      },
      {
        file: `media/video-01-${videoSha.slice(0, 8)}.mp4`,
        kind: "video",
        sha256: videoSha,
        bytes: 12_345_678,
        content_type: "video/mp4",
      },
    ]);
    expect(built.sha256).toMatch(/^[0-9a-f]{64}$/);

    const runDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-contract-"));
    try {
      const listingPath = path.join(runDir, "listing.json");
      const mediaDir = path.join(runDir, "media");
      mkdirSync(mediaDir, { recursive: true });
      writeFileSync(listingPath, built.canonicalJson, "utf8");

      for (const m of built.bundle.media) {
        const target = path.join(runDir, m.file);
        writeFileSync(target, "dummy-media-payload", "utf8");
      }

      const stdout = execFileSync(
        "python3",
        [INTAKE_PY_PATH, mediaDir, "--listing", listingPath],
        { encoding: "utf8" },
      );

      const result = JSON.parse(stdout) as {
        step: string;
        missing: string[];
        conflicts: string[];
        plan_query: string | null;
        location: Record<string, unknown>;
        media: { photos: string[]; videos: string[]; documents: string[] };
      };

      expect(result.step).toBe("lookup_plan");
      expect(result.missing).toEqual([]);
      expect(result.conflicts).toEqual([]);
      expect(result.plan_query).toBeTruthy();
      expect(result.plan_query).not.toContain("1615");
      expect(result.location).toEqual({
        address: "Vinhomes Ocean Park, Gia Lâm, Hà Nội",
        building: "Zurich 3",
        floor: 16,
        unit: "1615",
      });
      expect(result.media.photos).toEqual([
        `photo-01-${photoSha.slice(0, 8)}.jpg`,
      ]);
      expect(result.media.videos).toEqual([
        `video-01-${videoSha.slice(0, 8)}.mp4`,
      ]);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("refuses a bundle when site.address or site.building leaks the exact unit", () => {
    const draftId = randomUUID();
    const photoId = randomUUID();
    const badPayload = makeSampleBrokerPayload();
    badPayload.site = {
      ...badPayload.site,
      address: "Căn 1615 Zurich 3, Vinhomes Ocean Park",
      unit: "1615",
    };

    const checklist = evaluateDraftChecklist(badPayload, [
      {
        id: photoId,
        kind: "photo",
        status: "uploaded",
        sizeBytes: 1000,
        sha256: sha256Hex("photo"),
      },
    ]);
    expect(checklist.readyToSubmit).toBe(false);
    expect(checklist.missing).toContain("site.address_must_exclude_unit");

    expect(() =>
      buildFrozenIntakeBundle({
        jobId: randomUUID(),
        draftId,
        submittedAt: "2026-12-21T09:00:00.000Z",
        accountId: randomUUID(),
        listerKind: "broker",
        payload: badPayload,
        uploadedAssets: [
          {
            id: photoId,
            kind: "photo",
            s3Key: `private/drafts/${draftId}/${photoId}.jpg`,
            status: "uploaded",
            sizeBytes: 1000,
            sha256: sha256Hex("photo"),
          },
        ],
      }),
    ).toThrow(IntakeBundleValidationError);
  });
});

// ---------------------------------------------------------------------------
// 2. Real Ephemeral PG17 Integration, Concurrency & Security Suite
// ---------------------------------------------------------------------------
const hasPg17 = Boolean(
  resolvePgBinary("initdb") &&
    resolvePgBinary("pg_ctl") &&
    resolvePgBinary("psql"),
);

const describePg = hasPg17 ? describe : describe.skip;

describePg("PR3 Slice C2: tour_jobs SQL, intake API & ledger atomicity (PG17)", () => {
  let cluster: EphemeralPgCluster;
  let migratePool: Pool;
  let appPool: Pool;
  let opsPool: Pool;
  let authPool: Pool;

  beforeAll(async () => {
    cluster = await startEphemeralPg17();
    migratePool = new Pool({ connectionString: cluster.migrateUrl, max: 5 });
    appPool = new Pool({ connectionString: cluster.appUrl, max: 20 });
    opsPool = new Pool({ connectionString: cluster.opsUrl, max: 10 });
    authPool = new Pool({ connectionString: cluster.authUrl, max: 5 });

    // Apply migrations 001..008 cleanly, then verify idempotent second run
    const client = await migratePool.connect();
    const migrationClient = {
      query: (sql: string, params?: unknown[]) => client.query(sql, params),
    };
    try {
      const first = await runMigrations({
        client: migrationClient,
        dir: MIGRATIONS_DIR,
        logger: { log: () => undefined },
      });
      expect(first.total).toBeGreaterThanOrEqual(8);
      expect(first.newlyApplied).toBe(first.total);

      const second = await runMigrations({
        client: migrationClient,
        dir: MIGRATIONS_DIR,
        logger: { log: () => undefined },
      });
      expect(second.newlyApplied).toBe(0);
      expect(second.skipped).toBe(first.total);
    } finally {
      client.release();
    }

    // Seed a few canonical listing_fields rows for publish_listing_job fact tests
    await migratePool.query(`
      INSERT INTO public.listing_fields (key, reso_field, origin, group_key, value_kind, label_vi, label_en, scope)
      VALUES
        ('list_price', 'ListPrice', 'reso', 'price', 'money_vnd', 'Giá thuê', 'Rent', 'listing'),
        ('deposit_months', NULL, 'vn_ext', 'terms', 'months', 'Đặt cọc', 'Deposit', 'listing'),
        ('taxes_and_fees_included', NULL, 'vn_ext', 'fees', 'boolean', 'Thuế phí', 'Taxes and fees', 'listing'),
        ('living_area', 'LivingArea', 'reso', 'property', 'area', 'Diện tích', 'Living area', 'property')
      ON CONFLICT (key) DO NOTHING
    `);
  }, 60_000);

  afterAll(async () => {
    await Promise.all([
      migratePool?.end().catch(() => undefined),
      appPool?.end().catch(() => undefined),
      opsPool?.end().catch(() => undefined),
      authPool?.end().catch(() => undefined),
    ]);
    cluster?.stopAndCleanup();
  });

  async function createVerifiedAccountWithCredits(
    credits: number,
    listerKind: "broker" | "owner" = "broker",
  ): Promise<{ accountId: string; authUserId: string }> {
    const authUserId = `ba-${randomUUID()}`;
    const email = `lister-${randomUUID().slice(0, 8)}@example.com`;

    await authPool.query(
      `INSERT INTO public.ba_user (id, name, email, email_verified)
       VALUES ($1, 'Test Lister', $2, true)`,
      [authUserId, email],
    );

    const boot = await authPool.query<{ id: string }>(
      `SELECT public.auth_bootstrap_pending_account($1, $2, 'Test Lister', 'vi', NULL, NULL, NULL) AS id`,
      [authUserId, email],
    );
    const accountId = boot.rows[0].id;

    const identityHash = createHash("sha256").update(email).digest();
    const ownCode = `MIRA-${randomBytes(4).toString("hex").toUpperCase()}`;

    const signup = await authPool.query<{ outcome: string }>(
      `SELECT outcome FROM public.account_complete_signup($1::uuid, $2::bytea, 'email_otp', $3::text)`,
      [accountId, identityHash, ownCode],
    );
    expect(signup.rows[0]?.outcome).toBe("verified");

    // Set lister_kind as table owner
    await migratePool.query(
      `UPDATE public.accounts SET lister_kind = $2 WHERE id = $1::uuid`,
      [accountId, listerKind],
    );

    // Adjust credits from signup default (1) if test needs 0 or >1
    if (credits === 0) {
      await opsPool.query(
        `SELECT * FROM public.entitlement_revoke($1, 'ops-test', $2::uuid, 'tour_credit', 1, 'operator', 'test zero balance')`,
        [`req-revoke-${randomUUID().slice(0, 12)}`, accountId],
      );
    } else if (credits > 1) {
      await opsPool.query(
        `SELECT * FROM public.entitlement_operator_grant($1, 'ops-test', $2::uuid, 'tour_credit', $3, 'test extra credit')`,
        [`req-grant-${randomUUID().slice(0, 12)}`, accountId, credits - 1],
      );
    }

    return { accountId, authUserId };
  }

  async function seedUploadedPhoto(
    accountId: string,
    draftId: string,
  ): Promise<{ assetId: string; sha256: string }> {
    const assetId = randomUUID();
    const sha256 = sha256Hex(`photo-${assetId}`);
    const s3Key = `private/drafts/${draftId}/${assetId}.jpg`;
    await appPool.query(
      `INSERT INTO public.media_assets
         (id, draft_id, account_id, kind, s3_key, declared_mime, detected_mime, size_bytes, sha256, status, completed_at)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, 'photo', $4, 'image/jpeg', 'image/jpeg', 102400, $5, 'uploaded', now())`,
      [assetId, draftId, accountId, s3Key, sha256],
    );
    return { assetId, sha256 };
  }

  async function getTourCreditBalance(accountId: string) {
    const res = await appPool.query<{
      kind: string;
      available: number;
      reserved: number;
      consumed: number;
    }>(`SELECT kind, available, reserved, consumed FROM public.entitlement_balances_get($1::uuid)`, [
      accountId,
    ]);
    return res.rows.find((r) => r.kind === "tour_credit")!;
  }

  async function assertZeroEntitlementDrift() {
    const drift = await opsPool.query(`SELECT * FROM public.entitlement_drift`);
    expect(drift.rows).toEqual([]);
  }

  function makeRouteOptions(accountId: string): IntakeRouteOptions {
    return {
      store: createPgIntakeStore({ pool: appPool }),
      allowedOrigins: [APP_ORIGIN],
      resolveSession: async () => ({ accountId }),
    };
  }

  it("completes full broker intake with LLM disabled, reserves 1 credit, and isolates jobs per account", async () => {
    const prevKey = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;

    try {
      const { accountId } = await createVerifiedAccountWithCredits(1, "broker");
      const other = await createVerifiedAccountWithCredits(1, "broker");
      const opts = makeRouteOptions(accountId);

      // 1. POST /api/intake/draft -> creates single open draft with broker default unit_precision = floor_band
      const createRes = await handleIntakeDraftPost(
        makeJsonRequest(`${APP_ORIGIN}/api/intake/draft`, "POST"),
        opts,
      );
      expect(createRes.status).toBe(200);
      const createJson = (await createRes.json()) as {
        ok: boolean;
        draft: { id: string; status: string; payload: IntakeDraftPayload };
        checklist: { readyToSubmit: boolean; step: string; missing: string[] };
      };
      expect(createJson.ok).toBe(true);
      expect(createJson.draft.status).toBe("open");
      expect(createJson.draft.payload.publication?.unit_precision).toBe(
        "floor_band",
      );
      expect(createJson.checklist.step).toBe("collect_location");
      expect(createJson.checklist.readyToSubmit).toBe(false);

      const draftId = createJson.draft.id;

      // Calling POST /api/intake/draft again returns the same open draft
      const createAgain = await handleIntakeDraftPost(
        makeJsonRequest(`${APP_ORIGIN}/api/intake/draft`, "POST"),
        opts,
      );
      const createAgainJson = (await createAgain.json()) as {
        draft: { id: string };
      };
      expect(createAgainJson.draft.id).toBe(draftId);

      // 2. PATCH /api/intake/draft/[draftId] -> autosaves location + terms
      const patchRes = await handleIntakeDraftPatch(
        makeJsonRequest(
          `${APP_ORIGIN}/api/intake/draft/${draftId}`,
          "PATCH",
          makeSampleBrokerPayload(),
        ),
        draftId,
        opts,
      );
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as {
        ok: boolean;
        checklist: { step: string; missing: string[]; readyToSubmit: boolean };
      };
      expect(patchJson.checklist.step).toBe("upload_media");
      expect(patchJson.checklist.missing).toEqual(["media.photo"]);

      // Submitting before uploading a photo fails with 400 and does NOT reserve credit
      const noPhotoRes = await handleIntakeDraftSubmitPost(
        makeJsonRequest(
          `${APP_ORIGIN}/api/intake/draft/${draftId}/submit`,
          "POST",
          { rights_attested: true },
        ),
        draftId,
        opts,
      );
      expect(noPhotoRes.status).toBe(400);
      expect((await getTourCreditBalance(accountId)).available).toBe(1);

      // 3. Seed an uploaded photo and verify GET /api/intake/draft/[draftId] is ready
      await seedUploadedPhoto(accountId, draftId);
      const getRes = await handleIntakeDraftGet(
        makeJsonRequest(`${APP_ORIGIN}/api/intake/draft/${draftId}`, "GET"),
        draftId,
        opts,
      );
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        checklist: { step: string; readyToSubmit: boolean; missing: string[] };
      };
      expect(getJson.checklist.step).toBe("ready");
      expect(getJson.checklist.readyToSubmit).toBe(true);
      expect(getJson.checklist.missing).toEqual([]);

      // 4. POST /api/intake/draft/[draftId]/submit -> atomically reserves 1 credit & creates job + event + outbox
      const submitRes = await handleIntakeDraftSubmitPost(
        makeJsonRequest(
          `${APP_ORIGIN}/api/intake/draft/${draftId}/submit`,
          "POST",
          { idempotency_key: `idem-submit-${draftId}`, rights_attested: true },
        ),
        draftId,
        opts,
      );
      expect(submitRes.status).toBe(201);
      const submitJson = (await submitRes.json()) as {
        ok: boolean;
        outcome: string;
        replayed: boolean;
        job: {
          id: string;
          draftId: string;
          status: string;
          revision: number;
          entitlementHoldId: string;
        };
        availableCredits: number;
        bundleSha256: string;
      };
      expect(submitJson.ok).toBe(true);
      expect(submitJson.replayed).toBe(false);
      expect(submitJson.job.status).toBe("submitted");
      expect(submitJson.job.revision).toBe(1);
      expect(submitJson.availableCredits).toBe(0);

      // Verify ledger balance & DB rows
      expect(await getTourCreditBalance(accountId)).toEqual({
        kind: "tour_credit",
        available: 0,
        reserved: 1,
        consumed: 0,
      });

      const eventsRes = await appPool.query<{
        from_status: string | null;
        to_status: string;
        actor_type: string;
        revision: number;
      }>(
        `SELECT from_status, to_status, actor_type, revision
           FROM public.tour_job_events
          WHERE job_id = $1::uuid`,
        [submitJson.job.id],
      );
      expect(eventsRes.rows).toEqual([
        {
          from_status: null,
          to_status: "submitted",
          actor_type: "account",
          revision: 1,
        },
      ]);

      const outboxRes = await opsPool.query<{ template: string }>(
        `SELECT template FROM public.notification_outbox WHERE dedupe_key = $1`,
        [`ops_job_submitted:${submitJson.job.id}`],
      );
      expect(outboxRes.rows).toEqual([{ template: "ops_job_submitted" }]);

      // 5. Sequential replay (same key AND different key on same draft) returns exact SAME job & hold
      const replaySameKey = await handleIntakeDraftSubmitPost(
        makeJsonRequest(
          `${APP_ORIGIN}/api/intake/draft/${draftId}/submit`,
          "POST",
          { idempotency_key: `idem-submit-${draftId}`, rights_attested: true },
        ),
        draftId,
        opts,
      );
      expect(replaySameKey.status).toBe(200);
      const replaySameJson = (await replaySameKey.json()) as {
        replayed: boolean;
        job: { id: string; entitlementHoldId: string };
      };
      expect(replaySameJson.replayed).toBe(true);
      expect(replaySameJson.job.id).toBe(submitJson.job.id);
      expect(replaySameJson.job.entitlementHoldId).toBe(
        submitJson.job.entitlementHoldId,
      );

      const replayDiffKey = await handleIntakeDraftSubmitPost(
        makeJsonRequest(
          `${APP_ORIGIN}/api/intake/draft/${draftId}/submit`,
          "POST",
          {
            idempotency_key: `idem-different-${randomUUID()}`,
            rights_attested: true,
          },
        ),
        draftId,
        opts,
      );
      expect(replayDiffKey.status).toBe(200);
      const replayDiffJson = (await replayDiffKey.json()) as {
        replayed: boolean;
        job: { id: string; entitlementHoldId: string };
      };
      expect(replayDiffJson.replayed).toBe(true);
      expect(replayDiffJson.job.id).toBe(submitJson.job.id);
      expect(replayDiffJson.job.entitlementHoldId).toBe(
        submitJson.job.entitlementHoldId,
      );

      // 6. GET /api/intake/jobs returns only the authenticated user's jobs
      const ownJobsRes = await handleIntakeJobsGet(
        makeJsonRequest(`${APP_ORIGIN}/api/intake/jobs`, "GET"),
        opts,
      );
      expect(ownJobsRes.status).toBe(200);
      const ownJobsJson = (await ownJobsRes.json()) as {
        jobs: Array<{ id: string; status: string }>;
      };
      expect(ownJobsJson.jobs.map((j) => j.id)).toEqual([submitJson.job.id]);

      const otherJobsRes = await handleIntakeJobsGet(
        makeJsonRequest(`${APP_ORIGIN}/api/intake/jobs`, "GET"),
        makeRouteOptions(other.accountId),
      );
      const otherJobsJson = (await otherJobsRes.json()) as {
        jobs: Array<{ id: string }>;
      };
      expect(otherJobsJson.jobs).toEqual([]);

      await assertZeroEntitlementDrift();
    } finally {
      if (prevKey !== undefined) {
        process.env.OPENROUTER_API_KEY = prevKey;
      }
    }
  });

  it("handles a 10-way concurrent submit race with exactly 1 job, 1 hold, and empty entitlement_drift", async () => {
    const { accountId } = await createVerifiedAccountWithCredits(3, "broker");
    const opts = makeRouteOptions(accountId);

    const createRes = await handleIntakeDraftPost(
      makeJsonRequest(`${APP_ORIGIN}/api/intake/draft`, "POST"),
      opts,
    );
    const { draft } = (await createRes.json()) as { draft: { id: string } };
    await handleIntakeDraftPatch(
      makeJsonRequest(
        `${APP_ORIGIN}/api/intake/draft/${draft.id}`,
        "PATCH",
        makeSampleBrokerPayload(),
      ),
      draft.id,
      opts,
    );
    await seedUploadedPhoto(accountId, draft.id);

    // Fire 10 simultaneous submits (5 sharing one key, 5 with distinct keys)
    const sharedKey = `race-shared-${draft.id}`;
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        handleIntakeDraftSubmitPost(
          makeJsonRequest(
            `${APP_ORIGIN}/api/intake/draft/${draft.id}/submit`,
            "POST",
            {
              idempotency_key: idx < 5 ? sharedKey : `race-distinct-${idx}-${draft.id}`,
              rights_attested: true,
            },
          ),
          draft.id,
          opts,
        ).then(async (res) => ({
          status: res.status,
          body: (await res.json()) as {
            ok: boolean;
            replayed: boolean;
            job?: { id: string; entitlementHoldId: string };
          },
        })),
      ),
    );

    // Every request succeeds with the exact same job & hold; exactly 1 fresh (201), 9 replays (200)
    expect(responses.every((r) => r.body.ok)).toBe(true);
    const createdCount = responses.filter((r) => r.status === 201).length;
    const replayedCount = responses.filter((r) => r.status === 200).length;
    expect(createdCount).toBe(1);
    expect(replayedCount).toBe(9);

    const uniqueJobIds = new Set(responses.map((r) => r.body.job?.id));
    const uniqueHoldIds = new Set(
      responses.map((r) => r.body.job?.entitlementHoldId),
    );
    expect(uniqueJobIds.size).toBe(1);
    expect(uniqueHoldIds.size).toBe(1);

    // Balance dropped by exactly 1 (3 -> 2 available, 1 reserved)
    expect(await getTourCreditBalance(accountId)).toEqual({
      kind: "tour_credit",
      available: 2,
      reserved: 1,
      consumed: 0,
    });

    // Attempting to submit a second draft while the first job is active returns 409 active_job_exists
    const secondDraftRes = await handleIntakeDraftPost(
      makeJsonRequest(`${APP_ORIGIN}/api/intake/draft`, "POST"),
      opts,
    );
    const secondDraft = (
      (await secondDraftRes.json()) as { draft: { id: string } }
    ).draft;
    await handleIntakeDraftPatch(
      makeJsonRequest(
        `${APP_ORIGIN}/api/intake/draft/${secondDraft.id}`,
        "PATCH",
        makeSampleBrokerPayload(),
      ),
      secondDraft.id,
      opts,
    );
    await seedUploadedPhoto(accountId, secondDraft.id);

    const blockedRes = await handleIntakeDraftSubmitPost(
      makeJsonRequest(
        `${APP_ORIGIN}/api/intake/draft/${secondDraft.id}/submit`,
        "POST",
        { rights_attested: true },
      ),
      secondDraft.id,
      opts,
    );
    expect(blockedRes.status).toBe(409);
    const blockedJson = (await blockedRes.json()) as { error: string };
    expect(blockedJson.error).toBe("active_job_exists");
    expect((await getTourCreditBalance(accountId)).available).toBe(2);

    await assertZeroEntitlementDrift();
  });

  it("refuses submission with 402 when tour_credit balance is 0 and leaves draft open", async () => {
    const { accountId } = await createVerifiedAccountWithCredits(0, "broker");
    const opts = makeRouteOptions(accountId);

    const { draft } = (await (
      await handleIntakeDraftPost(
        makeJsonRequest(`${APP_ORIGIN}/api/intake/draft`, "POST"),
        opts,
      )
    ).json()) as { draft: { id: string } };

    await handleIntakeDraftPatch(
      makeJsonRequest(
        `${APP_ORIGIN}/api/intake/draft/${draft.id}`,
        "PATCH",
        makeSampleBrokerPayload(),
      ),
      draft.id,
      opts,
    );
    await seedUploadedPhoto(accountId, draft.id);

    const submitRes = await handleIntakeDraftSubmitPost(
      makeJsonRequest(
        `${APP_ORIGIN}/api/intake/draft/${draft.id}/submit`,
        "POST",
        { rights_attested: true },
      ),
      draft.id,
      opts,
    );
    expect(submitRes.status).toBe(402);
    const submitJson = (await submitRes.json()) as { error: string };
    expect(submitJson.error).toBe("insufficient_credits");

    const draftRow = await appPool.query<{ status: string }>(
      `SELECT status FROM public.listing_drafts WHERE id = $1::uuid`,
      [draft.id],
    );
    expect(draftRow.rows[0]?.status).toBe("open");
    await assertZeroEntitlementDrift();
  });

  it("releases the held tour_credit back to available when rejecting via tour_job_transition", async () => {
    const { accountId } = await createVerifiedAccountWithCredits(1, "broker");
    const opts = makeRouteOptions(accountId);

    const { draft } = (await (
      await handleIntakeDraftPost(
        makeJsonRequest(`${APP_ORIGIN}/api/intake/draft`, "POST"),
        opts,
      )
    ).json()) as { draft: { id: string } };

    await handleIntakeDraftPatch(
      makeJsonRequest(
        `${APP_ORIGIN}/api/intake/draft/${draft.id}`,
        "PATCH",
        makeSampleBrokerPayload(),
      ),
      draft.id,
      opts,
    );
    await seedUploadedPhoto(accountId, draft.id);

    const submitJson = (await (
      await handleIntakeDraftSubmitPost(
        makeJsonRequest(
          `${APP_ORIGIN}/api/intake/draft/${draft.id}/submit`,
          "POST",
          { rights_attested: true },
        ),
        draft.id,
        opts,
      )
    ).json()) as { job: { id: string } };
    const jobId = submitJson.job.id;

    // Invalid jump (submitted -> review) is rejected cleanly
    const badEdge = await opsPool.query<{ outcome: string }>(
      `SELECT outcome FROM public.tour_job_transition($1::uuid, 1, 'review', 'operator', 'ops-1', 'skip')`,
      [jobId],
    );
    expect(badEdge.rows[0]?.outcome).toBe("invalid_transition");

    // Stale revision is rejected cleanly
    const staleRev = await opsPool.query<{ outcome: string }>(
      `SELECT outcome FROM public.tour_job_transition($1::uuid, 99, 'accepted', 'operator', 'ops-1', 'stale')`,
      [jobId],
    );
    expect(staleRev.rows[0]?.outcome).toBe("revision_mismatch");

    // Valid transition: submitted -> accepted -> rejected
    const acceptRes = await opsPool.query<{
      outcome: string;
      revision: number;
      hold_released: boolean;
    }>(
      `SELECT outcome, revision, hold_released
         FROM public.tour_job_transition($1::uuid, 1, 'accepted', 'operator', 'ops-1', 'Accepted for review')`,
      [jobId],
    );
    expect(acceptRes.rows[0]).toEqual({
      outcome: "transitioned",
      revision: 2,
      hold_released: false,
    });

    const rejectRes = await opsPool.query<{
      outcome: string;
      from_status: string;
      to_status: string;
      revision: number;
      hold_released: boolean;
    }>(
      `SELECT outcome, from_status, to_status, revision, hold_released
         FROM public.tour_job_transition($1::uuid, 2, 'rejected', 'operator', 'ops-1', 'Blurry photos')`,
      [jobId],
    );
    expect(rejectRes.rows[0]).toEqual({
      outcome: "transitioned",
      from_status: "accepted",
      to_status: "rejected",
      revision: 3,
      hold_released: true,
    });

    // Credit is atomically back to available = 1, reserved = 0!
    expect(await getTourCreditBalance(accountId)).toEqual({
      kind: "tour_credit",
      available: 1,
      reserved: 0,
      consumed: 0,
    });

    // Outbox contains job_accepted and job_rejected notifications
    const notifRes = await opsPool.query<{ template: string }>(
      `SELECT template FROM public.notification_outbox
        WHERE recipient_account_id = $1::uuid
        ORDER BY created_at ASC`,
      [accountId],
    );
    expect(notifRes.rows.map((r) => r.template)).toEqual([
      "job_accepted",
      "job_rejected",
    ]);

    await assertZeroEntitlementDrift();
  });

  it("settles the credit once via publish_listing_job, creates listing/bundle/dossier, and supports idempotent replay + republish", async () => {
    const { accountId } = await createVerifiedAccountWithCredits(1, "owner");
    const opts = makeRouteOptions(accountId);

    const { draft } = (await (
      await handleIntakeDraftPost(
        makeJsonRequest(`${APP_ORIGIN}/api/intake/draft`, "POST"),
        opts,
      )
    ).json()) as { draft: { id: string } };

    await handleIntakeDraftPatch(
      makeJsonRequest(
        `${APP_ORIGIN}/api/intake/draft/${draft.id}`,
        "PATCH",
        makeSampleBrokerPayload(),
      ),
      draft.id,
      opts,
    );
    await seedUploadedPhoto(accountId, draft.id);

    const submitJson = (await (
      await handleIntakeDraftSubmitPost(
        makeJsonRequest(
          `${APP_ORIGIN}/api/intake/draft/${draft.id}/submit`,
          "POST",
          { rights_attested: true },
        ),
        draft.id,
        opts,
      )
    ).json()) as { job: { id: string } };
    const jobId = submitJson.job.id;

    // Advance submitted -> accepted -> in_progress -> needs_info -> in_progress -> review
    await opsPool.query(
      `SELECT * FROM public.tour_job_transition($1::uuid, 1, 'accepted', 'operator', 'ops-astra', NULL)`,
      [jobId],
    );
    await opsPool.query(
      `SELECT * FROM public.tour_job_transition($1::uuid, 2, 'in_progress', 'operator', 'ops-astra', NULL)`,
      [jobId],
    );
    await opsPool.query(
      `SELECT * FROM public.tour_job_transition($1::uuid, 3, 'needs_info', 'operator', 'ops-astra', 'Confirm balcony view')`,
      [jobId],
    );
    await opsPool.query(
      `SELECT * FROM public.tour_job_transition($1::uuid, 4, 'in_progress', 'account', $2, 'Confirmed')`,
      [jobId, accountId],
    );
    await opsPool.query(
      `SELECT * FROM public.tour_job_transition($1::uuid, 5, 'review', 'operator', 'ops-astra', 'Ready for publish')`,
      [jobId],
    );

    // Generic transition into 'published' via tour_job_transition is forbidden
    const forbiddenGenericPublish = await opsPool.query<{ outcome: string }>(
      `SELECT outcome FROM public.tour_job_transition($1::uuid, 6, 'published', 'operator', 'ops-astra', NULL)`,
      [jobId],
    );
    expect(forbiddenGenericPublish.rows[0]?.outcome).toBe("invalid_transition");

    // Publish via publish_listing_job
    const pubKey1 = `pub-key-v1-${jobId.slice(0, 8)}`;
    const bundleSha1 = sha256Hex("bundle-v1");
    const manifest1 = {
      schema: "mirasa.tour-bundle/1",
      site_id: `site-${jobId.slice(0, 8)}`,
      initial_bytes: 61_000_000,
      plan: {
        status: "verified",
        source: { title: "ZR3 floor plan", checked_at: "2026-12-21" },
      },
    };
    const dossier1 = {
      schema: "mirasa.listing/1",
      property_type: "ResidentialLease",
      property_sub_type: "Apartment",
      unit_precision: "floor_band",
      fields: {
        list_price: { state: "confirmed", value: 15_000_000, provenance: "owner_intake" },
      },
      calc: {},
      media: [],
      // The page is only served together with this tour (migration 020).
      tour: { bundle_sha256: bundleSha1 },
      caveats: {},
      faq: [],
    };
    const facts1 = {
      list_price: {
        state: "confirmed",
        value: 15_000_000,
        provenance: "owner_intake",
        display_vi: "15.000.000 ₫/tháng",
        display_en: "15,000,000 VND/month",
      },
      taxes_and_fees_included: {
        state: "excluded",
        value: false,
        provenance: "owner_intake",
        note_en: "Renter deals directly with building management.",
      },
    };
    const slug = "can-ho-vinhomes-ocean-park-k7m4x9p2qd";
    // Anything the slug generator did not make is refused, and nothing is published.
    await expect(
      opsPool.query(
        `SELECT outcome FROM public.publish_listing_job(
           $1::uuid, 6, 'ops-astra', $2, $3, $4::jsonb, $5, 'Zurich 3', NULL, '{}'::jsonb)`,
        [jobId, pubKey1, bundleSha1, JSON.stringify(manifest1), `zr3-c2-${jobId.slice(0, 8)}`],
      ),
    ).rejects.toMatchObject({ code: "22023" });

    const pub1 = await opsPool.query<{
      outcome: string;
      replayed: boolean;
      listing_id: string;
      bundle_id: string;
      bundle_version: number;
      dossier_version: number;
      revision: number;
      credit_settled: boolean;
    }>(
      `SELECT outcome, replayed, listing_id, bundle_id, bundle_version,
              dossier_version, revision, credit_settled
         FROM public.publish_listing_job(
           $1::uuid, 6, 'ops-astra', $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8::jsonb
         )`,
      [
        jobId,
        pubKey1,
        bundleSha1,
        JSON.stringify(manifest1),
        slug,
        "Zurich 3 · 2PN",
        JSON.stringify(dossier1),
        JSON.stringify(facts1),
      ],
    );

    expect(pub1.rows[0]).toMatchObject({
      outcome: "published",
      replayed: false,
      bundle_version: 1,
      dossier_version: 1,
      revision: 7,
      credit_settled: true,
    });
    const listingId = pub1.rows[0].listing_id;
    const bundleId1 = pub1.rows[0].bundle_id;

    // Credit settled once: available 0, reserved 0, consumed 1
    expect(await getTourCreditBalance(accountId)).toEqual({
      kind: "tour_credit",
      available: 0,
      reserved: 0,
      consumed: 1,
    });

    // Listing is live in public_listings_view, facts & private identity populated
    const liveView = await appPool.query<{
      id: string;
      slug: string;
      dossier_version: number;
    }>(
      `SELECT id, slug, dossier_version FROM public.public_listings_view WHERE id = $1::uuid`,
      [listingId],
    );
    expect(liveView.rows).toEqual([
      { id: listingId, slug, dossier_version: 1 },
    ]);

    const factsRows = await opsPool.query<{ field_key: string; state: string }>(
      `SELECT field_key, state FROM public.listing_facts
        WHERE listing_id = $1::uuid AND superseded_at IS NULL
        ORDER BY field_key`,
      [listingId],
    );
    expect(factsRows.rows).toEqual([
      { field_key: "list_price", state: "confirmed" },
      { field_key: "taxes_and_fees_included", state: "excluded" },
    ]);

    const pubOutbox = await opsPool.query<{ template: string }>(
      `SELECT template FROM public.notification_outbox WHERE dedupe_key = $1`,
      [`job_published:${jobId}:bundle:1`],
    );
    expect(pubOutbox.rows).toEqual([{ template: "job_published" }]);

    // Idempotent replay with same publication_key returns existing bundle and never touches credits
    const replayPub = await opsPool.query<{
      outcome: string;
      replayed: boolean;
      bundle_id: string;
      bundle_version: number;
      credit_settled: boolean;
    }>(
      `SELECT outcome, replayed, bundle_id, bundle_version, credit_settled
         FROM public.publish_listing_job(
           $1::uuid, 6, 'ops-astra', $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8::jsonb
         )`,
      [
        jobId,
        pubKey1,
        bundleSha1,
        JSON.stringify(manifest1),
        slug,
        "Zurich 3 · 2PN",
        JSON.stringify(dossier1),
        JSON.stringify(facts1),
      ],
    );
    expect(replayPub.rows[0]).toEqual({
      outcome: "replayed",
      replayed: true,
      bundle_id: bundleId1,
      bundle_version: 1,
      credit_settled: false,
    });

    // Republish with a new publication_key on the already-published job bumps version without touching credits
    const pubKey2 = `pub-key-v2-${jobId.slice(0, 8)}`;
    const bundleSha2 = sha256Hex("bundle-v2");
    const pub2 = await opsPool.query<{
      outcome: string;
      replayed: boolean;
      listing_id: string;
      bundle_version: number;
      dossier_version: number;
      revision: number;
      credit_settled: boolean;
    }>(
      `SELECT outcome, replayed, listing_id, bundle_version,
              dossier_version, revision, credit_settled
         FROM public.publish_listing_job(
           $1::uuid, 7, 'ops-astra', $2, $3, $4::jsonb, $5, $6, $7::jsonb, NULL
         )`,
      [
        jobId,
        pubKey2,
        bundleSha2,
        JSON.stringify(manifest1),
        slug,
        "Zurich 3 · 2PN (Updated)",
        JSON.stringify({ ...dossier1, tour: { bundle_sha256: bundleSha2 } }),
      ],
    );
    expect(pub2.rows[0]).toMatchObject({
      outcome: "published",
      replayed: false,
      listing_id: listingId,
      bundle_version: 2,
      dossier_version: 2,
      revision: 8,
      credit_settled: false,
    });

    // Consumed count is STILL 1 and entitlement_drift is empty!
    expect(await getTourCreditBalance(accountId)).toEqual({
      kind: "tour_credit",
      available: 0,
      reserved: 0,
      consumed: 1,
    });
    await assertZeroEntitlementDrift();
  });

  it("enforces strict least-privilege role grants on tour_jobs, tour_job_events, and SQL functions", async () => {
    const fakeId = randomUUID();

    // mirasa_app direct UPDATE / DELETE / INSERT on tour_jobs & tour_job_events MUST be DENIED (42501)
    await expect(
      appPool.query(
        `UPDATE public.tour_jobs SET status = 'published' WHERE id = $1::uuid`,
        [fakeId],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      appPool.query(`DELETE FROM public.tour_jobs WHERE id = $1::uuid`, [
        fakeId,
      ]),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      appPool.query(
        `DELETE FROM public.tour_job_events WHERE job_id = $1::uuid`,
        [fakeId],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // mirasa_app cannot execute ops-only functions
    await expect(
      appPool.query(
        `SELECT * FROM public.tour_job_transition($1::uuid, 1, 'accepted', 'operator', 'evil', NULL)`,
        [fakeId],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      appPool.query(
        `SELECT * FROM public.publish_listing_job($1::uuid, 1, 'evil', 'pub-evil-1234', $2, '{}'::jsonb, 'evil-slug', 'Evil', '{}'::jsonb, NULL)`,
        [fakeId, sha256Hex("evil")],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // mirasa_ops cannot directly UPDATE/DELETE tour_jobs or tour_job_events
    await expect(
      opsPool.query(
        `UPDATE public.tour_jobs SET status = 'published' WHERE id = $1::uuid`,
        [fakeId],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      opsPool.query(`DELETE FROM public.tour_job_events WHERE job_id = $1::uuid`, [
        fakeId,
      ]),
    ).rejects.toMatchObject({ code: "42501" });

    // mirasa_auth has ZERO access to tour_jobs or tour_job_submit
    await expect(
      authPool.query(`SELECT count(*) FROM public.tour_jobs`),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      authPool.query(
        `SELECT * FROM public.tour_job_submit($1::uuid, $2::uuid, 'k', '{}'::jsonb, $3, true)`,
        [fakeId, fakeId, sha256Hex("x")],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });
});
