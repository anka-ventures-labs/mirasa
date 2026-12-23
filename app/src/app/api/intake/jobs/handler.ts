import { NextResponse } from "next/server";
import {
  authenticateIntakeRequest,
  INTAKE_NO_STORE_HEADERS,
  listAccountJobs,
  mapIntakeErrorToResponse,
  type IntakeRouteOptions,
} from "@/lib/intake";

/**
 * Authenticated `GET /api/intake/jobs` handler (§8.4 Slice C2).
 * Lists only the authenticated user's own submitted jobs and statuses.
 */
export async function handleIntakeJobsGet(
  request: Request,
  options: IntakeRouteOptions = {},
): Promise<NextResponse> {
  const auth = await authenticateIntakeRequest(request, options);
  if (!auth.ok) return auth.response;

  try {
    const result = await listAccountJobs(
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
