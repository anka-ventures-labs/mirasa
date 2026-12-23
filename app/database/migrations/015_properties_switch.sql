-- 015_properties_switch.sql
-- Slice E1, step 3 of 3: switch and contract
-- (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §1.4-1.6, §1.8, §3.5, §6.6).
--
-- After this file:
--   * property references are required, and an offer, bundle or media row cannot point
--     at another home's bundle (composite foreign keys);
--   * a public row needs a dossier compiled from the home's current facts;
--   * mirasa_ops changes offers, facts, dossiers and bundles only through the commands in
--     section 5. The direct writes granted by 009 and 010 are revoked;
--   * mirasa_app gains nothing.
--
-- LOCK ORDER: account, session, job, property, listings by ascending id, question. Every
-- command takes the property before its listings; nothing takes a property afterwards.
--
-- ERROR CODES: MR003 stale_dossier   MR004 bundle_withdrawn   MR005 property_withdrawn
--              22023 invalid input   23514 broken invariant
--
-- Legacy physical columns on listing_private are kept for one release as a rollback copy.
-- property_private is the authority (014 forwards old writes). A later contract drops them.

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Required columns and same-home references
-- ---------------------------------------------------------------------------
DO $$
DECLARE v_bad bigint;
BEGIN
  SELECT count(*) INTO v_bad FROM public.listings l
    JOIN public.tour_bundles b ON b.id = l.current_bundle_id WHERE b.property_id IS DISTINCT FROM l.property_id;
  IF v_bad > 0 THEN RAISE EXCEPTION '015: % listings point at another home''s bundle', v_bad; END IF;
  SELECT count(*) INTO v_bad FROM (
    SELECT 1 FROM public.listings l WHERE l.lifecycle IN ('active', 'under_offer', 'paused')
     GROUP BY l.property_id HAVING count(*) > 16) x;
  IF v_bad > 0 THEN RAISE EXCEPTION '015: % homes have more than 16 live offers', v_bad; END IF;
END;
$$;

ALTER TABLE public.listing_fields ALTER COLUMN scope SET NOT NULL;
ALTER TABLE public.listings
  ALTER COLUMN property_id SET NOT NULL,
  ALTER COLUMN transaction_type SET NOT NULL,
  ALTER COLUMN lifecycle SET NOT NULL,
  ALTER COLUMN lister_account_id SET NOT NULL,
  ADD CONSTRAINT listings_closed_by_type CHECK (
    (lifecycle <> 'rented' OR transaction_type = 'lease') AND (lifecycle <> 'sold' OR transaction_type = 'sale')),
  ADD CONSTRAINT listings_price_frequency CHECK (
    list_price_frequency IS NULL
    OR list_price_frequency = CASE transaction_type WHEN 'sale' THEN 'OneTime' ELSE 'Monthly' END),
  ADD CONSTRAINT listings_property_id_id_key UNIQUE (property_id, id);
ALTER TABLE public.tour_bundles
  ALTER COLUMN property_id SET NOT NULL,
  ADD CONSTRAINT tour_bundles_property_id_id_key UNIQUE (property_id, id),
  ADD CONSTRAINT tour_bundles_property_id_version_key UNIQUE (property_id, version),
  ADD CONSTRAINT tour_bundles_property_prefix CHECK (
    storage_prefix = 'public/tours/' || property_id::text || '/' || content_sha256 || '/'),
  ADD CONSTRAINT tour_bundles_origin_fkey
    FOREIGN KEY (property_id, listing_id) REFERENCES public.listings (property_id, id);
ALTER TABLE public.listing_media
  ALTER COLUMN property_id SET NOT NULL,
  ADD CONSTRAINT listing_media_property_bundle_fkey
    FOREIGN KEY (property_id, bundle_id) REFERENCES public.tour_bundles (property_id, id);
ALTER TABLE public.properties
  ADD CONSTRAINT properties_current_bundle_fkey
    FOREIGN KEY (id, current_bundle_id) REFERENCES public.tour_bundles (property_id, id);
-- A co-listing serves a bundle published under another listing of the same home, so the
-- pointer follows the property, not the bundle's origin.
ALTER TABLE public.listings
  ADD CONSTRAINT listings_property_bundle_fkey
    FOREIGN KEY (property_id, current_bundle_id) REFERENCES public.tour_bundles (property_id, id);
ALTER TABLE public.listings DROP CONSTRAINT listings_current_bundle_fkey;

-- One live offer per home, type and lister. Two brokers are two listers.
CREATE UNIQUE INDEX listings_one_live_offer
  ON public.listings (property_id, transaction_type, lister_account_id)
  WHERE lifecycle IN ('active', 'under_offer', 'paused');

-- ---------------------------------------------------------------------------
-- 2. Private helpers
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.precision__stricter(p_a text, p_b text)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT CASE
    WHEN p_a = 'exact' AND p_b = 'exact' THEN 'exact'
    WHEN p_a IN ('exact', 'floor_band') AND p_b IN ('exact', 'floor_band') THEN 'floor_band'
    ELSE 'hidden' END   -- unknown and NULL fail closed
$$;

-- Same bytes as canonicalizeJson() in lib/storage/bundle.ts: sorted keys, no whitespace.
CREATE FUNCTION public.jsonb__canonical(p_value jsonb)
RETURNS text
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_out text;
BEGIN
  CASE jsonb_typeof(p_value)
    WHEN 'object' THEN
      SELECT '{' || COALESCE(string_agg(to_json(e.key)::text || ':' || public.jsonb__canonical(e.value), ','
                                        ORDER BY e.key COLLATE "C"), '') || '}'
        INTO v_out FROM jsonb_each(p_value) e;
    WHEN 'array' THEN
      SELECT '[' || COALESCE(string_agg(public.jsonb__canonical(e.value), ',' ORDER BY e.n), '') || ']'
        INTO v_out FROM jsonb_array_elements(p_value) WITH ORDINALITY AS e(value, n);
    ELSE v_out := p_value::text;
  END CASE;
  RETURN v_out;
END;
$$;

