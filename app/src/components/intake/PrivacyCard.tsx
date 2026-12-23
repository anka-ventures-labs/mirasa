"use client";

/**
 * Step 5 — how precisely the unit is shown publicly (§5.4, T23). Brokers default to
 * `floor_band`; the server applies the same default to every new draft.
 */
import { useId, useRef, useState } from "react";
import type { IntakeDraftPatch } from "@/lib/intake/schema";
import { buildPrivacyPatch, PRECISION_OPTIONS, type PrecisionOption } from "./intake-client";
import type { IntakeUiCopy } from "./copy-slices";
import { CheckIcon, IntakeCard, SaveIndicator, useAutosave, type SaveOutcome } from "./ui";

export function PrivacyCard({
  initial,
  copy,
  save,
  highlighted,
  disabled,
}: {
  initial: PrecisionOption;
  copy: IntakeUiCopy;
  save: (patch: IntakeDraftPatch) => Promise<SaveOutcome>;
  highlighted: boolean;
  disabled: boolean;
}) {
  const P = copy.intake.privacy_card;
  const name = useId();
  const [value, setValue] = useState<PrecisionOption>(initial);
  const pending = useRef<PrecisionOption>(initial);
  const autosave = useAutosave(() => save(buildPrivacyPatch(pending.current)), 0);

  const labels: Record<PrecisionOption, { label: string; desc: string }> = {
    exact: { label: P.precision_exact_label, desc: P.precision_exact_desc },
    floor_band: { label: P.precision_floor_band_label, desc: P.precision_floor_band_desc },
    hidden: { label: P.precision_hidden_label, desc: P.precision_hidden_desc },
  };

  const pick = (next: PrecisionOption) => {
    if (disabled || next === value) return;
    setValue(next);
    pending.current = next;
    autosave.schedule();
  };

  return (
    <IntakeCard
      id="privacy"
      title={copy.intake.checklist.step_privacy}
      subtitle={P.subtitle}
      highlighted={highlighted}
      aside={
        <SaveIndicator
          state={autosave.state}
          labels={{ saving: copy.common.loading, saved: copy.intake.status.saved, error: autosave.message, retry: copy.common.retry }}
          onRetry={autosave.retry}
        />
      }
    >
      <fieldset>
        <legend className="sr-only">{P.title}</legend>
        <div className="grid gap-2.5">
          {PRECISION_OPTIONS.map((option) => {
            const active = option === value;
            return (
              <label
                key={option}
                data-testid={`privacy-${option}`}
                className={`flex cursor-pointer items-start gap-3 rounded-xl border p-4 transition has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent ${
                  active ? "border-accent bg-accent/5" : "border-line bg-paper hover:border-ink-3"
                }`}
              >
                <input type="radio" name={name} value={option} checked={active} onChange={() => pick(option)} className="sr-only" />
                <span
                  aria-hidden
                  className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border ${active ? "border-accent bg-accent text-paper" : "border-line-strong bg-paper"}`}
                >
                  {active ? <CheckIcon className="size-3" /> : null}
                </span>
                <span className="min-w-0">
                  <span className="block text-[15px] font-semibold text-ink">{labels[option].label}</span>
                  <span className="mt-0.5 block text-sm leading-relaxed text-ink-2">{labels[option].desc}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      {value === "exact" ? (
        <p className="mt-4 rounded-xl border border-warn/25 bg-warn/5 px-4 py-3 text-xs leading-relaxed text-warn" role="note">
          {P.exact_recall_warning}
        </p>
      ) : null}
    </IntakeCard>
  );
}
