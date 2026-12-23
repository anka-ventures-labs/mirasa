import { NextResponse } from "next/server";
import { resolveTrustedOrigins } from "@/lib/auth/better-auth";
import { verifyMutationOrigin } from "@/lib/security/verify";
import {
  captureFirstTouch,
  cookieReaderFromRequest,
} from "@/app/api/referral/_lib/first-touch";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export interface ReferralCaptureOptions {
  readonly allowedOrigins?: readonly string[];
  readonly now?: number;
  readonly secret?: string;
  readonly secure?: boolean;
}

/**
 * `POST /api/referral/capture` `{ code }`: the `?ref=CODE` entry used by the
 * sign-in page. Same first-touch rule as `/r/<code>`. Responds with the code
 * that is bound now (the kept one when a valid first touch already existed).
 */
export async function handleReferralCapturePost(
  request: Request,
  options: ReferralCaptureOptions = {},
): Promise<NextResponse> {
  if (
    !verifyMutationOrigin(request, options.allowedOrigins ?? resolveTrustedOrigins(), {
      requireOriginHeader: true,
    })
  ) {
    return NextResponse.json(
      { ok: false, error: "invalid_origin" },
      { status: 403, headers: NO_STORE },
    );
  }

  let body: unknown;
  try {
    const raw = await request.text();
    if (raw.length > 1024) {
      return NextResponse.json(
        { ok: false, error: "payload_too_large" },
        { status: 413, headers: NO_STORE },
      );
    }
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400, headers: NO_STORE });
  }

  const rawCode =
    body && typeof body === "object" ? (body as Record<string, unknown>).code : undefined;
  const capture = captureFirstTouch(cookieReaderFromRequest(request), rawCode, options);

  if (capture.kind === "invalid") {
    return NextResponse.json(
      { ok: false, error: "invalid_code", captured: false, code: null },
      { status: 400, headers: NO_STORE },
    );
  }

  const response = NextResponse.json(
    { ok: true, captured: capture.kind === "set", code: capture.code },
    { status: 200, headers: NO_STORE },
  );
  if (capture.kind === "set") {
    response.headers.append("Set-Cookie", capture.setCookie);
  }
  return response;
}
