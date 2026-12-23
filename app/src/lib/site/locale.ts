/**
 * Locale plumbing shared by middleware, the root layout and page links.
 * Dependency-free (no copy table) so the middleware bundle stays small.
 */
export type SiteLocale = "vi" | "en";

/** Set by middleware on every page request; read by the root layout and 404 page. */
export const LOCALE_HEADER = "x-mirasa-locale";

export function localeFromSearchParams(params: URLSearchParams): SiteLocale {
  return params.get("lang")?.trim().toLowerCase() === "en" ? "en" : "vi";
}

/** Same-origin `path` in the given locale. Vietnamese is the default and carries no parameter. */
export function localizedPath(path: string, locale: SiteLocale): string {
  const [beforeHash = "", hash] = path.split("#", 2);
  const [pathname = "", query = ""] = beforeHash.split("?", 2);
  const params = new URLSearchParams(query);
  params.delete("lang");
  if (locale === "en") params.set("lang", "en");
  const search = params.toString();
  return `${pathname}${search ? `?${search}` : ""}${hash ? `#${hash}` : ""}`;
}
