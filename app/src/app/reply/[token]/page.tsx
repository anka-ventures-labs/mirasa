import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import { AccountShell } from "@/components/account/AccountShell";
import { getCopy } from "@/lib/listings/copy";
import { createPgQuestionStore } from "@/lib/questions/service";
import { LOCALE_HEADER, localizedPath } from "@/lib/site/locale";

export const dynamic = "force-dynamic";
/** The URL names a private question: never index it and never send it as a referrer. */
export async function generateMetadata(): Promise<Metadata> {
  const copy = getCopy((await headers()).get(LOCALE_HEADER) === "en" ? "en" : "vi");
  return { title: `${copy.owner_qa.page_title} | ${copy.common.brand}`, robots: { index: false, follow: false }, referrer: "no-referrer" };
}

interface ReplyPageProps {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * An emailed link to one question (OD-E6). The link is not a credential: a signed-out
 * visitor goes to sign-in before anything is looked up, and after that the database decides
 * from the session. Whoever may answer goes on to `/account/questions/<id>`. Unknown, expired
 * and somebody else's links all show the same page. Opening it changes nothing.
 */
export default async function OwnerReplyPage({ params, searchParams }: ReplyPageProps) {
  const [{ token }, sp] = await Promise.all([params, searchParams]);
  const requestHeaders = await headers();
  const path = `/reply/${encodeURIComponent(token)}`;
  const locale = requestHeaders.get(LOCALE_HEADER) === "en" ? "en" : "vi";
  const localeHref = (target: "vi" | "en") => `${path}?lang=${target}`;

  const session = await resolveAuthSessionFromHeaders(requestHeaders);
  if (!session) {
    redirect(`/signin?next=${encodeURIComponent(locale === "en" ? localeHref("en") : path)}${locale === "en" ? "&lang=en" : ""}`);
  }
  const view = await createPgQuestionStore().getReplyView(session.sessionToken, token);
  // Without a language in the link, open it in the language the question was asked in.
  if (view && view.status !== "spam") redirect(localizedPath(`/account/questions/${view.questionId}`, sp.lang === undefined ? view.locale : locale));

  const Q = getCopy(locale).owner_qa;
  return (
    <AccountShell locale={locale} localeHref={localeHref}>
      <div className="mx-auto max-w-xl py-6" data-testid="reply-expired">
        <h1 className="font-display text-3xl leading-tight font-semibold text-balance">{Q.expired_title}</h1>
        <p className="mt-3 text-[17px] leading-relaxed text-ink-2">{Q.expired_body}</p>
        <a href={localizedPath("/account", locale)} className="btn btn-primary mt-6">{Q.all_questions_link}</a>
      </div>
    </AccountShell>
  );
}
