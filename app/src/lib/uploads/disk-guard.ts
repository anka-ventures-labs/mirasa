import { statfs } from "node:fs/promises";

/**
 * Default free-space safety floor on `MINIO_DATA_VOLUME`: 20 GiB (§2.3, §6.2 T19).
 */
export const DEFAULT_DISK_SAFETY_FLOOR_BYTES = 20 * 1024 * 1024 * 1024;

export interface DiskStatSnapshot {
  /** Fundamental file system block size in bytes. */
  readonly bsize: number | bigint;
  /** Free blocks available to unprivileged users. */
  readonly bavail: number | bigint;
}

export type DiskStatProvider = (volumePath: string) => Promise<DiskStatSnapshot>;

export interface DiskGuardConfig {
  readonly volumePath?: string;
  readonly floorBytes?: number;
  readonly statProvider?: DiskStatProvider;
  readonly env?: NodeJS.ProcessEnv;
}

export type DiskGuardCheckResult =
  | {
      readonly allowed: true;
      readonly volumePath: string;
      readonly freeBytes: number;
      readonly projectedFreeBytes: number;
      readonly floorBytes: number;
    }
  | {
      readonly allowed: false;
      readonly reason: "insufficient_disk_space" | "disk_stat_unavailable";
      readonly volumePath: string | null;
      readonly freeBytes: number | null;
      readonly projectedFreeBytes: number | null;
      readonly floorBytes: number;
    };

export interface DiskGuard {
  check(input: {
    requestedBytes: number;
    pendingBytes?: number;
  }): Promise<DiskGuardCheckResult>;
}

const defaultStatProvider: DiskStatProvider = async (volumePath: string) => {
  const stats = await statfs(volumePath);
  return {
    bsize: stats.bsize,
    bavail: stats.bavail,
  };
};

export function resolveDiskFloorBytes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.MINIO_DISK_FLOOR_BYTES?.trim();
  if (!raw) return DEFAULT_DISK_SAFETY_FLOOR_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_DISK_SAFETY_FLOOR_BYTES;
  }
  return parsed;
}

export function resolveMinioVolumePath(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const configured = env.MINIO_DATA_VOLUME?.trim();
  if (configured && configured.length > 0) {
    return configured;
  }
  const isProd =
    env.MIRASA_ENV === "production" || env.NODE_ENV === "production";
  if (isProd) {
    // Fail closed in production when MINIO_DATA_VOLUME is not configured (§2.5)
    return null;
  }
  return process.cwd();
}

/**
 * Create a disk-space guard enforcing the 20 GB safety floor on `MINIO_DATA_VOLUME`
 * (§2.3, §2.5, §6.2 T19). Always fails closed if volume stats are unavailable.
 */
export function createDiskGuard(config: DiskGuardConfig = {}): DiskGuard {
  const env = config.env ?? process.env;
  const floorBytes = config.floorBytes ?? resolveDiskFloorBytes(env);
  const statProvider = config.statProvider ?? defaultStatProvider;

  return {
    async check(input: {
      requestedBytes: number;
      pendingBytes?: number;
    }): Promise<DiskGuardCheckResult> {
      const volumePath =
        config.volumePath !== undefined
          ? config.volumePath
          : resolveMinioVolumePath(env);

      if (!volumePath) {
        return {
          allowed: false,
          reason: "disk_stat_unavailable",
          volumePath: null,
          freeBytes: null,
          projectedFreeBytes: null,
          floorBytes,
        };
      }

      const requestedBytes = Math.max(0, Math.trunc(input.requestedBytes));
      const pendingBytes = Math.max(0, Math.trunc(input.pendingBytes ?? 0));

      let stats: DiskStatSnapshot;
      try {
        stats = await statProvider(volumePath);
      } catch {
        return {
          allowed: false,
          reason: "disk_stat_unavailable",
          volumePath,
          freeBytes: null,
          projectedFreeBytes: null,
          floorBytes,
        };
      }

      const bsize = Number(stats.bsize);
      const bavail = Number(stats.bavail);
      if (
        !Number.isFinite(bsize) ||
        !Number.isFinite(bavail) ||
        bsize <= 0 ||
        bavail < 0
      ) {
        return {
          allowed: false,
          reason: "disk_stat_unavailable",
          volumePath,
          freeBytes: null,
          projectedFreeBytes: null,
          floorBytes,
        };
      }

      const freeBytes = bsize * bavail;
      const projectedFreeBytes = freeBytes - requestedBytes - pendingBytes;

      if (projectedFreeBytes < floorBytes) {
        return {
          allowed: false,
          reason: "insufficient_disk_space",
          volumePath,
          freeBytes,
          projectedFreeBytes,
          floorBytes,
        };
      }

      return {
        allowed: true,
        volumePath,
        freeBytes,
        projectedFreeBytes,
        floorBytes,
      };
    },
  };
}
