import { NextResponse } from "next/server";
import { toNextJsHandler } from "better-auth/next-js";
import {
  getBetterAuth,
  isGoogleOAuthEnabled,
  resolveTrustedOrigins,
} from "@/lib/auth/better-auth";
import { normalizeDeliveryEmail } from "@/lib/auth/email-canonical";
import { checkRateLimit, RATE_LIMIT_RULES } from "@/lib/ratelimit";
import {
  extractTrustedClientIp,
  isAmbiguousEncodedPath,
  verifyMutationOrigin,
} from "@/lib/security/verify";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/**
 * Strict route/method allowlist per §3.1:
 * Closes alternate verification, password reset, email change, and link-social paths.
 */
function isAllowedAuthRoute(method: string, subPath: string): boolean {
  const upper = method.toUpperCase();
  if (upper === "GET") {
    if (subPath === "/get-session") return true;
    if (subPath === "/callback/google" && isGoogleOAuthEnabled()) return true;
    return false;
  }
  if (upper === "POST") {
    if (
      subPath === "/email-otp/send-verification-otp" ||
      subPath === "/sign-in/email-otp" ||
      subPath === "/sign-out"
    ) {
      return true;
    }
    if (subPath === "/sign-in/social" && isGoogleOAuthEnabled()) {
      return true;
    }
    return false;
  }
  return false;
}

function extractAuthSubPath(request: Request): {
  rawPathname: string;
  subPath: string;
} {
  const url = new URL(request.url);
  const rawPathname = url.pathname;
  const prefix = "/api/auth";
  const subPath = rawPathname.startsWith(prefix)
    ? rawPathname.slice(prefix.length) || "/"
    : rawPathname;
  return { rawPathname, subPath };
}

async function applyAuthGuards(request: Request): Promise<Response | null> {
  const { rawPathname, subPath } = extractAuthSubPath(request);

  if (isAmbiguousEncodedPath(rawPathname)) {
    return NextResponse.json(
      { ok: false, error: "bad_request" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  if (!isAllowedAuthRoute(request.method, subPath)) {
    return NextResponse.json(
      { error: "not_found" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  if (request.method.toUpperCase() === "POST") {
    const allowedOrigins = resolveTrustedOrigins();
    if (!verifyMutationOrigin(request, allowedOrigins)) {
      return NextResponse.json(
        { ok: false, error: "forbidden_origin" },
        { status: 403, headers: NO_STORE_HEADERS },
      );
    }
  }

  // Pre-dispatch rate limits on OTP send and sign-in by email and trusted IP (§3.1, §6.3)
  if (
    request.method.toUpperCase() === "POST" &&
    (subPath === "/email-otp/send-verification-otp" ||
      subPath === "/sign-in/email-otp")
  ) {
    const clientIp = extractTrustedClientIp(request);
    const ipLimit = await checkRateLimit({
      rule: RATE_LIMIT_RULES.otp_send_ip,
      identifier: clientIp,
      role: "auth",
    });
    if (!ipLimit.allowed) {
      return NextResponse.json(
        { ok: false, error: "rate_limited" },
        { status: 429, headers: NO_STORE_HEADERS },
      );
    }

    if (subPath === "/email-otp/send-verification-otp") {
      let emailRaw = "";
      try {
        const cloned = request.clone();
        const body = (await cloned.json()) as { email?: unknown; type?: unknown };
        if (body.type !== undefined && body.type !== "sign-in") {
          return NextResponse.json(
            { ok: false, error: "unsupported_otp_type" },
            { status: 400, headers: NO_STORE_HEADERS },
          );
        }
        emailRaw = typeof body.email === "string" ? body.email : "";
      } catch {
        return NextResponse.json(
          { ok: false, error: "invalid_json" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }

      const normalizedEmail = normalizeDeliveryEmail(emailRaw);
      if (normalizedEmail) {
        const shortLimit = await checkRateLimit({
          rule: RATE_LIMIT_RULES.otp_send,
          identifier: normalizedEmail,
          role: "auth",
        });
        const dailyLimit = await checkRateLimit({
          rule: RATE_LIMIT_RULES.otp_send_daily,
          identifier: normalizedEmail,
          role: "auth",
        });
        if (!shortLimit.allowed || !dailyLimit.allowed) {
          return NextResponse.json(
            { ok: false, error: "rate_limited" },
            { status: 429, headers: NO_STORE_HEADERS },
          );
        }
      }
    }
  }

  return null;
}

const baseHandler = toNextJsHandler((request: Request) =>
  getBetterAuth().handler(request),
);

async function handleAuth(
  request: Request,
  delegate: (req: Request) => Promise<Response>,
): Promise<Response> {
  const blocked = await applyAuthGuards(request);
  if (blocked) return blocked;

  const response = await delegate(request);
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function GET(request: Request): Promise<Response> {
  return handleAuth(request, baseHandler.GET);
}

export async function POST(request: Request): Promise<Response> {
  return handleAuth(request, baseHandler.POST);
}
