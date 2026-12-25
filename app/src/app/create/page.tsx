/**
 * `/create` (§5.4, §8.4 Slice C5): broker and landlord landing. Explains the offer,
 * keeps any `?ref=<code>` alive into signup (`/r/<code>?next=/create`), and for a
 * signed-in lister opens the intake draft and lists submitted jobs.
 */
import type { Metadata } from "next";
import { headers } from "next/headers";
import { AccountShell } from "@/components/account/AccountShell";
import { buildCreateLandingCopy } from "@/components/intake/copy-slices";
import { CreateLanding, type CreateSample } from "@/components/intake/CreateLanding";
import { createHref, createSignInHref, normalizeRefCode } from "@/components/intake/supply-cta";
import { getCopy, resolveLocale } from "@/lib/listings/copy";
import { getListingPageConfig } from "@/lib/listings/config";
import { loadFeaturedListing } from "@/lib/listings/loader";
import { buildListingView } from "@/lib/listings/view-model";
import { localizedPath } from "@/lib/site/locale";
import type { Locale } from "@/lib/listings/schema";
import { resolveAuthUserFromHeaders } from "@/app/api/account/_lib/session";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({ searchParams }: { searchParams: SearchParams }): Promise<Metadata> {
  const locale = resolveLocale((await searchParams).lang);
  const copy = getCopy(locale);
  return {
    title: `${copy.intake.landing.hero_title} | ${copy.common.brand}`,
    description: copy.intake.landing.hero_subtitle,
    alternates: { canonical: localizedPath("/create", locale), languages: { vi: "/create", en: "/create?lang=en" } },
  };
}

/** A photo of a home already on Mirasa, linking to what the owner will get. */
async function loadSample(locale: Locale): Promise<CreateSample | null> {
  try {
    const listing = await loadFeaturedListing();
    const photo = listing ? buildListingView(listing.dossier, locale, getListingPageConfig()).photos.find((p) => p.width >= p.height) : undefined;
    return listing && photo ? { href: localizedPath(`/p/${listing.dossier.slug}`, locale), src: photo.src, alt: photo.label, width: photo.width, height: photo.height } : null;
  } catch {
    return null;
  }
}

export default async function CreatePage({ searchParams }: { searchParams: SearchParams }) {
  const [sp, hdrs] = await Promise.all([searchParams, headers()]);
  const locale = resolveLocale(sp.lang);
  const ref = normalizeRefCode(sp.ref);
  const [user, sample] = await Promise.all([
    resolveAuthUserFromHeaders(hdrs),
    loadSample(locale),
  ]);
  const signedIn = Boolean(user?.emailVerified);

  return (
    <AccountShell
      locale={locale}
      localeHref={(target: Locale) => createHref({ ref, locale: target })}
    >
      <CreateLanding
        locale={locale}
        copy={buildCreateLandingCopy(locale)}
        signedIn={signedIn}
        signInHref={createSignInHref({ ref, locale })}
        sample={sample}
        accountHref={locale === "en" ? "/account?lang=en" : "/account"}
      />
    </AccountShell>
  );
}
