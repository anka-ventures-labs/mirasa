import { NextResponse } from "next/server";
import { checkDatabaseHealth } from "@/lib/db/pool";

export const dynamic = "force-dynamic";

/**
 * Public health endpoint (§8.2 A0).
 * Verifies DB connectivity when DATABASE_URL is configured; never leaks secrets.
 */
export async function GET() {
  const db = await checkDatabaseHealth("app");
  const ok = db.configured ? db.ok : true;

  return NextResponse.json(
    {
      ok,
      service: "mirasa",
      db: {
        configured: db.configured,
        ok: db.ok,
        latencyMs: db.latencyMs,
      },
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
