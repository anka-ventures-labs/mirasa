import { DEFAULT_APP_ORIGIN, DEFAULT_TOURS_ORIGIN } from "@/lib/listings/config";
import { ERROR_HEADERS, gateListingRequest, isListingPath } from "@/lib/listings/slug-gate";
import { parsePublicEnginePath } from "@/lib/storage/keys";
import { LOCALE_HEADER, localeFromSearchParams } from "@/lib/site/locale";
import { NextResponse, type NextRequest } from "next/server";

function hasAmbiguousEncodedPath(rawPath: string): boolean {
  const lower = rawPath.toLowerCase();
  if (
    lower.includes("\\") ||
    lower.includes("%2f") ||
    lower.includes("%5c") ||
    lower.includes("%2e") ||
    lower.includes("%00") ||
    lower.includes("%25") ||
    lower.includes("\0")
  ) {
    return true;
  }
  return rawPath.split("/").some((segment) => segment === "." || segment === "..");
}

/** Belongs to one signed-in person, or to nobody but a program: never stored, never indexed. */
const PRIVATE_HEADERS = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } as const;
/** Neither is needed to serve a tour, and a client can write anything into the second group. */
const TOURS_STRIPPED_HEADERS = [
  "cookie", "authorization", "proxy-authorization",
  "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port",
  "x-forwarded-server", "x-real-ip", "x-original-url", "x-rewrite-url",
] as const;
const isUnder = (pathname: string, root: string) => pathname === root || pathname.startsWith(`${root}/`);

/** Synchronous for everything except `/p/<slug>`, which asks the database. */
export function middleware(request: NextRequest): Response | Promise<Response> {
  const rawPathname = request.nextUrl.pathname;

  // The tour host is cookieless and exposes only discovery, gated assets and the shared engine.
  // Keep executable bundles off the app origin even on direct navigation.
  const tours = new URL(process.env.TOURS_ORIGIN || DEFAULT_TOURS_ORIGIN);
  const app = new URL(process.env.APP_ORIGIN || DEFAULT_APP_ORIGIN);
  if (request.headers.get("host")?.toLowerCase() === tours.host && tours.host !== app.host) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new NextResponse(null, { status: 405, headers: { ...ERROR_HEADERS, Allow: "GET, HEAD" } });
    }
    if (rawPathname === "/hosts.json") {
      return NextResponse.json({ origins: [app.origin] }, { headers: { "Cache-Control": "no-store" } });
    }
    // The CDN keeps a 404 without Cache-Control for minutes, so every refusal carries one.
    const gated =
      rawPathname.startsWith("/tours/") &&
      !rawPathname.includes("//") &&
      !/(?:\/|\.br)$/i.test(rawPathname) &&
      !hasAmbiguousEncodedPath(rawPathname);
    if (!gated && !parsePublicEnginePath(rawPathname)) {
      return new NextResponse(null, { status: 404, headers: ERROR_HEADERS });
    }
    // Strip cookies/auth. next.config.ts rewrites the path to pages/api/{media,engine}: a
    // rewrite from here has an origin, and a standalone server on HOSTNAME=127.0.0.1 would
    // take it for another site and proxy it.
    const headers = new Headers(request.headers);
    for (const name of TOURS_STRIPPED_HEADERS) headers.delete(name);
    return NextResponse.next({ request: { headers } });
  }
  // Executables never belong to the account origin, not even in development.
  const lowerPath = rawPathname.toLowerCase();
  if (isUnder(lowerPath, "/engine") || isUnder(lowerPath, "/api/engine")) {
    return new NextResponse(null, { status: 404, headers: ERROR_HEADERS });
  }
  if (
    (isUnder(lowerPath, "/api/media") || isUnder(lowerPath, "/tours")) &&
    process.env.NODE_ENV === "production"
  ) {
    return new NextResponse(null, { status: 404, headers: ERROR_HEADERS });
  }

  // Reject ambiguous encoded paths on API routes (§2.3)
  if (
    rawPathname.startsWith("/api/") &&
    hasAmbiguousEncodedPath(rawPathname)
  ) {
    return NextResponse.json(
      { ok: false, error: "bad_request" },
      { status: 400, headers: PRIVATE_HEADERS },
    );
  }

  // Keep unsupported methods and trailing slashes from advertising the preview
  // routes through Next's automatic OPTIONS, HEAD, 405 or redirect responses.
  if (isUnder(rawPathname, "/auth/atum")) {
    const supported = request.method === "GET"
      ? /^\/auth\/atum\/(start|preview|callback)$/.test(rawPathname)
      : request.method === "POST" && /^\/auth\/atum\/(start|status|decision|recovery)$/.test(rawPathname);
    if (!supported) return NextResponse.json({ error: "not_found" }, { status: 404, headers: PRIVATE_HEADERS });
  }

  // Next's own trailing-slash redirect is off (next.config.ts): it would answer a retired
  // listing URL with a 308 first. `/p/<slug>/` is settled by the slug lookup below.
  const listingPath = isListingPath(rawPathname);
  if (!listingPath && rawPathname !== "/" && rawPathname.endsWith("/")) {
    const path = `/${rawPathname.replace(/^\/+|\/+$/g, "")}`;
    // Next wants an absolute URL. Behind the proxy its own idea of the origin is localhost.
    const origin = process.env.NODE_ENV === "production" ? app.origin : request.nextUrl.origin;
    return NextResponse.redirect(new URL(`${path}${request.nextUrl.search}`, origin), 308);
  }

  // The root layout cannot read `?lang`, so the resolved locale travels as a request
  // header. It is always overwritten: a client-sent value is never trusted.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(LOCALE_HEADER, localeFromSearchParams(request.nextUrl.searchParams));
  const response = NextResponse.next({ request: { headers: requestHeaders } });

  // Baseline hardening headers (§2.6, §6.2 T27)
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");

  const personal = ["/account", "/reply", "/auth", "/signin/atum"].some((root) => isUnder(rawPathname, root));
  if (personal || isUnder(rawPathname, "/api")) {
    for (const [name, value] of Object.entries(PRIVATE_HEADERS)) response.headers.set(name, value);
  } else if (rawPathname === "/" || rawPathname === "/sitemap.xml") {
    // Both name listings, which can be withdrawn at any moment.
    response.headers.set("Cache-Control", "no-store");
  }
  // A reply link is a key, and so is a listing ID in an account URL.
  if (personal) response.headers.set("Referrer-Policy", "no-referrer");

  if (listingPath) {
    return gateListingRequest(request).then((gate) => {
      if (gate instanceof Response) return gate;
      for (const [name, value] of Object.entries(gate)) response.headers.set(name, value);
      return response;
    });
  }
  return response;
}

export const config = {
  // `pg` needs Node; the lookup shares the app pool rules with the rest of the server.
  runtime: "nodejs",
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
