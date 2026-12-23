"use client";

/**
 * Steps 3 and 4 — property details and price & terms (§5.4). Each answer becomes a
 * `confirmed` or `excluded` fact; a blank stays unknown and is never guessed.
 * "Not included" (excluded) is a distinct choice from leaving the question blank.
 */
import { useRef, useState, type ReactNode } from "react";
import type { IntakeDraftPatch } from "@/lib/intake/schema";
import { buildPropertyTermsPatch, ENUM_OPTIONS, type EnumFieldKey, type PropertyTermsForm, type TriState } from "./intake-client";
import type { IntakeUiCopy } from "./copy-slices";
import { IntakeCard, SaveIndicator, Segmented, SelectInput, TextArea, TextInput, useAutosave, type SaveOutcome } from "./ui";

type Key = keyof PropertyTermsForm;

export function PricingTermsCard({
  initial,
  copy,
  locale,
  save,
  highlighted,
  disabled,
}: {
  initial: PropertyTermsForm;
  copy: IntakeUiCopy;
  locale: string;
  save: (patch: IntakeDraftPatch) => Promise<SaveOutcome>;
  highlighted: "property" | "terms" | null;
  disabled: boolean;
}) {
  const [form, setForm] = useState<PropertyTermsForm>(initial);
  const formRef = useRef(form);
  const autosave = useAutosave(() => save(buildPropertyTermsPatch(formRef.current)));
  const F = copy.fields;
  const lease = form.intent === "rent";

  const update = (key: Key, value: string, immediate = false) => {
    if (disabled) return;
    const next = { ...formRef.current, [key]: value } as PropertyTermsForm;
    formRef.current = next;
    setForm(next);
    autosave.schedule();
    if (immediate) autosave.flush();
  };
  const text = (key: Key) => (value: string) => update(key, value);
  const choose = (key: Key) => (value: string) => update(key, value, true);

  const enumOptions = (key: EnumFieldKey, labels: Record<string, string>) =>
    (ENUM_OPTIONS[key] as readonly string[]).map((v) => ({ value: v, label: labels[v] ?? v }));

  const triOptions: Array<{ value: TriState; label: string; tone?: "ok" | "warn" | "muted" }> = [
    { value: "yes", label: copy.facts.confirmed_badge, tone: "ok" },
    { value: "no", label: copy.facts.excluded_badge, tone: "warn" },
    { value: "", label: copy.facts.unknown_badge, tone: "muted" },
  ];

  const T = copy.intake.terms_card;
  const taxOptions: typeof triOptions = [
    { value: "yes", label: T.included_option, tone: "ok" },
    { value: "no", label: T.excluded_option, tone: "warn" },
    { value: "", label: T.unknown_option, tone: "muted" },
  ];

  const indicator = (
    <SaveIndicator
      state={autosave.state}
      labels={{ saving: copy.common.loading, saved: copy.intake.status.saved, error: autosave.message, retry: copy.common.retry }}
      onRetry={autosave.retry}
    />
  );

  const saveButton = (label: string, testId: string) => (
    <div className="mt-5 flex justify-end">
      <button
        type="submit"
        disabled={disabled}
        data-testid={testId}
        className="btn btn-primary"
      >
        {label}
      </button>
    </div>
  );

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    autosave.flush();
  };

  const vnd = locale === "en" ? "VND" : "₫";

  return (
    <>
      <IntakeCard
        id="property"
        title={copy.intake.checklist.step_property}
        subtitle={copy.intake.property_card.subtitle}
        highlighted={highlighted === "property"}
        aside={indicator}
      >
        <form onSubmit={onSubmit}>
          <Grid>
            <TextInput label={F.living_area} value={form.living_area} onChange={text("living_area")} onBlur={autosave.flush} inputMode="decimal" suffix="m²" maxLength={9} testId="prop-area" />
            <TextInput label={F.bedrooms_total} value={form.bedrooms_total} onChange={text("bedrooms_total")} onBlur={autosave.flush} inputMode="numeric" maxLength={2} testId="prop-beds" />
            <TextInput label={F.bathrooms_total_integer} value={form.bathrooms_total_integer} onChange={text("bathrooms_total_integer")} onBlur={autosave.flush} inputMode="numeric" maxLength={2} testId="prop-baths" />
            <SelectInput label={F.furnishing_level} value={form.furnishing_level} blankLabel={copy.facts.unknown_badge} options={enumOptions("furnishing_level", copy.enums.furnishing_level)} onChange={choose("furnishing_level")} testId="prop-furnishing" />
            <SelectInput label={F.balcony_direction} value={form.balcony_direction} blankLabel={copy.facts.unknown_badge} options={enumOptions("balcony_direction", copy.enums.direction)} onChange={choose("balcony_direction")} testId="prop-balcony" />
            <SelectInput label={F.main_door_direction} value={form.main_door_direction} blankLabel={copy.facts.unknown_badge} options={enumOptions("main_door_direction", copy.enums.direction)} onChange={choose("main_door_direction")} testId="prop-door" />
            <Wide>
              <TextArea label={F.furniture_items} value={form.furniture_items} onChange={text("furniture_items")} onBlur={autosave.flush} rows={2} maxLength={2000} testId="prop-furniture" />
            </Wide>
            <Wide>
              <TextArea label={F.appliance_items} value={form.appliance_items} onChange={text("appliance_items")} onBlur={autosave.flush} rows={2} maxLength={2000} testId="prop-appliances" />
            </Wide>
            <Wide>
              <TextArea
                label={copy.intake.property_card.renovation_notes_label}
                value={form.renovation_notes}
                onChange={text("renovation_notes")}
                onBlur={autosave.flush}
                rows={3}
                maxLength={2000}
                testId="prop-renovation"
              />
            </Wide>
          </Grid>
          {saveButton(copy.intake.property_card.save_cta, "prop-save")}
        </form>
      </IntakeCard>

      <IntakeCard
        id="terms"
        title={copy.intake.checklist.step_terms}
        subtitle={copy.intake.terms_card.subtitle}
        highlighted={highlighted === "terms"}
        aside={indicator}
      >
        <form onSubmit={onSubmit}>
          <Grid>
            <Wide>
              <Segmented
                legend={copy.intent.legend}
                value={form.intent}
                options={[
                  { value: "rent", label: copy.intent.rent },
                  { value: "sale", label: copy.intent.sale },
                ]}
                onChange={choose("intent")}
                testId="terms-intent"
              />
            </Wide>
            <TextInput label={F.list_price} value={form.list_price} onChange={text("list_price")} onBlur={autosave.flush} inputMode="numeric" suffix={vnd} maxLength={20} testId="terms-price" />
            <TextInput label={F.management_fee_vnd} value={form.management_fee_vnd} onChange={text("management_fee_vnd")} onBlur={autosave.flush} inputMode="numeric" suffix={vnd} maxLength={20} testId="terms-mgmt" />
            {lease ? (
              <>
                <TextInput label={F.deposit_months} value={form.deposit_months} onChange={text("deposit_months")} onBlur={autosave.flush} inputMode="numeric" maxLength={2} testId="terms-deposit" />
                <TextInput label={F.advance_payment_months} value={form.advance_payment_months} onChange={text("advance_payment_months")} onBlur={autosave.flush} inputMode="numeric" maxLength={2} testId="terms-advance" />
                <TextInput label={F.min_lease_months} value={form.min_lease_months} onChange={text("min_lease_months")} onBlur={autosave.flush} inputMode="numeric" maxLength={3} testId="terms-minlease" />
              </>
            ) : (
              <SelectInput label={F.legal_status} value={form.legal_status} blankLabel={copy.facts.unknown_badge} options={enumOptions("legal_status", copy.enums.legal_status)} onChange={choose("legal_status")} testId="terms-legal" />
            )}
            <SelectInput label={F.pet_policy} value={form.pet_policy} blankLabel={copy.facts.unknown_badge} options={enumOptions("pet_policy", copy.enums.pet_policy)} onChange={choose("pet_policy")} testId="terms-pets" />
            <SelectInput label={F.parking_policy} value={form.parking_policy} blankLabel={copy.facts.unknown_badge} options={enumOptions("parking_policy", copy.enums.parking_policy)} onChange={choose("parking_policy")} testId="terms-parking" />
            <Wide>
              <Segmented
                legend={F.taxes_and_fees_included}
                value={form.taxes_and_fees_included}
                options={taxOptions}
                onChange={choose("taxes_and_fees_included")}
                size="sm"
                testId="terms-taxes"
              />
              <p className="mt-1.5 text-xs leading-relaxed text-ink-3">{copy.intake.terms_card.excluded_vs_blank_hint}</p>
            </Wide>
            <Wide>
              <TextArea label={F.fee_responsibility_note} value={form.fee_responsibility_note} onChange={text("fee_responsibility_note")} onBlur={autosave.flush} rows={2} maxLength={500} testId="terms-feenote" />
            </Wide>
            {lease ? (
              <Wide>
                <Segmented
                  legend={F.foreigner_registration_supported}
                  value={form.foreigner_registration_supported}
                  options={triOptions}
                  onChange={choose("foreigner_registration_supported")}
                  size="sm"
                  testId="terms-foreigner"
                />
              </Wide>
            ) : null}
          </Grid>
          <p className="mt-4 text-xs leading-relaxed text-ink-3">{copy.intake.checklist.blank_is_unknown_note}</p>
          {saveButton(copy.intake.terms_card.save_cta, "terms-save")}
        </form>
      </IntakeCard>
    </>
  );
}

function Grid({ children }: { children: ReactNode }) {
  return <div className="grid gap-4 sm:grid-cols-2">{children}</div>;
}

function Wide({ children }: { children: ReactNode }) {
  return <div className="min-w-0 sm:col-span-2">{children}</div>;
}
