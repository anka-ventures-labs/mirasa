/**
 * Isolated delivery integration (docs/TURNKEY_ENGINE_PLAN.md §2.2, §5.1).
 *
 * Negotiation, the shared engine route, both publication paths and the revocation matrix. The
 * last describe block runs the job publication and every revoke transition on a real
 * PostgreSQL 17, through the real handlers and the database's own `public_asset_lookup`.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { NextRequest } from "next/server";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleOpsJobPublishPost } from "@/app/api/ops/jobs/[id]/publish/handler";
import { buildDossierMediaAndTour } from "@/app/api/ops/jobs/shared";
import { handleOpsListingRollbackPost } from "@/app/api/ops/listings/[slug]/rollback/handler";
import { handleOpsListingRotatePost } from "@/app/api/ops/listings/[slug]/rotate/handler";
import { handleOpsListingUnpublishPost } from "@/app/api/ops/listings/[slug]/unpublish/handler";
import {
  handlePilotPublishPost, type ExistingBundleRow, type PilotPublishCommitInput, type PilotPublishRepo,
} from "@/app/api/ops/pilot/publish/handler";
import { runListingCommand, type ListingCommand } from "@/lib/account/listings";
import { closeAllPools } from "@/lib/db/pool";
import { buildFrozenIntakeBundle } from "@/lib/intake";
import { OPS_INGRESS_HEADER } from "@/lib/ops/auth";
import { recompilePropertyDossiers } from "@/lib/questions/dossier-builder";
import { completeAccountSignup } from "@/lib/referrals";
import { sha256Hex } from "@/lib/security/verify";
import {
  buildPublicEngineInventoryKey, buildPublicEngineKey, buildPublicEngineSidecarKey, buildPublicTourKey, canonicalizeJson,
  computeBundleSha256, computeEngineId, contentTypeForAssetPath, ENGINE_FILENAMES, loadApprovedEngine, MemoryStorageDriver,
  parsePublicEnginePath, parsePublicMediaRouteSegments, S3StorageDriver, sidecarPathFor, TourBundleManifestSchema,
  type CopyObjectInput, type CopyObjectResult, type GetObjectStreamInput, type TourBundleManifest,
} from "@/lib/storage";
import { chooseEncoding, clientAcceptEncoding } from "@/lib/storage/content-encoding";
import { handleEngineRequest } from "@/lib/storage/engine-handler";
import { handleMediaRequest, type ActiveBundleLookup } from "@/lib/storage/media-handler";
import { SIDECAR_LIMITS, verifyStagedBundle } from "@/lib/storage/publish-bundle";
import { middleware } from "@/middleware";
import engineRoute from "@/pages/api/engine/[...path]";
import mediaRoute from "@/pages/api/media/[...path]";
import nextConfig from "../next.config";
import { runMigrations } from "../scripts/migrate.mjs";
import { readEngineExport, releaseEngine, type EngineStore } from "../scripts/release-engine.mjs";
import { seedSession } from "./session-fixture";

const PUBLIC = "mirasa-public";
const PRIVATE = "mirasa-private";
const INGRESS = "delivery-ops-ingress-secret-0123456789abcdef";
const TOURS = "https://tours.delivery.test";
const APP = "https://app.delivery.test";
const TEMPLATE_SHA = sha256Hex("the pinned template");
const TRUSTED = "TRUSTED_CLIENT_ACCEPT_ENCODING_HEADER";
const PILOT_ID = "0194b8e0-1615-7000-8000-000000000001";
const SITE = "vn-hn-delivery";
const savedEnv = { ...process.env };

const br = (data: Buffer) => brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
const body = async (res: Response) => Buffer.from(await res.arrayBuffer());

function restoreEnv() {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
}

function useOrigins() {
  Object.assign(process.env, { TOURS_ORIGIN: TOURS, APP_ORIGIN: APP, OPS_INGRESS_SECRET: INGRESS });
}

// ---------------------------------------------------------------------------
// Fixtures: one engine, and exports that use it or carry their own
// ---------------------------------------------------------------------------
const ENGINE_BYTES: Record<(typeof ENGINE_FILENAMES)[number], Buffer> = {
  "index.audio.position.worklet.js": Buffer.from("/* position */".repeat(20)),
  "index.audio.worklet.js": Buffer.from("/* worklet */".repeat(20)),
  "index.js": Buffer.from("class Engine {}\n".repeat(40)),
  "index.wasm": Buffer.concat([Buffer.from("\0asm"), Buffer.alloc(4000, 7)]),
};
const facts = (data: Buffer) => ({ bytes: data.byteLength, sha256: sha256Hex(data) });
const ENGINE_ID = computeEngineId(
  Object.fromEntries(ENGINE_FILENAMES.map((n) => [n, facts(ENGINE_BYTES[n])])) as Record<(typeof ENGINE_FILENAMES)[number], { bytes: number; sha256: string }>);

/** What `foundation/export_web.py --profile delivery` leaves in BUILD/delivery for the engine. */
function writeEngineExport(dir: string, change: (manifest: Record<string, unknown>) => void = () => undefined) {
  const folder = path.join(dir, "engine", ENGINE_ID);
  mkdirSync(folder, { recursive: true });
  const files: Record<string, unknown> = {};
  for (const name of ENGINE_FILENAMES) {
    writeFileSync(path.join(folder, name), ENGINE_BYTES[name]);
    writeFileSync(path.join(folder, `${name}.br`), br(ENGINE_BYTES[name]));
    files[name] = {
      ...facts(ENGINE_BYTES[name]), br: facts(br(ENGINE_BYTES[name])),
      content_type: name.endsWith(".wasm") ? "application/wasm" : "application/javascript",
    };
  }
  const manifest: Record<string, unknown> = {
    schema: "mirasa.engine/1", engine_id: ENGINE_ID, godot_version: "4.7.2.stable", template_sha256: TEMPLATE_SHA,
    brotli: { version: "1.2.0", quality: 11, lgwin: 24 }, files,
  };
  change(manifest);
  writeFileSync(path.join(dir, "engine_manifest.json"), JSON.stringify(manifest, null, 2));
  return folder;
}

function engineStore(storage: MemoryStorageDriver): EngineStore {
  return {
    get: async (key) => storage.getBuffer(PUBLIC, key),
    async putNew(key, data, contentType) {
      if (storage.getBuffer(PUBLIC, key)) throw new Error(`exists: ${key}`);
      await storage.putObject({ bucket: PUBLIC, key, body: data, contentType });
    },
  };
}

const tempDirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mirasa-delivery-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => tempDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

async function approveEngine(storage: MemoryStorageDriver) {
  const dir = tempDir();
  writeEngineExport(dir);
  return releaseEngine({ dir, templateSha256: TEMPLATE_SHA, store: engineStore(storage), write: true });
}

/** SOI, JFIF, SOF0, SOS, EOI: enough for the staged-photo check. */
function jpeg(width: number, height: number): Buffer {
  const u16 = (n: number) => [n >> 8, n & 0xff];
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xc0, 0, 17, 8, ...u16(height), ...u16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0, 0, 0xff, 0xd9,
  ]);
}

const sharedShell = (id: string, over: Record<string, unknown> = {}) =>
  `<!doctype html>\n<script src="/engine/${id}/index.js"></script>\n<script>\nconst GODOT_CONFIG = ${JSON.stringify({ executable: `/engine/${id}/index`, mainPack: "index.pck", ...over })};\n</script>\n`;

interface ExportOptions {
  listingKey?: string;
  shell?: string;
  packs?: boolean;
  sidecars?: boolean;
  /** Change files after the sidecars were made from them. */
  tamper?: (buffers: Map<string, Buffer>) => void;
}

function makeExport(variant: string, options: ExportOptions = {}) {
  const buffers = new Map<string, Buffer>([
    ["godot/index.html", Buffer.from(options.shell ?? `<!doctype html><title>${variant}</title>${"<p>tour</p>".repeat(50)}`)],
    ...ENGINE_FILENAMES.map((n) => [`godot/${n}`, ENGINE_BYTES[n]] as [string, Buffer]),
    ["godot/index.pck", Buffer.from(`GDPC ${variant} `.repeat(300))],
    ["godot/blueprint.png", Buffer.from("png")],
    ["poster.jpg", jpeg(1280, 720)],
    ["og.jpg", jpeg(1200, 630)],
  ]);
  if (options.packs) {
    for (const size of ["mobile", "desktop"]) buffers.set(`godot/unit.${size}.pck`, Buffer.from(`GDPC ${size} ${variant} `.repeat(300)));
  }
  if (options.sidecars !== false) {
    for (const [name, data] of [...buffers]) {
      const sidecar = sidecarPathFor(name);
      if (sidecar) buffers.set(sidecar, br(data));
    }
  }
  options.tamper?.(buffers);
  const file = (p: string) => facts(buffers.get(p)!);
  const manifest: TourBundleManifest = {
    schema: "mirasa.tour-bundle/1", listing_key: options.listingKey ?? PILOT_ID, site_id: SITE,
    engine: { name: "godot", version: "4.7.2" }, bridge_protocol: "mirasa.tour/1", source_commit: "49a3d09",
    created_at: "2026-12-21T09:00:00+07:00", initial_bytes: 100, plan: { status: "estimated", source: null },
    views: [{ id: "living", index: 0, label: { vi: "Phòng khách", en: "Living room" } }], photos: [],
    poster: { path: "poster.jpg", ...file("poster.jpg"), width: 1280, height: 720 },
    og_image: { path: "og.jpg", ...file("og.jpg"), width: 1200, height: 630 },
    files: [...buffers.keys()].sort().map((p) => ({ path: p, ...file(p), content_type: contentTypeForAssetPath(p) })),
  };
  return { buffers, manifest, sha: computeBundleSha256(manifest) };
}
type Export = ReturnType<typeof makeExport>;

