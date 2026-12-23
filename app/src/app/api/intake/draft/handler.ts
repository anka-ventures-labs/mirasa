import { NextResponse } from "next/server";
import {
  authenticateIntakeRequest,
  checkIntakeMutationOrigin,
  getOrCreateOpenDraft,
  INTAKE_NO_STORE_HEADERS,
  mapIntakeErrorToResponse,
  type IntakeRouteOptions,
} from "@/lib/intake";

/**
 * Authenticated `POST /api/intake/draft` handler (§8.4 Slice C2).
 * Returns the verified account's single open draft, creating one if absent.
 */
export async function handleIntakeDraftPost(
  request: Request,
  options: IntakeRouteOptions = {},
): Promise<NextResponse> {
  const originError = checkIntakeMutationOrigin(request, options);
  if (originError) return originError;

  const auth = await authenticateIntakeRequest(request, options);
  if (!auth.ok) return auth.response;

  try {
    const result = await getOrCreateOpenDraft(
      { accountId: auth.session.accountId },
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
