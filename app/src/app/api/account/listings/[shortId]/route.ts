import { handleListingCommandPost } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ shortId: string }> }) {
  return handleListingCommandPost(request, (await params).shortId);
}