async function stage(storage: MemoryStorageDriver, b: Export) {
  const prefix = `staging/pub-${randomUUID()}/`;
  for (const [p, data] of b.buffers) {
    await storage.putObject({ bucket: PRIVATE, key: `${prefix}${p}`, body: data, contentType: contentTypeForAssetPath(p) });
  }
  await storage.putObject({ bucket: PRIVATE, key: `${prefix}bundle.json`, body: canonicalizeJson(b.manifest), contentType: "application/json" });
  return prefix;
}

const opsRequest = (payload: unknown) =>
  new Request("https://m.test/api/ops", {
    method: "POST", headers: { [OPS_INGRESS_HEADER]: INGRESS, Authorization: "Bearer token" }, body: JSON.stringify(payload),
  });
const lookupToken = async () => ({
  id: randomUUID(), name: "delivery-operator", capabilities: ["ops.pilot.publish", "ops.job.publish", "ops.listing.manage"],
});

/** A bucket somebody else can write to while a publication is running. */
class HostileStorage extends MemoryStorageDriver {
  /** Runs once, right after this staged or stored key was first opened for reading. */
  onRead = new Map<string, () => Promise<unknown>>();
  corruptCopies = false;
  storedEncoding: string | undefined;

  override async getObjectStream(input: GetObjectStreamInput) {
    const result = await super.getObjectStream(input);
    const hook = this.onRead.get(input.key);
    this.onRead.delete(input.key);
    await hook?.();
    return result && input.bucket === PUBLIC && this.storedEncoding ? { ...result, contentEncoding: this.storedEncoding } : result;
  }
  override async copyObject(input: CopyObjectInput): Promise<CopyObjectResult> {
    const result = await super.copyObject(input);
    if (this.corruptCopies && input.destinationKey.endsWith("index.pck.br")) {
      const data = this.getBuffer(PUBLIC, input.destinationKey)!;
      data[0] ^= 0xff;
      await this.putObject({ bucket: PUBLIC, key: input.destinationKey, body: data, contentType: input.contentType });
    }
    return result;
  }
}

/** Every way a sidecar, a pack or an engine reference can be wrong, for both handlers. */
const BAD_EXPORTS: [string, () => Export, string, number?][] = [
  ["a sidecar of another file", () => makeExport("bad-1", { tamper: (b) => b.set("godot/index.pck.br", br(Buffer.from("another pack"))) }), "sidecar_decode_mismatch"],
  ["a sidecar of the same length but other bytes", () => makeExport("bad-2", {
    tamper: (b) => { const pack = Buffer.from(b.get("godot/index.pck")!); pack[9] ^= 1; b.set("godot/index.pck.br", br(pack)); } }), "sidecar_decode_mismatch"],
  ["a sidecar that is not Brotli", () => makeExport("bad-3", { tamper: (b) => b.set("godot/index.html.br", Buffer.from("<!doctype html>")) }), "sidecar_decode_mismatch"],
  ["a truncated sidecar", () => makeExport("bad-4", { tamper: (b) => b.set("godot/index.pck.br", b.get("godot/index.pck.br")!.subarray(0, -3)) }), "sidecar_decode_mismatch"],
  ["bytes after the end of a sidecar", () => makeExport("bad-5", {
    tamper: (b) => b.set("godot/index.pck.br", Buffer.concat([b.get("godot/index.pck.br")!, Buffer.from("extra")])) }), "sidecar_decode_mismatch"],
  ["an expansion bomb", () => makeExport("bad-6", { tamper: (b) => b.set("godot/index.pck.br", br(Buffer.alloc(80 * 1024 * 1024))) }), "sidecar_decode_mismatch"],
  ["an engine nobody released", () => makeExport("bad-7", { shell: sharedShell("a".repeat(64)) }), "engine_not_approved"],
  ["an engine in capitals", () => makeExport("bad-8", { shell: sharedShell(ENGINE_ID.toUpperCase()) }), "engine_shell_invalid"],
  ["two engines", () => makeExport("bad-9", { shell: sharedShell(ENGINE_ID) + `<!-- /engine/${"b".repeat(64)}/index.js -->` }), "engine_shell_invalid"],
  ["a shell without its own pack", () => makeExport("bad-10", { shell: sharedShell(ENGINE_ID, { mainPack: undefined }) }), "engine_shell_invalid"],
  ["a pack the bundle does not have", () => makeExport("bad-11", { shell: sharedShell(ENGINE_ID, { mainPack: "unit.mobile.pck" }) }), "engine_shell_invalid"],
  ["engine files that differ from the release", () => makeExport("bad-12", {
    shell: sharedShell(ENGINE_ID), tamper: (b) => b.set("godot/index.audio.worklet.js", Buffer.from("changed")) }), "engine_files_mismatch"],
  ["a missing worklet", () => makeExport("bad-13", { shell: sharedShell(ENGINE_ID), tamper: (b) => b.delete("godot/index.audio.worklet.js") }), "engine_files_mismatch"],
];

