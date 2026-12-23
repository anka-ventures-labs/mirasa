import type { NextResponse } from "next/server";
import { handleOpsAccountGrantPost } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Tailnet-only bounded audited operator credit grant endpoint (`ops.credit.grant`, §7.4).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await context.params;
  return handleOpsAccountGrantPost(request, id);
}
