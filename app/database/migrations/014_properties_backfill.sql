-- 014_properties_backfill.sql
-- Slice E1, step 2 of 3: backfill and reconcile
-- (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §1.3, §1.6, §1.8).
--
-- Every existing listing gets a property with the SAME id. Its bundles already live at
-- public/tours/<listing id>/<sha>/, so that prefix becomes the property prefix and no
-- object moves. Slugs, listing IDs, stored dossiers and their digests are not written;
-- the assertions at the end compare them before and after.
--
-- Facts are reconciled against what is actually published. Where the current dossier, the
-- fact rows, the hot columns and the private row disagree, the migration stops and names
-- the listing, field and reason (never the value). It does not pick a winner.
--
-- Running this file again changes nothing: only listings without a property are processed.

SET LOCAL lock_timeout = '5s';

-- Writers wait, readers do not. The compatibility triggers in section 4 are installed
-- before the lock is released, so no legacy write can fall between 014 and 015.
LOCK TABLE
  public.listings, public.listing_private, public.listing_facts, public.listing_fields,
  public.listing_dossiers, public.tour_bundles, public.listing_media,
  public.listing_questions, public.listing_faq
IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE e1_todo ON COMMIT DROP AS
  SELECT l.id FROM public.listings l WHERE l.property_id IS NULL;

CREATE TEMP TABLE e1_before ON COMMIT DROP AS
  SELECT 'dossier' AS kind, d.listing_id::text || ':' || d.version AS key,
         md5(d.body::text || d.sha256 || d.created_at::text) AS digest
    FROM public.listing_dossiers d
  UNION ALL
  SELECT 'bundle', b.id::text, md5((to_jsonb(b) - 'property_id' - 'withdrawn_at')::text) FROM public.tour_bundles b
  UNION ALL
  SELECT 'media', m.id::text, md5((to_jsonb(m) - 'property_id')::text) FROM public.listing_media m
  UNION ALL
  SELECT 'listing', l.id::text,
         md5((to_jsonb(l) - 'property_id' - 'transaction_type' - 'lifecycle' - 'lister_account_id')::text)
    FROM public.listings l
  UNION ALL
  SELECT 'question', q.id::text, md5(to_jsonb(q)::text) FROM public.listing_questions q;

-- ---------------------------------------------------------------------------
-- 1. Registry scope: one home per field, every key listed (§1.3).
--    Furnishing, parking, fees and policies are terms of an offer. The title status and
--    everything measured or located belongs to the home.
-- ---------------------------------------------------------------------------
UPDATE public.listing_fields f
   SET scope = m.scope
  FROM (VALUES
    ('property_sub_type', 'property'), ('living_area', 'property'), ('bedrooms_total', 'property'),
    ('bathrooms_total_integer', 'property'), ('floor_level', 'property'), ('floor_band', 'property'),
    ('unit_number', 'property'), ('balcony_direction', 'property'), ('main_door_direction', 'property'),
    ('plan_status', 'property'), ('building_name', 'property'), ('subdivision_name', 'property'),
    ('stories_total', 'property'), ('building_amenities', 'property'), ('city', 'property'),
    ('district', 'property'), ('ward', 'property'), ('legal_status', 'property'),
    ('property_type', 'listing'), ('list_price', 'listing'), ('deposit_months', 'listing'),
    ('advance_payment_months', 'listing'), ('taxes_and_fees_included', 'listing'),
    ('fee_responsibility_note', 'listing'), ('management_fee_vnd', 'listing'), ('utilities', 'listing'),
    ('min_lease_months', 'listing'), ('availability_date', 'listing'), ('furnishing_level', 'listing'),
    ('furniture_items', 'listing'), ('appliance_items', 'listing'), ('parking_policy', 'listing'),
    ('parking_total', 'listing'), ('pet_policy', 'listing'), ('foreigner_registration_supported', 'listing'),
    ('smoking_policy', 'listing'), ('sublease_policy', 'listing')
  ) AS m(key, scope)
 WHERE f.key = m.key AND f.scope IS NULL;