// ---------------------------------------------------------------------------
// Negotiation
// ---------------------------------------------------------------------------
describe("Accept-Encoding negotiation", () => {
  it.each<[string | null, ReturnType<typeof chooseEncoding>, ReturnType<typeof chooseEncoding>]>([
    // header, with a sidecar, without one
    [null, "identity", "identity"],
    ["", "identity", "identity"],
    ["br", "br", "identity"],
    ["BR", "br", "identity"],
    ["gzip, br", "br", "identity"],
    ["gzip, deflate, br, zstd", "br", "identity"],
    ["gzip", "identity", "identity"],
    ["*", "br", "identity"],
    ["*;q=0.1", "br", "identity"],
    ["br;q=0", "identity", "identity"],
    ["br;q=0.000, *", "identity", "identity"],
    ["br;q=0, *;q=1", "identity", "identity"],
    ["br; q=0.5", "br", "identity"],
    ["br;Q=0.5", "br", "identity"],
    ["br;q=0.5, identity;q=1", "identity", "identity"],
    ["br;q=0.5, identity;q=0.5", "br", "identity"],
    ["br;q=1.0, identity;q=0.5", "br", "identity"],
    ["identity", "identity", "identity"],
    ["identity;q=1, *;q=0", "identity", "identity"],
    ["br, identity;q=0", "br", null],
    ["br, *;q=0", "br", null],
    ["gzip, identity;q=0", null, null],
    ["br;q=0, identity;q=0", null, null],
    ["*;q=0", null, null],
    // Unclear: never compressed, never refused.
    ["br;q=2", "identity", "identity"],
    ["br;q=abc", "identity", "identity"],
    ["br;level=5", "identity", "identity"],
    ["br, br;q=0", "identity", "identity"],
    ["identity;q=nope", "identity", "identity"],
    [" , br ,", "br", "identity"],
    ["xbr, brotli", "identity", "identity"],
  ])("%j", (header, withSidecar, without) => {
    expect([chooseEncoding(header, true), chooseEncoding(header, false)]).toEqual([withSidecar, without]);
  });

  it("believes an edge header only when one is configured, and then nothing else", () => {
    const headers = new Headers({ "Accept-Encoding": "br, gzip", "X-Mirasa-Client-Accept-Encoding": "br;q=0" });
    expect(clientAcceptEncoding(headers, undefined)).toBe("br, gzip");
    expect(clientAcceptEncoding(headers, " ")).toBe("br, gzip");
    expect(clientAcceptEncoding(headers, "X-Mirasa-Client-Accept-Encoding")).toBe("br;q=0");
    // Configured but absent, or not usable as a name: identity, not Cloudflare's rewrite.
    headers.delete("X-Mirasa-Client-Accept-Encoding");
    expect(clientAcceptEncoding(headers, "X-Mirasa-Client-Accept-Encoding")).toBeNull();
    expect(clientAcceptEncoding(headers, "Accept-Encoding")).toBeNull();
    expect(clientAcceptEncoding(headers, "x bad\nname")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------
describe("Tour bundle manifest", () => {
  const parse = (m: TourBundleManifest) => TourBundleManifestSchema.safeParse(m);
  type File = TourBundleManifest["files"][number];
  const withFiles = (change: (files: File[]) => File[], options: ExportOptions = { packs: true }) => {
    const { manifest } = makeExport("schema", options);
    return parse({ ...manifest, files: change(manifest.files) });
  };
  const extra = (p: string, over: Partial<File> = {}): File => ({ path: p, bytes: 5, sha256: "c".repeat(64), content_type: "application/octet-stream", ...over });

  it("reads old manifests exactly as before", () => {
    const old = makeExport("schema", { sidecars: false });
    const parsed = parse(old.manifest);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual(old.manifest);
    expect(computeBundleSha256(parsed.data!)).toBe(old.sha);
  });

  it("accepts the four approved siblings and both named packs", () => {
    const parsed = withFiles((f) => f);
    expect(parsed.success).toBe(true);
    expect(parsed.data!.files.map((f) => f.path).filter((p) => p.endsWith(".br"))).toEqual([
      "godot/index.html.br", "godot/index.pck.br", "godot/unit.desktop.pck.br", "godot/unit.mobile.pck.br",
    ]);
  });

  it.each([
    "godot/index.js.br", "godot/index.wasm.br", "godot/index.audio.worklet.js.br", "godot/blueprint.png.br", "godot/other.br",
    "godot/index.pck.br.br", "godot/index.pck.gz", "godot/index.pck.BR", "godot/index.pck.br.js", "godot/index.gz.html",
    "poster.jpg.br", "og.jpg.br", "bundle.json.br", "index.pck.br", "godot/sub/index.pck.br", `godot/photos/${"a".repeat(64)}.jpg.br`,
    "godot/unit.tablet.pck", "godot/unit.pck", "godot/UNIT.mobile.pck", "godot/unit.mobile.pck.zst", "godot//index.pck.br", "../godot/index.pck.br",
  ])("rejects %s", (p) => {
    expect(withFiles((f) => [...f, extra(p)]).success).toBe(false);
  });

  it("rejects duplicates, orphans, wrong types, empty sidecars, half a pack set and links", () => {
    expect(withFiles((f) => [...f, extra(`godot/photos/${"c".repeat(64)}.jpg`, { content_type: "image/jpeg" })]).success).toBe(false);
    expect(withFiles((f) => [...f, f.find((x) => x.path === "godot/index.pck.br")!]).success).toBe(false);
    expect(withFiles((f) => [...f, extra("godot/unit.mobile.pck.br")], {}).success).toBe(false);
    expect(withFiles((f) => f.filter((x) => x.path !== "godot/index.pck")).success).toBe(false);
    expect(withFiles((f) => f.filter((x) => !x.path.includes("unit.mobile"))).success).toBe(false);
    const change = (over: object) => withFiles((f) => f.map((x) => (x.path === "godot/index.pck.br" ? { ...x, ...over } : x)));
    expect(change({}).success).toBe(true);
    expect(change({ content_type: "text/html" }).success).toBe(false);
    expect(change({ bytes: 0 }).success).toBe(false);
    expect(change({ symlink: "/etc/passwd" }).success).toBe(false);
    expect(change({ content_encoding: "br" }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Gated media
// ---------------------------------------------------------------------------
describe("Gated tour delivery", () => {
  const KEY = randomUUID();
  const PROPERTY = randomUUID();
  let storage: MemoryStorageDriver;
  const b = makeExport("media", { packs: true });
  const lookup: ActiveBundleLookup = async (routeKey, sha) =>
    routeKey === KEY && sha === b.sha
      ? { listingId: randomUUID(), routeKey, propertyId: PROPERTY, bundleId: randomUUID(), contentSha256: sha, storagePrefix: `public/tours/${PROPERTY}/${sha}/`, files: b.manifest.files }
      : null;
  const get = (asset: string, headers: Record<string, string> = {}, method = "GET", key = KEY) =>
    handleMediaRequest(new Request(`${TOURS}/tours/${key}/${b.sha}/${asset}`, { method, headers }), ["tours", key, b.sha, ...asset.split("/")],
      { lookupActiveBundle: lookup, storage, publicBucket: PUBLIC, appOrigin: APP });
  const tag = (p: string) => `"${sha256Hex(b.buffers.get(p)!)}"`;

  beforeAll(async () => {
    storage = new MemoryStorageDriver();
    for (const [p, data] of b.buffers) await storage.putObject({ bucket: PUBLIC, key: buildPublicTourKey(PROPERTY, b.sha, p), body: data, contentType: "text/plain" });
  });
  beforeEach(() => {
    process.env.GATED_MEDIA_CACHE_CONTROL = "public, max-age=600";
  });
  afterEach(() => {
    restoreEnv();
    vi.restoreAllMocks();
  });

  it("keeps query escapes separate from path validation", async () => {
    const req = new Request(`${TOURS}/tours/${KEY}/${b.sha}/godot/index.html?lang=en&ref=a%2Fb`);
    const res = await handleMediaRequest(req, ["tours", KEY, b.sha, "godot", "index.html"],
      { lookupActiveBundle: lookup, storage, publicBucket: PUBLIC });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each(["godot/index.html", "godot/index.pck", "godot/unit.mobile.pck", "godot/unit.desktop.pck"])("serves both representations of %s", async (asset) => {
    const sent = { br: `${asset}.br`, identity: asset };
    for (const [accept, encoding] of [["gzip, br", "br"], ["*", "br"], ["gzip", "identity"], ["br;q=0", "identity"], [undefined, "identity"]] as const) {
      const stored = b.buffers.get(sent[encoding])!;
      for (const method of ["GET", "HEAD"]) {
        const res = await get(asset, accept ? { "Accept-Encoding": accept } : {}, method);
        expect(res.status).toBe(200);
        expect(Object.fromEntries(res.headers)).toEqual({
          "accept-ranges": "bytes", "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow", vary: "Accept-Encoding",
          "content-type": asset.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream", "x-content-type-options": "nosniff",
          "content-length": String(stored.byteLength), etag: tag(sent[encoding]),
          ...(encoding === "br" ? { "content-encoding": "br" } : {}),
          ...(asset.endsWith(".html") ? { "content-security-policy": `frame-ancestors ${APP}`, "referrer-policy": "no-referrer" } : {}),
        });
        const received = await body(res);
        expect(received.equals(method === "HEAD" ? Buffer.alloc(0) : stored)).toBe(true);
        if (method === "GET" && encoding === "br") expect(brotliDecompressSync(received).equals(b.buffers.get(asset)!)).toBe(true);
      }
    }
  });

  it("answers 406 uncached when nothing fits", async () => {
    for (const [asset, accept] of [["godot/index.pck", "br;q=0, identity;q=0"], ["godot/index.pck", "*;q=0"], ["poster.jpg", "br, identity;q=0"], ["godot/index.wasm", "gzip, identity;q=0"]]) {
      const res = await get(asset, { "Accept-Encoding": accept });
      expect([res.status, res.headers.get("cache-control"), res.headers.get("vary"), res.headers.get("etag")]).toEqual([406, "private, no-store", "Accept-Encoding", null]);
    }
    // Only one of the two is refused.
    expect((await get("godot/index.pck", { "Accept-Encoding": "br, identity;q=0" })).headers.get("content-encoding")).toBe("br");
  });

  it("never confirms one representation with the validator of the other", async () => {
    const asset = "godot/index.pck";
    const [plain, packed] = [tag(asset), tag(`${asset}.br`)];
    expect(plain).not.toBe(packed);
    const ask = async (accept: string, inm: string, method = "GET") => {
      const res = await get(asset, { "Accept-Encoding": accept, "If-None-Match": inm }, method);
      return [res.status, res.headers.get("etag"), res.headers.get("vary"), res.headers.get("cache-control")];
    };
    const [vary, cache] = ["Accept-Encoding", "private, no-store"];
    for (const method of ["GET", "HEAD"]) {
      expect(await ask("br", packed, method)).toEqual([304, packed, vary, cache]);
      expect(await ask("gzip", plain, method)).toEqual([304, plain, vary, cache]);
      expect(await ask("br", plain, method)).toEqual([200, packed, vary, cache]);
      expect(await ask("gzip", packed, method)).toEqual([200, plain, vary, cache]);
    }
    expect((await ask("br", `W/"x", W/${packed}`))[0]).toBe(304);
    expect((await ask("br", "*"))[0]).toBe(304);
    // Refused encodings are refused before the validator is looked at.
    expect((await ask("br;q=0, identity;q=0", plain))[0]).toBe(406);
  });

  it("answers ranges from the original file only", async () => {
    const asset = "godot/index.pck";
    const data = b.buffers.get(asset)!;
    const part = await get(asset, { "Accept-Encoding": "br", Range: "bytes=5-14" });
    expect([part.status, part.headers.get("content-range"), part.headers.get("content-length"), part.headers.get("content-encoding"), part.headers.get("etag"), part.headers.get("vary")])
      .toEqual([206, `bytes 5-14/${data.byteLength}`, "10", null, tag(asset), "Accept-Encoding"]);
    expect((await body(part)).equals(data.subarray(5, 15))).toBe(true);
    const beyond = await get(asset, { "Accept-Encoding": "br", Range: `bytes=${data.byteLength}-` });
    expect([beyond.status, beyond.headers.get("content-range"), beyond.headers.get("cache-control")]).toEqual([416, `bytes */${data.byteLength}`, "private, no-store"]);
    expect((await get(asset, { "Accept-Encoding": "br, identity;q=0", Range: "bytes=0-1" })).status).toBe(406);
    // Resuming a download of the Brotli file must not splice original bytes into it.
    const resumed = await get(asset, { "Accept-Encoding": "br", Range: "bytes=5-14", "If-Range": tag(`${asset}.br`) });
    expect([resumed.status, resumed.headers.get("content-encoding"), resumed.headers.get("content-length")]).toEqual([200, null, String(data.byteLength)]);
    expect((await get(asset, { Range: "bytes=5-14", "If-Range": tag(asset) })).status).toBe(206);
  });

  it("lets a configured edge header decide, for tours only", async () => {
    const asset = "godot/index.pck";
    const encoding = async (own: string | undefined) =>
      (await get(asset, { "Accept-Encoding": "br, gzip", ...(own === undefined ? {} : { "X-Mirasa-Client-Accept-Encoding": own }) })).headers.get("content-encoding");
    expect(await encoding("br;q=0")).toBe("br"); // Not configured: anybody could have sent it.
    process.env[TRUSTED] = "X-Mirasa-Client-Accept-Encoding";
    expect([await encoding("br"), await encoding("br;q=0"), await encoding(""), await encoding(undefined)]).toEqual(["br", null, null, null]);
    expect((await get(asset, { "Accept-Encoding": "br", "X-Mirasa-Client-Accept-Encoding": "*;q=0" })).status).toBe(406);

    // The engine sits in a shared cache: one visitor's header must not decide for the rest.
    useOrigins();
    const engines = new MemoryStorageDriver();
    await approveEngine(engines);
    const res = await handleEngineRequest(new Request(`${TOURS}/engine/${ENGINE_ID}/index.wasm`, {
      headers: { host: new URL(TOURS).host, "Accept-Encoding": "br, gzip", "X-Mirasa-Client-Accept-Encoding": "br;q=0" },
    }), { storage: engines, publicBucket: PUBLIC });
    expect(res.headers.get("content-encoding")).toBe("br");
  });

  it("hides sidecars and bundle.json, and decides before it reads anything", async () => {
    const reads = [vi.spyOn(storage, "headObject"), vi.spyOn(storage, "getObjectStream")];
    for (const asset of ["godot/index.pck.br", "godot/index.html.br", "godot/index.pck.BR", "godot/index.js.br", "bundle.json", "bundle.json.br", "godot/index.pck.br/x"]) {
      for (const [headers, method] of [[{}, "GET"], [{}, "HEAD"], [{ Range: "bytes=0-1" }, "GET"], [{ "If-None-Match": "*" }, "GET"]] as const) {
        const res = await get(asset, { "Accept-Encoding": "br", ...headers }, method);
        expect([res.status, res.headers.get("cache-control"), res.headers.get("x-robots-tag")], asset).toEqual([404, "private, no-store", "noindex, nofollow"]);
      }
      expect(parsePublicMediaRouteSegments([KEY, b.sha, ...asset.split("/")])).toBeNull();
    }
    const conditions: Record<string, string>[] = [{}, { Range: "bytes=0-1" }, { "If-None-Match": tag("godot/index.pck.br") }];
    for (const headers of conditions) {
      expect((await get("godot/index.pck", { "Accept-Encoding": "br", ...headers }, "GET", randomUUID())).status).toBe(404);
    }
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it("does not send a stored object whose length is not the published one", async () => {
    const broken = new MemoryStorageDriver();
    for (const p of ["godot/index.pck", "godot/index.pck.br"]) await broken.putObject({ bucket: PUBLIC, key: buildPublicTourKey(PROPERTY, b.sha, p), body: "short", contentType: "x" });
    for (const [method, headers] of [["GET", {}], ["HEAD", {}], ["GET", { "Accept-Encoding": "br" }], ["GET", { Range: "bytes=0-1" }]] as const) {
      const res = await handleMediaRequest(new Request(`${TOURS}/tours/${KEY}/${b.sha}/godot/index.pck`, { method, headers }), ["tours", KEY, b.sha, "godot", "index.pck"],
        { lookupActiveBundle: lookup, storage: broken, publicBucket: PUBLIC });
      expect(res.status).toBe(404);
    }
  });
});

// ---------------------------------------------------------------------------
// Shared engine
// ---------------------------------------------------------------------------
describe("Engine release", () => {
  const release = (dir: string, storage: MemoryStorageDriver, write = true, templateSha256 = TEMPLATE_SHA) =>
    releaseEngine({ dir, templateSha256, store: engineStore(storage), write });

  it("writes eight objects once, approves last, and is repeatable", async () => {
    const storage = new MemoryStorageDriver();
    const dir = tempDir();
    writeEngineExport(dir);
    expect(await release(dir, storage, false)).toEqual({ engineId: ENGINE_ID, written: [] });
    expect(storage.listKeys(PUBLIC)).toEqual([]);

    const order: string[] = [];
    const store = engineStore(storage);
    const put = store.putNew.bind(store);
    store.putNew = async (key, ...rest) => { order.push(key); await put(key, ...rest); };
    expect((await releaseEngine({ dir, templateSha256: TEMPLATE_SHA, store, write: true })).written).toHaveLength(9);
    expect(order.at(-1)).toBe(buildPublicEngineInventoryKey(ENGINE_ID));
    expect(storage.listKeys(PUBLIC)).toEqual([
      buildPublicEngineInventoryKey(ENGINE_ID), ...ENGINE_FILENAMES.flatMap((n) => [buildPublicEngineKey(ENGINE_ID, n), buildPublicEngineSidecarKey(ENGINE_ID, n)]),
    ].sort());
    // The script and the app agree on the ID and the record.
    expect((await loadApprovedEngine(storage, PUBLIC, ENGINE_ID))?.engine_id).toBe(ENGINE_ID);
    expect(await release(dir, storage)).toEqual({ engineId: ENGINE_ID, written: [] });
  });

  it("refuses to replace a stored object, and approves nothing in that case", async () => {
    const dir = tempDir();
    writeEngineExport(dir);
    for (const key of [buildPublicEngineKey(ENGINE_ID, "index.wasm"), buildPublicEngineSidecarKey(ENGINE_ID, "index.js"), buildPublicEngineInventoryKey(ENGINE_ID)]) {
      const storage = new MemoryStorageDriver();
      await storage.putObject({ bucket: PUBLIC, key, body: "other", contentType: "x" });
      await expect(release(dir, storage)).rejects.toThrow("already stored with other bytes");
      expect(storage.listKeys(PUBLIC)).toEqual([key]);
    }
    // A write that does not read back leaves the engine unapproved.
    const storage = new MemoryStorageDriver();
    const store = engineStore(storage);
    store.putNew = async (key, _data, contentType) => void (await storage.putObject({ bucket: PUBLIC, key, body: "lost", contentType }));
    await expect(releaseEngine({ dir, templateSha256: TEMPLATE_SHA, store, write: true })).rejects.toThrow("not approved");
    expect(await loadApprovedEngine(storage, PUBLIC, ENGINE_ID)).toBeNull();
  });

  it("refuses an export that is not exactly what its manifest says", () => {
    const attempt = (change: (dir: string, folder: string) => void, manifest?: (m: Record<string, unknown>) => void, template = TEMPLATE_SHA) => {
      const dir = tempDir();
      change(dir, writeEngineExport(dir, manifest));
      return () => readEngineExport(dir, template);
    };
    const nothing = () => undefined;
    expect(attempt(nothing)).not.toThrow();
    expect(attempt(nothing, undefined, "d".repeat(64))).toThrow("pinned template");
    expect(attempt(nothing, undefined, "")).toThrow("--template-sha256");
    expect(attempt(nothing, (m) => { m.extra = 1; })).toThrow("does not match");
    expect(attempt(nothing, (m) => { m.brotli = {}; })).toThrow("Brotli");
    expect(attempt(nothing, (m) => { m.godot_version = ""; })).toThrow("version");
    expect(attempt((_d, f) => writeFileSync(path.join(f, "index.js"), "evil"))).toThrow("does not decode");
    expect(attempt((_d, f) => { writeFileSync(path.join(f, "index.js"), "evil"); writeFileSync(path.join(f, "index.js.br"), br(Buffer.from("evil"))); })).toThrow("does not match");
    expect(attempt((_d, f) => writeFileSync(path.join(f, "index.js.br"), Buffer.concat([br(ENGINE_BYTES["index.js"]), Buffer.from("x")])))).toThrow("does not decode");
    expect(attempt((_d, f) => writeFileSync(path.join(f, "extra.js"), "x"))).toThrow("exactly");
    expect(attempt((_d, f) => rmSync(path.join(f, "index.wasm.br")))).toThrow("exactly");
    expect(attempt((d, f) => { cpSync(path.join(f, "index.js"), path.join(d, "real.js")); rmSync(path.join(f, "index.js")); symlinkSync(path.join(d, "real.js"), path.join(f, "index.js")); })).toThrow("Not a regular file");
  });
});

describe("Shared engine route", () => {
  let storage: MemoryStorageDriver;
  const url = (file: string, id = ENGINE_ID) => `${TOURS}/engine/${id}/${file}`;
  const get = (target: string, headers: Record<string, string> = {}, method = "GET") =>
    handleEngineRequest(new Request(target, { method, headers: { host: new URL(TOURS).host, ...headers } }), { storage, publicBucket: PUBLIC });
  const visit = async (target: string, headers: Record<string, string> = {}, method = "GET") =>
    middleware(new NextRequest(target, { method, headers: { host: new URL(target).host, ...headers } }));
  const uncached = (res: Response) => expect(res.headers.get("cache-control")).toBe("no-store");

  beforeAll(async () => {
    storage = new MemoryStorageDriver();
    await approveEngine(storage);
  });
  beforeEach(useOrigins);
  afterEach(restoreEnv);

  it.each(ENGINE_FILENAMES)("serves %s immutable, in both encodings", async (name) => {
    for (const [accept, data] of [["br", br(ENGINE_BYTES[name])], ["gzip", ENGINE_BYTES[name]]] as const) {
      for (const method of ["GET", "HEAD"]) {
        const res = await get(url(name), { "Accept-Encoding": accept }, method);
        expect(res.status).toBe(200);
        expect(Object.fromEntries(res.headers)).toEqual({
          "accept-ranges": "bytes", "cache-control": "public, max-age=31536000, immutable", "content-length": String(data.byteLength),
          "content-type": name.endsWith(".wasm") ? "application/wasm" : "application/javascript; charset=utf-8",
          etag: `"${sha256Hex(data)}"`, vary: "Accept-Encoding", "x-content-type-options": "nosniff",
          ...(accept === "br" ? { "content-encoding": "br" } : {}),
        });
        expect((await body(res)).equals(method === "GET" ? data : Buffer.alloc(0))).toBe(true);
      }
      const again = await get(url(name), { "Accept-Encoding": accept, "If-None-Match": `"${sha256Hex(data)}"` });
      expect([again.status, again.headers.get("vary")]).toEqual([304, "Accept-Encoding"]);
    }
    const crossed = await get(url(name), { "Accept-Encoding": "br", "If-None-Match": `"${sha256Hex(ENGINE_BYTES[name])}"` });
    expect(crossed.status).toBe(200);
    const range = await get(url(name), { "Accept-Encoding": "br", Range: "bytes=0-3" });
    expect([range.status, range.headers.get("content-encoding")]).toEqual([206, null]);
  });

  it("denies everything else uncached, in the route and in the middleware", async () => {
    const paths = [
      "index.js.br", "index.wasm.br", "index.pck", "index.html", "inventory.json", "INDEX.js", "index.js/", "index.js/x", "", "index%2Ejs", "index.j%73", "x//index.js",
    ].map((file) => url(file));
    paths.push(
      url("index.js", ENGINE_ID.toUpperCase()), url("index.js", ENGINE_ID.slice(1)), url("index.js", `${ENGINE_ID}0`),
      `${TOURS}/engine`, `${TOURS}/engine/`, `${TOURS}//engine/${ENGINE_ID}/index.js`, `${TOURS}/engine//${ENGINE_ID}/index.js`, `${TOURS}/engine/${ENGINE_ID}%2findex.js`,
    );
    for (const target of paths) {
      for (const res of [await get(target), await visit(target)]) {
        expect(res.status, target).toBe(404);
        uncached(res);
      }
    }
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      for (const res of [await get(url("index.js"), {}, method), await visit(url("index.js"), {}, method)]) {
        expect([res.status, res.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
        uncached(res);
      }
    }
    for (const res of [await get(url("index.js"), { "Accept-Encoding": "identity;q=0" }), await get(url("index.js"), { Range: "bytes=99999-" })]) {
      expect([406, 416]).toContain(res.status);
      uncached(res);
    }
  });

  it("exists only on the tours host, whatever a forwarding header says", async () => {
    const target = "/engine/" + `${ENGINE_ID}/index.js`;
    for (const origin of [APP, "https://evil.test", "http://127.0.0.1:3110", "https://sub.tours.delivery.test"]) {
      const spoofed = { host: new URL(origin).host, "x-forwarded-host": new URL(TOURS).host, forwarded: `host=${new URL(TOURS).host}` };
      for (const res of [await get(`${TOURS}${target}`, spoofed), await visit(`${origin}${target}`, spoofed)]) {
        expect(res.status, origin).toBe(404);
        uncached(res);
      }
    }
    // One host for both would put executables on the account origin.
    process.env.APP_ORIGIN = TOURS;
    for (const res of [await get(url("index.js")), await visit(url("index.js"))]) expect(res.status).toBe(404);
  });

  it("enforces the production media host on the Pages route even without middleware", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      for (const root of ["/tours", "/TOURS", "/api/media/tours", "/API/MEDIA/tours"]) {
        const path = `${root}/${randomUUID()}/${"a".repeat(64)}/godot/index.html`;
        expect((await visit(APP + path)).status).toBe(404);
        const res = { statusCode: 0, setHeader: vi.fn(), end: vi.fn() };
        await mediaRoute({ url: path, headers: { host: new URL(APP).host } } as never, res as never);
        expect(res.statusCode).toBe(404);
        expect(res.setHeader).toHaveBeenCalledWith("Cache-Control", "private, no-store");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("needs an approval record that describes exactly this engine", async () => {
    const other = "b".repeat(64);
    expect((await get(url("index.js", other))).status).toBe(404);
    // Files alone, or a record copied from another engine, approve nothing.
    await storage.putObject({ bucket: PUBLIC, key: buildPublicEngineKey(other, "index.js"), body: ENGINE_BYTES["index.js"], contentType: "x" });
    expect((await get(url("index.js", other))).status).toBe(404);
    const record = storage.getBuffer(PUBLIC, buildPublicEngineInventoryKey(ENGINE_ID))!;
    for (const fake of [record, Buffer.from("{"), Buffer.alloc(70_000, 32), Buffer.from(record.toString().replaceAll(ENGINE_ID, other)), Buffer.from(JSON.stringify({ ...JSON.parse(record.toString()), extra: 1 }))]) {
      await storage.putObject({ bucket: PUBLIC, key: buildPublicEngineInventoryKey(other), body: fake, contentType: "x" });
      const res = await get(url("index.js", other));
      expect(res.status).toBe(404);
      uncached(res);
    }
  });

  it("drops cookies, credentials and forwarding headers before the route", async () => {
    const sent = { cookie: "s=1", authorization: "Bearer x", "x-forwarded-for": "1.1.1.1", "x-forwarded-host": "evil.test", "x-forwarded-proto": "http", forwarded: "for=1", "x-real-ip": "1.1.1.1", "x-original-url": "/x", "accept-encoding": "br" };
    for (const target of [url("index.wasm"), `${TOURS}/tours/${randomUUID()}/${"a".repeat(64)}/godot/index.html`]) {
      const res = await visit(target, sent);
      expect([res.status, res.headers.get("x-middleware-next")]).toEqual([200, "1"]);
      const passed = res.headers.get("x-middleware-override-headers")!.split(",").sort();
      expect(passed).toEqual(["accept-encoding", "host"]);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    const res = await get(url("index.js"), sent);
    expect([res.status, res.headers.get("set-cookie")]).toEqual([200, null]);
  });

  it("refuses sidecars and ambiguous tour paths uncached on the tours host", async () => {
    const tour = `${TOURS}/tours/${randomUUID()}/${"a".repeat(64)}/godot`;
    for (const target of [`${tour}/index.pck.br`, `${tour}/index.pck.BR`, `${tour}//index.pck`, `${tour}/`, `${tour}%2findex.pck`, `${tour}/index%2epck`, `${TOURS}/account`, `${TOURS}/api/media/x`]) {
      const res = await visit(target);
      expect(res.status, target).toBe(404);
      uncached(res);
    }
    uncached(await visit(`${TOURS}/tours/x`, {}, "POST"));
    uncached(await visit(`${TOURS}/hosts.json`));
  });

  it("keeps the key builders separate", () => {
    for (const name of ["index.js.br", "index.pck", "inventory.json", "../index.js", "index.js/x", ""]) {
      expect(() => buildPublicEngineKey(ENGINE_ID, name)).toThrow();
      expect(() => buildPublicEngineSidecarKey(ENGINE_ID, name)).toThrow();
      expect(parsePublicEnginePath(`/engine/${ENGINE_ID}/${name}`)).toBeNull();
    }
    expect(() => buildPublicEngineKey(ENGINE_ID.toUpperCase(), "index.js")).toThrow();
    expect(() => buildPublicTourKey("../engine", ENGINE_ID, "index.js")).toThrow();
    expect(parsePublicMediaRouteSegments(["public", "engine", ENGINE_ID, "index.js"])).toBeNull();
  });

  it("reaches the network with its length and encoding", async () => {
    vi.spyOn(S3StorageDriver.prototype, "getObjectStream").mockImplementation((input) => storage.getObjectStream(input));
    vi.spyOn(S3StorageDriver.prototype, "headObject").mockImplementation((input) => storage.headObject(input));
    // The real route modules on a real socket. Handlers alone cannot show what Next drops.
    const server = http.createServer((req, res) => {
      const [, first, ...rest] = req.url!.split("/");
      const request = Object.assign(req, { query: { path: first === "engine" ? rest : [first, ...rest] } });
      void (first === "engine" ? engineRoute : mediaRoute)(request as never, res as never);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    const ask = (target: string, headers: Record<string, string>, method = "GET") =>
      new Promise<{ status?: number; headers: http.IncomingHttpHeaders; data: Buffer }>((resolve, reject) => {
        http.request({ host: "127.0.0.1", port, path: target, method, headers: { host: new URL(TOURS).host, ...headers } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => resolve({ status: res.statusCode, headers: res.headers, data: Buffer.concat(chunks) }));
        }).on("error", reject).end();
      });
    try {
      const target = `/engine/${ENGINE_ID}/index.wasm`;
      const packed = br(ENGINE_BYTES["index.wasm"]);
      for (const method of ["GET", "HEAD"]) {
        const res = await ask(target, { "Accept-Encoding": "br" }, method);
        expect(res).toMatchObject({ status: 200, headers: { "content-encoding": "br", "content-length": String(packed.byteLength), vary: "Accept-Encoding", etag: `"${sha256Hex(packed)}"` } });
        expect(res.data.equals(method === "GET" ? packed : Buffer.alloc(0))).toBe(true);
      }
      const part = await ask(target, { Range: "bytes=1-3" });
      expect([part.status, part.headers["content-length"], part.data.toString()]).toEqual([206, "3", "asm"]);
      expect(await ask(`/tours/${randomUUID()}/${"a".repeat(64)}/godot/index.pck.br`, {})).toMatchObject({ status: 404, headers: { "cache-control": "private, no-store" } });
      // Storage is down: an answer, but never a cacheable one.
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(S3StorageDriver.prototype, "getObjectStream").mockRejectedValue(new Error("down"));
      expect(await ask(target, {})).toMatchObject({ status: 500, headers: { "cache-control": "no-store" } });
    } finally {
      vi.restoreAllMocks();
      server.closeAllConnections();
      server.close();
    }
  });

  it("is never served by an App Router route, which would drop the encoding", async () => {
    const appDir = path.resolve(__dirname, "../src/app");
    const files = readdirSync(appDir, { recursive: true, encoding: "utf8" }).filter((name) => /\.tsx?$/.test(name));
    expect(files.filter((name) => /media-handler|engine-handler|storage\/representation/.test(readFileSync(path.join(appDir, name), "utf8")))).toEqual([]);
    expect(nextConfig.compress).toBe(false);
    expect(await nextConfig.rewrites!()).toMatchObject({
      beforeFiles: [
        { source: "/tours/:path*", destination: "/api/media/tours/:path*" },
        { source: "/engine/:path*", destination: "/api/engine/:path*" },
      ],
    });
  });

  it("no proxy compresses the tours host", () => {
    const caddy = readFileSync(path.resolve(__dirname, "../../infra/asus/Caddyfile.example"), "utf8").replace(/^\s*#.*$/gm, "");
    const block = (host: string) => caddy.slice(caddy.indexOf(`http://${host}`)).split(/^}/m)[0];
    expect(block("mirasa-tours.atumplatform.com")).toContain("reverse_proxy");
    expect(block("mirasa-tours.atumplatform.com")).not.toMatch(/\bencode\b/);
    expect(block("mirasa-tours.atumplatform.com")).toMatch(/compression off/);
    expect(block("mirasa.atumplatform.com")).toMatch(/\bencode\b/); // Next no longer does it
  });
});

// ---------------------------------------------------------------------------
// Pilot publication
// ---------------------------------------------------------------------------
describe("Pilot publication", () => {
  let storage: HostileStorage;
  let commits: PilotPublishCommitInput[];
  let rows: Map<string, ExistingBundleRow>;
  const repo: PilotPublishRepo = {
    getPilotListingSlug: async () => "pilot-home",
    findListingBySlug: async (slug) => ({ id: PILOT_ID, propertyId: PILOT_ID, slug, siteId: SITE, status: "published", currentBundleId: null, dossierVersion: 1 }),
    findBundleByPublicationKey: async (key) => rows.get(key) ?? null,
    reservePromotion: async () => "reserved",
    async commitPilotPublish(input) {
      commits.push(input);
      return { outcome: "created", bundleId: randomUUID(), version: commits.length, dossierVersion: 1, bundleSha256: input.bundleSha256, publicationKey: input.publicationKey, storagePrefix: input.publicPrefix };
    },
  };
  const send = (payload: object) =>
    handlePilotPublishPost(opsRequest({ slug: "pilot-home", ...payload }), { lookupToken, repo, storage, privateBucket: PRIVATE, publicBucket: PUBLIC });
  const publish = async (b: Export, extra: object = {}) => send({ staging_prefix: await stage(storage, b), manifest: b.manifest, ...extra });
  const error = async (res: Response) => [res.status, (await res.json()).error];
  const snapshot = (sha: string) => storage.listKeys(PUBLIC, `public/tours/${PILOT_ID}/${sha}/`).map((key) => [key, sha256Hex(storage.getBuffer(PUBLIC, key)!)]);

  beforeEach(async () => {
    useOrigins();
    storage = new HostileStorage();
    commits = [];
    rows = new Map();
    await approveEngine(storage);
  });
  afterEach(restoreEnv);

  it("publishes a full delivery export, raw, and one without sidecars as before", async () => {
    const full = makeExport("full", { packs: true, shell: sharedShell(ENGINE_ID) });
    const engine = storage.listKeys(PUBLIC, "public/engine/");
    expect((await publish(full, { engine_id: ENGINE_ID })).status).toBe(201);
    for (const [p, data] of full.buffers) {
      const key = buildPublicTourKey(PILOT_ID, full.sha, p);
      expect(storage.getBuffer(PUBLIC, key)?.equals(data), p).toBe(true);
      if (p.endsWith(".br")) expect((await storage.headObject({ bucket: PUBLIC, key }))?.contentType).toBe("application/octet-stream");
    }
    const old = makeExport("old", { sidecars: false });
    expect((await publish(old)).status).toBe(201);
    expect(commits.map((c) => c.bundleSha256)).toEqual([full.sha, old.sha]);
    // Publishing reads the shared namespace and never adds to it.
    expect(storage.listKeys(PUBLIC, "public/engine/")).toEqual(engine);
  });

  it("refuses every bad export and leaves the live bundle alone", async () => {
    const good = makeExport("live");
    expect((await publish(good)).status).toBe(201);
    const before = storage.listKeys(PUBLIC);
    const live = snapshot(good.sha);
    for (const [name, make, code] of BAD_EXPORTS) {
      expect(await error(await publish(make())), name).toEqual([422, code]);
    }
    const untrusted = makeExport("x", { shell: sharedShell(ENGINE_ID) });
    expect(await error(await publish(untrusted, { engine_id: "a".repeat(64) }))).toEqual([422, "engine_id_mismatch"]);
    expect(await error(await publish(makeExport("y"), { engine_id: ENGINE_ID }))).toEqual([422, "engine_id_mismatch"]);
    const template = makeExport("z", { shell: sharedShell(ENGINE_ID) });
    template.manifest.engine.template_sha256 = "e".repeat(64);
    template.sha = computeBundleSha256(template.manifest);
    expect(await error(await publish(template))).toEqual([422, "engine_not_approved"]);
    expect(await error(await publish(good, { manifest: { ...good.manifest, files: [...good.manifest.files, { path: "godot/index.js.br", bytes: 1, sha256: "a".repeat(64), content_type: "application/octet-stream" }] } }))).toEqual([400, "invalid_request"]);
    // Tampered after the manifest was made.
    const swapped = makeExport("swapped");
    const prefix = await stage(storage, swapped);
    await storage.putObject({ bucket: PRIVATE, key: `${prefix}godot/index.pck.br`, body: br(Buffer.from("evil")), contentType: "x" });
    expect(await error(await send({ staging_prefix: prefix, manifest: swapped.manifest }))).toEqual([422, "staged_digest_mismatch"]);

    expect(commits).toHaveLength(1);
    expect(storage.listKeys(PUBLIC)).toEqual(before);
    expect(snapshot(good.sha)).toEqual(live);
  });

  it("refuses an approved engine whose files are gone", async () => {
    await storage.deleteObject({ bucket: PUBLIC, key: buildPublicEngineSidecarKey(ENGINE_ID, "index.wasm") });
    expect(await error(await publish(makeExport("gone", { shell: sharedShell(ENGINE_ID) })))).toEqual([422, "engine_not_approved"]);
  });

  it("propagates an interrupted sidecar read even when the stream supplies no error", async () => {
    const b = makeExport("interrupted");
    const stagingPrefix = await stage(storage, b);
    const get = storage.getObjectStream.bind(storage);
    vi.spyOn(storage, "getObjectStream").mockImplementation(async (input) => {
      const object = await get(input);
      if (!object || !input.key.endsWith("index.pck.br")) return object;
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array([1])); },
        pull(controller) { controller.error(); },
      });
      return { ...object, body };
    });
    await expect(verifyStagedBundle({
      storage, privateBucket: PRIVATE, publicBucket: PUBLIC, stagingPrefix,
      manifest: b.manifest, bundleSha256: b.sha,
    })).rejects.toBeUndefined();
  });

  it("refuses declared sizes over the limits before reading a byte", async () => {
    const reads = vi.spyOn(storage, "getObjectStream");
    for (const [paths, bytes] of [
      [["godot/index.pck.br"], SIDECAR_LIMITS.encodedBytes + 1],
      [["godot/index.pck"], SIDECAR_LIMITS.decodedBytes + 1],
      [["godot/index.wasm"], 256 * 1024 * 1024 + 1],
      [["godot/index.html", "godot/index.pck", "godot/unit.mobile.pck", "godot/unit.desktop.pck"], SIDECAR_LIMITS.decodedBytes],
    ] as [string[], number][]) {
      const b = makeExport("limits", { packs: true });
      const manifest = { ...b.manifest, files: b.manifest.files.map((f) => (paths.includes(f.path) ? { ...f, bytes } : f)) };
      expect(await error(await send({ staging_prefix: "staging/pub-limits-01/", manifest }))).toEqual([422, "bundle_limit_exceeded"]);
    }
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
  });

  it("copies only what it verified, and reads the copies back before committing", async () => {
    // Replaced in staging right after it was read for verification.
    for (const p of ["godot/index.pck.br", "godot/index.pck", "godot/index.html"]) {
      const b = makeExport(`swap ${p}`);
      const staged = await stage(storage, b);
      const key = `${staged}${p}`;
      storage.onRead.set(key, () => storage.putObject({ bucket: PRIVATE, key, body: "evil", contentType: "x" }));
      expect(await error(await send({ staging_prefix: staged, manifest: b.manifest })), p).toEqual([409, "staged_object_changed"]);
      expect(storage.getBuffer(PUBLIC, buildPublicTourKey(PILOT_ID, b.sha, p)), p).toBeNull();
    }
    const swapped = makeExport("swap");
    const prefix = await stage(storage, swapped);
    // The store wrote something else.
    storage.corruptCopies = true;
    expect(await error(await send({ staging_prefix: prefix, manifest: swapped.manifest }))).toEqual([409, "promoted_digest_mismatch"]);
    storage.corruptCopies = false;
    // The store kept a transport encoding on the object.
    storage.storedEncoding = "br";
    expect(await error(await send({ staging_prefix: prefix, manifest: swapped.manifest }))).toEqual([409, "promoted_digest_mismatch"]);
    storage.storedEncoding = undefined;
    expect(commits).toEqual([]);
    // A retry repairs what the failed attempts left behind.
    expect((await send({ staging_prefix: prefix, manifest: swapped.manifest })).status).toBe(201);
    expect(storage.getBuffer(PUBLIC, buildPublicTourKey(PILOT_ID, swapped.sha, "godot/index.pck.br"))?.equals(swapped.buffers.get("godot/index.pck.br")!)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Job publication and revocation on PostgreSQL 17
// ---------------------------------------------------------------------------
const PG_BINS = [process.env.PG17_BIN, process.env.PG_BIN, "/opt/homebrew/opt/postgresql@17/bin", "/usr/local/opt/postgresql@17/bin", "/usr/lib/postgresql/17/bin"]
  .filter((d): d is string => Boolean(d));
const pgBin = (name: string) => PG_BINS.map((d) => path.join(d, name)).find((p) => existsSync(p)) ?? null;
const PG_AVAILABLE = ["initdb", "pg_ctl", "psql"].every(pgBin);
if (!PG_AVAILABLE) {
  if (process.env.CI || process.env.MIRASA_REQUIRE_PG17 === "1") throw new Error("PostgreSQL 17 binaries are required for the delivery gates.");
  console.warn("[delivery-integration] PostgreSQL 17 not found; skipping.");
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

describe.skipIf(!PG_AVAILABLE)("Job publication and revocation on real PG17", () => {
  const PEPPER = "delivery-test-identity-pepper-0123456789";
  const storage = new HostileStorage();
  let rootDir = "";
  let dataDir = "";
  let db: Pool; // superuser
  let app: Pool;
  let ops: Pool;
  let auth: Pool;

  beforeAll(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-delivery-"));
    dataDir = path.join(rootDir, "pgdata");
    const sock = path.join(rootDir, "sock");
    mkdirSync(sock, { mode: 0o700 });
    const port = await freePort();
    execFileSync(pgBin("initdb")!, ["-D", dataDir, "-U", "mirasa_super", "--encoding=UTF8", "--locale=C", "--auth=trust", "--no-sync"], { stdio: "pipe" });
    writeFileSync(path.join(dataDir, "postgresql.auto.conf"),
      [`listen_addresses = '127.0.0.1'`, `port = ${port}`, `unix_socket_directories = '${sock}'`, "max_connections = 40", "fsync = off", "synchronous_commit = off", "full_page_writes = off"].join("\n") + "\n");
    execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-l", path.join(rootDir, "pg.log"), "-w", "start"], { stdio: "pipe" });
    const psql = (name: string, sql: string) =>
      execFileSync(pgBin("psql")!, ["-h", "127.0.0.1", "-p", String(port), "-U", "mirasa_super", "-d", name, "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: "pipe" });
    const url = (user: string) => `postgresql://${user}@127.0.0.1:${port}/mirasa`;
    psql("postgres", `CREATE ROLE mirasa_owner NOLOGIN; CREATE ROLE mirasa_migrate LOGIN IN ROLE mirasa_owner;
      CREATE ROLE mirasa_app LOGIN; CREATE ROLE mirasa_ops LOGIN; CREATE ROLE mirasa_auth LOGIN;`);
    psql("postgres", "CREATE DATABASE mirasa OWNER mirasa_owner");
    psql("mirasa", "CREATE EXTENSION pgcrypto; CREATE EXTENSION citext; REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO mirasa_owner;");
    await runMigrations({ databaseUrl: url("mirasa_migrate"), dir: path.resolve(__dirname, "../database/migrations"), logger: { log: () => undefined } });
    [db, app, ops, auth] = ["mirasa_super", "mirasa_app", "mirasa_ops", "mirasa_auth"].map((user) => new Pool({ connectionString: url(user), max: 4 }));
    useOrigins();
    Object.assign(process.env, {
      MIRASA_ENV: "development", DATABASE_URL: url("mirasa_app"), AUTH_DATABASE_URL: url("mirasa_auth"), OPS_DATABASE_URL: url("mirasa_ops"),
      IDENTITY_PEPPER: PEPPER, GATED_MEDIA_CACHE_CONTROL: "public, max-age=600",
    });
    delete process.env[TRUSTED];
    await approveEngine(storage);
  }, 180_000);

  afterAll(async () => {
    await closeAllPools();
    await Promise.all([db, app, ops, auth].map((p) => p?.end().catch(() => undefined)));
    restoreEnv();
    if (dataDir) {
      try {
        execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-m", "immediate", "stop"], { stdio: "ignore" });
      } catch {
        /* never started */
      }
    }
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  });

  const one = async <T extends object>(sql: string, params: unknown[] = [], p: Pool = db) => (await p.query<T>(sql, params)).rows[0]!;
  const deps = () => ({ lookupToken, pool: ops, storage, privateBucket: PRIVATE, publicBucket: PUBLIC });

  /** A verified owner's submitted request, moved to review. */
  async function reviewedJob() {
    const email = `delivery-${randomUUID().slice(0, 8)}@example.com`;
    const userId = `ba-${randomUUID()}`;
    await auth.query(`INSERT INTO public.ba_user (id, name, email, email_verified) VALUES ($1, 'Lister', $2, true)`, [userId, email]);
    const accountId = (await one<{ id: string }>(`SELECT public.auth_bootstrap_pending_account($1, $2, 'Lister', 'vi', NULL, NULL, NULL) AS id`, [userId, email], auth)).id;
    await db.query(`UPDATE public.accounts SET lister_kind = 'owner' WHERE id = $1`, [accountId]);
    expect(await completeAccountSignup({ accountId, verifiedEmail: email, verifiedVia: "email_otp", identityPepper: PEPPER }, { db: auth })).toMatchObject({ kind: "completed" });
    const draftId = (await one<{ id: string }>(`INSERT INTO public.listing_drafts (account_id, status, payload_json, total_bytes) VALUES ($1, 'open', '{}', 0) RETURNING id`, [accountId], app)).id;
    const [jobId, assetId] = [randomUUID(), randomUUID()];
    const photo = { sizeBytes: 10, sha256: randomBytes(32).toString("hex"), s3Key: `private/drafts/${draftId}/${assetId}.jpg` };
    await app.query(
      `INSERT INTO public.media_assets (id, draft_id, account_id, kind, s3_key, declared_mime, detected_mime, size_bytes, sha256, status, completed_at)
       VALUES ($1, $2, $3, 'photo', $4, 'image/jpeg', 'image/jpeg', $5, $6, 'verified', now())`, [assetId, draftId, accountId, photo.s3Key, photo.sizeBytes, photo.sha256]);
    const frozen = buildFrozenIntakeBundle({
      jobId, draftId, submittedAt: "2026-12-21T09:00:00+07:00", accountId, listerKind: "owner",
      payload: {
        site: { address: "Vinhomes Ocean Park, Gia Lam, Ha Noi", building: "Zurich 3", floor: 9, unit: "T-0907", city: "Ha Noi", development: "Vinhomes Ocean Park", tower: "ZR3" },
        intent: "rent", property_type: "ResidentialLease", property_sub_type: "Apartment",
        fields: { list_price: { state: "confirmed", value: 15_000_000, currency: "VND", frequency: "Monthly" }, bedrooms_total: { state: "confirmed", value: 2 } },
        publication: { unit_precision: "floor_band", slug_hint: "delivery" },
      },
      uploadedAssets: [{ id: assetId, kind: "photo", status: "verified", detectedMime: "image/jpeg", createdAt: "2026-12-21T08:00:00.000Z", ...photo }],
    });
    const submitted = await one<{ outcome: string; job_id: string }>(`SELECT outcome, job_id FROM public.tour_job_submit($1, $2, $3, $4, $5, true)`,
      [accountId, draftId, `submit-${draftId}`, JSON.stringify(frozen.bundle), frozen.sha256], app);
    expect(submitted.outcome).toBe("submitted");
    let revision = await jobRevision(submitted.job_id);
    for (const to of ["accepted", "in_progress", "review"]) {
      await ops.query(`SELECT * FROM public.tour_job_transition($1, $2, $3, 'operator', 'delivery-operator', 'test')`, [submitted.job_id, revision, to]);
      revision = await jobRevision(submitted.job_id);
    }
    return { jobId: submitted.job_id, accountId };
  }
  const jobRevision = async (jobId: string) => Number((await one<{ revision: number }>(`SELECT revision FROM public.tour_jobs WHERE id = $1`, [jobId])).revision);
  const publish = async (jobId: string, b: Export, extra: object = {}) =>
    handleOpsJobPublishPost(opsRequest({ expected_revision: await jobRevision(jobId), staging_prefix: await stage(storage, b), manifest: b.manifest, ...extra }), jobId, deps());

  interface Row { slug: string; short_id: string; revision: number; asset_route_key: string; property_id: string; current_bundle_id: string | null; visibility: string }
  const row = (id: string) => one<Row>(`SELECT * FROM public.listings WHERE id = $1`, [id]);
  /** Everything a failed publication could have changed. */
  const state = async (jobId: string) => ({
    job: await one(`SELECT status, revision, listing_id FROM public.tour_jobs WHERE id = $1`, [jobId]),
    bundles: (await db.query(`SELECT id FROM public.tour_bundles ORDER BY id`)).rows,
    listings: (await db.query(`SELECT id, current_bundle_id, dossier_version FROM public.listings ORDER BY id`)).rows,
    ledger: (await db.query(`SELECT count(*) FROM public.entitlement_ledger`)).rows,
    objects: storage.listKeys(PUBLIC).filter((key) => key.startsWith("public/tours/")),
  });

  /** One public URL in every form a browser or a cache can ask for it. */
  const PACK = "godot/index.pck";
  async function probe(key: string, b: Export, asset = PACK) {
    const headers = (h: Record<string, string>, method = "GET") => ({ method, headers: h });
    const requests: Record<string, RequestInit> = {
      br: headers({ "Accept-Encoding": "br" }), identity: headers({}),
      headBr: headers({ "Accept-Encoding": "br" }, "HEAD"), head: headers({}, "HEAD"),
      knownBr: headers({ "Accept-Encoding": "br", "If-None-Match": `"${sha256Hex(b.buffers.get(`${asset}.br`) ?? "")}"` }),
      known: headers({ "If-None-Match": `"${sha256Hex(b.buffers.get(asset)!)}"` }),
      any: headers({ "If-None-Match": "*" }), range: headers({ Range: "bytes=0-1" }), badRange: headers({ Range: "bytes=99999999-" }),
      refused: headers({ "Accept-Encoding": "*;q=0" }),
    };
    const statuses: Record<string, number> = {};
    for (const [name, init] of Object.entries(requests)) {
      const res = await handleMediaRequest(new Request(`${TOURS}/tours/${key}/${b.sha}/${asset}`, init), ["tours", key, b.sha, ...asset.split("/")], { storage, publicBucket: PUBLIC });
      expect([res.headers.get("cache-control"), res.headers.get("x-robots-tag")], name).toEqual(["private, no-store", "noindex, nofollow"]);
      statuses[name] = res.status;
    }
    return statuses;
  }
  const LIVE = { br: 200, identity: 200, headBr: 200, head: 200, knownBr: 304, known: 304, any: 304, range: 206, badRange: 416, refused: 406 };
  const GONE = Object.fromEntries(Object.keys(LIVE).map((name) => [name, 404]));
  /** Gone in every form, and decided without touching the store. */
  async function expectGone(key: string, b: Export, why: string) {
    const reads = [vi.spyOn(storage, "headObject"), vi.spyOn(storage, "getObjectStream")];
    for (const asset of [PACK, "godot/index.html"]) expect(await probe(key, b, asset), why).toEqual(GONE);
    for (const read of reads) {
      expect(read, why).not.toHaveBeenCalled();
      read.mockRestore();
    }
  }

  it("refuses every bad export atomically, first and next time", async () => {
    const { jobId } = await reviewedJob();
    const start = await state(jobId);
    for (const [name, make, code] of BAD_EXPORTS) {
      const b = make();
      b.manifest.listing_key = jobId;
      b.sha = computeBundleSha256(b.manifest);
      const res = await publish(jobId, b);
      expect([res.status, (await res.json()).error], name).toEqual([422, code]);
    }
    expect(await state(jobId)).toEqual(start);

    // An old export without sidecars still publishes.
    const old = makeExport("job-old", { listingKey: jobId, sidecars: false });
    const first = await publish(jobId, old);
    expect(first.status).toBe(201);
    const listingId = (await first.json()).listing_id as string;
    const key = (await row(listingId)).asset_route_key;
    const live = await state(jobId);
    const bytes = live.objects.map((k) => sha256Hex(storage.getBuffer(PUBLIC, k)!));

    // A failed republication leaves it live and unchanged.
    for (const [name, make, code] of [BAD_EXPORTS[0], BAD_EXPORTS[5], BAD_EXPORTS[6]]) {
      const b = make();
      b.manifest.listing_key = listingId;
      b.sha = computeBundleSha256(b.manifest);
      const res = await publish(jobId, b);
      expect([res.status, (await res.json()).error], name).toEqual([422, code]);
    }
    const next = makeExport("job-next", { listingKey: listingId });
    const wrongEngine = await publish(jobId, next, { engine_id: ENGINE_ID });
    expect([wrongEngine.status, (await wrongEngine.json()).error]).toEqual([422, "engine_id_mismatch"]);
    storage.corruptCopies = true;
    const corrupt = await publish(jobId, next);
    storage.corruptCopies = false;
    expect([corrupt.status, (await corrupt.json()).error]).toEqual([409, "promoted_digest_mismatch"]);
    const now = await state(jobId);
    expect({ ...now, objects: null }).toEqual({ ...live, objects: null });
    expect(live.objects.map((k) => sha256Hex(storage.getBuffer(PUBLIC, k)!))).toEqual(bytes);
    expect(await probe(key, old)).toMatchObject({ br: 200, identity: 200, range: 206 });
    await expectGone(key, next, "a bundle that was never activated");

    // Publishing the live bytes again under another key does not touch the live objects.
    const copies = vi.spyOn(storage, "copyObject");
    const again = await publish(jobId, { ...old, manifest: { ...old.manifest, listing_key: listingId } });
    expect(again.status).toBeLessThan(500);
    copies.mockRestore();
    expect(live.objects.map((k) => sha256Hex(storage.getBuffer(PUBLIC, k)!))).toEqual(bytes);
  }, 120_000);

  it("revokes every form of every asset, on every route of the home", async () => {
    const { jobId, accountId } = await reviewedJob();
    const v1 = makeExport("home-1", { listingKey: jobId, packs: true, shell: sharedShell(ENGINE_ID) });
    const first = await publish(jobId, v1, { engine_id: ENGINE_ID });
    expect(first.status, await first.clone().text()).toBe(201);
    const lease = (await first.json()).listing_id as string;
    const token = await seedSession(db, accountId);
    const act = async (id: string, command: { action: "visibility"; visibility: "public" | "unlisted" | "private" } | { action: "transition"; to: "active" | "paused" }) => {
      const l = await row(id);
      const res = await runListingCommand(token, l.short_id, { ...command, revision: l.revision, ...(command.action === "transition" ? { confirm: true } : {}) } as ListingCommand);
      expect(res).toMatchObject({ ok: true });
    };

    // A second offer on the same home, with its own address for the same stored files.
    const home = (await row(lease)).property_id;
    const [sale, broker] = [randomUUID(), (await one<{ id: string }>(`INSERT INTO public.accounts (email, status) VALUES ($1, 'verified') RETURNING id`, [`${randomUUID()}@example.com`])).id];
    await db.query(
      `INSERT INTO public.listings (id, property_id, slug, owner_account_id, site_id, title, property_type, unit_precision, lifecycle)
       VALUES ($1, $2, $3, $4, $5, 'Sale', 'Residential', 'floor_band', 'draft')`, [sale, home, `sale-${sale.slice(0, 8)}`, broker, SITE]);
    await ops.query(`SELECT 1 FROM public.fact_record($1, 'list_price', $2, NULL, now())`,
      [sale, JSON.stringify({ state: "confirmed", value: 4_000_000_000, currency: "VND", frequency: "OneTime", provenance: "owner_intake" })]);
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      await c.query(`UPDATE public.listings SET lifecycle = 'active', visibility = 'public', published_at = now(),
        current_bundle_id = (SELECT current_bundle_id FROM public.properties WHERE id = $2) WHERE id = $1`, [sale, home]);
      await recompilePropertyDossiers(c, { propertyId: home, listingId: sale, now: new Date(), buildMediaAndTour: buildDossierMediaAndTour });
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    if ((await row(lease)).visibility !== "public") await act(lease, { action: "visibility", visibility: "public" });
    const key = async (id: string) => (await row(id)).asset_route_key;
    const other = await key(sale);

    // Public.
    const publicKey = await key(lease);
    expect(publicKey).not.toBe(other);
    for (const k of [publicKey, other]) for (const asset of [PACK, "godot/index.html", "godot/unit.mobile.pck"]) expect(await probe(k, v1, asset)).toEqual(LIVE);
    await expectGone(home, v1, "a home is not an address");
    await expectGone(randomUUID(), v1, "an unknown address");

    // Unlisted: a new address, and the old one is dead.
    await act(lease, { action: "visibility", visibility: "unlisted" });
    const unlistedKey = await key(lease);
    expect(await probe(unlistedKey, v1)).toEqual(LIVE);
    await expectGone(publicKey, v1, "the address from when it was public");

    // Private, paused and back.
    await act(lease, { action: "visibility", visibility: "private" });
    await expectGone(await key(lease), v1, "private");
    await expectGone(unlistedKey, v1, "private, old address");
    expect(await probe(other, v1), "the other offer is not affected").toEqual(LIVE);
    await act(lease, { action: "visibility", visibility: "public" });
    expect(await probe(await key(lease), v1)).toEqual(LIVE);
    await act(lease, { action: "transition", to: "paused" });
    await expectGone(await key(lease), v1, "paused");
    expect(await probe(other, v1)).toEqual(LIVE);
    await act(lease, { action: "transition", to: "active" });
    expect(await probe(await key(lease), v1)).toEqual(LIVE);

    // Rotated by an operator.
    const leaked = await key(lease);
    const rotated = await handleOpsListingRotatePost(opsRequest({ disposition: "gone", reason: "leaked" }), (await row(lease)).slug, deps());
    expect(rotated.status, await rotated.clone().text()).toBe(200);
    await expectGone(leaked, v1, "rotated");
    expect(await probe(await key(lease), v1)).toEqual(LIVE);

    // A new version replaces the old digest on both offers, and a rollback swaps them back.
    const v2 = makeExport("home-2", { listingKey: lease, packs: true });
    expect((await publish(jobId, v2)).status).toBe(201);
    for (const k of [await key(lease), other]) {
      expect(await probe(k, v2)).toEqual(LIVE);
      await expectGone(k, v1, "superseded");
    }
    const back = await handleOpsListingRollbackPost(opsRequest({ to_version: 1 }), (await row(lease)).slug, deps());
    expect(back.status, await back.clone().text()).toBe(200);
    for (const k of [await key(lease), other]) {
      expect(await probe(k, v1)).toEqual(LIVE);
      await expectGone(k, v2, "rolled back");
    }

    // The home is taken down: every offer, every version, at once.
    const keys = [await key(lease), other];
    const engineObjects = storage.listKeys(PUBLIC, "public/engine/");
    const down = await handleOpsListingUnpublishPost(opsRequest({ reason: "owner asked", withdraw_property: true }), (await row(lease)).slug, deps());
    expect(down.status, await down.clone().text()).toBe(200);
    for (const k of [...keys, publicKey, unlistedKey, leaked, lease, sale]) for (const b of [v1, v2]) await expectGone(k, b, "withdrawn");
    // It never reaches the engine other tours still use.
    expect(storage.listKeys(PUBLIC, "public/engine/")).toEqual(engineObjects);
  }, 120_000);
});
