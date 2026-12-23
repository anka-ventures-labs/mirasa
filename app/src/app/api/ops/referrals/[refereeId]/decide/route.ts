import type { NextResponse } from "next/server";
import { handleOpsReferralDecidePost } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Tailnet-only held referral decision endpoint (`ops.referral.decide`, §7.4).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ refereeId: string }> },
): Promise<NextResponse> {
  const { refereeId } = await context.params;
  return handleOpsReferralDecidePost(request, refereeId);
}