CREATE FUNCTION public.property__lock(p_property_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM public.properties p WHERE p.id = p_property_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.listings l WHERE l.property_id = p_property_id ORDER BY l.id FOR NO KEY UPDATE;
END;
$$;

-- Refresh one hot column. The mirror never holds an exact floor unless the effective
-- precision is exact, because public_listings_view reads it.
CREATE FUNCTION public.listing__mirror_fact(p_listing_id uuid, p_field_key text, p_entry jsonb)
RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_column text;
  v_kind   text;
  v_type   text;
  v_value  jsonb;
  v_precision text;
BEGIN
  SELECT f.hot_column, f.value_kind, l.transaction_type, public.precision__stricter(p.unit_precision, l.unit_precision)
    INTO v_column, v_kind, v_type, v_precision
    FROM public.listing_fields f, public.listings l JOIN public.properties p ON p.id = l.property_id
   WHERE f.key = p_field_key AND l.id = p_listing_id AND l.transaction_type = ANY (f.applies_to);
  -- plan_status follows the approved bundle and property_type is immutable.
  IF v_column IS NULL OR v_column <> ALL (ARRAY[
       'property_sub_type', 'list_price', 'deposit_months', 'advance_payment_months', 'taxes_and_fees_included',
       'association_fee', 'utilities', 'min_lease_months', 'availability_date', 'living_area', 'bedrooms_total',
       'bathrooms_total_integer', 'entry_level', 'floor_band', 'balcony_direction', 'direction_faces',
       'furnishing_level', 'appliances', 'building_name', 'subdivision_name', 'stories_total', 'parking_policy',
       'parking_total', 'city', 'district', 'ward', 'pet_policy', 'foreigner_registration_supported', 'legal_status']) THEN
    RETURN;
  END IF;

  v_value := CASE p_entry ->> 'state'
    WHEN 'confirmed' THEN CASE WHEN v_kind = 'item_list'
      THEN (SELECT jsonb_agg(CASE jsonb_typeof(i) WHEN 'object' THEN i -> 'item' ELSE i END ORDER BY n)
              FROM jsonb_array_elements(p_entry -> 'value') WITH ORDINALITY AS e(i, n))
      ELSE p_entry -> 'value' END
    WHEN 'excluded' THEN CASE WHEN v_kind = 'boolean' THEN 'false'::jsonb END END;
  IF v_column = 'entry_level' AND v_precision <> 'exact' THEN v_value := NULL; END IF;

  EXECUTE format(
    'UPDATE public.listings SET %1$I = (jsonb_populate_record(NULL::public.listings, jsonb_build_object(%1$L, $1))).%1$I WHERE id = $2',
    v_column) USING v_value, p_listing_id;
  IF v_column = 'list_price' THEN
    UPDATE public.listings l SET list_price_frequency = CASE
      WHEN v_value IS NULL THEN NULL WHEN v_type = 'sale' THEN 'OneTime' ELSE 'Monthly' END
     WHERE l.id = p_listing_id;
  END IF;
END;
$$;

-- Write one fact and everything derived from it except the dossiers. A physical change
-- bumps facts_version, which hides every live offer until its dossier is recompiled in
-- the same transaction (section 3 refuses to commit otherwise).
CREATE FUNCTION public.fact__apply(
  p_listing_id uuid, p_field_key text, p_entry jsonb, p_confirmed_by uuid, p_now timestamptz
)
RETURNS TABLE (fact_id uuid, fact_scope text, changed boolean)
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_property_id uuid;
  v_type        text;
  v_target      uuid;
BEGIN
  SELECT l.property_id, l.property_type INTO STRICT v_property_id, v_type FROM public.listings l WHERE l.id = p_listing_id;
  -- An offer cannot turn from a lease into a sale. The plan status follows the bundle.
  IF (p_field_key = 'property_type' AND p_entry -> 'value' IS DISTINCT FROM to_jsonb(v_type))
     OR (p_field_key = 'plan_status' AND p_entry ->> 'provenance' = 'owner_qa_reply') THEN
    RAISE EXCEPTION 'fact: % cannot be changed this way', p_field_key USING ERRCODE = '22023';
  END IF;
  SELECT w.fact_id, w.fact_scope, w.changed INTO fact_id, fact_scope, changed
    FROM public.fact__write(v_property_id, p_listing_id, p_field_key, p_entry, p_confirmed_by, p_now, p_now) w;

  IF changed AND fact_scope = 'property' THEN
    UPDATE public.properties p
       SET facts_version = p.facts_version + 1, updated_at = p_now,
           property_sub_type = CASE WHEN p_field_key = 'property_sub_type'
             THEN CASE WHEN p_entry ->> 'state' = 'confirmed' THEN p_entry ->> 'value' END
             ELSE p.property_sub_type END
     WHERE p.id = v_property_id;
  END IF;
  FOR v_target IN
    SELECT l.id FROM public.listings l
     WHERE l.id = p_listing_id
        OR (fact_scope = 'property' AND l.property_id = v_property_id
            AND l.lifecycle IN ('draft', 'active', 'under_offer', 'paused'))
     ORDER BY l.id
  LOOP
    PERFORM public.listing__mirror_fact(v_target, p_field_key, p_entry);
    IF changed THEN   -- an older public answer about this field is now stale
      UPDATE public.listing_faq q SET status = 'hidden'
       WHERE q.listing_id = v_target AND q.field_key = p_field_key AND q.status = 'published';
    END IF;
  END LOOP;
  RETURN NEXT;
END;
$$;

-- Register an immutable bundle and its media under the property prefix. The caller holds
-- the property lock, which is also what makes MAX(version) + 1 safe.
CREATE FUNCTION public.bundle__register(
  p_property_id uuid, p_listing_id uuid, p_publication_key text, p_bundle_sha256 text,
  p_manifest jsonb, p_approved_input_sha256 text, p_job_id uuid, p_now timestamptz
)
RETURNS TABLE (bundle_id uuid, bundle_version integer, storage_prefix text)
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_prefix  text := 'public/tours/' || p_property_id::text || '/' || p_bundle_sha256 || '/';
  v_bundle  uuid;
  v_version integer;
BEGIN
  PERFORM 1 FROM public.properties p WHERE p.id = p_property_id AND p.status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'property_withdrawn' USING ERRCODE = 'MR005'; END IF;
  PERFORM 1 FROM public.tour_bundles b WHERE b.storage_prefix = v_prefix AND b.withdrawn_at IS NOT NULL;
  IF FOUND THEN RAISE EXCEPTION 'bundle_withdrawn' USING ERRCODE = 'MR004'; END IF;
  UPDATE public.tour_bundle_promotions t SET status = 'committed', updated_at = p_now
   WHERE t.publication_key = p_publication_key AND t.status = 'pending'
     AND t.property_id = p_property_id AND t.listing_id = p_listing_id AND t.bundle_sha256 = p_bundle_sha256;
  IF NOT FOUND AND EXISTS (SELECT 1 FROM public.tour_bundle_promotions t WHERE t.publication_key = p_publication_key) THEN
    RAISE EXCEPTION 'bundle: the promotion does not match its reservation' USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(MAX(b.version), 0) + 1 INTO v_version FROM public.tour_bundles b WHERE b.property_id = p_property_id;
  INSERT INTO public.tour_bundles (property_id, listing_id, version, content_sha256, storage_prefix, manifest,
    initial_bytes, publication_key, approved_input_sha256, job_id, created_at)
  VALUES (p_property_id, p_listing_id, v_version, p_bundle_sha256, v_prefix, p_manifest,
    GREATEST(0, COALESCE((p_manifest ->> 'initial_bytes')::bigint, 0)), p_publication_key,
    p_approved_input_sha256, p_job_id, p_now)
  RETURNING id INTO v_bundle;

  INSERT INTO public.listing_media (property_id, listing_id, bundle_id, media_category, media_order,
    short_description, media_type, image_width, image_height, storage_key, sha256, view_id)
  SELECT p_property_id, p_listing_id, v_bundle, 'Photo', (x ->> 'order')::integer, x #>> '{label,en}', 'image/jpeg',
         (x ->> 'width')::integer, (x ->> 'height')::integer, v_prefix || (x ->> 'path'), x ->> 'sha256', x ->> 'view_id'
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_manifest -> 'photos') = 'array' THEN p_manifest -> 'photos' ELSE '[]' END) x
  UNION ALL
  SELECT p_property_id, p_listing_id, v_bundle, 'Video', 1, 'Walkthrough video (720p, silent)', 'video/mp4',
         (v ->> 'width')::integer, (v ->> 'height')::integer, v_prefix || (v ->> 'path'), v ->> 'sha256', NULL
    FROM (SELECT p_manifest -> 'video' AS v) y WHERE jsonb_typeof(v) = 'object'
  UNION ALL
  SELECT p_property_id, p_listing_id, v_bundle, 'UnbrandedVirtualTour', 1, 'Interactive 3D walkthrough', 'text/html',
         NULL, NULL, v_prefix || 'godot/index.html', x ->> 'sha256', NULL
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_manifest -> 'files') = 'array' THEN p_manifest -> 'files' ELSE '[]' END) x
   WHERE x ->> 'path' = 'godot/index.html';

  RETURN QUERY SELECT v_bundle, v_version, v_prefix;
END;
$$;

-- First publication, or bringing an unpublished offer back. Paused stays paused.
CREATE FUNCTION public.listing__activate(p_listing_id uuid, p_now timestamptz)
RETURNS void
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE public.listings l
     SET lifecycle = CASE WHEN l.lifecycle IN ('draft', 'archived') THEN 'active' ELSE l.lifecycle END,
         published_at = COALESCE(l.published_at, p_now), modification_timestamp = p_now
   WHERE l.id = p_listing_id
$$;

