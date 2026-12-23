import { closeAllPools } from "@/lib/db/pool";
import { handleLeadsPost, loadOwnerLead } from "@/lib/leads/service";
import { createPgQuestionStore } from "@/lib/questions/service";
import { createPgNotificationContextResolver, createPgOutboxStore, processOutboxBatch, createNotifyPort } from "@/lib/notify/outbox-worker";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import { loadPublishedListing, postgresListingSource } from "@/lib/listings/loader";
import { GENERATED_SLUG_RE } from "@/lib/listings/slug";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleOpsAccountGrantPost } from "@/app/api/ops/accounts/[id]/grant/handler";
import { handleOpsJobDetailGet } from "@/app/api/ops/jobs/[id]/handler";
import { handleOpsJobPublishPost } from "@/app/api/ops/jobs/[id]/publish/handler";
import { handleOpsJobPullPost } from "@/app/api/ops/jobs/[id]/pull/handler";
import { handleOpsJobTransitionPost } from "@/app/api/ops/jobs/[id]/transition/handler";
import { handleOpsJobsListGet } from "@/app/api/ops/jobs/handler";
import { handleOpsListingRollbackPost } from "@/app/api/ops/listings/[slug]/rollback/handler";
import { handleOpsListingUnpublishPost } from "@/app/api/ops/listings/[slug]/unpublish/handler";
import { handleStagingSignPost } from "@/app/api/ops/objects/staging-sign/handler";
import { handleOpsReferralDecidePost } from "@/app/api/ops/referrals/[refereeId]/decide/handler";
import { handleOpsReferralsListGet } from "@/app/api/ops/referrals/handler";
import { buildFrozenIntakeBundle } from "@/lib/intake";
import { OPS_INGRESS_HEADER, type OpsTokenLookup } from "@/lib/ops/auth";
import { completeAccountSignup } from "@/lib/referrals";
import { sha256Buffer, sha256Hex } from "@/lib/security/verify";
import {
  canonicalizeJson,
  contentTypeForAssetPath,
  inspectJpegBufferMetadata,
  MemoryStorageDriver,
} from "@/lib/storage";
import { defaultLookupActiveBundle, handleMediaRequest } from "@/lib/storage/media-handler";
import { runMigrations } from "../scripts/migrate.mjs";
import { answerByLink, seedSession } from "./session-fixture";

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIGRATIONS_DIR = path.resolve(__dirname, "../database/migrations");
const CLI_BIN = path.join(REPO_ROOT, "ops/mirasa-ops/bin/mirasa-ops.mjs");
const TEST_INGRESS_SECRET = "test-ops-ingress-secret-c4-0123456789abcdef";
const TEST_IDENTITY_PEPPER = "test-identity-pepper-c4-0123456789abcdef";
const OP1_TOKEN = "mirasa-ops-c4-astra-1-token-0123456789abcdef";
const OP2_TOKEN = "mirasa-ops-c4-astra-2-token-0123456789abcdef";
const READONLY_TOKEN = "mirasa-ops-c4-readonly-token-0123456789abcdef";

const PRIVATE_BUCKET = "mirasa-private";
const PUBLIC_BUCKET = "mirasa-public";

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
    // Ignore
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
      // Ignore
    }
    rmSync(rootDir, { recursive: true, force: true });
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
        `max_connections = 80`,
        `shared_buffers = 32MB`,
        `fsync = off`,
        `synchronous_commit = off`,
        `full_page_writes = off`,
        `timezone = 'Asia/Ho_Chi_Minh'`,
      ].join("\n") + "\n",
      "utf8",
    );

    await execFileAsync(pgCtl, ["-D", dataDir, "-l", logFile, "-w", "start"]);

    const rolesSql = `
      CREATE ROLE mirasa_owner NOLOGIN;
      CREATE ROLE mirasa_migrate LOGIN PASSWORD '${migratePass}' IN ROLE mirasa_owner;
      CREATE ROLE mirasa_app LOGIN PASSWORD '${appPass}';
      CREATE ROLE mirasa_ops LOGIN PASSWORD '${opsPass}';
      CREATE ROLE mirasa_auth LOGIN PASSWORD '${authPass}';
    `;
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
      rolesSql,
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
      `CREATE EXTENSION IF NOT EXISTS pgcrypto;
       CREATE EXTENSION IF NOT EXISTS citext;
       ALTER SCHEMA public OWNER TO mirasa_owner;`,
    ]);

    const migrateUrl = `postgres://mirasa_migrate:${migratePass}@127.0.0.1:${port}/mirasa`;
    const migratePool = new Pool({ connectionString: migrateUrl, max: 4 });
    try {
      const client = await migratePool.connect();
      try {
        await client.query("SET ROLE mirasa_owner");
        await runMigrations({
          client: {
            query: (sql: string, params?: unknown[]) =>
              client.query(sql, params),
          },
          dir: MIGRATIONS_DIR,
          logger: { log: () => undefined },
        });
      } finally {
        client.release();
      }
    } finally {
      await migratePool.end();
    }

    return {
      rootDir,
      superUrl: `postgres://${superUser}@127.0.0.1:${port}/mirasa`,
      migrateUrl,
      appUrl: `postgres://mirasa_app:${appPass}@127.0.0.1:${port}/mirasa`,
      opsUrl: `postgres://mirasa_ops:${opsPass}@127.0.0.1:${port}/mirasa`,
      authUrl: `postgres://mirasa_auth:${authPass}@127.0.0.1:${port}/mirasa`,
      stopAndCleanup,
    };
  } catch (err) {
    stopAndCleanup();
    throw err;
  }
}

function buildSyntheticJpeg(
  width: number,
  height: number,
  options: { withExifGps?: boolean; withXmp?: boolean; seedByte?: number } = {},
): Buffer {
  const chunks: Buffer[] = [Buffer.from([0xff, 0xd8])];

  const jfifPayload = Buffer.from([
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
    0x00, 0x00,
  ]);
  const app0Len = Buffer.alloc(2);
  app0Len.writeUInt16BE(jfifPayload.length + 2, 0);
  chunks.push(Buffer.from([0xff, 0xe0]), app0Len, jfifPayload);

  if (options.withExifGps) {
    const exifHeader = Buffer.from("Exif\0\0", "ascii");
    const tiff = Buffer.alloc(8 + 2 + 2 * 12 + 4);
    tiff.write("II", 0, "ascii");
    tiff.writeUInt16LE(0x002a, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(2, 8);
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(1, 18);
    tiff.writeUInt16LE(0x8825, 22);
    tiff.writeUInt16LE(4, 24);
    tiff.writeUInt32LE(1, 26);
    tiff.writeUInt32LE(40, 30);
    tiff.writeUInt32LE(0, 34);
    const app1Payload = Buffer.concat([exifHeader, tiff]);
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(app1Payload.length + 2, 0);
    chunks.push(Buffer.from([0xff, 0xe1]), lenBuf, app1Payload);
  }

  if (options.withXmp) {
    const xmpPayload = Buffer.from(
      "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><rdf:RDF>GPS=21.0</rdf:RDF></x:xmpmeta>",
      "ascii",
    );
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(xmpPayload.length + 2, 0);
    chunks.push(Buffer.from([0xff, 0xe1]), lenBuf, xmpPayload);
  }

  const sofPayload = Buffer.alloc(11);
  sofPayload[0] = 8;
  sofPayload.writeUInt16BE(height, 1);
  sofPayload.writeUInt16BE(width, 3);
  sofPayload[5] = 1;
  sofPayload[6] = 1;
  sofPayload[7] = 0x11;
  sofPayload[8] = 0;
  const sofLen = Buffer.alloc(2);
  sofLen.writeUInt16BE(sofPayload.length + 2, 0);
  chunks.push(Buffer.from([0xff, 0xc0]), sofLen, sofPayload);

  chunks.push(
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
    Buffer.from([options.seedByte ?? 0x00]),
    Buffer.from([0xff, 0xd9]),
  );

  return Buffer.concat(chunks);
}

/**
 * Generate a tiny real 1-second MP4 with a video stream + AAC audio stream + GPS metadata
 * so `mirasa-ops pull` sanitization proves audio & metadata are completely removed.
 */
function generateSampleVideoWithAudio(destPath: string): Buffer {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=640x360:d=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-metadata",
      "location=+21.0000+105.9000/",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      destPath,
    ],
    { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
  );
  return readFileSync(destPath);
}

