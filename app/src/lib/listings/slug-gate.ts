/**
 * What `/p/<slug>` answers, decided before any page is rendered
 * (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §2.3). A page can only produce Next's 307/308 and
 * may already be streaming, so real 301 and 410 responses come from the middleware.
 */
import { getPool } from "@/lib/db/pool";
import { checkRateLimit, RATE_LIMIT_RULES, type RateLimitExecutor } from "@/lib/ratelimit";
import { extractTrustedClientIp } from "@/lib/security/verify";
import { localeFromSearchParams, localizedPath } from "@/lib/site/locale";
import { getListingPageConfig, isFixtureMode } from "./config";
import { getCopy } from "./copy";

/** Who may find the page a slug leads to. A slug that leads nowhere has no visibility. */
export type ReachableVisibility = "public" | "unlisted";

export type SlugResolution =
  | { outcome: "render" | "redirect"; canonicalSlug: string; visibility: ReachableVisibility }
  | { outcome: "gone" | "not_found" };

export type SlugResolver = (slug: string) => Promise<SlugResolution>;

const NOT_FOUND: SlugResolution = { outcome: "not_found" };

/** `public.slug_resolve`, the only thing the public role can ask about slugs. */
export const resolveSlugFromDatabase: SlugResolver = async (slug) => {
  const pool = getPool("app");
  if (!pool) return NOT_FOUND;
  const res = await pool.query<{ outcome: SlugResolution["outcome"]; canonical_slug: string | null; visibility: string | null }>(
    "SELECT outcome, canonical_slug, visibility FROM public.slug_resolve($1)",
    [slug],
  );
  const { outcome, canonical_slug: canonicalSlug, visibility } = res.rows[0]!;
  if (outcome === "render" || outcome === "redirect") {
    // Anything but a clear "public" gets the stricter headers.
    return canonicalSlug ? { outcome, canonicalSlug, visibility: visibility === "public" ? "public" : "unlisted" } : NOT_FOUND;
  }
  return { outcome };
};

/** The page's own parameters, each checked for its exact form. Everything else is dropped. */
const KEPT_PARAMS: ReadonlyArray<readonly [string, RegExp]> = [
  ["lang", /^(?:vi|en)$/],
  ["view", /^[a-z0-9_]{1,64}$/],
  ["photo", /^[0-9a-f]{64}$/],
];

export function sanitizeListingQuery(params: URLSearchParams): string {
  const kept = new URLSearchParams();
  for (const [name, pattern] of KEPT_PARAMS) {
    const value = params.get(name);
    if (value !== null && pattern.test(value)) kept.set(name, value);
  }
  const query = kept.toString();
  return query ? `?${query}` : "";
}

export const ERROR_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
} as const;

/** The page of a listing (§4.1). A listing that can be withdrawn at any moment is never cached. */
export const LISTING_HEADERS: Record<ReachableVisibility, Record<string, string>> = {
  public: { "Cache-Control": "no-store" },
  unlisted: {
    "Cache-Control": "private, no-store",
    "X-Robots-Tag": "noindex, nofollow",
    // The link is the only key to the page. Do not hand it to the sites the page links to.
    "Referrer-Policy": "no-referrer",
  },
};

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * The 404 and the 410 page, finished here. Every address without a page gets the same bytes:
 * one that never existed, and one whose listing is private, paused, let, sold, expired or
 * archived. Next's own 404 would carry the requested path in its payload. The text says
 * neither which home it was, nor that it moved.
 */