-- Point the home and every live offer on it at one bundle. p_listing_id is included even
-- when it is not live yet (first publication).
CREATE FUNCTION public.property__activate_bundle(p_property_id uuid, p_bundle_id uuid, p_listing_id uuid, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_status text;
  v_source jsonb;
  v_entry  jsonb;
BEGIN
  SELECT CASE WHEN b.manifest #>> '{plan,status}' = 'verified' THEN 'verified' ELSE 'estimated' END,
         NULLIF(b.manifest #> '{plan,source}', 'null'::jsonb)
    INTO v_status, v_source
    FROM public.tour_bundles b JOIN public.properties p ON p.id = b.property_id
   WHERE b.id = p_bundle_id AND b.property_id = p_property_id AND b.withdrawn_at IS NULL AND p.status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'bundle_withdrawn' USING ERRCODE = 'MR004'; END IF;
  -- The tour is part of every dossier, so a new bundle counts as a change to the home.
  UPDATE public.properties p
     SET current_bundle_id = p_bundle_id, plan_status = v_status, plan_source = v_source,
         facts_version = p.facts_version + 1, updated_at = p_now
   WHERE p.id = p_property_id;
  -- A published plan_status fact must not contradict the bundle. Reuse the last entry that
  -- said the same thing, so evidence and wording survive a rollback.
  SELECT public.fact__entry(f.entry, f.state, f.value, f.provenance, f.display_vi, f.display_en,
                            f.note_vi, f.note_en, f.source_ref, f.confirmed_at) INTO v_entry
    FROM public.property_facts f WHERE f.property_id = p_property_id AND f.field_key = 'plan_status' AND f.superseded_at IS NULL;
  IF FOUND AND v_entry ->> 'state' <> 'withheld'
     AND (CASE WHEN v_entry ->> 'state' = 'confirmed' THEN v_entry ->> 'value' ELSE 'estimated' END) <> v_status THEN
    SELECT public.fact__entry(f.entry, f.state, f.value, f.provenance, f.display_vi, f.display_en,
                              f.note_vi, f.note_en, f.source_ref, f.confirmed_at) INTO v_entry
      FROM public.property_facts f
     WHERE f.property_id = p_property_id AND f.field_key = 'plan_status'
       AND f.state = 'confirmed' AND f.value = to_jsonb(v_status)
     ORDER BY f.created_at DESC LIMIT 1;
    PERFORM public.fact__write(p_property_id, p_listing_id, 'plan_status', COALESCE(v_entry,
      CASE v_status WHEN 'verified' THEN '{"state": "confirmed", "value": "verified", "provenance": "verified_plan"}'
                    ELSE '{"state": "unknown"}' END::jsonb), NULL, p_now, p_now);
  END IF;
  UPDATE public.listings l
     SET current_bundle_id = p_bundle_id, plan_status = v_status, plan_source = v_source, modification_timestamp = p_now
   WHERE l.property_id = p_property_id AND (l.id = p_listing_id OR l.lifecycle IN ('active', 'under_offer', 'paused'));
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Invariants checked by the database
-- ---------------------------------------------------------------------------

-- Bounds the synchronous fan-out.
CREATE FUNCTION public.listings__cap_live_offers()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF (SELECT count(*) FROM public.listings l WHERE l.property_id = NEW.property_id
        AND l.lifecycle IN ('active', 'under_offer', 'paused')) > 16 THEN
    RAISE EXCEPTION 'a home can have at most 16 live offers' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER listings_cap_live_offers
  AFTER INSERT OR UPDATE OF lifecycle, status ON public.listings
  FOR EACH ROW WHEN (NEW.lifecycle IN ('active', 'under_offer', 'paused'))
  EXECUTE FUNCTION public.listings__cap_live_offers();

-- A physical change must reach every live offer in the same transaction. Without this a
-- forgotten recompile would silently turn a sibling listing into a 404.
CREATE FUNCTION public.properties__check_fanout()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM 1
    FROM public.properties p
    JOIN public.listings l ON l.property_id = p.id AND l.lifecycle IN ('active', 'under_offer', 'paused')
    LEFT JOIN public.listing_dossiers d ON d.listing_id = l.id AND d.version = l.dossier_version
   WHERE p.id = NEW.id AND d.property_facts_version IS DISTINCT FROM p.facts_version;
  IF FOUND THEN
    RAISE EXCEPTION 'property facts changed without recompiling every live dossier' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER properties_check_fanout
  AFTER UPDATE ON public.properties
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.facts_version IS DISTINCT FROM NEW.facts_version)
  EXECUTE FUNCTION public.properties__check_fanout();

-- ---------------------------------------------------------------------------
-- 4. Public projection: same columns, order and types as 002. Two rules are new: the
--    dossier must match the home's current facts, and the stricter precision wins.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.public_listings_view AS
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
  CASE WHEN p.unit_precision = 'exact' AND l.unit_precision = 'exact' THEN l.entry_level END AS entry_level,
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
  CASE
    WHEN p.unit_precision = 'exact' AND l.unit_precision = 'exact' THEN 'exact'
    WHEN p.unit_precision IN ('exact', 'floor_band') AND l.unit_precision IN ('exact', 'floor_band') THEN 'floor_band'
    ELSE 'hidden' END AS unit_precision,
  l.plan_status,
  l.plan_source,
  l.current_bundle_id,
  l.dossier_version,
  l.noindex,
  l.published_at,
  l.modification_timestamp,
  d.body   AS dossier_body,
  d.sha256 AS dossier_sha256
FROM public.listings AS l
JOIN public.properties AS p
  ON p.id = l.property_id
 AND p.status = 'active'
JOIN public.listing_dossiers AS d
  ON d.listing_id = l.id
 AND d.version = l.dossier_version
 AND d.property_facts_version = p.facts_version
WHERE l.status = 'published';

-- ---------------------------------------------------------------------------
-- 5. Commands for mirasa_ops
-- ---------------------------------------------------------------------------

-- Lock a home and its listings, by property or by any of its listings.
CREATE FUNCTION public.property_lock(p_property_id uuid, p_listing_id uuid DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_id uuid := p_property_id;
BEGIN
  IF v_id IS NULL THEN
    SELECT l.property_id INTO v_id FROM public.listings l WHERE l.id = p_listing_id;
  END IF;
  PERFORM public.property__lock(v_id);
  RETURN v_id;
END;
$$;

-- Everything the compiler needs, read under the property lock: one row per offer that can
-- be live again (active, under offer, paused) plus p_include_listing. `current` says the
-- stored dossier already matches the home. mirasa_ops only: `secrets` holds the unit.
CREATE FUNCTION public.property_compile_state(p_property_id uuid, p_include_listing uuid, p_now timestamptz)
RETURNS TABLE (listing_id uuid, state jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_id    uuid;
  v_added integer := 0;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  PERFORM public.property__lock(p_property_id);
  FOR v_id IN
    SELECT l.id FROM public.listings l
     WHERE l.property_id = p_property_id
       AND (l.lifecycle IN ('active', 'under_offer', 'paused') OR l.id = p_include_listing)
     ORDER BY l.id
  LOOP
    v_added := v_added + public.listing__adopt_dossier(v_id, p_now);
  END LOOP;
  IF v_added > 0 THEN
    UPDATE public.properties p SET facts_version = p.facts_version + 1, updated_at = p_now WHERE p.id = p_property_id;
  END IF;

  RETURN QUERY
  SELECT l.id, jsonb_build_object(
    'slug', l.slug,
    'title', l.title,
    'lifecycle', l.lifecycle,
    'standard_status', CASE l.lifecycle
      WHEN 'draft' THEN 'Incomplete' WHEN 'active' THEN 'Active' WHEN 'under_offer' THEN 'Active'
      WHEN 'paused' THEN 'Hold' WHEN 'rented' THEN 'Closed' WHEN 'sold' THEN 'Closed' ELSE 'Withdrawn' END,
    'property_type', l.property_type,
    'property_sub_type', p.property_sub_type,
    'unit_precision', public.precision__stricter(p.unit_precision, l.unit_precision),
    'dossier_version', l.dossier_version,
    'facts_version', p.facts_version,
    'published_at', l.published_at,
    'dossier', d.body,
    'current', d.body IS NOT NULL AND d.property_facts_version IS NOT DISTINCT FROM p.facts_version,
    'bundle', CASE WHEN b.id IS NOT NULL THEN
      jsonb_build_object('id', b.id, 'sha256', b.content_sha256, 'manifest', b.manifest) END,
    'fields', (
      SELECT COALESCE(jsonb_object_agg(x.field_key, x.entry), '{}')
        FROM (
          SELECT f.field_key, public.fact__entry(f.entry, f.state, f.value, f.provenance, f.display_vi, f.display_en,
                   f.note_vi, f.note_en, f.source_ref, f.confirmed_at) AS entry
            FROM public.property_facts f WHERE f.property_id = p.id AND f.superseded_at IS NULL
          UNION ALL
          SELECT f.field_key, public.fact__entry(f.entry, f.state, f.value, f.provenance, f.display_vi, f.display_en,
                   f.note_vi, f.note_en, f.source_ref, f.confirmed_at)
            FROM public.listing_facts f WHERE f.listing_id = l.id AND f.superseded_at IS NULL
        ) x JOIN public.listing_fields r ON r.key = x.field_key
       WHERE l.transaction_type = ANY (r.applies_to) OR d.body -> 'fields' ? x.field_key),
    -- Entries already published are kept as they were, in their order; new ones follow.
    'faq', (
      SELECT COALESCE(jsonb_agg(COALESCE(o.entry, jsonb_build_object(
               'id', q.id, 'field_key', q.field_key,
               'question', jsonb_build_object('vi', q.question_vi, 'en', q.question_en),
               'answer', jsonb_build_object('vi', q.answer_vi, 'en', q.answer_en),
               'answered_at', to_char(q.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
             ORDER BY o.n NULLS LAST, q.created_at, q.id), '[]')
        FROM public.listing_faq q
        LEFT JOIN LATERAL (
          SELECT e.entry, e.n
            FROM jsonb_array_elements(COALESCE(d.body -> 'faq', '[]')) WITH ORDINALITY AS e(entry, n)
           WHERE e.entry ->> 'id' = q.id::text OR md5(l.id::text || ':' || (e.entry ->> 'id'))::uuid = q.id
           LIMIT 1) o ON true
       WHERE q.listing_id = l.id AND q.status = 'published'),
    'secrets', jsonb_strip_nulls(jsonb_build_object('unit_number', s.unit_number, 'stack', s.stack)))
    FROM public.listings l
    JOIN public.properties p ON p.id = l.property_id
    LEFT JOIN public.listing_dossiers d ON d.listing_id = l.id AND d.version = l.dossier_version
    LEFT JOIN public.tour_bundles b ON b.id = l.current_bundle_id
    LEFT JOIN public.property_private s ON s.property_id = p.id
   WHERE l.property_id = p_property_id
     AND (l.lifecycle IN ('active', 'under_offer', 'paused') OR l.id = p_include_listing)
   ORDER BY l.id;
END;
$$;

-- One fact confirmed by an owner or operator.
CREATE FUNCTION public.fact_record(
  p_listing_id uuid, p_field_key text, p_entry jsonb, p_confirmed_by uuid, p_now timestamptz
)
RETURNS TABLE (fact_id uuid, fact_scope text, changed boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF jsonb_typeof(p_entry) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'fact: entry must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF public.property_lock(NULL, p_listing_id) IS NULL THEN
    RAISE EXCEPTION 'fact: listing not found' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT a.fact_id, a.fact_scope, a.changed
    FROM public.fact__apply(p_listing_id, p_field_key, p_entry, p_confirmed_by, p_now) a;
END;
$$;

-- Store a compiled dossier and make it current. The compiler states what it was compiled
-- from; if anything moved since, nothing is written (MR003).
CREATE FUNCTION public.listing_dossier_commit(
  p_listing_id uuid, p_expected_version integer, p_facts_version integer, p_body jsonb, p_now timestamptz
)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_state jsonb;
  v_sha   text := encode(sha256(convert_to(public.jsonb__canonical(p_body), 'UTF8')), 'hex');
  v_bad   text;
BEGIN
  SELECT s.state INTO v_state
    FROM public.property_compile_state(public.property_lock(NULL, p_listing_id), p_listing_id, p_now) s
   WHERE s.listing_id = p_listing_id;
  IF v_state IS NULL THEN
    RAISE EXCEPTION 'dossier: listing not found' USING ERRCODE = '22023';
  END IF;
  IF (v_state ->> 'dossier_version')::integer IS DISTINCT FROM p_expected_version
     OR (v_state ->> 'facts_version')::integer IS DISTINCT FROM p_facts_version THEN
    RAISE EXCEPTION 'stale_dossier' USING ERRCODE = 'MR003';
  END IF;

  SELECT string_agg(c.what, ', ') INTO v_bad FROM (VALUES
    ('schema',          p_body ->> 'schema' = 'mirasa.listing/1'),
    ('listing_key',     p_body ->> 'listing_key' = p_listing_id::text),
    ('slug',            p_body -> 'slug' = v_state -> 'slug'),
    ('version',         p_body -> 'version' = to_jsonb(p_expected_version + 1)),
    ('standard_status', p_body -> 'standard_status' = v_state -> 'standard_status'),
    ('property_type',   p_body -> 'property_type' = v_state -> 'property_type'),
    ('unit_precision',  p_body -> 'unit_precision' = v_state -> 'unit_precision'),
    ('tour',            p_body #> '{tour,bundle_sha256}'
                        = COALESCE(v_state #> '{bundle,sha256}', v_state #> '{dossier,tour,bundle_sha256}')),
    ('unit_number',     v_state ->> 'unit_precision' = 'exact'
                        OR COALESCE(p_body #>> '{fields,unit_number,state}', 'withheld') = 'withheld'),
    ('floor_level',     v_state ->> 'unit_precision' = 'exact'
                        OR COALESCE(p_body #>> '{fields,floor_level,state}', 'withheld') IN ('withheld', 'unknown')),
    ('stack',           v_state ->> 'unit_precision' = 'exact' OR p_body #> '{fields,plan_status,stack}' IS NULL),
    -- Every field is withheld or shows the current fact, possibly with less detail
    -- (stack, wording that names the unit). None is missing.
    ('fields',          jsonb_typeof(p_body -> 'fields') = 'object' AND NOT EXISTS (
                          SELECT 1 FROM jsonb_each(p_body -> 'fields') x
                            FULL JOIN jsonb_each(v_state -> 'fields') y USING (key)
                           WHERE x.value IS NULL
                              OR (x.value ->> 'state' IS DISTINCT FROM 'withheld'
                                  AND (y.value @> x.value AND y.value -> 'state' = x.value -> 'state'
                                       AND y.value -> 'value' IS NOT DISTINCT FROM x.value -> 'value') IS NOT TRUE)))
  ) AS c(what, ok) WHERE c.ok IS NOT TRUE;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'dossier: rejected, wrong %', v_bad USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO public.listing_dossiers (listing_id, version, body, sha256, property_facts_version, digest_scheme, created_at)
  VALUES (p_listing_id, p_expected_version + 1, p_body, v_sha, p_facts_version, 'mirasa.canonical-json/1', p_now);
  UPDATE public.listings l SET dossier_version = p_expected_version + 1, modification_timestamp = p_now
   WHERE l.id = p_listing_id;
  RETURN v_sha;
END;
$$;

-- Reserve the object prefix before anything is copied. A first publication gets its IDs
-- here, so a retry (even with a different bundle) reuses them.
CREATE FUNCTION public.bundle_promotion_reserve(
  p_publication_key text, p_listing_id uuid, p_job_id uuid, p_bundle_sha256 text,
  p_operator text, p_expected_revision integer
)
RETURNS TABLE (outcome text, property_id uuid, listing_id uuid, storage_prefix text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account  uuid;
  v_revision integer;
  v_listing  uuid := p_listing_id;
  v_property uuid;
  v_prefix   text;
  v_seen     public.tour_bundle_promotions%ROWTYPE;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  IF p_bundle_sha256 IS NULL OR p_bundle_sha256 !~ '^[0-9a-f]{64}$' OR p_publication_key IS NULL
     OR num_nonnulls(p_listing_id, p_job_id) = 0 THEN
    RAISE EXCEPTION 'promotion: invalid input' USING ERRCODE = '22023';
  END IF;

  IF p_job_id IS NOT NULL THEN
    SELECT j.account_id INTO v_account FROM public.tour_jobs j WHERE j.id = p_job_id;
    PERFORM 1 FROM public.accounts a WHERE a.id = v_account FOR NO KEY UPDATE;
    SELECT j.listing_id, j.revision INTO v_listing, v_revision FROM public.tour_jobs j WHERE j.id = p_job_id FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'not_found', NULL::uuid, NULL::uuid, NULL::text; RETURN; END IF;
  END IF;

  SELECT * INTO v_seen FROM public.tour_bundle_promotions t WHERE t.publication_key = p_publication_key;
  IF NOT FOUND AND p_job_id IS NOT NULL AND v_listing IS NULL THEN
    SELECT t.property_id, t.listing_id INTO v_property, v_listing FROM public.tour_bundle_promotions t
     WHERE t.job_id = p_job_id AND t.status = 'pending' ORDER BY t.created_at LIMIT 1;
  END IF;
  v_listing  := COALESCE(v_listing, v_seen.listing_id, gen_random_uuid());
  v_property := COALESCE((SELECT l.property_id FROM public.listings l WHERE l.id = v_listing),
                         v_seen.property_id, v_property, public.mirasa_uuid_v7());
  v_prefix   := 'public/tours/' || v_property::text || '/' || p_bundle_sha256 || '/';
  PERFORM public.property__lock(v_property);

  IF v_seen.publication_key IS NOT NULL
     AND (v_seen.bundle_sha256, v_seen.listing_id, v_seen.property_id, v_seen.job_id)
         IS DISTINCT FROM (p_bundle_sha256, v_listing, v_property, p_job_id) THEN
    RETURN QUERY SELECT 'publication_conflict', v_property, v_listing, v_prefix;
  ELSIF v_seen.status = 'committed'
     OR EXISTS (SELECT 1 FROM public.tour_bundles b WHERE b.publication_key = p_publication_key) THEN
    RETURN QUERY SELECT 'replayed', v_property, v_listing, v_prefix;
  ELSIF p_job_id IS NOT NULL AND v_revision IS DISTINCT FROM p_expected_revision THEN
    RETURN QUERY SELECT 'revision_mismatch', v_property, v_listing, v_prefix;
  ELSIF EXISTS (SELECT 1 FROM public.properties p WHERE p.id = v_property AND p.status <> 'active') THEN
    RETURN QUERY SELECT 'property_withdrawn', v_property, v_listing, v_prefix;
  ELSIF EXISTS (SELECT 1 FROM public.tour_bundles b WHERE b.storage_prefix = v_prefix AND b.withdrawn_at IS NOT NULL) THEN
    RETURN QUERY SELECT 'bundle_withdrawn', v_property, v_listing, v_prefix;
  ELSE
    INSERT INTO public.tour_bundle_promotions AS t
      (publication_key, property_id, listing_id, job_id, bundle_sha256, storage_prefix, operator, expected_revision)
    VALUES (p_publication_key, v_property, v_listing, p_job_id, p_bundle_sha256, v_prefix, p_operator, p_expected_revision)
    ON CONFLICT (publication_key) DO UPDATE
      SET operator = EXCLUDED.operator, expected_revision = EXCLUDED.expected_revision, updated_at = now();
    RETURN QUERY SELECT 'reserved', v_property, v_listing, v_prefix;
  END IF;
END;
$$;

-- Register a promoted bundle and point the home at it (pilot publication). The caller
-- recompiles every live offer in the same transaction; section 3 enforces it.
CREATE FUNCTION public.property_bundle_publish(
  p_publication_key text, p_listing_id uuid, p_bundle_sha256 text, p_manifest jsonb,
  p_approved_input_sha256 text, p_now timestamptz
)
RETURNS TABLE (outcome text, bundle_id uuid, bundle_version integer, storage_prefix text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_property uuid := public.property_lock(NULL, p_listing_id);
  v_old      public.tour_bundles%ROWTYPE;
  v_new      record;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  IF v_property IS NULL THEN RAISE EXCEPTION 'bundle: listing not found' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_old FROM public.tour_bundles b WHERE b.publication_key = p_publication_key;
  IF FOUND THEN
    RETURN QUERY SELECT CASE WHEN v_old.listing_id = p_listing_id AND v_old.content_sha256 = p_bundle_sha256
        AND v_old.approved_input_sha256 = p_approved_input_sha256 THEN 'idempotent' ELSE 'conflict' END,
      v_old.id, v_old.version, v_old.storage_prefix;
    RETURN;
  END IF;
  PERFORM 1 FROM public.listings l WHERE l.id = p_listing_id AND l.lifecycle IN ('rented', 'sold', 'expired');
  IF FOUND THEN RETURN QUERY SELECT 'listing_closed', NULL::uuid, NULL::integer, NULL::text; RETURN; END IF;

  SELECT * INTO v_new FROM public.bundle__register(v_property, p_listing_id, p_publication_key, p_bundle_sha256,
    p_manifest, p_approved_input_sha256, NULL, p_now);
  PERFORM public.listing__activate(p_listing_id, p_now);
  PERFORM public.property__activate_bundle(v_property, v_new.bundle_id, p_listing_id, p_now);
  RETURN QUERY SELECT 'created', v_new.bundle_id, v_new.bundle_version, v_new.storage_prefix;
END;
$$;

-- Point the home back at an earlier bundle. Facts, precision and paused offers are kept.
CREATE FUNCTION public.property_bundle_rollback(p_property_id uuid, p_bundle_id uuid, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM public.property__lock(p_property_id);
  PERFORM public.property__activate_bundle(p_property_id, p_bundle_id, NULL, p_now);
END;
$$;

-- End access to one offer. The home, its bundles and every other offer are untouched.
CREATE FUNCTION public.listing_unpublish(p_listing_id uuid, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM public.property_lock(NULL, p_listing_id);
  UPDATE public.listings l SET lifecycle = 'archived', current_bundle_id = NULL, modification_timestamp = p_now
   WHERE l.id = p_listing_id;
END;
$$;

-- Take a home down for good: every offer ends, every bundle is tombstoned, and pending
-- promotions are cancelled. Only bundles tombstoned here may be deleted from storage.
CREATE FUNCTION public.property_withdraw(p_property_id uuid, p_now timestamptz)
RETURNS uuid[]
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_bundles uuid[];
BEGIN
  PERFORM public.property__lock(p_property_id);
  UPDATE public.listings l
     SET lifecycle = CASE WHEN l.lifecycle IN ('rented', 'sold', 'expired') THEN l.lifecycle ELSE 'archived' END,
         current_bundle_id = NULL, modification_timestamp = p_now
   WHERE l.property_id = p_property_id;
  UPDATE public.properties p
     SET status = 'archived', withdrawn_at = COALESCE(p.withdrawn_at, p_now), current_bundle_id = NULL, updated_at = p_now
   WHERE p.id = p_property_id;
  UPDATE public.tour_bundle_promotions t SET status = 'cancelled', updated_at = p_now
   WHERE t.property_id = p_property_id AND t.status = 'pending';
  UPDATE public.tour_bundles b SET withdrawn_at = p_now WHERE b.property_id = p_property_id AND b.withdrawn_at IS NULL;
  SELECT COALESCE(array_agg(b.id ORDER BY b.version), '{}') INTO v_bundles
    FROM public.tour_bundles b WHERE b.property_id = p_property_id;
  RETURN v_bundles;
END;
$$;

-- The bundles whose objects may be deleted right now. Asked again on every attempt, so a
-- queued purge can never delete a prefix that something still uses.
CREATE FUNCTION public.bundle_purge_targets(p_bundle_ids uuid[])
RETURNS TABLE (bundle_id uuid, property_id uuid, content_sha256 text, storage_prefix text, manifest jsonb)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT b.id, b.property_id, b.content_sha256, b.storage_prefix, b.manifest
    FROM public.tour_bundles b
   WHERE b.id = ANY (p_bundle_ids)
     AND NOT EXISTS (SELECT 1 FROM public.tour_bundles o
                      WHERE o.storage_prefix = b.storage_prefix
                        AND (o.withdrawn_at IS NULL
                             OR EXISTS (SELECT 1 FROM public.listings l WHERE l.current_bundle_id = o.id)
                             OR EXISTS (SELECT 1 FROM public.properties p WHERE p.current_bundle_id = o.id)))
     AND NOT EXISTS (SELECT 1 FROM public.tour_bundle_promotions t
                      WHERE t.storage_prefix = b.storage_prefix AND t.status = 'pending')
$$;

-- Same signature, outcomes and credit, audit, event and outbox behaviour as 008. New: the
-- home and the offer are written separately, IDs may be reserved up front, and two
-- outcomes: listing_closed (rented, sold or expired) and an MR004/MR005 error for a
-- withdrawn bundle or home.
CREATE OR REPLACE FUNCTION public.publish_listing_job(
  p_job_id            uuid,
  p_expected_revision integer,
  p_operator          text,
  p_publication_key   text,
  p_bundle_sha256     text,
  p_manifest_json     jsonb,
  p_slug              text,
  p_title             text,
  p_dossier_json      jsonb,
  p_facts_json        jsonb DEFAULT NULL
)
RETURNS TABLE (
  outcome         text,
  replayed        boolean,
  job_id          uuid,
  listing_id      uuid,
  bundle_id       uuid,
  bundle_version  integer,
  dossier_version integer,
  revision        integer,
  credit_settled  boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account_id          uuid;
  v_job                 public.tour_jobs%ROWTYPE;
  v_existing_bundle     public.tour_bundles%ROWTYPE;
  v_listing_id          uuid;
  v_bundle_id           uuid;
  v_cur_dossier_ver     integer := 0;
  v_property_id         uuid;
  v_lifecycle           text;
  v_reserved            public.tour_bundle_promotions%ROWTYPE;
  v_next_bundle_ver     integer;
  v_next_dossier_ver    integer;
  v_next_rev            integer;
  v_is_first_publish    boolean;
  v_credit_settled      boolean := false;
  v_settle_outcome      text;
  v_property_type       text;
  v_property_sub_type   text;
  v_raw_precision       text;
  v_unit_precision      text;
  v_site_id             text;
  v_approved_input_sha  text;
  v_dossier_body        jsonb;
  v_dossier_sha256      text;
  v_fact_key            text;
  v_fact_entry          jsonb;
  v_seen_provenance     text;
  v_now                 timestamptz := now();
BEGIN
  PERFORM public.entitlement__require_read_committed();

  IF p_job_id IS NULL THEN
    RAISE EXCEPTION 'publish_listing_job: job_id is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_expected_revision IS NULL OR p_expected_revision < 1 THEN
    RAISE EXCEPTION 'publish_listing_job: expected_revision must be >= 1'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_operator IS NULL OR char_length(trim(p_operator)) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'publish_listing_job: operator must be 1-128 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_publication_key IS NULL OR char_length(trim(p_publication_key)) NOT BETWEEN 8 AND 255 THEN
    RAISE EXCEPTION 'publish_listing_job: publication_key must be 8-255 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_bundle_sha256 IS NULL OR p_bundle_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'publish_listing_job: bundle_sha256 must be a 64-char hex sha256'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_manifest_json IS NULL OR jsonb_typeof(p_manifest_json) <> 'object' THEN
    RAISE EXCEPTION 'publish_listing_job: manifest_json must be a JSON object'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{2,62}$' THEN
    RAISE EXCEPTION 'publish_listing_job: slug is malformed'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_title IS NULL OR char_length(trim(p_title)) = 0 THEN
    RAISE EXCEPTION 'publish_listing_job: title is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_dossier_json IS NOT NULL AND jsonb_typeof(p_dossier_json) <> 'object' THEN
    RAISE EXCEPTION 'publish_listing_job: dossier_json must be a JSON object or NULL'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_facts_json IS NOT NULL AND jsonb_typeof(p_facts_json) <> 'object' THEN
    RAISE EXCEPTION 'publish_listing_job: facts_json must be a JSON object or NULL'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Discover immutable account_id unlocked, then follow B1 lock order
  SELECT j.account_id INTO v_account_id
    FROM public.tour_jobs j
   WHERE j.id = p_job_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT
      'not_found'::text, false, NULL::uuid, NULL::uuid, NULL::uuid,
      NULL::integer, NULL::integer, NULL::integer, false;
    RETURN;
  END IF;

  -- Lock order step 1: accounts row
  PERFORM 1 FROM public.accounts a WHERE a.id = v_account_id FOR NO KEY UPDATE;

  -- Lock order step 2: tour_jobs row
  SELECT * INTO v_job
    FROM public.tour_jobs j
   WHERE j.id = p_job_id
     FOR UPDATE;

  -- Check publication_key idempotency under lock BEFORE mutating
  SELECT * INTO v_existing_bundle
    FROM public.tour_bundles tb
   WHERE tb.publication_key = p_publication_key;

  IF FOUND THEN
    IF v_existing_bundle.job_id IS DISTINCT FROM v_job.id
       OR v_existing_bundle.content_sha256 IS DISTINCT FROM p_bundle_sha256 THEN
      RETURN QUERY SELECT
        'publication_conflict'::text, false, v_job.id, v_job.listing_id,
        v_existing_bundle.id, v_existing_bundle.version, NULL::integer,
        v_job.revision, false;
      RETURN;
    END IF;

    SELECT l.dossier_version INTO v_cur_dossier_ver
      FROM public.listings l
     WHERE l.id = v_existing_bundle.listing_id;

    RETURN QUERY SELECT
      'replayed'::text, true, v_job.id, v_existing_bundle.listing_id,
      v_existing_bundle.id, v_existing_bundle.version, COALESCE(v_cur_dossier_ver, 1),
      v_job.revision, false;
    RETURN;
  END IF;

  IF v_job.revision <> p_expected_revision THEN
    RETURN QUERY SELECT
      'revision_mismatch'::text, false, v_job.id, v_job.listing_id,
      NULL::uuid, NULL::integer, NULL::integer, v_job.revision, false;
    RETURN;
  END IF;

  IF v_job.status = 'review' THEN
    v_is_first_publish := true;
  ELSIF v_job.status = 'published' AND v_job.listing_id IS NOT NULL THEN
    v_is_first_publish := false;
  ELSE
    RETURN QUERY SELECT
      'invalid_status'::text, false, v_job.id, v_job.listing_id,
      NULL::uuid, NULL::integer, NULL::integer, v_job.revision, false;
    RETURN;
  END IF;

  -- Derive validated listing metadata
  v_property_type := COALESCE(
    NULLIF(p_dossier_json ->> 'property_type', ''),
    NULLIF(v_job.frozen_bundle_json ->> 'property_type', ''),
    'ResidentialLease'
  );
  IF v_property_type NOT IN ('ResidentialLease', 'Residential') THEN
    v_property_type := 'ResidentialLease';
  END IF;

  v_property_sub_type := COALESCE(
    NULLIF(p_dossier_json ->> 'property_sub_type', ''),
    NULLIF(v_job.frozen_bundle_json ->> 'property_sub_type', '')
  );
  IF v_property_sub_type IS NOT NULL
     AND v_property_sub_type NOT IN ('Apartment', 'Condominium', 'Townhouse', 'SingleFamilyResidence') THEN
    v_property_sub_type := NULL;
  END IF;

  v_raw_precision := COALESCE(
    NULLIF(p_dossier_json ->> 'unit_precision', ''),
    NULLIF(v_job.frozen_bundle_json -> 'publication' ->> 'unit_precision', ''),
    'floor_band'
  );
  v_unit_precision := CASE
    WHEN v_raw_precision IN ('exact', 'floor_band', 'hidden') THEN v_raw_precision
    ELSE 'hidden'
  END;

  v_site_id := COALESCE(
    NULLIF(p_manifest_json ->> 'site_id', ''),
    'site-' || left(replace(v_job.id::text, '-', ''), 12)
  );

  -- IDs reserved before the objects were copied (bundle_promotion_reserve).
  SELECT * INTO v_reserved FROM public.tour_bundle_promotions t WHERE t.publication_key = p_publication_key;
  IF FOUND AND ((v_reserved.job_id, v_reserved.bundle_sha256) IS DISTINCT FROM (v_job.id, p_bundle_sha256)
                OR v_reserved.listing_id IS DISTINCT FROM COALESCE(v_job.listing_id, v_reserved.listing_id)) THEN
    RETURN QUERY SELECT
      'publication_conflict'::text, false, v_job.id, v_job.listing_id,
      NULL::uuid, NULL::integer, NULL::integer, v_job.revision, false;
    RETURN;
  END IF;

  -- Lock order step 3: property, then its listings
  IF v_job.listing_id IS NULL THEN
    v_listing_id := COALESCE(v_reserved.listing_id, gen_random_uuid());
    v_property_id := COALESCE(v_reserved.property_id, public.mirasa_uuid_v7());
    v_lifecycle := 'draft';
    v_cur_dossier_ver := 0;

    INSERT INTO public.properties (id, site_id, building_id, property_sub_type, unit_precision, created_by_account_id)
    SELECT v_property_id, s.id, public.building__ensure(s.id, v_job.frozen_bundle_json #>> '{site,building}'),
           v_property_sub_type, v_unit_precision, v_job.account_id
      FROM public.site__ensure(v_site_id, NULLIF(v_job.frozen_bundle_json #>> '{site,development}', ''),
        NULLIF(v_job.frozen_bundle_json #>> '{site,city}', ''), NULLIF(v_job.frozen_bundle_json #>> '{site,district}', '')) AS s(id);
    INSERT INTO public.property_private (property_id, unit_number, unparsed_address, stack, intake_job_id, owner_notes)
    VALUES (
      v_property_id,
      NULLIF(v_job.frozen_bundle_json -> 'site' ->> 'unit', ''),
      NULLIF(v_job.frozen_bundle_json -> 'site' ->> 'address', ''),
      NULLIF(v_job.frozen_bundle_json -> 'trace' ->> 'stack', ''),
      v_job.id,
      NULLIF(v_job.frozen_bundle_json ->> 'renovation_notes', '')
    );
    INSERT INTO public.listings (id, property_id, slug, owner_account_id, draft_id, site_id, lifecycle, title,
      property_type, property_sub_type, unit_precision, dossier_version)
    VALUES (v_listing_id, v_property_id, p_slug, v_job.account_id, v_job.draft_id, v_site_id, 'draft', trim(p_title),
      v_property_type, v_property_sub_type, v_unit_precision, 0);
  ELSE
    v_listing_id := v_job.listing_id;
    v_property_id := public.property_lock(NULL, v_listing_id);
    SELECT l.dossier_version, l.lifecycle, public.precision__stricter(pr.unit_precision, l.unit_precision)
      INTO v_cur_dossier_ver, v_lifecycle, v_unit_precision
      FROM public.listings l JOIN public.properties pr ON pr.id = l.property_id
     WHERE l.id = v_listing_id;
    IF v_lifecycle IN ('rented', 'sold', 'expired') THEN
      RETURN QUERY SELECT
        'listing_closed'::text, false, v_job.id, v_listing_id,
        NULL::uuid, NULL::integer, v_cur_dossier_ver, v_job.revision, false;
      RETURN;
    END IF;
  END IF;
  -- A new bundle never changes the privacy an owner chose.
  IF p_dossier_json IS NOT NULL AND COALESCE(p_dossier_json ->> 'unit_precision', v_unit_precision) <> v_unit_precision THEN
    RAISE EXCEPTION 'publish_listing_job: dossier unit_precision does not match the listing'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  v_approved_input_sha := encode(
    sha256(convert_to(v_job.frozen_bundle_sha256 || ':' || p_bundle_sha256, 'UTF8')),
    'hex'
  );

  SELECT b.bundle_id, b.bundle_version INTO v_bundle_id, v_next_bundle_ver
    FROM public.bundle__register(v_property_id, v_listing_id, p_publication_key, p_bundle_sha256,
           p_manifest_json, v_approved_input_sha, v_job.id, v_now) b;
  UPDATE public.listings l SET title = trim(p_title) WHERE l.id = v_listing_id;

  -- Facts go to the home or to the offer, as the registry says. An owner's answer always
  -- wins, and something an operator observed never replaces what an owner confirmed.
  IF p_facts_json IS NOT NULL THEN
    FOR v_fact_key, v_fact_entry IN
      SELECT kv.key, kv.value
        FROM jsonb_each(p_facts_json) AS kv(key, value)
       WHERE jsonb_typeof(kv.value) = 'object'
         AND EXISTS (SELECT 1 FROM public.listing_fields f WHERE f.key = kv.key)
       ORDER BY kv.key
    LOOP
      IF jsonb_typeof(v_fact_entry -> 'entry') = 'object' THEN
        v_fact_entry := v_fact_entry -> 'entry';     -- a complete dossier entry
      ELSE                                           -- the flat form used since 008
        IF COALESCE(v_fact_entry ->> 'state', 'unknown') NOT IN ('confirmed', 'excluded', 'unknown', 'withheld')
           OR (v_fact_entry ->> 'state' = 'confirmed'
               AND COALESCE(v_fact_entry -> 'value', 'null') IN ('null'::jsonb, 'false'::jsonb)) THEN
          CONTINUE;
        END IF;
        v_fact_entry := public.fact__entry(NULL,
          COALESCE(v_fact_entry ->> 'state', 'unknown'),
          CASE WHEN v_fact_entry ->> 'state' = 'confirmed' OR v_fact_entry -> 'value' = 'false'::jsonb
               THEN v_fact_entry -> 'value' END,
          CASE WHEN v_fact_entry ->> 'provenance' IN ('owner_qa_reply', 'verified_plan', 'media_observed', 'operator')
               THEN v_fact_entry ->> 'provenance' ELSE 'owner_intake' END,
          NULLIF(v_fact_entry ->> 'display_vi', ''), NULLIF(v_fact_entry ->> 'display_en', ''),
          NULLIF(v_fact_entry ->> 'note_vi', ''), NULLIF(v_fact_entry ->> 'note_en', ''),
          NULLIF(v_fact_entry ->> 'source_ref', ''), v_now);
        IF v_fact_key = 'list_price' AND v_fact_entry ->> 'state' = 'confirmed' THEN
          v_fact_entry := v_fact_entry || jsonb_build_object('currency', 'VND', 'frequency',
            CASE v_property_type WHEN 'Residential' THEN 'OneTime' ELSE 'Monthly' END);
        END IF;
      END IF;
      SELECT x.provenance INTO v_seen_provenance FROM (
        SELECT f.provenance FROM public.property_facts f
         WHERE f.property_id = v_property_id AND f.field_key = v_fact_key AND f.superseded_at IS NULL
        UNION ALL
        SELECT f.provenance FROM public.listing_facts f
         WHERE f.listing_id = v_listing_id AND f.field_key = v_fact_key AND f.superseded_at IS NULL) x;
      CONTINUE WHEN v_seen_provenance = 'owner_qa_reply'
        OR (v_seen_provenance = 'owner_intake' AND v_fact_entry ->> 'provenance' IS DISTINCT FROM 'owner_intake');
      PERFORM public.fact__apply(v_listing_id, v_fact_key, v_fact_entry, v_job.account_id, v_now);
    END LOOP;
  END IF;

  -- After the facts, so that plan_status ends up as the approved bundle says.
  PERFORM public.listing__activate(v_listing_id, v_now);
  PERFORM public.property__activate_bundle(v_property_id, v_bundle_id, v_listing_id, v_now);

  -- With p_dossier_json NULL the caller compiles from the facts just written and calls
  -- listing_dossier_commit in this transaction. Until then the listing is not public, and
  -- section 3 refuses to commit without it.
  v_next_dossier_ver := v_cur_dossier_ver + 1;
  IF p_dossier_json IS NOT NULL THEN
    v_dossier_body := p_dossier_json
      || jsonb_build_object(
           'listing_key', v_listing_id::text,
           'slug', p_slug,
           'version', v_next_dossier_ver
         );
    v_dossier_sha256 := encode(sha256(convert_to(public.jsonb__canonical(v_dossier_body), 'UTF8')), 'hex');
    INSERT INTO public.listing_dossiers (listing_id, version, body, sha256, property_facts_version, digest_scheme, created_at)
    SELECT v_listing_id, v_next_dossier_ver, v_dossier_body, v_dossier_sha256, pr.facts_version, 'mirasa.canonical-json/1', v_now
      FROM public.properties pr WHERE pr.id = v_property_id;
    UPDATE public.listings l SET dossier_version = v_next_dossier_ver WHERE l.id = v_listing_id;
  END IF;

  -- Settle tour_credit hold ONLY on first publication (never touch credits on republish!)
  IF v_is_first_publish THEN
    SELECT r.outcome INTO v_settle_outcome
      FROM public.entitlement_settle(v_job.account_id, v_job.entitlement_hold_id) AS r;

    IF v_settle_outcome = 'settled' THEN
      v_credit_settled := true;
    ELSIF v_settle_outcome = 'replay_settled' THEN
      v_credit_settled := false;
    ELSE
      RAISE EXCEPTION 'publish_listing_job: failed to settle hold % (%)',
        v_job.entitlement_hold_id, v_settle_outcome;
    END IF;
  END IF;

  v_next_rev := v_job.revision + 1;

  UPDATE public.tour_jobs j
     SET listing_id = v_listing_id,
         status = 'published',
         operator = p_operator,
         revision = v_next_rev,
         published_at = COALESCE(j.published_at, v_now),
         closed_at = COALESCE(j.closed_at, v_now),
         updated_at = v_now
   WHERE j.id = v_job.id;

  INSERT INTO public.tour_job_events (
    job_id,
    from_status,
    to_status,
    actor_type,
    actor_id,
    revision,
    note,
    created_at
  )
  VALUES (
    v_job.id,
    v_job.status,
    'published',
    'operator',
    p_operator,
    v_next_rev,
    CASE WHEN v_is_first_publish THEN 'Published listing' ELSE 'Republished listing bundle' END,
    v_now
  );

  -- Enqueue lister publish notification (IDs only, zero PII)
  INSERT INTO public.notification_outbox (
    recipient_account_id,
    recipient_address,
    channel,
    template,
    payload,
    dedupe_key,
    status,
    next_attempt_at
  )
  VALUES (
    v_job.account_id,
    NULL,
    'email',
    'job_published',
    jsonb_build_object(
      'job_id', v_job.id,
      'listing_id', v_listing_id,
      'slug', p_slug,
      'bundle_id', v_bundle_id,
      'bundle_version', v_next_bundle_ver,
      'dossier_version', v_next_dossier_ver
    ),
    'job_published:' || v_job.id::text || ':bundle:' || v_next_bundle_ver::text,
    'pending',
    v_now
  )
  ON CONFLICT (dedupe_key) DO NOTHING;

  -- Append operator audit record
  INSERT INTO public.audit_events (
    actor,
    action,
    subject_type,
    subject_id,
    request_id,
    input_digest,
    result_ref,
    detail
  )
  VALUES (
    p_operator,
    'publish_listing_job',
    'tour_job',
    v_job.id::text,
    'publish:' || p_publication_key,
    decode(v_approved_input_sha, 'hex'),
    'listing:' || v_listing_id::text,
    jsonb_build_object(
      'bundle_id', v_bundle_id,
      'bundle_version', v_next_bundle_ver,
      'dossier_version', v_next_dossier_ver,
      'credit_settled', v_credit_settled
    )
  )
  ON CONFLICT (request_id) DO NOTHING;

  RETURN QUERY SELECT
    'published'::text, false, v_job.id, v_listing_id, v_bundle_id,
    v_next_bundle_ver, v_next_dossier_ver, v_next_rev, v_credit_settled;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Visitor writes (012) now lock the home first. Signatures and grants are unchanged.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lead_create(
  p_listing_slug          text,
  p_session_token         text,   -- NULL for an anonymous visitor
  p_visitor_id            uuid,   -- used only without a session
  p_name                  text,
  p_phone_e164            text,
  p_email                 text,
  p_zalo                  text,
  p_message               text,
  p_preferred_time        text,
  p_source                text,
  p_context               jsonb,  -- view_id, photo_id and intent only
  p_conversation_id       uuid,   -- ignored without a session
  p_consent_notice_version text,
  p_consent_notice_digest text,
  p_contact_hash          bytea,
  p_ip_hash               bytea,
  p_locale                text
)
RETURNS TABLE (created boolean, lead_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account_id uuid;
  v_listing_id uuid;
  v_property_id uuid;
  v_context    jsonb;
  v_lead_id    uuid;
BEGIN
  -- Static messages: a table CHECK failure would echo the row, contacts included.
  IF p_consent_notice_version IS NULL OR length(trim(p_consent_notice_version)) = 0
     OR p_consent_notice_digest IS NULL OR p_consent_notice_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'lead_create: consent is required' USING ERRCODE = '22023';
  END IF;
  IF p_phone_e164 IS NULL AND p_email IS NULL THEN
    RAISE EXCEPTION 'lead_create: a phone or email is required' USING ERRCODE = '22023';
  END IF;
  IF p_name IS NULL OR length(trim(p_name)) = 0 OR length(p_name) > 120
     OR p_phone_e164 !~ '^\+[1-9][0-9]{7,14}$'
     OR length(p_email) > 254
     OR length(p_zalo) > 64
     OR length(p_message) > 1000
     OR length(p_preferred_time) > 120
     OR p_source IS NULL OR p_source NOT IN ('page_form', 'mira_card', 'hud_cta')
     OR p_locale IS NULL OR p_locale NOT IN ('vi', 'en')
     OR p_contact_hash IS NULL OR octet_length(p_contact_hash) <> 32
     OR octet_length(p_ip_hash) <> 32 THEN
    RAISE EXCEPTION 'lead_create: invalid input' USING ERRCODE = '22023';
  END IF;

  IF p_session_token IS NOT NULL THEN
    v_account_id := public.auth_session_account_locked(p_session_token);
  ELSIF p_visitor_id IS NULL THEN
    RAISE EXCEPTION 'lead_create: a session or visitor id is required' USING ERRCODE = '22023';
  END IF;

  -- Find the row unlocked, lock home then listing, and only then test the public view, so
  -- the lead is judged on the state it is stored against. The locks keep the listing
  -- published until the owner notice trigger has run.
  SELECT l.id, l.property_id INTO v_listing_id, v_property_id
    FROM public.listings l WHERE l.slug = p_listing_slug;
  PERFORM 1 FROM public.properties p WHERE p.id = v_property_id FOR SHARE;
  PERFORM 1 FROM public.listings l WHERE l.id = v_listing_id FOR SHARE;
  PERFORM 1 FROM public.public_listings_view v WHERE v.id = v_listing_id AND v.slug = p_listing_slug;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF jsonb_typeof(p_context) = 'object' THEN
    SELECT jsonb_object_agg(e.key, e.value)
      INTO v_context
      FROM jsonb_each(p_context) e
     WHERE e.key IN ('view_id', 'photo_id', 'intent')
       AND jsonb_typeof(e.value) = 'string'
       AND length(e.value #>> '{}') <= 64;
  END IF;

  IF v_account_id IS NOT NULL AND p_conversation_id IS NOT NULL THEN
    PERFORM 1 FROM public.conversations c
      WHERE c.id = p_conversation_id
        AND c.account_id = v_account_id
        AND c.listing_id = v_listing_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'conversation_not_found' USING ERRCODE = 'MR002';
    END IF;
    v_context := COALESCE(v_context, '{}'::jsonb)
      || jsonb_build_object('conversation_id', p_conversation_id);
  END IF;

  INSERT INTO public.leads (
    listing_id, account_id, visitor_id, name, phone_e164, email, zalo,
    message, preferred_time, source, context,
    consent_notice_version, consent_notice_digest, consented_at,
    contact_hash, ip_hash, locale
  )
  VALUES (
    v_listing_id, v_account_id,
    CASE WHEN v_account_id IS NULL THEN p_visitor_id END,
    p_name, p_phone_e164, p_email::citext, p_zalo,
    p_message, p_preferred_time, p_source, v_context,
    p_consent_notice_version, p_consent_notice_digest, now(),
    p_contact_hash, p_ip_hash, p_locale
  )
  ON CONFLICT (listing_id, contact_hash, created_day) DO NOTHING
  RETURNING id INTO v_lead_id;

  RETURN QUERY SELECT v_lead_id IS NOT NULL, v_lead_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.question_create_or_join(
  p_listing_slug    text,
  p_session_token   text,   -- NULL for an anonymous visitor
  p_visitor_id      uuid,   -- used only without a session
  p_conversation_id uuid,   -- ignored without a session
  p_question_text   text,   -- already scrubbed by the app
  p_normalized_text text,   -- normalizeForMatching(p_question_text)
  p_field_key       text,
  p_locale          text,
  p_notify_email    text,   -- non-NULL only with explicit opt-in
  p_notice_version  text,
  p_notice_digest   text
)
RETURNS TABLE (
  question_id      uuid,
  field_key        text,
  created          boolean,
  asker_subscribed boolean
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account_id      uuid;
  v_listing_id      uuid;
  v_property_id     uuid;
  v_dossier_version integer;
  v_dedupe_hash     bytea;
  v_question_id     uuid;
  v_field_key       text;
  v_created         boolean := false;
  v_consented_at    timestamptz := CASE WHEN p_notify_email IS NOT NULL THEN now() END;
BEGIN
  IF p_question_text IS NULL OR length(p_question_text) NOT BETWEEN 1 AND 500
     OR p_normalized_text IS NULL
     OR p_locale IS NULL OR p_locale NOT IN ('vi', 'en')
     OR length(p_notify_email) > 254 THEN
    RAISE EXCEPTION 'question_create_or_join: invalid input' USING ERRCODE = '22023';
  END IF;
  IF p_notify_email IS NOT NULL
     AND (p_notice_version IS NULL OR length(trim(p_notice_version)) = 0
          OR p_notice_digest IS NULL OR p_notice_digest !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'question_create_or_join: consent is required' USING ERRCODE = '22023';
  END IF;

  IF p_session_token IS NOT NULL THEN
    v_account_id := public.auth_session_account_locked(p_session_token);
  ELSIF p_visitor_id IS NULL THEN
    RAISE EXCEPTION 'question_create_or_join: a session or visitor id is required'
      USING ERRCODE = '22023';
  END IF;

  -- Home before listing. The listing lock serializes joining and closing, and the row is
  -- read again under it.
  SELECT l.property_id INTO v_property_id FROM public.listings l WHERE l.slug = p_listing_slug;
  PERFORM 1 FROM public.properties p WHERE p.id = v_property_id FOR SHARE;
  SELECT l.id, l.dossier_version
    INTO v_listing_id, v_dossier_version
    FROM public.listings l
   WHERE l.slug = p_listing_slug
     AND l.property_id = v_property_id
     AND l.status = 'published'
   FOR UPDATE;
  IF v_listing_id IS NULL THEN
    RETURN;
  END IF;

  IF v_account_id IS NOT NULL AND p_conversation_id IS NOT NULL THEN
    PERFORM 1 FROM public.conversations c
      WHERE c.id = p_conversation_id
        AND c.account_id = v_account_id
        AND c.listing_id = v_listing_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'conversation_not_found' USING ERRCODE = 'MR002';
    END IF;
  END IF;

  -- Byte-identical to computeQuestionDedupeHash() in lib/questions/service.ts, so
  -- questions opened before this migration keep deduplicating.
  v_dedupe_hash := sha256(convert_to(
    CASE WHEN p_field_key IS NOT NULL THEN 'field:' || p_field_key
         ELSE 'text:' || p_normalized_text END
    || ':v' || v_dossier_version::text, 'UTF8'));

  SELECT q.id, q.field_key
    INTO v_question_id, v_field_key
    FROM public.listing_questions q
   WHERE q.listing_id = v_listing_id
     AND q.dedupe_hash = v_dedupe_hash
     AND q.status IN ('open', 'sent');

  IF v_question_id IS NULL THEN
    -- question_owner_notice (010) queues the owner email in this transaction.
    INSERT INTO public.listing_questions (listing_id, field_key, question_text, dedupe_hash, locale)
    VALUES (v_listing_id, p_field_key, p_question_text, v_dedupe_hash, p_locale)
    RETURNING id INTO v_question_id;
    v_field_key := p_field_key;
    v_created := true;
  END IF;

  IF v_account_id IS NOT NULL THEN
    INSERT INTO public.question_askers AS qa (
      question_id, asker_key, account_id, conversation_id,
      notify_email, notify_consented_at, notice_version, notice_digest
    )
    VALUES (
      v_question_id, 'account:' || v_account_id, v_account_id, p_conversation_id,
      p_notify_email::citext, v_consented_at,
      CASE WHEN p_notify_email IS NOT NULL THEN p_notice_version END,
      CASE WHEN p_notify_email IS NOT NULL THEN p_notice_digest END
    )
    ON CONFLICT (question_id, asker_key) DO UPDATE
      SET notify_email        = COALESCE(EXCLUDED.notify_email, qa.notify_email),
          notify_consented_at = COALESCE(EXCLUDED.notify_consented_at, qa.notify_consented_at),
          notice_version      = COALESCE(EXCLUDED.notice_version, qa.notice_version),
          notice_digest       = COALESCE(EXCLUDED.notice_digest, qa.notice_digest),
          conversation_id     = COALESCE(qa.conversation_id, EXCLUDED.conversation_id);
  ELSE
    INSERT INTO public.question_askers AS qa (
      question_id, asker_key, visitor_id,
      notify_email, notify_consented_at, notice_version, notice_digest
    )
    VALUES (
      v_question_id, 'visitor:' || p_visitor_id, p_visitor_id,
      p_notify_email::citext, v_consented_at,
      CASE WHEN p_notify_email IS NOT NULL THEN p_notice_version END,
      CASE WHEN p_notify_email IS NOT NULL THEN p_notice_digest END
    )
    ON CONFLICT (question_id, asker_key) DO UPDATE
      SET notify_email        = EXCLUDED.notify_email,
          notify_consented_at = EXCLUDED.notify_consented_at,
          notice_version      = EXCLUDED.notice_version,
          notice_digest       = EXCLUDED.notice_digest
      WHERE qa.notify_email IS NULL AND EXCLUDED.notify_email IS NOT NULL;

    IF p_notify_email IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.question_askers e
       WHERE e.question_id = v_question_id
         AND e.visitor_id = p_visitor_id
         AND e.notify_email = p_notify_email::citext
    ) THEN
      INSERT INTO public.question_askers (
        question_id, asker_key, visitor_id,
        notify_email, notify_consented_at, notice_version, notice_digest
      )
      VALUES (
        v_question_id, 'visitor:' || p_visitor_id || ':' || gen_random_uuid(), p_visitor_id,
        p_notify_email::citext, v_consented_at, p_notice_version, p_notice_digest
      );
    END IF;
  END IF;

  -- Derived from this call only, never from what an existing row holds. Askers in a
  -- Mira chat are answered at their account address (submitOwnerReply).
  RETURN QUERY SELECT v_question_id, v_field_key, v_created,
    p_notify_email IS NOT NULL
      OR (v_account_id IS NOT NULL AND p_conversation_id IS NOT NULL);
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Privileges
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  public.precision__stricter(text, text),
  public.jsonb__canonical(jsonb),
  public.property__lock(uuid),
  public.listing__mirror_fact(uuid, text, jsonb),
  public.fact__apply(uuid, text, jsonb, uuid, timestamptz),
  public.bundle__register(uuid, uuid, text, text, jsonb, text, uuid, timestamptz),
  public.listing__activate(uuid, timestamptz),
  public.property__activate_bundle(uuid, uuid, uuid, timestamptz),
  public.listings__cap_live_offers(),
  public.properties__check_fanout(),
  public.property_lock(uuid, uuid),
  public.property_compile_state(uuid, uuid, timestamptz),
  public.fact_record(uuid, text, jsonb, uuid, timestamptz),
  public.listing_dossier_commit(uuid, integer, integer, jsonb, timestamptz),
  public.bundle_promotion_reserve(text, uuid, uuid, text, text, integer),
  public.property_bundle_publish(text, uuid, text, jsonb, text, timestamptz),
  public.property_bundle_rollback(uuid, uuid, timestamptz),
  public.listing_unpublish(uuid, timestamptz),
  public.property_withdraw(uuid, timestamptz),
  public.bundle_purge_targets(uuid[])
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;

GRANT EXECUTE ON FUNCTION
  public.property_lock(uuid, uuid),
  public.property_compile_state(uuid, uuid, timestamptz),
  public.fact_record(uuid, text, jsonb, uuid, timestamptz),
  public.listing_dossier_commit(uuid, integer, integer, jsonb, timestamptz),
  public.bundle_promotion_reserve(text, uuid, uuid, text, text, integer),
  public.property_bundle_publish(text, uuid, text, jsonb, text, timestamptz),
  public.property_bundle_rollback(uuid, uuid, timestamptz),
  public.listing_unpublish(uuid, timestamptz),
  public.property_withdraw(uuid, timestamptz),
  public.bundle_purge_targets(uuid[])
TO mirasa_ops;
GRANT SELECT ON
  public.sites, public.buildings, public.properties, public.property_private,
  public.property_facts, public.tour_bundle_promotions
TO mirasa_ops;
GRANT UPDATE (answer_property_fact_id) ON public.listing_questions TO mirasa_ops;

-- The commands above replace these direct writes (009, 010). A table-level REVOKE also
-- removes the column-level grants.
REVOKE UPDATE ON public.listings, public.listing_facts FROM mirasa_ops;
REVOKE INSERT ON
  public.listing_dossiers, public.tour_bundles, public.listing_media, public.listing_facts
FROM mirasa_ops;

DO $$
DECLARE
  v_role  text;
  v_table text;
  v_fn    regprocedure;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_app', 'mirasa_auth'] LOOP
    FOREACH v_table IN ARRAY ARRAY['sites', 'buildings', 'properties', 'property_private', 'property_facts',
      'tour_bundle_promotions', 'listing_private'] LOOP
      IF has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT, INSERT, UPDATE, REFERENCES')
         OR has_table_privilege(v_role, 'public.' || v_table, 'DELETE, TRUNCATE, TRIGGER') THEN
        RAISE EXCEPTION '015: % has a privilege on %', v_role, v_table;
      END IF;
    END LOOP;
    -- E1 functions are for mirasa_ops alone.
    FOR v_fn IN
      SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace
         AND (p.proname LIKE '%\_\_%' OR p.proname IN ('mirasa_uuid_v7', 'property_lock', 'property_compile_state',
           'fact_record', 'listing_dossier_commit', 'bundle_promotion_reserve', 'property_bundle_publish',
           'property_bundle_rollback', 'listing_unpublish', 'property_withdraw', 'bundle_purge_targets',
           'publish_listing_job'))
    LOOP
      IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION '015: % can execute %', v_role, v_fn;
      END IF;
    END LOOP;
  END LOOP;
  -- The E0 boundary (012) still holds for the public role.
  FOREACH v_table IN ARRAY ARRAY['leads', 'listing_questions', 'question_askers', 'listings', 'listing_facts', 'listing_dossiers'] LOOP
    IF has_any_column_privilege('mirasa_app', 'public.' || v_table, 'SELECT') THEN
      RAISE EXCEPTION '015: mirasa_app can read %', v_table;
    END IF;
  END LOOP;
  IF has_column_privilege('mirasa_app', 'public.accounts', 'email', 'SELECT') THEN
    RAISE EXCEPTION '015: mirasa_app can read accounts.email';
  END IF;
END;
$$;
