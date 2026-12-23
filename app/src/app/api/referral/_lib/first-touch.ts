/**
 * First-touch referral attribution (plan §3.3 "First touch").
 *
 * - `/r/<code>` and `POST /api/referral/capture` set one signed, HttpOnly,
 *   `SameSite=Lax`, 90-day cookie. A valid first touch is never overwritten.
 * - The code is validated against the full grammar before it is normalised.
 * - `POST /api/account/complete-signup` reads it once, hands it to the B1
 *   bootstrap (which freezes it on the pending account on first insert only),
 *   and clears it after durable capture.
 *
 * On HTTPS the cookie is `__Host-mirasa_ft` (Secure, Path=/, no Domain); on local
 * HTTP development it falls back to `mirasa_ft`, mirroring Better Auth's
 * `useSecureCookies` decision so both behave the same way.
 */
import { randomBytes } from "node:crypto";
import {
  resolveBetterAuthSecret,
  shouldUseSecureAuthCookies,
} from "@/lib/auth/better-auth";
import {
  computeHmacSha256Buffer,
  timingSafeEqualStrings,
} from "@/lib/security/verify";

export const FIRST_TOUCH_COOKIE = "mirasa_ft";
export const FIRST_TOUCH_COOKIE_SECURE = "__Host-mirasa_ft";
export const DEVICE_COOKIE = "mirasa_did";
export const DEVICE_COOKIE_SECURE = "__Host-mirasa_did";
export const FIRST_TOUCH_MAX_AGE_SECONDS = 90 * 24 * 60 * 60;
const DEVICE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const FT_VERSION = "v1";

/** `MIRA-` + 16 hex, the B1 grammar (`deriveReferralCode` prefix MIRA, length 16). */
const REFERRAL_CODE_GRAMMAR = /^MIRA-[0-9A-F]{16}$/i;

/**
 * Validates the raw input against the full grammar, then normalises it.
 * Returns `null` for anything else (no partial matches, no trimming of junk).
 */
export function normalizeReferralCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length > 64) return null;
  const value = raw.trim();
  if (!REFERRAL_CODE_GRAMMAR.test(value)) return null;
  return value.toUpperCase();
}

/**
 * Same-origin relative path only. Rejects absolute and protocol-relative URLs,
 * backslash tricks, control characters, and loops back into auth or referral
 * entry points. Returns a normalised `path?query#hash` or `null`.
 */
export function safeNextPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > 512) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, "http://mirasa.invalid");
  } catch {
    return null;
  }
  if (url.origin !== "http://mirasa.invalid") return null;
  const path = url.pathname;
  if (
    path.startsWith("//") ||
    path.startsWith("/api/") ||
    path === "/api" ||
    path.startsWith("/r/") ||
    path === "/signin" ||
    path.startsWith("/signin/")
  ) {
    return null;
  }
  return `${path}${url.search}${url.hash}`;
}

// ---------------------------------------------------------------------------
// Cookie parsing and serialisation
// ---------------------------------------------------------------------------

export function parseCookieHeader(header: string | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name || out.has(name)) continue;
    try {
      out.set(name, decodeURIComponent(value));
    } catch {
      out.set(name, value);
    }
  }
  return out;
}

export interface CookieReader {
  get(name: string): { value: string } | undefined;
}

export function cookieReaderFromRequest(request: Request): CookieReader {
  const parsed = parseCookieHeader(request.headers.get("cookie"));
  return {
    get(name) {
      const value = parsed.get(name);
      return value === undefined ? undefined : { value };
    },
  };
}

function secureByDefault(): boolean {
  return shouldUseSecureAuthCookies();
}

function serializeCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `Max-Age=${maxAgeSeconds}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

// ---------------------------------------------------------------------------
// Signed first-touch value: v1.<CODE>.<issuedAtSeconds>.<sig>
// ---------------------------------------------------------------------------

function signFirstTouch(code: string, issuedAt: number, secret: string): string {
  return computeHmacSha256Buffer(secret, `mirasa_ft:${FT_VERSION}:${code}:${issuedAt}`)
    .toString("base64url")
    .slice(0, 32);
}

export interface FirstTouch {
  readonly code: string;
  readonly issuedAt: number;
}

export function encodeFirstTouch(
  code: string,
  issuedAt: number,
  secret = resolveBetterAuthSecret(),
): string {
  return `${FT_VERSION}.${code}.${issuedAt}.${signFirstTouch(code, issuedAt, secret)}`;
}

/** Verifies signature, grammar and age. Tampered, expired or malformed → `null`. */
export function decodeFirstTouch(
  value: string | undefined | null,
  options: { now?: number; secret?: string } = {},
): FirstTouch | null {
  if (!value || value.length > 160) return null;
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== FT_VERSION) return null;
  const [, rawCode, rawIssued, sig] = parts;
  const code = normalizeReferralCode(rawCode);
  if (!code || code !== rawCode) return null;
  if (!/^\d{1,12}$/.test(rawIssued)) return null;
  const issuedAt = Number(rawIssued);
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  if (issuedAt > now + 300 || now - issuedAt > FIRST_TOUCH_MAX_AGE_SECONDS) return null;
  let secret: string;
  try {
    secret = options.secret ?? resolveBetterAuthSecret();
  } catch {
    return null; // misconfigured secret: no first touch can be trusted
  }
  if (!timingSafeEqualStrings(sig, signFirstTouch(code, issuedAt, secret))) return null;
  return { code, issuedAt };
}

/** Reads the first-touch cookie (secure name first). */
export function readFirstTouch(
  cookies: CookieReader,
  options: { now?: number; secret?: string } = {},
): FirstTouch | null {
  return (
    decodeFirstTouch(cookies.get(FIRST_TOUCH_COOKIE_SECURE)?.value, options) ??
    decodeFirstTouch(cookies.get(FIRST_TOUCH_COOKIE)?.value, options)
  );
}

export function buildFirstTouchSetCookie(
  code: string,
  options: { now?: number; secret?: string; secure?: boolean } = {},
): string {
  const secure = options.secure ?? secureByDefault();
  const issuedAt = Math.floor((options.now ?? Date.now()) / 1000);
  return serializeCookie(
    secure ? FIRST_TOUCH_COOKIE_SECURE : FIRST_TOUCH_COOKIE,
    encodeFirstTouch(code, issuedAt, options.secret),
    FIRST_TOUCH_MAX_AGE_SECONDS,
    secure,
  );
}

/** Clears both spellings (a deploy may have switched HTTP → HTTPS). */
export function buildFirstTouchClearCookies(options: { secure?: boolean } = {}): string[] {
  const secure = options.secure ?? secureByDefault();
  const cleared = [serializeCookie(FIRST_TOUCH_COOKIE, "", 0, secure)];
  if (secure) cleared.unshift(serializeCookie(FIRST_TOUCH_COOKIE_SECURE, "", 0, true));
  return cleared;
}

export type FirstTouchCaptureResult =
  | { readonly kind: "set"; readonly code: string; readonly setCookie: string }
  | { readonly kind: "kept"; readonly code: string }
  | { readonly kind: "invalid"; readonly code: string | null };

/**
 * The single first-touch rule: a valid existing first touch always wins; an
 * absent, expired or tampered one is replaced by a well-formed new code.
 */
export function captureFirstTouch(
  cookies: CookieReader,
  rawCode: unknown,
  options: { now?: number; secret?: string; secure?: boolean } = {},
): FirstTouchCaptureResult {
  const existing = readFirstTouch(cookies, options);
  if (existing) return { kind: "kept", code: existing.code };
  const code = normalizeReferralCode(rawCode);
  if (!code) return { kind: "invalid", code: null };
  try {
    return { kind: "set", code, setCookie: buildFirstTouchSetCookie(code, options) };
  } catch {
    // No signing secret (misconfigured): attribution is skipped, the visit is not broken.
    return { kind: "invalid", code: null };
  }
}

// ---------------------------------------------------------------------------
// Device id for the signup abuse snapshot (HMACed before it reaches the DB)
// ---------------------------------------------------------------------------

export function readDeviceId(cookies: CookieReader): string | null {
  const value =
    cookies.get(DEVICE_COOKIE_SECURE)?.value ?? cookies.get(DEVICE_COOKIE)?.value;
  return value && /^[A-Za-z0-9_-]{16,64}$/.test(value) ? value : null;
}

export function mintDeviceId(): string {
  return randomBytes(16).toString("base64url");
}

export function buildDeviceSetCookie(deviceId: string, options: { secure?: boolean } = {}): string {
  const secure = options.secure ?? secureByDefault();
  return serializeCookie(
    secure ? DEVICE_COOKIE_SECURE : DEVICE_COOKIE,
    deviceId,
    DEVICE_MAX_AGE_SECONDS,
    secure,
  );
}
