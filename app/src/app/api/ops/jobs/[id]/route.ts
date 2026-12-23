import type { NextResponse } from "next/server";
import { handleOpsJobDetailGet } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Tailnet-only scoped job detail endpoint (`ops.queue.read`, §7.4).
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await context.params;
  return handleOpsJobDetailGet(request, id);
}
