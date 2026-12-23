import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { z } from "zod";
import { AccountShell } from "@/components/account/AccountShell";
import { OwnerReplyForm } from "@/components/account/ReplyForm";
import { getManageCopy } from "@/lib/account/manage-copy";
import { fieldLabel, getCopy, resolveLocale } from "@/lib/listings/copy";
import { factOptionLabels } from "@/lib/listings/view-model";
import { getFieldDefinition, interpolateCopy } from "@/lib/mira/contracts";
import { createPgQuestionStore } from "@/lib/questions/service";
import { localizedPath } from "@/lib/site/locale";
import { privateMetadata, requireSession } from "../../_page";

export const dynamic = "force-dynamic";

type PageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ searchParams }: PageProps): Promise<Metadata> {
  const locale = resolveLocale((await searchParams).lang);
  return privateMetadata(getCopy(locale).owner_qa.page_title, locale);
}

/** One visitor question, for whoever works its listing. PostgreSQL checks that from the session. */
export default async function QuestionPage({ params, searchParams }: PageProps) {
  const [{ id }, sp] = await Promise.all([params, searchParams]);
  if (!z.string().uuid().safeParse(id).success) notFound();
  const locale = resolveLocale(sp.lang);
  const path = `/account/questions/${id}`;
  const session = await requireSession(path, locale);
  const view = await createPgQuestionStore().getOwnerQuestion(session.sessionToken, id);
  if (!view) notFound();

  const copy = getCopy(locale);
  const Q = copy.owner_qa;
  const M = getManageCopy(locale);
  const back = { href: localizedPath(`/account/listings/${view.listingShortId}`, locale), label: M.question_back };
  const fieldDef = view.fieldKey ? getFieldDefinition(view.fieldKey) : undefined;
  const topic = view.fieldKey ? fieldLabel(view.fieldKey, locale) : null;
  const labels = fieldDef ? factOptionLabels(fieldDef.key, locale) : null;
  const open = view.status === "open" || view.status === "sent";

  return (
    <AccountShell locale={locale} localeHref={(target) => localizedPath(path, target)}>
      {open ? (
        <OwnerReplyForm
          questionId={view.questionId}
          locale={locale}
          listingTitle={view.listingTitle}
          questionText={view.questionText}
          field={
            fieldDef && view.canPublish
              ? {
                  label: topic!,
                  kind: fieldDef.value_kind,
                  // An option without a locked label is not offered rather than shown as a raw key.
                  options: (fieldDef.enum_values ?? []).flatMap((value) => (labels?.[value] ? [{ value, label: labels[value] }] : [])),
                }
              : null
          }
          fieldLabel={topic}
          askerCountLabel={view.askerCount > 0 ? interpolateCopy(Q.asked_count, { count: view.askerCount }) : null}
          dossierVersion={view.dossierVersion}
          currentFactId={view.currentFactId}
          canPublish={view.canPublish}
          back={back}
          copy={Q}
          errors={{ unknown: copy.common.unknown_error, network: copy.common.network_error, rateLimited: copy.common.rate_limited }}
        />
      ) : (
        <div className="mx-auto max-w-xl" data-testid="question-closed">
          <h1 className="font-display text-3xl leading-tight font-semibold text-balance sm:text-4xl">{view.questionText}</h1>
          <p className="mt-2 text-ink-2">{view.listingTitle}</p>
          <div className="mt-6 rounded-xl bg-paper-3 p-5">
            {view.answerText ? (
              <>
                <h2 className="text-[15px] text-ink-2">{M.question_answered}</h2>
                <p className="mt-1.5 text-lg leading-relaxed whitespace-pre-line">{view.answerText}</p>
              </>
            ) : <p>{view.status === "dismissed" ? M.question_dismissed : Q.error_already_answered}</p>}
          </div>
          <a href={back.href} className="btn btn-primary mt-6">{back.label}</a>
        </div>
      )}
    </AccountShell>
  );
}
