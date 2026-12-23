-- 013_properties_expand.sql
-- Slice E1, step 1 of 3: expand (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §1.2-1.4, §1.8).
--
-- Adds the physical home (`properties`) next to the commercial offer (`listings`).
-- Every new reference on an existing table is nullable here; 014 fills them and 015
-- makes them binding. No runtime role gets any privilege in this file.
--
-- Deferred on purpose: short IDs and `building_only` precision (E2), organizations and
-- members (E3), visibility and expiry (E4).
--
-- DEPLOY (013-015 run together): stop the old app, dump the touched tables, migrate,
-- start the new build. 014 aborts, changing nothing, if live data contradicts itself.

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Physical tables
-- ---------------------------------------------------------------------------

-- Time-ordered UUID (RFC 9562 v7). PostgreSQL 17 has no built-in generator.
CREATE FUNCTION public.mirasa_uuid_v7()
RETURNS uuid
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT encode(
    set_bit(set_bit(
      overlay(uuid_send(gen_random_uuid())
              PLACING substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
              FROM 1 FOR 6),
      52, 1), 53, 1), 'hex')::uuid
$$;

-- `slug` is an opaque placeholder until E2 assigns public ones: a legacy site key can
-- contain a unit number (the pilot's does), so it is never copied into a public column.
CREATE TABLE public.sites (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug            text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,80}$'),
  name_vi         text,
  name_en         text,
  city            text,
  district        text,
  legacy_site_key text UNIQUE,   -- listings.site_id (002)
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.buildings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id      uuid NOT NULL REFERENCES public.sites(id),
  slug         text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,80}$'),
  name         text NOT NULL CHECK (char_length(trim(name)) > 0),
  floors_total smallint CHECK (floors_total > 0),
  year_built   smallint CHECK (year_built BETWEEN 1800 AND 2200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (site_id, slug),
  UNIQUE (site_id, id)
);

