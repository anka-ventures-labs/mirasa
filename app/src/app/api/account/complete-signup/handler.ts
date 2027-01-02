import { NextResponse } from "next/server";
import { isAtumPlaceholderEmail } from "@/lib/atum/session";
import { resolveTrustedOrigins } from "@/lib/auth/better-auth";
import { resolveIdentityPepper } from "@/lib/auth/email-canonical";
import type { CompleteSignupResponse } from "@/lib/listings/client-api";
import { isLocale } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import {
  checkRateLimit,
  RATE_LIMIT_RULES,
  type RateLimitExecutor,
} from "@/lib/ratelimit";
import {
  computeHmacSha256Buffer,
  extractTrustedClientIp,
  verifyMutationOrigin,
} from "@/lib/security/verify";
import {
  buildDeviceSetCookie,
  buildFirstTouchClearCookies,
  cookieReaderFromRequest,
  mintDeviceId,
  readDeviceId,
  readFirstTouch,
} from "@/app/api/referral/_lib/first-touch";
import {
  signupConsentNoticeDigest,
  signupConsentNoticeVersion,
} from "@/app/api/account/_lib/consent";
import {
  resolveAuthUserFromHeaders,
  type AuthUserResolver,
} from "@/app/api/account/_lib/session";
import { createPgAccountStore, type AccountStore } from "@/app/api/account/_lib/store";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export interface CompleteSignupOptions {
  readonly resolveAuthUser?: AuthUserResolver;
  readonly store?: AccountStore;
  readonly allowedOrigins?: readonly string[];
  readonly rateLimitExecutor?: RateLimitExecutor;
  readonly rateLimitSecret?: string;
  /** HMAC key for the IP/device abuse snapshot. Defaults to `IDENTITY_PEPPER`. */
  readonly abuseHashSecret?: string;
  readonly identityPepper?: string;
  readonly referralCodeSalt?: string;
  readonly firstTouchSecret?: string;
  readonly secureCookies?: boolean;
  readonly now?: number;
}

function json(body: CompleteSignupResponse, status: number, setCookies: string[] = []): NextResponse {
  const response = NextResponse.json(body, { status, headers: NO_STORE });
  for (const cookie of setCookies) response.headers.append("Set-Cookie", cookie);
  return response;
}

async function readLocale(request: Request): Promise<Locale> {
  try {
    const raw = await request.text();
    if (!raw || raw.length > 1024) return "vi";
    const body = JSON.parse(raw) as { locale?: unknown };
    return isLocale(body?.locale) ? body.locale : "vi";
  } catch {
    return "vi";
  }
}

/**
 * `POST /api/account/complete-signup` — the trusted verified-session bridge
 * (plan §3.3). Every input to B1 is derived server-side:
 *
 * 1. the verified Better Auth user (never request fields);
 * 2. a pending account bootstrapped once, freezing the signed first-touch code
 *    and HMACed IP/device signals on first insert only;
 * 3. `completeAccountSignup` (1 tour credit + 10 messages + referral settle),
 *    idempotent: a repeat returns the original result as `replayed`;
 * 4. consent receipts for the exact notice shown on the sign-in card;
 * 5. the first-touch cookie is cleared after durable capture.
 */
export async function handleCompleteSignupPost(
  request: Request,
  options: CompleteSignupOptions = {},
): Promise<NextResponse> {
  if (
    !verifyMutationOrigin(request, options.allowedOrigins ?? resolveTrustedOrigins(), {
      requireOriginHeader: true,
    })
  ) {
    return json({ ok: false, error: "invalid_origin" }, 403);
  }

  const user = await (options.resolveAuthUser ?? resolveAuthUserFromHeaders)(request.headers);
  if (!user) return json({ ok: false, error: "unauthenticated" }, 401);
  if (!user.emailVerified) return json({ ok: false, error: "not_verified" }, 403);

  const locale = await readLocale(request);
  const cookies = cookieReaderFromRequest(request);
  const setCookies: string[] = [];

  try {
    const store = options.store ?? createPgAccountStore();
    // An account created with Atum has no email: the linked Atum identity vouches for it.
    const withAtum = isAtumPlaceholderEmail(user.email);
    const atumSubject = withAtum ? await store.findAtumSubject(user.id) : null;
    if (withAtum && !atumSubject) return json({ ok: false, error: "not_verified" }, 403);
    let account = await store.findAccountByAuthUserId(user.id);

    if (account?.status === "suspended") {
      return json({ ok: false, error: "suspended" }, 403);
    }

    if (!account) {
      const ip = extractTrustedClientIp(request);
      const limit = await checkRateLimit({
        rule: RATE_LIMIT_RULES.signup_ip,
        identifier: ip,
        executor: options.rateLimitExecutor,
        secret: options.rateLimitSecret,
      });
      if (!limit.allowed) return json({ ok: false, error: "rate_limited" }, 429);

      let deviceId = readDeviceId(cookies);
      if (!deviceId) {
        deviceId = mintDeviceId();
        setCookies.push(buildDeviceSetCookie(deviceId, { secure: options.secureCookies }));
      }
      const hashKey = options.abuseHashSecret ?? resolveIdentityPepper();
      const firstTouch = readFirstTouch(cookies, {
        now: options.now,
        secret: options.firstTouchSecret,
      });

      await store.bootstrapPendingAccount({
        authUserId: user.id,
        email: withAtum ? null : user.email,
        displayName: user.name,
        locale,
        refCode: firstTouch?.code ?? null,
        ipHash: computeHmacSha256Buffer(hashKey, `signup_ip:${ip}`),
        deviceHash: computeHmacSha256Buffer(hashKey, `signup_device:${deviceId}`),
      });
      account = await store.findAccountByAuthUserId(user.id);
      if (!account) return json({ ok: false, error: "unavailable" }, 503);
    }

    const verifiedVia = atumSubject ? "atum" : await store.resolveVerifiedVia(user.id);
    const result = await store.completeSignup({
      accountId: account.id,
      verifiedEmail: atumSubject ?? user.email,
      verifiedVia,
      ...(options.identityPepper ? { identityPepper: options.identityPepper } : {}),
      ...(options.referralCodeSalt ? { referralCodeSalt: options.referralCodeSalt } : {}),
    });

    if (result.kind === "refused") {
      const status = result.reason === "not_found" ? 404 : 403;
      return json({ ok: false, error: result.reason }, status, setCookies);
    }
    if (result.kind === "unknown") {
      return json({ ok: false, error: "unavailable" }, 503, setCookies);
    }

    const noticeVersion = signupConsentNoticeVersion(locale);
    const noticeDigest = await signupConsentNoticeDigest(locale);
    for (const purpose of ["core", "mira_chat"] as const) {
      await store.recordSignupConsent({
        accountId: account.id,
        purpose,
        changeId: `signup:${purpose}:${noticeDigest.slice(0, 32)}`,
        noticeVersion,
        noticeDigest,
      });
    }

    setCookies.push(...buildFirstTouchClearCookies({ secure: options.secureCookies }));
    return json(
      {
        ok: true,
        outcome: "completed",
        source: result.source,
        grant_status: result.grantStatus,
        granted: {
          tour_credits: result.granted.tourCredits,
          chat_messages: result.granted.chatMessages,
        },
        referral: result.referral,
      },
      200,
      setCookies,
    );
  } catch {
    return json({ ok: false, error: "unavailable" }, 503, setCookies);
  }
}
