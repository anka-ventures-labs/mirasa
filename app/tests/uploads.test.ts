import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleDraftAssetsGet } from "@/app/api/uploads/draft/[draftId]/handler";
import { handleMultipartAbortPost } from "@/app/api/uploads/multipart/abort/handler";
import { handleMultipartCompletePost } from "@/app/api/uploads/multipart/complete/handler";
import { handleMultipartCreatePost } from "@/app/api/uploads/multipart/create/handler";
import { handleMultipartSignPartPost } from "@/app/api/uploads/multipart/sign-part/handler";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import {
  MemoryStorageDriver,
  S3StorageDriver,
  type CompleteMultipartUploadInput,
  type GetObjectStreamInput,
  type HeadObjectInput,
  type StoragePort,
} from "@/lib/storage";
import {
  createDiskGuard,
  createInMemoryUploadStore,
  createPgUploadStore,
  DEFAULT_DISK_SAFETY_FLOOR_BYTES,
  DEFAULT_UPLOAD_LIMITS,
  sniffMagicBytes,
  validateUploadedMagicBytes,
  type UploadRouteOptions,
} from "@/lib/uploads";
import { loadMigrationFiles, runMigrations } from "../scripts/migrate.mjs";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const PRIVATE_BUCKET = "mirasa-private";
const APP_ORIGIN = "https://mirasa.atumplatform.com";

// ---------------------------------------------------------------------------
// Sample binary headers (<= 64 bytes) for allowed & hostile file types
// ---------------------------------------------------------------------------
function makeJpegBytes(totalBytes = 192): Buffer {
  const buf = Buffer.alloc(totalBytes, 0x2a);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf.write("JFIF\0", 6, "latin1");
  return buf;
}

function makePngBytes(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
  ]);
}

function makeWebpBytes(): Buffer {
  const buf = Buffer.alloc(24);
  buf.write("RIFF", 0, "latin1");
  buf.writeUInt32LE(16, 4);
  buf.write("WEBP", 8, "latin1");
  buf.write("VP8 ", 12, "latin1");
  return buf;
}

function makeIsoBmffBytes(majorBrand: string, compatBrands: string[] = []): Buffer {
  const boxSize = 16 + compatBrands.length * 4;
  const buf = Buffer.alloc(Math.max(boxSize, 32));
  buf.writeUInt32BE(boxSize, 0);
  buf.write("ftyp", 4, "latin1");
  buf.write(majorBrand.padEnd(4, " ").slice(0, 4), 8, "latin1");
  buf.writeUInt32BE(0, 12);
  compatBrands.forEach((brand, idx) => {
    buf.write(brand.padEnd(4, " ").slice(0, 4), 16 + idx * 4, "latin1");
  });
  return buf;
}

function makeWebmBytes(): Buffer {
  const buf = Buffer.alloc(40, 0x00);
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  buf.write("webm", 24, "latin1");
  return buf;
}

function makePdfBytes(): Buffer {
  return Buffer.from("%PDF-1.7\n%Mirasa floor plan fixture\n", "latin1");
}

function makeDwgBytes(): Buffer {
  return Buffer.from("AC1032\x00\x00\x00\x00\x00\x00\x00\x00", "latin1");
}

function makeBinaryDxfBytes(): Buffer {
  return Buffer.concat([
    Buffer.from("AutoCAD Binary DXF", "latin1"),
    Buffer.from([0x0d, 0x0a, 0x1a, 0x00, 0x00, 0x00]),
  ]);
}

function makeAsciiDxfBytes(): Buffer {
  return Buffer.from("  0\r\nSECTION\r\n  2\r\nHEADER\r\n", "latin1");
}

function postJson(
  url: string,
  body: unknown,
  origin = APP_ORIGIN,
): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify(body),
  });
}

function createPermissiveDiskGuard(freeGiB = 100) {
  return createDiskGuard({
    volumePath: "/mnt/minio",
    floorBytes: DEFAULT_DISK_SAFETY_FLOOR_BYTES,
    statProvider: async () => ({
      bsize: 4096,
      bavail: Math.floor((freeGiB * GIB) / 4096),
    }),
  });
}

