import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleStagingSignPost } from "@/app/api/ops/objects/staging-sign/handler";
import {
  handlePilotPublishPost,
  type ExistingBundleRow,
  type PilotListingRow,
  type PilotPublishCommitInput,
  type PilotPublishCommitResult,
  type PilotPublishRepo,
} from "@/app/api/ops/pilot/publish/handler";
import {
  OPS_INGRESS_HEADER,
  type OpsAuditInput,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import { sha256Buffer, sha256Hex } from "@/lib/security/verify";
import {
  canonicalizeJson,
  computeBundleSha256,
  contentTypeForAssetPath,
  MemoryStorageDriver,
  TourBundleManifestSchema,
  type TourBundleManifest,
} from "@/lib/storage";
import { handleMediaRequest } from "@/lib/storage/media-handler";

const REPO_ROOT = path.resolve(__dirname, "../..");
const CLI_BIN = path.join(REPO_ROOT, "ops/mirasa-ops/bin/mirasa-ops.mjs");
const WORK_VOLUME = "/Volumes/AtumRelease57/mirasa-work";
const WORK_TMP_BASE = existsSync(WORK_VOLUME)
  ? path.join(WORK_VOLUME, "tmp-a1")
  : path.join(os.tmpdir(), "mirasa-tmp-a1");

const TEST_INGRESS_SECRET = "test-ops-ingress-secret-a1-0123456789abcdef";
const TEST_PILOT_TOKEN = "mirasa-ops-pilot-token-0123456789abcdef";
const TEST_READONLY_TOKEN = "mirasa-ops-readonly-token-0123456789abcdef";
const TEST_PILOT_HASH = sha256Buffer(TEST_PILOT_TOKEN);
const TEST_READONLY_HASH = sha256Buffer(TEST_READONLY_TOKEN);

const PILOT_LISTING_ID = "0194b8e0-1615-7000-8000-000000000001";
const PILOT_SITE_ID = "vn-hn-vop-zr3-1615";
const PILOT_SLUG = "zr3-1615";

const ORIGINAL_ENV = { ...process.env };

/**
 * Create a real valid JPEG via Python Pillow or pure minimal JPEG binary,
 * optionally injecting APP1/EXIF (with GPSInfoIFD tag 0x8825) + APP1/XMP segments.
 */
function buildSyntheticJpeg(
  width: number,
  height: number,
  options: { withExifGps?: boolean; withXmp?: boolean } = {},
): Buffer {
  // Minimal valid JPEG structure: SOI + optional APP1(EXIF+GPS) + optional APP1(XMP) + SOF0 + SOS + EOI
  const chunks: Buffer[] = [Buffer.from([0xff, 0xd8])];

  // JFIF APP0
  const jfifPayload = Buffer.from([
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
    0x00, 0x00,
  ]);
  const app0Len = Buffer.alloc(2);
  app0Len.writeUInt16BE(jfifPayload.length + 2, 0);
  chunks.push(Buffer.from([0xff, 0xe0]), app0Len, jfifPayload);

  if (options.withExifGps) {
    // Build valid little-endian TIFF header + IFD0 with Orientation=1 (0x0112) & GPSInfoIFDPointer (0x8825)
    const exifHeader = Buffer.from("Exif\0\0", "ascii");
    const tiff = Buffer.alloc(8 + 2 + 2 * 12 + 4);
    tiff.write("II", 0, "ascii");
    tiff.writeUInt16LE(0x002a, 2);
    tiff.writeUInt32LE(8, 4); // IFD0 offset = 8
    tiff.writeUInt16LE(2, 8); // 2 entries
    // Entry 1: Orientation (0x0112), SHORT(3), count=1, value=1
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(1, 18);
    // Entry 2: GPSInfoIFDPointer (0x8825), LONG(4), count=1, value=40
    tiff.writeUInt16LE(0x8825, 22);
    tiff.writeUInt16LE(4, 24);
    tiff.writeUInt32LE(1, 26);
    tiff.writeUInt32LE(40, 30);
    tiff.writeUInt32LE(0, 34); // next IFD = 0

    const app1Payload = Buffer.concat([exifHeader, tiff]);
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(app1Payload.length + 2, 0);
    chunks.push(Buffer.from([0xff, 0xe1]), lenBuf, app1Payload);
  }

  if (options.withXmp) {
    const xmpPayload = Buffer.from(
      "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><rdf:RDF>GPSLatitude=21.0</rdf:RDF></x:xmpmeta>",
      "ascii",
    );
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(xmpPayload.length + 2, 0);
    chunks.push(Buffer.from([0xff, 0xe1]), lenBuf, xmpPayload);
  }

  // SOF0 (Baseline DCT) with width & height
  const sofPayload = Buffer.alloc(11);
  sofPayload[0] = 8; // precision
  sofPayload.writeUInt16BE(height, 1);
  sofPayload.writeUInt16BE(width, 3);
  sofPayload[5] = 1; // 1 component
  sofPayload[6] = 1;
  sofPayload[7] = 0x11;
  sofPayload[8] = 0;
  const sofLen = Buffer.alloc(2);
  sofLen.writeUInt16BE(sofPayload.length + 2, 0);
  chunks.push(Buffer.from([0xff, 0xc0]), sofLen, sofPayload);

  // SOS + minimal scan byte + EOI
  chunks.push(
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
    Buffer.from([0x00]),
    Buffer.from([0xff, 0xd9]),
  );

  return Buffer.concat(chunks);
}

class InMemoryPilotRepo implements PilotPublishRepo {
  pilotSlug: string | null = PILOT_SLUG;
  listings = new Map<string, PilotListingRow>();
  bundlesByKey = new Map<string, ExistingBundleRow>();
  bundlesById = new Map<string, ExistingBundleRow & { manifest: TourBundleManifest }>();
  dossiers: Array<{ listingId: string; version: number; body: Record<string, unknown> }> = [];
  audits: Array<{ actor: string; action: string; subjectId: string; detail: unknown }> = [];

  constructor() {
    this.listings.set(PILOT_SLUG, {
      id: PILOT_LISTING_ID,
      propertyId: PILOT_LISTING_ID,
      slug: PILOT_SLUG,
      siteId: PILOT_SITE_ID,
      status: "draft",
      currentBundleId: null,
      dossierVersion: 0,
    });
  }

  async getPilotListingSlug(): Promise<string | null> {
    return this.pilotSlug;
  }

  async findListingBySlug(slug: string): Promise<PilotListingRow | null> {
    return this.listings.get(slug) ?? null;
  }

  async findBundleByPublicationKey(
    publicationKey: string,
  ): Promise<ExistingBundleRow | null> {
    return this.bundlesByKey.get(publicationKey) ?? null;
  }

  async reservePromotion(): Promise<string> {
    return "reserved";
  }

  async commitPilotPublish(
    input: PilotPublishCommitInput,
  ): Promise<PilotPublishCommitResult> {
    const existing = this.bundlesByKey.get(input.publicationKey);
    const listing = [...this.listings.values()].find(
      (l) => l.id === input.listingId,
    )!;

    if (existing) {
      if (existing.approvedInputSha256 !== input.approvedInputSha256) {
        return { outcome: "conflict" };
      }
      return {
        outcome: "idempotent",
        bundleId: existing.id,
        version: existing.version,
        dossierVersion: listing.dossierVersion,
        bundleSha256: existing.contentSha256,
        publicationKey: existing.publicationKey,
        storagePrefix: existing.storagePrefix,
      };
    }

    const version =
      [...this.bundlesByKey.values()].filter(
        (b) => b.listingId === input.listingId,
      ).length + 1;
    const bundleId = `00000000-0000-4000-8000-${String(version).padStart(12, "0")}`;
    const row: ExistingBundleRow = {
      id: bundleId,
      listingId: input.listingId,
      version,
      contentSha256: input.bundleSha256,
      storagePrefix: input.publicPrefix,
      publicationKey: input.publicationKey,
      approvedInputSha256: input.approvedInputSha256,
      initialBytes: input.manifest.initial_bytes,
    };

    this.bundlesByKey.set(input.publicationKey, row);
    this.bundlesById.set(bundleId, { ...row, manifest: input.manifest });

    listing.currentBundleId = bundleId;
    listing.dossierVersion += 1;
    listing.status = "published";

    this.dossiers.push({
      listingId: input.listingId,
      version: listing.dossierVersion,
      body: input.dossierOverride ?? { slug: input.slug, version: listing.dossierVersion },
    });

    this.audits.push({
      actor: input.actor,
      action: "ops.pilot.publish",
      subjectId: input.listingId,
      detail: { bundleId, version, publicationKey: input.publicationKey },
    });

    return {
      outcome: "created",
      bundleId,
      version,
      dossierVersion: listing.dossierVersion,
      bundleSha256: input.bundleSha256,
      publicationKey: input.publicationKey,
      storagePrefix: input.publicPrefix,
    };
  }
}

const mockTokenLookup: OpsTokenLookup = async (hash) => {
  if (hash.equals(TEST_PILOT_HASH)) {
    return {
      id: "00000000-0000-4000-8000-000000000101",
      name: "operator-pilot-cli",
      capabilities: ["ops.pilot.publish", "ops.job.publish"],
    };
  }
  if (hash.equals(TEST_READONLY_HASH)) {
    return {
      id: "00000000-0000-4000-8000-000000000102",
      name: "operator-readonly",
      capabilities: ["ops.queue.read"],
    };
  }
  return null;
};

function makeFixtureBuildAndManifest(options: { photoWithExif?: boolean } = {}) {
  const html = Buffer.from("<!doctype html><html><body>ZR3</body></html>", "utf8");
  const js = Buffer.from("console.log('godot');", "utf8");
  const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const pck = Buffer.from("GDPC-pack-data", "utf8");
  const blueprint = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const photo = buildSyntheticJpeg(1600, 1200, {
    withExifGps: Boolean(options.photoWithExif),
  });
  const poster = buildSyntheticJpeg(1280, 720);
  const og = buildSyntheticJpeg(1200, 630);

  const photoSha = sha256Hex(photo);
  const photoPath = `godot/photos/${photoSha}.jpg`;

  const fileBuffers = new Map<string, Buffer>([
    ["godot/index.html", html],
    ["godot/index.js", js],
    ["godot/index.wasm", wasm],
    ["godot/index.pck", pck],
    ["godot/blueprint.png", blueprint],
    [photoPath, photo],
    ["poster.jpg", poster],
    ["og.jpg", og],
  ]);

  const files = [...fileBuffers.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([filePath, buf]) => ({
      path: filePath,
      bytes: buf.byteLength,
      sha256: sha256Hex(buf),
      content_type: contentTypeForAssetPath(filePath),
    }));

  const manifest: TourBundleManifest = {
    schema: "mirasa.tour-bundle/1",
    listing_key: PILOT_LISTING_ID,
    site_id: PILOT_SITE_ID,
    bundle_version: 1,
    engine: { name: "godot", version: "4.7.2" },
    bridge_protocol: "mirasa.tour/1",
    source_commit: "49a3d09",
    created_at: "2026-12-21T09:00:00+07:00",
    initial_bytes:
      html.byteLength +
      js.byteLength +
      wasm.byteLength +
      pck.byteLength +
      blueprint.byteLength,
    plan: {
      status: "verified",
      source: {
        title: "Published ZR3 sheet, floors 10-12 and 14-30",
        sheet: "ZR3 floors 10-12 and 14-30",
        stack: "CH15",
        checked_at: "2026-12-21",
      },
    },
    views: [
      { id: "living", index: 0, label: { vi: "Phòng khách", en: "Living room" } },
    ],
    photos: [
      {
        id: photoSha,
        order: 1,
        path: photoPath,
        sha256: photoSha,
        bytes: photo.byteLength,
        width: 1600,
        height: 1200,
        label: { vi: "Phòng khách", en: "Living room" },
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

  return { fileBuffers, manifest };
}

async function stageBundleInStorage(
  storage: MemoryStorageDriver,
  stagingPrefix: string,
  fileBuffers: Map<string, Buffer>,
  manifest: TourBundleManifest,
) {
  for (const [relPath, buf] of fileBuffers.entries()) {
    await storage.putObject({
      bucket: "mirasa-private",
      key: `${stagingPrefix}${relPath}`,
      body: buf,
      contentType: contentTypeForAssetPath(relPath),
    });
  }
  await storage.putObject({
    bucket: "mirasa-private",
    key: `${stagingPrefix}bundle.json`,
    body: Buffer.from(canonicalizeJson(manifest), "utf8"),
    contentType: "application/json; charset=utf-8",
  });
}

describe("Ops Staging Sign & Pilot Publish API", () => {
  beforeEach(() => {
    process.env.OPS_INGRESS_SECRET = TEST_INGRESS_SECRET;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("enforces dual-gate ops auth on staging-sign and issues scoped staging URLs without logging URLs", async () => {
    const storage = new MemoryStorageDriver();
    const audits: OpsAuditInput[] = [];
    const payload = {
      publication_id: "pub-12345678",
      objects: [
        {
          path: "godot/index.wasm",
          content_type: "application/wasm",
          bytes: 8,
          sha256: "a".repeat(64),
        },
      ],
    };

    // Missing ingress header -> 404
    const res404 = await handleStagingSignPost(
      new Request("https://mirasa.atumplatform.com/api/ops/objects/staging-sign", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_PILOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
      { lookupToken: mockTokenLookup, storage },
    );
    expect(res404.status).toBe(404);

    // Wrong capability -> 403
    const res403 = await handleStagingSignPost(
      new Request("https://tailnet:8846/api/ops/objects/staging-sign", {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${TEST_READONLY_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
      { lookupToken: mockTokenLookup, storage },
    );
    expect(res403.status).toBe(403);

    // Path traversal rejected -> 400
    const resTraversal = await handleStagingSignPost(
      new Request("https://tailnet:8846/api/ops/objects/staging-sign", {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${TEST_PILOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          publication_id: "pub-12345678",
          objects: [
            {
              path: "../escape.wasm",
              content_type: "application/wasm",
              bytes: 8,
              sha256: "a".repeat(64),
            },
          ],
        }),
      }),
      { lookupToken: mockTokenLookup, storage },
    );
    expect(resTraversal.status).toBe(400);

    // Valid scoped sign -> 200
    const res200 = await handleStagingSignPost(
      new Request("https://tailnet:8846/api/ops/objects/staging-sign", {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${TEST_PILOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
      {
        lookupToken: mockTokenLookup,
        storage,
        privateBucket: "mirasa-private",
        recordAudit: async (entry) => {
          audits.push(entry);
        },
      },
    );
    expect(res200.status).toBe(200);
    const body = (await res200.json()) as {
      ok: boolean;
      staging_prefix: string;
      uploads: Array<{ key: string; url: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.staging_prefix).toBe("staging/pub-12345678/");
    expect(body.uploads[0].key).toBe("staging/pub-12345678/godot/index.wasm");
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0])).not.toContain("X-Amz-Signature");
  });

  it("enforces dual-gate ops auth, rejects non-pilot slugs, promotes immutable objects, and enforces idempotency + 409 conflict", async () => {
    const storage = new MemoryStorageDriver();
    const repo = new InMemoryPilotRepo();
    const { fileBuffers, manifest } = makeFixtureBuildAndManifest();
    const stagingPrefix = "staging/pub-pilot001/";
    await stageBundleInStorage(storage, stagingPrefix, fileBuffers, manifest);

    // 1. Missing ingress header -> 404
    const noIngress = await handlePilotPublishPost(
      new Request("https://mirasa.atumplatform.com/api/ops/pilot/publish", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_PILOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          slug: PILOT_SLUG,
          staging_prefix: stagingPrefix,
          manifest,
        }),
      }),
      { lookupToken: mockTokenLookup, repo, storage },
    );
    expect(noIngress.status).toBe(404);

    // 2. Non-pilot slug rejected with 403
    const nonPilot = await handlePilotPublishPost(
      new Request("https://tailnet:8846/api/ops/pilot/publish", {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${TEST_PILOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          slug: "some-other-listing",
          staging_prefix: stagingPrefix,
          manifest,
        }),
      }),
      { lookupToken: mockTokenLookup, repo, storage },
    );
    expect(nonPilot.status).toBe(403);

    // 3. First valid publish -> 201 + promotes to public/tours/<listingId>/<bundleSha>/
    const firstPublish = await handlePilotPublishPost(
      new Request("https://tailnet:8846/api/ops/pilot/publish", {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${TEST_PILOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          slug: PILOT_SLUG,
          staging_prefix: stagingPrefix,
          manifest,
          dossier: { schema: "mirasa.listing/1", slug: PILOT_SLUG },
        }),
      }),
      {
        lookupToken: mockTokenLookup,
        repo,
        storage,
        privateBucket: "mirasa-private",
        publicBucket: "mirasa-public",
      },
    );
    expect(firstPublish.status).toBe(201);
    const firstBody = (await firstPublish.json()) as Record<string, unknown>;
    const expectedSha = computeBundleSha256(manifest);
    expect(firstBody.ok).toBe(true);
    expect(firstBody.idempotent).toBe(false);
    expect(firstBody.bundle_sha256).toBe(expectedSha);
    expect(firstBody.storage_prefix).toBe(
      `public/tours/${PILOT_LISTING_ID}/${expectedSha}/`,
    );
    expect(repo.audits).toHaveLength(1);
    expect(repo.dossiers).toHaveLength(1);

    // Verify promoted WASM object exists in public bucket
    expect(
      storage.getBuffer(
        "mirasa-public",
        `public/tours/${PILOT_LISTING_ID}/${expectedSha}/godot/index.wasm`,
      ),
    ).not.toBeNull();

    // 4. Repeat same-key publish with identical payload -> 200 idempotent (zero new rows!)
    const repeatPublish = await handlePilotPublishPost(
      new Request("https://tailnet:8846/api/ops/pilot/publish", {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${TEST_PILOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          slug: PILOT_SLUG,
          staging_prefix: stagingPrefix,
          manifest,
          dossier: { schema: "mirasa.listing/1", slug: PILOT_SLUG },
        }),
      }),
      {
        lookupToken: mockTokenLookup,
        repo,
        storage,
        privateBucket: "mirasa-private",
        publicBucket: "mirasa-public",
      },
    );
    expect(repeatPublish.status).toBe(200);
    const repeatBody = (await repeatPublish.json()) as Record<string, unknown>;
    expect(repeatBody.idempotent).toBe(true);
    expect(repeatBody.bundle_id).toBe(firstBody.bundle_id);
    expect(repo.bundlesByKey.size).toBe(1);
    expect(repo.audits).toHaveLength(1);

    // 5. Same publication key with changed payload -> 409 conflict!
    const conflictPublish = await handlePilotPublishPost(
      new Request("https://tailnet:8846/api/ops/pilot/publish", {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${TEST_PILOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          slug: PILOT_SLUG,
          staging_prefix: stagingPrefix,
          manifest,
          dossier: {
            schema: "mirasa.listing/1",
            slug: PILOT_SLUG,
            tampered: true,
          },
        }),
      }),
      {
        lookupToken: mockTokenLookup,
        repo,
        storage,
        privateBucket: "mirasa-private",
        publicBucket: "mirasa-public",
      },
    );
    expect(conflictPublish.status).toBe(409);
  });

  it("rejects staged photos carrying EXIF/GPS metadata on the server with 422", async () => {
    const storage = new MemoryStorageDriver();
    const repo = new InMemoryPilotRepo();
    const { fileBuffers, manifest } = makeFixtureBuildAndManifest({
      photoWithExif: true,
    });
    const stagingPrefix = "staging/pub-exif0001/";
    await stageBundleInStorage(storage, stagingPrefix, fileBuffers, manifest);

    const res = await handlePilotPublishPost(
      new Request("https://tailnet:8846/api/ops/pilot/publish", {
        method: "POST",
        headers: {
          [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
          Authorization: `Bearer ${TEST_PILOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          slug: PILOT_SLUG,
          staging_prefix: stagingPrefix,
          manifest,
        }),
      }),
      {
        lookupToken: mockTokenLookup,
        repo,
        storage,
        privateBucket: "mirasa-private",
        publicBucket: "mirasa-public",
      },
    );

    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("staged_photo_metadata_violation");
  });
});

describe("mirasa-ops CLI: sanitize -> verify-export -> publish --pilot", () => {
  let tmpRoot: string;

  beforeEach(() => {
    process.env.OPS_INGRESS_SECRET = TEST_INGRESS_SECRET;
    mkdirSync(WORK_TMP_BASE, { recursive: true });
    tmpRoot = mkdtempSync(path.join(WORK_TMP_BASE, "cli-test-"));
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function createExportFixtureDir(
    dirName: string,
    photoBuf: Buffer,
    options: { corruptDigest?: boolean } = {},
  ): string {
    const buildDir = path.join(tmpRoot, dirName);
    const godotDir = path.join(buildDir, "godot");
    const photosDir = path.join(godotDir, "photos");
    const nativeDir = path.join(buildDir, "MirasaAAA");
    mkdirSync(photosDir, { recursive: true });
    mkdirSync(nativeDir, { recursive: true });

    const photoSha = options.corruptDigest ? "0".repeat(64) : sha256Hex(photoBuf);
    writeFileSync(path.join(godotDir, "index.html"), "<!doctype html><html></html>");
    writeFileSync(path.join(godotDir, "index.js"), "console.log('ok');");
    writeFileSync(
      path.join(godotDir, "index.wasm"),
      Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );
    writeFileSync(path.join(godotDir, "index.pck"), "GDPC-test");
    writeFileSync(
      path.join(godotDir, "blueprint.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    writeFileSync(path.join(photosDir, `${photoSha}.jpg`), photoBuf);

    // Clean poster.jpg & 1200x630 og.jpg
    writeFileSync(path.join(buildDir, "poster.jpg"), buildSyntheticJpeg(1280, 720));
    writeFileSync(path.join(buildDir, "og.jpg"), buildSyntheticJpeg(1200, 630));

    writeFileSync(
      path.join(nativeDir, "unit_frame.json"),
      JSON.stringify(
        {
          site: { id: PILOT_SITE_ID, title: "Zurich 3 · 1615" },
          views: [["living", [0, 1.5, 0], [0, 1.5, -2], 67]],
          photos: [
            {
              src: `photos/${photoSha}.jpg`,
              label: "Living room",
              view: "living",
            },
          ],
        },
        null,
        2,
      ),
    );

    return buildDir;
  }

  it("FAILS verify-export & publish --dry-run on EXIF/GPS/XMP image, then PASSES after mirasa-ops sanitize", () => {
    const rawMediaDir = path.join(tmpRoot, "raw-media");
    const sanitizedMediaDir = path.join(tmpRoot, "clean-media");
    mkdirSync(rawMediaDir, { recursive: true });

    const dirtyPhoto = buildSyntheticJpeg(1600, 1200, {
      withExifGps: true,
      withXmp: true,
    });
    writeFileSync(path.join(rawMediaDir, "living.jpg"), dirtyPhoto);

    // 1. Export staged with dirty EXIF+GPS+XMP photo MUST FAIL verify-export AND publish --dry-run
    const dirtyBuild = createExportFixtureDir("dirty-build", dirtyPhoto);

    const verifyDirty = spawnSync(
      process.execPath,
      [CLI_BIN, "verify-export", dirtyBuild, "--json"],
      { encoding: "utf8" },
    );
    expect(verifyDirty.status).toBe(1);
    const verifyDirtyJson = JSON.parse(verifyDirty.stdout);
    expect(verifyDirtyJson.ok).toBe(false);
    expect(verifyDirtyJson.summary.metadataViolations.length).toBeGreaterThan(0);

    const dryRunDirty = spawnSync(
      process.execPath,
      [CLI_BIN, "publish", "--pilot", dirtyBuild, "--dry-run"],
      { encoding: "utf8" },
    );
    expect(dryRunDirty.status).toBe(1);
    expect(dryRunDirty.stderr).toContain("Metadata violation");

    // 2. Run mirasa-ops sanitize <rawMediaDir> <sanitizedMediaDir>
    const sanitizeOut = execFileSync(
      process.execPath,
      [CLI_BIN, "sanitize", rawMediaDir, sanitizedMediaDir, "--json"],
      { encoding: "utf8" },
    );
    const sanitizeJson = JSON.parse(sanitizeOut);
    expect(sanitizeJson.photos).toHaveLength(1);
    expect(sanitizeJson.photos[0].exifStripped).toBe(true);

    // 3. Re-stage sanitized photo into clean build -> verify-export & publish --dry-run MUST PASS!
    const cleanPhotoBuf = readFileSync(path.join(sanitizedMediaDir, "living.jpg"));
    const cleanBuild = createExportFixtureDir("clean-build", cleanPhotoBuf);

    const verifyClean = spawnSync(
      process.execPath,
      [CLI_BIN, "verify-export", cleanBuild, "--json"],
      { encoding: "utf8" },
    );
    expect(verifyClean.status).toBe(0);
    const verifyCleanJson = JSON.parse(verifyClean.stdout);
    expect(verifyCleanJson.ok).toBe(true);
    expect(verifyCleanJson.summary.metadataViolations).toHaveLength(0);

    const dryRunClean = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        "publish",
        "--pilot",
        cleanBuild,
        "--dry-run",
        "--plan-status",
        "verified",
        "--plan-title",
        "Published ZR3 sheet",
        "--plan-checked-at",
        "2026-12-21",
        "--source-commit",
        "49a3d09",
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(dryRunClean.status).toBe(0);
    const dryRunJson = JSON.parse(dryRunClean.stdout);
    expect(dryRunJson.ok).toBe(true);
    expect(dryRunJson.dryRun).toBe(true);
    // Validate emitted bundle.json strictly against contracts/mirasa.tour-bundle-1.schema.json Zod schema
    const validated = TourBundleManifestSchema.safeParse(dryRunJson.manifest);
    expect(validated.success).toBe(true);
    expect(
      dryRunJson.manifest.files.some((f: { path: string }) => f.path === "bundle.json"),
    ).toBe(false);
  });

  it("FAILS verify-export on unit.photos[].src digest mismatch", () => {
    const cleanPhoto = buildSyntheticJpeg(1600, 1200);
    const badDigestBuild = createExportFixtureDir("bad-digest", cleanPhoto, {
      corruptDigest: true,
    });
    const res = spawnSync(
      process.execPath,
      [CLI_BIN, "verify-export", badDigestBuild, "--json"],
      { encoding: "utf8" },
    );
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.summary.digestMismatches.length).toBeGreaterThan(0);
  });

  it("runs full CLI live publish -> staging-sign -> S3 PUT -> pilot/publish -> gated /api/media streaming", async () => {
    const cleanPhoto = buildSyntheticJpeg(1600, 1200);
    const cleanBuild = createExportFixtureDir("e2e-build", cleanPhoto);

    const storage = new MemoryStorageDriver();
    const repo = new InMemoryPilotRepo();

    // Load publishPilot dynamically from ops/mirasa-ops/src/publish.mjs
    const publishModPath = path.join(REPO_ROOT, "ops/mirasa-ops/src/publish.mjs");
    const { publishPilot } = (await import(publishModPath)) as {
      publishPilot: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/ops/objects/staging-sign")) {
        return handleStagingSignPost(new Request(url, init), {
          lookupToken: mockTokenLookup,
          storage,
          privateBucket: "mirasa-private",
          recordAudit: async () => undefined,
        });
      }

      if (url.endsWith("/api/ops/pilot/publish")) {
        return handlePilotPublishPost(new Request(url, init), {
          lookupToken: mockTokenLookup,
          repo,
          storage,
          privateBucket: "mirasa-private",
          publicBucket: "mirasa-public",
        });
      }

      if (method === "PUT" && url.startsWith("https://mirasa-uploads.test/")) {
        const parsed = new URL(url);
        const parts = parsed.pathname.replace(/^\/+/, "").split("/");
        const bucket = decodeURIComponent(parts[0]);
        const key = parts
          .slice(1)
          .map((s) => decodeURIComponent(s))
          .join("/");
        const headers = new Headers(init?.headers);
        const body = init?.body as Buffer;
        await storage.putObject({
          bucket,
          key,
          body,
          contentType: headers.get("content-type") || "application/octet-stream",
        });
        return new Response(null, { status: 200 });
      }

      throw new Error(`Unexpected fetch in E2E test: ${method} ${url}`);
    };

    const published = await publishPilot({
      buildDir: cleanBuild,
      dryRun: false,
      apiUrl: "https://tailnet.local:8846",
      token: TEST_PILOT_TOKEN,
      ingressSecret: TEST_INGRESS_SECRET,
      slug: PILOT_SLUG,
      listingKey: PILOT_LISTING_ID,
      sourceCommit: "49a3d09",
      fetchImpl: mockFetch,
    });

    expect(published.ok).toBe(true);
    const bundleSha = String(published.bundle_sha256);
    const bundleId = String(published.bundle_id);
    const bundleRecord = repo.bundlesById.get(bundleId)!;

    // Now fetch the promoted WASM through the gated /api/media route!
    const mediaRes = await handleMediaRequest(
      new Request(
        `https://mirasa-tours.atumplatform.com/api/media/tours/${PILOT_LISTING_ID}/${bundleSha}/godot/index.wasm`,
      ),
      ["tours", PILOT_LISTING_ID, bundleSha, "godot", "index.wasm"],
      {
        storage,
        publicBucket: "mirasa-public",
        lookupActiveBundle: async (lId, sha) => {
          const listing = repo.listings.get(PILOT_SLUG);
          if (
            !listing ||
            listing.status !== "published" ||
            listing.id !== lId ||
            bundleRecord.contentSha256 !== sha
          ) {
            return null;
          }
          return {
            listingId: lId,
            propertyId: lId,
            bundleId,
            contentSha256: sha,
            storagePrefix: bundleRecord.storagePrefix,
            files: bundleRecord.manifest.files,
          };
        },
      },
    );

    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("content-type")).toBe("application/wasm");
  });
});
