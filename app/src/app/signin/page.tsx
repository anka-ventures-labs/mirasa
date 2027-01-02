import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import Link from "next/link";
import { AccountShell } from "@/components/account/AccountShell";
import { SignInCard } from "@/components/account/SignInCard";
import { atumIdAvailability } from "@/lib/atum/config";
import { COOKIES } from "@/lib/atum/http";
import { isPilotOwnerOnlyMode } from "@/lib/auth/email-canonical";
import { isGoogleOAuthEnabled } from "@/lib/auth/better-auth";
import { getListingPageConfig } from "@/lib/listings/config";
import { getCopy, resolveLocale, type CopyDictionary } from "@/lib/listings/copy";
import { localizedPath } from "@/lib/site/locale";
import type { Locale } from "@/lib/listings/schema";
import { resolveAuthUserFromHeaders } from "@/app/api/account/_lib/session";
import { signupConsentNotice } from "@/app/api/account/_lib/consent";
import {
  normalizeReferralCode,
  readFirstTouch,
  safeNextPath,
} from "@/app/api/referral/_lib/first-touch";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Says why the visitor is signing in, based on where they came from. */
function signinSubtitle(next: string, googleEnabled: boolean, S: CopyDictionary["auth_account"]["signin"]): string {
  if (/^\/(create|intake)([/?#]|$)/.test(next)) return S.context_create_subtitle;
  if (next.startsWith("/p/")) return S.context_mira_subtitle;
  // The default line offers Google, so it is only true when Google sign-in is on.
  return googleEnabled ? S.subtitle : S.email_code_explainer;
}

export async function generateMetadata({ searchParams }: { searchParams: SearchParams }): Promise<Metadata> {
  const locale = resolveLocale((await searchParams).lang);
  const copy = getCopy(locale);
  return {
    title: copy.auth_account.signin.title,
    description: copy.auth_account.signin.subtitle,
    robots: { index: false, follow: false },
  };
}

/**
 * `/signin` (B2). `?next=` is a same-origin path (default `/account`), `?ref=` a
 * referral code to capture as first touch, `?complete=1` the Google return, and
 * `?atum_connect=1` someone who came from Atum and already has a Mirasa account.
 * A visitor who already holds a verified session goes straight to completion.
 */
export default async function SignInPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams;
  const locale = resolveLocale(sp.lang);
  const copy = getCopy(locale);
  const next = safeNextPath(first(sp.next)) ?? "/account";
  const user = await resolveAuthUserFromHeaders(await headers());
  const jar = await cookies();
  const firstTouch = readFirstTouch(jar);
  const atum = atumIdAvailability(jar.get(COOKIES.founder)?.value);
  const config = getListingPageConfig();
  const googleEnabled = isGoogleOAuthEnabled();
  const subtitle = signinSubtitle(next, googleEnabled, copy.auth_account.signin);

  const localeHref = (target: Locale) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(sp)) {
      const v = first(value);
      if (v !== undefined && key !== "lang" && key !== "complete" && key !== "error") params.set(key, v);
    }
    if (target === "en") params.set("lang", "en");
    const query = params.toString();
    return `/signin${query ? `?${query}` : ""}`;
  };

  return (
    <AccountShell
      locale={locale}
      localeHref={localeHref}
    >
      {next !== "/account" ? (
        <div className="mx-auto mb-4 w-full max-w-[440px]">
          <Link
            href={next}
            className="text-link gap-1.5"
          >
            <svg aria-hidden viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="m15 5-7 7 7 7" />
            </svg>
            {copy.common.back}
          </Link>
        </div>
      ) : null}
      <SignInCard
        locale={locale}
        next={next}
        googleEnabled={googleEnabled}
        subtitle={subtitle}
        inviteOnly={isPilotOwnerOnlyMode()}
        legal={{ privacy: localizedPath("/privacy", locale), terms: localizedPath("/terms", locale) }}
        atum={{
          ...atum,
          connect: atum.enabled && first(sp.atum_connect) === "1" && jar.has(COOKIES.link),
          copy: copy.auth_account.atum,
        }}
        turnstileSiteKey={config.turnstileSiteKey}
        turnstileAction={process.env.TURNSTILE_EXPECTED_ACTION?.trim() || "email_otp_send"}
        alreadySignedIn={Boolean(user?.emailVerified)}
        boundReferralCode={firstTouch?.code ?? null}
        captureReferralCode={firstTouch ? null : normalizeReferralCode(first(sp.ref))}
        providerError={first(sp.error) !== undefined}
        copy={{
          signin: copy.auth_account.signin,
          common: {
            loading: copy.common.loading,
            unknown_error: copy.common.unknown_error,
            network_error: copy.common.network_error,
            rate_limited: copy.common.rate_limited,
            retry: copy.common.retry,
          },
          consentNotice: signupConsentNotice(locale),
          turnstileLoading: copy.listing.lead_form.turnstile_loading,
        }}
      />
    </AccountShell>
  );
}
