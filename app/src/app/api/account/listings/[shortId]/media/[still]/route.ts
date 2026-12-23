import { handleListingStillGet } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ shortId: string; still: string }> }) {
  const { shortId, still } = await params;
  return handleListingStillGet(request, shortId, still);
}
