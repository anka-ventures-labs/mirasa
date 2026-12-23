import { NextResponse } from "next/server";
import {
  authenticateUploadRequest,
  listDraftAssets,
  mapUploadErrorToResponse,
  UPLOAD_NO_STORE_HEADERS,
  type UploadRouteOptions,
} from "@/lib/uploads";

/**
 * Authenticated `GET /api/uploads/draft/[draftId]` handler (§8.4 C1).
 * Lists only the verified authenticated user's own draft metadata and assets.
 */
export async function handleDraftAssetsGet(
  request: Request,
  draftId: string,
  options: UploadRouteOptions = {},
): Promise<NextResponse> {
  const auth = await authenticateUploadRequest(request, options);
  if (!auth.ok) return auth.response;

  try {
    const result = await listDraftAssets(
      {
        accountId: auth.session.accountId,
        draftId,
      },
      options,
    );

    return NextResponse.json(
      {
        ok: true,
        ...result,
      },
      { status: 200, headers: UPLOAD_NO_STORE_HEADERS },
    );
  } catch (error) {
    return mapUploadErrorToResponse(error);
  }
}
