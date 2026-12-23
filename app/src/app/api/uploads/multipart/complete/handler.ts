import { NextResponse } from "next/server";
import { z } from "zod";
import {
  authenticateUploadRequest,
  checkUploadMutationOrigin,
  completeMultipartUploadAsset,
  mapUploadErrorToResponse,
  parseBoundedJsonBody,
  UPLOAD_NO_STORE_HEADERS,
  type UploadRouteOptions,
} from "@/lib/uploads";

const completedPartSchema = z.union([
  z
    .object({
      partNumber: z.number().int().min(1).max(10_000),
      etag: z.string().trim().min(1).max(256),
    })
    .strict(),
  z
    .object({
      PartNumber: z.number().int().min(1).max(10_000),
      ETag: z.string().trim().min(1).max(256),
    })
    .strict(),
]);

const completeMultipartSchema = z
  .object({
    draftId: z.string().uuid(),
    assetId: z.string().uuid().optional(),
    uploadId: z.string().trim().min(1).max(256),
    key: z.string().trim().min(1).max(512).optional(),
    parts: z.array(completedPartSchema).min(1).max(10_000),
  })
  .strict();

/**
 * Uppy-compatible `POST /api/uploads/multipart/complete` handler (§2.5, §8.4 C1).
 */
export async function handleMultipartCompletePost(
  request: Request,
  options: UploadRouteOptions = {},
): Promise<NextResponse> {
  const originError = checkUploadMutationOrigin(request, options);
  if (originError) return originError;

  const auth = await authenticateUploadRequest(request, options);
  if (!auth.ok) return auth.response;

  const body = await parseBoundedJsonBody(request, 256 * 1024);
  if (!body.ok) return body.response;

  const parsed = completeMultipartSchema.safeParse(body.data);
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

  const normalizedParts = parsed.data.parts.map((part) =>
    "partNumber" in part
      ? { partNumber: part.partNumber, etag: part.etag }
      : { partNumber: part.PartNumber, etag: part.ETag },
  );

  try {
    const result = await completeMultipartUploadAsset(
      {
        accountId: auth.session.accountId,
        draftId: parsed.data.draftId,
        assetId: parsed.data.assetId,
        uploadId: parsed.data.uploadId,
        key: parsed.data.key,
        parts: normalizedParts,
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
