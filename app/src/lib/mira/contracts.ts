import fieldSeedJson from "../../../../contracts/listing-fields.seed.json";
import copyJson from "../../../../contracts/copy.json";
import type { FieldDefinition, Locale } from "./types";

export interface EmailCopyTemplate {
  subject: string;
  heading: string;
  body: string;
  cta_label: string;
  footer: string;
}

export interface LocaleCopy {
  common: Record<string, string>;
  listing: {
    rent_price_label: string;
    sale_price_label: string;
    hero: Record<string, string>;
    fact_states: {
      confirmed_badge: string;
      excluded_badge: string;
      unknown_badge: string;
      withheld_badge: string;
      ask_owner_chip: string;
      contact_for_detail_chip: string;
      provenance_labels: Record<string, string>;
      floor_band_labels: Record<string, string>;
      furnishing_labels: Record<string, string>;
      pet_policy_labels: Record<string, string>;
      parking_policy_labels: Record<string, string>;
      legal_status_labels: Record<string, string>;
      direction_labels: Record<string, string>;
      smoking_policy_labels: Record<string, string>;
      sublease_policy_labels: Record<string, string>;
    };
    lead_form: Record<string, string>;
    ask_owner: Record<string, string>;
    quick_answers: {
      section_title: string;
      input_placeholder: string;
      send_cta: string;
      chips: Record<string, string>;
    };
  };
  mira: {
    responses: Record<string, string>;
  };
  owner_qa: Record<string, string>;
  emails: Record<string, EmailCopyTemplate>;
}

const FIELDS: readonly FieldDefinition[] =
  fieldSeedJson.fields as unknown as FieldDefinition[];

const FIELDS_BY_KEY: ReadonlyMap<string, FieldDefinition> = new Map(
  FIELDS.map((field) => [field.key, field]),
);

const LOCALES = copyJson.locales as unknown as Record<Locale, LocaleCopy>;

export function getFieldRegistry(): readonly FieldDefinition[] {
  return FIELDS;
}

export function getFieldDefinition(key: string): FieldDefinition | undefined {
  return FIELDS_BY_KEY.get(key);
}

export function getLocaleCopy(locale: Locale = "vi"): LocaleCopy {
  return LOCALES[locale] ?? LOCALES.vi;
}

/**
 * Interpolate `{varName}` placeholders strictly once (no recursive expansion).
 */
export function interpolateCopy(
  template: string,
  vars: Record<string, string | number>,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, key: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      return String(vars[key]);
    }
    return full;
  });
}
