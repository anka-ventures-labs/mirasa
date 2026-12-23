"use client";

/**
 * Step 6 — summary, rights attestation and consent, then the direct submit that
 * reserves one tour credit (§5.4, §5.5). Works with the model switched off.
 */
import { useId, useState } from "react";
import { interpolate } from "@/lib/listings/interpolate";
import type { IntakeCardId, StepState } from "./intake-client";
import type { IntakeUiCopy } from "./copy-slices";
import { CheckIcon, IntakeCard, Spinner } from "./ui";

export type SubmitUiOutcome =
  | { kind: "submitted" }
  | { kind: "incomplete"; card: IntakeCardId | null }
  | { kind: "no_credit" }
  | { kind: "error"; message: string };

export function stepTitle(copy: IntakeUiCopy, id: IntakeCardId): string {
  const C = copy.intake.checklist;
  return {
    location: C.step_location,
    media: C.step_media,
    property: C.step_property,
    terms: C.step_terms,
    privacy: C.step_privacy,
    review: C.step_review,
  }[id];
}

export function ReviewSubmitCard({
  steps,
  percent,
  copy,
  locale,
  attested,
  onAttest,
  credits,
  onSubmit,
  onFocusCard,
  highlighted,
  disabled,
}: {
  steps: readonly StepState[];
  percent: number;
  copy: IntakeUiCopy;
  locale: string;
  attested: boolean;
  onAttest: (value: boolean) => Promise<boolean>;
  credits: number | null;
  onSubmit: () => Promise<SubmitUiOutcome>;
  onFocusCard: (id: IntakeCardId) => void;
  highlighted: boolean;
  disabled: boolean;
}) {
  const R = copy.intake.review_card;
  const checkboxId = useId();
  const [checked, setChecked] = useState(attested);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const nf = new Intl.NumberFormat(locale);

  const requiredMissing = steps.filter((s) => s.required && !s.done && s.id !== "review");
  const noCredit = credits !== null && credits < 1;
  const canSubmit = !disabled && !busy && checked && requiredMissing.length === 0 && !noCredit;

  const toggle = async (value: boolean) => {
    setChecked(value);
    setNotice(null);
    const ok = await onAttest(value);
    if (!ok) setNotice(copy.common.network_error);
  };

  const submit = async () => {
    if (!checked) {
      document.getElementById(checkboxId)?.focus();
      return;
    }
    if (requiredMissing.length) {
      onFocusCard(requiredMissing[0].id);
      return;
    }
    setBusy(true);
    setNotice(null);
    const outcome = await onSubmit();
    setBusy(false);
    if (outcome.kind === "incomplete") {
      if (outcome.card) onFocusCard(outcome.card);
    } else if (outcome.kind === "no_credit") {
      setNotice(R.no_credit_notice);
    } else if (outcome.kind === "error") {
      setNotice(outcome.message);
    }
  };

  return (
    <IntakeCard id="review" title={copy.intake.checklist.step_review} subtitle={R.title} highlighted={highlighted}>
      <div className="rounded-xl border border-line bg-paper/50 p-4">
        <div className="flex items-center justify-between gap-3 text-sm font-semibold">
          <span className="text-ink">{copy.intake.checklist.intro_title}</span>
          <span className="text-ink-2 tabular-nums">{nf.format(percent)}%</span>
        </div>
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-paper-2" role="progressbar" aria-label={copy.intake.checklist.intro_title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${percent}%` }} />
        </div>
        <ol className="mt-4 grid gap-1.5 sm:grid-cols-2">
          {steps.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                onClick={() => onFocusCard(s.id)}
                className="flex w-full min-w-0 items-center gap-2 min-h-11 rounded-lg px-1.5 py-1 text-left text-sm hover:bg-paper-2 focus-visible:outline-2 focus-visible:outline-accent"
                data-testid={`review-step-${s.id}`}
                data-done={s.done}
              >
                <span
                  aria-hidden
                  className={`grid size-5 shrink-0 place-items-center rounded-full ${
                    s.done ? "bg-ok text-paper" : s.required ? "border border-warn/60 bg-paper" : "border border-line-strong bg-paper"
                  }`}
                >
                  {s.done ? <CheckIcon className="size-3" /> : null}
                </span>
                <span className={`min-w-0 truncate ${s.done ? "text-ink-2" : s.required ? "font-semibold text-ink" : "text-ink-3"}`}>
                  {stepTitle(copy, s.id)}
                </span>
              </button>
            </li>
          ))}
        </ol>
      </div>

      <div className="mt-5 rounded-xl border border-line bg-paper p-4 sm:p-5">
        <h3 className="text-[15px] font-semibold text-ink">{R.rights_attestation_title}</h3>
        <p className="mt-1.5 text-sm leading-relaxed text-ink-2">{R.rights_attestation_body}</p>
        <p className="mt-3 text-xs leading-relaxed text-ink-3">{R.consent_retention_notice}</p>
        <label htmlFor={checkboxId} className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl bg-paper/60 p-3">
          <input
            id={checkboxId}
            type="checkbox"
            checked={checked}
            disabled={disabled}
            onChange={(e) => void toggle(e.target.checked)}
            className="mt-0.5 size-5 shrink-0 accent-[var(--color-accent)]"
            data-testid="review-attest"
          />
          <span className="text-sm leading-relaxed font-semibold text-ink">{R.attestation_checkbox}</span>
        </label>
      </div>

      <div className="mt-5 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 text-sm" data-testid="review-credits">
          <p className="text-sm font-semibold text-ink-3">{copy.account.tour_credits_label}</p>
          <p className="mt-0.5 font-semibold text-ink tabular-nums">
            {credits === null ? copy.common.loading : interpolate(copy.account.tour_credits_available, { count: nf.format(credits) })}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void submit()}
          aria-disabled={!canSubmit}
          disabled={disabled || busy}
          className={`btn min-h-12 ${canSubmit ? "btn-primary" : "bg-paper-2 text-ink-2"}`}
          data-testid="review-submit"
        >
          {busy ? <Spinner /> : null}
          {R.submit_cta}
        </button>
      </div>
      <p className="mt-3 text-xs leading-relaxed text-ink-3">{R.credit_hold_note}</p>
      {noCredit ? (
        <p className="mt-3 rounded-xl border border-warn/25 bg-warn/5 px-4 py-3 text-sm leading-relaxed text-warn" role="note" data-testid="review-no-credit">
          {R.no_credit_notice}
        </p>
      ) : null}
      {notice && !(noCredit && notice === R.no_credit_notice) ? (
        <p className="mt-3 text-sm text-warn" role="alert" data-testid="review-error">
          {notice}
        </p>
      ) : null}
    </IntakeCard>
  );
}
