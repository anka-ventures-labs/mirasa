/** What every signed-in page under `/account` starts with. */
import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { resolveAuthSessionFromHeaders, type AuthSession } from "@/app/api/account/_lib/session";
import { getCopy } from "@/lib/listings/copy";
import { localizedPath } from "@/lib/site/locale";
import type { Locale } from "@/lib/listings/schema";

/** The session, or a redirect to sign-in that comes back to `path`. */
export async function requireSession(path: string, locale: Locale): Promise<AuthSession> {
  const session = await resolveAuthSessionFromHeaders(await headers());
  if (!session) redirect(`/signin?next=${encodeURIComponent(localizedPath(path, locale))}${locale === "en" ? "&lang=en" : ""}`);
  return session;
}

/** A generic title: what the page is about must not reach browser history or tab sync. */
export function privateMetadata(title: string, locale: Locale): Metadata {
  return { title: `${title} | ${getCopy(locale).common.brand}`, robots: { index: false, follow: false }, referrer: "no-referrer" };
}
