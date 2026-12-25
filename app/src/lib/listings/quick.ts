/**
 * Tier-0 quick-answer chips for the Mira drawer (§4.8).
 *
 * The server precomputes one deterministic answer set per chip from the *public*
 * dossier and locked copy, and passes it to the drawer as props. The drawer first asks
 * `POST /api/mira/quick` (A5: records unknown questions and owns matching); when that
 * endpoint is unavailable it falls back to these precomputed cards, so a chip always
 * answers honestly and never needs a model.
 */
import { fieldLabel, getCopy, interpolate } from "./copy";
import { formatMoney } from "./format";
import type { ListingV1, Locale } from "./schema";
import { factValueText } from "./view-model";

export const QUICK_CHIPS = {
  rent_and_deposit: ["list_price", "deposit_months"],
  move_in_total: ["move_in_total"],
  fees_included: ["taxes_and_fees_included"],
  management_fee: ["management_fee_vnd"],
  min_lease: ["min_lease_months"],
  pets: ["pet_policy"],
  parking: ["parking_policy"],
  furnishing: ["furnishing_level"],
} as const;

export type QuickChipKey = keyof typeof QUICK_CHIPS;
export const QUICK_CHIP_KEYS = Object.keys(QUICK_CHIPS) as QuickChipKey[];

export type QuickAnswerState = "confirmed" | "excluded" | "unknown" | "withheld" | "calc" | "fallback";

export type QuickAnswer = {
  fieldKey: string | null;
  state: QuickAnswerState;
  /** Badge line, e.g. "Confirmed on this listing". */
  prefix?: string;
  /** Primary sentence or "Label: value". */
  text: string;
  note?: string;
  /** Offer the ask-owner escalation for this field. */
  askOwner?: { fieldKey: string | null; label: string };
  /** Offer the lead form (withheld data, legal/tax decline). */
  contact?: boolean;
};

export type QuickChip = { key: QuickChipKey; label: string; answers: QuickAnswer[] };

/** `{field}` reads mid-sentence in Vietnamese, so its first letter is lower-cased there. */
export function fieldInSentence(label: string, locale: Locale): string {
  return locale === "vi" ? label.charAt(0).toLocaleLowerCase("vi") + label.slice(1) : label;
}

function feeAttachment(dossier: ListingV1, locale: Locale): QuickAnswer | null {
  const fees = dossier.fields.taxes_and_fees_included;
  if (!fees || (fees.state !== "excluded" && fees.state !== "confirmed")) return null;
  const copy = getCopy(locale).mira.responses;
  const value = factValueText("taxes_and_fees_included", fees, locale);
  const note = fees.note_ref
    ? factValueText(fees.note_ref, dossier.fields[fees.note_ref] ?? { state: "unknown" }, locale)
    : null;
  return {
    fieldKey: "taxes_and_fees_included",
    state: fees.state,
    prefix: fees.state === "excluded" ? copy.excluded_prefix : copy.confirmed_prefix,
    text: `${fieldLabel("taxes_and_fees_included", locale)}: ${value ?? ""}`.trim(),
    note: note ?? undefined,
  };
}

export function answerForField(dossier: ListingV1, key: string, locale: Locale): QuickAnswer {
  const { mira, listing } = getCopy(locale);
  const copy = mira.responses;
  const label =
    key !== "list_price" ? fieldLabel(key, locale) : dossier.property_type === "ResidentialLease" ? listing.rent_price_label : listing.sale_price_label;
  const fact = dossier.fields[key] ?? { state: "unknown" as const };
  if (fact.state === "confirmed" || fact.state === "excluded") {
    const value = factValueText(key, fact, locale) ?? "";
    let note: string | null = null;
    if (fact.note) note = typeof fact.note === "string" ? fact.note : fact.note[locale];
    if (!note && fact.note_ref && key === "taxes_and_fees_included") {
      note = factValueText(fact.note_ref, dossier.fields[fact.note_ref] ?? { state: "unknown" }, locale);
    }
    return {
      fieldKey: key,
      state: fact.state,
      prefix: fact.state === "confirmed" ? copy.confirmed_prefix : copy.excluded_prefix,
      text: `${label}: ${value}`,
      note: note ?? undefined,
    };
  }
  const field = fieldInSentence(label, locale);
  if (fact.state === "withheld") {
    return { fieldKey: key, state: "withheld", text: interpolate(copy.withheld_notice, { field }), contact: true };
  }
  return {
    fieldKey: key,
    state: "unknown",
    text: interpolate(copy.unknown_not_recorded, { field }),
    askOwner: { fieldKey: key, label },
  };
}

function moveInAnswer(dossier: ListingV1, locale: Locale): QuickAnswer {
  const copy = getCopy(locale).mira.responses;
  const calc = dossier.calc.move_in_total;
  const dep = dossier.fields.deposit_months;
  const adv = dossier.fields.advance_payment_months;
  if (
    calc &&
    dep?.state === "confirmed" &&
    adv?.state === "confirmed" &&
    typeof dep.value === "number" &&
    typeof adv.value === "number"
  ) {
    return {
      fieldKey: "move_in_total",
      state: "calc",
      prefix: copy.confirmed_prefix,
      text: interpolate(copy.move_in_calc_summary, {
        total: formatMoney(calc.value, calc.currency ?? "VND", locale),
        deposit: dep.value,
        advance: adv.value,
      }),
    };
  }
  // A missing input is never guessed: report the first missing term as not listed.
  const missing = ["list_price", "deposit_months", "advance_payment_months"].find(
    (k) => dossier.fields[k]?.state !== "confirmed",
  );
  return answerForField(dossier, missing ?? "deposit_months", locale);
}

export function buildQuickChips(dossier: ListingV1, locale: Locale): QuickChip[] {
  const chipCopy = getCopy(locale).listing.quick_answers.chips;
  return QUICK_CHIP_KEYS.map((key) => {
    const answers: QuickAnswer[] = [];
    for (const field of QUICK_CHIPS[key]) {
      answers.push(field === "move_in_total" ? moveInAnswer(dossier, locale) : answerForField(dossier, field, locale));
    }
    // The fee exclusion travels with every price (§4.9).
    const mentionsPrice = (QUICK_CHIPS[key] as readonly string[]).some((k) => k === "list_price" || k === "move_in_total");
    if (mentionsPrice && !answers.some((a) => a.fieldKey === "taxes_and_fees_included")) {
      const fee = feeAttachment(dossier, locale);
      if (fee) answers.push(fee);
    }
    return { key, label: chipCopy[key], answers };
  });
}

/**
 * Order chips for display: answered questions first, then at most one that the owner has
 * not answered. Offering several dead ends makes Mira look as if it knows nothing.
 */
export function prioritizeChips(chips: QuickChip[], maxUnknown = 1): QuickChip[] {
  const open = (c: QuickChip) => c.answers[0]?.state === "unknown";
  return [...chips.filter((c) => !open(c)), ...chips.filter(open).slice(0, maxUnknown)];
}
