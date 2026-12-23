-- 002_listings_media_questions_outbox.sql
-- PR1 Slice A0: RESO DD 2.0 + Vietnam portal extension listing schema,
-- private identity separation, field registry, append-only fact states,
-- tour bundles, published media, FAQ, dossier snapshots, public view,
-- leads, unanswered questions, question askers, and notification outbox.
-- Nullable draft_id / intake_job_id / job_id columns intentionally omit FKs
-- until PR3 creates listing_drafts and tour_jobs (§8.1).

-- ---------------------------------------------------------------------------
-- 1. Listings: hot typed columns (§3.4.1)
-- ---------------------------------------------------------------------------
CREATE TABLE listings (
  -- Identity and workflow
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug             text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  owner_account_id uuid NOT NULL REFERENCES accounts(id),
  draft_id         uuid, -- nullable without FK until PR3 (listing_drafts)
  site_id          text NOT NULL,
  status           text NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft', 'published', 'paused', 'closed', 'archived')),
  standard_status  text GENERATED ALWAYS AS (
                     CASE status
                       WHEN 'draft'     THEN 'Incomplete'
                       WHEN 'published' THEN 'Active'
                       WHEN 'paused'    THEN 'Hold'
                       WHEN 'closed'    THEN 'Closed'
                       ELSE 'Withdrawn'
                     END
                   ) STORED,
  title            text NOT NULL,

  -- RESO Data Dictionary 2.0 core
  property_type             text NOT NULL
                            CHECK (property_type IN ('ResidentialLease', 'Residential')),
  property_sub_type         text
                            CHECK (property_sub_type IN ('Apartment', 'Condominium', 'Townhouse', 'SingleFamilyResidence')),
  list_price                numeric(14, 0),
  bedrooms_total            smallint,
  bathrooms_total_integer   smallint,
  living_area               numeric(8, 2),
  living_area_units         text NOT NULL DEFAULT 'SquareMeters',
  furnished                 text
                            CHECK (furnished IN ('Furnished', 'Partially', 'Unfurnished', 'Negotiable')),
  lease_term                text,
  association_fee           numeric(12, 0),
  association_fee_frequency text,
  association_fee_includes  text[],
  rent_includes             text[],
  utilities                 text[],
  appliances                text[],
  pets_allowed              text[],
  parking_total             smallint,
  entry_level               smallint,
  stories_total             smallint,
  direction_faces           text,
  availability_date         date,
  building_name             text,
  subdivision_name          text,
  city                      text,
  state_or_province         text,
  country                   char(2) NOT NULL DEFAULT 'VN',
  latitude                  numeric(9, 6),
  longitude                 numeric(9, 6),
  modification_timestamp    timestamptz NOT NULL DEFAULT now(),

  -- Vietnam portal extensions (§3.4.3)
  list_price_currency              char(3) NOT NULL DEFAULT 'VND',
  list_price_frequency             text CHECK (list_price_frequency IN ('Monthly', 'OneTime')),
  district                         text,
  ward                             text,
  floor_band                       text CHECK (floor_band IN ('low', 'mid', 'high')),
  balcony_direction                text,
  legal_status                     text CHECK (legal_status IN
                                     ('pink_book', 'red_book', 'spa_contract', 'pending_book', 'lease_50yr')),
  furnishing_level                 text CHECK (furnishing_level IN ('full', 'basic', 'bare')),
  deposit_months                   numeric(4, 1),
  advance_payment_months           numeric(4, 1),
  min_lease_months                 smallint,
  taxes_and_fees_included          boolean,
  pet_policy                       text CHECK (pet_policy IN
                                     ('allowed', 'cats_only', 'small_pets', 'not_allowed', 'negotiable')),
  foreigner_registration_supported boolean,
  parking_policy                   text CHECK (parking_policy IN
                                     ('included', 'paid_available', 'waitlist', 'not_available')),

  -- Publication
  unit_precision    text NOT NULL DEFAULT 'floor_band'
                    CHECK (unit_precision IN ('exact', 'floor_band', 'hidden')),
  plan_status       text NOT NULL DEFAULT 'estimated'
                    CHECK (plan_status IN ('verified', 'estimated')),
  plan_source       jsonb,
  current_bundle_id uuid,
  dossier_version   integer NOT NULL DEFAULT 0 CHECK (dossier_version >= 0),
  noindex           boolean NOT NULL DEFAULT false,
  published_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX listings_standard_status_idx ON listings (standard_status);
CREATE INDEX listings_property_type_city_idx ON listings (property_type, city);
CREATE INDEX listings_list_price_idx ON listings (list_price);
CREATE INDEX listings_lat_lng_idx ON listings (latitude, longitude);
CREATE INDEX listings_modification_timestamp_idx ON listings (modification_timestamp);
CREATE INDEX listings_owner_account_idx ON listings (owner_account_id);

-- ---------------------------------------------------------------------------
-- 2. Private identity, kept apart from public projections (§3.4.4)
-- ---------------------------------------------------------------------------
CREATE TABLE listing_private (
  listing_id       uuid PRIMARY KEY REFERENCES listings(id),
  unit_number      text NOT NULL,
  unparsed_address text,
  stack            text,
  intake_job_id    uuid, -- nullable without FK until PR3 (tour_jobs)
  owner_notes      text
);

-- ---------------------------------------------------------------------------
-- 3. Field registry and append-only fact states (§3.4.5)
-- ---------------------------------------------------------------------------
CREATE TABLE listing_fields (
  key             text PRIMARY KEY,
  reso_field      text,
  origin          text NOT NULL CHECK (origin IN ('reso', 'vn_ext', 'mirasa')),
  group_key       text NOT NULL,
  value_kind      text NOT NULL CHECK (value_kind IN (
                    'money_vnd', 'integer', 'decimal', 'area', 'months', 'boolean',
                    'enum', 'enum_set', 'text_i18n', 'text', 'date', 'item_list'
                  )),
  enum_values     text[],
  hot_column      text,
  applies_to      text[] NOT NULL DEFAULT '{lease,sale}',
  observable      boolean NOT NULL DEFAULT false,
  private_default boolean NOT NULL DEFAULT false,
  label_vi        text NOT NULL,
  label_en        text NOT NULL,
  detect_vi       text[] NOT NULL DEFAULT '{}',
  detect_en       text[] NOT NULL DEFAULT '{}',
  sort            integer NOT NULL DEFAULT 0
);

CREATE TABLE listing_facts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id    uuid NOT NULL REFERENCES listings(id),
  field_key     text NOT NULL REFERENCES listing_fields(key),
  state         text NOT NULL CHECK (state IN ('confirmed', 'excluded', 'unknown', 'withheld')),
  value         jsonb,
  display_vi    text,
  display_en    text,
  note_vi       text,
  note_en       text,
  provenance    text CHECK (provenance IN (
                  'owner_intake', 'owner_qa_reply', 'verified_plan', 'media_observed', 'operator'
                )),
  source_ref    text,
  confirmed_by  uuid REFERENCES accounts(id),
  confirmed_at  timestamptz,
  superseded_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (state = 'confirmed' AND value IS NOT NULL AND value NOT IN ('null'::jsonb, 'false'::jsonb))
    OR (state = 'excluded' AND (value IS NULL OR value = 'false'::jsonb))
    OR (
      state IN ('unknown', 'withheld')
      AND value IS NULL
      AND display_vi IS NULL
      AND display_en IS NULL
      AND note_vi IS NULL
      AND note_en IS NULL
    )
  ),
  CHECK ((state IN ('confirmed', 'excluded')) = (provenance IS NOT NULL))
);

