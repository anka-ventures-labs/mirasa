import { NextResponse } from "next/server";
import {
  microUsdToUsd,
  type BudgetQueryable,
} from "@/lib/budgets";
import {
  checkBudgetAlertThresholds,
  getDailyBudgetSnapshots,
  sweepExpiredLlmBudgets,
} from "@/lib/budgets/ops";
import { getPool } from "@/lib/db/pool";
import { requireCronSecret } from "@/lib/ops/auth";

export interface BudgetAlertCronOptions {
  client?: BudgetQueryable;
  budgetDate?: string;
  thresholdPct?: number;
  recipientAddress?: string | null;
  log?: (entry: Record<string, unknown>) => void;
}

function defaultStructuredLog(entry: Record<string, unknown>): void {
  console.warn(JSON.stringify(entry));
}

/**
 * Spend watchdog cron handler (§6.2 T18, §8.3 Slice B4).
 *
 * 1. Authenticates with constant-time `requireCronSecret` (fails closed).
 * 2. Sweeps expired LLM budget reservations via `llm_budget_sweep_expired()`.
 * 3. Atomically checks global & per-listing spend against the 80% threshold,
 *    stamps `alert_80_sent_at` once per day per scope, and enqueues an
 *    `ops_alert` row into `notification_outbox` + `audit_events`.
 * 4. Emits a structured JSON log entry for every triggered alert (zero secrets/PII).
 */
export async function handleBudgetAlertCron(
  request: Request,
  options: BudgetAlertCronOptions = {},
): Promise<NextResponse> {
  const auth = requireCronSecret(request);
  if (!auth.ok) {
    return auth.response;
  }

  const client = options.client ?? getPool("ops");
  const checkedAt = new Date().toISOString();
  const log = options.log ?? defaultStructuredLog;

  if (!client) {
    log({
      event: "llm_budget_watchdog_unconfigured",
      checkedAt,
    });
    return NextResponse.json(
      {
        ok: false,
        error: "database_unconfigured",
        checkedAt,
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    const sweep = await sweepExpiredLlmBudgets({ client });
    // Recover message holds stranded by a process exit during a turn.
    await client.query("SELECT public.entitlement_expire_due(100)");

    const recipientAddress =
      options.recipientAddress !== undefined
        ? options.recipientAddress
        : (process.env.OPERATOR_ALERT_EMAIL?.trim() ?? null);

    const alertsTriggered = await checkBudgetAlertThresholds(
      {
        budgetDate: options.budgetDate ?? null,
        thresholdPct: options.thresholdPct ?? null,
        recipientAddress,
      },
      { client },
    );

    const snapshots = await getDailyBudgetSnapshots(
      options.budgetDate ?? null,
      { client },
    );

    for (const alert of alertsTriggered) {
      log({
        event: "llm_budget_alert_80",
        budgetDate: alert.budgetDate,
        scope: alert.scope,
        capMicroUsd: alert.capMicroUsd,
        spentMicroUsd: alert.spentMicroUsd,
        reservedMicroUsd: alert.reservedMicroUsd,
        spentUsd: microUsdToUsd(alert.spentMicroUsd),
        capUsd: microUsdToUsd(alert.capMicroUsd),
        utilizationPct: alert.utilizationPct,
        alert80SentAt: alert.alert80SentAt,
        outboxEnqueued: alert.outboxId !== null,
        outboxId: alert.outboxId,
      });
    }

    const globalSnapshot =
      snapshots.find((item) => item.scope === "global") ?? null;

    return NextResponse.json(
      {
        ok: true,
        checkedAt,
        expiredReservations: sweep.expiredCount,
        releasedMicroUsd: sweep.releasedMicroUsd,
        alertsTriggeredCount: alertsTriggered.length,
        alertsTriggered,
        scopesChecked: snapshots.length,
        globalSummary: globalSnapshot
          ? {
              budgetDate: globalSnapshot.budgetDate,
              capMicroUsd: globalSnapshot.capMicroUsd,
              spentMicroUsd: globalSnapshot.spentMicroUsd,
              reservedMicroUsd: globalSnapshot.reservedMicroUsd,
              remainingMicroUsd: globalSnapshot.remainingMicroUsd,
              utilizationPct: globalSnapshot.utilizationPct,
              alert80SentAt: globalSnapshot.alert80SentAt,
            }
          : null,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    log({
      event: "llm_budget_watchdog_error",
      checkedAt,
    });
    return NextResponse.json(
      {
        ok: false,
        error: "budget_watchdog_failed",
        checkedAt,
      },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
