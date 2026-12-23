import type { Pool } from "pg";

/** A failed task at this many attempts needs an operator (§6.2). */
export const RETENTION_ALERT_ATTEMPTS = 3;

export interface OverdueRow {
  class: string;
  overdue: number;
  held: number;
  oldest_due_at: string | null;
}

export async function loadOverdue(pool: Pool): Promise<OverdueRow[]> {
  const res = await pool.query<{ class: string; overdue: string; held: string; oldest_due_at: Date | null }>(
    "SELECT class, overdue, held, oldest_due_at FROM public.retention_overdue_v ORDER BY class",
  );
  return res.rows.map((r) => ({
    class: r.class,
    overdue: Number(r.overdue),
    held: Number(r.held),
    oldest_due_at: r.oldest_due_at?.toISOString() ?? null,
  }));
}

export interface RetentionHealth {
  available: boolean;
  overdue: Record<string, number>;
  held: Record<string, number>;
  /** Tasks that failed, or died mid-claim, at least RETENTION_ALERT_ATTEMPTS times. */
  failing_tasks: number;
  /** Error code of the latest finished run; one broken class is reported here. */
  last_run_error: string | null;
}

export async function loadRetentionHealth(pool: Pool): Promise<RetentionHealth> {
  try {
    const [rows, failing, lastRun] = await Promise.all([
      loadOverdue(pool),
      pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.retention_tasks
          WHERE attempts >= $1
            AND (state = 'failed' OR (state IN ('deleting', 'objects_deleted') AND lease_until < now()))`,
        [RETENTION_ALERT_ATTEMPTS],
      ),
      pool.query<{ error: string | null }>(
        `SELECT error FROM public.retention_runs WHERE finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1`,
      ),
    ]);
    return {
      available: true,
      overdue: Object.fromEntries(rows.map((r) => [r.class, r.overdue])),
      held: Object.fromEntries(rows.map((r) => [r.class, r.held])),
      failing_tasks: failing.rows[0]?.n ?? 0,
      last_run_error: lastRun.rows[0]?.error ?? null,
    };
  } catch {
    return { available: false, overdue: {}, held: {}, failing_tasks: 0, last_run_error: null };
  }
}
