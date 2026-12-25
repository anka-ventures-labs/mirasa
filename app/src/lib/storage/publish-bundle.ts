import { createHash } from "node:crypto";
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
const MAX_FILE_BYTES = 256 * MiB;
/** Input, output and total work of Brotli decoding. Today's pack is 18 MiB, 42 MiB decoded. */
export const SIDECAR_LIMITS = {
  encodedBytes: 64 * MiB,
  decodedBytes: 128 * MiB,
  totalBytes: 512 * MiB,
} as const;

const PUBLISH_CONCURRENCY = 5;
const ROOT_JPEG_PATHS = new Set(["poster.jpg", "tour-still.jpg", "og.jpg"]);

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

async function runConcurrent<T>(
  items: readonly T[],
  fn: (item: T) => Promise<BundleRejection | null>,
): Promise<BundleRejection | null> {
  let next = 0;
  let rejection: BundleRejection | null = null;
  let failure: { error: unknown } | undefined;
  const worker = async () => {
    while (!rejection && !failure && next < items.length) {
      try {
        const res = await fn(items[next++]);
        if (res && !rejection) rejection = res;
      } catch (err) {
        failure ??= { error: err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PUBLISH_CONCURRENCY, items.length) }, worker));
  if (failure) throw failure.error;
  return rejection;
}

/** Single-pass streaming SHA-256 + Brotli decode with expansion-bomb and trailing-byte guards. */
async function verifySidecarStream(
  stream: ReadableStream<Uint8Array>,
  file: TourBundleFileEntry,
  identity: TourBundleFileEntry,
): Promise<"ok" | "staged_digest_mismatch" | "sidecar_decode_mismatch"> {
  const encodedHash = createHash("sha256");
  const decodedHash = createHash("sha256");
  const decoder = createBrotliDecompress();
  let encodedBytes = 0;
  let decodedBytes = 0;
  let decodeFailed = false;
  let decoderClosed = false;

  const decoderDone = new Promise<void>((resolve) => {
    const finish = () => {
      decoderClosed = true;
      resolve();
    };
    decoder.once("end", finish).once("close", finish).once("error", () => {
      decodeFailed = true;
      finish();
    });
  });

  decoder.on("data", (chunk: Buffer) => {
    if (decodeFailed) return;
    decodedBytes += chunk.byteLength;
    if (decodedBytes > identity.bytes) {
      decodeFailed = true;
      decoder.destroy();
    } else {
      decodedHash.update(chunk);
    }
  });

  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      encodedBytes += value.byteLength;
      if (encodedBytes > file.bytes) {
        decoder.destroy();
        await reader.cancel().catch(() => undefined);
        await decoderDone;
        return "staged_digest_mismatch";
      }
      encodedHash.update(value);
      if (!decodeFailed && !decoderClosed && !decoder.write(value)) {
        await new Promise<void>((resolve) => {
          const onEvent = () => {
            decoder.off("drain", onEvent).off("close", onEvent).off("error", onEvent);
            resolve();
          };
          decoder.once("drain", onEvent).once("close", onEvent).once("error", onEvent);
        });
      }
    }
  } catch (error) {
    decoder.destroy();
    await decoderDone;
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (encodedBytes !== file.bytes || encodedHash.digest("hex") !== file.sha256) {
    decoder.destroy();
    await decoderDone;
    return "staged_digest_mismatch";
  }
  if (!decodeFailed && !decoderClosed) decoder.end();
  await decoderDone;

  return !decodeFailed &&
    decoder.bytesWritten === file.bytes &&
    decodedBytes === identity.bytes &&
    decodedHash.digest("hex") === identity.sha256
    ? "ok"
    : "sidecar_decode_mismatch";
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

  const rejection = await runConcurrent(manifest.files, async (file) => {
    const object = await storage.getObjectStream({
      bucket: privateBucket,
      key: `${stagingPrefix}${file.path}`,
    });
    if (!object) return reject("staged_object_missing", { path: file.path });
    if (!object.etag) {
      await object.body.cancel().catch(() => undefined);
      throw new Error("Missing staged object ETag");
    }
    etags.set(file.path, object.etag);

    const source = sidecarSourceOf(file.path);
    if (source) {
      const outcome = await verifySidecarStream(object.body, file, byPath.get(source)!);
      return outcome === "ok" ? null : reject(outcome, { path: file.path });
    }

    const isPhoto = file.path.startsWith("godot/photos/") || ROOT_JPEG_PATHS.has(file.path);
    const isShell = file.path === "godot/index.html";
    if (!isPhoto && !isShell) {
      return (await streamMatches(object.body, file)) ? null : reject("staged_digest_mismatch", { path: file.path });
    }

    const bytes = await readStreamToBuffer(object.body, file.bytes);
    if (bytes?.byteLength !== file.bytes || sha256Hex(bytes) !== file.sha256) {
      return reject("staged_digest_mismatch", { path: file.path });
    }
    if (isPhoto) {
      const inspection = inspectJpegBufferMetadata(bytes);
      if (!inspection.validJpeg || inspection.hasForbiddenMetadata) {
        return reject("staged_photo_metadata_violation", { path: file.path, findings: inspection.findings });
      }
    }
    return isShell ? checkSharedEngine(bytes.toString("utf8"), input) : null;
  });

  return rejection ?? { ok: true, etags };
}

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
    if (object.contentEncoding || object.contentLength !== file.bytes) {
      await object.body.cancel().catch(() => undefined);
      return false;
    }
    return streamMatches(object.body, file);
  };

  const refused = await runConcurrent(manifest.files, async (file) => {
    if (await isPromoted(file)) return null;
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
    return (await isPromoted(file)) ? null : reject("promoted_digest_mismatch", { path: file.path }, 409);
  });
  if (refused) return refused;

  // Kept beside the files for recovery. The media route never serves it.
  await storage.putObject({
    bucket: publicBucket,
    key: `${buildPublicTourPrefix(propertyId, bundleSha256)}bundle.json`,
    body: Buffer.from(canonicalizeJson(manifest), "utf8"),
    contentType: "application/json; charset=utf-8",
    cacheControl: "no-store",
  });
  return null;
}
