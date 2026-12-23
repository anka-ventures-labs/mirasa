import type { NextResponse } from "next/server";
import { handlePilotPublishPost } from "./handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Scoped pilot publish endpoint (`ops.pilot.publish`, §7.4, §8.1).
 * Restricted strictly to `app_config['pilot_listing_slug']` (e.g. `zr3-1615`).
 */
export async function POST(request: Request): Promise<NextResponse> {
  return handlePilotPublishPost(request);
}
