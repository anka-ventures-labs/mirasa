import type { QueryResultRow } from "pg";
import { requirePool, type DbRole } from "@/lib/db/pool";

/**
 * The minimal database surface the ledger adapters need. A `pg` `Pool` and a
 * `PoolClient` both satisfy it, so a caller can pass its own transaction client
 * and compose a ledger call with its domain writes atomically.
 */
export interface LedgerQueryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[] }>;
}

export interface LedgerCallOptions {
  /**
   * Run on this executor instead of the role's pool. When it is a transaction
   * client the caller owns the transaction, the lock order (accounts ascending
   * before anything else, see migration 004) and any retry.
   */
  readonly db?: LedgerQueryable;
}

/** The SQL function returned something the adapter does not understand. */
export class LedgerContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerContractError";
  }
}

const RETRYABLE_SQLSTATES = new Set(["40P01", "40001"]); // deadlock, serialization
const MAX_ATTEMPTS = 3;

function isRetryable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && RETRYABLE_SQLSTATES.has(code);
}

/**
 * Calls one ledger SQL function and returns its rows.
 *
 * On the role pool each call is its own READ COMMITTED transaction, so a deadlock
 * or serialization failure is retried with the same arguments (every function is
 * idempotent on its key), bounded, with no external effect inside the retry.
 * On a caller-supplied executor nothing is retried: a failed statement has
 * already aborted the caller's transaction.
 */
export async function callLedgerFunction<R extends QueryResultRow>(
  role: DbRole,
  text: string,
  values: unknown[],
  options: LedgerCallOptions = {},
): Promise<R[]> {
  if (options.db) {
    return (await options.db.query<R>(text, values)).rows;
  }

  const pool = requirePool(role);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return (await pool.query<R>(text, values)).rows;
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isRetryable(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 15 * attempt));
    }
  }
}

export function singleRow<R>(rows: R[], fn: string): R {
  const row = rows[0];
  if (rows.length !== 1 || row === undefined) {
    throw new LedgerContractError(`${fn} returned ${rows.length} rows; expected 1.`);
  }
  return row;
}
