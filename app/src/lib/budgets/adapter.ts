import { getPool } from "@/lib/db/pool";
import { DEFAULT_BUDGET_TTL_SECONDS } from "./pricing";
import type {
  BudgetCallOptions,
  BudgetEventStatus,
  BudgetQueryable,
  BudgetTakeReason,
  ReconcileLlmUsageInput,
  ReconcileLlmUsageResult,
  ReleaseLlmBudgetInput,
  ReleaseLlmBudgetResult,
  TakeLlmBudgetInput,
  TakeLlmBudgetResult,
} from "./types";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseBigIntField(value: unknown, fieldName: string): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Invalid integer value for ${fieldName}.`);
    }
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`Invalid bigint string for ${fieldName}.`);
    }
    return parsed;
  }
  throw new Error(`Missing integer value for ${fieldName}.`);
}

function parseNullableBigIntField(
  value: unknown,
  fieldName: string,
): number | null {
  if (value === null || value === undefined) return null;
  return parseBigIntField(value, fieldName);
}

export function parseNumericField(value: unknown, fieldName: string): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  throw new Error(`Invalid numeric value for ${fieldName}.`);
}

export function formatDateField(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

export function formatTimestampField(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function assertOptionalUuid(
  value: string | null | undefined,
  fieldName: string,
): string | null {
  if (value === null || value === undefined || value === "") return null;
  const trimmed = value.trim();
  if (!UUID_REGEX.test(trimmed)) {
    throw new Error(`${fieldName} must be a valid UUID.`);
  }
  return trimmed;
}

function assertRequiredUuid(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!UUID_REGEX.test(trimmed)) {
    throw new Error(`${fieldName} must be a valid UUID.`);
  }
  return trimmed;
}

function resolveQueryable(options: BudgetCallOptions | undefined): BudgetQueryable | null {
  if (options?.client) return options.client;
  return getPool(options?.role ?? "app");
}

interface TakeRow {
  ok: boolean;
  usage_id: string | null;
  reason: string;
  global_remaining_microusd: string | number;
  listing_remaining_microusd: string | number | null;
}

/**
 * Atomically reserve LLM budget before dispatching a physical model call (§5.1).
 *
 * Calls `public.llm_budget_take(...)` under deterministic lock order
 * (`global` -> secondary `listing:<uuid>` or `account:<uuid>`).
 * Fails closed (`ok: false, reason: "budget_unavailable"`) when the database
 * pool is not configured so no unbudgeted model call can ever slip through.
 */
export async function takeLlmBudget(
  input: TakeLlmBudgetInput,
  options?: BudgetCallOptions,
): Promise<TakeLlmBudgetResult> {
  const idempotencyKey = input.idempotencyKey.trim();
  if (!idempotencyKey) {
    throw new Error("takeLlmBudget: idempotencyKey is required.");
  }

  const modelRoute = input.modelRoute.trim();
  if (!modelRoute) {
    throw new Error("takeLlmBudget: modelRoute is required.");
  }

  if (
    !Number.isSafeInteger(input.reserveMicroUsd) ||
    input.reserveMicroUsd <= 0
  ) {
    throw new Error(
      "takeLlmBudget: reserveMicroUsd must be a positive safe integer.",
    );
  }

  const ttlSeconds = input.ttlSeconds ?? DEFAULT_BUDGET_TTL_SECONDS;
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds <= 0 ||
    ttlSeconds > 3600
  ) {
    throw new Error(
      "takeLlmBudget: ttlSeconds must be an integer between 1 and 3600.",
    );
  }

  const listingId = assertOptionalUuid(input.listingId, "listingId");
  const accountId = assertOptionalUuid(input.accountId, "accountId");
  const turnId = assertOptionalUuid(input.turnId, "turnId");

  // An explicit deployment stop must apply even to already-open daily rows.
  // PostgreSQL remains the authority for positive daily caps.
  const stopped = (value?: string) => value !== undefined && !(Number(value) > 0);
  const globalStop = stopped(process.env.MIRA_DAILY_BUDGET_USD);
  if (globalStop || stopped(process.env.MIRA_LISTING_DAILY_BUDGET_USD)) {
    return { ok: false, usageId: null, globalRemainingMicroUsd: 0, listingRemainingMicroUsd: 0,
      reason: globalStop ? "global_budget_exhausted" : listingId ? "listing_budget_exhausted" : "account_budget_exhausted" };
  }

  const db = resolveQueryable(options);
  if (!db) {
    return {
      ok: false,
      usageId: null,
      reason: "budget_unavailable",
      globalRemainingMicroUsd: 0,
      listingRemainingMicroUsd: null,
    };
  }

  const res = await db.query<TakeRow>(
    `SELECT ok, usage_id, reason, global_remaining_microusd, listing_remaining_microusd
       FROM public.llm_budget_take($1, $2::uuid, $3::uuid, $4, $5::bigint, $6::integer, $7::uuid)`,
    [
      idempotencyKey,
      listingId,
      accountId,
      modelRoute,
      input.reserveMicroUsd,
      ttlSeconds,
      turnId,
    ],
  );

  const row = res.rows[0];
  if (!row) {
    return {
      ok: false,
      usageId: null,
      reason: "budget_unavailable",
      globalRemainingMicroUsd: 0,
      listingRemainingMicroUsd: null,
    };
  }

  return {
    ok: Boolean(row.ok),
    usageId: row.usage_id ? String(row.usage_id) : null,
    reason: String(row.reason) as BudgetTakeReason,
    globalRemainingMicroUsd: parseBigIntField(
      row.global_remaining_microusd,
      "global_remaining_microusd",
    ),
    listingRemainingMicroUsd: parseNullableBigIntField(
      row.listing_remaining_microusd,
      "listing_remaining_microusd",
    ),
  };
}

interface ReconcileRow {
  ok: boolean;
  status: string | null;
  settled_microusd: string | number;
  unknown_cost: boolean;
  reason: string;
}

/**
 * Reconcile a reserved LLM usage event once the model call finishes (§5.1).
 *
 * When `unknownCost` is true or `actualMicroUsd` is omitted/null, the SQL
 * function conservatively settles at `GREATEST(reserved_microusd, fallback)`
 * so unknown provider cost never undercounts or silently settles to zero.
 */
export async function reconcileLlmUsage(
  input: ReconcileLlmUsageInput,
  options?: BudgetCallOptions,
): Promise<ReconcileLlmUsageResult> {
  const usageId = assertRequiredUuid(input.usageId, "usageId");

  const isUnknown = Boolean(input.unknownCost) || input.actualMicroUsd == null;

  let actualArg: number | null = null;
  if (isUnknown) {
    const fallback = input.conservativeFallbackMicroUsd ?? input.actualMicroUsd;
    if (fallback !== null && fallback !== undefined) {
      if (!Number.isSafeInteger(fallback) || fallback < 0) {
        throw new Error(
          "reconcileLlmUsage: conservativeFallbackMicroUsd must be a non-negative safe integer.",
        );
      }
      actualArg = fallback;
    }
  } else {
    if (
      !Number.isSafeInteger(input.actualMicroUsd) ||
      (input.actualMicroUsd as number) < 0
    ) {
      throw new Error(
        "reconcileLlmUsage: actualMicroUsd must be a non-negative safe integer.",
      );
    }
    actualArg = input.actualMicroUsd as number;
  }

  if (
    input.inputTokens != null &&
    (!Number.isSafeInteger(input.inputTokens) || input.inputTokens < 0)
  ) {
    throw new Error(
      "reconcileLlmUsage: inputTokens must be a non-negative safe integer.",
    );
  }
  if (
    input.outputTokens != null &&
    (!Number.isSafeInteger(input.outputTokens) || input.outputTokens < 0)
  ) {
    throw new Error(
      "reconcileLlmUsage: outputTokens must be a non-negative safe integer.",
    );
  }

  const db = resolveQueryable(options);
  if (!db) {
    throw new Error(
      "reconcileLlmUsage: database connection is not configured.",
    );
  }

  const res = await db.query<ReconcileRow>(
    `SELECT ok, status, settled_microusd, unknown_cost, reason
       FROM public.llm_budget_reconcile($1::uuid, $2::bigint, $3::integer, $4::integer, $5::boolean)`,
    [
      usageId,
      actualArg,
      input.inputTokens ?? null,
      input.outputTokens ?? null,
      isUnknown,
    ],
  );

  const row = res.rows[0];
  if (!row) {
    return {
      ok: false,
      status: null,
      settledMicroUsd: 0,
      unknownCost: isUnknown,
      reason: "not_found",
    };
  }

  return {
    ok: Boolean(row.ok),
    status: row.status ? (String(row.status) as BudgetEventStatus) : null,
    settledMicroUsd: parseBigIntField(
      row.settled_microusd,
      "settled_microusd",
    ),
    unknownCost: Boolean(row.unknown_cost),
    reason: String(row.reason),
  };
}

interface ReleaseRow {
  ok: boolean;
  status: string | null;
  released_microusd: string | number;
  reason: string;
}

/**
 * Release a reserved LLM budget hold on pre-dispatch error, provider failure,
 * or deadline timeout, restoring the reserved budget cleanly.
 */
export async function releaseLlmBudget(
  input: ReleaseLlmBudgetInput,
  options?: BudgetCallOptions,
): Promise<ReleaseLlmBudgetResult> {
  const usageId = assertRequiredUuid(input.usageId, "usageId");
  const reason = input.reason?.trim() || "released";

  const db = resolveQueryable(options);
  if (!db) {
    throw new Error(
      "releaseLlmBudget: database connection is not configured.",
    );
  }

  const res = await db.query<ReleaseRow>(
    `SELECT ok, status, released_microusd, reason
       FROM public.llm_budget_release($1::uuid, $2)`,
    [usageId, reason],
  );

  const row = res.rows[0];
  if (!row) {
    return {
      ok: false,
      status: null,
      releasedMicroUsd: 0,
      reason: "not_found",
    };
  }

  return {
    ok: Boolean(row.ok),
    status: row.status ? (String(row.status) as BudgetEventStatus) : null,
    releasedMicroUsd: parseBigIntField(
      row.released_microusd,
      "released_microusd",
    ),
    reason: String(row.reason),
  };
}
