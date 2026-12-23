import { S3StorageDriver } from "./s3-driver";
import type { StorageConfig, StoragePort } from "./types";

export * from "./types";
export * from "./keys";
export * from "./bundle";
export * from "./jpeg-inspect";
export * from "./engine-inventory";
export { S3StorageDriver } from "./s3-driver";
export { MemoryStorageDriver } from "./memory-driver";

declare global {
  var __mirasaStorageSingleton:
    | { cacheKey: string; driver: StoragePort }
    | undefined;
}

/**
 * Resolve S3-compatible storage configuration from environment variables (§2.5, §2.7).
 * Defaults to ASUS MinIO path-style mode when `S3_ENDPOINT` is configured.
 */
export function resolveStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): StorageConfig {
  const endpoint = env.S3_ENDPOINT?.trim() || undefined;
  const presignEndpoint = env.S3_PRESIGN_ENDPOINT?.trim() || undefined;
  const region = env.S3_REGION?.trim() || "us-east-1";
  const rawForcePathStyle = env.S3_FORCE_PATH_STYLE?.trim().toLowerCase();
  const forcePathStyle =
    rawForcePathStyle === "true" ||
    rawForcePathStyle === "1" ||
    (rawForcePathStyle === undefined && Boolean(endpoint));

  return {
    endpoint,
    presignEndpoint,
    region,
    forcePathStyle,
    privateBucket: env.S3_BUCKET_PRIVATE?.trim() || "mirasa-private",
    publicBucket: env.S3_BUCKET_PUBLIC?.trim() || "mirasa-public",
    accessKeyId: env.S3_ACCESS_KEY_ID?.trim() || undefined,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY?.trim() || undefined,
  };
}

/**
 * Lazily returns a singleton `S3StorageDriver` keyed by active config.
 */
export function getStorageDriver(
  env: NodeJS.ProcessEnv = process.env,
): StoragePort {
  const config = resolveStorageConfig(env);
  const cacheKey = JSON.stringify([
    config.endpoint,
    config.presignEndpoint,
    config.region,
    config.forcePathStyle,
    config.accessKeyId,
  ]);
  if (globalThis.__mirasaStorageSingleton?.cacheKey === cacheKey) {
    return globalThis.__mirasaStorageSingleton.driver;
  }
  const driver = new S3StorageDriver(config);
  globalThis.__mirasaStorageSingleton = { cacheKey, driver };
  return driver;
}
