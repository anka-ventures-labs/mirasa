import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";

export type DbRole = "app" | "ops" | "auth";

const DEFAULT_POOL_MAX = 8; // Tuned for ASUS 3.2 GiB RAM host (§2.3)
const MAX_ALLOWED_POOL_SIZE = 20;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECTION_TIMEOUT_MS = 5_000;

interface CachedPoolEntry {
  connectionString: string;
  max: number;
  pool: Pool;
}

declare global {
  var __mirasaPgPools: Partial<Record<DbRole, CachedPoolEntry>> | undefined;
}

function getPoolStore(): Partial<Record<DbRole, CachedPoolEntry>> {
  if (!globalThis.__mirasaPgPools) {
    globalThis.__mirasaPgPools = {};
  }
  return globalThis.__mirasaPgPools;
}

export function resolvePoolMax(): number {
  const raw = process.env.PG_POOL_MAX?.trim();
  if (!raw) return DEFAULT_POOL_MAX;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_POOL_MAX;
  }
  return Math.min(parsed, MAX_ALLOWED_POOL_SIZE);
}

export function resolveDatabaseUrl(role: DbRole = "app"): string | null {
  let candidate: string | undefined;
  switch (role) {
    case "ops":
      candidate = process.env.OPS_DATABASE_URL || process.env.DATABASE_URL;
      break;
    case "auth":
      candidate = process.env.AUTH_DATABASE_URL || process.env.DATABASE_URL;
      break;
    case "app":
    default:
      candidate = process.env.DATABASE_URL;
      break;
  }
  const trimmed = candidate?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

/**
 * Returns a lazily initialized Postgres pool for the requested role,
 * or `null` when no connection URL is configured.
 */
export function getPool(role: DbRole = "app"): Pool | null {
  const connectionString = resolveDatabaseUrl(role);
  if (!connectionString) return null;

  const max = resolvePoolMax();
  const store = getPoolStore();
  const existing = store[role];

  if (
    existing &&
    existing.connectionString === connectionString &&
    existing.max === max
  ) {
    return existing.pool;
  }

  if (existing) {
    void existing.pool.end().catch(() => undefined);
  }

  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: DEFAULT_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: DEFAULT_CONNECTION_TIMEOUT_MS,
  });

  store[role] = { connectionString, max, pool };
  return pool;
}

export function requirePool(role: DbRole = "app"): Pool {
  const pool = getPool(role);
  if (!pool) {
    throw new Error(`Database connection is not configured for role '${role}'.`);
  }
  return pool;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: readonly unknown[] = [],
  role: DbRole = "app",
): Promise<QueryResult<T>> {
  const pool = requirePool(role);
  return pool.query<T>(text, params as unknown[]);
}

export async function withTransaction<T>(
  work: (client: PoolClient) => Promise<T>,
  role: DbRole = "app",
): Promise<T> {
  const pool = requirePool(role);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface DatabaseHealthResult {
  ok: boolean;
  configured: boolean;
  latencyMs: number | null;
}

/**
 * Safe database connectivity check. Never leaks connection strings, credentials,
 * or raw PostgreSQL error details.
 */
export async function checkDatabaseHealth(
  role: DbRole = "app",
): Promise<DatabaseHealthResult> {
  const pool = getPool(role);
  if (!pool) {
    return { ok: false, configured: false, latencyMs: null };
  }

  const startedAt = Date.now();
  try {
    const res = await pool.query<{ ok: number }>("SELECT 1 AS ok");
    const ok = res.rows[0]?.ok === 1;
    return {
      ok,
      configured: true,
      latencyMs: Date.now() - startedAt,
    };
  } catch {
    return {
      ok: false,
      configured: true,
      latencyMs: Date.now() - startedAt,
    };
  }
}

export async function closeAllPools(): Promise<void> {
  const store = getPoolStore();
  const entries = Object.values(store).filter(
    (entry): entry is CachedPoolEntry => Boolean(entry),
  );
  globalThis.__mirasaPgPools = {};
  await Promise.all(
    entries.map((entry) => entry.pool.end().catch(() => undefined)),
  );
}
