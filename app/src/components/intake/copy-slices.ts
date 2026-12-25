/**
 * Server-side copy slices for `/create` and `/intake/[draftId]` (§8.4 Slice C5).
 *
 * Every visible string is taken verbatim from `contracts/copy.json` or the field
 * registry `contracts/listing-fields.seed.json`. Where the intake slice has no
 * dedicated key, a locked key with the same meaning is reused; the mapping is
 * documented in docs/INTAKE_UI.md ("Copy mapping"). Only these slices reach the
 * browser, never the whole table.
 */
import { digestNotice } from "@anka-ventures/expert-consent";
import { COPY_VERSION, fieldLabel, getCopy, type CopyDictionary } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";

type C = CopyDictionary;

export type IntakeUiCopy = {
  intake: C["intake"];
  supportEmail: string;
  common: Pick<C["common"], "brand" | "loading" | "retry" | "cancel" | "save" | "back" | "unknown_error" | "network_error" | "rate_limited">;
  mira: {
    drawer_title: string;
    drawer_subtitle: string;
    input_placeholder: string;
    send_cta: string;
    status_checking: string;
    remaining_badge: string;
    limit_reached_title: string;
    resting_title: string;
  };
  facts: Pick<C["listing"]["fact_states"], "confirmed_badge" | "excluded_badge" | "unknown_badge">;
  enums: {
    furnishing_level: Record<string, string>;
    direction: Record<string, string>;
    pet_policy: Record<string, string>;
    parking_policy: Record<string, string>;
    legal_status: Record<string, string>;
  };
  fields: Record<string, string>;
  intent: { legend: string; rent: string; sale: string };
  account: Pick<C["auth_account"]["account"], "page_title" | "tour_credits_label" | "tour_credits_available" | "chat_messages_remaining">;
};

export type CreateLandingCopy = {
  landing: C["intake"]["landing"];
  sampleCta: string;
  referral: Pick<C["auth_account"]["referral"], "card_title" | "card_body">;
  account: Pick<C["auth_account"]["account"], "page_title" | "my_listings_title" | "my_listings_empty" | "tour_credits_label" | "tour_credits_available">;
  jobStates: C["intake"]["job_states"];
  checklist: Pick<C["intake"]["checklist"], "intro_title">;
  common: Pick<C["common"], "brand" | "loading" | "retry" | "unknown_error" | "network_error" | "rate_limited">;
};

const FIELD_KEYS = [
  "property_type",
  "list_price",
  "deposit_months",
  "advance_payment_months",
  "min_lease_months",
  "management_fee_vnd",
  "taxes_and_fees_included",
  "fee_responsibility_note",
  "pet_policy",
  "parking_policy",
  "foreigner_registration_supported",
  "legal_status",
  "living_area",
  "bedrooms_total",
  "bathrooms_total_integer",
  "furnishing_level",
  "balcony_direction",
  "main_door_direction",
  "furniture_items",
  "appliance_items",
] as const;

/** Rent / sale choice from dedicated `intake.pricing` locked copy keys. */
export function intentLabels(locale: Locale): IntakeUiCopy["intent"] {
  const pricing = getCopy(locale).intake.pricing;
  return {
    legend: fieldLabel("property_type", locale),
    rent: pricing.rent_label,
    sale: pricing.sale_label,
  };
}

const intakeUiCopyCache = new Map<Locale, IntakeUiCopy>();
const createLandingCopyCache = new Map<Locale, CreateLandingCopy>();
const rightsDigestCache = new Map<Locale, Promise<string>>();

export function buildIntakeUiCopy(locale: Locale): IntakeUiCopy {
  const cached = intakeUiCopyCache.get(locale);
  if (cached) return cached;
  const copy = getCopy(locale);
  const F = copy.listing.fact_states;
  const built: IntakeUiCopy = {
    intake: copy.intake,
    supportEmail: copy.site.footer.support_email,
    common: {
      brand: copy.common.brand,
      loading: copy.common.loading,
      retry: copy.common.retry,
      cancel: copy.common.cancel,
      save: copy.common.save,
      back: copy.common.back,
      unknown_error: copy.common.unknown_error,
      network_error: copy.common.network_error,
      rate_limited: copy.common.rate_limited,
    },
    mira: {
      drawer_title: copy.mira.drawer_title,
      drawer_subtitle: copy.mira.drawer_subtitle,
      input_placeholder: copy.mira.input_placeholder_signed_in,
      send_cta: copy.mira.send_cta,
      status_checking: copy.mira.status_checking,
      remaining_badge: copy.mira.quota.remaining_badge,
      limit_reached_title: copy.mira.quota.limit_reached_title,
      resting_title: copy.mira.quota.resting_title,
    },
    facts: { confirmed_badge: F.confirmed_badge, excluded_badge: F.excluded_badge, unknown_badge: F.unknown_badge },
    enums: {
      furnishing_level: F.furnishing_labels,
      direction: F.direction_labels,
      pet_policy: F.pet_policy_labels,
      parking_policy: F.parking_policy_labels,
      legal_status: F.legal_status_labels,
    },
    fields: Object.fromEntries(FIELD_KEYS.map((k) => [k, fieldLabel(k, locale)])),
    intent: intentLabels(locale),
    account: {
      page_title: copy.auth_account.account.page_title,
      tour_credits_label: copy.auth_account.account.tour_credits_label,
      tour_credits_available: copy.auth_account.account.tour_credits_available,
      chat_messages_remaining: copy.auth_account.account.chat_messages_remaining,
    },
  };
  intakeUiCopyCache.set(locale, built);
  return built;
}

export function buildCreateLandingCopy(locale: Locale): CreateLandingCopy {
  const cached = createLandingCopyCache.get(locale);
  if (cached) return cached;
  const copy = getCopy(locale);
  const built: CreateLandingCopy = {
    landing: copy.intake.landing,
    sampleCta: copy.landing.hero.view_listing_cta,
    referral: { card_title: copy.auth_account.referral.card_title, card_body: copy.auth_account.referral.card_body },
    account: {
      page_title: copy.auth_account.account.page_title,
      my_listings_title: copy.auth_account.account.my_listings_title,
      my_listings_empty: copy.auth_account.account.my_listings_empty,
      tour_credits_label: copy.auth_account.account.tour_credits_label,
      tour_credits_available: copy.auth_account.account.tour_credits_available,
    },
    jobStates: copy.intake.job_states,
    checklist: { intro_title: copy.intake.checklist.intro_title },
    common: {
      brand: copy.common.brand,
      loading: copy.common.loading,
      retry: copy.common.retry,
      unknown_error: copy.common.unknown_error,
      network_error: copy.common.network_error,
      rate_limited: copy.common.rate_limited,
    },
  };
  createLandingCopyCache.set(locale, built);
  return built;
}

/** The exact attestation text the review card shows, in display order. */
export function rightsNoticeText(locale: Locale): string {
  const R = getCopy(locale).intake.review_card;
  return [R.rights_attestation_title, R.rights_attestation_body, R.consent_retention_notice, R.attestation_checkbox].join("\n\n");
}

export const RIGHTS_NOTICE_KEY = "intake.review_card";

export function rightsNoticeVersion(locale: Locale): string {
  return `mirasa-copy/${COPY_VERSION}:${RIGHTS_NOTICE_KEY}:${locale}`;
}

export function rightsNoticeDigest(locale: Locale): Promise<string> {
  let cached = rightsDigestCache.get(locale);
  if (!cached) {
    cached = digestNotice(rightsNoticeText(locale));
    rightsDigestCache.set(locale, cached);
  }
  return cached;
}
