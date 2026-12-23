import { NextResponse } from "next/server";
import { z } from "zod";
import {
  authenticateUploadRequest,
  checkUploadMutationOrigin,
  mapUploadErrorToResponse,
  parseBoundedJsonBody,
  signMultipartUploadPart,
  UPLOAD_NO_STORE_HEADERS,
  type UploadRouteOptions,
} from "@/lib/uploads";

const signPartSchema = z
  .object({
    draftId: z.string().uuid(),
    assetId: z.string().uuid().optional(),
    uploadId: z.string().trim().min(1).max(256),
    key: z.string().trim().min(1).max(512).optional(),
    partNumber: z.number().int().min(1).max(10_000),
    contentLength: z.number().int().positive().optional(),
  })
  .strict();

/**
 * Uppy-compatible `POST /api/uploads/multipart/sign-part` handler (§2.5, §8.4 C1).
 */
export async function handleMultipartSignPartPost(
  request: Request,
  options: UploadRouteOptions = {},
): Promise<NextResponse> {
  const originError = checkUploadMutationOrigin(request, options);
  if (originError) return originError;

  const auth = await authenticateUploadRequest(request, options);
  if (!auth.ok) return auth.response;

  const body = await parseBoundedJsonBody(request, 16 * 1024);
  if (!body.ok) return body.response;

  const parsed = signPartSchema.safeParse(body.data);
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
    const signed = await signMultipartUploadPart(
      {
        accountId: auth.session.accountId,
        draftId: parsed.data.draftId,
        assetId: parsed.data.assetId,
        uploadId: parsed.data.uploadId,
        key: parsed.data.key,
        partNumber: parsed.data.partNumber,
        contentLength: parsed.data.contentLength,
      },
      options,
    );

    return NextResponse.json(
      {
        ok: true,
        ...signed,
      },
      { status: 200, headers: UPLOAD_NO_STORE_HEADERS },
    );
  } catch (error) {
    return mapUploadErrorToResponse(error);
  }
}
