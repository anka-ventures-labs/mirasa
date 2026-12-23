import type { QueryResult, QueryResultRow } from "pg";
import type { DbRole } from "@/lib/db/pool";

/**
 * Minimal query interface compatible with pg.Pool, pg.PoolClient, and test stubs.
 */
export interface BudgetQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>;
}

export interface BudgetCallOptions {
  client?: BudgetQueryable;
  role?: DbRole;
}

export type BudgetTakeReason =
  | "reserved"
  | "idempotent_replay"
  | "global_budget_exhausted"
  | "listing_budget_exhausted"
  | "account_budget_exhausted"
  | "reservation_expired"
  | "reservation_released"
  | "budget_unavailable";

export interface TakeLlmBudgetInput {
  idempotencyKey: string;
  listingId?: string | null;
  accountId?: string | null;
  turnId?: string | null;
  modelRoute: string;
  reserveMicroUsd: number;
  ttlSeconds?: number;
}

export interface TakeLlmBudgetResult {
  ok: boolean;
  usageId: string | null;
  reason: BudgetTakeReason;
  globalRemainingMicroUsd: number;
  listingRemainingMicroUsd: number | null;
}

export type BudgetEventStatus = "reserved" | "settled" | "released" | "expired";

export interface ReconcileLlmUsageInput {
  usageId: string;
  actualMicroUsd?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  unknownCost?: boolean;
  /**
   * Optional explicit conservative ceiling in microusd when `unknownCost` is true.
   * SQL enforces `GREATEST(reserved_microusd, COALESCE(actual_microusd, 0))` so
   * unknown cost can never settle to 0 or undercount the call's reservation.
   */
  conservativeFallbackMicroUsd?: number | null;
}

export interface ReconcileLlmUsageResult {
  ok: boolean;
  status: BudgetEventStatus | null;
  settledMicroUsd: number;
  unknownCost: boolean;
  reason: string;
}

export interface ReleaseLlmBudgetInput {
  usageId: string;
  reason?: string;
}

export interface ReleaseLlmBudgetResult {
  ok: boolean;
  status: BudgetEventStatus | null;
  releasedMicroUsd: number;
  reason: string;
}

export interface SweepExpiredLlmBudgetsResult {
  expiredCount: number;
  releasedMicroUsd: number;
}

export interface BudgetAlertItem {
  budgetDate: string;
  scope: string;
  capMicroUsd: number;
  spentMicroUsd: number;
  reservedMicroUsd: number;
  utilizationPct: number;
  alert80SentAt: string;
  outboxId: string | null;
}

export interface CheckBudgetAlertsInput {
  budgetDate?: string | null;
  thresholdPct?: number | null;
  recipientAddress?: string | null;
}

export interface BudgetDailySnapshot {
  budgetDate: string;
  scope: string;
  capMicroUsd: number;
  reservedMicroUsd: number;
  spentMicroUsd: number;
  remainingMicroUsd: number;
  utilizationPct: number;
  alert80SentAt: string | null;
}