DO $$
DECLARE v_missing text;
BEGIN
  SELECT string_agg(f.key, ', ' ORDER BY f.key) INTO v_missing FROM public.listing_fields f WHERE f.scope IS NULL;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '014: registry keys without a scope: %', v_missing;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Find contradictions before writing anything
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE e1_sources ON COMMIT DROP AS
  WITH current_dossier AS (
    SELECT l.id AS listing_id, d.body
      FROM e1_todo t
      JOIN public.listings l ON l.id = t.id
      LEFT JOIN public.listing_dossiers d ON d.listing_id = l.id AND d.version = l.dossier_version
  ), keys AS (
    SELECT c.listing_id, k.key FROM current_dossier c, jsonb_object_keys(COALESCE(c.body -> 'fields', '{}')) AS k(key)
    UNION
    SELECT f.listing_id, f.field_key FROM public.listing_facts f JOIN e1_todo t ON t.id = f.listing_id
     WHERE f.superseded_at IS NULL
  )
  SELECT k.listing_id, k.key,
         r.key IS NOT NULL                               AS registered,
         c.body IS NOT NULL                              AS has_dossier,
         c.body -> 'fields' -> k.key                     AS dossier,
         f.id IS NOT NULL                                AS has_fact,
         f.state                                         AS fact_state,
         f.value                                         AS fact_value,
         f.provenance                                    AS fact_provenance,
         r.value_kind,
         NULLIF(to_jsonb(l) -> r.hot_column, 'null'::jsonb) AS hot,
         k.key IN ('unit_number', 'floor_level') AND l.unit_precision <> 'exact' AS private_here,
         p.unit_number, p.stack
    FROM keys k
    JOIN public.listings l ON l.id = k.listing_id
    JOIN current_dossier c ON c.listing_id = k.listing_id
    LEFT JOIN public.listing_fields r ON r.key = k.key
    LEFT JOIN public.listing_facts f ON f.listing_id = k.listing_id AND f.field_key = k.key AND f.superseded_at IS NULL
    LEFT JOIN public.listing_private p ON p.listing_id = k.listing_id;

DO $$
DECLARE v_conflicts text;
BEGIN
  WITH s AS (
    SELECT *,
           COALESCE(dossier ->> 'state', fact_state) AS state,
           CASE WHEN dossier IS NOT NULL THEN dossier -> 'value' ELSE fact_value END AS value
      FROM e1_sources
  ), found AS (
    SELECT listing_id, key AS item, 'field is not in the registry' AS reason FROM s WHERE NOT registered
    UNION ALL
    SELECT listing_id, key, 'published dossier and fact row disagree' FROM s
     WHERE has_fact AND dossier IS NOT NULL
       AND NOT (private_here AND dossier ->> 'state' = 'withheld')
       AND (dossier ->> 'state' IS DISTINCT FROM fact_state
            OR (fact_state = 'confirmed' AND dossier -> 'value' IS DISTINCT FROM fact_value)
            OR dossier ->> 'provenance' IS DISTINCT FROM fact_provenance)
    UNION ALL
    SELECT listing_id, key, 'fact row is missing from the published dossier' FROM s
     WHERE has_fact AND has_dossier AND dossier IS NULL AND NOT private_here
    UNION ALL
    SELECT listing_id, key, 'hot column and fact disagree' FROM s
     WHERE hot IS NOT NULL
       AND NOT COALESCE(CASE state
         WHEN 'withheld' THEN true
         WHEN 'excluded' THEN hot = 'false'::jsonb
         WHEN 'unknown' THEN key = 'plan_status' AND hot = '"estimated"'::jsonb
         WHEN 'confirmed' THEN hot = CASE WHEN value_kind = 'item_list' AND jsonb_typeof(value) = 'array'
           THEN (SELECT jsonb_agg(CASE jsonb_typeof(i) WHEN 'object' THEN i -> 'item' ELSE i END ORDER BY n)
                   FROM jsonb_array_elements(value) WITH ORDINALITY AS e(i, n))
           ELSE value END
       END, false)
    UNION ALL
    SELECT listing_id, key, 'unit differs from the private row' FROM s
     WHERE key = 'unit_number' AND state = 'confirmed' AND unit_number IS NOT NULL
       AND trim(value #>> '{}') IS DISTINCT FROM trim(unit_number)
    UNION ALL
    SELECT listing_id, key, 'plan stack differs from the private row' FROM s
     WHERE key = 'plan_status' AND dossier ->> 'stack' IS NOT NULL AND stack IS NOT NULL
       AND trim(dossier ->> 'stack') IS DISTINCT FROM trim(stack)
    UNION ALL
    SELECT b.listing_id, 'bundle v' || b.version, 'storage prefix is not listing id plus sha'
      FROM public.tour_bundles b JOIN e1_todo t ON t.id = b.listing_id
     WHERE b.storage_prefix IS DISTINCT FROM 'public/tours/' || b.listing_id::text || '/' || b.content_sha256 || '/'
    UNION ALL
    SELECT q.listing_id, 'faq', 'published FAQ row is missing from the published dossier'
      FROM public.listing_faq q
      JOIN e1_todo t ON t.id = q.listing_id
      JOIN public.listings l ON l.id = q.listing_id
      JOIN public.listing_dossiers d ON d.listing_id = l.id AND d.version = l.dossier_version
     WHERE q.status = 'published'
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(d.body -> 'faq', '[]')) e WHERE e ->> 'id' = q.id::text)
  )
  SELECT string_agg(format('%s %s: %s', listing_id, item, reason), '; ' ORDER BY listing_id, item, reason)
    INTO v_conflicts FROM found;
  IF v_conflicts IS NOT NULL THEN
    RAISE EXCEPTION '014: live data contradicts itself, nothing was changed. Resolve and re-run: %', v_conflicts;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Backfill
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  l            public.listings%ROWTYPE;
  v_fields     jsonb;
  v_site_id    uuid;
  v_now        timestamptz := now();
