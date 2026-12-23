import type { NextResponse } from "next/server";
import { handleOpsJobPullPost } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Tailnet-only operator job pull endpoint (`ops.job.pull`, §7.2, §7.4).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await context.params;
  return handleOpsJobPullPost(request, id);
}
