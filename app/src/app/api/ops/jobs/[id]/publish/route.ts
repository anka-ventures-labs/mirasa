import type { NextResponse } from "next/server";
import { handleOpsJobPublishPost } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Tailnet-only operator job publish endpoint (`ops.job.publish`, §7.2, §7.4).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await context.params;
  return handleOpsJobPublishPost(request, id);
}
