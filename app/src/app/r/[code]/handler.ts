import { isLocale } from "@/lib/listings/copy";
import {
  buildDeviceSetCookie,
  captureFirstTouch,
  cookieReaderFromRequest,
  mintDeviceId,
  readDeviceId,
  safeNextPath,
} from "@/app/api/referral/_lib/first-touch";

export interface ReferralVisitOptions {
  readonly now?: number;
  readonly secret?: string;
  readonly secure?: boolean;
}

/**
 * `GET /r/<code>` (plan §3.3): record the first touch, never overwrite a valid
 * one, then send the visitor to sign up. `?next=` must be a same-origin relative
 * path; anything else is dropped (no open redirect). The Location header is
 * relative so the tunnel's internal host never leaks into it.
 */
export function handleReferralVisit(
  request: Request,
  rawCode: string,
  options: ReferralVisitOptions = {},
): Response {
  const url = new URL(request.url);
  const cookies = cookieReaderFromRequest(request);
  const next = safeNextPath(url.searchParams.get("next"));
  const lang = url.searchParams.get("lang");

  const target = new URLSearchParams({ mode: "signup" });
  if (next) target.set("next", next);
  if (isLocale(lang)) target.set("lang", lang);

  const headers = new Headers({
    Location: `/signin?${target.toString()}`,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });

  const capture = captureFirstTouch(cookies, rawCode, options);
  if (capture.kind === "set") {
    headers.append("Set-Cookie", capture.setCookie);
  }
  if (!readDeviceId(cookies)) {
    headers.append("Set-Cookie", buildDeviceSetCookie(mintDeviceId(), options));
  }

  return new Response(null, { status: 302, headers });
}
