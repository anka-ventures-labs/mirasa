/** "Needs you" and 3D tour request sections of `/account`. Pure renders of loaded data. */
import { JobStatusBadge } from "@/components/intake/CreateStartPanel";
import type { IntakeJob } from "@/components/intake/intake-client";
import { intakeHref } from "@/components/intake/supply-cta";
import { questionsToAnswer } from "@/lib/account/listing-state";
import type { OwnedListingWire, RecentLeadWire } from "@/lib/listings/client-api";
import type { CopyDictionary } from "@/lib/listings/copy";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";
import { formatDate, manageHref, withLang } from "./OwnerDashboard";

type Dashboard = CopyDictionary["auth_account"]["dashboard"];
type JobStates = CopyDictionary["intake"]["job_states"];

/** States where the team is still working, so a finish estimate makes sense. */
const IN_PROGRESS = new Set(["submitted", "accepted", "in_progress", "review"]);

/** The promised turnaround is three working days; Saturday and Sunday do not count. */
export function addWorkingDays(from: Date, days: number): Date {
  const date = new Date(from);
  for (let left = days; left > 0; ) {
    date.setUTCDate(date.getUTCDate() + 1);
    // Weekday in Vietnam (UTC+7, no daylight saving).
    const weekday = new Date(date.getTime() + 7 * 3_600_000).getUTCDay();
    if (weekday !== 0 && weekday !== 6) left -= 1;
  }
  return date;
}

export function OwnerTasks({ listings, leads, jobs, seenLeads, locale, d }: {
  listings: OwnedListingWire[];
  leads: RecentLeadWire[];
  jobs: IntakeJob[];
  seenLeads: readonly string[];
  locale: Locale;
  d: Dashboard;
}) {
  const asked = listings.filter((l) => questionsToAnswer(l) > 0);
  const stuck = jobs.filter((j) => j.status === "needs_info");
  const unread = leads.filter((l) => !seenLeads.includes(l.id));
  if (!asked.length && !stuck.length && !unread.length) return null;
  return (
    <section aria-labelledby="acct-tasks" className="mt-8 rounded-xl bg-lamp/45 p-5 sm:p-6" data-testid="account-tasks">
      <h2 id="acct-tasks" className="font-display text-2xl font-semibold">{d.tasks_heading}</h2>
      <ul className="mt-2 divide-y divide-walnut/15">
        {asked.map((l) => (
          <li key={l.id} className="flex flex-wrap items-center justify-between gap-x-6 py-1.5" data-testid="task-questions">
            <p className="min-w-0 py-1.5 font-semibold">{interpolate(d.tasks_pending_questions, { count: l.open_question_count, title: l.title })}</p>
            <a href={`${manageHref(l.short_id, locale)}#questions`} className="text-link">{d.tasks_reply_cta}</a>
          </li>
        ))}
        {stuck.map((j) => (
          <li key={j.id} className="flex flex-wrap items-center justify-between gap-x-6 py-3" data-testid="task-needs-info">
            <div className="min-w-0">
              <p className="font-semibold">{d.tasks_needs_info}</p>
              {j.stateReason ? <p className="mt-0.5 text-[15px] text-ink-2">{j.stateReason}</p> : null}
            </div>
            <a href={intakeHref(j.draftId, locale)} className="text-link">{d.tasks_add_info_cta}</a>
          </li>
        ))}
        {unread.map((l) => (
          <li key={l.id} className="flex flex-wrap items-center justify-between gap-x-6 py-1.5" data-testid="task-lead">
            <p className="min-w-0 py-1.5"><span className="font-semibold">{d.leads_stat_label}: {l.name}</span> <span className="text-[15px] text-ink-2">{l.listing_title}</span></p>
            <a href={withLang(`/account/leads/${encodeURIComponent(l.id)}`, locale)} className="text-link">{d.lead_open_cta}</a>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function TourRequests({ jobs, locale, d, jobStates }: { jobs: IntakeJob[]; locale: Locale; d: Dashboard; jobStates: JobStates }) {
  if (!jobs.length) return null;
  return (
    <section aria-labelledby="acct-requests" className="mt-12" data-testid="account-requests">
      <h2 id="acct-requests" className="font-display text-2xl font-semibold">{d.requests_title}</h2>
      <p className="mt-1 text-ink-2">{d.requests_subtitle}</p>
      <ul className="mt-4 divide-y divide-line border-y border-line">
        {jobs.map((j) => {
          const sent = j.createdAt ? new Date(j.createdAt) : null;
          return (
            <li key={j.id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-4" data-testid="account-request">
              <JobStatusBadge status={j.status} label={jobStates[j.status]} />
              {sent ? (
                <p className="text-[15px] text-ink-2 tabular-nums">
                  {interpolate(d.requests_submitted_on, { date: formatDate(sent.toISOString(), locale, false) })}
                  {IN_PROGRESS.has(j.status) ? <span className="block">{interpolate(d.requests_expected_by, { date: formatDate(addWorkingDays(sent, 3).toISOString(), locale, false) })}</span> : null}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