function createFixtureBuildDir(
  parentDir: string,
  options: {
    siteId: string;
    variant?: string;
    photoBuffer?: Buffer;
    videoBuffer?: Buffer;
  },
): string {
  const buildDir = mkdtempSync(path.join(parentDir, "build-"));
  const godotDir = path.join(buildDir, "godot");
  const photosDir = path.join(godotDir, "photos");
  const nativeDir = path.join(buildDir, "MirasaAAA");
  const webDir = path.join(buildDir, "web");
  mkdirSync(photosDir, { recursive: true });
  mkdirSync(nativeDir, { recursive: true });
  mkdirSync(webDir, { recursive: true });

  const variant = options.variant ?? "v1";
  const photoBuf =
    options.photoBuffer ??
    buildSyntheticJpeg(1600, 1200, {
      seedByte: variant === "v1" ? 0x11 : 0x22,
    });
  const photoSha = sha256Hex(photoBuf);
  const posterBuf = buildSyntheticJpeg(1280, 720, {
    seedByte: variant === "v1" ? 0x31 : 0x32,
  });
  const ogBuf = buildSyntheticJpeg(1200, 630, {
    seedByte: variant === "v1" ? 0x41 : 0x42,
  });

  writeFileSync(
    path.join(godotDir, "index.html"),
    `<!doctype html><html><body>Mirasa ${variant}</body></html>`,
  );
  writeFileSync(
    path.join(godotDir, "index.js"),
    `console.log("mirasa-${variant}");`,
  );
  writeFileSync(
    path.join(godotDir, "index.wasm"),
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, variant === "v1" ? 0x01 : 0x02]),
  );
  writeFileSync(path.join(godotDir, "index.pck"), `GDPC-${variant}`);
  writeFileSync(
    path.join(godotDir, "blueprint.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  writeFileSync(path.join(photosDir, `${photoSha}.jpg`), photoBuf);
  writeFileSync(path.join(buildDir, "poster.jpg"), posterBuf);
  writeFileSync(path.join(buildDir, "og.jpg"), ogBuf);

  if (options.videoBuffer) {
    const videoDir = path.join(buildDir, "video");
    mkdirSync(videoDir, { recursive: true });
    writeFileSync(path.join(videoDir, "walkthrough-720p.mp4"), options.videoBuffer);
  }

  const unitFrame = {
    site: { id: options.siteId },
    views: [
      { id: "living", label: { vi: "Phòng khách", en: "Living room" } },
      { id: "kitchen", label: { vi: "Bếp", en: "Kitchen" } },
    ],
    photos: [
      {
        src: `photos/${photoSha}.jpg`,
        label: "Living room",
        label_vi: "Phòng khách",
        view: "living",
      },
    ],
  };
  writeFileSync(
    path.join(nativeDir, "unit_frame.json"),
    JSON.stringify(unitFrame, null, 2),
  );
  writeFileSync(
    path.join(webDir, "unit_frame.json"),
    JSON.stringify(unitFrame, null, 2),
  );

  return buildDir;
}

describe("PR3 Slice C4: Ops Fulfilment API & mirasa-ops CLI (Real PG17 + MemoryStorageDriver)", () => {
  let cluster: EphemeralPgCluster;
  let migratePool: Pool;
  let appPool: Pool;
  let opsPool: Pool;
  let authPool: Pool;
  let storage: MemoryStorageDriver;
  let httpServer: http.Server;
  let apiBaseUrl: string;
  let workTmpDir: string;

  const originalEnv = { ...process.env };

  function makePgTokenLookup(): OpsTokenLookup {
    return async (tokenHash) => {
      const res = await opsPool.query<{
        id: string;
        name: string;
        capabilities: string[];
      }>(
        "SELECT id, name, capabilities FROM public.ops_authenticate_token($1)",
        [tokenHash],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        id: String(row.id),
        name: String(row.name),
        capabilities: Array.isArray(row.capabilities)
          ? row.capabilities.map(String)
          : [],
      };
    };
  }

  /** The app's own lookup. The URLs below use the listing ID, so its public key is put in first. */
  async function lookupActiveBundleFromPg(listingId: string, bundleSha: string) {
    const key = await opsPool.query<{ k: string }>("SELECT asset_route_key AS k FROM public.listings WHERE id = $1::uuid", [listingId]);
    const record = key.rows[0] ? await defaultLookupActiveBundle(key.rows[0].k, bundleSha) : null;
    return record && { ...record, routeKey: undefined };
  }

  function runCli(
    args: string[],
    extraEnv: Record<string, string> = {},
  ): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_BIN, ...args], {
        env: {
          ...process.env,
          MIRASA_OPS_API_URL: apiBaseUrl,
          MIRASA_OPS_TOKEN: OP1_TOKEN,
          MIRASA_OPS_INGRESS_SECRET: TEST_INGRESS_SECRET,
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({
          status: code,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      });
    });
  }

  async function createVerifiedAccount(options: {
    email: string;
    listerKind?: "owner" | "broker" | "agency";
    refCode?: string | null;
    ipHash?: Buffer | null;
  }) {
    const authUserId = `ba-${randomUUID()}`;
    await authPool.query(
      `INSERT INTO public.ba_user (id, name, email, email_verified)
       VALUES ($1, $2, $3, true)`,
      [authUserId, "Test Lister", options.email],
    );

    const bootRes = await authPool.query<{ id: string }>(
      `SELECT public.auth_bootstrap_pending_account($1, $2, $3, 'vi', $4, $5, NULL) AS id`,
      [
        authUserId,
        options.email,
        "Test Lister",
        options.refCode ?? null,
        options.ipHash ?? null,
      ],
    );
    const accountId = String(bootRes.rows[0].id);

    if (options.listerKind) {
      await migratePool.query(
        `UPDATE public.accounts SET lister_kind = $2 WHERE id = $1::uuid`,
        [accountId, options.listerKind],
      );
    }

    const signup = await completeAccountSignup(
      {
        accountId,
        verifiedEmail: options.email,
        verifiedVia: "email_otp",
        identityPepper: TEST_IDENTITY_PEPPER,
      },
      { db: authPool },
    );
    if (signup.kind !== "completed") {
      throw new Error(`Unexpected signup result: ${JSON.stringify(signup)}`);
    }

    return {
      accountId,
      referralCode: signup.referralCode,
      referralStatus: signup.referral,
    };
  }

  async function createSubmittedJobFixture(options: {
    accountId: string;
    includeVideo?: boolean;
    slugHint?: string;
    unit?: string;
  }) {
    const draftRes = await appPool.query<{ id: string }>(
      `INSERT INTO public.listing_drafts (account_id, status, payload_json, total_bytes)
       VALUES ($1::uuid, 'open', '{}'::jsonb, 0)
       RETURNING id`,
      [options.accountId],
    );
    const draftId = String(draftRes.rows[0].id);
    const jobId = randomUUID();

    // Put a photo with EXIF + GPS metadata into private storage
    const rawPhoto = buildSyntheticJpeg(1600, 1200, {
      withExifGps: true,
      withXmp: true,
      seedByte: 0x55,
    });
    const photoSha = sha256Hex(rawPhoto);
    const photoAssetId = randomUUID();
    const photoKey = `private/drafts/${draftId}/${photoAssetId}.jpg`;
    await storage.putObject({
      bucket: PRIVATE_BUCKET,
      key: photoKey,
      body: rawPhoto,
      contentType: "image/jpeg",
    });

    await appPool.query(
      `INSERT INTO public.media_assets
        (id, draft_id, account_id, kind, s3_key, declared_mime, detected_mime, size_bytes, sha256, status, completed_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'photo', $4, 'image/jpeg', 'image/jpeg', $5, $6, 'verified', now())`,
      [photoAssetId, draftId, options.accountId, photoKey, rawPhoto.byteLength, photoSha],
    );

    const uploadedAssets: Array<{
      id: string;
      kind: "photo" | "video";
      s3Key: string;
      status: "verified";
      sizeBytes: number;
      sha256: string;
      detectedMime: string;
      createdAt: string;
    }> = [
      {
        id: photoAssetId,
        kind: "photo",
        s3Key: photoKey,
        status: "verified",
        sizeBytes: rawPhoto.byteLength,
        sha256: photoSha,
        detectedMime: "image/jpeg",
        createdAt: "2026-12-21T08:00:00.000Z",
      },
    ];

    if (options.includeVideo) {
      const sampleVideoPath = path.join(workTmpDir, `raw-${randomUUID()}.mp4`);
      const rawVideo = generateSampleVideoWithAudio(sampleVideoPath);
      const videoSha = sha256Hex(rawVideo);
      const videoAssetId = randomUUID();
      const videoKey = `private/drafts/${draftId}/${videoAssetId}.mp4`;
      await storage.putObject({
        bucket: PRIVATE_BUCKET,
        key: videoKey,
        body: rawVideo,
        contentType: "video/mp4",
      });

      await appPool.query(
        `INSERT INTO public.media_assets
          (id, draft_id, account_id, kind, s3_key, declared_mime, detected_mime, size_bytes, sha256, status, completed_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'video', $4, 'video/mp4', 'video/mp4', $5, $6, 'verified', now())`,
        [videoAssetId, draftId, options.accountId, videoKey, rawVideo.byteLength, videoSha],
      );

      uploadedAssets.push({
        id: videoAssetId,
        kind: "video",
        s3Key: videoKey,
        status: "verified",
        sizeBytes: rawVideo.byteLength,
        sha256: videoSha,
        detectedMime: "video/mp4",
        createdAt: "2026-12-21T08:01:00.000Z",
      });
    }

    const unit = options.unit ?? "1615";
    const built = buildFrozenIntakeBundle({
      jobId,
      draftId,
      submittedAt: "2026-12-21T09:00:00+07:00",
      accountId: options.accountId,
      listerKind: "owner",
      payload: {
        site: {
          address: "Vinhomes Ocean Park, Gia Lam, Ha Noi",
          building: "Zurich 3",
          floor: 16,
          unit,
          city: "Ha Noi",
          development: "Vinhomes Ocean Park",
          tower: "ZR3",
        },
        intent: "rent",
        property_type: "ResidentialLease",
        property_sub_type: "Apartment",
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
          bedrooms_total: { state: "confirmed", value: 2 },
          bathrooms_total_integer: { state: "confirmed", value: 2 },
        },
        publication: {
          unit_precision: "floor_band",
          slug_hint: options.slugHint ?? `zr3-c4-${jobId.slice(0, 8)}`,
        },
      },
      uploadedAssets,
    });

    const submitRes = await appPool.query<{
      outcome: string;
      job_id: string;
      revision: number;
    }>(
      `SELECT outcome, job_id, revision
         FROM public.tour_job_submit(
           $1::uuid, $2::uuid, $3, $4::jsonb, $5, true
         )`,
      [
        options.accountId,
        draftId,
        `submit-${draftId}`,
        JSON.stringify(built.bundle),
        built.sha256,
      ],
    );
    expect(submitRes.rows[0]?.outcome).toBe("submitted");

    return {
      jobId: String(submitRes.rows[0].job_id),
      draftId,
      bundle: built.bundle,
      bundleSha256: built.sha256,
      rawPhotoKey: photoKey,
    };
  }

  async function getTourCreditBalance(accountId: string) {
    const res = await opsPool.query<{
      kind: string;
      available: number;
      reserved: number;
      consumed: number;
    }>(
      `SELECT kind, available, reserved, consumed
         FROM public.entitlement_balances_get($1::uuid)
        WHERE kind = 'tour_credit'`,
      [accountId],
    );
    return res.rows[0];
  }

  async function assertZeroEntitlementDrift() {
    const res = await opsPool.query(`SELECT * FROM public.entitlement_drift`);
    expect(res.rows).toEqual([]);
  }

  beforeAll(async () => {
    process.env.OPS_INGRESS_SECRET = TEST_INGRESS_SECRET;
    process.env.IDENTITY_PEPPER = TEST_IDENTITY_PEPPER;

    cluster = await startEphemeralPg17();
    process.env.DATABASE_URL = cluster.appUrl;
    process.env.OPS_DATABASE_URL = cluster.opsUrl;
    workTmpDir = path.join(cluster.rootDir, "work");
    mkdirSync(workTmpDir, { recursive: true, mode: 0o700 });

    migratePool = new Pool({ connectionString: cluster.migrateUrl, max: 4 });
    appPool = new Pool({ connectionString: cluster.appUrl, max: 8 });
    opsPool = new Pool({ connectionString: cluster.opsUrl, max: 8 });
    authPool = new Pool({ connectionString: cluster.authUrl, max: 6 });

    // Seed real hashed ops tokens in PG17
    const allCaps = [
      "ops.queue.read",
      "ops.job.transition",
      "ops.job.pull",
      "ops.job.publish",
      "ops.listing.manage",
      "ops.referral.decide",
      "ops.credit.grant",
    ];
    await migratePool.query(
      `INSERT INTO public.ops_tokens (name, token_hash, capabilities)
       VALUES
         ('op-astra-1', $1, $4),
         ('op-astra-2', $2, $4),
         ('op-readonly', $3, ARRAY['ops.queue.read'])`,
      [
        sha256Buffer(OP1_TOKEN),
        sha256Buffer(OP2_TOKEN),
        sha256Buffer(READONLY_TOKEN),
        allCaps,
      ],
    );

    // Start local HTTP server exposing all C4 Ops API routes + staging-sign + S3 presigned GET/PUT mock
    const port = await getFreePort();
    apiBaseUrl = `http://127.0.0.1:${port}`;
    storage = new MemoryStorageDriver({
      basePresignUrl: `${apiBaseUrl}/_s3`,
    });

    const tokenLookup = makePgTokenLookup();

    const presignGetObject = async ({
      bucket,
      key,
      expiresInSeconds,
    }: {
      bucket: string;
      key: string;
      expiresInSeconds: number;
    }) => {
      const sig = createHash("sha256")
        .update(`${bucket}:${key}:${expiresInSeconds}`)
        .digest("hex")
        .slice(0, 16);
      const encodedKey = key
        .split("/")
        .map((s) => encodeURIComponent(s))
        .join("/");
      return `${apiBaseUrl}/_s3/${encodeURIComponent(bucket)}/${encodedKey}?sig=${sig}&exp=${expiresInSeconds}`;
    };

    httpServer = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url ?? "/", apiBaseUrl);
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const bodyBuf = Buffer.concat(chunks);

        // Local mock S3 PUT/GET endpoints for presigned staging upload & private media pull
        if (reqUrl.pathname.startsWith("/_s3/")) {
          const rest = reqUrl.pathname.slice("/_s3/".length);
          const slashIdx = rest.indexOf("/");
          const bucket = decodeURIComponent(rest.slice(0, slashIdx));
          const key = rest
            .slice(slashIdx + 1)
            .split("/")
            .map((s) => decodeURIComponent(s))
            .join("/");

          if (req.method === "PUT") {
            await storage.putObject({
              bucket,
              key,
              body: bodyBuf,
              contentType:
                String(req.headers["content-type"] || "application/octet-stream"),
            });
            res.writeHead(200, { ETag: `"${sha256Hex(bodyBuf).slice(0, 32)}"` });
            res.end();
            return;
          }

          if (req.method === "GET") {
            const stored = storage.getBuffer(bucket, key);
            if (!stored) {
              res.writeHead(404);
              res.end("Not Found");
              return;
            }
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(stored.byteLength),
            });
            res.end(stored);
            return;
          }
        }

        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(", "));
        }
        const webReq = new Request(reqUrl.toString(), {
          method: req.method,
          headers,
          body:
            req.method !== "GET" && req.method !== "HEAD" && bodyBuf.byteLength > 0
              ? bodyBuf
              : undefined,
        });

        let webRes: Response | null = null;
        const p = reqUrl.pathname;

        if (req.method === "GET" && p === "/api/ops/jobs") {
          webRes = await handleOpsJobsListGet(webReq, {
            lookupToken: tokenLookup,
            pool: opsPool,
          });
        } else if (req.method === "GET" && /^\/api\/ops\/jobs\/[^/]+$/.test(p)) {
          const id = decodeURIComponent(p.split("/")[4]);
          webRes = await handleOpsJobDetailGet(webReq, id, {
            lookupToken: tokenLookup,
            pool: opsPool,
          });
        } else if (
          req.method === "POST" &&
          /^\/api\/ops\/jobs\/[^/]+\/transition$/.test(p)
        ) {
          const id = decodeURIComponent(p.split("/")[4]);
          webRes = await handleOpsJobTransitionPost(webReq, id, {
            lookupToken: tokenLookup,
            pool: opsPool,
          });
        } else if (
          req.method === "POST" &&
          /^\/api\/ops\/jobs\/[^/]+\/pull$/.test(p)
        ) {
          const id = decodeURIComponent(p.split("/")[4]);
          webRes = await handleOpsJobPullPost(webReq, id, {
            lookupToken: tokenLookup,
            pool: opsPool,
            privateBucket: PRIVATE_BUCKET,
            presignGetObject,
          });
        } else if (
          req.method === "POST" &&
          p === "/api/ops/objects/staging-sign"
        ) {
          webRes = await handleStagingSignPost(webReq, {
            lookupToken: tokenLookup,
            storage,
            privateBucket: PRIVATE_BUCKET,
            recordAudit: async () => undefined,
          });
        } else if (
          req.method === "POST" &&
          /^\/api\/ops\/jobs\/[^/]+\/publish$/.test(p)
        ) {
          const id = decodeURIComponent(p.split("/")[4]);
          webRes = await handleOpsJobPublishPost(webReq, id, {
            lookupToken: tokenLookup,
            pool: opsPool,
            storage,
            privateBucket: PRIVATE_BUCKET,
            publicBucket: PUBLIC_BUCKET,
          });
        } else if (
          req.method === "POST" &&
          /^\/api\/ops\/listings\/[^/]+\/rollback$/.test(p)
        ) {
          const slug = decodeURIComponent(p.split("/")[4]);
          webRes = await handleOpsListingRollbackPost(webReq, slug, {
            lookupToken: tokenLookup,
            pool: opsPool,
            storage,
            publicBucket: PUBLIC_BUCKET,
          });
        } else if (
          req.method === "POST" &&
          /^\/api\/ops\/listings\/[^/]+\/unpublish$/.test(p)
        ) {
          const slug = decodeURIComponent(p.split("/")[4]);
          webRes = await handleOpsListingUnpublishPost(webReq, slug, {
            lookupToken: tokenLookup,
            pool: opsPool,
            storage,
            publicBucket: PUBLIC_BUCKET,
          });
        } else if (req.method === "GET" && p === "/api/ops/referrals") {
          webRes = await handleOpsReferralsListGet(webReq, {
            lookupToken: tokenLookup,
            pool: opsPool,
          });
        } else if (
          req.method === "POST" &&
          /^\/api\/ops\/referrals\/[^/]+\/decide$/.test(p)
        ) {
          const refereeId = decodeURIComponent(p.split("/")[4]);
          webRes = await handleOpsReferralDecidePost(webReq, refereeId, {
            lookupToken: tokenLookup,
            pool: opsPool,
          });
        } else if (
          req.method === "POST" &&
          /^\/api\/ops\/accounts\/[^/]+\/grant$/.test(p)
        ) {
          const accountId = decodeURIComponent(p.split("/")[4]);
          webRes = await handleOpsAccountGrantPost(webReq, accountId, {
            lookupToken: tokenLookup,
            pool: opsPool,
          });
        } else if (
          (req.method === "GET" || req.method === "HEAD") &&
          p.startsWith("/api/media/")
        ) {
          const segments = p
            .slice("/api/media/".length)
            .split("/")
            .filter(Boolean);
          webRes = await handleMediaRequest(webReq, segments, {
            lookupActiveBundle: lookupActiveBundleFromPg,
            storage,
            publicBucket: PUBLIC_BUCKET,
          });
        }

        if (!webRes) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }

        const respHeaders: Record<string, string> = {};
        webRes.headers.forEach((value, key) => {
          respHeaders[key] = value;
        });
        res.writeHead(webRes.status, respHeaders);
        const respBuf = Buffer.from(await webRes.arrayBuffer());
        res.end(respBuf);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "internal_error",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(port, "127.0.0.1", () => resolve());
    });
  }, 60_000);

  afterAll(async () => {
    process.env = { ...originalEnv };
    await new Promise<void>((resolve) => {
      if (httpServer) {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      } else {
        resolve();
      }
    });
    await Promise.all([
      closeAllPools(),
      migratePool?.end().catch(() => undefined),
      appPool?.end().catch(() => undefined),
      opsPool?.end().catch(() => undefined),
      authPool?.end().catch(() => undefined),
    ]);
    cluster?.stopAndCleanup();
  });

  it("rejects metadata between JPEG scans, truncation, and bytes after EOI", () => {
    const image = buildSyntheticJpeg(800, 600);
    const marker = Buffer.from([0xff, 0xe1, 0, 8, 69, 120, 105, 102, 0, 0]);
    const body = image.subarray(0, -2);
    expect(inspectJpegBufferMetadata(body).validJpeg).toBe(false);
    expect(inspectJpegBufferMetadata(Buffer.concat([image, marker])).validJpeg).toBe(false);
    expect(inspectJpegBufferMetadata(Buffer.concat([body, marker, image.subarray(-2)])).hasForbiddenMetadata).toBe(true);
  });

  it("enforces dual-gate ops auth (404 without X-Mirasa-Ops-Ingress, 401 bad token, 403 insufficient capability)", async () => {
    const endpoints: Array<{ method: "GET" | "POST"; path: string; body?: unknown }> = [
      { method: "GET", path: "/api/ops/jobs" },
      { method: "GET", path: `/api/ops/jobs/${randomUUID()}` },
      {
        method: "POST",
        path: `/api/ops/jobs/${randomUUID()}/transition`,
        body: { action: "accept", expected_revision: 1 },
      },
      { method: "POST", path: `/api/ops/jobs/${randomUUID()}/pull`, body: {} },
      { method: "POST", path: `/api/ops/jobs/${randomUUID()}/publish`, body: {} },
      {
        method: "POST",
        path: "/api/ops/listings/zr3-test/rollback",
        body: { to_version: 1 },
      },
      {
        method: "POST",
        path: "/api/ops/listings/zr3-test/unpublish",
        body: { reason: "test" },
      },
      { method: "GET", path: "/api/ops/referrals" },
      {
        method: "POST",
        path: `/api/ops/referrals/${randomUUID()}/decide`,
        body: { decision: "approve" },
      },
      {
        method: "POST",
        path: `/api/ops/accounts/${randomUUID()}/grant`,
        body: { kind: "tour_credit", amount: 1, reason: "test" },
      },
    ];

    for (const ep of endpoints) {
      // Missing ingress header -> 404 even with valid bearer token
      const noIngress = await fetch(`${apiBaseUrl}${ep.path}`, {
        method: ep.method,
        headers: {
          Authorization: `Bearer ${OP1_TOKEN}`,
          ...(ep.body ? { "Content-Type": "application/json" } : {}),
        },
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      expect(noIngress.status, `${ep.method} ${ep.path} without ingress`).toBe(404);

      // Valid ingress header + invalid bearer token -> 401
      const badToken = await fetch(`${apiBaseUrl}${ep.path}`, {
        method: ep.method,
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: "Bearer invalid-token",
          ...(ep.body ? { "Content-Type": "application/json" } : {}),
        },
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      expect(badToken.status, `${ep.method} ${ep.path} bad token`).toBe(401);

      // Valid ingress + read-only token on POST mutation -> 403
      if (ep.method === "POST") {
        const forbidden = await fetch(`${apiBaseUrl}${ep.path}`, {
          method: ep.method,
          headers: {
            [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
            Authorization: `Bearer ${READONLY_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(ep.body),
        });
        expect(forbidden.status, `${ep.method} ${ep.path} readonly`).toBe(403);
      }
    }
  });

  it(
    "runs full fulfilment lifecycle: submit -> accept -> pull -> ask -> review -> publish -> /api/media -> republish -> rollback -> unpublish",
    async () => {
      const { accountId } = await createVerifiedAccount({
        email: "c4-lifecycle-owner@example.com",
        listerKind: "owner",
      });
      expect(await getTourCreditBalance(accountId)).toEqual({
        kind: "tour_credit",
        available: 1,
        reserved: 0,
        consumed: 0,
      });

      // Names the building and unit, as an owner might; it must not become the public URL.
      const slugHint = "zr3-1615-full-life";
      const { jobId } = await createSubmittedJobFixture({
        accountId,
        includeVideo: true,
        slugHint,
        unit: "1615",
      });

      // Credit is now held
      expect(await getTourCreditBalance(accountId)).toEqual({
        kind: "tour_credit",
        available: 0,
        reserved: 1,
        consumed: 0,
      });

      // 1. CLI `queue --state submitted`
      const queueRes = await runCli(["queue", "--state", "submitted", "--json"]);
      expect(queueRes.status, queueRes.stderr).toBe(0);
      const queueJson = JSON.parse(queueRes.stdout);
      expect(queueJson.ok).toBe(true);
      expect(queueJson.jobs.some((j: { id: string }) => j.id === jobId)).toBe(true);
      expect(queueJson.attention).toMatchObject({
        jobs_waiting_over_24h: expect.any(Number),
        held_referrals: expect.any(Number),
        unanswered_questions_over_72h: expect.any(Number),
        dead_outbox: expect.any(Number),
        entitlement_drift: 0,
      });

      // 2. CLI `show <jobId>`
      const showRes = await runCli(["show", jobId, "--json"]);
      expect(showRes.status, showRes.stderr).toBe(0);
      const showJson = JSON.parse(showRes.stdout);
      expect(showJson.job.status).toBe("submitted");
      expect(showJson.media_inventory).toHaveLength(2);
      expect(showJson.events).toHaveLength(1);
      expect(showJson.referral_history).toBeDefined();

      // 3. CLI `accept <jobId>` as op-astra-1
      const acceptRes = await runCli(["accept", jobId, "--json"]);
      expect(acceptRes.status, acceptRes.stderr).toBe(0);
      const acceptJson = JSON.parse(acceptRes.stdout);
      expect(acceptJson).toMatchObject({
        ok: true,
        from_status: "submitted",
        to_status: "accepted",
        revision: 2,
        operator: "op-astra-1",
      });

      // 4. Concurrent second operator attempting pull MUST be rejected (409 operator_conflict)
      const secondOpPull = await fetch(`${apiBaseUrl}/api/ops/jobs/${jobId}/pull`, {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${OP2_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(secondOpPull.status).toBe(409);
      const secondOpBody = await secondOpPull.json();
      expect(secondOpBody.error).toBe("operator_conflict");

      // 5. CLI `pull <jobId> --dir <tmp>` as op-astra-1
      const pullBaseDir = path.join(workTmpDir, "jobs-pull");
      const pullRes = await runCli(["pull", jobId, "--dir", pullBaseDir, "--json"]);
      expect(pullRes.status, pullRes.stderr).toBe(0);
      const pullJson = JSON.parse(pullRes.stdout);
      expect(pullJson).toMatchObject({
        ok: true,
        job_id: jobId,
        status: "in_progress",
        revision: 3,
        operator: "op-astra-1",
        resumed: false,
      });

      // Owner-only 0700 job directory, listing.json, SHA256SUMS, verified digests
      expect(statSync(pullJson.jobDir).mode & 0o777).toBe(0o700);
      expect(existsSync(pullJson.listingPath)).toBe(true);
      expect(existsSync(pullJson.sumsPath)).toBe(true);
      const sumsText = readFileSync(pullJson.sumsPath, "utf8");
      expect(sumsText).toContain("listing.json");
      expect(sumsText).toContain("media/photo-01-");
      expect(sumsText).toContain("media/video-01-");

      // Sanitized public photo has ZERO EXIF/GPS/XMP metadata
      expect(pullJson.sanitized.photoCount).toBe(1);
      const cleanPhotoPath = path.join(
        pullJson.mediaPublicDir,
        pullJson.sanitized.photos[0].output,
      );
      const cleanPhotoBuf = readFileSync(cleanPhotoPath);
      const photoInspection = inspectJpegBufferMetadata(cleanPhotoBuf);
      expect(photoInspection.validJpeg).toBe(true);
      expect(photoInspection.hasForbiddenMetadata).toBe(false);

      // Sanitized public video is audio-free H.264 +faststart
      expect(pullJson.sanitized.videoCount).toBe(1);
      const cleanVideoPath = path.join(
        pullJson.mediaPublicDir,
        pullJson.sanitized.videos[0].output,
      );
      const ffprobeJson = JSON.parse(
        execFileSync(
          "ffprobe",
          [
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_streams",
            cleanVideoPath,
          ],
          { encoding: "utf8" },
        ),
      ) as { streams: Array<{ codec_type: string; codec_name: string }> };
      expect(ffprobeJson.streams.some((s) => s.codec_type === "audio")).toBe(false);
      expect(ffprobeJson.streams.some((s) => s.codec_name === "h264")).toBe(true);

      // pipeline/intake.py ran locally and omitted exact unit from plan_query
      expect(pullJson.intake).toMatchObject({
        step: "lookup_plan",
        missing: [],
        conflicts: [],
      });
      expect(String(pullJson.intake.plan_query)).not.toContain("1615");
      expect(
        pullJson.nextCommands.some((c: string) => c.includes("pipeline/extract.py")),
      ).toBe(true);

      // Audit log for ops.job.pull MUST NOT contain any signed download URL
      const pullAuditRes = await opsPool.query<{ detail: unknown }>(
        `SELECT detail FROM public.audit_events
          WHERE action = 'ops.job.pull' AND subject_id = $1`,
        [jobId],
      );
      expect(pullAuditRes.rows).toHaveLength(1);
      expect(JSON.stringify(pullAuditRes.rows[0].detail)).not.toContain("sig=");
      expect(JSON.stringify(pullAuditRes.rows[0].detail)).not.toContain("_s3");

      // Second operator still rejected after in_progress
      const secondOpAgain = await fetch(`${apiBaseUrl}/api/ops/jobs/${jobId}/pull`, {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${OP2_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(secondOpAgain.status).toBe(409);

      // Same operator can resume pull cleanly
      const sameOpResume = await fetch(`${apiBaseUrl}/api/ops/jobs/${jobId}/pull`, {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${OP1_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(sameOpResume.status).toBe(200);
      const resumeBody = await sameOpResume.json();
      expect(resumeBody.resumed).toBe(true);

      // 6. CLI `ask` -> `needs_info`, account replies -> `in_progress`, CLI `review` -> `review`
      const askRes = await runCli([
        "ask",
        jobId,
        "--question",
        "Please confirm balcony orientation.",
        "--json",
      ]);
      expect(askRes.status, askRes.stderr).toBe(0);
      expect(JSON.parse(askRes.stdout)).toMatchObject({
        from_status: "in_progress",
        to_status: "needs_info",
        revision: 4,
      });

      // Lister answers (needs_info -> in_progress, rev 5)
      await opsPool.query(
        `SELECT * FROM public.tour_job_transition($1::uuid, 4, 'in_progress', 'account', $2, 'South-East balcony')`,
        [jobId, accountId],
      );

      const reviewRes = await runCli(["review", jobId, "--json"]);
      expect(reviewRes.status, reviewRes.stderr).toBe(0);
      expect(JSON.parse(reviewRes.stdout)).toMatchObject({
        from_status: "in_progress",
        to_status: "review",
        revision: 6,
      });

      // 7. Build fixture export v1 using the sanitized photo + sanitized video
      const buildV1Dir = createFixtureBuildDir(workTmpDir, {
        siteId: "vn-hn-vop-zr3-c4",
        variant: "v1",
        photoBuffer: cleanPhotoBuf,
        videoBuffer: readFileSync(cleanVideoPath),
      });
      const factsPath = path.join(workTmpDir, "trace-facts.json");
      writeFileSync(
        factsPath,
        JSON.stringify({
          living_area: {
            state: "confirmed",
            value: 74.6,
            provenance: "verified_plan",
            display_vi: "74,6 m²",
            display_en: "74.6 m²",
          },
          // Attempt to override owner list_price MUST be ignored by publish handler!
          list_price: {
            state: "confirmed",
            value: 99_000_000,
            provenance: "operator",
          },
        }),
      );

      // Dry run first -> zero DB mutation
      const dryRunRes = await runCli([
        "publish",
        jobId,
        buildV1Dir,
        "--plan",
        "verified",
        "--plan-title",
        "Published ZR3 sheet",
        "--plan-checked-at",
        "2026-12-21",
        "--facts",
        factsPath,
        "--dry-run",
        "--json",
      ]);
      expect(dryRunRes.status, dryRunRes.stderr).toBe(0);
      expect(JSON.parse(dryRunRes.stdout)).toMatchObject({
        ok: true,
        dryRun: true,
        job_id: jobId,
        plan_status: "verified",
        facts_loaded: true,
      });

      // Live publish v1 via CLI
      const pubV1Res = await runCli([
        "publish",
        jobId,
        buildV1Dir,
        "--slug",
        slugHint,
        "--title",
        "Zurich 3 · 2PN (C4)",
        "--plan",
        "verified",
        "--plan-title",
        "Published ZR3 sheet",
        "--plan-checked-at",
        "2026-12-21",
        "--facts",
        factsPath,
        "--json",
      ]);
      expect(pubV1Res.status, pubV1Res.stderr).toBe(0);
      const pubV1 = JSON.parse(pubV1Res.stdout);
      expect(pubV1).toMatchObject({
        ok: true,
        dryRun: false,
        idempotent: false,
        job_id: jobId,
        bundle_version: 1,
        dossier_version: 1,
        revision: 7,
        credit_settled: true,
      });
      const slug: string = pubV1.slug;
      expect(slug).toMatch(GENERATED_SLUG_RE);
      expect(slug).not.toMatch(/1615|zr3|full-life/);
      const listingId: string = pubV1.listing_id;
      const bundleShaV1: string = pubV1.bundle_sha256;
      // The twin is stored under the home, which has its own ID on a new publication.
      const tourPrefix: string = pubV1.storage_prefix.replace(/[0-9a-f]{64}\/$/, "");
      expect(tourPrefix).toMatch(/^public\/tours\/[0-9a-f-]{36}\/$/);
      expect(tourPrefix).not.toContain(listingId);

      // Owner fact list_price preserved (15_000_000, NOT overridden by 99_000_000), trace living_area added
      const factsCheck = await opsPool.query<{
        field_key: string;
        value: unknown;
        provenance: string;
      }>(
        `SELECT field_key, value, provenance
           FROM public.listing_facts
          WHERE listing_id = $1::uuid AND superseded_at IS NULL
         UNION ALL
         SELECT f.field_key, f.value, f.provenance
           FROM public.property_facts f JOIN public.listings l ON l.property_id = f.property_id
          WHERE l.id = $1::uuid AND f.superseded_at IS NULL
          ORDER BY field_key`,
        [listingId],
      );
      const factsByKey = new Map(factsCheck.rows.map((r) => [r.field_key, r]));
      expect(factsByKey.get("list_price")?.value).toBe(15_000_000);
      expect(factsByKey.get("list_price")?.provenance).toBe("owner_intake");
      expect(factsByKey.get("living_area")?.value).toBe(74.6);
      expect(factsByKey.get("living_area")?.provenance).toBe("verified_plan");

      // Credit consumed ONCE and entitlement_drift is empty!
      expect(await getTourCreditBalance(accountId)).toEqual({
        kind: "tour_credit",
        available: 0,
        reserved: 0,
        consumed: 1,
      });
      await assertZeroEntitlementDrift();

      // Active bundle v1 is live via gated `/api/media`
      const wasmV1Res = await fetch(
        `${apiBaseUrl}/api/media/tours/${listingId}/${bundleShaV1}/godot/index.wasm`,
      );
      expect(wasmV1Res.status).toBe(200);
      expect(wasmV1Res.headers.get("content-type")).toBe("application/wasm");

      // 8. Republish v2 on already-published job creates bundle v2 and leaves ledger UNTOUCHED!
      const buildV2Dir = createFixtureBuildDir(workTmpDir, {
        siteId: "vn-hn-vop-zr3-c4",
        variant: "v2",
      });
      const pubV2Res = await runCli([
        "publish",
        jobId,
        buildV2Dir,
        "--plan",
        "verified",
        "--plan-title",
        "Published ZR3 sheet",
        "--plan-checked-at",
        "2026-12-21",
        "--json",
      ]);
      expect(pubV2Res.status, pubV2Res.stderr).toBe(0);
      const pubV2 = JSON.parse(pubV2Res.stdout);
      expect(pubV2).toMatchObject({
        ok: true,
        idempotent: false,
        listing_id: listingId,
        slug,
        bundle_version: 2,
        dossier_version: 2,
        revision: 8,
        credit_settled: false,
      });
      const bundleShaV2: string = pubV2.bundle_sha256;
      expect(bundleShaV2).not.toBe(bundleShaV1);

      // Ledger STILL consumed=1, drift empty
      expect(await getTourCreditBalance(accountId)).toEqual({
        kind: "tour_credit",
        available: 0,
        reserved: 0,
        consumed: 1,
      });
      await assertZeroEntitlementDrift();

      // `/api/media` now serves v2 (200) and blocks v1 (404)
      expect(
        (
          await fetch(
            `${apiBaseUrl}/api/media/tours/${listingId}/${bundleShaV2}/godot/index.wasm`,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(
            `${apiBaseUrl}/api/media/tours/${listingId}/${bundleShaV1}/godot/index.wasm`,
          )
        ).status,
      ).toBe(404);

      // 9. Rollback switches active pointer cleanly back to bundle v1 without touching credits
      const rollbackRes = await runCli([
        "rollback",
        slug,
        "--to",
        "1",
        "--expected-current-version",
        "2",
        "--reason",
        "Revert v2 lighting regression",
        "--json",
      ]);
      expect(rollbackRes.status, rollbackRes.stderr).toBe(0);
      const rollbackJson = JSON.parse(rollbackRes.stdout);
      expect(rollbackJson).toMatchObject({
        ok: true,
        slug,
        bundle_version: 1,
        bundle_sha256: bundleShaV1,
        dossier_version: 3,
      });

      // `/api/media` now serves v1 (200) and returns 404 for v2
      expect(
        (
          await fetch(
            `${apiBaseUrl}/api/media/tours/${listingId}/${bundleShaV1}/godot/index.wasm`,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(
            `${apiBaseUrl}/api/media/tours/${listingId}/${bundleShaV2}/godot/index.wasm`,
          )
        ).status,
      ).toBe(404);

      // Real role boundaries: public page, capture, owner delivery, stale reply and promotion.
      const page = await loadPublishedListing(slug, postgresListingSource);
      expect(page?.dossier.calc.move_in_total?.value).toBe(60_000_000);
      expect(page?.dossier.fields.living_area).toMatchObject({ display: { en: "74.6 m²" } });
      const leadRes = await handleLeadsPost(new Request("http://localhost/api/leads", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug, name: "Test", phone: "0912345678", intent: "offer",
          consent_accepted: true, turnstile_token: "stub" }),
      }), {
        turnstileVerifier: async () => ({ ok: true, mode: "verified" }),
        rateLimitExecutor: createInMemoryRateLimitExecutor(), rateLimitSecret: TEST_IDENTITY_PEPPER,
      });
      expect(leadRes.status).toBe(200);
      const questions = createPgQuestionStore();
      const question = { listingSlug: slug, questionText: "Management fee?", explicitFieldKey: "management_fee_vnd",
        locale: "en" as const, sessionToken: null, visitorId: randomUUID(), conversationId: null,
        notifyEmail: null, notifyConsentedAt: null, noticeVersion: null, noticeDigest: null, now: new Date() };
      expect(await questions.createOrJoinQuestion(question)).toMatchObject({ created: true });
      expect(await questions.createOrJoinQuestion(question)).toMatchObject({ created: false });
      const now = new Date(Date.now() + 1000);
      const outbox = createPgOutboxStore();
      const claimId = randomUUID();
      const rows = await outbox.claimDue({ now, limit: 50, claimId, leaseUntil: new Date(+now + 60_000) });
      const resolveNotice = async (template: string) => {
        const row = rows.find(r => r.template === template)!;
        const resolved = await createPgNotificationContextResolver().resolve(row);
        if (!resolved.ok) throw new Error(resolved.reason);
        expect(await outbox.markSent({ id: row.id, claimId, channel: "email", now })).toBe(true);
        return new URL(resolved.context.ctaUrl!).pathname.split("/").at(-1)!;
      };
      const leadId = await resolveNotice("owner_new_lead");
      const superPool = new Pool({ connectionString: cluster.superUrl, max: 1 });
      const sessionToken = await seedSession(superPool, accountId).finally(() => superPool.end());
      expect(await loadOwnerLead(leadId, sessionToken)).toMatchObject({ intent: "offer" });
      expect(await loadOwnerLead(leadId, randomUUID())).toBeNull();
      const rawToken = await resolveNotice("owner_first_question");
      expect(JSON.stringify(rows)).not.toContain(rawToken);
      expect(await questions.getReplyView(sessionToken, rawToken)).toMatchObject({ status: "open", canPublish: true });
      expect(await questions.getReplyView(randomUUID(), rawToken)).toBeNull();
      const reply = { sessionToken, rawToken, answerText: "100000", promote: true, factValue: 100000, expectedDossierVersion: 3 };
      expect(await answerByLink(questions, { ...reply, expectedDossierVersion: 2 })).toMatchObject({ status: 409 });
      expect(await answerByLink(questions, { ...reply, answerText: "1615" }))
        .toMatchObject({ status: 400, error: "private_answer_content" });
      expect(await answerByLink(questions, reply)).toMatchObject({ ok: true, dossierVersion: 4 });
      expect(await questions.getReplyView(sessionToken, rawToken)).toMatchObject({ status: "published" });
      expect((await loadPublishedListing(slug, postgresListingSource))?.dossier.fields.management_fee_vnd)
        .toMatchObject({ provenance: "owner_qa_reply", value: 100000 });

      // 10. Unpublish immediately disables delivery (404) and blocks rollback, but keeps the twin
      const unpubRes = await runCli([
        "unpublish",
        slug,
        "--reason",
        "Owner requested immediate takedown",
        "--json",
      ]);
      expect(unpubRes.status, unpubRes.stderr).toBe(0);
      const unpubJson = JSON.parse(unpubRes.stdout);
      expect(unpubJson).toMatchObject({
        ok: true,
        slug,
        status: "archived",
        purge_queued: false,
        purged_objects: 0,
      });
      expect(unpubJson.withdrawn_bundle_ids).toEqual([]);

      // Public delivery immediately returns 404 for both v1 and v2
      expect(
        (
          await fetch(
            `${apiBaseUrl}/api/media/tours/${listingId}/${bundleShaV1}/godot/index.wasm`,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await fetch(
            `${apiBaseUrl}/api/media/tours/${listingId}/${bundleShaV2}/godot/index.wasm`,
          )
        ).status,
      ).toBe(404);

      expect(storage.listKeys(PUBLIC_BUCKET, tourPrefix).length).toBeGreaterThan(0);

      // Taking the home down is a separate, explicit request. It purges the objects.
      const withdrawRes = await fetch(`${apiBaseUrl}/api/ops/listings/${slug}/unpublish`, {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${OP1_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ reason: "Owner withdrew the home", withdraw_property: true }),
      });
      expect(withdrawRes.status).toBe(200);
      const withdrawJson = await withdrawRes.json();
      expect(withdrawJson).toMatchObject({ ok: true, purge_queued: true, purge_errors: [] });
      expect(withdrawJson.withdrawn_bundle_ids).toHaveLength(2);
      expect(withdrawJson.purged_objects).toBeGreaterThan(0);
      expect(storage.listKeys(PUBLIC_BUCKET, tourPrefix)).toEqual([]);

      // Purge task queued in notification_outbox & audit recorded
      const purgeOutboxRes = await opsPool.query<{ template: string }>(
        `SELECT template FROM public.notification_outbox
          WHERE dedupe_key = $1`,
        [withdrawJson.purge_dedupe_key],
      );
      expect(purgeOutboxRes.rows).toEqual([{ template: "ops_property_object_purge" }]);

      const leftover = `${tourPrefix}${bundleShaV1}/godot/index.wasm`;
      await storage.putObject({ bucket: PUBLIC_BUCKET, key: leftover, body: Buffer.from("leftover"), contentType: "application/wasm" });
      process.env.S3_BUCKET_PUBLIC = PUBLIC_BUCKET;
      await processOutboxBatch({ store: outbox, storage, resolver: createPgNotificationContextResolver(),
        notifyPort: createNotifyPort({ store: outbox, channels: [] }) });
      expect(storage.listKeys(PUBLIC_BUCKET, tourPrefix)).toEqual([]);

      // Rollback after unpublish MUST be blocked (409 listing_withdrawn)
      const blockedRollback1 = await fetch(
        `${apiBaseUrl}/api/ops/listings/${slug}/rollback`,
        {
          method: "POST",
          headers: {
            [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
            Authorization: `Bearer ${OP1_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ to_version: 1 }),
        },
      );
      expect(blockedRollback1.status).toBe(409);
      expect((await blockedRollback1.json()).error).toBe("listing_withdrawn");

      // Even if listing status were manually flipped back to published, rollback to withdrawn bundle v1 MUST still fail with bundle_withdrawn!
      await migratePool.query(
        `UPDATE public.listings SET status = 'published' WHERE id = $1::uuid`,
        [listingId],
      );
      const blockedRollback2 = await fetch(
        `${apiBaseUrl}/api/ops/listings/${slug}/rollback`,
        {
          method: "POST",
          headers: {
            [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
            Authorization: `Bearer ${OP1_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ to_version: 1 }),
        },
      );
      expect(blockedRollback2.status).toBe(409);
      expect((await blockedRollback2.json()).error).toBe("bundle_withdrawn");

      await assertZeroEntitlementDrift();
    },
    60_000,
  );

  it("reject releases held tour_credit back to available and leaves entitlement_drift empty", async () => {
    const { accountId } = await createVerifiedAccount({
      email: "c4-reject-owner@example.com",
      listerKind: "broker",
    });
    const { jobId } = await createSubmittedJobFixture({
      accountId,
      includeVideo: false,
      unit: "1208",
    });

    expect(await getTourCreditBalance(accountId)).toEqual({
      kind: "tour_credit",
      available: 0,
      reserved: 1,
      consumed: 0,
    });

    const acceptRes = await runCli(["accept", jobId, "--json"]);
    expect(acceptRes.status, acceptRes.stderr).toBe(0);

    const rejectRes = await runCli([
      "reject",
      jobId,
      "--reason",
      "Walkthrough missing kitchen and bathrooms",
      "--json",
    ]);
    expect(rejectRes.status, rejectRes.stderr).toBe(0);
    const rejectJson = JSON.parse(rejectRes.stdout);
    expect(rejectJson).toMatchObject({
      ok: true,
      from_status: "accepted",
      to_status: "rejected",
      hold_released: true,
    });

    // Credit returned cleanly to available
    expect(await getTourCreditBalance(accountId)).toEqual({
      kind: "tour_credit",
      available: 1,
      reserved: 0,
      consumed: 0,
    });
    await assertZeroEntitlementDrift();
  });

  it("handles held referrals (list, approve, reject) and bounded operator grants with idempotency", async () => {
    const sharedIpHash = sha256Buffer("198.51.100.42");
    const referrer = await createVerifiedAccount({
      email: "c4-referrer@example.com",
      listerKind: "broker",
      ipHash: sharedIpHash,
    });
    expect(referrer.referralCode).toBeTruthy();

    // Two referees sharing referrer's IP hash automatically land in `held_review`
    const ref1 = await createVerifiedAccount({
      email: "c4-referee-1@example.com",
      refCode: referrer.referralCode,
      ipHash: sharedIpHash,
    });
    const ref2 = await createVerifiedAccount({
      email: "c4-referee-2@example.com",
      refCode: referrer.referralCode,
      ipHash: sharedIpHash,
    });
    expect(ref1.referralStatus).toBe("held_review");
    expect(ref2.referralStatus).toBe("held_review");

    // CLI `referrals --held` lists both held referrals
    const listRes = await runCli(["referrals", "--held", "--json"]);
    expect(listRes.status, listRes.stderr).toBe(0);
    const listJson = JSON.parse(listRes.stdout);
    expect(listJson.held_count).toBeGreaterThanOrEqual(2);
    const ids = listJson.referrals.map((r: { referee_id: string }) => r.referee_id);
    expect(ids).toContain(ref1.accountId);
    expect(ids).toContain(ref2.accountId);

    // Approve referee 1 -> referrer earns +1 tour_credit (1 -> 2)
    const approveRes = await runCli([
      "referral",
      "approve",
      ref1.accountId,
      "--note",
      "Confirmed separate agency office",
      "--json",
    ]);
    expect(approveRes.status, approveRes.stderr).toBe(0);
    expect(JSON.parse(approveRes.stdout)).toMatchObject({
      ok: true,
      status: "rewarded",
      referrer_id: referrer.accountId,
      source: "executed",
    });
    expect((await getTourCreditBalance(referrer.accountId)).available).toBe(2);

    // Reject referee 2 -> referrer balance stays 2
    const rejectRes = await runCli([
      "referral",
      "reject",
      ref2.accountId,
      "--note",
      "Same device/household test signup",
      "--json",
    ]);
    expect(rejectRes.status, rejectRes.stderr).toBe(0);
    expect(JSON.parse(rejectRes.stdout)).toMatchObject({
      ok: true,
      status: "rejected",
      referrer_id: referrer.accountId,
    });
    expect((await getTourCreditBalance(referrer.accountId)).available).toBe(2);

    // Bounded operator grant via CLI (`operator:<requestId>` key)
    const grantReqId = `c4-bonus-${randomUUID().slice(0, 12)}`;
    const grantRes = await runCli([
      "grant",
      referrer.accountId,
      "tour_credit",
      "2",
      "--reason",
      "Closed-beta concierge goodwill",
      "--request-id",
      grantReqId,
      "--json",
    ]);
    expect(grantRes.status, grantRes.stderr).toBe(0);
    expect(JSON.parse(grantRes.stdout)).toMatchObject({
      ok: true,
      ledger_key: `operator:${grantReqId}`,
      source: "executed",
      amount: 2,
      available: 4,
    });

    // Replay same request_id is idempotent and does NOT double-grant
    const replayGrantRes = await runCli([
      "grant",
      referrer.accountId,
      "tour_credit",
      "2",
      "--reason",
      "Closed-beta concierge goodwill",
      "--request-id",
      grantReqId,
      "--json",
    ]);
    expect(replayGrantRes.status, replayGrantRes.stderr).toBe(0);
    expect(JSON.parse(replayGrantRes.stdout)).toMatchObject({
      ok: true,
      source: "replayed",
      available: 4,
    });

    // Out-of-bounds grant (> app_config.operator_adjust_max_tour_credits = 5) is rejected (400)
    const overCapRes = await fetch(
      `${apiBaseUrl}/api/ops/accounts/${referrer.accountId}/grant`,
      {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${OP1_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          kind: "tour_credit",
          amount: 99,
          reason: "Too large",
        }),
      },
    );
    expect(overCapRes.status).toBe(400);
    expect((await overCapRes.json()).error).toBe("amount_out_of_bounds");

    await assertZeroEntitlementDrift();
  });

  it("aborts publish on EXIF-contaminated staged photo (422) and aborts pull on corrupted media digest", async () => {
    const { accountId } = await createVerifiedAccount({
      email: "c4-hygiene-owner@example.com",
      listerKind: "owner",
    });
    const { jobId, rawPhotoKey } = await createSubmittedJobFixture({
      accountId,
      includeVideo: false,
      unit: "0804",
    });

    // Accept job
    expect((await runCli(["accept", jobId, "--json"])).status).toBe(0);

    // Corrupt private media bytes in storage -> pull MUST abort & clean up job directory!
    const origBuf = storage.getBuffer(PRIVATE_BUCKET, rawPhotoKey)!;
    await storage.putObject({
      bucket: PRIVATE_BUCKET,
      key: rawPhotoKey,
      body: Buffer.concat([origBuf.subarray(0, origBuf.byteLength - 1), Buffer.from([0xaa])]),
      contentType: "image/jpeg",
    });

    const corruptPullBase = path.join(workTmpDir, "corrupt-pull");
    const corruptPullRes = await runCli([
      "pull",
      jobId,
      "--dir",
      corruptPullBase,
      "--json",
    ]);
    expect(corruptPullRes.status).not.toBe(0);
    expect(corruptPullRes.stderr).toContain("SHA-256 digest mismatch");
    expect(existsSync(path.join(corruptPullBase, jobId))).toBe(false);

    // Move job to review, stage a bundle with EXIF photo directly, and verify publish rejects 422!
    await opsPool.query(
      `SELECT * FROM public.tour_job_transition($1::uuid, 3, 'review', 'operator', 'op-astra-1', 'ready')`,
      [jobId],
    );

    const dirtyPhoto = buildSyntheticJpeg(1600, 1200, { withExifGps: true });
    const dirtySha = sha256Hex(dirtyPhoto);
    const poster = buildSyntheticJpeg(1280, 720);
    const og = buildSyntheticJpeg(1200, 630);
    const html = Buffer.from("<!doctype html><html></html>");
    const js = Buffer.from("console.log(1);");
    const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const pck = Buffer.from("GDPC");
    const bp = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const photoPath = `godot/photos/${dirtySha}.jpg`;

    const fileBuffers = new Map<string, Buffer>([
      ["godot/index.html", html],
      ["godot/index.js", js],
      ["godot/index.wasm", wasm],
      ["godot/index.pck", pck],
      ["godot/blueprint.png", bp],
      [photoPath, dirtyPhoto],
      ["poster.jpg", poster],
      ["og.jpg", og],
    ]);
    const files = [...fileBuffers.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, b]) => ({
        path: p,
        bytes: b.byteLength,
        sha256: sha256Hex(b),
        content_type: contentTypeForAssetPath(p),
      }));

    const manifest = {
      schema: "mirasa.tour-bundle/1",
      listing_key: jobId,
      site_id: "vn-hn-vop-zr3-dirty",
      engine: { name: "godot", version: "4.7.2" },
      bridge_protocol: "mirasa.tour/1",
      source_commit: "f39da98",
      created_at: "2026-12-21T09:00:00+07:00",
      initial_bytes:
        html.byteLength + js.byteLength + wasm.byteLength + pck.byteLength + bp.byteLength,
      plan: { status: "estimated", source: null },
      views: [{ id: "living", index: 0, label: { vi: "Phòng khách", en: "Living" } }],
      photos: [
        {
          id: dirtySha,
          order: 1,
          path: photoPath,
          sha256: dirtySha,
          bytes: dirtyPhoto.byteLength,
          width: 1600,
          height: 1200,
          label: { vi: "Phòng khách", en: "Living" },
          view_id: "living",
          sanitized: true,
          exif_stripped: true,
        },
      ],
      poster: {
        path: "poster.jpg",
        sha256: sha256Hex(poster),
        bytes: poster.byteLength,
        width: 1280,
        height: 720,
      },
      og_image: {
        path: "og.jpg",
        sha256: sha256Hex(og),
        bytes: og.byteLength,
        width: 1200,
        height: 630,
      },
      files,
    };

    const stagingPrefix = `staging/dirty-${randomUUID().slice(0, 8)}/`;
    for (const [p, b] of fileBuffers.entries()) {
      await storage.putObject({
        bucket: PRIVATE_BUCKET,
        key: `${stagingPrefix}${p}`,
        body: b,
        contentType: contentTypeForAssetPath(p),
      });
    }
    await storage.putObject({
      bucket: PRIVATE_BUCKET,
      key: `${stagingPrefix}bundle.json`,
      body: Buffer.from(canonicalizeJson(manifest), "utf8"),
      contentType: "application/json; charset=utf-8",
    });

    const dirtyPublishRes = await fetch(
      `${apiBaseUrl}/api/ops/jobs/${jobId}/publish`,
      {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${OP1_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          expected_revision: 4,
          staging_prefix: stagingPrefix,
          manifest,
        }),
      },
    );
    expect(dirtyPublishRes.status).toBe(422);
    expect((await dirtyPublishRes.json()).error).toBe(
      "staged_photo_metadata_violation",
    );
  });
});