// ---------------------------------------------------------------------------
// 1. Magic-byte sniffer & spoofed-extension rejection
// ---------------------------------------------------------------------------
describe("Magic-byte validation (pure Buffer <= 64 bytes)", () => {
  it("recognizes every allowed photo, video, and document signature", () => {
    const validCases: Array<{
      buf: Buffer;
      kind: "photo" | "video" | "document";
      ext:
        | "jpg"
        | "jpeg"
        | "png"
        | "webp"
        | "heic"
        | "avif"
        | "mp4"
        | "m4v"
        | "mov"
        | "webm"
        | "pdf"
        | "dwg"
        | "dxf";
      expectedMime: string;
    }> = [
      { buf: makeJpegBytes(32), kind: "photo", ext: "jpg", expectedMime: "image/jpeg" },
      { buf: makeJpegBytes(32), kind: "photo", ext: "jpeg", expectedMime: "image/jpeg" },
      { buf: makePngBytes(), kind: "photo", ext: "png", expectedMime: "image/png" },
      { buf: makeWebpBytes(), kind: "photo", ext: "webp", expectedMime: "image/webp" },
      {
        buf: makeIsoBmffBytes("heic", ["mif1", "heic"]),
        kind: "photo",
        ext: "heic",
        expectedMime: "image/heic",
      },
      {
        buf: makeIsoBmffBytes("avif", ["mif1", "avif"]),
        kind: "photo",
        ext: "avif",
        expectedMime: "image/avif",
      },
      {
        buf: makeIsoBmffBytes("isom", ["iso2", "mp41"]),
        kind: "video",
        ext: "mp4",
        expectedMime: "video/mp4",
      },
      {
        buf: makeIsoBmffBytes("M4V ", ["mp42", "isom"]),
        kind: "video",
        ext: "m4v",
        expectedMime: "video/x-m4v",
      },
      {
        buf: makeIsoBmffBytes("qt  ", ["qt  "]),
        kind: "video",
        ext: "mov",
        expectedMime: "video/quicktime",
      },
      { buf: makeWebmBytes(), kind: "video", ext: "webm", expectedMime: "video/webm" },
      { buf: makePdfBytes(), kind: "document", ext: "pdf", expectedMime: "application/pdf" },
      { buf: makeDwgBytes(), kind: "document", ext: "dwg", expectedMime: "image/vnd.dwg" },
      { buf: makeBinaryDxfBytes(), kind: "document", ext: "dxf", expectedMime: "image/vnd.dxf" },
      { buf: makeAsciiDxfBytes(), kind: "document", ext: "dxf", expectedMime: "image/vnd.dxf" },
    ];

    for (const c of validCases) {
      const result = validateUploadedMagicBytes(c.buf, {
        kind: c.kind,
        ext: c.ext,
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.detection.mime).toBe(c.expectedMime);
      }
    }
  });

  it("rejects spoofed extensions, HTML/SVG/EXE/ELF/ZIP payloads, and cross-kind disguises", () => {
    const htmlPayload = Buffer.from("<!DOCTYPE html><html><script>alert(1)</script></html>");
    const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    const exePayload = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
    const elfPayload = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
    const zipPayload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const mkvPayload = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      Buffer.from("matroska\0\0\0\0", "latin1"),
    ]);

    expect(
      validateUploadedMagicBytes(htmlPayload, { kind: "photo", ext: "jpg" }),
    ).toMatchObject({ ok: false, reason: "hostile_signature" });
    expect(
      validateUploadedMagicBytes(svgPayload, { kind: "photo", ext: "png" }),
    ).toMatchObject({ ok: false, reason: "hostile_signature" });
    expect(
      validateUploadedMagicBytes(exePayload, { kind: "photo", ext: "jpg" }),
    ).toMatchObject({ ok: false, reason: "hostile_signature" });
    expect(
      validateUploadedMagicBytes(elfPayload, { kind: "video", ext: "mp4" }),
    ).toMatchObject({ ok: false, reason: "hostile_signature" });
    expect(
      validateUploadedMagicBytes(zipPayload, { kind: "document", ext: "pdf" }),
    ).toMatchObject({ ok: false, reason: "hostile_signature" });
    expect(sniffMagicBytes(mkvPayload)).toBeNull();

    // Valid PDF renamed to .jpg must be rejected
    expect(
      validateUploadedMagicBytes(makePdfBytes(), { kind: "photo", ext: "jpg" }),
    ).toMatchObject({ ok: false, reason: "kind_mismatch" });

    // Valid JPEG renamed to .png must be rejected
    expect(
      validateUploadedMagicBytes(makeJpegBytes(32), { kind: "photo", ext: "png" }),
    ).toMatchObject({ ok: false, reason: "extension_mismatch" });
  });
});

