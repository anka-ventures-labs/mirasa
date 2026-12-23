"use client";

/**
 * Signed-in `/create` island: opens (or resumes) the account's single open draft
 * through `POST /api/intake/draft`, then routes to `/intake/<draftId>`; lists the
 * account's submitted jobs (`GET /api/intake/jobs`) with their locked state labels.
 */
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { completeAccountSignup, getAccountSession } from "@/lib/listings/client-api";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";
import type { TourJobStatus } from "@/lib/intake/schema";
import { createOrOpenDraft, fetchJobs, type IntakeJob } from "./intake-client";
import type { CreateLandingCopy } from "./copy-slices";
import { intakeHref } from "./supply-cta";
import { Spinner } from "./ui";

type Jobs = { state: "loading" } | { state: "ready"; jobs: IntakeJob[] } | { state: "error" };

export function CreateStartPanel({
  locale,
  copy,
  accountHref,
  signInHref,
}: {
  locale: Locale;
  copy: CreateLandingCopy;
  accountHref: string;
  signInHref: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Jobs>({ state: "loading" });
  const [credits, setCredits] = useState<number | null>(null);

  const loadJobs = useCallback(async () => {
    setJobs({ state: "loading" });
    const res = await fetchJobs();
    setJobs(res.kind === "ok" ? { state: "ready", jobs: res.data } : { state: "error" });
  }, []);

  useEffect(() => {
    void loadJobs();
    void getAccountSession().then((s) => {
      if (s.kind === "signed_in") setCredits(s.summary.balances.tour_credit.available);
    });
  }, [loadJobs]);

  const start = async () => {
    setBusy(true);
    setError(null);
    let res = await createOrOpenDraft();
    if (res.kind === "not_verified" || res.kind === "unauthenticated") {
      // A verified session whose account is still pending: run the idempotent bridge once.
      const done = await completeAccountSignup(locale);
      if (done.kind === "completed") res = await createOrOpenDraft();
      else if (done.kind === "unauthenticated") {
        window.location.assign(signInHref);
        return;
      }
    }
    if (res.kind === "ok") {
      router.push(intakeHref(res.data.draft.id, locale));
      return;
    }
    setBusy(false);
    setError(res.kind === "network" ? copy.common.network_error : res.kind === "rate_limited" ? copy.common.rate_limited : copy.common.unknown_error);
  };

  const nf = new Intl.NumberFormat(locale);
  const df = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : "vi-VN", { dateStyle: "medium" });

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <button
          type="button"
          onClick={() => void start()}
          disabled={busy}
          className="btn btn-primary w-full sm:w-auto"
          data-testid="create-start"
        >
          {busy ? <Spinner /> : null}
          {copy.landing.start_cta}
        </button>
        {credits !== null ? (
          <a
            href={accountHref}
            className="text-link"
            data-testid="create-credits"
          >
            {copy.account.tour_credits_label}: {interpolate(copy.account.tour_credits_available, { count: nf.format(credits) })}
          </a>
        ) : null}
      </div>
      {error ? (
        <p className="text-sm text-warn" role="alert">
          {error}
        </p>
      ) : null}

      <section aria-labelledby="create-jobs" className="border-t border-line pt-5" data-testid="create-jobs">
        <h2 id="create-jobs" className="font-semibold">{copy.account.my_listings_title}</h2>
        {jobs.state === "loading" ? (
          <div role="status" className="mt-3 h-12 animate-pulse rounded-xl bg-paper-2">
            <span className="sr-only">{copy.common.loading}</span>
          </div>
        ) : jobs.state === "error" ? (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-ink-2" role="alert">
            {copy.common.unknown_error}
            <button
              type="button"
              onClick={() => void loadJobs()}
              className="btn btn-secondary"
            >
              {copy.common.retry}
            </button>
          </div>
        ) : jobs.jobs.length === 0 ? (
          <p className="mt-2 text-sm leading-relaxed text-ink-2">{copy.account.my_listings_empty}</p>
        ) : (
          <ul className="mt-3 divide-y divide-line">
            {jobs.jobs.map((job) => (
              <li key={job.id} className="flex flex-col gap-1.5 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="create-job">
                <div className="min-w-0">
                  <JobStatusBadge status={job.status} label={copy.jobStates[job.status]} />
                  {job.status === "needs_info" && job.stateReason ? (
                    <p className="mt-1.5 text-sm leading-relaxed text-ink-2">“{job.stateReason}”</p>
                  ) : null}
                </div>
                {job.createdAt ? <time dateTime={job.createdAt} className="shrink-0 text-sm text-ink-3 tabular-nums">{df.format(new Date(job.createdAt))}</time> : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

const TONE: Record<TourJobStatus, string> = {
  submitted: "bg-accent/10 text-accent",
  accepted: "bg-accent/10 text-accent",
  in_progress: "bg-accent/15 text-accent",
  needs_info: "bg-warn/8 text-warn",
  review: "bg-accent/10 text-accent",
  published: "bg-ok/12 text-ok",
  rejected: "bg-paper-2 text-ink-2",
  cancelled: "bg-paper-2 text-ink-2",
};

export function JobStatusBadge({ status, label }: { status: TourJobStatus; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${TONE[status]}`} data-status={status}>
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {label}
    </span>
  );
}
