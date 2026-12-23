import type { NextResponse } from "next/server";
import { handleOpsListingUnpublishPost } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Tailnet-only immediate listing unpublish & object purge endpoint (`ops.listing.manage`, §7.2, §7.4).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await context.params;
  return handleOpsListingUnpublishPost(request, slug);
}