BEGIN
  FOR l IN SELECT x.* FROM public.listings x JOIN e1_todo t ON t.id = x.id ORDER BY x.id LOOP
    SELECT COALESCE(d.body -> 'fields', '{}') INTO v_fields
      FROM public.listing_dossiers d WHERE d.listing_id = l.id AND d.version = l.dossier_version;
    v_fields := COALESCE(v_fields, '{}');

    v_site_id := public.site__ensure(l.site_id,
      COALESCE(l.subdivision_name, v_fields #>> '{subdivision_name,value}'),
      COALESCE(l.city, v_fields #>> '{city,value}'),
      COALESCE(l.district, v_fields #>> '{district,value}'));

    INSERT INTO public.properties (id, site_id, building_id, property_sub_type, unit_precision,
      plan_status, plan_source, facts_version, created_by_account_id, created_at)
    VALUES (l.id, v_site_id,
      public.building__ensure(v_site_id, COALESCE(l.building_name, v_fields #>> '{building_name,value}')),
      l.property_sub_type, l.unit_precision, l.plan_status, l.plan_source, 1, l.owner_account_id, l.created_at);

    INSERT INTO public.property_private (property_id, unit_number, unparsed_address, stack, intake_job_id, owner_notes)
    SELECT p.listing_id, p.unit_number, p.unparsed_address, p.stack, p.intake_job_id, p.owner_notes
      FROM public.listing_private p WHERE p.listing_id = l.id;

    UPDATE public.tour_bundles b SET property_id = l.id WHERE b.listing_id = l.id;
    UPDATE public.listing_media m SET property_id = l.id WHERE m.listing_id = l.id;
    -- The sync trigger (013) derives lifecycle, transaction type and lister.
    UPDATE public.listings x SET property_id = l.id WHERE x.id = l.id;
    UPDATE public.properties p SET current_bundle_id = l.current_bundle_id WHERE p.id = l.id;

    -- Offer facts keep their rows and gain the lossless entry.
    UPDATE public.listing_facts f SET entry = v_fields -> f.field_key
      FROM public.listing_fields r
     WHERE f.listing_id = l.id AND f.superseded_at IS NULL AND r.key = f.field_key AND r.scope = 'listing'
       AND v_fields ? f.field_key AND f.entry IS NULL;

    -- Physical facts are copied with their history. The originals stay as targets of
    -- listing_questions.answer_fact_id, superseded so they are no longer current.
    INSERT INTO public.property_facts (property_id, field_key, state, value, display_vi, display_en, note_vi, note_en,
      provenance, source_ref, entry, source_fact_id, confirmed_by, confirmed_at, superseded_at, created_at)
    SELECT l.id, f.field_key, f.state, f.value, f.display_vi, f.display_en, f.note_vi, f.note_en,
           f.provenance, f.source_ref,
           CASE WHEN f.superseded_at IS NULL AND v_fields -> f.field_key ->> 'state' = f.state
                THEN v_fields -> f.field_key END,
           f.id, f.confirmed_by, f.confirmed_at, f.superseded_at, f.created_at
      FROM public.listing_facts f JOIN public.listing_fields r ON r.key = f.field_key
     WHERE f.listing_id = l.id AND r.scope = 'property';
    UPDATE public.listing_facts f SET superseded_at = v_now
      FROM public.listing_fields r
     WHERE f.listing_id = l.id AND f.superseded_at IS NULL AND r.key = f.field_key AND r.scope = 'property';

    PERFORM public.listing__adopt_dossier(l.id, v_now);

    -- Only the current snapshot is known to match these facts; older ones stay NULL.
    UPDATE public.listing_dossiers d SET property_facts_version = 1
     WHERE d.listing_id = l.id AND d.version = l.dossier_version;
  END LOOP;

  -- Until now "withdrawn" lived only in audit details. The objects behind these bundles
  -- were deleted at the time, so they must never be attached again.
  UPDATE public.tour_bundles b SET withdrawn_at = a.withdrawn_at
    FROM (
      SELECT x.id, min(e.created_at) AS withdrawn_at
        FROM public.audit_events e
       CROSS JOIN LATERAL (
         SELECT e.detail ->> 'withdrawn_bundle_id' AS id
         UNION SELECT jsonb_array_elements_text(
           CASE WHEN jsonb_typeof(e.detail -> 'withdrawn_bundle_ids') = 'array'
                THEN e.detail -> 'withdrawn_bundle_ids' ELSE '[]' END)) x
       WHERE e.action = 'ops.listing.unpublish' AND x.id IS NOT NULL
       GROUP BY x.id
    ) a
   WHERE b.id::text = a.id AND b.withdrawn_at IS NULL AND b.listing_id IN (SELECT t.id FROM e1_todo t);
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Compatibility for writers that do not know about properties (seed SQL, the previous
--    build until it is stopped). They keep working, and nothing they write is lost.
-- ---------------------------------------------------------------------------

-- An offer inserted without a home gets its own, under the same ID as in the backfill.
CREATE OR REPLACE FUNCTION public.listings__default_property()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_site_id uuid;
BEGIN
  IF NEW.property_id IS NULL THEN
    v_site_id := public.site__ensure(NEW.site_id, NEW.subdivision_name, NEW.city, NEW.district);
    INSERT INTO public.properties (id, site_id, building_id, property_sub_type, unit_precision,
      plan_status, plan_source, created_by_account_id)
    VALUES (NEW.id, v_site_id, public.building__ensure(v_site_id, NEW.building_name), NEW.property_sub_type,
      NEW.unit_precision, NEW.plan_status, NEW.plan_source, NEW.owner_account_id);
    NEW.property_id := NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.property__default_from_listing()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.property_id IS NULL THEN
    SELECT l.property_id INTO NEW.property_id FROM public.listings l WHERE l.id = NEW.listing_id;
  END IF;
  RETURN NEW;
END;
$$;

-- property_private is the only authority. Physical values written to the old table are
-- forwarded, and a contradiction is refused rather than stored twice.
CREATE OR REPLACE FUNCTION public.listing_private__forward()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_property_id uuid;
BEGIN
  SELECT l.property_id INTO v_property_id FROM public.listings l WHERE l.id = NEW.listing_id;
  INSERT INTO public.property_private AS p (property_id, unit_number, unparsed_address, stack, intake_job_id, owner_notes)
  VALUES (v_property_id, NEW.unit_number, NEW.unparsed_address, NEW.stack, NEW.intake_job_id, NEW.owner_notes)
  ON CONFLICT (property_id) DO UPDATE
    SET unit_number      = COALESCE(p.unit_number, EXCLUDED.unit_number),
        unparsed_address = COALESCE(p.unparsed_address, EXCLUDED.unparsed_address),
        stack            = COALESCE(p.stack, EXCLUDED.stack),
        intake_job_id    = COALESCE(p.intake_job_id, EXCLUDED.intake_job_id),
        owner_notes      = COALESCE(p.owner_notes, EXCLUDED.owner_notes);
  PERFORM 1 FROM public.property_private p
    WHERE p.property_id = v_property_id
      AND (NEW.unit_number IS NULL OR p.unit_number = NEW.unit_number)
      AND (NEW.stack IS NULL OR p.stack = NEW.stack);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'listing_private contradicts property_private; write property_private instead'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

-- A snapshot stored without a facts version is taken as compiled from the current facts.
-- Commands in 015 always state the version.
CREATE OR REPLACE FUNCTION public.listing_dossiers__default_version()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.property_facts_version IS NULL THEN
    SELECT p.facts_version INTO NEW.property_facts_version
      FROM public.listings l JOIN public.properties p ON p.id = l.property_id WHERE l.id = NEW.listing_id;
  END IF;
  RETURN NEW;
END;
$$;

-- An answer points at a fact of its own listing or home, for its own field. Rows answered
-- before E1 keep their old pointer: only changes are checked.
CREATE OR REPLACE FUNCTION public.listing_questions__check_answer()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.answer_fact_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.answer_fact_id IS DISTINCT FROM OLD.answer_fact_id) THEN
    PERFORM 1 FROM public.listing_facts f JOIN public.listing_fields r ON r.key = f.field_key
      WHERE f.id = NEW.answer_fact_id AND f.listing_id = NEW.listing_id
        AND f.field_key = NEW.field_key AND r.scope = 'listing';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'answer_fact_id must be an offer fact of the same listing and field' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.answer_property_fact_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.answer_property_fact_id IS DISTINCT FROM OLD.answer_property_fact_id) THEN
    PERFORM 1 FROM public.property_facts f JOIN public.listings l ON l.property_id = f.property_id
      WHERE f.id = NEW.answer_property_fact_id AND l.id = NEW.listing_id AND f.field_key = NEW.field_key;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'answer_property_fact_id must be a fact of the same home and field' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER listings_default_property
  BEFORE INSERT ON public.listings
  FOR EACH ROW EXECUTE FUNCTION public.listings__default_property();
CREATE OR REPLACE TRIGGER tour_bundles_default_property
  BEFORE INSERT ON public.tour_bundles
  FOR EACH ROW EXECUTE FUNCTION public.property__default_from_listing();
CREATE OR REPLACE TRIGGER listing_media_default_property
  BEFORE INSERT ON public.listing_media
  FOR EACH ROW EXECUTE FUNCTION public.property__default_from_listing();
CREATE OR REPLACE TRIGGER listing_private_forward
  AFTER INSERT OR UPDATE ON public.listing_private
  FOR EACH ROW EXECUTE FUNCTION public.listing_private__forward();
CREATE OR REPLACE TRIGGER listing_dossiers_default_version
  BEFORE INSERT ON public.listing_dossiers
  FOR EACH ROW EXECUTE FUNCTION public.listing_dossiers__default_version();
CREATE OR REPLACE TRIGGER listing_questions_check_answer
  BEFORE INSERT OR UPDATE ON public.listing_questions
  FOR EACH ROW EXECUTE FUNCTION public.listing_questions__check_answer();

REVOKE ALL ON FUNCTION
  public.listings__default_property(),
  public.property__default_from_listing(),
  public.listing_private__forward(),
  public.listing_dossiers__default_version(),
  public.listing_questions__check_answer()
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;

-- From here a physical field cannot be stored as an offer fact, and a key in use cannot
-- change scope. NOT VALID because the superseded originals above are kept on purpose.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = 'public.listing_facts'::regclass AND conname = 'listing_facts_scope_fkey') THEN
    ALTER TABLE public.listing_facts
      ADD CONSTRAINT listing_facts_scope_fkey FOREIGN KEY (field_key, scope)
      REFERENCES public.listing_fields (key, scope) NOT VALID;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Prove the result
-- ---------------------------------------------------------------------------
DO $$
DECLARE v_bad bigint;
BEGIN
  -- 5a. Nothing a reader can see was changed, added or lost.
  SELECT count(*) INTO v_bad FROM (
    SELECT 'dossier' AS kind, d.listing_id::text || ':' || d.version AS key,
           md5(d.body::text || d.sha256 || d.created_at::text) AS digest FROM public.listing_dossiers d
    UNION ALL SELECT 'bundle', b.id::text, md5((to_jsonb(b) - 'property_id' - 'withdrawn_at')::text) FROM public.tour_bundles b
    UNION ALL SELECT 'media', m.id::text, md5((to_jsonb(m) - 'property_id')::text) FROM public.listing_media m
    UNION ALL SELECT 'listing', l.id::text,
      md5((to_jsonb(l) - 'property_id' - 'transaction_type' - 'lifecycle' - 'lister_account_id')::text) FROM public.listings l
    UNION ALL SELECT 'question', q.id::text, md5(to_jsonb(q)::text) FROM public.listing_questions q
  ) a FULL JOIN e1_before b USING (kind, key)
  WHERE a.digest IS DISTINCT FROM b.digest;
  IF v_bad > 0 THEN RAISE EXCEPTION '014: % existing rows changed', v_bad; END IF;

  -- 5b. Every offer has a home and a complete set of new columns.
  SELECT count(*) INTO v_bad FROM public.listings l LEFT JOIN public.properties p ON p.id = l.property_id
   WHERE p.id IS NULL OR num_nulls(l.lifecycle, l.transaction_type, l.lister_account_id) > 0
      OR (l.id IN (SELECT t.id FROM e1_todo t) AND (p.id <> l.id OR p.current_bundle_id IS DISTINCT FROM l.current_bundle_id));
  IF v_bad > 0 THEN RAISE EXCEPTION '014: % listings are not linked correctly', v_bad; END IF;

  -- 5c. Stored prefixes already are property prefixes.
  SELECT count(*) INTO v_bad FROM public.tour_bundles b
   WHERE b.property_id IS NULL
      OR b.storage_prefix IS DISTINCT FROM 'public/tours/' || b.property_id::text || '/' || b.content_sha256 || '/';
  IF v_bad > 0 THEN RAISE EXCEPTION '014: % bundles do not match their property prefix', v_bad; END IF;
  SELECT count(*) INTO v_bad FROM public.listing_media m JOIN public.tour_bundles b ON b.id = m.bundle_id
   WHERE m.property_id IS DISTINCT FROM b.property_id;
  IF v_bad > 0 THEN RAISE EXCEPTION '014: % media rows are on the wrong property', v_bad; END IF;

  -- 5d. Private identity was copied exactly.
  SELECT count(*) INTO v_bad FROM public.listing_private s
    LEFT JOIN public.property_private p ON p.property_id = s.listing_id
   WHERE s.listing_id IN (SELECT t.id FROM e1_todo t)
     AND (p.unit_number, p.unparsed_address, p.stack, p.intake_job_id, p.owner_notes)
         IS DISTINCT FROM (s.unit_number, s.unparsed_address, s.stack, s.intake_job_id, s.owner_notes);
  IF v_bad > 0 THEN RAISE EXCEPTION '014: % private rows differ', v_bad; END IF;

  -- 5e. Every physical fact row has its copy, and none is still current as an offer fact.
  SELECT count(*) INTO v_bad
    FROM public.listing_facts f
    JOIN public.listing_fields r ON r.key = f.field_key AND r.scope = 'property'
    LEFT JOIN public.property_facts p ON p.source_fact_id = f.id
   WHERE f.superseded_at IS NULL OR p.id IS NULL
      OR (p.field_key, p.state, p.value, p.provenance, p.source_ref, p.confirmed_by, p.confirmed_at, p.created_at)
         IS DISTINCT FROM (f.field_key, f.state, f.value, f.provenance, f.source_ref, f.confirmed_by, f.confirmed_at, f.created_at);
  IF v_bad > 0 THEN RAISE EXCEPTION '014: % physical facts were not migrated', v_bad; END IF;

  -- 5f. The facts reproduce every field of the current dossier.
  SELECT count(*) INTO v_bad
    FROM e1_sources s
    LEFT JOIN public.property_facts p ON p.property_id = s.listing_id AND p.field_key = s.key AND p.superseded_at IS NULL
    LEFT JOIN public.listing_facts f ON f.listing_id = s.listing_id AND f.field_key = s.key AND f.superseded_at IS NULL
   WHERE s.dossier IS NOT NULL
     AND NOT (s.private_here AND s.dossier ->> 'state' = 'withheld')
     AND (num_nonnulls(p.id, f.id) <> 1 OR COALESCE(p.entry, f.entry) IS DISTINCT FROM s.dossier);
  IF v_bad > 0 THEN RAISE EXCEPTION '014: % dossier fields cannot be rebuilt from facts', v_bad; END IF;

  -- 5g. Current snapshots carry the version of the facts they show.
  SELECT count(*) INTO v_bad
    FROM public.listings l
    JOIN public.properties p ON p.id = l.property_id
    JOIN public.listing_dossiers d ON d.listing_id = l.id AND d.version = l.dossier_version
   WHERE l.id IN (SELECT t.id FROM e1_todo t) AND d.property_facts_version IS DISTINCT FROM p.facts_version;
  IF v_bad > 0 THEN RAISE EXCEPTION '014: % current dossiers have no matching facts version', v_bad; END IF;
END;
$$;