// ---------------------------------------------------------------------------
// 2. 20 GB Disk Guard
// ---------------------------------------------------------------------------
describe("20 GB MinIO volume disk guard (§2.3, §6.2 T19)", () => {
  it("refuses uploads when free space is below 20 GB or projected to drop below 20 GB", async () => {
    const lowDiskGuard = createDiskGuard({
      volumePath: "/mnt/minio",
      statProvider: async () => ({
        bsize: 4096,
        bavail: Math.floor((19.5 * GIB) / 4096),
      }),
    });

    const denied = await lowDiskGuard.check({ requestedBytes: 1024 });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.reason).toBe("insufficient_disk_space");
    }

    // 20.5 GB free, but 300 MB pending + 400 MB requested pushes below 20 GB floor
    const borderlineGuard = createDiskGuard({
      volumePath: "/mnt/minio",
      statProvider: async () => ({
        bsize: 4096,
        bavail: Math.floor((20.5 * GIB) / 4096),
      }),
    });
    const deniedProjected = await borderlineGuard.check({
      requestedBytes: 400 * MIB,
      pendingBytes: 300 * MIB,
    });
    expect(deniedProjected.allowed).toBe(false);
    if (!deniedProjected.allowed) {
      expect(deniedProjected.reason).toBe("insufficient_disk_space");
    }

    // Allowed when comfortably above floor
    const allowed = await borderlineGuard.check({
      requestedBytes: 100 * MIB,
      pendingBytes: 50 * MIB,
    });
    expect(allowed.allowed).toBe(true);
  });

  it("fails closed when statfs throws or MINIO_DATA_VOLUME is unset in production", async () => {
    const throwingGuard = createDiskGuard({
      volumePath: "/nonexistent/minio",
      statProvider: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(await throwingGuard.check({ requestedBytes: 1024 })).toMatchObject({
      allowed: false,
      reason: "disk_stat_unavailable",
    });

    const prodUnsetGuard = createDiskGuard({
      env: { NODE_ENV: "production" } as NodeJS.ProcessEnv,
    });
    expect(await prodUnsetGuard.check({ requestedBytes: 1024 })).toMatchObject({
      allowed: false,
      reason: "disk_stat_unavailable",
    });
  });

  it("reads real filesystem free space via Node fs.statfs on current volume", async () => {
    const realGuard = createDiskGuard({
      volumePath: process.cwd(),
      floorBytes: 1, // ensure pass regardless of runner disk size
    });
    const res = await realGuard.check({ requestedBytes: 1024 });
    expect(res.allowed).toBe(true);
    if (res.allowed) {
      expect(res.freeBytes).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Resumable Multipart Upload API, Caps, Magic-Byte Cleanup, Isolation
// ---------------------------------------------------------------------------
describe("Multipart upload routes, resumability, caps, and isolation", () => {
  function createHarness(overrides: Partial<UploadRouteOptions> = {}) {
    const store = createInMemoryUploadStore();
    const storage = new MemoryStorageDriver();
    const accountA = randomUUID();
    const accountB = randomUUID();
    const pendingAccount = randomUUID();

    store.seedAccount({ id: accountA, status: "verified", role: "lister" });
    store.seedAccount({ id: accountB, status: "verified", role: "lister" });
    store.seedAccount({ id: pendingAccount, status: "pending", role: "lister" });

    const rateLimitExecutor = createInMemoryRateLimitExecutor();
    const baseOpts = (accountId: string): UploadRouteOptions => ({
      store,
      storage,
      privateBucket: PRIVATE_BUCKET,
      diskGuard: createPermissiveDiskGuard(100),
      rateLimitExecutor,
      allowedOrigins: [APP_ORIGIN],
      resolveSession: async () => ({ accountId }),
      ...overrides,
    });

    return {
      store,
      storage,
      accountA,
      accountB,
      pendingAccount,
      optsA: baseOpts(accountA),
      optsB: baseOpts(accountB),
      optsPending: baseOpts(pendingAccount),
      optsAnon: {
        ...baseOpts(accountA),
        resolveSession: async () => null,
      } satisfies UploadRouteOptions,
    };
  }

  it("supports resumable multi-part upload across a dropped connection and enforces opaque UUID keys", async () => {
    const { storage, optsA } = createHarness({
      limits: { partSizeBytes: 64, maxPartSizeBytes: 64 },
    });
    const jpeg = makeJpegBytes(150); // 3 parts: 64 + 64 + 22 bytes

    // 1. Create multipart upload (malicious filename with path traversal must NOT leak into S3 key)
    const createRes = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "../../../etc/passwd/living room.JPG",
        contentType: "image/jpeg",
        sizeBytes: jpeg.byteLength,
      }),
      optsA,
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.ok).toBe(true);
    expect(created.totalParts).toBe(3);
    expect(created.key).toBe(`private/drafts/${created.draftId}/${created.assetId}.jpg`);
    expect(created.key).not.toContain("passwd");
    expect(created.originalFilename).toBe("living room.JPG");

    // 2. Sign & upload part 1 (64 bytes)
    const sign1Res = await handleMultipartSignPartPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/sign-part", {
        draftId: created.draftId,
        assetId: created.assetId,
        uploadId: created.uploadId,
        key: created.key,
        partNumber: 1,
        contentLength: 64,
      }),
      optsA,
    );
    expect(sign1Res.status).toBe(200);
    const sign1 = await sign1Res.json();
    expect(sign1.url).toContain(`partNumber=1`);
    expect(sign1.url).toContain(`uploadId=${encodeURIComponent(created.uploadId)}`);
    expect(sign1.headers["Content-Length"]).toBe("64");
    const etag1 = storage.uploadPartSync(created.uploadId, 1, jpeg.subarray(0, 64)).etag;

    // --- Simulated network drop mid-upload; client reconnects & resumes parts 2 and 3 ---
    expect(storage.hasActiveMultipartUpload(created.uploadId)).toBe(true);

    const sign2Res = await handleMultipartSignPartPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/sign-part", {
        draftId: created.draftId,
        uploadId: created.uploadId,
        key: created.key,
        partNumber: 2,
      }),
      optsA,
    );
    expect(sign2Res.status).toBe(200);
    const sign2 = await sign2Res.json();
    expect(sign2.contentLength).toBe(64);
    const etag2 = storage.uploadPartSync(created.uploadId, 2, jpeg.subarray(64, 128)).etag;

    const sign3Res = await handleMultipartSignPartPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/sign-part", {
        draftId: created.draftId,
        uploadId: created.uploadId,
        partNumber: 3,
        contentLength: 22,
      }),
      optsA,
    );
    expect(sign3Res.status).toBe(200);
    const etag3 = storage.uploadPartSync(created.uploadId, 3, jpeg.subarray(128, 150)).etag;

    // 3. Complete using Uppy-style PascalCase parts (also out of order to verify server sorting)
    const completeRes = await handleMultipartCompletePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/complete", {
        draftId: created.draftId,
        uploadId: created.uploadId,
        key: created.key,
        parts: [
          { PartNumber: 3, ETag: etag3 },
          { PartNumber: 1, ETag: etag1 },
          { PartNumber: 2, ETag: etag2 },
        ],
      }),
      optsA,
    );
    expect(completeRes.status).toBe(200);
    const completed = await completeRes.json();
    expect(completed.ok).toBe(true);
    expect(completed.asset.status).toBe("uploaded");
    expect(completed.asset.detectedMime).toBe("image/jpeg");
    expect(completed.asset.sizeBytes).toBe(150);
    expect(completed.draftTotalBytes).toBe(150);

    // Idempotent replay on complete returns the same completed asset cleanly
    const replayRes = await handleMultipartCompletePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/complete", {
        draftId: created.draftId,
        uploadId: created.uploadId,
        parts: [
          { partNumber: 1, etag: etag1 },
          { partNumber: 2, etag: etag2 },
          { partNumber: 3, etag: etag3 },
        ],
      }),
      optsA,
    );
    expect(replayRes.status).toBe(200);
    expect((await replayRes.json()).asset.status).toBe("uploaded");

    // 4. GET /api/uploads/draft/[draftId] lists user's draft & uploaded asset
    const listRes = await handleDraftAssetsGet(
      new Request(`https://mirasa.atumplatform.com/api/uploads/draft/${created.draftId}`),
      created.draftId,
      optsA,
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    const listed = await listRes.json();
    expect(listed.draft.totalBytes).toBe(150);
    expect(listed.assets).toHaveLength(1);
    expect(listed.assets[0].id).toBe(created.assetId);
  });

  it("handles an 800 MB logical video upload with 50x16 MiB parts and reads only bytes 0-63 without allocating 800 MB RAM", async () => {
    const logicalVideoBytes = 800 * MIB;
    const mp4Header = makeIsoBmffBytes("isom", ["iso2", "mp41"]);
    const observedRanges: Array<{ start: number; end: number } | undefined> = [];

    // Lightweight virtual StoragePort wrapping MemoryStorageDriver without allocating 800 MB
    const mem = new MemoryStorageDriver();
    const virtualLargeStorage: StoragePort = {
      putObject: (i) => mem.putObject(i),
      copyObject: (i) => mem.copyObject(i),
      deleteObject: (i) => mem.deleteObject(i),
      presignPutObject: (i) => mem.presignPutObject(i),
      presignPutPart: (i) => mem.presignPutPart(i),
      createMultipartUpload: (i) => mem.createMultipartUpload(i),
      abortMultipartUpload: (i) => mem.abortMultipartUpload(i),
      async completeMultipartUpload(input: CompleteMultipartUploadInput) {
        // Store only the 64-byte header in memory while simulating 800 MB object size
        await mem.putObject({
          bucket: input.bucket,
          key: input.key,
          body: mp4Header,
          contentType: "video/mp4",
        });
        await mem.abortMultipartUpload({
          bucket: input.bucket,
          key: input.key,
          uploadId: input.uploadId,
        });
        return { etag: "virtual-800mb-etag-50", bucket: input.bucket, key: input.key };
      },
      async headObject(input: HeadObjectInput) {
        const real = await mem.headObject(input);
        if (!real) return null;
        return { ...real, contentLength: logicalVideoBytes };
      },
      async getObjectStream(input: GetObjectStreamInput) {
        observedRanges.push(input.range);
        return mem.getObjectStream(input);
      },
    };

    const { optsA } = createHarness({ storage: virtualLargeStorage });

    const createRes = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "walkthrough.mp4",
        kind: "video",
        sizeBytes: logicalVideoBytes,
      }),
      optsA,
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.totalParts).toBe(50);
    expect(created.partSizeBytes).toBe(16 * MIB);

    // Sign part 1 and resume at part 50
    const sign1 = await handleMultipartSignPartPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/sign-part", {
        draftId: created.draftId,
        uploadId: created.uploadId,
        partNumber: 1,
        contentLength: 16 * MIB,
      }),
      optsA,
    );
    expect(sign1.status).toBe(200);

    const sign50 = await handleMultipartSignPartPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/sign-part", {
        draftId: created.draftId,
        uploadId: created.uploadId,
        partNumber: 50,
        contentLength: 16 * MIB,
      }),
      optsA,
    );
    expect(sign50.status).toBe(200);

    // Part 51 must be refused
    const sign51 = await handleMultipartSignPartPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/sign-part", {
        draftId: created.draftId,
        uploadId: created.uploadId,
        partNumber: 51,
        contentLength: 16 * MIB,
      }),
      optsA,
    );
    expect(sign51.status).toBe(400);
    expect((await sign51.json()).error).toBe("invalid_part_number");

    // Complete all 50 logical parts
    const parts = Array.from({ length: 50 }, (_, idx) => ({
      partNumber: idx + 1,
      etag: `etag-${idx + 1}`,
    }));
    const completeRes = await handleMultipartCompletePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/complete", {
        draftId: created.draftId,
        uploadId: created.uploadId,
        parts,
      }),
      optsA,
    );
    expect(completeRes.status).toBe(200);
    const completed = await completeRes.json();
    expect(completed.asset.status).toBe("uploaded");
    expect(completed.asset.detectedMime).toBe("video/mp4");
    expect(completed.asset.sizeBytes).toBe(logicalVideoBytes);
    expect(completed.draftTotalBytes).toBe(logicalVideoBytes);

    // Confirm ONLY the first 64 bytes (range 0-63) were requested from storage
    expect(observedRanges).toEqual([{ start: 0, end: 63 }]);
  });

  it("refuses oversized parts, per-kind file caps, per-kind counts, and >2 GB draft caps cleanly", async () => {
    const { optsA } = createHarness();

    // Photo > 25 MiB refused
    const bigPhoto = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "huge.jpg",
        sizeBytes: 25 * MIB + 1,
      }),
      optsA,
    );
    expect(bigPhoto.status).toBe(413);
    expect((await bigPhoto.json()).error).toBe("file_too_large");

    // Video > 800 MiB refused
    const bigVideo = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "huge.mp4",
        sizeBytes: 800 * MIB + 1,
      }),
      optsA,
    );
    expect(bigVideo.status).toBe(413);

    // Reserve two 800 MiB videos (1600 MiB total)
    const v1Res = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "walkthrough1.mp4",
        sizeBytes: 800 * MIB,
      }),
      optsA,
    );
    expect(v1Res.status).toBe(201);
    const v1 = await v1Res.json();

    // Oversized part (16 MiB + 1) on sign-part refused with 413
    const oversizedPartRes = await handleMultipartSignPartPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/sign-part", {
        draftId: v1.draftId,
        uploadId: v1.uploadId,
        partNumber: 1,
        contentLength: 16 * MIB + 1,
      }),
      optsA,
    );
    expect(oversizedPartRes.status).toBe(413);
    expect((await oversizedPartRes.json()).error).toBe("part_too_large");

    const v2Res = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        draftId: v1.draftId,
        filename: "walkthrough2.mp4",
        sizeBytes: 800 * MIB,
      }),
      optsA,
    );
    expect(v2Res.status).toBe(201);

    // 3rd video exceeds per-kind count limit (2) -> 409
    const v3Res = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        draftId: v1.draftId,
        filename: "walkthrough3.mp4",
        sizeBytes: 10 * MIB,
      }),
      optsA,
    );
    expect(v3Res.status).toBe(409);
    expect((await v3Res.json()).error).toBe("kind_limit_exceeded");

    // Remaining draft budget is 2048 - 1600 = 448 MiB.
    // Adding 18 x 25 MiB photos = 450 MiB -> 17 succeed (425 MiB), 18th pushes to 2050 MiB > 2048 MiB -> 413!
    for (let i = 0; i < 17; i += 1) {
      const p = await handleMultipartCreatePost(
        postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
          draftId: v1.draftId,
          filename: `room-${i}.jpg`,
          sizeBytes: 25 * MIB,
        }),
        optsA,
      );
      expect(p.status).toBe(201);
    }

    const overflowPhoto = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        draftId: v1.draftId,
        filename: "overflow.jpg",
        sizeBytes: 24 * MIB, // 1600 + 425 + 24 = 2049 MiB > 2048 MiB (2 GiB)
      }),
      optsA,
    );
    expect(overflowPhoto.status).toBe(413);
    expect((await overflowPhoto.json()).error).toBe("draft_size_exceeded");
  });

  it("rejects spoofed HTML/script disguised as .jpg on complete and cleans up S3 & DB", async () => {
    const { store, storage, optsA } = createHarness();
    const htmlPayload = Buffer.from(
      "<!DOCTYPE html><html><body><script>alert('xss')</script></body></html>",
      "utf8",
    );

    const createRes = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "living-room.jpg",
        contentType: "image/jpeg",
        sizeBytes: htmlPayload.byteLength,
      }),
      optsA,
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();

    const { etag } = storage.uploadPartSync(created.uploadId, 1, htmlPayload);

    const completeRes = await handleMultipartCompletePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/complete", {
        draftId: created.draftId,
        uploadId: created.uploadId,
        parts: [{ partNumber: 1, etag }],
      }),
      optsA,
    );
    expect(completeRes.status).toBe(422);
    expect((await completeRes.json()).error).toBe("invalid_file_signature");

    // Object must be deleted from S3 and asset marked rejected with draft total_bytes = 0
    expect(
      await storage.headObject({ bucket: PRIVATE_BUCKET, key: created.key }),
    ).toBeNull();
    expect(store.getAsset(created.assetId)?.status).toBe("rejected");
    expect(store.getDraft(created.draftId)?.totalBytes).toBe(0);
  });

  it("rejects and deletes object when actual uploaded S3 length exceeds declared size cap", async () => {
    const { store, storage, optsA } = createHarness();
    const declaredBytes = 64;
    const oversizedActual = makeJpegBytes(512); // sneakily uploaded 512 bytes for a 64-byte slot

    const createRes = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "sneaky.jpg",
        sizeBytes: declaredBytes,
      }),
      optsA,
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();

    const { etag } = storage.uploadPartSync(created.uploadId, 1, oversizedActual);

    const completeRes = await handleMultipartCompletePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/complete", {
        draftId: created.draftId,
        uploadId: created.uploadId,
        parts: [{ partNumber: 1, etag }],
      }),
      optsA,
    );
    expect(completeRes.status).toBe(413);
    expect((await completeRes.json()).error).toBe("size_cap_exceeded");
    expect(
      await storage.headObject({ bucket: PRIVATE_BUCKET, key: created.key }),
    ).toBeNull();
    expect(store.getAsset(created.assetId)?.status).toBe("rejected");
  });

  it("enforces strict cross-account and cross-draft token isolation (T21, T22, T30)", async () => {
    const { store, storage, accountA, optsA, optsB } = createHarness();
    const jpeg = makeJpegBytes(128);

    // Account A creates draft A + upload A
    const createARes = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "photo-a.jpg",
        sizeBytes: jpeg.byteLength,
      }),
      optsA,
    );
    const uploadA = await createARes.json();
    const { etag } = storage.uploadPartSync(uploadA.uploadId, 1, jpeg);

    // Account B creates its own draft B
    const createBRes = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "photo-b.jpg",
        sizeBytes: jpeg.byteLength,
      }),
      optsB,
    );
    const uploadB = await createBRes.json();

    // Account B cannot create in Draft A -> 403
    expect(
      (
        await handleMultipartCreatePost(
          postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
            draftId: uploadA.draftId,
            filename: "intruder.jpg",
            sizeBytes: jpeg.byteLength,
          }),
          optsB,
        )
      ).status,
    ).toBe(403);

    // Account B cannot sign part for Upload A -> 403
    expect(
      (
        await handleMultipartSignPartPost(
          postJson("https://mirasa.atumplatform.com/api/uploads/multipart/sign-part", {
            draftId: uploadA.draftId,
            uploadId: uploadA.uploadId,
            partNumber: 1,
          }),
          optsB,
        )
      ).status,
    ).toBe(403);

    // Account B cannot complete Upload A -> 403
    expect(
      (
        await handleMultipartCompletePost(
          postJson("https://mirasa.atumplatform.com/api/uploads/multipart/complete", {
            draftId: uploadA.draftId,
            uploadId: uploadA.uploadId,
            parts: [{ partNumber: 1, etag }],
          }),
          optsB,
        )
      ).status,
    ).toBe(403);

    // Account B cannot abort Upload A -> 403
    expect(
      (
        await handleMultipartAbortPost(
          postJson("https://mirasa.atumplatform.com/api/uploads/multipart/abort", {
            draftId: uploadA.draftId,
            uploadId: uploadA.uploadId,
          }),
          optsB,
        )
      ).status,
    ).toBe(403);

    // Account B cannot list Draft A -> 403
    expect(
      (
        await handleDraftAssetsGet(
          new Request(`https://mirasa.atumplatform.com/api/uploads/draft/${uploadA.draftId}`),
          uploadA.draftId,
          optsB,
        )
      ).status,
    ).toBe(403);

    // Cross-draft isolation: Account A cannot use Upload A's token against another draftId (submitted draft A2)
    const otherDraftA = store.seedDraft({
      accountId: accountA,
      status: "submitted",
    });
    const crossDraftSign = await handleMultipartSignPartPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/sign-part", {
        draftId: otherDraftA.id,
        uploadId: uploadA.uploadId,
        partNumber: 1,
      }),
      optsA,
    );
    expect(crossDraftSign.status).toBe(403);
    expect((await crossDraftSign.json()).error).toBe("cross_draft_access_denied");

    // Cross-key isolation: Account A cannot supply Draft B's key with Upload A's uploadId
    const crossKeySign = await handleMultipartSignPartPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/sign-part", {
        draftId: uploadA.draftId,
        uploadId: uploadA.uploadId,
        key: uploadB.key,
        partNumber: 1,
      }),
      optsA,
    );
    expect(crossKeySign.status).toBe(403);
    expect((await crossKeySign.json()).error).toBe("key_mismatch");
  });

  it("refuses uploads with 507 when mocked disk guard reports < 20 GB free", async () => {
    const { optsA } = createHarness({
      diskGuard: createDiskGuard({
        volumePath: "/mnt/minio",
        statProvider: async () => ({
          bsize: 4096,
          bavail: Math.floor((15 * GIB) / 4096),
        }),
      }),
    });

    const res = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "kitchen.jpg",
        sizeBytes: 2 * MIB,
      }),
      optsA,
    );
    expect(res.status).toBe(507);
    expect((await res.json()).error).toBe("insufficient_disk_space");
  });

  it("enforces authentication, verified account, Origin check, upload_init rate limit, and abort cleanup", async () => {
    const { storage, optsA, optsPending, optsAnon } = createHarness();

    // Anonymous -> 401
    expect(
      (
        await handleMultipartCreatePost(
          postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
            filename: "a.jpg",
            sizeBytes: 1024,
          }),
          optsAnon,
        )
      ).status,
    ).toBe(401);

    // Unverified/pending account -> 403
    const pendingRes = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        filename: "a.jpg",
        sizeBytes: 1024,
      }),
      optsPending,
    );
    expect(pendingRes.status).toBe(403);
    expect((await pendingRes.json()).error).toBe("account_not_verified");

    // Cross-origin CSRF -> 403
    const badOriginRes = await handleMultipartCreatePost(
      postJson(
        "https://mirasa.atumplatform.com/api/uploads/multipart/create",
        { filename: "a.jpg", sizeBytes: 1024 },
        "https://evil.example.com",
      ),
      optsA,
    );
    expect(badOriginRes.status).toBe(403);
    expect((await badOriginRes.json()).error).toBe("invalid_origin");

    // Abort cleans up S3 multipart upload and DB row, and is idempotent
    const created = await (
      await handleMultipartCreatePost(
        postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
          filename: "abort-me.jpg",
          sizeBytes: 1024,
        }),
        optsA,
      )
    ).json();
    expect(storage.hasActiveMultipartUpload(created.uploadId)).toBe(true);

    const abort1 = await handleMultipartAbortPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/abort", {
        draftId: created.draftId,
        uploadId: created.uploadId,
      }),
      optsA,
    );
    expect(abort1.status).toBe(200);
    expect(storage.hasActiveMultipartUpload(created.uploadId)).toBe(false);

    const abort2 = await handleMultipartAbortPost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/abort", {
        draftId: created.draftId,
        uploadId: created.uploadId,
      }),
      optsA,
    );
    expect(abort2.status).toBe(200);

    // upload_init rate limit (100/hr): exhaust remaining 99 calls (1 already used above)
    for (let i = 0; i < 99; i += 1) {
      const r = await handleMultipartCreatePost(
        postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
          draftId: created.draftId,
          filename: `rl-${i}.exe`, // hits extension check AFTER rate limit
          sizeBytes: 1024,
        }),
        optsA,
      );
      expect(r.status).toBe(400);
    }

    const rateLimited = await handleMultipartCreatePost(
      postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
        draftId: created.draftId,
        filename: "over-limit.jpg",
        sizeBytes: 1024,
      }),
      optsA,
    );
    expect(rateLimited.status).toBe(429);
    expect((await rateLimited.json()).error).toBe("rate_limited");
  });
});

