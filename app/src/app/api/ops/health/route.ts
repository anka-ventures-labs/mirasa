import { NextResponse } from "next/server";
import { handleOpsHealthGet } from "@/lib/ops/health";

export const dynamic = "force-dynamic";

/**
 * Private ops health endpoint (§2.3, §6.2 T33, §8.2 A0).
 * - Returns 404 when private ingress header (`X-Mirasa-Ops-Ingress`) is absent or wrong.
 * - Returns 401/403 when scoped bearer token is missing, invalid, revoked, or lacks capability.
 * - Returns 200 with valid dual-gate credentials and never leaks secrets.
 */
export async function GET(request: Request): Promise<NextResponse> {
  return handleOpsHealthGet(request);
}
