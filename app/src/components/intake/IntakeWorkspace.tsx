"use client";

/**
 * `/intake/[draftId]` workspace (§5.4, §8.4 Slice C5).
 *
 * Desktop: the six checklist cards on the left, Mira on the right (sticky).
 * Mobile (390 px): two tabs, form and Mira. The cards are the source of truth and
 * work end to end with the model switched off; Mira only points at them.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { IntakeDraftPatch } from "@/lib/intake/schema";
import { completeAccountSignup, getAccountSession } from "@/lib/listings/client-api";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";
import type { MediaKind } from "@/lib/uploads/constants";
import { containsExactUnitToken } from "@/lib/intake/unit-token";
import {
  buildAttestationPatch,
  buildSubmitBody,
  completenessPercent,
  computeSteps,
  fetchDraft,
  fetchJobs,
  locationFormFromPayload,
  patchDraft,
  PRECISION_OPTIONS,
  propertyTermsFormFromPayload,
  stableSubmitKey,
  submitDraft,
  type ApiFailure,
  type IntakeCardId,
  type IntakeDraftDetail,
  type PrecisionOption,
} from "./intake-client";
import type { IntakeUiCopy } from "./copy-slices";
import { IntakeMiraPanel } from "./IntakeMiraPanel";
import { LocationUnitCard } from "./LocationUnitCard";
import { MediaUploadCard } from "./MediaUploadCard";
import { PricingTermsCard } from "./PricingTermsCard";
import { PrivacyCard } from "./PrivacyCard";
import { ReviewSubmitCard, type SubmitUiOutcome } from "./ReviewSubmitCard";
import { cardDomId, type SaveOutcome } from "./ui";

type Load = { state: "loading" } | { state: "ready"; detail: IntakeDraftDetail } | { state: "error" };
type Tab = "form" | "mira";

export type IntakeWorkspaceProps = {
  draftId: string;
  locale: Locale;
  copy: IntakeUiCopy;
  rightsNotice: { version: string; digest: string };
  links: { signIn: string; account: string; create: string };
};

function missingToCard(missing: readonly string[]): IntakeCardId | null {
  if (missing.some((m) => m.startsWith("site."))) return "location";
  if (missing.includes("media.photo")) return "media";
  if (missing.includes("attestation.rights_attested")) return "review";
  return null;
}

export function IntakeWorkspace({ draftId, locale, copy, rightsNotice, links }: IntakeWorkspaceProps) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [tab, setTab] = useState<Tab>("form");
  const [highlight, setHighlight] = useState<IntakeCardId | null>(null);
  const [guideFocus, setGuideFocus] = useState<MediaKind | null>(null);
  const [credits, setCredits] = useState<number | null>(null);
  const [chatRemaining, setChatRemaining] = useState<number | null>(null);
  const [submittedStatus, setSubmittedStatus] = useState<string | null>(null);
  const [stateReason, setStateReason] = useState<string | null>(null);
  const unitRef = useRef("");
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const formTabRef = useRef<HTMLButtonElement>(null);
  const miraTabRef = useRef<HTMLButtonElement>(null);

  const failureMessage = useCallback(
    (f: ApiFailure): string =>
      f.kind === "network" ? copy.common.network_error : f.kind === "rate_limited" ? copy.common.rate_limited : copy.common.unknown_error,
    [copy.common],
  );

  const goSignIn = useCallback(() => window.location.replace(links.signIn), [links.signIn]);

  const refresh = useCallback(async () => {
    const res = await fetchDraft(draftId);
    if (res.kind === "ok") {
      unitRef.current = res.data.draft.payload.site?.unit ?? "";
      setLoad({ state: "ready", detail: res.data });
      if (res.data.draft.status === "submitted") {
        setSubmittedStatus((s) => s ?? "submitted");
        // The draft only says "submitted"; its job carries the real progress and any request for more.
        const jobs = await fetchJobs();
        const job = jobs.kind === "ok" ? jobs.data.find((j) => j.draftId === draftId) : undefined;
        if (job) {
          setSubmittedStatus(job.status);
          setStateReason(job.stateReason);
        }
      }
    } else if (res.kind === "unauthenticated") {
      goSignIn();
    } else {
      setLoad((l) => (l.state === "ready" ? l : { state: "error" }));
    }
  }, [draftId, goSignIn]);

  const refreshAccount = useCallback(async () => {
    let session = await getAccountSession();
    if (session.kind === "needs_completion") {
      const done = await completeAccountSignup(locale);
      if (done.kind === "completed") session = await getAccountSession();
    }
    if (session.kind === "signed_in") {
      setCredits(session.summary.balances.tour_credit.available);
      setChatRemaining(session.summary.chat.available);
    }
  }, [locale]);

  useEffect(() => {
    void refresh();
    void refreshAccount();
  }, [refresh, refreshAccount]);

  /** Serialised: autosaves and submit never race each other. */
  const enqueue = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.current.then(fn, fn);
    chain.current = next.catch(() => undefined);
    return next;
  }, []);

  const save = useCallback(
    (patch: IntakeDraftPatch): Promise<SaveOutcome> =>
      enqueue(async () => {
        const res = await patchDraft(draftId, patch);
        if (res.kind === "ok") {
          setLoad({ state: "ready", detail: res.data });
          return { ok: true } as const;
        }
        if (res.kind === "unauthenticated") goSignIn();
        if (res.kind === "error" && res.code === "draft_not_open") void refresh();
        return { ok: false, message: failureMessage(res) } as const;
      }),
    [draftId, enqueue, failureMessage, goSignIn, refresh],
  );

  const focusCard = useCallback((id: IntakeCardId) => {
    setTab("form");
    setHighlight(id);
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlight(null), 2600);
    requestAnimationFrame(() => {
      const el = document.getElementById(cardDomId(id));
      if (!el) return;
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
      document.getElementById(`${cardDomId(id)}-title`)?.focus({ preventScroll: true });
    });
  }, []);

  useEffect(
    () => () => {
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
    },
    [],
  );

  const onAttest = useCallback(
    async (value: boolean) => {
      const outcome = await save(buildAttestationPatch({ attested: value, noticeVersion: rightsNotice.version, noticeDigest: rightsNotice.digest }));
      return outcome.ok;
    },
    [rightsNotice, save],
  );

  const onSubmit = useCallback(
    (): Promise<SubmitUiOutcome> =>
      enqueue(async () => {
        let storage: Storage | null = null;
        try {
          storage = window.sessionStorage;
        } catch {
          storage = null;
        }
        const body = buildSubmitBody({
          idempotencyKey: stableSubmitKey(draftId, storage),
          rightsNoticeVersion: rightsNotice.version,
          rightsNoticeDigest: rightsNotice.digest,
        });
        const res = await submitDraft(draftId, body);
        if (res.kind === "ok") {
          setSubmittedStatus(res.data.job.status);
          setCredits(res.data.availableCredits);
          void refresh();
          requestAnimationFrame(() => window.scrollTo({ top: 0 }));
          return { kind: "submitted" } as const;
        }
        if (res.kind === "unauthenticated") {
          goSignIn();
          return { kind: "error", message: copy.common.unknown_error } as const;
        }
        if (res.kind === "error") {
          if (res.code === "checklist_incomplete") {
            const missing = Array.isArray(res.details?.missing) ? (res.details.missing as string[]) : [];
            void refresh();
            return { kind: "incomplete", card: missingToCard(missing) } as const;
          }
          if (res.code === "insufficient_credits") {
            setCredits(0);
            return { kind: "no_credit" } as const;
          }
          if (res.code === "active_job_exists") {
            return { kind: "error", message: copy.intake.submit.active_job_error } as const;
          }
          if (res.code === "draft_not_open") {
            void refresh();
            return { kind: "error", message: copy.intake.job_states.submitted } as const;
          }
        }
        return { kind: "error", message: failureMessage(res) } as const;
      }),
    [copy, draftId, enqueue, failureMessage, goSignIn, refresh, rightsNotice],
  );

  const detail = load.state === "ready" ? load.detail : null;
  const steps = useMemo(() => (detail ? computeSteps(detail.draft.payload, detail.checklist) : []), [detail]);
  const percent = completenessPercent(steps);

  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const next: Tab = e.key === "Home" ? "form" : e.key === "End" ? "mira" : tab === "form" ? "mira" : "form";
    setTab(next);
    (next === "form" ? formTabRef : miraTabRef).current?.focus();
  };

  if (load.state === "loading") {
    return (
      <div className="mx-auto w-full max-w-[75rem]" role="status" aria-live="polite">
        <span className="sr-only">{copy.common.loading}</span>
        <div aria-hidden className="h-8 w-2/3 max-w-md animate-pulse rounded-xl bg-paper-2" />
        <div aria-hidden className="mt-3 h-4 w-full max-w-xl animate-pulse rounded bg-paper-2" />
        <div className="mt-8 grid gap-4 lg:grid-cols-[minmax(0,1fr)_23rem]">
          <div aria-hidden className="h-96 animate-pulse rounded-xl border border-line bg-paper" />
          <div aria-hidden className="hidden h-96 animate-pulse rounded-xl border border-line bg-paper lg:block" />
        </div>
      </div>
    );
  }

  if (load.state === "error" || !detail) {
    return (
      <div className="mx-auto max-w-xl rounded-xl border border-warn/30 bg-warn/5 p-6" role="alert" data-testid="intake-error">
        <p className="text-sm text-ink">{copy.common.unknown_error}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => {
              setLoad({ state: "loading" });
              void refresh();
            }}
            className="btn btn-primary"
          >
            {copy.common.retry}
          </button>
          <a href={links.create} className="btn btn-secondary">
            {copy.common.back}
          </a>
        </div>
      </div>
    );
  }

  const locked = detail.draft.status !== "open";
  const payload = detail.draft.payload;
  const site = payload.site ?? {};
  const addressHasUnit = Boolean(site.unit) && (containsExactUnitToken(site.address, site.unit) || containsExactUnitToken(site.building, site.unit));
  const precision = (PRECISION_OPTIONS as readonly string[]).includes(payload.publication?.unit_precision ?? "")
    ? (payload.publication!.unit_precision as PrecisionOption)
    : "floor_band";
  const jobStates = copy.intake.job_states as Record<string, string>;

  // A submitted draft cannot be edited, so its status replaces the form.
  if (submittedStatus || locked) {
    return (
      <div className="mx-auto max-w-2xl" data-testid="intake-workspace">
        <section className={`border-l-[3px] py-1 pl-5 sm:pl-6 ${submittedStatus === "needs_info" ? "border-warn" : "border-ok"}`} aria-live="polite" data-testid="intake-submitted">
          <div className="flex items-start gap-4">
            <div className="min-w-0">
              <h1 className="font-display text-[26px] leading-tight font-semibold text-ink">
                {jobStates[submittedStatus ?? "submitted"] ?? copy.intake.job_states.submitted}
              </h1>
              {submittedStatus === "needs_info" && stateReason ? <p className="mt-3 text-[17px] leading-relaxed">{stateReason}</p> : null}
              {["submitted", "accepted", "in_progress", "review"].includes(submittedStatus ?? "submitted") ? (
                <>
                  <p className="mt-3 leading-relaxed text-ink-2">{copy.intake.landing.turnaround_note}</p>
                  <p className="mt-1 leading-relaxed text-ink-2">{copy.intake.review_card.credit_hold_note}</p>
                </>
              ) : null}
              <div className="mt-5 flex flex-wrap gap-2">
                {submittedStatus === "needs_info" ? (
                  // Sent drafts have no reopen API yet, so extra details go to the team by email.
                  <a href={`mailto:${copy.supportEmail}?subject=${encodeURIComponent(`${copy.common.brand} ${draftId.slice(0, 8)}`)}`} className="btn btn-primary">{copy.intake.job_states.needs_info_reply_cta}</a>
                ) : null}
                <a href={links.account} className={`btn ${submittedStatus === "needs_info" ? "btn-secondary" : "btn-primary"}`}>{copy.account.page_title}</a>
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div
      className="mx-auto w-full max-w-[75rem]"
      data-testid="intake-workspace"
      onKeyDown={(e) => {
        if (e.key === "Escape" && highlight) setHighlight(null);
      }}
    >
      <header className="mb-6 sm:mb-8">
        <h1 className="font-display text-[30px] leading-[1.1] font-semibold text-ink sm:text-[38px]">{copy.intake.checklist.intro_title}</h1>
        <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-ink-2">{copy.intake.checklist.intro_body}</p>
        <div className="mt-5 flex max-w-xl items-center gap-3">
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-paper-2" role="progressbar" aria-label={copy.intake.checklist.intro_title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${percent}%` }} />
          </div>
          <span className="text-sm font-semibold text-ink-2 tabular-nums" data-testid="intake-percent">
            {percent}%
          </span>
          {credits !== null ? (
            <span className="hidden text-sm text-ink-2 sm:inline">
              {copy.account.tour_credits_label}: {interpolate(copy.account.tour_credits_available, { count: credits })}
            </span>
          ) : null}
        </div>
      </header>

      <div role="tablist" aria-label={copy.intake.checklist.intro_title} className="sticky top-0 z-20 -mx-4 mb-5 flex gap-1 border-b border-line bg-paper/95 px-4 py-2 backdrop-blur lg:hidden" onKeyDown={onTabKey}>
        {(
          [
            ["form", copy.intake.checklist.intro_title, formTabRef],
            ["mira", copy.mira.drawer_title, miraTabRef],
          ] as const
        ).map(([id, label, ref]) => (
          <button
            key={id}
            ref={ref}
            type="button"
            role="tab"
            id={`intake-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`intake-panel-${id}`}
            tabIndex={tab === id ? 0 : -1}
            onClick={() => setTab(id)}
            className={`min-w-0 flex-1 min-h-11 truncate rounded-[10px] px-3 py-2 text-[15px] font-semibold transition focus-visible:outline-2 focus-visible:outline-accent ${
              tab === id ? "bg-ink text-paper" : "text-ink-2 hover:bg-paper-2"
            }`}
            data-testid={`intake-tab-${id}`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_23rem] lg:gap-8">
        <div
          id="intake-panel-form"
          role="tabpanel"
          aria-labelledby="intake-tab-form"
          className={`min-w-0 space-y-5 ${tab === "form" ? "" : "hidden lg:block"}`}
        >
          <LocationUnitCard
            initial={locationFormFromPayload(payload)}
            copy={copy}
            save={save}
            onUnitChange={(u) => {
              unitRef.current = u;
            }}
            addressHasUnit={addressHasUnit}
            missing={detail.checklist.missingLocationFields}
            highlighted={highlight === "location"}
            disabled={false}
          />
          <MediaUploadCard
            draftId={draftId}
            assets={detail.assets}
            totalBytes={detail.draft.totalBytes}
            copy={copy}
            locale={locale}
            onUploaded={() => void refresh()}
            highlighted={highlight === "media"}
            guideFocus={guideFocus}
            disabled={false}
          />
          <PricingTermsCard
            initial={propertyTermsFormFromPayload(payload)}
            copy={copy}
            locale={locale}
            save={save}
            highlighted={highlight === "property" || highlight === "terms" ? highlight : null}
            disabled={false}
          />
          <PrivacyCard initial={precision} copy={copy} save={save} highlighted={highlight === "privacy"} disabled={false} />
          <ReviewSubmitCard
            steps={steps}
            percent={percent}
            copy={copy}
            locale={locale}
            attested={payload.attestation?.rights_attested === true}
            onAttest={onAttest}
            credits={credits}
            onSubmit={onSubmit}
            onFocusCard={focusCard}
            highlighted={highlight === "review"}
            disabled={false}
          />
        </div>

        <aside
          id="intake-panel-mira"
          role="tabpanel"
          aria-labelledby="intake-tab-mira"
          className={`min-w-0 lg:sticky lg:top-6 lg:self-start ${tab === "mira" ? "" : "hidden lg:block"}`}
          onKeyDown={(e) => {
            if (e.key === "Escape" && tab === "mira") {
              setTab("form");
              formTabRef.current?.focus();
            }
          }}
        >
          <IntakeMiraPanel
            draftId={draftId}
            locale={locale}
            copy={copy}
            steps={steps}
            unitRef={unitRef}
            chatRemaining={chatRemaining}
            onChatRemaining={setChatRemaining}
            onRequestCard={focusCard}
            onGuide={(kind) => {
              setGuideFocus(kind);
              focusCard("media");
            }}
          />
        </aside>
      </div>
    </div>
  );
}
