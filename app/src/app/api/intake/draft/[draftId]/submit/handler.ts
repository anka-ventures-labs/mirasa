import { NextResponse } from "next/server";
import {
  authenticateIntakeRequest,
  checkIntakeMutationOrigin,
  INTAKE_NO_STORE_HEADERS,
  IntakeSubmitRequestSchema,
  mapIntakeErrorToResponse,
  parseIntakeJsonBody,
  submitDraftAsJob,
  type IntakeRouteOptions,
} from "@/lib/intake";

/**
 * Authenticated `POST /api/intake/draft/[draftId]/submit` handler (§8.4 Slice C2).
 * Validates complete checklist + >=1 uploaded photo + rights attestation, builds
 * frozen `mirasa.intake/1`, calls `tour_job_submit`, and returns the job summary.
 */
export async function handleIntakeDraftSubmitPost(
  request: Request,
  draftId: string,
  options: IntakeRouteOptions = {},
): Promise<NextResponse> {
  const originError = checkIntakeMutationOrigin(request, options);
  if (originError) return originError;

  const auth = await authenticateIntakeRequest(request, options);
  if (!auth.ok) return auth.response;

  const parsed = await parseIntakeJsonBody(request, {
    maxBytes: 16 * 1024,
    allowEmpty: true,
  });
  if (!parsed.ok) return parsed.response;

  const bodyResult = IntakeSubmitRequestSchema.safeParse(parsed.data);
  if (!bodyResult.success) {
    return NextResponse.json(
      {
        ok: false,
        error: "invalid_submit_payload",
        message: "Submit payload failed validation.",
        details: { issues: bodyResult.error.issues },
      },
      { status: 400, headers: INTAKE_NO_STORE_HEADERS },
    );
  }

  const headerKey = request.headers.get("idempotency-key")?.trim();
  const idempotencyKey =
    bodyResult.data.idempotency_key ?? (headerKey || undefined);

  try {
    const result = await submitDraftAsJob(
      {
        accountId: auth.session.accountId,
        draftId,
        idempotencyKey,
        rightsAttested: bodyResult.data.rights_attested,
        rightsNoticeVersion: bodyResult.data.rights_notice_version,
        rightsNoticeDigest: bodyResult.data.rights_notice_digest,
      },
      options,
    );

    return NextResponse.json(
      {
        ok: true,
        outcome: result.outcome,
        replayed: result.replayed,
        job: result.job,
        availableCredits: result.availableCredits,
        bundleSha256: result.bundleSha256,
      },
      {
        status: result.replayed ? 200 : 201,
        headers: INTAKE_NO_STORE_HEADERS,
      },
    );
  } catch (error) {
    return mapIntakeErrorToResponse(error);
  }
}
