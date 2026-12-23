/**
 * Runtime configuration for the public listing page (§2.7). Read per request on the
 * server and passed to client components as plain props; nothing here is a secret.
 */

export const DEFAULT_APP_ORIGIN = "https://mirasa.atumplatform.com";
export const DEFAULT_TOURS_ORIGIN = "https://mirasa-tours.atumplatform.com";
/** Fixture-mode placeholder media route (`app/p/[slug]/media`); `_` never matches a real slug. */
export const FIXTURE_MEDIA_BASE = "/p/_fixture/media";

export type TourMode = "live" | "mock";

export type ListingPageConfig = {
  /** Canonical origin for `@id`, `og:url` and share links. */
  appOrigin: string;
  /** Exact origin the tour iframe is served from; the bridge accepts only this origin. */
  toursOrigin: string;
  /** Base URL for bundle media (photos, video, poster, og.jpg). */
  assetBase: string;
  /** `mock` renders a same-document mock tour (tests/dev only, never in production). */
  tourMode: TourMode;
  /** Cloudflare Turnstile site key; empty disables the widget (dev). */
  turnstileSiteKey: string;
  /** Owner CTA target; the legacy default resolves to `/create` in `resolveSupplyCtaHref`. */
  supplyCtaUrl: string;
  /** Sign-in entry for the 10 free Mira messages (PR2). */
  signInUrl: string;
};

function originOf(raw: string | undefined, fallback: string): string {
  const value = raw?.trim();
  if (!value) return fallback;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return fallback;
    return url.origin;
  } catch {
    return fallback;
  }
}

function baseUrlOf(raw: string | undefined, fallback: string): string {
  const value = raw?.trim();
  if (!value) return fallback;
  if (value.startsWith("/")) return value.replace(/\/+$/, "");
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return fallback;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return fallback;
  }
}

/** Only same-origin paths, https URLs and mailto/zalo-style contact links are allowed. */
function safeLink(raw: string | undefined, fallback: string): string {
  const value = raw?.trim();
  if (!value) return fallback;
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  try {
    const url = new URL(value);
    if (["https:", "mailto:", "tel:"].includes(url.protocol)) return url.toString();
  } catch {
    /* fall through */
  }
  return fallback;
}

export function isProductionEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MIRASA_ENV?.trim() === "production";
}

export function isFixtureMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MIRASA_FIXTURE_MODE?.trim() === "1" && !isProductionEnv(env);
}

export function getListingPageConfig(env: NodeJS.ProcessEnv = process.env): ListingPageConfig {
  const appOrigin = originOf(env.APP_ORIGIN, DEFAULT_APP_ORIGIN);
  const toursOrigin = originOf(env.TOURS_ORIGIN, DEFAULT_TOURS_ORIGIN);
  const fixture = isFixtureMode(env);
  // Fixture previews have no published bundle on disk; serve neutral placeholders.
  const assetFallback = fixture ? FIXTURE_MEDIA_BASE : toursOrigin;
  const assetBase = baseUrlOf(env.PUBLIC_ASSET_BASE_URL, assetFallback);
  const tourMode: TourMode =
    env.MIRASA_TOUR_MOCK?.trim() === "1" && !isProductionEnv(env) ? "mock" : "live";
  return {
    appOrigin,
    toursOrigin,
    assetBase,
    tourMode,
    turnstileSiteKey: env.TURNSTILE_SITE_KEY?.trim() ?? "",
    supplyCtaUrl: safeLink(env.MIRASA_SUPPLY_CTA_URL, "/#list-your-property"),
    signInUrl: safeLink(env.MIRASA_SIGNIN_URL, "/signin"),
  };
}

/** Projection config used for JSON-LD/OG; deterministic defaults for tests. */
export type ProjectionConfig = Pick<ListingPageConfig, "appOrigin" | "assetBase">;

export const DEFAULT_PROJECTION_CONFIG: ProjectionConfig = {
  appOrigin: DEFAULT_APP_ORIGIN,
  assetBase: DEFAULT_TOURS_ORIGIN,
};