// ---------------------------------------------------------------------------
// 4. StoragePort multipart contract suite (MemoryStorageDriver + S3StorageDriver)
// ---------------------------------------------------------------------------
describe("StoragePort multipart contract suite", () => {
  it("fulfills full multipart contract on MemoryStorageDriver", async () => {
    const driver = new MemoryStorageDriver({
      basePresignUrl: "https://mirasa-uploads.atumplatform.com",
    });
    const key = `private/drafts/${randomUUID()}/${randomUUID()}.pdf`;

    const init = await driver.createMultipartUpload({
      bucket: PRIVATE_BUCKET,
      key,
      contentType: "application/pdf",
    });
    expect(init.uploadId).toBeTruthy();

    const p1Url = await driver.presignPutPart({
      bucket: PRIVATE_BUCKET,
      key,
      uploadId: init.uploadId,
      partNumber: 1,
      contentLength: 16,
      expiresInSeconds: 300,
    });
    expect(p1Url.method).toBe("PUT");
    expect(p1Url.url).toContain("partNumber=1");
    expect(p1Url.url).toContain(`uploadId=${encodeURIComponent(init.uploadId)}`);
    expect(p1Url.headers["Content-Length"]).toBe("16");

    const part1 = Buffer.from("%PDF-1.7\npart01\n", "latin1");
    const part2 = Buffer.from("part02-end\n%%EOF", "latin1");
    const etag1 = driver.uploadPartSync(init.uploadId, 1, part1).etag;
    const etag2 = driver.uploadPartSync(init.uploadId, 2, part2).etag;

    const done = await driver.completeMultipartUpload({
      bucket: PRIVATE_BUCKET,
      key,
      uploadId: init.uploadId,
      parts: [
        { partNumber: 1, etag: etag1 },
        { partNumber: 2, etag: etag2 },
      ],
    });
    expect(done.etag).toContain("-2");
    expect(driver.hasActiveMultipartUpload(init.uploadId)).toBe(false);

    const head = await driver.headObject({ bucket: PRIVATE_BUCKET, key });
    expect(head?.contentLength).toBe(part1.byteLength + part2.byteLength);

    const rangeStream = await driver.getObjectStream({
      bucket: PRIVATE_BUCKET,
      key,
      range: { start: 0, end: 4 },
    });
    expect(rangeStream?.statusCode).toBe(206);
    const bytes = Buffer.from(await new Response(rangeStream!.body).arrayBuffer());
    expect(bytes.toString("latin1")).toBe("%PDF-");

    // Abort flow
    const initAbort = await driver.createMultipartUpload({
      bucket: PRIVATE_BUCKET,
      key: `private/drafts/${randomUUID()}/${randomUUID()}.jpg`,
      contentType: "image/jpeg",
    });
    expect(driver.hasActiveMultipartUpload(initAbort.uploadId)).toBe(true);
    await driver.abortMultipartUpload({
      bucket: PRIVATE_BUCKET,
      key: initAbort.key,
      uploadId: initAbort.uploadId,
    });
    expect(driver.hasActiveMultipartUpload(initAbort.uploadId)).toBe(false);
  });

  it("constructs exact SigV4 presigned UploadPart URLs on S3StorageDriver with separate presignEndpoint", async () => {
    const s3 = new S3StorageDriver({
      endpoint: "http://127.0.0.1:9000",
      presignEndpoint: "https://mirasa-uploads.atumplatform.com",
      region: "us-east-1",
      forcePathStyle: true,
      privateBucket: PRIVATE_BUCKET,
      publicBucket: "mirasa-public",
      accessKeyId: "mirasa-test-key",
      secretAccessKey: "mirasa-test-secret",
    });

    const key = `private/drafts/${randomUUID()}/${randomUUID()}.mp4`;
    const presigned = await s3.presignPutPart({
      bucket: PRIVATE_BUCKET,
      key,
      uploadId: "upload-id-12345",
      partNumber: 7,
      contentLength: DEFAULT_UPLOAD_LIMITS.partSizeBytes,
      expiresInSeconds: 300,
    });

    expect(presigned.method).toBe("PUT");
    expect(presigned.expiresInSeconds).toBe(300);
    expect(presigned.headers["Content-Length"]).toBe(
      String(DEFAULT_UPLOAD_LIMITS.partSizeBytes),
    );

    const parsed = new URL(presigned.url);
    expect(parsed.origin).toBe("https://mirasa-uploads.atumplatform.com");
    expect(parsed.pathname).toBe(`/${PRIVATE_BUCKET}/${key}`);
    expect(parsed.searchParams.get("partNumber")).toBe("7");
    expect(parsed.searchParams.get("uploadId")).toBe("upload-id-12345");
    expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(parsed.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ---------------------------------------------------------------------------
// 5. Ephemeral PG17 Validation for Migration 007 + PgUploadStore + Role Grants
// ---------------------------------------------------------------------------
const PG_CANDIDATE_BINS = [
  process.env.PG_BIN,
  "/opt/homebrew/opt/postgresql@17/bin",
  "/usr/local/opt/postgresql@17/bin",
  "/usr/lib/postgresql/17/bin",
].filter((dir): dir is string => Boolean(dir));

function resolvePgBinary(name: "initdb" | "pg_ctl" | "psql"): string | null {
  for (const dir of PG_CANDIDATE_BINS) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) {
      return candidate;
    }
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

const hasPg17 = Boolean(
  resolvePgBinary("initdb") && resolvePgBinary("pg_ctl") && resolvePgBinary("psql"),
);

describe.skipIf(!hasPg17)(
  "Migration 007_intake_drafts_media.sql & PgUploadStore against ephemeral PG17",
  () => {
    const migrationsDir = path.resolve(__dirname, "../database/migrations");
    let cluster: EphemeralPgCluster;
    let migratePool: Pool;
    let appPool: Pool;
    let opsPool: Pool;
    let authPool: Pool;

    beforeAll(async () => {
      cluster = await startEphemeralPg17();
      migratePool = new Pool({ connectionString: cluster.migrateUrl, max: 4 });
      appPool = new Pool({ connectionString: cluster.appUrl, max: 4 });
      opsPool = new Pool({ connectionString: cluster.opsUrl, max: 4 });
      authPool = new Pool({ connectionString: cluster.authUrl, max: 4 });
    }, 30_000);

    afterAll(async () => {
      await Promise.all([
        migratePool?.end().catch(() => undefined),
        appPool?.end().catch(() => undefined),
        opsPool?.end().catch(() => undefined),
        authPool?.end().catch(() => undefined),
      ]);
      cluster?.stopAndCleanup();
    });

    it("applies all migrations including 009 cleanly twice (idempotent second run)", async () => {
      const files = loadMigrationFiles(migrationsDir);
      expect(files.some((f) => f.version === "009_ops_listing_manage_grants.sql")).toBe(true);

      const silentLogger = { log: () => undefined };
      const client = await migratePool.connect();
      const migrationClient = {
        query: (sql: string, params?: unknown[]) => client.query(sql, params),
      };
      try {
        await client.query("SET ROLE mirasa_owner");
        const first = await runMigrations({
          client: migrationClient,
          dir: migrationsDir,
          logger: silentLogger,
        });
        expect(first).toEqual({
          newlyApplied: files.length,
          skipped: 0,
          total: files.length,
        });

        const second = await runMigrations({
          client: migrationClient,
          dir: migrationsDir,
          logger: silentLogger,
        });
        expect(second).toEqual({
          newlyApplied: 0,
          skipped: files.length,
          total: files.length,
        });
      } finally {
        client.release();
      }
    });

    it("enforces one-open-draft-per-account, composite FK, listings.draft_id FK, and least-privilege role grants", async () => {
      // Seed two verified accounts as migration owner
      const accA = (
        await migratePool.query<{ id: string }>(
          `INSERT INTO public.accounts (auth_user_id, email, status, verified_via, verified_at)
           VALUES ('ba-c1-a', 'c1-a@example.com', 'verified', 'email_otp', now())
           RETURNING id`,
        )
      ).rows[0].id;
      const accB = (
        await migratePool.query<{ id: string }>(
          `INSERT INTO public.accounts (auth_user_id, email, status, verified_via, verified_at)
           VALUES ('ba-c1-b', 'c1-b@example.com', 'verified', 'email_otp', now())
           RETURNING id`,
        )
      ).rows[0].id;

      // 1. One open draft per account (partial unique index)
      const draftA1 = (
        await appPool.query<{ id: string }>(
          `INSERT INTO public.listing_drafts (account_id, status) VALUES ($1, 'open') RETURNING id`,
          [accA],
        )
      ).rows[0].id;

      await expect(
        appPool.query(
          `INSERT INTO public.listing_drafts (account_id, status) VALUES ($1, 'open')`,
          [accA],
        ),
      ).rejects.toMatchObject({ code: "23505" });

      // After marking submitted, a second open draft for accA succeeds
      await appPool.query(
        `UPDATE public.listing_drafts SET status = 'submitted' WHERE id = $1`,
        [draftA1],
      );
      const draftA2 = (
        await appPool.query<{ id: string }>(
          `INSERT INTO public.listing_drafts (account_id, status) VALUES ($1, 'open') RETURNING id`,
          [accA],
        )
      ).rows[0].id;
      expect(draftA2).not.toBe(draftA1);

      // 2. Composite FK prevents account B attaching an asset to account A's draft
      const badAssetId = randomUUID();
      await expect(
        appPool.query(
          `INSERT INTO public.media_assets (id, draft_id, account_id, kind, s3_key, size_bytes)
           VALUES ($1, $2, $3, 'photo', $4, 100)`,
          [
            badAssetId,
            draftA2,
            accB,
            `private/drafts/${draftA2}/${badAssetId}.jpg`,
          ],
        ),
      ).rejects.toMatchObject({ code: "23503" });

      // 3. Deferred FK listings.draft_id -> listing_drafts(id)
      const bogusDraftId = randomUUID();
      await expect(
        migratePool.query(
          `INSERT INTO public.listings (slug, owner_account_id, draft_id, site_id, title, property_type)
           VALUES ('c1-bad-fk', $1, $2, 'site-bad', 'Bad FK', 'ResidentialLease')`,
          [accA, bogusDraftId],
        ),
      ).rejects.toMatchObject({ code: "23503" });

      const validListing = await migratePool.query<{ id: string }>(
        `INSERT INTO public.listings (slug, owner_account_id, draft_id, site_id, title, property_type)
         VALUES ('c1-good-fk', $1, $2, 'site-good', 'Good FK', 'ResidentialLease')
         RETURNING id`,
        [accA, draftA1],
      );
      expect(validListing.rows[0].id).toBeTruthy();

      // 4. Full PgUploadStore lifecycle running under least-privilege `mirasa_app`
      const pgStore = createPgUploadStore({ pool: appPool });
      const storage = new MemoryStorageDriver();
      const jpeg = makeJpegBytes(140);
      const pgRouteOpts: UploadRouteOptions = {
        store: pgStore,
        storage,
        privateBucket: PRIVATE_BUCKET,
        diskGuard: createPermissiveDiskGuard(100),
        rateLimitExecutor: createInMemoryRateLimitExecutor(),
        allowedOrigins: [APP_ORIGIN],
        limits: { partSizeBytes: 80, maxPartSizeBytes: 80 },
        resolveSession: async () => ({ accountId: accA }),
      };

      const createRes = await handleMultipartCreatePost(
        postJson("https://mirasa.atumplatform.com/api/uploads/multipart/create", {
          draftId: draftA2,
          filename: "pg-living.jpg",
          sizeBytes: jpeg.byteLength,
        }),
        pgRouteOpts,
      );
      expect(createRes.status).toBe(201);
      const created = await createRes.json();

      const etag1 = storage.uploadPartSync(created.uploadId, 1, jpeg.subarray(0, 80)).etag;
      const etag2 = storage.uploadPartSync(created.uploadId, 2, jpeg.subarray(80, 140)).etag;

      const completeRes = await handleMultipartCompletePost(
        postJson("https://mirasa.atumplatform.com/api/uploads/multipart/complete", {
          draftId: draftA2,
          uploadId: created.uploadId,
          parts: [
            { partNumber: 1, etag: etag1 },
            { partNumber: 2, etag: etag2 },
          ],
        }),
        pgRouteOpts,
      );
      expect(completeRes.status).toBe(200);
      const completed = await completeRes.json();
      expect(completed.asset.status).toBe("uploaded");
      expect(completed.draftTotalBytes).toBe(140);

      // Verify atomic DB state on both tables
      const dbDraft = await opsPool.query<{ total_bytes: string }>(
        `SELECT total_bytes FROM public.listing_drafts WHERE id = $1`,
        [draftA2],
      );
      expect(Number(dbDraft.rows[0].total_bytes)).toBe(140);

      // 5. Strict least-privilege grant checks:
      // - mirasa_app CANNOT DELETE from listing_drafts or media_assets
      await expect(
        appPool.query(`DELETE FROM public.media_assets WHERE id = $1`, [created.assetId]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        appPool.query(`DELETE FROM public.listing_drafts WHERE id = $1`, [draftA2]),
      ).rejects.toMatchObject({ code: "42501" });

      // - mirasa_ops CAN verify (UPDATE status, detected_mime, sha256) on media_assets
      const fakeSha = "a".repeat(64);
      const verified = await opsPool.query<{ status: string }>(
        `UPDATE public.media_assets
            SET status = 'verified', detected_mime = 'image/jpeg', sha256 = $2
          WHERE id = $1
          RETURNING status`,
        [created.assetId, fakeSha],
      );
      expect(verified.rows[0].status).toBe("verified");

      // - mirasa_ops CANNOT mutate s3_key or listing_drafts
      await expect(
        opsPool.query(
          `UPDATE public.media_assets SET s3_key = $2 WHERE id = $1`,
          [created.assetId, `private/drafts/${draftA2}/${randomUUID()}.jpg`],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        opsPool.query(
          `UPDATE public.listing_drafts SET total_bytes = 0 WHERE id = $1`,
          [draftA2],
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // - mirasa_auth has ZERO access to drafts & media_assets
      await expect(
        authPool.query(`SELECT count(*) FROM public.listing_drafts`),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        authPool.query(`SELECT count(*) FROM public.media_assets`),
      ).rejects.toMatchObject({ code: "42501" });

      // - PUBLIC has ZERO grants on listing_drafts and media_assets
      const publicPrivs = await migratePool.query<{ priv: boolean }>(
        `SELECT (
           has_table_privilege('public', 'public.listing_drafts', 'SELECT')
           OR has_table_privilege('public', 'public.listing_drafts', 'INSERT')
           OR has_table_privilege('public', 'public.media_assets', 'SELECT')
           OR has_table_privilege('public', 'public.media_assets', 'INSERT')
         ) AS priv`,
      );
      expect(publicPrivs.rows[0].priv).toBe(false);
    });
  },
);
