import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { AccountDashboard } from "@/components/account/AccountDashboard";
import { AccountShell } from "@/components/account/AccountShell";
import { AtumAccountCard } from "@/components/account/AtumAccountCard";
import { atumIdAvailability, FOUNDER_COOKIE } from "@/lib/atum/config";
import { accountStatus } from "@/lib/atum/store";
import { getListingPageConfig } from "@/lib/listings/config";
import { getCopy, resolveLocale } from "@/lib/listings/copy";
import { loadFeaturedListing } from "@/lib/listings/loader";
import type { Locale } from "@/lib/listings/schema";
import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Broker/landlord intake entry; the route lands in PR3 (§5.4). */
const CREATE_PATH = "/create";

export async function generateMetadata({ searchParams }: { searchParams: SearchParams }): Promise<Metadata> {
  const copy = getCopy(resolveLocale((await searchParams).lang));
  return {
    title: `${copy.auth_account.account.page_title} | ${copy.common.brand}`,
    robots: { index: false, follow: false },
  };
}

/**
 * `/account` (B2 + owner dashboard). Signed-out visitors are sent to
 * `/signin?next=/account`.
 */
export default async function AccountPage({ searchParams }: { searchParams: SearchParams }) {
  const [sp, hdrs] = await Promise.all([searchParams, headers()]);
  const locale = resolveLocale(sp.lang);
  const session = await resolveAuthSessionFromHeaders(hdrs);
  if (!session) {
    redirect(`/signin?next=${encodeURIComponent("/account")}${locale === "en" ? "&lang=en" : ""}`);
  }
  const copy = getCopy(locale);
  // A failed read hides the card instead of saying "not connected".
  const atum = atumIdAvailability((await cookies()).get(FOUNDER_COOKIE)?.value).enabled
    ? await accountStatus(session.sessionToken).catch(() => null)
    : null;
  // Shown in the empty "My properties" state.
  const sample = await loadFeaturedListing();
  const suffix = locale === "en" ? "?lang=en" : "";
  const localeHref = (target: Locale) => (target === "en" ? "/account?lang=en" : "/account");

  return (
    <AccountShell
      locale={locale}
      localeHref={localeHref}
    >
      <AccountDashboard
        locale={locale}
        createHref={`${CREATE_PATH}${suffix}`}
        listingHref={sample ? `/p/${sample.dossier.slug}${suffix}` : null}
        copy={{
          account: copy.auth_account.account,
          credits: copy.auth_account.credits,
          referral: copy.auth_account.referral,
          common: { loading: copy.common.loading, unknown_error: copy.common.unknown_error, retry: copy.common.retry },
          createCta: copy.listing.supply_cta.page_banner_cta,
          createBody: copy.intake.review_card.credit_hold_note,
          listingCta: copy.emails.asker_answer_notification.cta_label,
          jobStates: copy.intake.job_states,
          owner: {
            dashboard: copy.auth_account.dashboard,
            intents: {
              viewing: copy.listing.lead_form.intent_viewing,
              question: copy.listing.lead_form.intent_question,
              offer: copy.listing.lead_form.intent_offer,
            },
            copied: copy.common.copied,
            origin: getListingPageConfig().appOrigin,
            priceSuffixMonthly: copy.listing.hero.price_suffix_monthly,
          },
        }}
      />
      {atum ? <AtumAccountCard locale={locale} status={atum} copy={copy.auth_account.atum} /> : null}
    </AccountShell>
  );
}
