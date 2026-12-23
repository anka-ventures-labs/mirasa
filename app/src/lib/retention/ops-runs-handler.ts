import { NextResponse } from "next/server";
import { getPool } from "@/lib/db/pool";
import { authorizeOpsRequest, type OpsTokenLookup } from "@/lib/ops/auth";
import { loadOverdue } from "./status";

const NO_STORE = { "Cache-Control": "no-store" };
const LIST_LIMIT = 50;

/**
 * GET /api/ops/retention/runs: what an operator reads before switching a class to enforce.
 * Only a retention reader may see a hold's free-text reason or the operator who placed it.
 */
export async function handleOpsRetentionRunsGet(
  request: Request,
  options: { lookupToken?: OpsTokenLookup } = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredAnyCapability: ["ops.retention.read", "ops.health.read", "ops.queue.read"],
    lookupToken: options.lookupToken,
  });
  if (!auth.ok) return auth.response;

  const pool = getPool("ops");
  if (!pool) {
    return NextResponse.json({ ok: false, error: "database_unconfigured" }, { status: 503, headers: NO_STORE });
  }
  try {
    const [runs, overdue, failed, holds] = await Promise.all([
      pool.query(
        `SELECT id, mode, started_at, finished_at, counts, error
           FROM public.retention_runs ORDER BY started_at DESC LIMIT $1`,
        [LIST_LIMIT],
      ),
      loadOverdue(pool),
      pool.query(
        `SELECT id, class, subject_table, subject_id, generation, attempts, last_error, due_at, updated_at
           FROM public.retention_tasks WHERE state = 'failed'
          ORDER BY attempts DESC, updated_at DESC LIMIT $1`,
        [LIST_LIMIT],
      ),
      pool.query(
        `SELECT id, subject_table, subject_id, until, created_at,
                CASE WHEN $2 THEN reason END AS reason, CASE WHEN $2 THEN created_by END AS created_by
           FROM public.retention_holds
          WHERE released_at IS NULL AND (until IS NULL OR until > now())
          ORDER BY created_at DESC LIMIT $1`,
        [LIST_LIMIT, auth.token.capabilities.includes("ops.retention.read")],
      ),
    ]);
    return NextResponse.json(
      { ok: true, runs: runs.rows, overdue, failed_tasks: failed.rows, active_holds: holds.rows },
      { status: 200, headers: NO_STORE },
    );
  } catch {
    return NextResponse.json({ ok: false, error: "retention_status_unavailable" }, { status: 503, headers: NO_STORE });
  }
}