function closedPage(status: 404 | 410, locale: "vi" | "en"): Response {
  const copy = getCopy(locale);
  const { heading, body, cta_home: home, cta_list: list } = copy.site.not_found;
  const link = (path: string, className: string, label: string) =>
    `<a class="${className}" href="${localizedPath(path, locale)}">${escapeHtml(label)}</a>`;
  const font = (file: string, range: string) =>
    `@font-face{font-family:"Source Serif 4";font-weight:500 600;font-display:swap;src:url("/fonts/source-serif-4-${file}.woff2") format("woff2");unicode-range:${range}}`;
  const html = `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${escapeHtml(`${heading} | ${copy.common.brand}`)}</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<style>${font("vietnamese", "U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+20AB")}${font("latin", "U+0000-00FF,U+2000-206F")}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;align-content:center;padding:4rem 1rem;font:1.125rem/1.625 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#fff;color:#2b1c16}main{width:100%;max-width:72rem;margin:0 auto}h1{max-width:36rem;margin:2rem 0 0;font:600 clamp(2.25rem,6vw,3rem)/1.2 "Source Serif 4",Georgia,serif;text-wrap:balance}p{max-width:36rem;margin:1rem 0 0;color:#57463d}nav{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:2rem}a{display:inline-flex;align-items:center;min-height:2.75rem;padding:.5rem 1.125rem;border:1px solid #8f8077;border-radius:.625rem;font-size:.9375rem;font-weight:600;color:#2b1c16;text-decoration:none}a.primary{border-color:#33211a;background:#33211a;color:#fbe6b4}a:focus-visible{outline:3px solid #743923;outline-offset:2px}</style>
</head><body><main><img src="/brand/icon.svg" alt="" width="72" height="72"><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(body)}</p><nav>${link("/", "primary", home)}${link("/create", "", list)}</nav></main></body></html>`;
  return new Response(html, { status, headers: { ...ERROR_HEADERS, "Content-Type": "text/html; charset=utf-8" } });
}

const SLUG_PATH = /^\/p\/([^/]+)(\/?)$/;

export function isListingPath(pathname: string): boolean {
  return SLUG_PATH.test(pathname);
}

export interface SlugGateDeps {
  resolve?: SlugResolver;
  rateLimitExecutor?: RateLimitExecutor;
}

/**
 * A finished 301, 404, 405, 410 or 429; or the headers for the page that Next renders, which
 * is the listing.
 */
export async function gateListingRequest(
  request: Request,
  deps: SlugGateDeps = {},
): Promise<Response | Record<string, string>> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { ...ERROR_HEADERS, Allow: "GET, HEAD" } });
  }
  const url = new URL(request.url);
  const [, slug = "", trailingSlash = ""] = SLUG_PATH.exec(url.pathname) ?? [];
  // Fixtures have no registry behind them; the page answers alone.
  if (!deps.resolve && isFixtureMode()) return {};

  const limit = await checkRateLimit({
    rule: RATE_LIMIT_RULES.slug_lookup,
    identifier: extractTrustedClientIp(request),
    executor: deps.rateLimitExecutor,
  });
  if (!limit.allowed) {
    return new Response(null, {
      status: 429,
      headers: { ...ERROR_HEADERS, "Retry-After": String(limit.windowSeconds) },
    });
  }

  let result: SlugResolution;
  try {
    result = await (deps.resolve ?? resolveSlugFromDatabase)(slug);
  } catch (error) {
    // The page asks the same database and fails the same way, with the error page.
    console.error("[listings] slug lookup failed", { error: error instanceof Error ? error.name : "unknown" });
    return ERROR_HEADERS;
  }
  if (result.outcome === "redirect" || (result.outcome === "render" && trailingSlash)) {
    const location = `${getListingPageConfig().appOrigin}/p/${result.canonicalSlug}${sanitizeListingQuery(url.searchParams)}`;
    return new Response(null, {
      status: 301,
      headers: { ...ERROR_HEADERS, ...(result.visibility === "unlisted" ? LISTING_HEADERS.unlisted : {}), Location: location },
    });
  }
  if (result.outcome === "render") return LISTING_HEADERS[result.visibility];
  return closedPage(result.outcome === "gone" ? 410 : 404, localeFromSearchParams(url.searchParams));
}
