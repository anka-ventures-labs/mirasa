import { handleDraftAssetsGet } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ draftId: string }> },
) {
  const { draftId } = await context.params;
  return handleDraftAssetsGet(request, draftId);
}
