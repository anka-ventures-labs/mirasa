import type { NextResponse } from "next/server";
import { handleStagingSignPost } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Private ops endpoint issuing short-lived presigned PUT URLs strictly scoped
 * under `staging/<publication_id>/` (§7.2 step 4, §7.4).
 */
export async function POST(request: Request): Promise<NextResponse> {
  return handleStagingSignPost(request);
}
