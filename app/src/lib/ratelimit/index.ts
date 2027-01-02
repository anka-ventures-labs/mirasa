import { getPool, type DbRole } from "@/lib/db/pool";
import { computeHmacSha256Buffer } from "@/lib/security/verify";

const DEV_FALLBACK_RATE_LIMIT_SECRET =
  "mirasa-dev-only-rate-limit-hmac-secret-not-for-prod";

export interface RateLimitRule {
  readonly bucket: string;
  readonly limit: number;
  readonly windowSeconds: number;
}

/**
 * Default rate-limit buckets (§6.3).
 * Tunable in code without requiring a database migration.
 */
export const RATE_LIMIT_RULES = {
  otp_send: { bucket: "otp_send", limit: 3, windowSeconds: 15 * 60 },
  otp_send_daily: { bucket: "otp_send_daily", limit: 10, windowSeconds: 24 * 60 * 60 },
  otp_send_ip: { bucket: "otp_send_ip", limit: 10, windowSeconds: 60 * 60 },
  signup_ip: { bucket: "signup_ip", limit: 5, windowSeconds: 24 * 60 * 60 },
  mira_quick: { bucket: "mira_quick", limit: 30, windowSeconds: 60 },
  mira_turn: { bucket: "mira_turn", limit: 6, windowSeconds: 60 },
  lead: { bucket: "lead", limit: 5, windowSeconds: 60 * 60 },
  question: { bucket: "question", limit: 5, windowSeconds: 24 * 60 * 60 },
  atum_start: { bucket: "atum_start", limit: 20, windowSeconds: 15 * 60 },
  atum_recovery: { bucket: "atum_recovery", limit: 10, windowSeconds: 15 * 60 },
  upload_init: { bucket: "upload_init", limit: 100, windowSeconds: 60 * 60 },
  // Slows down guessing at `/p/<slug>`; far above what a person opens in a minute.
  listing_command: { bucket: "listing_command", limit: 120, windowSeconds: 60 },
  slug_lookup: { bucket: "slug_lookup", limit: 120, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitRule>;

export function resolveRateLimitHmacSecret(): string {
  const configured = process.env.RATE_LIMIT_HMAC_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return configured;
  }
  const isProd =
    process.env.MIRASA_ENV === "production" ||
    process.env.NODE_ENV === "production";
  if (isProd) {
    throw new Error(
      "RATE_LIMIT_HMAC_SECRET (>= 16 chars) is required in production.",
    );
  }
  return DEV_FALLBACK_RATE_LIMIT_SECRET;
}

/**
 * Derive an opaque 32-byte HMAC-SHA256 key for rate-limit storage.
 * Raw identifiers (emails, IPs, visitor IDs) are never persisted (§3.1, §6.3).
 */
export function computeRateLimitKeyHash(
  bucket: string,
  identifier: string,
  secret = resolveRateLimitHmacSecret(),
): Buffer {
  const normalizedBucket = bucket.trim().toLowerCase();
  const normalizedId = identifier.trim().toLowerCase();
  if (!normalizedBucket || !normalizedId) {
    throw new Error("Rate limit bucket and identifier must be non-empty.");
  }
  return computeHmacSha256Buffer(secret, `${normalizedBucket}\0${normalizedId}`);
}

export interface RateLimitExecutor {
  hit(input: {
    bucket: string;
    keyHash: Buffer;
    limit: number;
    windowSeconds: number;
  }): Promise<boolean>;
}

export interface RateLimitResult {
  allowed: boolean;
  bucket: string;
  limit: number;
  windowSeconds: number;
}

/**
 * Check and increment an atomic fixed-window rate limit in PostgreSQL via
 * `public.rate_limit_hit(bucket, key_hash, limit, window_seconds)`.
 * Fails closed in production if the database is unavailable.
 */
export async function checkRateLimit(input: {
  rule: RateLimitRule;
  identifier: string;
  role?: DbRole;
  secret?: string;
  executor?: RateLimitExecutor;
}): Promise<RateLimitResult> {
  const { rule, identifier, role = "app", secret, executor } = input;
  const keyHash = computeRateLimitKeyHash(rule.bucket, identifier, secret);

  if (executor) {
    const allowed = await executor.hit({
      bucket: rule.bucket,
      keyHash,
      limit: rule.limit,
      windowSeconds: rule.windowSeconds,
    });
    return {
      allowed,
      bucket: rule.bucket,
      limit: rule.limit,
      windowSeconds: rule.windowSeconds,
    };
  }

  const pool = getPool(role);
  if (!pool) {
    const isProd =
      process.env.MIRASA_ENV === "production" ||
      process.env.NODE_ENV === "production";
    if (isProd) {
      return {
        allowed: false,
        bucket: rule.bucket,
        limit: rule.limit,
        windowSeconds: rule.windowSeconds,
      };
    }
    return {
      allowed: true,
      bucket: rule.bucket,
      limit: rule.limit,
      windowSeconds: rule.windowSeconds,
    };
  }

  try {
    const res = await pool.query<{ allowed: boolean }>(
      "SELECT public.rate_limit_hit($1, $2, $3, $4) AS allowed",
      [rule.bucket, keyHash, rule.limit, rule.windowSeconds],
    );
    return {
      allowed: Boolean(res.rows[0]?.allowed),
      bucket: rule.bucket,
      limit: rule.limit,
      windowSeconds: rule.windowSeconds,
    };
  } catch {
    // Fail closed on DB errors (Moon2 M10 lesson)
    return {
      allowed: false,
      bucket: rule.bucket,
      limit: rule.limit,
      windowSeconds: rule.windowSeconds,
    };
  }
}

/**
 * In-memory fixed-window executor strictly for unit tests.
 */
export function createInMemoryRateLimitExecutor(
  nowMs: () => number = () => Date.now(),
): RateLimitExecutor {
  const counts = new Map<string, number>();

  return {
    async hit({ bucket, keyHash, limit, windowSeconds }) {
      if (limit <= 0) return false;
      const windowStart =
        Math.floor(nowMs() / 1000 / windowSeconds) * windowSeconds;
      const key = `${bucket}:${keyHash.toString("hex")}:${windowStart}`;
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return next <= limit;
    },
  };
}