CREATE UNIQUE INDEX listing_facts_current
  ON listing_facts (listing_id, field_key)
  WHERE superseded_at IS NULL;

CREATE INDEX listing_facts_listing_idx ON listing_facts (listing_id);

-- ---------------------------------------------------------------------------
-- 4. Tour bundles, published media, FAQ, dossier snapshots (§3.4.6)
-- ---------------------------------------------------------------------------
CREATE TABLE tour_bundles (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id            uuid NOT NULL REFERENCES listings(id),
  version               integer NOT NULL CHECK (version > 0),
  content_sha256        text NOT NULL,
  storage_prefix        text NOT NULL,
  manifest              jsonb NOT NULL,
  initial_bytes         bigint NOT NULL CHECK (initial_bytes >= 0),
  publication_key       text NOT NULL UNIQUE,
  approved_input_sha256 text NOT NULL,
  job_id                uuid, -- nullable without FK until PR3 (tour_jobs)
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (listing_id, id),
  UNIQUE (listing_id, version)
);

CREATE TABLE listing_media (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id        uuid NOT NULL REFERENCES listings(id),
  bundle_id         uuid NOT NULL,
  media_category    text NOT NULL CHECK (media_category IN
                      ('Photo', 'Video', 'FloorPlan', 'UnbrandedVirtualTour')),
  media_order       integer NOT NULL CHECK (media_order >= 0),
  short_description text,
  media_type        text NOT NULL,
  image_width       integer CHECK (image_width IS NULL OR image_width > 0),
  image_height      integer CHECK (image_height IS NULL OR image_height > 0),
  storage_key       text NOT NULL,
  sha256            text NOT NULL,
  view_id           text,
  UNIQUE (bundle_id, media_category, media_order),
  FOREIGN KEY (listing_id, bundle_id) REFERENCES tour_bundles (listing_id, id)
);

