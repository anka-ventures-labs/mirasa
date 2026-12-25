/**
 * `/intake/[draftId]` (§5.4, §8.4 Slice C5): the lister's checklist workspace.
 * Signed-out visitors go to `/signin?next=/intake/<id>`; ownership is enforced by
 * the C2 API, which the workspace calls from the browser.
 */
import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { AccountShell } from "@/components/account/AccountShell";
import { buildIntakeUiCopy, rightsNoticeDigest, rightsNoticeVersion } from "@/components/intake/copy-slices";
import { IntakeWorkspace } from "@/components/intake/IntakeWorkspace";
import { createHref, intakeHref, intakeSignInHref } from "@/components/intake/supply-cta";
import { getCopy, resolveLocale } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import { isValidUuid } from "@/lib/uploads/constants";
import { resolveAuthUserFromHeaders } from "@/app/api/account/_lib/session";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ draftId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const copy = getCopy(resolveLocale((await searchParams).lang));
  return {
    title: `${copy.intake.checklist.intro_title} | ${copy.common.brand}`,
    robots: { index: false, follow: false },
  };
}

export default async function IntakePage({ params, searchParams }: Props) {
  const [{ draftId: rawId }, sp, hdrs] = await Promise.all([params, searchParams, headers()]);
  if (!isValidUuid(rawId)) notFound();
  const draftId = rawId.toLowerCase();
  const locale = resolveLocale(sp.lang);
  const [user, digest] = await Promise.all([
    resolveAuthUserFromHeaders(hdrs),
    rightsNoticeDigest(locale),
  ]);
  if (!user?.emailVerified) redirect(intakeSignInHref(draftId, locale));

  return (
    <AccountShell
      locale={locale}
      localeHref={(target: Locale) => intakeHref(draftId, target)}
    >
      <IntakeWorkspace
        draftId={draftId}
        locale={locale}
        copy={buildIntakeUiCopy(locale)}
        rightsNotice={{ version: rightsNoticeVersion(locale), digest }}
        links={{
          signIn: intakeSignInHref(draftId, locale),
          account: locale === "en" ? "/account?lang=en" : "/account",
          create: createHref({ locale }),
        }}
      />
    </AccountShell>
  );
}
