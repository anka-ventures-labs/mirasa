import { NextResponse } from "next/server";
import { z } from "zod";
import {
  abortMultipartUploadAsset,
  authenticateUploadRequest,
  checkUploadMutationOrigin,
  mapUploadErrorToResponse,
  parseBoundedJsonBody,
  UPLOAD_NO_STORE_HEADERS,
  type UploadRouteOptions,
} from "@/lib/uploads";

const abortMultipartSchema = z
  .object({
    draftId: z.string().uuid(),
    assetId: z.string().uuid().optional(),
    uploadId: z.string().trim().min(1).max(256),
    key: z.string().trim().min(1).max(512).optional(),
  })
  .strict();

/**
 * Uppy-compatible `POST /api/uploads/multipart/abort` handler (§2.5, §8.4 C1).
 */
export async function handleMultipartAbortPost(
  request: Request,
  options: UploadRouteOptions = {},
): Promise<NextResponse> {
  const originError = checkUploadMutationOrigin(request, options);
  if (originError) return originError;

  const auth = await authenticateUploadRequest(request, options);
  if (!auth.ok) return auth.response;

  const body = await parseBoundedJsonBody(request, 16 * 1024);
  if (!body.ok) return body.response;

  const parsed = abortMultipartSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: "validation_error",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
      { status: 400, headers: UPLOAD_NO_STORE_HEADERS },
    );
  }

  try {
    const result = await abortMultipartUploadAsset(
      {
        accountId: auth.session.accountId,
        draftId: parsed.data.draftId,
        assetId: parsed.data.assetId,
        uploadId: parsed.data.uploadId,
        key: parsed.data.key,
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
