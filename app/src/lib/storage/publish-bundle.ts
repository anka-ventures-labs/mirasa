import { createHash } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress } from "node:zlib";
import { sha256Hex } from "@/lib/security/verify";
import {
  canonicalizeJson,
  SCENE_PACK_PATHS,
  sidecarSourceOf,
  type TourBundleFileEntry,
  type TourBundleManifest,
} from "./bundle";
import { isEngineServable, loadApprovedEngine } from "./engine-inventory";
import { inspectJpegBufferMetadata } from "./jpeg-inspect";
import {
  buildPublicTourKey,
  buildPublicTourPrefix,
  contentTypeForAssetPath,
  ENGINE_FILENAMES,
} from "./keys";
import { readStreamToBuffer, streamMatches } from "./streams";
import { SourceObjectChangedError, type StoragePort } from "./types";

/**
 * The server's own check and copy of a staged bundle, shared by the pilot and the job
 * publication. Nothing the operator's tool claims is taken on trust.
 */

const MiB = 1024 * 1024;
const MAX_MANIFEST_BYTES = 4 * MiB;
/** Same as the largest object staging-sign accepts. */
const MAX_FILE_BYTES = 256 * MiB;
/** Input, output and total work of Brotli decoding. Today's pack is 18 MiB, 42 MiB decoded. */
export const SIDECAR_LIMITS = {
  encodedBytes: 64 * MiB,
  decodedBytes: 128 * MiB,
  totalBytes: 512 * MiB,
} as const;

export interface BundleRejection {
  ok: false;
  status: 409 | 422;
  body: { error: string } & Record<string, unknown>;
}

const reject = (error: string, detail: Record<string, unknown> = {}, status: 409 | 422 = 422): BundleRejection => ({
  ok: false,
  status,
  body: { error, ...detail },
});

export interface StagedBundleInput {
  storage: StoragePort;
  privateBucket: string;
  publicBucket: string;
  stagingPrefix: string;
  manifest: TourBundleManifest;
  bundleSha256: string;
  /** Engine the operator's tool says the player uses. The player itself is authoritative. */
  engineId?: string;
}

export type VerifiedStaging = {
  ok: true;
  /** Exact object verified for each path. Only these may be copied. */
  etags: ReadonlyMap<string, string>;
};

/** Does `encoded` decode to exactly this file? Stops as soon as the output is too long. */
async function decodesTo(encoded: Buffer, identity: TourBundleFileEntry): Promise<boolean> {
  const hash = createHash("sha256");
  let bytes = 0;
  const decoder = createBrotliDecompress();
  try {
    await pipeline(
      Readable.from([encoded]),
      decoder,
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          bytes += chunk.byteLength;
          if (bytes > identity.bytes) return done(new Error("Decoded output too long"));
          hash.update(chunk);
          done();
        },
      }),
    );
  } catch {
    // The input is already in memory, so this can only be the data's fault.
    return false;
  }
  // Node ignores bytes after the end of the stream. A browser may not.
  return (
    decoder.bytesWritten === encoded.byteLength &&
    bytes === identity.bytes &&
    hash.digest("hex") === identity.sha256
  );
}

function checkLimits(files: readonly TourBundleFileEntry[]): BundleRejection | null {
  const byPath = new Map(files.map((file) => [file.path, file]));
  let total = 0;
  for (const file of files) {
    const source = sidecarSourceOf(file.path);
    const decoded = source ? byPath.get(source)!.bytes : 0;
    if (source) total += file.bytes + decoded;
    if (
      file.bytes > (source ? SIDECAR_LIMITS.encodedBytes : MAX_FILE_BYTES) ||
      decoded > SIDECAR_LIMITS.decodedBytes ||
      total > SIDECAR_LIMITS.totalBytes
    ) {
      return reject("bundle_limit_exceeded", { path: file.path });
    }
  }
  return null;
}

/**
 * A player that loads `/engine/<id>/index` works only if that engine has been released, and
 * only together with the files it was exported with. Read-only: publishing never adds one.
 */
