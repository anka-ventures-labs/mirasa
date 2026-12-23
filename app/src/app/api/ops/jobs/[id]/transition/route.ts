import type { NextResponse } from "next/server";
import { handleOpsJobTransitionPost } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Tailnet-only job state transition endpoint (`ops.job.transition`, §7.4).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await context.params;
  return handleOpsJobTransitionPost(request, id);
}
