import type { NextResponse } from "next/server";
import { handleOpsReferralsListGet } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Tailnet-only referral review list endpoint (`ops.queue.read`, §7.4).
 */
export async function GET(request: Request): Promise<NextResponse> {
  return handleOpsReferralsListGet(request);
}
