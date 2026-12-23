"use client";

/**
 * Account dashboard (B2): live B1 balances, the account's own properties and
 * recent leads (migration 012), the referral link and its `COUNT(*)` summary, and
 * the entry to create a 3D tour. Reads `GET /api/account/summary`;
 * a verified session whose account is not completed yet runs the idempotent
 * verified-session bridge first. Every visible string comes from locked copy.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  completeAccountSignup,
  getAccountSession,
  type AccountSession,
  type AccountSummary,
} from "@/lib/listings/client-api";
import type { CopyDictionary } from "@/lib/listings/copy";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";
import { fetchJobs, type IntakeJob } from "@/components/intake/intake-client";
import { signOut } from "@/components/site/use-account-session";
import { OwnerTasks, TourRequests } from "./OwnerTasks";
import { readSeenLeads } from "./seen-leads";
import { OwnerDashboard, type OwnerDashboardCopy } from "./OwnerDashboard";

type AccountCopy = CopyDictionary["auth_account"]["account"];
type CreditsCopy = CopyDictionary["auth_account"]["credits"];
type ReferralCopy = CopyDictionary["auth_account"]["referral"];
type CommonCopy = CopyDictionary["common"];

export type AccountDashboardProps = {
  locale: Locale;
  createHref: string;
  listingHref: string | null;
  copy: {
    account: AccountCopy;
    credits: CreditsCopy;
    referral: ReferralCopy;
    common: Pick<CommonCopy, "loading" | "unknown_error" | "retry">;
    createCta: string;
    createBody: string;
    listingCta: string;
    owner: Pick<OwnerDashboardCopy, "dashboard" | "intents" | "priceSuffixMonthly" | "copied" | "origin">;
    jobStates: CopyDictionary["intake"]["job_states"];
  };
};

type Load =
  | { state: "loading" }
  | { state: "ready"; summary: AccountSummary }
  | { state: "error" }
  | { state: "signed_out" };

export function AccountDashboard({ locale, createHref, listingHref, copy }: AccountDashboardProps) {
  const [load, setLoad] = useState<Load>({ state: "loading" });

  const refresh = useCallback(async () => {
    setLoad({ state: "loading" });
    let session: AccountSession = await getAccountSession();
    if (session.kind === "needs_completion") {
      const done = await completeAccountSignup(locale);
      if (done.kind === "completed") session = await getAccountSession();
    }
    if (session.kind === "signed_in") setLoad({ state: "ready", summary: session.summary });
    else if (session.kind === "signed_out") setLoad({ state: "signed_out" });
    else setLoad({ state: "error" });
  }, [locale]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (load.state === "signed_out") {
      window.location.replace(`/signin?next=${encodeURIComponent("/account")}${locale === "en" ? "&lang=en" : ""}`);
    }
  }, [load.state, locale]);

  const A = copy.account;

  return (
    <div className="mx-auto w-full max-w-4xl">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="font-display text-[30px] leading-tight font-semibold sm:text-[36px]">{A.page_title}</h1>
        <button
          type="button"
          onClick={() => void signOut(locale === "en" ? "/?lang=en" : "/")}
          className="btn btn-secondary"
          data-testid="account-signout"
        >
          {A.sign_out_cta}
        </button>
      </div>

      {load.state === "loading" || load.state === "signed_out" ? (
        <div className="mt-8 space-y-4" role="status" aria-live="polite">
          <span className="sr-only">{copy.common.loading}</span>
          {[0, 1].map((i) => (
            <div key={i} aria-hidden className="h-32 animate-pulse rounded-xl bg-paper-3" />
          ))}
        </div>
      ) : load.state === "error" ? (
        <div className="mt-8 rounded-xl border border-warn/30 bg-warn/5 p-6" role="alert">
          <p className="text-sm text-ink">{copy.common.unknown_error}</p>
          <button
            type="button"
            onClick={() => void refresh()}
            className="btn btn-primary mt-4"
          >
            {copy.common.retry}
          </button>
        </div>
      ) : (
        <Ready summary={load.summary} locale={locale} copy={copy} createHref={createHref} listingHref={listingHref} />
      )}
    </div>
  );
}

function Ready({
  summary,
  locale,
  copy,
  createHref,
  listingHref,
}: {
  summary: AccountSummary;
  locale: Locale;
  copy: AccountDashboardProps["copy"];
  createHref: string;
  listingHref: string | null;
}) {
  const A = copy.account;
  const tour = summary.balances.tour_credit;
  const chat = summary.chat;
  const d = copy.owner.dashboard;
  const [jobs, setJobs] = useState<IntakeJob[]>([]);
  const [seen, setSeen] = useState<string[]>([]);

  useEffect(() => {
    setSeen(readSeenLeads());
    void fetchJobs().then((res) => {
      if (res.kind === "ok") setJobs(res.data);
      // A failed read must not look like "no requests"; the sections simply stay absent.
      else console.warn("[account] tour requests unavailable");
    });
  }, []);

  return (
    <>
      {summary.grant_status === "duplicate_identity" ? (
        <p className="mt-6 rounded-xl bg-paper-3 px-4 py-3 text-[15px] leading-relaxed text-ink-2" role="note" data-testid="account-duplicate">
          {A.duplicate_identity_notice}
        </p>
      ) : null}

      <OwnerTasks listings={summary.owned_listings} leads={summary.recent_leads} jobs={jobs} seenLeads={seen} locale={locale} d={d} />

      <OwnerDashboard
        summary={summary}
        locale={locale}
        createHref={createHref}
        listingHref={listingHref}
        copy={{ ...copy.owner, createCta: copy.createCta, createBody: copy.createBody, listingCta: copy.listingCta }}
      />

      <TourRequests jobs={jobs} locale={locale} d={d} jobStates={copy.jobStates} />

      <p className="mt-12 flex flex-wrap gap-x-6 gap-y-1 border-y border-line py-4 text-[15px] text-ink-2 tabular-nums">
        <span data-testid="account-tour-credits">
          <strong className="text-ink">{interpolate(d.credits_inline_tour, { count: tour.available })}</strong>
        </span>
        {tour.reserved > 0 ? <span>{interpolate(d.credits_inline_reserved, { count: tour.reserved })}</span> : null}
        {tour.consumed > 0 ? <span data-testid="account-tour-credits-consumed">{interpolate(copy.credits.consumed_label, { count: tour.consumed })}</span> : null}
        <span data-testid="account-chat-messages">
          <strong className="text-ink">{interpolate(d.credits_inline_mira, { count: chat.available })}</strong>
        </span>
      </p>

      {summary.referral.code && summary.referral.invite_url ? (
        <ReferralCard referral={summary.referral} copy={copy.referral} />
      ) : null}
    </>
  );
}

function ReferralCard({ referral, copy }: { referral: AccountSummary["referral"]; copy: ReferralCopy }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const linkRef = useRef<HTMLInputElement>(null);
  const url = referral.invite_url ?? "";

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const copyLink = async () => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(url);
      ok = true;
    } catch {
      // Older WebViews: select the field so a long-press copy works.
      linkRef.current?.select();
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      }
    }
    if (!ok) return;
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2400);
  };

  return (
    <section className="mt-12 rounded-xl bg-paper-3 p-5 sm:p-6" aria-labelledby="acct-ref" data-testid="account-referral">
      <h2 id="acct-ref" className="font-display text-2xl font-semibold">{copy.card_title}</h2>
      <p className="mt-1.5 text-sm leading-relaxed text-ink-2">{copy.card_body}</p>

      <dl className="mt-5 grid gap-4 sm:grid-cols-[auto_1fr] sm:items-end">
        <div>
          <dt className="text-sm font-medium text-ink-3">{copy.code_label}</dt>
          <dd className="mt-1 font-mono text-[15px] font-semibold" data-testid="account-referral-code">{referral.code}</dd>
        </div>
        <div className="min-w-0">
          <dt>
            <label htmlFor="acct-ref-link" className="text-sm font-medium text-ink-3">{copy.link_label}</label>
          </dt>
          <dd className="mt-1 flex flex-wrap gap-2">
            <input
              ref={linkRef}
              id="acct-ref-link"
              readOnly
              value={url}
              onFocus={(e) => e.currentTarget.select()}
              className="field min-w-48 flex-1 font-mono"
              data-testid="account-referral-link"
            />
            <button
              type="button"
              onClick={() => void copyLink()}
              className="btn btn-primary shrink-0"
              data-testid="account-referral-copy"
            >
              {copy.copy_cta}
            </button>
          </dd>
        </div>
      </dl>

      <p
        role="status"
        aria-live="polite"
        className={`mt-2 h-5 text-xs font-semibold text-accent transition-opacity ${copied ? "opacity-100" : "opacity-0"}`}
      >
        {copied ? copy.copied_toast : ""}
      </p>

      <ul className="mt-2 flex flex-wrap gap-x-6 text-[15px] text-ink-2" data-testid="account-referral-stats">
        <li>{interpolate(copy.stats_rewarded, { count: referral.tour_credits_earned })}</li>
        <li>{interpolate(copy.stats_held_review, { count: referral.in_review_count })}</li>
      </ul>
      <p className="mt-3 text-sm leading-relaxed text-ink-3">{copy.cap_note}</p>
    </section>
  );
}
