import { NextResponse } from "next/server";
import { getBetterAuth, resolveTrustedOrigins } from "@/lib/auth/better-auth";
import { verifyMutationOrigin } from "@/lib/security/verify";
import { IntakeServiceError, type IntakeServiceDeps } from "./service";
import { createPgIntakeStore, type IntakeStore } from "./store";

export const INTAKE_NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

export interface AuthenticatedIntakeSession {
  readonly accountId: string;
  readonly authUserId?: string;
}

export type IntakeSessionResolver = (
  request: Request,
) => Promise<AuthenticatedIntakeSession | null>;

export interface IntakeRouteOptions extends IntakeServiceDeps {
  readonly resolveSession?: IntakeSessionResolver;
  readonly allowedOrigins?: readonly string[];
  readonly requireOriginHeader?: boolean;
}

async function resolveDefaultIntakeSession(
  request: Request,
  store: IntakeStore = createPgIntakeStore(),
): Promise<AuthenticatedIntakeSession | null> {
  const auth = getBetterAuth();
  const session = await auth.api.getSession({
    headers: request.headers,
  });
  const authUserId = session?.user?.id;
  if (!authUserId) {
    return null;
  }
  const account = await store.findAccountByAuthUserId(authUserId);
  if (!account) {
    return null;
  }
  return {
    accountId: account.id,
    authUserId,
  };
}

export function checkIntakeMutationOrigin(
  request: Request,
  options: IntakeRouteOptions = {},
): NextResponse | null {
  const allowedOrigins = options.allowedOrigins ?? resolveTrustedOrigins();
  const ok = verifyMutationOrigin(request, allowedOrigins, {
    requireOriginHeader: options.requireOriginHeader ?? false,
  });
  if (!ok) {
    return NextResponse.json(
      { ok: false, error: "invalid_origin" },
      { status: 403, headers: INTAKE_NO_STORE_HEADERS },
    );
  }
  return null;
}

export async function authenticateIntakeRequest(
  request: Request,
  options: IntakeRouteOptions = {},
): Promise<
  | { readonly ok: true; readonly session: AuthenticatedIntakeSession }
  | { readonly ok: false; readonly response: NextResponse }
> {
  const resolver =
    options.resolveSession ??
    ((req: Request) => resolveDefaultIntakeSession(req, options.store));

  let session: AuthenticatedIntakeSession | null = null;
  try {
    session = await resolver(request);
  } catch {
    session = null;
  }

  if (!session || !session.accountId) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          error: "unauthenticated",
          message: "Sign in is required to manage listing intake drafts.",
        },
        { status: 401, headers: INTAKE_NO_STORE_HEADERS },
      ),
    };
  }

  return { ok: true, session };
}

export async function parseIntakeJsonBody(
  request: Request,
  options: { maxBytes?: number; allowEmpty?: boolean } = {},
): Promise<
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly response: NextResponse }
> {
  const maxBytes = options.maxBytes ?? 64 * 1024;
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "invalid_body" },
        { status: 400, headers: INTAKE_NO_STORE_HEADERS },
      ),
    };
  }

  if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "payload_too_large" },
        { status: 413, headers: INTAKE_NO_STORE_HEADERS },
      ),
    };
  }

  if (rawText.trim().length === 0) {
    if (options.allowEmpty) {
      return { ok: true, data: {} };
    }
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "invalid_json" },
        { status: 400, headers: INTAKE_NO_STORE_HEADERS },
      ),
    };
  }

  try {
    return { ok: true, data: JSON.parse(rawText) };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "invalid_json" },
        { status: 400, headers: INTAKE_NO_STORE_HEADERS },
      ),
    };
  }
}

export function mapIntakeErrorToResponse(error: unknown): NextResponse {
  if (error instanceof IntakeServiceError) {
    return NextResponse.json(
      {
        ok: false,
        error: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
      { status: error.status, headers: INTAKE_NO_STORE_HEADERS },
    );
  }

  return NextResponse.json(
    {
      ok: false,
      error: "internal_error",
      message: "An unexpected error occurred while processing the intake request.",
    },
    { status: 500, headers: INTAKE_NO_STORE_HEADERS },
  );
}
