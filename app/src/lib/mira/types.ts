export type Locale = "vi" | "en";

export type FactState = "confirmed" | "excluded" | "unknown" | "withheld";

export type Provenance =
  | "owner_intake"
  | "owner_qa_reply"
  | "verified_plan"
  | "media_observed"
  | "operator"
  | "system_default";

export type ValueKind =
  | "money_vnd"
  | "integer"
  | "decimal"
  | "area"
  | "months"
  | "boolean"
  | "enum"
  | "enum_set"
  | "text_i18n"
  | "text"
  | "date"
  | "item_list";

export interface I18nText {
  vi: string;
  en: string;
}

export interface FieldDefinition {
  key: string;
  reso_field: string | null;
  origin: "reso" | "vn_ext" | "mirasa";
  group_key: string;
  category?: string;
  value_kind: ValueKind;
  enum_values: string[] | null;
  hot_column: string | null;
  applies_to: ("lease" | "sale")[];
  observable: boolean;
  private_default: boolean;
  label_vi: string;
  label_en: string;
  detect_vi: string[];
  detect_en: string[];
  sort: number;
}

export interface ConfirmedFactEntry {
  state: "confirmed";
  value:
    | number
    | string
    | true
    | I18nText
    | Array<string | { item: string; quantity?: number; note?: string }>;
  provenance: Provenance;
  display?: I18nText;
  note?: string | I18nText;
  note_ref?: string;
  confirmed_at?: string;
  source_ref?: string;
  currency?: string;
  frequency?: "Monthly" | "OneTime" | "Quarterly" | "Annually";
  units?: "SquareMeters" | "SquareFeet";
  stack?: string;
  source?: string;
}

export interface ExcludedFactEntry {
  state: "excluded";
  value?: false | null;
  provenance: Provenance;
  display?: I18nText;
  note?: string | I18nText;
  note_ref?: string;
  confirmed_at?: string;
  source_ref?: string;
}

export interface UnknownFactEntry {
  state: "unknown";
}

export interface WithheldFactEntry {
  state: "withheld";
}

export type FactEntry =
  | ConfirmedFactEntry
  | ExcludedFactEntry
  | UnknownFactEntry
  | WithheldFactEntry;

export interface CalcEntry {
  inputs: string[];
  value: number;
  currency: string;
  display?: I18nText;
  note_ref?: string;
}

export interface MediaEntry {
  media_key: string;
  media_category: "Photo" | "Video" | "FloorPlan" | "UnbrandedVirtualTour";
  order: number;
  short_description?: string;
  short_description_vi?: string;
  media_type?: string;
  image_width?: number;
  image_height?: number;
  path: string;
  photo_id?: string;
  sha256?: string;
  view_id?: string | null;
}

export interface TourViewEntry {
  id: string;
  label: I18nText;
}

export interface FaqEntry {
  id: string;
  field_key?: string | null;
  question: I18nText;
  answer: I18nText;
  answered_at: string;
}

export interface ListingDossierV1 {
  schema: "mirasa.listing/1";
  listing_key: string;
  slug: string;
  version: number;
  standard_status: "Incomplete" | "Active" | "Hold" | "Closed" | "Withdrawn";
  property_type: "ResidentialLease" | "Residential";
  property_sub_type?:
    | "Apartment"
    | "Condominium"
    | "Townhouse"
    | "SingleFamilyResidence"
    | null;
  unit_precision: "exact" | "floor_band" | "building_only" | "hidden";
  title?: I18nText;
  published_at?: string | null;
  modification_timestamp?: string;
  noindex?: boolean;
  coordinates?: { latitude: number; longitude: number } | null;
  fields: Record<string, FactEntry>;
  calc: {
    move_in_total?: CalcEntry;
    monthly_total?: CalcEntry;
  };
  media: MediaEntry[];
  tour: {
    bundle_sha256: string;
    initial_bytes?: number;
    views: TourViewEntry[];
  };
  caveats: {
    dimensions: I18nText;
    floor_plan?: I18nText;
  };
  faq: FaqEntry[];
}

export type QuickMatchKind =
  | "single_field"
  | "unknown_registry"
  | "compound"
  | "out_of_registry"
  | "calc"
  | "tour_command";

export interface QuickFactCard {
  kind: "fact.card";
  field_key: string;
  label: string;
  state: FactState;
  display: string | null;
  provenance: Provenance | null;
  provenance_label: string | null;
  caveats: string[];
  escalatable: boolean;
  offer_contact: boolean;
}

export interface QuickCalcCard {
  kind: "calc.card";
  calc_key: "move_in_total" | "monthly_total";
  value: number;
  currency: string;
  display: string;
  inputs: string[];
  caveats: string[];
}

export interface QuickFaqCard {
  kind: "faq.card";
  faq_id: string;
  field_key: string | null;
  question: string;
  answer: string;
  answered_at: string;
}

export type QuickCard = QuickFactCard | QuickCalcCard | QuickFaqCard;

export type QuickEffect =
  | {
      kind: "tour.command";
      cmd: "jump";
      view_id: string;
      label: string;
    }
  | {
      kind: "tour.command";
      cmd: "open_photo";
      photo_id: string;
      view_id: string | null;
      label: string;
    }
  | {
      kind: "lead.form";
      intent: "question";
    }
  | {
      kind: "question.offer";
      field_keys: string[];
    };

export interface QuickMatchResult {
  kind: QuickMatchKind;
  locale: Locale;
  dossier_version: number;
  field_keys: string[];
  answered_field_keys: string[];
  unknown_field_keys: string[];
  withheld_field_keys: string[];
  escalatable: boolean;
  offer_contact: boolean;
  answer_text: string;
  cards: QuickCard[];
  effects: QuickEffect[];
  zero_llm: true;
}
