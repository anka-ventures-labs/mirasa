import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import { AccountShell } from "@/components/account/AccountShell";
import { MarkLeadSeen } from "@/components/account/MarkLeadSeen";
import { formatDate } from "@/components/account/OwnerDashboard";
import { getCopy, resolveLocale } from "@/lib/listings/copy";
import { loadOwnerLead } from "@/lib/leads/service";
import type { Locale } from "@/lib/listings/schema";

export const dynamic = "force-dynamic";
type SearchParams = Promise<{ lang?: string }>;

/** Generic on purpose: the visitor's name must not reach browser history or tab sync. */
export async function generateMetadata({ searchParams }: { searchParams: SearchParams }): Promise<Metadata> {
  const copy = getCopy(resolveLocale((await searchParams).lang));
  return { title: `${copy.emails.owner_new_lead.heading} | ${copy.common.brand}`, robots: { index: false, follow: false } };
}

/** A Zalo account is a Vietnamese phone number; anything else (a nickname) has no link. */
function zaloHref(value: string): string | null {
  const digits = value.replace(/[\s.\-()+]/g, "").replace(/^84(?=\d{9}$)/, "0");
  return /^0\d{9}$/.test(digits) ? `https://zalo.me/${digits}` : null;
}

/** One lead, for whoever works its listing. PostgreSQL checks that from the session. */
export default async function OwnerLeadPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) notFound();
  const locale = resolveLocale((await searchParams).lang);
  const session = await resolveAuthSessionFromHeaders(await headers());
  if (!session) redirect(`/signin?next=${encodeURIComponent(`/account/leads/${id}?lang=${locale}`)}&lang=${locale}`);
  const lead = await loadOwnerLead(id, session.sessionToken);
  if (!lead) notFound();
  const copy = getCopy(locale);
  const form = copy.listing.lead_form;
  const d = copy.auth_account.dashboard;
  const suffix = locale === "en" ? "?lang=en" : "";
  const localeHref = (target: Locale) => `/account/leads/${id}${target === "en" ? "?lang=en" : ""}`;

  const ownZalo = lead.zalo ? zaloHref(lead.zalo) : null;
  const phoneZalo = lead.phone_e164 ? zaloHref(lead.phone_e164) : null;
  const rows: { label: string; value: string }[] = [];
  if (lead.phone_e164) rows.push({ label: form.phone_label, value: lead.phone_e164 });
  if (lead.email) rows.push({ label: form.email_label, value: lead.email });
  if (lead.zalo) rows.push({ label: form.zalo_label, value: lead.zalo });
  rows.push({ label: d.lead_consent_label, value: formatDate(new Date(lead.consented_at).toISOString(), locale, true) });

  return (
    <AccountShell
      locale={locale}
      localeHref={localeHref}
    >
      <div className="mx-auto w-full max-w-2xl break-words">
        <MarkLeadSeen id={id} />
        <Link href={`/account${suffix}`} className="text-link" data-testid="lead-back">{d.back_to_account}</Link>

        <h1 className="mt-4 font-display text-4xl leading-tight font-semibold" data-testid="lead-name">{lead.name}</h1>
        <p className="mt-2 text-[17px] text-ink-2">
          {lead.intent ? <span data-testid="lead-intent">{form[`intent_${lead.intent}`]}, </span> : null}
          {lead.title}
        </p>

        {lead.preferred_time || lead.message ? (
          <dl className="mt-6 space-y-4 rounded-xl bg-paper-3 p-5 sm:p-6">
            {lead.preferred_time ? (
              <div>
                <dt className="text-[15px] text-ink-2">{d.lead_preferred_time_label}</dt>
                <dd className="mt-0.5 text-lg font-semibold">{lead.preferred_time}</dd>
              </div>
            ) : null}
            {lead.message ? (
              <div>
                <dt className="text-[15px] text-ink-2">{d.lead_message_label}</dt>
                <dd className="mt-0.5 text-[17px] leading-relaxed whitespace-pre-wrap">{lead.message}</dd>
              </div>
            ) : null}
          </dl>
        ) : null}

        <div className="mt-6 flex flex-wrap gap-2.5" data-testid="lead-actions">
          {lead.phone_e164 ? <a href={`tel:${lead.phone_e164}`} className="btn btn-primary min-h-12 min-w-28">{d.lead_call_cta}</a> : null}
          {ownZalo ? (
            <a href={ownZalo} target="_blank" rel="noopener noreferrer" className="btn btn-secondary min-h-12">{d.lead_zalo_cta}</a>
          ) : phoneZalo ? (
            // The visitor gave a phone number but did not say it has Zalo.
            <a href={phoneZalo} target="_blank" rel="noopener noreferrer" className="btn btn-secondary min-h-12">{d.lead_try_zalo_cta}</a>
          ) : null}
          {lead.email ? <a href={`mailto:${lead.email}`} className={`btn min-h-12 ${lead.phone_e164 ? "btn-secondary" : "btn-primary"}`}>Email</a> : null}
        </div>

        <section className="mt-10" aria-labelledby="lead-contact">
          <h2 id="lead-contact" className="font-display text-2xl font-semibold">{d.lead_contact_title}</h2>
          <dl className="mt-3 divide-y divide-line border-y border-line">
            {rows.map((r) => (
              <div key={r.label} className="flex flex-wrap justify-between gap-x-6 py-3">
                <dt className="text-ink-2">{r.label}</dt>
                <dd className="font-semibold break-all">{r.value}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </AccountShell>
  );
}
