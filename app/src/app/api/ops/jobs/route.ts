import type { NextResponse } from "next/server";
import { handleOpsJobsListGet } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Tailnet-only operator queue endpoint (`ops.queue.read`, §7.4).
 */
export async function GET(request: Request): Promise<NextResponse> {
  return handleOpsJobsListGet(request);
}