CREATE TABLE public.properties (
  id                    uuid PRIMARY KEY DEFAULT public.mirasa_uuid_v7(),
  site_id               uuid NOT NULL REFERENCES public.sites(id),
  building_id           uuid,
  property_sub_type     text CHECK (property_sub_type IN
                          ('Apartment', 'Condominium', 'Townhouse', 'SingleFamilyResidence')),
  -- Privacy ceiling: an offer may be stricter, never looser.
  unit_precision        text NOT NULL DEFAULT 'floor_band'
                        CHECK (unit_precision IN ('exact', 'floor_band', 'hidden')),
  plan_status           text NOT NULL DEFAULT 'estimated'
                        CHECK (plan_status IN ('verified', 'estimated')),
  plan_source           jsonb,
  current_bundle_id     uuid,
  facts_version         integer NOT NULL DEFAULT 0 CHECK (facts_version >= 0),
  status                text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  withdrawn_at          timestamptz,
  created_by_account_id uuid REFERENCES public.accounts(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  -- The building must be on the same site.
  FOREIGN KEY (site_id, building_id) REFERENCES public.buildings (site_id, id),
  CHECK (withdrawn_at IS NULL OR status = 'archived')
);
CREATE INDEX properties_site_idx ON public.properties (site_id);
CREATE INDEX properties_building_idx ON public.properties (building_id) WHERE building_id IS NOT NULL;

CREATE TABLE public.property_private (
  property_id      uuid PRIMARY KEY REFERENCES public.properties(id),
  unit_number      text,
  unparsed_address text,
  stack            text,
  intake_job_id    uuid REFERENCES public.tour_jobs(id),
  owner_notes      text,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 2. Registry scope and fact storage
--    `entry` is the exact dossier entry (currency, frequency, units, stack, source,
--    note_ref, ...), so a dossier can be rebuilt from facts without losing anything.
--    `scope` is a constant that the composite FK checks against the registry.
-- ---------------------------------------------------------------------------
ALTER TABLE public.listing_fields
  ADD COLUMN scope text CHECK (scope IN ('property', 'listing')),
  ADD CONSTRAINT listing_fields_key_scope_key UNIQUE (key, scope);

ALTER TABLE public.listing_facts
  DROP CONSTRAINT listing_facts_provenance_check,
  ADD CONSTRAINT listing_facts_provenance_check CHECK (provenance IN (
    'owner_intake', 'owner_qa_reply', 'verified_plan', 'media_observed', 'operator', 'system_default')),
  ADD COLUMN scope text GENERATED ALWAYS AS ('listing') STORED,
  ADD COLUMN entry jsonb,
  ADD CONSTRAINT listing_facts_entry_state_check
    CHECK (entry IS NULL OR (entry ->> 'state') IS NOT DISTINCT FROM state);

CREATE TABLE public.property_facts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL REFERENCES public.properties(id),
  field_key      text NOT NULL,
  scope          text GENERATED ALWAYS AS ('property') STORED,
  state          text NOT NULL CHECK (state IN ('confirmed', 'excluded', 'unknown', 'withheld')),
  value          jsonb,
  display_vi     text,
  display_en     text,
  note_vi        text,
  note_en        text,
  provenance     text CHECK (provenance IN (
                   'owner_intake', 'owner_qa_reply', 'verified_plan', 'media_observed', 'operator', 'system_default')),
  source_ref     text,
  entry          jsonb,
  source_fact_id uuid UNIQUE REFERENCES public.listing_facts(id),   -- set on rows copied by 014
  confirmed_by   uuid REFERENCES public.accounts(id),
  confirmed_at   timestamptz,
  superseded_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (field_key, scope) REFERENCES public.listing_fields (key, scope),
  CHECK (entry IS NULL OR (entry ->> 'state') IS NOT DISTINCT FROM state),
  CHECK (
    (state = 'confirmed' AND value IS NOT NULL AND value NOT IN ('null'::jsonb, 'false'::jsonb))
    OR (state = 'excluded' AND (value IS NULL OR value = 'false'::jsonb))
    OR (state IN ('unknown', 'withheld')
        AND num_nonnulls(value, display_vi, display_en, note_vi, note_en) = 0)
  ),
  CHECK ((state IN ('confirmed', 'excluded')) = (provenance IS NOT NULL))
);
CREATE UNIQUE INDEX property_facts_current
  ON public.property_facts (property_id, field_key) WHERE superseded_at IS NULL;
CREATE INDEX property_facts_property_idx ON public.property_facts (property_id);

-- ---------------------------------------------------------------------------
-- 3. References from existing tables
-- ---------------------------------------------------------------------------
ALTER TABLE public.listings
  ADD COLUMN property_id       uuid REFERENCES public.properties(id),
  ADD COLUMN transaction_type  text CHECK (transaction_type IN ('lease', 'sale')),
  ADD COLUMN lifecycle         text CHECK (lifecycle IN
    ('draft', 'active', 'under_offer', 'paused', 'rented', 'sold', 'expired', 'archived')),
  ADD COLUMN lister_account_id uuid REFERENCES public.accounts(id);

-- listing_id stays as the immutable publication origin, never as access authority.
ALTER TABLE public.tour_bundles
  ADD COLUMN property_id  uuid REFERENCES public.properties(id),
  ADD COLUMN withdrawn_at timestamptz;   -- tombstone: never served, attached or re-promoted again
ALTER TABLE public.listing_media
  ADD COLUMN property_id uuid REFERENCES public.properties(id);

ALTER TABLE public.listing_dossiers
  ADD COLUMN property_facts_version integer CHECK (property_facts_version >= 0),
  -- NULL on historical rows: three different hash conventions were in use before E1.
  ADD COLUMN digest_scheme text CHECK (digest_scheme IN ('mirasa.canonical-json/1'));

ALTER TABLE public.listing_questions
  ADD COLUMN answer_property_fact_id uuid REFERENCES public.property_facts(id),
  ADD CONSTRAINT listing_questions_one_answer_fact
    CHECK (num_nonnulls(answer_fact_id, answer_property_fact_id) <= 1);

-- Promotion intent, recorded before objects are copied to the public bucket. It reserves
-- the IDs that make up the object prefix and protects that prefix from a purge.
CREATE TABLE public.tour_bundle_promotions (
  publication_key   text PRIMARY KEY,
  property_id       uuid NOT NULL,   -- no FK: a first publication reserves IDs before the rows exist
  listing_id        uuid NOT NULL,
  job_id            uuid REFERENCES public.tour_jobs(id),
  bundle_sha256     text NOT NULL CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
  storage_prefix    text NOT NULL,
  operator          text NOT NULL,
  expected_revision integer,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'committed', 'cancelled')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (storage_prefix = 'public/tours/' || property_id::text || '/' || bundle_sha256 || '/')
);
CREATE INDEX tour_bundle_promotions_job_idx ON public.tour_bundle_promotions (job_id);
CREATE INDEX tour_bundle_promotions_prefix_idx ON public.tour_bundle_promotions (storage_prefix);

