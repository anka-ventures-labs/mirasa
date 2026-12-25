import { z } from "zod";
import { sha256Hex } from "@/lib/security/verify";
import {
  buildPublicEngineInventoryKey,
  buildPublicEngineKey,
  buildPublicEngineSidecarKey,
  ENGINE_FILENAMES,
  type EngineFilename,
} from "./keys";
import { readStreamToBuffer } from "./streams";
import type { StoragePort } from "./types";

/**
 * Approved shared engines (docs/TURNKEY_ENGINE_PLAN.md §2.2 A).
 *
 * An engine is approved when `public/engine/<id>/inventory.json` exists and describes exactly
 * that ID. Only `scripts/release-engine.mjs`, run by an operator, writes below
 * `public/engine/`. This module and the publish handlers only read there.
 */

const MAX_INVENTORY_BYTES = 64 * 1024;
/** Bounded LRU of validated write-once approvals, scoped per StoragePort instance. */
const MAX_CACHED_ENGINES = 32;
const approvedEngineCaches = new WeakMap<StoragePort, Map<string, EngineInventory>>();

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const stored = { bytes: z.number().int().min(1).max(256 * 1024 * 1024), sha256: digest };
const engineFile = (contentType: string) =>
  z
    .object({
      ...stored,
      content_type: z.literal(contentType),
      br: z.object(stored).strict(),
    })
    .strict();

/** The export's own `engine_manifest.json` format, `mirasa.engine/1`. */
export const EngineInventorySchema = z
  .object({
    schema: z.literal("mirasa.engine/1"),
    engine_id: digest,
    godot_version: z.string().min(1).max(120),
    template_sha256: digest,
    brotli: z
      .object({
        version: z.string().min(1).max(40),
        quality: z.number().int().min(0).max(11),
        lgwin: z.number().int().min(10).max(24),
      })
      .strict(),
    files: z
      .object({
        "index.audio.position.worklet.js": engineFile("application/javascript"),
        "index.audio.worklet.js": engineFile("application/javascript"),
        "index.js": engineFile("application/javascript"),
        "index.wasm": engineFile("application/wasm"),
      } satisfies Record<EngineFilename, z.ZodTypeAny>)
      .strict(),
  })
  .strict()
  .refine((record) => record.engine_id === computeEngineId(record.files), {
    message: "engine_id does not match the engine files",
    path: ["engine_id"],
  });

export type EngineInventory = z.infer<typeof EngineInventorySchema>;

/** SHA-256 of the canonical JSON that maps each engine file to its identity digest. */
export function computeEngineId(files: Record<EngineFilename, { sha256: string }>): string {
  // ENGINE_FILENAMES is sorted, so this is already canonical JSON.
  return sha256Hex(
    JSON.stringify(Object.fromEntries(ENGINE_FILENAMES.map((name) => [name, files[name].sha256]))),
  );
}

/**
 * The approval record of one engine, or null when it is not approved.
 * Validated write-once approvals are cached in a small bounded LRU per storage driver.
 * Missing or invalid records are NEVER cached.
 */
export async function loadApprovedEngine(
  storage: StoragePort,
  bucket: string,
  engineId: string,
): Promise<EngineInventory | null> {
  const cacheKey = `${bucket}\0${engineId}`;
  let cache = approvedEngineCaches.get(storage);
  const hit = cache?.get(cacheKey);
  if (hit) {
    // Refresh LRU recency
    cache!.delete(cacheKey);
    cache!.set(cacheKey, hit);
    return hit;
  }

  const object = await storage.getObjectStream({
    bucket,
    key: buildPublicEngineInventoryKey(engineId),
  });
  if (!object) return null;
  const raw = await readStreamToBuffer(object.body, MAX_INVENTORY_BYTES);
  if (!raw) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  const parsed = EngineInventorySchema.safeParse(json);
  if (!parsed.success || parsed.data.engine_id !== engineId) return null;

  if (!cache) {
    cache = new Map();
    approvedEngineCaches.set(storage, cache);
  } else if (cache.size >= MAX_CACHED_ENGINES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(cacheKey, parsed.data);
  return parsed.data;
}

/** True when all eight objects of an approved engine are in place at their recorded size. */
export async function isEngineServable(
  storage: StoragePort,
  bucket: string,
  engine: EngineInventory,
): Promise<boolean> {
  const checks = await Promise.all(
    ENGINE_FILENAMES.map(async (name) => {
      const file = engine.files[name];
      const [identity, br] = await Promise.all([
        storage.headObject({ bucket, key: buildPublicEngineKey(engine.engine_id, name) }),
        storage.headObject({ bucket, key: buildPublicEngineSidecarKey(engine.engine_id, name) }),
      ]);
      return identity?.contentLength === file.bytes && br?.contentLength === file.br.bytes;
    }),
  );
  return checks.every(Boolean);
}
