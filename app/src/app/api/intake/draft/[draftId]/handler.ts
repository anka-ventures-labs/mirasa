import { NextResponse } from "next/server";
import {
  authenticateIntakeRequest,
  checkIntakeMutationOrigin,
  getDraftDetail,
  INTAKE_NO_STORE_HEADERS,
  mapIntakeErrorToResponse,
  parseIntakeJsonBody,
  saveDraftPatch,
  type IntakeRouteOptions,
} from "@/lib/intake";

/**
 * Authenticated `GET /api/intake/draft/[draftId]` handler (§8.4 Slice C2).
 * Returns the user's draft, uploaded assets, and missing checklist items.
 */
export async function handleIntakeDraftGet(
  request: Request,
  draftId: string,
  options: IntakeRouteOptions = {},
): Promise<NextResponse> {
  const auth = await authenticateIntakeRequest(request, options);
  if (!auth.ok) return auth.response;

  try {
    const result = await getDraftDetail(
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
      { status: 200, headers: INTAKE_NO_STORE_HEADERS },
    );
  } catch (error) {
    return mapIntakeErrorToResponse(error);
  }
}

/**
 * Authenticated `PATCH /api/intake/draft/[draftId]` handler (§8.4 Slice C2).
 * Autosaves structured checklist fields and returns updated missing checklist items.
 */
export async function handleIntakeDraftPatch(
  request: Request,
  draftId: string,
  options: IntakeRouteOptions = {},
): Promise<NextResponse> {
  const originError = checkIntakeMutationOrigin(request, options);
  if (originError) return originError;

  const auth = await authenticateIntakeRequest(request, options);
  if (!auth.ok) return auth.response;

  const parsed = await parseIntakeJsonBody(request, { maxBytes: 64 * 1024 });
  if (!parsed.ok) return parsed.response;

  try {
    const result = await saveDraftPatch(
      {
        accountId: auth.session.accountId,
        draftId,
        patch: parsed.data,
      },
      options,
    );

    return NextResponse.json(
      {
        ok: true,
        ...result,
      },
      { status: 200, headers: INTAKE_NO_STORE_HEADERS },
    );
  } catch (error) {
    return mapIntakeErrorToResponse(error);
  }
}