-- ---------------------------------------------------------------------------
-- 4. Lifecycle is the source, status its projection. Writers that still set only
--    `status` are translated, and only when they actually change it, so a no-op update
--    never flattens `under_offer` into `active`.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.listings__sync_offer()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_projected text;
  v_implied   text;
  v_lifecycle_changed boolean;
  v_status_changed    boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.property_id IS NOT NULL AND NEW.property_id IS DISTINCT FROM OLD.property_id THEN
      RAISE EXCEPTION 'listings.property_id is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.transaction_type IS NOT NULL AND NEW.transaction_type IS DISTINCT FROM OLD.transaction_type THEN
      RAISE EXCEPTION 'listings.transaction_type is immutable' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  NEW.transaction_type := COALESCE(NEW.transaction_type,
    CASE NEW.property_type WHEN 'ResidentialLease' THEN 'lease' WHEN 'Residential' THEN 'sale' END);
  IF (NEW.transaction_type = 'lease') <> (NEW.property_type = 'ResidentialLease') THEN
    RAISE EXCEPTION 'listings.property_type must match transaction_type' USING ERRCODE = 'check_violation';
  END IF;
  NEW.lister_account_id := COALESCE(NEW.lister_account_id, NEW.owner_account_id);

  v_projected := CASE NEW.lifecycle
    WHEN 'active' THEN 'published' WHEN 'under_offer' THEN 'published'
    WHEN 'rented' THEN 'closed'    WHEN 'sold' THEN 'closed'
    WHEN 'expired' THEN 'archived' ELSE NEW.lifecycle END;
  v_implied := CASE NEW.status
    WHEN 'published' THEN 'active'
    WHEN 'closed' THEN CASE NEW.transaction_type WHEN 'sale' THEN 'sold' ELSE 'rented' END
    ELSE NEW.status END;

  IF TG_OP = 'INSERT' THEN
    IF NEW.lifecycle IS NULL THEN
      NEW.lifecycle := v_implied;
    ELSIF NEW.status = 'draft' THEN   -- the column default
      NEW.status := v_projected;
    ELSIF NEW.status IS DISTINCT FROM v_projected THEN
      RAISE EXCEPTION 'listings.status contradicts lifecycle' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  v_lifecycle_changed := NEW.lifecycle IS NOT NULL AND NEW.lifecycle IS DISTINCT FROM OLD.lifecycle;
  v_status_changed := NEW.status IS DISTINCT FROM OLD.status;
  IF v_lifecycle_changed AND v_status_changed AND NEW.status IS DISTINCT FROM v_projected THEN
    RAISE EXCEPTION 'listings.status contradicts lifecycle' USING ERRCODE = 'check_violation';
  ELSIF v_lifecycle_changed THEN
    NEW.status := v_projected;
  ELSIF v_status_changed OR OLD.lifecycle IS NULL THEN
    NEW.lifecycle := v_implied;
  ELSE
    NEW.lifecycle := OLD.lifecycle;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER listings_sync_offer
  BEFORE INSERT OR UPDATE ON public.listings
  FOR EACH ROW EXECUTE FUNCTION public.listings__sync_offer();