async function checkSharedEngine(shell: string, input: StagedBundleInput): Promise<BundleRejection | null> {
  const mentions = shell.match(/\/engine\//g)?.length ?? 0;
  if (mentions === 0) {
    return input.engineId ? reject("engine_id_mismatch", { engine_id: input.engineId }) : null;
  }

  const ids = [...shell.matchAll(/\/engine\/([0-9a-f]{64})\/index\b/g)].map((match) => match[1]);
  const engineId = ids[0];
  const configs = [...shell.matchAll(/^const GODOT_CONFIG = (\{.*\});$/gm)];
  let config: { executable?: unknown; mainPack?: unknown } = {};
  try {
    config = JSON.parse(configs[0]?.[1] ?? "{}");
  } catch {
    // Refused below.
  }
  const paths = new Set(input.manifest.files.map((file) => file.path));
  const mainPack = `godot/${config.mainPack}`;
  if (
    ids.length !== mentions ||
    ids.some((id) => id !== engineId) ||
    configs.length !== 1 ||
    config.executable !== `/engine/${engineId}/index` ||
    shell.split(`<script src="/engine/${engineId}/index.js"></script>`).length !== 2 ||
    !(SCENE_PACK_PATHS as readonly string[]).includes(mainPack) ||
    !paths.has(mainPack)
  ) {
    return reject("engine_shell_invalid", { path: "godot/index.html" });
  }
  if (input.engineId && input.engineId !== engineId) {
    return reject("engine_id_mismatch", { engine_id: input.engineId });
  }

  const engine = await loadApprovedEngine(input.storage, input.publicBucket, engineId);
  const template = input.manifest.engine.template_sha256;
  if (
    !engine ||
    (template && template !== engine.template_sha256) ||
    !(await isEngineServable(input.storage, input.publicBucket, engine))
  ) {
    return reject("engine_not_approved", { engine_id: engineId });
  }
  for (const name of ENGINE_FILENAMES) {
    const file = input.manifest.files.find((entry) => entry.path === `godot/${name}`);
    if (file?.sha256 !== engine.files[name].sha256 || file.bytes !== engine.files[name].bytes) {
      return reject("engine_files_mismatch", { path: `godot/${name}` });
    }
  }
  return null;
}

/**
 * Check `bundle.json` and every listed file in staging: presence, length and SHA-256, that
 * photographs carry no metadata, that each Brotli sibling decodes to the file it stands for,
 * and that a shared engine is approved.
 */
export async function verifyStagedBundle(
  input: StagedBundleInput,
): Promise<VerifiedStaging | BundleRejection> {
  const { storage, privateBucket, stagingPrefix, manifest } = input;
  const overLimit = checkLimits(manifest.files);
  if (overLimit) return overLimit;

  const stagedManifest = await storage.getObjectStream({
    bucket: privateBucket,
    key: `${stagingPrefix}bundle.json`,
  });
  if (!stagedManifest) return reject("staged_manifest_missing", { path: "bundle.json" });
  let stagedSha: string;
  try {
    const raw = await readStreamToBuffer(stagedManifest.body, MAX_MANIFEST_BYTES);
    stagedSha = sha256Hex(canonicalizeJson(JSON.parse(raw!.toString("utf8"))));
  } catch {
    return reject("staged_manifest_invalid");
  }
  if (stagedSha !== input.bundleSha256) {
    return reject("staged_manifest_mismatch", { expected: input.bundleSha256, actual: stagedSha });
  }

  const byPath = new Map(manifest.files.map((file) => [file.path, file]));
  const etags = new Map<string, string>();
  for (const file of manifest.files) {
    const object = await storage.getObjectStream({
      bucket: privateBucket,
      key: `${stagingPrefix}${file.path}`,
    });
    if (!object) return reject("staged_object_missing", { path: file.path });
    if (!object.etag) throw new Error("Missing staged object ETag");
    etags.set(file.path, object.etag);

    const bytes = await readStreamToBuffer(object.body, file.bytes);
    if (bytes?.byteLength !== file.bytes || sha256Hex(bytes) !== file.sha256) {
      return reject("staged_digest_mismatch", { path: file.path });
    }

    const source = sidecarSourceOf(file.path);
    if (source && !(await decodesTo(bytes, byPath.get(source)!))) {
      return reject("sidecar_decode_mismatch", { path: file.path });
    }

    if (file.path.startsWith("godot/photos/") || ["poster.jpg", "tour-still.jpg", "og.jpg"].includes(file.path)) {
      const inspection = inspectJpegBufferMetadata(bytes);
      if (!inspection.validJpeg || inspection.hasForbiddenMetadata) {
        return reject("staged_photo_metadata_violation", { path: file.path, findings: inspection.findings });
      }
    }

    if (file.path === "godot/index.html") {
      const refused = await checkSharedEngine(bytes.toString("utf8"), input);
      if (refused) return refused;
    }
  }
  return { ok: true, etags };
}

/**
 * Copy the verified objects to `public/tours/<propertyId>/<bundleSha>/`, then read every copy
 * back. Call it before the database points at the prefix, and stop when it returns a
 * rejection. The prefix is named after its content and may already be live for this home, so
 * an object that is already right is left alone and nothing unverified ever replaces one.
 */
export async function promoteVerifiedBundle(
  input: StagedBundleInput & { etags: ReadonlyMap<string, string>; propertyId: string },
): Promise<BundleRejection | null> {
  const { storage, publicBucket, manifest, propertyId, bundleSha256 } = input;

  const isPromoted = async (file: TourBundleFileEntry): Promise<boolean> => {
    const object = await storage.getObjectStream({
      bucket: publicBucket,
      key: buildPublicTourKey(propertyId, bundleSha256, file.path),
    });
    if (!object) return false;
    // A stored Content-Encoding would describe the object twice once it is served.
    if (object.contentEncoding || object.contentLength !== file.bytes) {
      await object.body.cancel().catch(() => undefined);
      return false;
    }
    return streamMatches(object.body, file);
  };

  for (const file of manifest.files) {
    if (await isPromoted(file)) continue;
    try {
      await storage.copyObject({
        sourceEtag: input.etags.get(file.path)!,
        sourceBucket: input.privateBucket,
        sourceKey: `${input.stagingPrefix}${file.path}`,
        destinationBucket: publicBucket,
        destinationKey: buildPublicTourKey(propertyId, bundleSha256, file.path),
        contentType: contentTypeForAssetPath(file.path),
        cacheControl: "private, no-store",
      });
    } catch (err) {
      if (!(err instanceof SourceObjectChangedError)) throw err;
      return reject("staged_object_changed", { path: file.path }, 409);
    }
  }

  // Kept beside the files for recovery. The media route never serves it.
  await storage.putObject({
    bucket: publicBucket,
    key: `${buildPublicTourPrefix(propertyId, bundleSha256)}bundle.json`,
    body: Buffer.from(canonicalizeJson(manifest), "utf8"),
    contentType: "application/json; charset=utf-8",
    cacheControl: "no-store",
  });

  for (const file of manifest.files) {
    if (!(await isPromoted(file))) return reject("promoted_digest_mismatch", { path: file.path }, 409);
  }
  return null;
}
