import { NextResponse } from "next/server";
import { getBetterAuth, resolveTrustedOrigins } from "@/lib/auth/better-auth";
import { verifyMutationOrigin } from "@/lib/security/verify";
import { UploadServiceError, type UploadServiceDeps } from "./service";
import { createPgUploadStore, type UploadStore } from "./store";

export const UPLOAD_NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

export interface AuthenticatedUploadSession {
  readonly accountId: string;
  readonly authUserId?: string;
}

export type UploadSessionResolver = (
  request: Request,
) => Promise<AuthenticatedUploadSession | null>;

export interface UploadRouteOptions extends UploadServiceDeps {
  readonly resolveSession?: UploadSessionResolver;
  readonly allowedOrigins?: readonly string[];
  readonly requireOriginHeader?: boolean;
}

async function resolveDefaultUploadSession(
  request: Request,
  store: UploadStore = createPgUploadStore(),
): Promise<AuthenticatedUploadSession | null> {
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

export function checkUploadMutationOrigin(
  request: Request,
  options: UploadRouteOptions = {},
): NextResponse | null {
  const allowedOrigins = options.allowedOrigins ?? resolveTrustedOrigins();
  const ok = verifyMutationOrigin(request, allowedOrigins, {
    requireOriginHeader: options.requireOriginHeader ?? false,
  });
  if (!ok) {
    return NextResponse.json(
      { ok: false, error: "invalid_origin" },
      { status: 403, headers: UPLOAD_NO_STORE_HEADERS },
    );
  }
  return null;
}

export async function authenticateUploadRequest(
  request: Request,
  options: UploadRouteOptions = {},
): Promise<
  | { readonly ok: true; readonly session: AuthenticatedUploadSession }
  | { readonly ok: false; readonly response: NextResponse }
> {
  const resolver =
    options.resolveSession ??
    ((req: Request) => resolveDefaultUploadSession(req, options.store));

  let session: AuthenticatedUploadSession | null = null;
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
          message: "Sign in is required to upload listing media.",
        },
        { status: 401, headers: UPLOAD_NO_STORE_HEADERS },
      ),
    };
  }

  return { ok: true, session };
}

export async function parseBoundedJsonBody(
  request: Request,
  maxBytes = 16 * 1024,
): Promise<
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly response: NextResponse }
> {
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "invalid_body" },
        { status: 400, headers: UPLOAD_NO_STORE_HEADERS },
      ),
    };
  }

  if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "payload_too_large" },
        { status: 413, headers: UPLOAD_NO_STORE_HEADERS },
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
        { status: 400, headers: UPLOAD_NO_STORE_HEADERS },
      ),
    };
  }
}

export function mapUploadErrorToResponse(error: unknown): NextResponse {
  if (error instanceof UploadServiceError) {
    return NextResponse.json(
      {
        ok: false,
        error: error.code,
        message: error.message,
      },
      { status: error.status, headers: UPLOAD_NO_STORE_HEADERS },
    );
  }

  return NextResponse.json(
    {
      ok: false,
      error: "internal_error",
      message: "An unexpected error occurred while processing the upload.",
    },
    { status: 500, headers: UPLOAD_NO_STORE_HEADERS },
  );
}
