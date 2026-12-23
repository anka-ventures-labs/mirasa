"use client";

/**
 * Step 1 — location in a single turn (`AGENTS.md:6`, §5.4). The exact unit, letter
 * suffix included, is typed here and only here: it is PATCHed straight to the draft
 * and never reaches Mira or any search request.
 */
import { useRef, useState } from "react";
import type { IntakeDraftPatch } from "@/lib/intake/schema";
import { buildSitePatch, type LocationForm } from "./intake-client";
import type { IntakeUiCopy } from "./copy-slices";
import { IntakeCard, SaveIndicator, TextInput, useAutosave, type SaveOutcome } from "./ui";

export function LocationUnitCard({
  initial,
  copy,
  save,
  onUnitChange,
  addressHasUnit,
  missing,
  highlighted,
  disabled,
}: {
  initial: LocationForm;
  copy: IntakeUiCopy;
  save: (patch: IntakeDraftPatch) => Promise<SaveOutcome>;
  /** Lets the workspace mask the unit in Mira text without ever sending it. */
  onUnitChange: (unit: string) => void;
  addressHasUnit: boolean;
  missing: readonly string[];
  highlighted: boolean;
  disabled: boolean;
}) {
  const L = copy.intake.location_card;
  const [form, setForm] = useState<LocationForm>(initial);
  const formRef = useRef(form);
  const autosave = useAutosave(() => save(buildSitePatch(formRef.current)));

  const set = (key: keyof LocationForm) => (value: string) => {
    if (disabled) return;
    const next = { ...formRef.current, [key]: value };
    formRef.current = next;
    setForm(next);
    if (key === "unit") onUnitChange(value);
    autosave.schedule();
  };

  const isMissing = (k: string) => missing.includes(k);

  return (
    <IntakeCard
      id="location"
      title={copy.intake.checklist.step_location}
      subtitle={L.subtitle}
      highlighted={highlighted}
      aside={
        <SaveIndicator
          state={autosave.state}
          labels={{ saving: copy.common.loading, saved: copy.intake.status.saved, error: autosave.message, retry: copy.common.retry }}
          onRetry={autosave.retry}
        />
      }
    >
      <form
        className="grid gap-4 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          autosave.flush();
        }}
      >
        <div className="sm:col-span-2">
          <TextInput
            label={L.address_label}
            value={form.address}
            onChange={set("address")}
            onBlur={autosave.flush}
            invalid={isMissing("address") || addressHasUnit}
            hint={addressHasUnit ? <span className="font-semibold text-warn">{L.unit_helper}</span> : undefined}
            autoComplete="street-address"
            maxLength={240}
            testId="loc-address"
          />
        </div>
        <TextInput label={L.development_label} value={form.development} onChange={set("development")} onBlur={autosave.flush} maxLength={160} testId="loc-development" />
        <TextInput label={L.city_label} value={form.city} onChange={set("city")} onBlur={autosave.flush} autoComplete="address-level2" maxLength={120} testId="loc-city" />
        <TextInput
          label={L.building_label}
          value={form.building}
          onChange={set("building")}
          onBlur={autosave.flush}
          invalid={isMissing("building")}
          maxLength={120}
          testId="loc-building"
        />
        <TextInput
          label={L.floor_label}
          value={form.floor}
          onChange={set("floor")}
          onBlur={autosave.flush}
          invalid={isMissing("floor")}
          inputMode="text"
          maxLength={16}
          testId="loc-floor"
        />
        <div className="sm:col-span-2">
          <TextInput
            label={L.unit_label}
            value={form.unit}
            onChange={set("unit")}
            onBlur={autosave.flush}
            invalid={isMissing("unit")}
            hint={
              <span className="inline-flex items-start gap-1.5">
                <svg aria-hidden viewBox="0 0 24 24" className="mt-px size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect x="5" y="11" width="14" height="9" rx="2" />
                  <path d="M8 11V8a4 4 0 0 1 8 0v3" />
                </svg>
                {L.unit_helper}
              </span>
            }
            maxLength={32}
            testId="loc-unit"
          />
        </div>
        <div className="flex justify-end sm:col-span-2">
          <button
            type="submit"
            disabled={disabled}
            className="btn btn-primary"
            data-testid="loc-save"
          >
            {L.save_cta}
          </button>
        </div>
      </form>
    </IntakeCard>
  );
}
