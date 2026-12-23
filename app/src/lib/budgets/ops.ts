/** Budget sweep, alerts and telemetry (mirasa_ops). Never import this from a public route or page. */
import { getPool } from "@/lib/db/pool";
import { formatDateField, formatTimestampField, parseBigIntField, parseNumericField } from "./adapter";
import type {
  BudgetAlertItem,
  BudgetCallOptions,
  BudgetDailySnapshot,
  CheckBudgetAlertsInput,
  SweepExpiredLlmBudgetsResult,
} from "./types";

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

interface SweepRow {
  expired_count: number | string;
  released_microusd: number | string;
}

/**
 * Sweep stale `'reserved'` holds past `expires_at`, restoring daily budgets.
 * Runs under `mirasa_ops` by default.
 */
export async function sweepExpiredLlmBudgets(
  options?: BudgetCallOptions,
): Promise<SweepExpiredLlmBudgetsResult> {
  const db = options?.client ?? getPool(options?.role ?? "ops");
  if (!db) {
    throw new Error(
      "sweepExpiredLlmBudgets: ops database connection is not configured.",
    );
  }

  const res = await db.query<SweepRow>(
    "SELECT expired_count, released_microusd FROM public.llm_budget_sweep_expired()",
  );

  const row = res.rows[0];
  if (!row) {
    return { expiredCount: 0, releasedMicroUsd: 0 };
  }

  return {
    expiredCount: parseBigIntField(row.expired_count, "expired_count"),
    releasedMicroUsd: parseBigIntField(
      row.released_microusd,
      "released_microusd",
    ),
  };
}

interface ClaimAlertRow {
  budget_date: Date | string;
  scope: string;
  cap_microusd: string | number;
  spent_microusd: string | number;
  reserved_microusd: string | number;
  utilization_pct: string | number;
  alert_80_sent_at: Date | string;
  outbox_id: string | null;
}

/**
 * Atomically claim 80% spend threshold alerts for today (Vietnam calendar day),
 * stamping `alert_80_sent_at` once per day per scope and enqueueing deduplicated
 * `ops_alert` rows into `notification_outbox` + `audit_events`.
 */
export async function checkBudgetAlertThresholds(
  input: CheckBudgetAlertsInput = {},
  options?: BudgetCallOptions,
): Promise<BudgetAlertItem[]> {
  if (input.budgetDate && !ISO_DATE_REGEX.test(input.budgetDate)) {
    throw new Error(
      "checkBudgetAlertThresholds: budgetDate must be YYYY-MM-DD.",
    );
  }
  if (
    input.thresholdPct != null &&
    (!Number.isSafeInteger(input.thresholdPct) ||
      input.thresholdPct <= 0 ||
      input.thresholdPct > 100)
  ) {
    throw new Error(
      "checkBudgetAlertThresholds: thresholdPct must be an integer between 1 and 100.",
    );
  }

  const db = options?.client ?? getPool(options?.role ?? "ops");
  if (!db) {
    throw new Error(
      "checkBudgetAlertThresholds: ops database connection is not configured.",
    );
  }

  const recipient = input.recipientAddress?.trim() || null;

  const res = await db.query<ClaimAlertRow>(
    `SELECT budget_date, scope, cap_microusd, spent_microusd, reserved_microusd,
            utilization_pct, alert_80_sent_at, outbox_id
       FROM public.llm_budget_claim_alerts($1::date, $2::integer, $3::text)`,
    [input.budgetDate ?? null, input.thresholdPct ?? null, recipient],
  );

  return res.rows.map((row) => ({
    budgetDate: formatDateField(row.budget_date),
    scope: String(row.scope),
    capMicroUsd: parseBigIntField(row.cap_microusd, "cap_microusd"),
    spentMicroUsd: parseBigIntField(row.spent_microusd, "spent_microusd"),
    reservedMicroUsd: parseBigIntField(
      row.reserved_microusd,
      "reserved_microusd",
    ),
    utilizationPct: parseNumericField(row.utilization_pct, "utilization_pct"),
    alert80SentAt: formatTimestampField(row.alert_80_sent_at),
    outboxId: row.outbox_id ? String(row.outbox_id) : null,
  }));
}

interface SnapshotRow {
  budget_date: Date | string;
  scope: string;
  cap_microusd: string | number;
  reserved_microusd: string | number;
  spent_microusd: string | number;
  alert_80_sent_at: Date | string | null;
}

/**
 * Read daily budget utilization snapshots for operational telemetry (ops role).
 */
export async function getDailyBudgetSnapshots(
  budgetDate?: string | null,
  options?: BudgetCallOptions,
): Promise<BudgetDailySnapshot[]> {
  if (budgetDate && !ISO_DATE_REGEX.test(budgetDate)) {
    throw new Error("getDailyBudgetSnapshots: budgetDate must be YYYY-MM-DD.");
  }

  const db = options?.client ?? getPool(options?.role ?? "ops");
  if (!db) {
    throw new Error(
      "getDailyBudgetSnapshots: ops database connection is not configured.",
    );
  }

  const res = await db.query<SnapshotRow>(
    `SELECT budget_date, scope, cap_microusd, reserved_microusd, spent_microusd, alert_80_sent_at
       FROM public.llm_budget_daily
      WHERE budget_date = COALESCE($1::date, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
      ORDER BY CASE WHEN scope = 'global' THEN 0 ELSE 1 END, scope ASC`,
    [budgetDate ?? null],
  );

  return res.rows.map((row) => {
    const capMicroUsd = parseBigIntField(row.cap_microusd, "cap_microusd");
    const reservedMicroUsd = parseBigIntField(
      row.reserved_microusd,
      "reserved_microusd",
    );
    const spentMicroUsd = parseBigIntField(
      row.spent_microusd,
      "spent_microusd",
    );
    const used = spentMicroUsd + reservedMicroUsd;
    const remainingMicroUsd = Math.max(0, capMicroUsd - used);
    const utilizationPct =
      capMicroUsd > 0 ? Number(((used * 100) / capMicroUsd).toFixed(2)) : 0;

    return {
      budgetDate: formatDateField(row.budget_date),
      scope: String(row.scope),
      capMicroUsd,
      reservedMicroUsd,
      spentMicroUsd,
      remainingMicroUsd,
      utilizationPct,
      alert80SentAt: row.alert_80_sent_at
        ? formatTimestampField(row.alert_80_sent_at)
        : null,
    };
  });
}
