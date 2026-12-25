import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";
import { DEFAULT_APP_ORIGIN, DEFAULT_TOURS_ORIGIN } from "@/lib/listings/config";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@/lib/security/verify";
import {
  buildPublicEngineInventoryKey,
  buildPublicTourKey,
  buildPublicTourPrefix,
  buildStagingKey,
  buildStagingPrefix,
  computeBundleSha256,
  computeEngineId,
  contentTypeForAssetPath,
  ENGINE_FILENAMES,
  isPublicTourKey,
  isStagingKey,
  loadApprovedEngine,
  MemoryStorageDriver,
  parseHttpRangeHeader,
  parsePublicMediaRouteSegments,
  parseStagingPrefix,
  resolveStorageConfig,
  S3StorageDriver,
  sanitizeRelativeAssetPath,
  StorageKeyError,
  type TourBundleFileEntry,
} from "@/lib/storage";
import {
  handleMediaRequest,
  type ActiveBundleLookup,
  type ActiveBundleRecord,
} from "@/lib/storage/media-handler";
import { sendFromHandler } from "@/lib/storage/node-response";

const LISTING_ID = "0194b8e0-1615-7000-8000-000000000001";
const BUNDLE_SHA =
  "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

async function readResponseBytes(res: Response): Promise<Buffer> {
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

describe("Storage keys, traversal guards, and MIME resolution", () => {
  it("builds and validates scoped staging and public tour keys", () => {
    const stagingPrefix = buildStagingPrefix("pub-12345678");
    expect(stagingPrefix).toBe("staging/pub-12345678/");
    expect(parseStagingPrefix(stagingPrefix)).toEqual({
      publicationId: "pub-12345678",
      prefix: "staging/pub-12345678/",
    });

    const stagingKey = buildStagingKey("pub-12345678", "godot/index.wasm");
    expect(stagingKey).toBe("staging/pub-12345678/godot/index.wasm");
    expect(isStagingKey(stagingKey)).toBe(true);
    expect(isPublicTourKey(stagingKey)).toBe(false);

    const publicPrefix = buildPublicTourPrefix(LISTING_ID, BUNDLE_SHA);
    expect(publicPrefix).toBe(`public/tours/${LISTING_ID}/${BUNDLE_SHA}/`);
    const publicKey = buildPublicTourKey(
      LISTING_ID,
      BUNDLE_SHA,
      "godot/index.wasm",
    );
    expect(publicKey).toBe(
      `public/tours/${LISTING_ID}/${BUNDLE_SHA}/godot/index.wasm`,
    );
    expect(isPublicTourKey(publicKey)).toBe(true);
    expect(isStagingKey(publicKey)).toBe(false);
  });

  it("rejects path traversal, null bytes, backslashes, and percent encoding", () => {
    const badPaths = [
      "",
      "/godot/index.wasm",
      "godot/index.wasm/",
      "../secret.txt",
      "godot/../../etc/passwd",
      "godot/./index.wasm",
      "godot\\index.wasm",
      "godot//index.wasm",
      "godot/%2e%2e/secret",
      "godot/index\0.wasm",
    ];

    for (const bad of badPaths) {
      expect(() => sanitizeRelativeAssetPath(bad)).toThrow(StorageKeyError);
    }

    expect(
      parsePublicMediaRouteSegments(["staging", "pub-12345678", "godot", "index.wasm"]),
    ).toBeNull();
    expect(
      parsePublicMediaRouteSegments(["private", "drafts", "abc", "x.jpg"]),
    ).toBeNull();
    expect(
      parsePublicMediaRouteSegments(["tours", LISTING_ID, BUNDLE_SHA, "bundle.json"]),
    ).toBeNull();
    expect(
      parsePublicMediaRouteSegments(["tours", LISTING_ID, BUNDLE_SHA, "..", "secret"]),
    ).toBeNull();
    expect(
      parsePublicMediaRouteSegments(["tours", LISTING_ID, "not-a-sha", "godot", "index.wasm"]),
    ).toBeNull();
  });

  it("maps exact MIME Content-Types for tour & media files", () => {
    expect(contentTypeForAssetPath("godot/index.wasm")).toBe("application/wasm");
    expect(contentTypeForAssetPath("godot/index.pck")).toBe(
      "application/octet-stream",
    );
    expect(contentTypeForAssetPath("godot/index.html")).toBe(
      "text/html; charset=utf-8",
    );
    expect(contentTypeForAssetPath("godot/index.js")).toBe(
      "application/javascript; charset=utf-8",
    );
    expect(contentTypeForAssetPath("poster.jpg")).toBe("image/jpeg");
    expect(contentTypeForAssetPath("video/walkthrough-720p.mp4")).toBe(
      "video/mp4",
    );
  });

  it("parses valid HTTP Range headers and rejects malformed or unsatisfiable ranges", () => {
    expect(parseHttpRangeHeader("bytes=0-99", 1000)).toEqual({
      ok: true,
      range: { start: 0, end: 99 },
    });
    expect(parseHttpRangeHeader("bytes=500-", 1000)).toEqual({
      ok: true,
      range: { start: 500, end: 999 },
    });
    expect(parseHttpRangeHeader("bytes=-100", 1000)).toEqual({
      ok: true,
      range: { start: 900, end: 999 },
    });
    expect(parseHttpRangeHeader("bytes=900-5000", 1000)).toEqual({
      ok: true,
      range: { start: 900, end: 999 },
    });
    expect(parseHttpRangeHeader("bytes=1000-1005", 1000)).toEqual({
      ok: false,
      reason: "unsatisfiable",
    });
    expect(parseHttpRangeHeader("bytes=0-10, 20-30", 1000)).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(parseHttpRangeHeader("items=0-10", 1000)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});

describe("StoragePort drivers (MemoryStorageDriver & S3StorageDriver config/presign)", () => {
  it("supports full put/head/stream/range/copy/delete and multipart lifecycle in MemoryStorageDriver", async () => {
    const storage = new MemoryStorageDriver();
    const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz", "utf8");

    const put = await storage.putObject({
      bucket: "mirasa-private",
      key: "staging/pub-12345678/sample.bin",
      body: payload,
      contentType: "application/octet-stream",
    });
    expect(put.contentLength).toBe(payload.byteLength);

    const head = await storage.headObject({
      bucket: "mirasa-private",
      key: "staging/pub-12345678/sample.bin",
    });
    expect(head?.contentLength).toBe(payload.byteLength);

    const ranged = await storage.getObjectStream({
      bucket: "mirasa-private",
      key: "staging/pub-12345678/sample.bin",
      range: { start: 10, end: 15 },
    });
    expect(ranged?.statusCode).toBe(206);
    expect(ranged?.contentRange).toBe(`bytes 10-15/${payload.byteLength}`);
    const rangeRes = new Response(ranged!.body);
    expect((await readResponseBytes(rangeRes)).toString("utf8")).toBe("abcdef");

    await storage.copyObject({
      sourceBucket: "mirasa-private",
      sourceKey: "staging/pub-12345678/sample.bin",
      destinationBucket: "mirasa-public",
      destinationKey: `public/tours/${LISTING_ID}/${BUNDLE_SHA}/sample.bin`,
      contentType: "application/wasm",
    });
    const copiedHead = await storage.headObject({
      bucket: "mirasa-public",
      key: `public/tours/${LISTING_ID}/${BUNDLE_SHA}/sample.bin`,
    });
    expect(copiedHead?.contentType).toBe("application/wasm");

    await storage.deleteObject({
      bucket: "mirasa-private",
      key: "staging/pub-12345678/sample.bin",
    });
    expect(
      await storage.headObject({
        bucket: "mirasa-private",
        key: "staging/pub-12345678/sample.bin",
      }),
    ).toBeNull();

    // Multipart upload complete + abort
    const mpu = await storage.createMultipartUpload({
      bucket: "mirasa-private",
      key: "staging/pub-12345678/video.mp4",
      contentType: "video/mp4",
    });
    const signedPart = await storage.presignPutPart({
      bucket: "mirasa-private",
      key: "staging/pub-12345678/video.mp4",
      uploadId: mpu.uploadId,
      partNumber: 1,
      contentLength: 5,
    });
    expect(signedPart.url).toContain("partNumber=1");
    expect(signedPart.url).toContain(mpu.uploadId);

    const p1 = storage.uploadPartSync(mpu.uploadId, 1, "hello");
    const p2 = storage.uploadPartSync(mpu.uploadId, 2, "-world");
    await storage.completeMultipartUpload({
      bucket: "mirasa-private",
      key: "staging/pub-12345678/video.mp4",
      uploadId: mpu.uploadId,
      parts: [
        { partNumber: 1, etag: p1.etag },
        { partNumber: 2, etag: p2.etag },
      ],
    });
    expect(
      storage
        .getBuffer("mirasa-private", "staging/pub-12345678/video.mp4")
        ?.toString("utf8"),
    ).toBe("hello-world");

    const aborted = await storage.createMultipartUpload({
      bucket: "mirasa-private",
      key: "staging/pub-12345678/aborted.mp4",
      contentType: "video/mp4",
    });
    expect(storage.hasActiveMultipartUpload(aborted.uploadId)).toBe(true);
    await storage.abortMultipartUpload({
      bucket: "mirasa-private",
      key: "staging/pub-12345678/aborted.mp4",
      uploadId: aborted.uploadId,
    });
    expect(storage.hasActiveMultipartUpload(aborted.uploadId)).toBe(false);
  });

  it("resolves ASUS MinIO path-style config and signs SigV4 URLs offline with S3StorageDriver", async () => {
    const minioCfg = resolveStorageConfig({
      NODE_ENV: "test",
      S3_ENDPOINT: "http://127.0.0.1:9000",
      S3_PRESIGN_ENDPOINT: "https://mirasa-uploads.atumplatform.com",
      S3_REGION: "us-east-1",
      S3_FORCE_PATH_STYLE: "true",
      S3_BUCKET_PRIVATE: "mirasa-private",
      S3_BUCKET_PUBLIC: "mirasa-public",
      S3_ACCESS_KEY_ID: "minio-test-key",
      S3_SECRET_ACCESS_KEY: "minio-test-secret",
    });
    expect(minioCfg.forcePathStyle).toBe(true);
    expect(minioCfg.presignEndpoint).toBe(
      "https://mirasa-uploads.atumplatform.com",
    );

    const driver = new S3StorageDriver(minioCfg);
    const signedObj = await driver.presignPutObject({
      bucket: minioCfg.privateBucket,
      key: "staging/pub-12345678/godot/index.wasm",
      contentType: "application/wasm",
      contentLength: 1024,
      expiresInSeconds: 180,
    });
    expect(signedObj.method).toBe("PUT");
    expect(signedObj.url).toContain(
      "https://mirasa-uploads.atumplatform.com/mirasa-private/staging/pub-12345678/godot/index.wasm",
    );
    expect(signedObj.url).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
    expect(signedObj.url).toContain("X-Amz-Expires=180");

    const signedPart = await driver.presignPutPart({
      bucket: minioCfg.privateBucket,
      key: "staging/pub-12345678/video/walkthrough-720p.mp4",
      uploadId: "upload-abc-123",
      partNumber: 2,
      contentLength: 16 * 1024 * 1024,
      expiresInSeconds: 240,
    });
    expect(signedPart.url).toContain("partNumber=2");
    expect(signedPart.url).toContain("uploadId=upload-abc-123");
    expect(signedPart.url).toContain("X-Amz-Signature=");
  });
});

describe("Gated Public Media & Tour Streaming Route (/api/media/[...path])", () => {
  const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const videoBytes = Buffer.from(
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
    "utf8",
  );
  const htmlBytes = Buffer.from("<!doctype html><html><body>Tour</body></html>", "utf8");

  const manifestFiles: TourBundleFileEntry[] = [
    {
      path: "godot/index.wasm",
      bytes: wasmBytes.byteLength,
      sha256: sha256Hex(wasmBytes),
      content_type: "application/wasm",
    },
    {
      path: "godot/index.html",
      bytes: htmlBytes.byteLength,
      sha256: sha256Hex(htmlBytes),
      content_type: "text/html; charset=utf-8",
    },
    {
      path: "video/walkthrough-720p.mp4",
      bytes: videoBytes.byteLength,
      sha256: sha256Hex(videoBytes),
      content_type: "video/mp4",
    },
  ];

  async function createFixture() {
    const storage = new MemoryStorageDriver();
    const publicBucket = "mirasa-public";
    const prefix = buildPublicTourPrefix(LISTING_ID, BUNDLE_SHA);

    await storage.putObject({
      bucket: publicBucket,
      key: `${prefix}godot/index.wasm`,
      body: wasmBytes,
      // Deliberately store generic MIME in S3 to prove route enforces application/wasm
      contentType: "application/octet-stream",
    });
    await storage.putObject({
      bucket: publicBucket,
      key: `${prefix}godot/index.html`,
      body: htmlBytes,
      contentType: "text/html; charset=utf-8",
    });
    await storage.putObject({
      bucket: publicBucket,
      key: `${prefix}video/walkthrough-720p.mp4`,
      body: videoBytes,
      contentType: "video/mp4",
    });
    // Unlisted object sitting in S3 bucket must NEVER be served!
    await storage.putObject({
      bucket: publicBucket,
      key: `${prefix}secret-unlisted.txt`,
      body: Buffer.from("should-not-leak"),
      contentType: "text/plain",
    });
    await storage.putObject({
      bucket: publicBucket,
      key: `${prefix}bundle.json`,
      body: Buffer.from("{}"),
      contentType: "application/json",
    });

    let published = true;
    const lookupActiveBundle: ActiveBundleLookup = async (listingId, bundleSha) => {
      if (!published) return null;
      if (listingId !== LISTING_ID || bundleSha !== BUNDLE_SHA) return null;
      const record: ActiveBundleRecord = {
        listingId,
        propertyId: LISTING_ID,
        bundleId: "bundle-uuid-0001",
        contentSha256: bundleSha,
        storagePrefix: prefix,
        files: manifestFiles,
      };
      return record;
    };

    return {
      storage,
      publicBucket,
      lookupActiveBundle,
      setPublished(val: boolean) {
        published = val;
      },
    };
  }

  it("serves .wasm as application/wasm with ETag, Content-Length, nosniff, and gated Cache-Control", async () => {
    const fx = await createFixture();
    const req = new Request(
      `https://mirasa-tours.atumplatform.com/api/media/tours/${LISTING_ID}/${BUNDLE_SHA}/godot/index.wasm`,
      { method: "GET" },
    );

    const res = await handleMediaRequest(
      req,
      ["tours", LISTING_ID, BUNDLE_SHA, "godot", "index.wasm"],
      {
        lookupActiveBundle: fx.lookupActiveBundle,
        storage: fx.storage,
        publicBucket: fx.publicBucket,
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/wasm");
    expect(res.headers.get("content-length")).toBe(String(wasmBytes.byteLength));
    expect(res.headers.get("etag")).toBe(`"${sha256Hex(wasmBytes)}"`);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const body = await readResponseBytes(res);
    expect(body.equals(wasmBytes)).toBe(true);

    // Conditional revalidation via If-None-Match returns 304
    const condReq = new Request(req.url, {
      method: "GET",
      headers: { "If-None-Match": `"${sha256Hex(wasmBytes)}"` },
    });
    const condRes = await handleMediaRequest(
      condReq,
      ["tours", LISTING_ID, BUNDLE_SHA, "godot", "index.wasm"],
      {
        lookupActiveBundle: fx.lookupActiveBundle,
        storage: fx.storage,
        publicBucket: fx.publicBucket,
      },
    );
    expect(condRes.status).toBe(304);
  });

  it("serves tour HTML with frame-ancestors CSP and Referrer-Policy: no-referrer", async () => {
    const fx = await createFixture();
    const req = new Request(
      `https://mirasa-tours.atumplatform.com/api/media/tours/${LISTING_ID}/${BUNDLE_SHA}/godot/index.html`,
      { method: "GET" },
    );

    const res = await handleMediaRequest(
      req,
      ["tours", LISTING_ID, BUNDLE_SHA, "godot", "index.html"],
      {
        lookupActiveBundle: fx.lookupActiveBundle,
        storage: fx.storage,
        publicBucket: fx.publicBucket,
        appOrigin: "https://mirasa.atumplatform.com",
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toBe(
      "frame-ancestors https://mirasa.atumplatform.com",
    );
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("supports HTTP Range requests (206 Partial Content + Content-Range) and returns 416 on unsatisfiable range", async () => {
    const fx = await createFixture();
    const url = `https://mirasa-tours.atumplatform.com/api/media/tours/${LISTING_ID}/${BUNDLE_SHA}/video/walkthrough-720p.mp4`;

    const rangeReq = new Request(url, {
      method: "GET",
      headers: { Range: "bytes=10-19" },
    });
    const res = await handleMediaRequest(
      rangeReq,
      ["tours", LISTING_ID, BUNDLE_SHA, "video", "walkthrough-720p.mp4"],
      {
        lookupActiveBundle: fx.lookupActiveBundle,
        storage: fx.storage,
        publicBucket: fx.publicBucket,
      },
    );

    expect(res.status).toBe(206);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("content-range")).toBe(
      `bytes 10-19/${videoBytes.byteLength}`,
    );
    expect(res.headers.get("content-length")).toBe("10");
    const chunk = await readResponseBytes(res);
    expect(chunk.toString("utf8")).toBe("ABCDEFGHIJ");

    // HEAD returns headers and zero body
    const headRes = await handleMediaRequest(
      new Request(url, { method: "HEAD" }),
      ["tours", LISTING_ID, BUNDLE_SHA, "video", "walkthrough-720p.mp4"],
      {
        lookupActiveBundle: fx.lookupActiveBundle,
        storage: fx.storage,
        publicBucket: fx.publicBucket,
      },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(
      String(videoBytes.byteLength),
    );
    expect((await readResponseBytes(headRes)).byteLength).toBe(0);

    // Unsatisfiable range returns 416
    const badRangeRes = await handleMediaRequest(
      new Request(url, {
        method: "GET",
        headers: { Range: "bytes=99999-100000" },
      }),
      ["tours", LISTING_ID, BUNDLE_SHA, "video", "walkthrough-720p.mp4"],
      {
        lookupActiveBundle: fx.lookupActiveBundle,
        storage: fx.storage,
        publicBucket: fx.publicBucket,
      },
    );
    expect(badRangeRes.status).toBe(416);
    expect(badRangeRes.headers.get("content-range")).toBe(
      `bytes */${videoBytes.byteLength}`,
    );
  });

  it("fails closed (404) on unpublished listings, unlisted manifest paths, bundle.json, and staging paths", async () => {
    const fx = await createFixture();

    // 1. Unlisted object in bucket must return 404
    const unlistedRes = await handleMediaRequest(
      new Request(
        `https://mirasa-tours.atumplatform.com/api/media/tours/${LISTING_ID}/${BUNDLE_SHA}/secret-unlisted.txt`,
      ),
      ["tours", LISTING_ID, BUNDLE_SHA, "secret-unlisted.txt"],
      {
        lookupActiveBundle: fx.lookupActiveBundle,
        storage: fx.storage,
        publicBucket: fx.publicBucket,
      },
    );
    expect(unlistedRes.status).toBe(404);

    // 2. bundle.json is never exposed
    const bundleJsonRes = await handleMediaRequest(
      new Request(
        `https://mirasa-tours.atumplatform.com/api/media/tours/${LISTING_ID}/${BUNDLE_SHA}/bundle.json`,
      ),
      ["tours", LISTING_ID, BUNDLE_SHA, "bundle.json"],
      {
        lookupActiveBundle: fx.lookupActiveBundle,
        storage: fx.storage,
        publicBucket: fx.publicBucket,
      },
    );
    expect(bundleJsonRes.status).toBe(404);

    // 3. Staging path is always rejected
    const stagingRes = await handleMediaRequest(
      new Request(
        `https://mirasa-tours.atumplatform.com/api/media/staging/pub-12345678/godot/index.wasm`,
      ),
      ["staging", "pub-12345678", "godot", "index.wasm"],
      {
        lookupActiveBundle: fx.lookupActiveBundle,
        storage: fx.storage,
        publicBucket: fx.publicBucket,
      },
    );
    expect(stagingRes.status).toBe(404);

    // 4. Unpublished / paused listing immediately returns 404
    fx.setPublished(false);
    const pausedRes = await handleMediaRequest(
      new Request(
        `https://mirasa-tours.atumplatform.com/api/media/tours/${LISTING_ID}/${BUNDLE_SHA}/godot/index.wasm`,
      ),
      ["tours", LISTING_ID, BUNDLE_SHA, "godot", "index.wasm"],
      {
        lookupActiveBundle: fx.lookupActiveBundle,
        storage: fx.storage,
        publicBucket: fx.publicBucket,
      },
    );
    expect(pausedRes.status).toBe(404);
  });

  it("computes deterministic bundle SHA-256 regardless of object key ordering", () => {
    const a = {
      schema: "mirasa.tour-bundle/1" as const,
      listing_key: LISTING_ID,
      site_id: "vn-hn-vop-zr3-1615",
      engine: { name: "godot" as const, version: "4.7.2" },
      bridge_protocol: "mirasa.tour/1" as const,
      source_commit: "49a3d09",
      created_at: "2026-12-21T09:00:00Z",
      initial_bytes: 1000,
      plan: { status: "estimated" as const, source: null },
      views: [{ id: "living", index: 0, label: { vi: "Phòng khách", en: "Living" } }],
      photos: [],
      poster: { path: "poster.jpg" as const, sha256: BUNDLE_SHA, bytes: 10, width: 640, height: 360 },
      og_image: { path: "og.jpg" as const, sha256: BUNDLE_SHA, bytes: 10, width: 1200 as const, height: 630 as const },
      files: manifestFiles,
    };
    const b = {
      files: manifestFiles,
      og_image: a.og_image,
      poster: a.poster,
      photos: [],
      views: a.views,
      plan: a.plan,
      initial_bytes: 1000,
      created_at: "2026-12-21T09:00:00Z",
      source_commit: "49a3d09",
      bridge_protocol: "mirasa.tour/1" as const,
      engine: { version: "4.7.2", name: "godot" as const },
      site_id: "vn-hn-vop-zr3-1615",
      listing_key: LISTING_ID,
      schema: "mirasa.tour-bundle/1" as const,
    };
    expect(computeBundleSha256(a)).toBe(computeBundleSha256(b));
  });
});

it("serves HUD discovery and maps public tour URLs only on the tour host", async () => {
  const tours = new URL(process.env.TOURS_ORIGIN || DEFAULT_TOURS_ORIGIN);
  const app = new URL(process.env.APP_ORIGIN || DEFAULT_APP_ORIGIN);
  const visit = async (path: string) => middleware(new NextRequest(new URL(path, tours), {
    headers: { host: tours.host, cookie: "secret=x" },
  }));
  expect(await (await visit("/hosts.json")).json()).toEqual({ origins: [app.origin] });
  expect((await visit("/api/ops/health")).status).toBe(404);
  expect((await visit("/signin")).status).toBe(404);
  const path = `/tours/${LISTING_ID}/${BUNDLE_SHA}/godot/index.html`;
  const res = await visit(path);
  expect(res.status).toBe(200);
  expect(res.headers.get("x-middleware-next")).toBe("1");
  expect(res.headers.has("x-frame-options")).toBe(false);
  expect(res.headers.has("x-middleware-request-cookie")).toBe(false);
  // App origin must never serve /tours/* in production
  const prevEnv = process.env.NODE_ENV;
  (process.env as Record<string, string | undefined>).NODE_ENV = "production";
  try {
    const appRes = await middleware(new NextRequest(new URL(path, app), {
      headers: { host: app.host },
    }));
    expect(appRes.status).toBe(404);
  } finally {
    (process.env as Record<string, string | undefined>).NODE_ENV = prevEnv;
  }
});

describe("Hot-path engine cache and aborted stream teardown", () => {
  it("caches validated engine approvals per driver and never caches missing engines", async () => {
    const storage = new MemoryStorageDriver();
    const otherStorage = new MemoryStorageDriver();
    const bucket = "mirasa-public";
    const files = Object.fromEntries(
      ENGINE_FILENAMES.map((name) => [
        name,
        {
          bytes: 16,
          sha256: sha256Hex(name),
          content_type: name.endsWith(".wasm") ? "application/wasm" : "application/javascript",
          br: { bytes: 8, sha256: sha256Hex(`${name}.br`) },
        },
      ]),
    ) as Record<(typeof ENGINE_FILENAMES)[number], { bytes: number; sha256: string; content_type: string; br: { bytes: number; sha256: string } }>;
    const engineId = computeEngineId(files);

    const spy = vi.spyOn(storage, "getObjectStream");
    // Missing engine is never cached
    expect(await loadApprovedEngine(storage, bucket, engineId)).toBeNull();
    expect(await loadApprovedEngine(storage, bucket, engineId)).toBeNull();
    expect(spy).toHaveBeenCalledTimes(2);

    // Once approved, subsequent reads hit cache (0 extra S3 calls) and stay isolated per driver
    await storage.putObject({
      bucket,
      key: buildPublicEngineInventoryKey(engineId),
      body: JSON.stringify({
        schema: "mirasa.engine/1",
        engine_id: engineId,
        godot_version: "4.7.2",
        template_sha256: "a".repeat(64),
        brotli: { version: "1.2.0", quality: 11, lgwin: 24 },
        files,
      }),
      contentType: "application/json",
    });
    expect((await loadApprovedEngine(storage, bucket, engineId))?.engine_id).toBe(engineId);
    expect((await loadApprovedEngine(storage, bucket, engineId))?.engine_id).toBe(engineId);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(await loadApprovedEngine(otherStorage, bucket, engineId)).toBeNull();
  });

  it("cancels upstream body immediately when client socket closes before streaming", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = Object.assign(new EventEmitter(), {
      destroyed: true,
      writableEnded: false,
      writableFinished: false,
      statusCode: 0,
      setHeader: vi.fn(),
      end: vi.fn(),
    });
    const req = { url: "/tours/a/b/c", method: "GET", headers: {} } as unknown as IncomingMessage;
    await sendFromHandler(req, res as unknown as ServerResponse, async () => new Response(body, { status: 200 }));
    expect(cancelled).toBe(true);
    expect(res.end).not.toHaveBeenCalled();
  });
});
