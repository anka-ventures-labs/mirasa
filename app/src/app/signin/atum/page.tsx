import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { notFound } from "next/navigation";
import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import { signupConsentNotice } from "@/app/api/account/_lib/consent";
import { safeNextPath } from "@/app/api/referral/_lib/first-touch";
import { AccountShell } from "@/components/account/AccountShell";
import { AtumContinue } from "@/components/account/AtumContinue";
import { atumIdAvailability, FOUNDER_COOKIE } from "@/lib/atum/config";
import type { AtumMessage } from "@/lib/atum/step";
import { getCopy, resolveLocale } from "@/lib/listings/copy";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;
/** The only messages the callback puts in the address. */
const CALLBACK_ERRORS: readonly AtumMessage[] = ["cancelled", "expired", "unavailable"];

export async function generateMetadata({ searchParams }: { searchParams: SearchParams }): Promise<Metadata> {
  const copy = getCopy(resolveLocale((await searchParams).lang));
  return { title: copy.auth_account.signin.title, robots: { index: false, follow: false } };
}

/** `/signin/atum`: back from Atum (docs/ATUM_ID_LOGIN.md). 404 while the feature is closed. */
export default async function AtumSignInPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams;
  const { enabled, recoveryOnly } = atumIdAvailability((await cookies()).get(FOUNDER_COOKIE)?.value);
  if (!enabled && !recoveryOnly) notFound();
  const locale = resolveLocale(sp.lang);
  const recover = recoveryOnly || sp.recover === "1";
  return (
    <AccountShell locale={locale} localeHref={(target) => `/signin/atum${target === "en" ? "?lang=en" : ""}`}>
      <AtumContinue
        locale={locale}
        next={safeNextPath(sp.next) ?? "/account"}
        initialMessage={CALLBACK_ERRORS.find((code) => code === sp.error) ?? null}
        recover={recover}
        signedIn={(await resolveAuthSessionFromHeaders(await headers())) !== null}
        loginEnabled={enabled}
        consentNotice={signupConsentNotice(locale)}
        copy={getCopy(locale).auth_account.atum}
      />
    </AccountShell>
  );
}
