import { randomBytes } from "node:crypto";
import { resolveTrustedOrigins } from "@/lib/auth/better-auth";
import { atumIdAvailability, FOUNDER_COOKIE, type AtumIdAvailability } from "@/lib/atum/config";
import type { AtumMessage, AtumStep } from "@/lib/atum/step";
import { verifyMutationOrigin } from "@/lib/security/verify";

/** `__Host-` cookies: this exact host, HTTPS only, never readable by scripts. */
export const COOKIES = {
  /** Ties an authorization to the browser that started it. */
  binding: "__Host-atum-id-rp",
  /** The identity waiting for a decision. */
  flow: "__Host-atum-id-flow",
  /** The same identity, waiting for the person to sign in to an existing account. */
  link: "__Host-atum-id-link",
  founder: FOUNDER_COOKIE,
} as const;

export const FLOW_SECONDS = 600;
const PRIVATE = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" } as const;

export const randomSecret = () => randomBytes(32).toString("base64url");

/** The cookie's value, or null when it is absent or sent more than once. */
export function readCookie(request: Request, name: string): string | null {
  const values = (request.headers.get("cookie") ?? "").split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`)).map((part) => part.slice(name.length + 1));
  return values.length === 1 && values[0] ? values[0] : null;
}

export const setCookie = (name: string, secret: string, maxAge = FLOW_SECONDS) =>
  `${name}=${secret}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
export const clearCookie = (name: string) => setCookie(name, "", 0);

function withCookies(response: Response, cookies: readonly string[]): Response {
  for (const cookie of cookies) response.headers.append("Set-Cookie", cookie);
  return response;
}

export const json = (body: unknown, status = 200, cookies: readonly string[] = []) =>
  withCookies(Response.json(body, { status, headers: PRIVATE }), cookies);
export const step = (body: AtumStep, cookies: readonly string[] = []) => json(body, 200, cookies);
export const message = (code: AtumMessage, status = 200) => json({ state: "message", code } satisfies AtumStep, status);
export const notFound = () => json({ error: "not_found" }, 404);
/** Relative, so the tunnel's internal host never leaks. */
export const redirectTo = (path: string, cookies: readonly string[] = []) =>
  withCookies(new Response(null, { status: 303, headers: { ...PRIVATE, Location: path } }), cookies);

export const availabilityFor = (request: Request): AtumIdAvailability => atumIdAvailability(readCookie(request, COOKIES.founder));

/** A same-origin JSON body, or the refusal to send back. */
export async function readPost(request: Request): Promise<Record<string, unknown> | Response> {
  if (!verifyMutationOrigin(request, resolveTrustedOrigins(), { requireOriginHeader: true })) return json({ error: "invalid_origin" }, 403);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return json({ error: "bad_request" }, 400);
  try {
    const raw = await request.text();
    const body: unknown = raw.length <= 4096 ? JSON.parse(raw) : null;
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // Falls through to the same refusal.
  }
  return json({ error: "bad_request" }, 400);
}