CREATE INDEX listing_media_listing_idx ON listing_media (listing_id, bundle_id);

ALTER TABLE listings
  ADD CONSTRAINT listings_current_bundle_fkey
  FOREIGN KEY (id, current_bundle_id)
  REFERENCES tour_bundles (listing_id, id);

-- Immutable snapshots of mirasa.listing/1. One row per dossier_version.
CREATE TABLE listing_dossiers (
  listing_id uuid NOT NULL REFERENCES listings(id),
  version    integer NOT NULL CHECK (version > 0),
  body       jsonb NOT NULL,
  sha256     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (listing_id, version)
);

-- Public read projection: published listings joined to their current dossier ONLY (§3.4.4).
-- Never exposes listing_private, unpublished drafts, or historical dossiers.
CREATE VIEW public_listings_view AS
SELECT
  l.id,
  l.slug,
  l.site_id,
  l.status,
  l.standard_status,
  l.title,
  l.property_type,
  l.property_sub_type,
  l.list_price,
  l.list_price_currency,
  l.list_price_frequency,
  l.bedrooms_total,
  l.bathrooms_total_integer,
  l.living_area,
  l.living_area_units,
  l.furnished,
  l.lease_term,
  l.association_fee,
  l.association_fee_frequency,
  l.association_fee_includes,
  l.rent_includes,
  l.utilities,
  l.appliances,
  l.pets_allowed,
  l.parking_total,
  l.entry_level,
  l.stories_total,
  l.direction_faces,
  l.availability_date,
  l.building_name,
  l.subdivision_name,
  l.city,
  l.state_or_province,
  l.country,
  l.district,
  l.ward,
  l.floor_band,
  l.balcony_direction,
  l.legal_status,
  l.furnishing_level,
  l.deposit_months,
  l.advance_payment_months,
  l.min_lease_months,
  l.taxes_and_fees_included,
  l.pet_policy,
  l.foreigner_registration_supported,
  l.parking_policy,
  l.latitude,
  l.longitude,
  l.unit_precision,
  l.plan_status,
  l.plan_source,
  l.current_bundle_id,
  l.dossier_version,
  l.noindex,
  l.published_at,
  l.modification_timestamp,
  d.body   AS dossier_body,
  d.sha256 AS dossier_sha256
FROM listings AS l
JOIN listing_dossiers AS d
  ON d.listing_id = l.id
 AND d.version = l.dossier_version
WHERE l.status = 'published';

