import { NextResponse } from "next/server";
import { z } from "zod";
import {
  authenticateUploadRequest,
  checkUploadMutationOrigin,
  createMultipartUploadAsset,
  mapUploadErrorToResponse,
  parseBoundedJsonBody,
  UPLOAD_NO_STORE_HEADERS,
  type UploadRouteOptions,
} from "@/lib/uploads";

const createMultipartSchema = z
  .object({
    draftId: z.string().uuid().optional(),
    kind: z.enum(["photo", "video", "document"]).optional(),
    filename: z.string().trim().min(1).max(255),
    contentType: z.string().trim().min(3).max(120).optional(),
    type: z.string().trim().min(3).max(120).optional(),
    sizeBytes: z.number().int().positive().optional(),
    size: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (data) => data.sizeBytes !== undefined || data.size !== undefined,
    {
      message: "sizeBytes (or size) is required.",
      path: ["sizeBytes"],
    },
  );

/**
 * Uppy-compatible `POST /api/uploads/multipart/create` handler (§2.5, §8.4 C1).
 */
export async function handleMultipartCreatePost(
  request: Request,
  options: UploadRouteOptions = {},
): Promise<NextResponse> {
  const originError = checkUploadMutationOrigin(request, options);
  if (originError) return originError;

  const auth = await authenticateUploadRequest(request, options);
  if (!auth.ok) return auth.response;

  const body = await parseBoundedJsonBody(request, 16 * 1024);
  if (!body.ok) return body.response;

  const parsed = createMultipartSchema.safeParse(body.data);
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
    const result = await createMultipartUploadAsset(
      {
        accountId: auth.session.accountId,
        draftId: parsed.data.draftId,
        kind: parsed.data.kind,
        filename: parsed.data.filename,
        contentType: parsed.data.contentType ?? parsed.data.type,
        sizeBytes: (parsed.data.sizeBytes ?? parsed.data.size)!,
      },
      options,
    );

    return NextResponse.json(
      {
        ok: true,
        ...result,
      },
      { status: 201, headers: UPLOAD_NO_STORE_HEADERS },
    );
  } catch (error) {
    return mapUploadErrorToResponse(error);
  }
}
