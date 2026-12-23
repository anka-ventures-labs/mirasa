/**
 * Supply CTA targets and referral propagation (§8.4 Slice C5, docs/ACCOUNT_REFERRAL.md).
 *
 * The journey `/p/[slug]?ref=CODE` → page or HUD CTA → `/create?ref=CODE` →
 * `/r/CODE?next=/create` (first touch captured) → `/signin?mode=signup&next=/create`
 * keeps the referral code alive from the first click to signup. Everything here is
 * pure and dependency-free so both server pages and client islands can use it.
 */
import type { Locale } from "@/lib/listings/schema";

export const CREATE_PATH = "/create";
/** The pre-C5 default (`MIRASA_SUPPLY_CTA_URL` unset): the landing page's contact section. */
export const LEGACY_SUPPLY_CTA_DEFAULT = "/#list-your-property";

/** Same grammar as B2 `normalizeReferralCode` (`MIRA-` + 16 hex), kept client-safe here. */
const REFERRAL_CODE_GRAMMAR = /^MIRA-[0-9A-F]{16}$/i;

export function normalizeRefCode(raw: unknown): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || value.length > 64) return null;
  const trimmed = value.trim();
  return REFERRAL_CODE_GRAMMAR.test(trimmed) ? trimmed.toUpperCase() : null;
}

function isSameOriginPath(href: string): boolean {
  return href.startsWith("/") && !href.startsWith("//");
}

/**
 * `/create` with the referral code and locale carried as query parameters.
 * Used by the page banner, the framed HUD CTA and the account dashboard.
 */
export function createHref(options: { ref?: string | null; locale?: Locale } = {}): string {
  const params = new URLSearchParams();
  const ref = normalizeRefCode(options.ref);
  if (ref) params.set("ref", ref);
  if (options.locale === "en") params.set("lang", "en");
  const query = params.toString();
  return `${CREATE_PATH}${query ? `?${query}` : ""}`;
}

/**
 * The supply CTA target. An explicit `MIRASA_SUPPLY_CTA_URL` override is honoured
 * verbatim (external invitation/contact paths stay untouched); the legacy default
 * flips to self-service `/create`. Same-origin `/create` targets carry `ref`/`lang`.
 */
export function resolveSupplyCtaHref(
  configured: string | null | undefined,
  options: { ref?: string | null; locale?: Locale } = {},
): string {
  const raw = (configured ?? "").trim();
  const target = !raw || raw === LEGACY_SUPPLY_CTA_DEFAULT ? CREATE_PATH : raw;
  if (!isSameOriginPath(target)) return target;

  let url: URL;
  try {
    url = new URL(target, "http://mirasa.invalid");
  } catch {
    return createHref(options);
  }
  if (url.pathname !== CREATE_PATH) return target;
  const ref = normalizeRefCode(options.ref);
  if (ref && !url.searchParams.has("ref")) url.searchParams.set("ref", ref);
  if (options.locale === "en" && !url.searchParams.has("lang")) url.searchParams.set("lang", "en");
  const query = url.searchParams.toString();
  return `${url.pathname}${query ? `?${query}` : ""}${url.hash}`;
}

/** The `next` path the sign-in flow returns to after verification. */
export function createNextPath(locale: Locale): string {
  return locale === "en" ? `${CREATE_PATH}?lang=en` : CREATE_PATH;
}

/**
 * Signed-out `/create` start link. With a referral code the visitor goes through
 * `/r/<code>` first so the first touch is captured before signup; without one,
 * straight to sign-up with `next=/create`.
 */
export function createSignInHref(options: { ref?: string | null; locale: Locale }): string {
  const next = createNextPath(options.locale);
  const ref = normalizeRefCode(options.ref);
  const params = new URLSearchParams();
  if (ref) {
    params.set("next", next);
    if (options.locale === "en") params.set("lang", "en");
    return `/r/${encodeURIComponent(ref)}?${params.toString()}`;
  }
  params.set("mode", "signup");
  params.set("next", next);
  if (options.locale === "en") params.set("lang", "en");
  return `/signin?${params.toString()}`;
}

/** `/signin?next=/intake/<id>` for a signed-out visitor opening a draft link. */
export function intakeSignInHref(draftId: string, locale: Locale): string {
  const params = new URLSearchParams({ next: `/intake/${draftId}${locale === "en" ? "?lang=en" : ""}` });
  if (locale === "en") params.set("lang", "en");
  return `/signin?${params.toString()}`;
}

export function intakeHref(draftId: string, locale: Locale): string {
  return `/intake/${encodeURIComponent(draftId)}${locale === "en" ? "?lang=en" : ""}`;
}
