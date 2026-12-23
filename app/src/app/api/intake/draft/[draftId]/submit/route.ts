import { handleIntakeDraftSubmitPost } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ draftId: string }> },
) {
  const { draftId } = await context.params;
  return handleIntakeDraftSubmitPost(request, draftId);
}
