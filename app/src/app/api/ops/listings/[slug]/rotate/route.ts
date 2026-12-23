import type { NextResponse } from "next/server";
import { handleOpsListingRotatePost } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Tailnet-only slug and media route rotation (`ops.listing.manage`). */
export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await context.params;
  return handleOpsListingRotatePost(request, slug);
}
