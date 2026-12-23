import { NextResponse } from "next/server";
import { checkDatabaseHealth, getPool } from "@/lib/db/pool";
import {
  authorizeOpsRequest,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import { loadRetentionHealth } from "@/lib/retention/status";

export async function handleOpsHealthGet(
  request: Request,
  options: { lookupToken?: OpsTokenLookup } = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredAnyCapability: ["ops.health.read", "ops.queue.read"],
    lookupToken: options.lookupToken,
  });

  if (!auth.ok) {
    return auth.response;
  }

  const db = await checkDatabaseHealth("ops");
  const ok = db.configured ? db.ok : true;

  // Retention trouble needs an operator but does not make the service unhealthy, so it is
  // reported in `alerts` and leaves `ok` and the HTTP status alone.
  const pool = db.ok ? getPool("ops") : null;
  const retention = pool ? await loadRetentionHealth(pool) : null;
  const alerts: string[] = [];
  if (retention && !retention.available) alerts.push("retention_status_unavailable");
  if (retention && retention.failing_tasks > 0) alerts.push("retention_tasks_failing");
  if (retention?.last_run_error) alerts.push("retention_run_failed");

  return NextResponse.json(
    {
      ok,
      service: "mirasa-ops",
      actor: auth.token.name,
      db: {
        configured: db.configured,
        ok: db.ok,
        latencyMs: db.latencyMs,
      },
      retention,
      alerts,
      timestamp: new Date().toISOString(),
    },
    {
      status: ok ? 200 : 503,
      headers: {
        "Cache-Control": "no-store",
      },
    },
  );
}