-- ---------------------------------------------------------------------------
-- 5. Private helpers shared by the backfill (014) and the commands (015)
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.site__ensure(p_key text, p_name text, p_city text, p_district text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_id uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.sites (id, slug, name_vi, name_en, city, district, legacy_site_key)
  VALUES (v_id, 'site-' || left(replace(v_id::text, '-', ''), 12), p_name, p_name, p_city, p_district, p_key)
  ON CONFLICT (legacy_site_key) DO NOTHING;
  SELECT s.id INTO STRICT v_id FROM public.sites s WHERE s.legacy_site_key = p_key;
  RETURN v_id;
END;
$$;

CREATE FUNCTION public.building__ensure(p_site_id uuid, p_name text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_name text := NULLIF(trim(p_name), '');
  v_slug text;
  v_id   uuid;
BEGIN
  IF v_name IS NULL THEN RETURN NULL; END IF;
  -- Names with Vietnamese letters get a stable hash instead of a mangled slug.
  v_slug := CASE WHEN v_name ~ '^[A-Za-z0-9 ._-]*[A-Za-z0-9][A-Za-z0-9 ._-]*$' AND length(v_name) <= 80
    THEN trim(BOTH '-' FROM regexp_replace(lower(v_name), '[^a-z0-9]+', '-', 'g'))
    ELSE 'b-' || left(md5(lower(v_name)), 12) END;
  INSERT INTO public.buildings (site_id, slug, name) VALUES (p_site_id, v_slug, v_name)
  ON CONFLICT (site_id, slug) DO NOTHING;
  SELECT b.id INTO STRICT v_id FROM public.buildings b WHERE b.site_id = p_site_id AND b.slug = v_slug;
  RETURN v_id;
END;
$$;

-- The dossier entry for a fact row: the stored one, or rebuilt from the typed columns.
CREATE FUNCTION public.fact__entry(
  p_entry jsonb, p_state text, p_value jsonb, p_provenance text,
  p_display_vi text, p_display_en text, p_note_vi text, p_note_en text,
  p_source_ref text, p_confirmed_at timestamptz
)
RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT CASE
    WHEN p_entry IS NOT NULL THEN p_entry
    WHEN p_state IN ('unknown', 'withheld') THEN jsonb_build_object('state', p_state)
    ELSE jsonb_strip_nulls(jsonb_build_object(
      'state', p_state,
      'value', p_value,
      'provenance', p_provenance,
      'confirmed_at', to_char(p_confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
      'source_ref', p_source_ref,
      'display', CASE WHEN num_nonnulls(p_display_vi, p_display_en) > 0 THEN jsonb_build_object(
        'vi', COALESCE(p_display_vi, p_display_en), 'en', COALESCE(p_display_en, p_display_vi)) END,
      'note', CASE WHEN num_nonnulls(p_note_vi, p_note_en) > 0 THEN jsonb_build_object(
        'vi', COALESCE(p_note_vi, p_note_en), 'en', COALESCE(p_note_en, p_note_vi)) END))
  END
$$;

-- Supersede and insert one fact in the table its registry scope names. An identical
-- current fact is left alone. The caller holds the property lock.
CREATE FUNCTION public.fact__write(
  p_property_id uuid, p_listing_id uuid, p_field_key text, p_entry jsonb,
  p_confirmed_by uuid, p_confirmed_at timestamptz, p_now timestamptz
)
RETURNS TABLE (fact_id uuid, fact_scope text, changed boolean)
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_scope text;
  v_state text := p_entry ->> 'state';
  v_known boolean := (p_entry ->> 'state') IN ('confirmed', 'excluded');
  v_value jsonb;
  v_note  jsonb := p_entry -> 'note';
  v_type  text;
  v_freq  text := p_entry ->> 'frequency';
  v_id    uuid;
BEGIN
  SELECT f.scope INTO v_scope FROM public.listing_fields f WHERE f.key = p_field_key;
  IF v_scope IS NULL THEN
    RAISE EXCEPTION 'fact: field % is not in the registry', p_field_key USING ERRCODE = '22023';
  END IF;
  IF v_state IS NULL OR v_state NOT IN ('confirmed', 'excluded', 'unknown', 'withheld') THEN
    RAISE EXCEPTION 'fact: field % has an invalid state', p_field_key USING ERRCODE = '22023';
  END IF;
  IF p_field_key = 'list_price' AND v_state = 'confirmed' THEN
    SELECT l.transaction_type INTO v_type FROM public.listings l WHERE l.id = p_listing_id;
    IF (v_type = 'sale' AND v_freq IS DISTINCT FROM 'OneTime') OR (v_type = 'lease' AND v_freq <> 'Monthly') THEN
      RAISE EXCEPTION 'fact: list_price frequency does not match the transaction type' USING ERRCODE = '22023';
    END IF;
  END IF;

  v_value := CASE
    WHEN v_state = 'confirmed' THEN p_entry -> 'value'
    WHEN v_state = 'excluded' AND p_entry -> 'value' = 'false'::jsonb THEN 'false'::jsonb END;

  IF v_scope = 'property' THEN
    SELECT f.id INTO v_id FROM public.property_facts f
     WHERE f.property_id = p_property_id AND f.field_key = p_field_key AND f.superseded_at IS NULL
       AND public.fact__entry(f.entry, f.state, f.value, f.provenance, f.display_vi, f.display_en,
                              f.note_vi, f.note_en, f.source_ref, f.confirmed_at) = p_entry;
    IF FOUND THEN RETURN QUERY SELECT v_id, v_scope, false; RETURN; END IF;
    UPDATE public.property_facts f SET superseded_at = p_now
     WHERE f.property_id = p_property_id AND f.field_key = p_field_key AND f.superseded_at IS NULL;
    INSERT INTO public.property_facts (property_id, field_key, state, value, provenance, source_ref, entry,
      display_vi, display_en, note_vi, note_en, confirmed_by, confirmed_at, created_at)
    VALUES (p_property_id, p_field_key, v_state, v_value,
      CASE WHEN v_known THEN p_entry ->> 'provenance' END, p_entry ->> 'source_ref', p_entry,
      p_entry #>> '{display,vi}', p_entry #>> '{display,en}',
      CASE jsonb_typeof(v_note) WHEN 'string' THEN v_note #>> '{}' ELSE v_note ->> 'vi' END,
      CASE jsonb_typeof(v_note) WHEN 'string' THEN v_note #>> '{}' ELSE v_note ->> 'en' END,
      CASE WHEN v_known THEN p_confirmed_by END, CASE WHEN v_known THEN p_confirmed_at END, p_now)
    RETURNING id INTO v_id;
  ELSE
    SELECT f.id INTO v_id FROM public.listing_facts f
     WHERE f.listing_id = p_listing_id AND f.field_key = p_field_key AND f.superseded_at IS NULL
       AND public.fact__entry(f.entry, f.state, f.value, f.provenance, f.display_vi, f.display_en,
                              f.note_vi, f.note_en, f.source_ref, f.confirmed_at) = p_entry;
    IF FOUND THEN RETURN QUERY SELECT v_id, v_scope, false; RETURN; END IF;
    UPDATE public.listing_facts f SET superseded_at = p_now
     WHERE f.listing_id = p_listing_id AND f.field_key = p_field_key AND f.superseded_at IS NULL;
    INSERT INTO public.listing_facts (listing_id, field_key, state, value, provenance, source_ref, entry,
      display_vi, display_en, note_vi, note_en, confirmed_by, confirmed_at, created_at)
    VALUES (p_listing_id, p_field_key, v_state, v_value,
      CASE WHEN v_known THEN p_entry ->> 'provenance' END, p_entry ->> 'source_ref', p_entry,
      p_entry #>> '{display,vi}', p_entry #>> '{display,en}',
      CASE jsonb_typeof(v_note) WHEN 'string' THEN v_note #>> '{}' ELSE v_note ->> 'vi' END,
      CASE jsonb_typeof(v_note) WHEN 'string' THEN v_note #>> '{}' ELSE v_note ->> 'en' END,
      CASE WHEN v_known THEN p_confirmed_by END, CASE WHEN v_known THEN p_confirmed_at END, p_now)
    RETURNING id INTO v_id;
  END IF;
  RETURN QUERY SELECT v_id, v_scope, true;
END;
$$;

-- Import whatever only the current dossier knows. The pilot was published before facts
-- were stored, so without this the first rebuild would drop most of its content.
-- Returns the number of property facts added.
CREATE FUNCTION public.listing__adopt_dossier(p_listing_id uuid, p_now timestamptz)
RETURNS integer
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_property_id uuid;
  v_body        jsonb;
  v_created     timestamptz;
  v_field       record;
  v_scope       text;
  v_added       integer := 0;
BEGIN
  SELECT l.property_id, d.body, d.created_at INTO v_property_id, v_body, v_created
    FROM public.listings l
    JOIN public.listing_dossiers d ON d.listing_id = l.id AND d.version = l.dossier_version
   WHERE l.id = p_listing_id;
  IF NOT FOUND THEN RETURN 0; END IF;

  FOR v_field IN
    SELECT e.key, e.value
      FROM jsonb_each(CASE WHEN jsonb_typeof(v_body -> 'fields') = 'object' THEN v_body -> 'fields' ELSE '{}' END) e
     WHERE NOT EXISTS (SELECT 1 FROM public.property_facts f
                        WHERE f.property_id = v_property_id AND f.field_key = e.key AND f.superseded_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM public.listing_facts f
                        WHERE f.listing_id = p_listing_id AND f.field_key = e.key AND f.superseded_at IS NULL)
     ORDER BY e.key
  LOOP
    SELECT w.fact_scope INTO v_scope
      FROM public.fact__write(v_property_id, p_listing_id, v_field.key, v_field.value, NULL, v_created, p_now) w;
    IF v_scope = 'property' THEN v_added := v_added + 1; END IF;
  END LOOP;

  INSERT INTO public.listing_faq (id, listing_id, field_key, question_vi, question_en, answer_vi, answer_en, status, created_at)
  SELECT CASE WHEN q ->> 'id' ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
              THEN (q ->> 'id')::uuid ELSE md5(p_listing_id::text || ':' || (q ->> 'id'))::uuid END,
         p_listing_id, q ->> 'field_key',
         q #>> '{question,vi}', q #>> '{question,en}', q #>> '{answer,vi}', q #>> '{answer,en}',
         'published', (q ->> 'answered_at')::timestamptz
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_body -> 'faq') = 'array' THEN v_body -> 'faq' ELSE '[]' END) q
  ON CONFLICT (id) DO NOTHING;
  RETURN v_added;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Nothing here is reachable by a runtime role
-- ---------------------------------------------------------------------------
REVOKE ALL ON
  public.sites, public.buildings, public.properties, public.property_private,
  public.property_facts, public.tour_bundle_promotions
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;

REVOKE ALL ON FUNCTION
  public.mirasa_uuid_v7(),
  public.listings__sync_offer(),
  public.site__ensure(text, text, text, text),
  public.building__ensure(uuid, text),
  public.fact__entry(jsonb, text, jsonb, text, text, text, text, text, text, timestamptz),
  public.fact__write(uuid, uuid, text, jsonb, uuid, timestamptz, timestamptz),
  public.listing__adopt_dossier(uuid, timestamptz)
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;

DO $$
DECLARE
  v_role  text;
  v_table text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_app', 'mirasa_auth', 'mirasa_ops'] LOOP
    FOREACH v_table IN ARRAY ARRAY['sites', 'buildings', 'properties', 'property_private', 'property_facts', 'tour_bundle_promotions'] LOOP
      IF has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT, INSERT, UPDATE, REFERENCES')
         OR has_table_privilege(v_role, 'public.' || v_table, 'DELETE, TRUNCATE, TRIGGER') THEN
        RAISE EXCEPTION '013: % has a privilege on new table %', v_role, v_table;
      END IF;
    END LOOP;
  END LOOP;
END;
$$;