-- ---------------------------------------------------------------------------
-- 5. Leads, unanswered questions, askers, FAQ, and notification outbox (§3.4.9)
-- ---------------------------------------------------------------------------
CREATE TABLE leads (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id             uuid NOT NULL REFERENCES listings(id),
  account_id             uuid REFERENCES accounts(id),
  visitor_id             uuid,
  name                   text NOT NULL CHECK (char_length(trim(name)) > 0),
  phone_e164             text,
  email                  citext,
  zalo                   text,
  message                text,
  preferred_time         text,
  source                 text NOT NULL CHECK (source IN ('page_form', 'mira_card', 'hud_cta')),
  context                jsonb,
  consent_notice_version text NOT NULL,
  consent_notice_digest  text NOT NULL,
  consented_at           timestamptz NOT NULL,
  contact_hash           bytea NOT NULL,
  created_day            date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date),
  status                 text NOT NULL DEFAULT 'new'
                         CHECK (status IN ('new', 'notified', 'contacted', 'closed', 'spam')),
  ip_hash                bytea,
  created_at             timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(account_id, visitor_id) = 1),
  CHECK (phone_e164 IS NOT NULL OR email IS NOT NULL),
  UNIQUE (listing_id, contact_hash, created_day)
);

CREATE INDEX leads_listing_created_idx ON leads (listing_id, created_at DESC);

CREATE TABLE listing_questions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id     uuid NOT NULL REFERENCES listings(id),
  field_key      text REFERENCES listing_fields(key),
  question_text  text NOT NULL CHECK (char_length(question_text) > 0 AND char_length(question_text) <= 500),
  dedupe_hash    bytea NOT NULL,
  locale         text NOT NULL DEFAULT 'vi' CHECK (locale IN ('vi', 'en')),
  status         text NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open', 'sent', 'answered', 'published', 'dismissed', 'spam')),
  answer_text    text,
  answer_fact_id uuid REFERENCES listing_facts(id),
  answer_faq_id  uuid,
  first_asked_at timestamptz NOT NULL DEFAULT now(),
  sent_at        timestamptz,
  answered_at    timestamptz
);

CREATE UNIQUE INDEX open_question
  ON listing_questions (listing_id, dedupe_hash)
  WHERE status IN ('open', 'sent');

CREATE INDEX listing_questions_listing_status_idx
  ON listing_questions (listing_id, status, first_asked_at DESC);

CREATE TABLE listing_faq (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id         uuid NOT NULL REFERENCES listings(id),
  field_key          text REFERENCES listing_fields(key),
  question_vi        text,
  question_en        text,
  answer_vi          text,
  answer_en          text,
  source_question_id uuid REFERENCES listing_questions(id),
  status             text NOT NULL DEFAULT 'hidden' CHECK (status IN ('published', 'hidden')),
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX listing_faq_listing_status_idx ON listing_faq (listing_id, status);

ALTER TABLE listing_questions
  ADD CONSTRAINT listing_questions_answer_faq_fkey
  FOREIGN KEY (answer_faq_id)
  REFERENCES listing_faq (id);

CREATE TABLE question_askers (
  question_id         uuid NOT NULL REFERENCES listing_questions(id),
  asker_key           text NOT NULL,
  account_id          uuid REFERENCES accounts(id),
  visitor_id          uuid,
  conversation_id     uuid, -- nullable without FK until PR2 (conversations)
  notify_email        citext,
  notify_consented_at timestamptz,
  notify_verified_at  timestamptz,
  notice_version      text,
  notice_digest       text,
  asked_at            timestamptz NOT NULL DEFAULT now(),
  notified_at         timestamptz,
  CHECK (num_nonnulls(account_id, visitor_id) = 1),
  PRIMARY KEY (question_id, asker_key)
);

CREATE TABLE notification_outbox (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_account_id uuid REFERENCES accounts(id),
  recipient_address    text,
  channel              text NOT NULL CHECK (channel IN ('atum', 'email', 'zalo')),
  template             text NOT NULL,
  payload              jsonb NOT NULL,
  dedupe_key           text NOT NULL UNIQUE,
  status               text NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'dead')),
  attempts             integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at      timestamptz NOT NULL DEFAULT now(),
  last_error           text,
  provider_message_id  text,
  claim_id             uuid,
  lease_until          timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  sent_at              timestamptz
);

CREATE INDEX notification_outbox_due_idx
  ON notification_outbox (next_attempt_at)
  WHERE status IN ('pending', 'failed');
