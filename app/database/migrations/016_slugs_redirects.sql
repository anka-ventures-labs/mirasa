-- 016_slugs_redirects.sql
-- Slice E2: opaque slugs, short IDs, retired URLs and asset route keys
-- (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §1.6, §2, §6.6, §7 OD-E1).
--
-- After this file:
--   * every public name ever used is one row in slug_claims, so a retired or reserved name
--     can never be taken again, by any listing;
--   * every short ID ever issued is one row in short_id_claims, so it is never reissued;
--   * media URLs carry a random route key. A listing that already existed also keeps its
--     old listing-ID URLs (legacy_asset_route) until its identity is rotated;
--   * mirasa_app resolves slugs and route keys through three read-only functions and can
--     read none of the new tables.
--
-- Nothing is renamed here: /p/zr3-1615 keeps working until an operator calls
-- listing_rotate_slug (POST /api/ops/listings/<slug>/rotate).
--
-- This file replaces only objects of 015 and is independent of 021, so a database that
-- already has 021 ends up identical to a clean install.
--
-- DEPLOY: stop the old app, migrate, start the new build (the new build needs the
-- functions below; the old one cannot publish a job once they exist).
--
-- LOCK ORDER (015): job, property, listings by ascending id. Claims, redirects and
-- app_config come after.
--
-- ERROR CODES: MR006 slug_changed (the caller worked from an outdated slug)
--              23505 a name or short ID that was used before
--              22023 invalid input   23514 broken invariant

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Short IDs and the shape of a generated slug
-- ---------------------------------------------------------------------------

-- Every short ID ever issued, for listings and homes. Rows are never deleted.
CREATE TABLE public.short_id_claims (
  short_id   text PRIMARY KEY CHECK (short_id ~ '^[0-9a-hjkmnp-tv-z]{10}$'),
  kind       text NOT NULL CHECK (kind IN ('listing', 'property')),
  subject_id uuid NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz
);

-- 50 bits from the server's CSPRNG: ten bytes of a v4 UUID that carry no version or
-- variant bits, five bits each. Not derived from any stored ID.
CREATE FUNCTION public.short_id__generate()
RETURNS text
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_bytes bytea;
  v_id    text;
BEGIN
  LOOP
    v_bytes := uuid_send(gen_random_uuid());
    SELECT string_agg(substr('0123456789abcdefghjkmnpqrstvwxyz', (get_byte(v_bytes, i) & 31) + 1, 1), '')
      INTO v_id FROM unnest(ARRAY[0, 1, 2, 3, 4, 5, 10, 11, 12, 13]) AS i;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.short_id_claims c WHERE c.short_id = v_id);
  END LOOP;
  RETURN v_id;
END;
$$;

-- {type, bedrooms, site, short ID} of a generated slug, or NULL for any other string.
-- The same expression as GENERATED_SLUG_RE in lib/listings/slug.ts.
CREATE FUNCTION public.slug__parts(p_slug text)
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT CASE WHEN length(p_slug) <= 63 THEN regexp_match(p_slug,
    '^(can-ho|nha-pho|nha-rieng|nha)(?:-([0-9]{1,2}pn))?(?:-([a-z0-9]+(?:-[a-z0-9]+)*))?-([0-9a-hjkmnp-tv-z]{10})$') END
$$;

-- Does this text name the unit or stack? With p_strict also the floor and any number in
-- the address, which a slug may not contain either.
CREATE FUNCTION public.property__names_unit(p_property_id uuid, p_text text, p_strict boolean)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH secret AS (
    SELECT s.unit_number, s.stack, s.unparsed_address FROM public.property_private s WHERE s.property_id = p_property_id
  ), token AS (
    SELECT trim(BOTH '-' FROM regexp_replace(lower(x.v), '[^a-z0-9]+', '-', 'g')) AS t
      FROM secret, LATERAL (VALUES (unit_number), (stack)) AS x(v)
    UNION
    SELECT w FROM secret, LATERAL regexp_split_to_table(
             lower(concat_ws(' ', unit_number, stack, CASE WHEN p_strict THEN unparsed_address END)), '[^a-z0-9]+') AS w
     WHERE w ~ '[0-9]'
    UNION
    SELECT f.value #>> '{}' FROM public.property_facts f
     WHERE p_strict AND f.property_id = p_property_id AND f.field_key = 'floor_level'
       AND f.state = 'confirmed' AND f.superseded_at IS NULL
  ), subject AS (
    SELECT regexp_replace(lower(p_text), '[^a-z0-9]+', '-', 'g') AS s
  )
  SELECT EXISTS (
    SELECT 1 FROM token, subject
     WHERE t <> '' AND ((length(t) >= 3 AND strpos(s, t) > 0) OR strpos('-' || s || '-', '-' || t || '-') > 0))
$$;

-- ---------------------------------------------------------------------------
-- 2. The claim registry, reserved names and retired URLs
-- ---------------------------------------------------------------------------

-- One row per name, whatever it is used for. The primary key is what settles races.
CREATE TABLE public.slug_claims (
  slug       text PRIMARY KEY,
  kind       text NOT NULL CHECK (kind IN ('canonical', 'historical', 'reserved')),
  listing_id uuid REFERENCES public.listings(id),
  claimed_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'reserved') = (listing_id IS NULL)),
  CHECK (kind = 'reserved' OR slug ~ '^[a-z0-9][a-z0-9-]{2,62}$')
);
CREATE UNIQUE INDEX slug_claims_one_canonical ON public.slug_claims (listing_id) WHERE kind = 'canonical';

CREATE TABLE public.reserved_slugs (
  slug       text PRIMARY KEY REFERENCES public.slug_claims(slug),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A name that was public once. `gone` answers 410 for good and says nothing about where
-- the listing went; `redirect` answers 301 while the listing is reachable.
CREATE TABLE public.listing_slug_redirects (
  old_slug    text PRIMARY KEY REFERENCES public.slug_claims(slug)
              CHECK (old_slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  listing_id  uuid NOT NULL REFERENCES public.listings(id),
  disposition text NOT NULL CHECK (disposition IN ('redirect', 'gone')),
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  text
);
CREATE INDEX listing_slug_redirects_listing_idx ON public.listing_slug_redirects (listing_id);

CREATE FUNCTION public.reserved_slugs__claim()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  INSERT INTO public.slug_claims (slug, kind) VALUES (NEW.slug, 'reserved');
  RETURN NEW;
END;
$$;
CREATE TRIGGER reserved_slugs_claim
  BEFORE INSERT ON public.reserved_slugs
  FOR EACH ROW EXECUTE FUNCTION public.reserved_slugs__claim();

-- Only a name this listing no longer uses, or one nobody ever used, can be retired.
CREATE FUNCTION public.listing_slug_redirects__claim()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  INSERT INTO public.slug_claims AS c (slug, kind, listing_id) VALUES (NEW.old_slug, 'historical', NEW.listing_id)
  ON CONFLICT (slug) DO UPDATE SET kind = 'historical'
    WHERE c.kind = 'historical' AND c.listing_id = EXCLUDED.listing_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'slug: the name is in use or belongs to another listing' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER listing_slug_redirects_claim
  BEFORE INSERT OR UPDATE OF old_slug, listing_id ON public.listing_slug_redirects
  FOR EACH ROW EXECUTE FUNCTION public.listing_slug_redirects__claim();

-- Reserved names first: a live listing that already uses one stops the migration.
INSERT INTO public.reserved_slugs (slug)
SELECT unnest(ARRAY['_fixture', 'new', 'edit', 'admin', 'api', 'media', 'thue', 'ban', 'toa-nha', 'account',
  'signin', 'create', 'privacy', 'terms', 'reply', 'tours', 'atum', 'sitemap', 'robots']);

-- ---------------------------------------------------------------------------
-- 3. Columns and backfill
-- ---------------------------------------------------------------------------
ALTER TABLE public.properties ADD COLUMN short_id text;
ALTER TABLE public.listings
  ADD COLUMN short_id           text,
  -- Names this offer in public media URLs, and in its dossier once legacy_asset_route is off.
  ADD COLUMN asset_route_key    uuid NOT NULL DEFAULT gen_random_uuid(),
  -- True only for offers whose listing-ID media URLs were public before this migration (or
  -- that were inserted with an old-style slug). Rotation turns it off for good.
  ADD COLUMN legacy_asset_route boolean;

UPDATE public.properties SET short_id = public.short_id__generate() WHERE short_id IS NULL;
UPDATE public.listings SET short_id = public.short_id__generate() WHERE short_id IS NULL;
UPDATE public.listings SET legacy_asset_route = true WHERE legacy_asset_route IS NULL;

INSERT INTO public.short_id_claims (short_id, kind, subject_id)
SELECT p.short_id, 'property', p.id FROM public.properties p
UNION ALL
SELECT l.short_id, 'listing', l.id FROM public.listings l;
INSERT INTO public.slug_claims (slug, kind, listing_id)
SELECT l.slug, 'canonical', l.id FROM public.listings l;

ALTER TABLE public.properties
  ALTER COLUMN short_id SET NOT NULL,
  ADD CONSTRAINT properties_short_id_key UNIQUE (short_id),
  ADD CONSTRAINT properties_short_id_check CHECK (short_id ~ '^[0-9a-hjkmnp-tv-z]{10}$');
ALTER TABLE public.listings
  ALTER COLUMN short_id SET NOT NULL,
  ALTER COLUMN legacy_asset_route SET NOT NULL,
  ADD CONSTRAINT listings_short_id_key UNIQUE (short_id),
  ADD CONSTRAINT listings_short_id_check CHECK (short_id ~ '^[0-9a-hjkmnp-tv-z]{10}$'),
  ADD CONSTRAINT listings_asset_route_key_key UNIQUE (asset_route_key);

-- ---------------------------------------------------------------------------
-- 4. Identity is assigned and claimed by the database, for every writer
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.properties__assign_short_id()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  NEW.short_id := COALESCE(NEW.short_id, public.short_id__generate());
  RETURN NEW;
END;
$$;
CREATE TRIGGER properties_assign_short_id
  BEFORE INSERT ON public.properties
  FOR EACH ROW EXECUTE FUNCTION public.properties__assign_short_id();

-- A generated slug brings its own short ID. Such a listing never had listing-ID URLs.
CREATE FUNCTION public.listings__assign_identity()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_from_slug text := (public.slug__parts(NEW.slug))[4];
BEGIN
  NEW.short_id := COALESCE(NEW.short_id, v_from_slug, public.short_id__generate());
  NEW.legacy_asset_route := COALESCE(NEW.legacy_asset_route, v_from_slug IS NULL);
  RETURN NEW;
END;
$$;
CREATE TRIGGER listings_assign_identity
  BEFORE INSERT ON public.listings
  FOR EACH ROW EXECUTE FUNCTION public.listings__assign_identity();

CREATE FUNCTION public.short_id__claim()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.short_id = OLD.short_id THEN RETURN NULL; END IF;
    UPDATE public.short_id_claims c SET retired_at = now() WHERE c.short_id = OLD.short_id;
  END IF;
  INSERT INTO public.short_id_claims (short_id, kind, subject_id) VALUES (NEW.short_id, TG_ARGV[0], NEW.id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER properties_claim_short_id
  AFTER INSERT OR UPDATE OF short_id ON public.properties
  FOR EACH ROW EXECUTE FUNCTION public.short_id__claim('property');
CREATE TRIGGER listings_claim_short_id
  AFTER INSERT OR UPDATE OF short_id ON public.listings
  FOR EACH ROW EXECUTE FUNCTION public.short_id__claim('listing');

CREATE FUNCTION public.listings__claim_slug()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.slug = OLD.slug THEN RETURN NULL; END IF;
    UPDATE public.slug_claims c SET kind = 'historical' WHERE c.slug = OLD.slug AND c.listing_id = NEW.id;
  END IF;
  -- Fails on any name used before, including this listing's own old ones (no cycles).
  INSERT INTO public.slug_claims (slug, kind, listing_id) VALUES (NEW.slug, 'canonical', NEW.id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER listings_claim_slug
  AFTER INSERT OR UPDATE OF slug ON public.listings
  FOR EACH ROW EXECUTE FUNCTION public.listings__claim_slug();

-- What a media URL and the dossier call this offer.
CREATE FUNCTION public.listing__public_key(p_listing_id uuid)
RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT CASE WHEN l.legacy_asset_route THEN l.id ELSE l.asset_route_key END::text
    FROM public.listings l WHERE l.id = p_listing_id
$$;

-- Checked at commit: an old name never just disappears, and a live offer never keeps a
-- dossier that carries its old identity.
CREATE FUNCTION public.listings__check_identity()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.slug <> OLD.slug AND NOT EXISTS (
    SELECT 1 FROM public.listing_slug_redirects r WHERE r.old_slug = OLD.slug AND r.listing_id = NEW.id) THEN
    RAISE EXCEPTION 'a slug changes only through listing_rotate_slug' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1
    FROM public.listings l
    JOIN public.listing_dossiers d ON d.listing_id = l.id AND d.version = l.dossier_version
   WHERE l.id = NEW.id AND l.lifecycle IN ('active', 'under_offer', 'paused')
     AND (d.body ->> 'slug', d.body ->> 'listing_key') IS DISTINCT FROM (l.slug, public.listing__public_key(l.id));
  IF FOUND THEN
    RAISE EXCEPTION 'listing identity changed without recompiling its dossier' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER listings_check_identity
  AFTER UPDATE ON public.listings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.slug IS DISTINCT FROM NEW.slug
                     OR OLD.asset_route_key IS DISTINCT FROM NEW.asset_route_key
                     OR OLD.legacy_asset_route IS DISTINCT FROM NEW.legacy_asset_route)
  EXECUTE FUNCTION public.listings__check_identity();

-- A listing published from a job gets a generated name that says nothing about the unit,
-- whatever the operator or the owner's slug_hint asked for.
CREATE FUNCTION public.tour_jobs__check_slug()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM public.listings l
    WHERE l.id = NEW.listing_id
      AND (l.short_id = (public.slug__parts(l.slug))[4]) IS TRUE
      AND NOT public.property__names_unit(l.property_id, l.slug, true)
      AND (l.unit_precision <> 'hidden' OR (public.slug__parts(l.slug))[3] IS NULL);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'publish: the slug must come from the generator and must not name the unit or a hidden site' USING ERRCODE = '22023';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER tour_jobs_check_slug
  AFTER UPDATE OF listing_id ON public.tour_jobs
  FOR EACH ROW WHEN (OLD.listing_id IS NULL AND NEW.listing_id IS NOT NULL)
  EXECUTE FUNCTION public.tour_jobs__check_slug();

-- ---------------------------------------------------------------------------
-- 5. Projection and compiler: 015 with the public key instead of the listing ID, and two
--    more columns masked below exact precision. Columns, order and types are unchanged.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.public_listings_view AS
SELECT
  l.id,
  l.slug,
  -- A legacy site key can contain the unit (the pilot's does).
  CASE WHEN p.unit_precision = 'exact' AND l.unit_precision = 'exact' THEN l.site_id ELSE s.slug END AS site_id,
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
  CASE WHEN p.unit_precision = 'exact' AND l.unit_precision = 'exact' THEN l.plan_source
       WHEN jsonb_typeof(l.plan_source) = 'object' THEN l.plan_source - 'stack' END AS plan_source,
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
JOIN public.sites AS s
  ON s.id = p.site_id
JOIN public.listing_dossiers AS d
  ON d.listing_id = l.id
 AND d.version = l.dossier_version
 AND d.property_facts_version = p.facts_version
WHERE l.status = 'published';

CREATE OR REPLACE FUNCTION public.property_compile_state(p_property_id uuid, p_include_listing uuid, p_now timestamptz)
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
    'listing_key', public.listing__public_key(l.id),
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

CREATE OR REPLACE FUNCTION public.listing_dossier_commit(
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
    ('listing_key',     p_body -> 'listing_key' = v_state -> 'listing_key'),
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

-- ---------------------------------------------------------------------------
-- 6. Public lookups (mirasa_app). "Reachable" is membership of public_listings_view.
-- ---------------------------------------------------------------------------

-- §2.3, in order. canonical_slug is set for `render` and `redirect` only.
CREATE FUNCTION public.slug_resolve(p_slug text)
RETURNS TABLE (outcome text, canonical_slug text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_kind        text;
  v_listing_id  uuid;
  v_disposition text;
  v_parts       text[];
BEGIN
  outcome := 'not_found';
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{2,62}$' THEN RETURN NEXT; RETURN; END IF;

  SELECT c.kind, c.listing_id, r.disposition INTO v_kind, v_listing_id, v_disposition
    FROM public.slug_claims c LEFT JOIN public.listing_slug_redirects r ON r.old_slug = c.slug
   WHERE c.slug = p_slug;

  IF v_kind = 'canonical' THEN
    SELECT v.slug INTO canonical_slug FROM public.public_listings_view v WHERE v.id = v_listing_id AND v.slug = p_slug;
    IF FOUND THEN outcome := 'render'; END IF;
  ELSIF v_disposition = 'gone' THEN
    outcome := 'gone';
  ELSIF v_disposition = 'redirect' THEN
    SELECT v.slug INTO canonical_slug FROM public.public_listings_view v WHERE v.id = v_listing_id AND v.slug <> p_slug;
    IF FOUND THEN outcome := 'redirect'; END IF;
  ELSIF v_kind IS NULL THEN
    -- Never claimed: a generated name with a current short ID and other decoration. The
    -- site part must be the listing's own or absent, so nobody can put words in our URLs
    -- or probe which site a hidden listing is on. A listing whose own slug was not
    -- generated is left out: its URL could reveal what the alias does not.
    v_parts := public.slug__parts(p_slug);
    SELECT v.slug INTO canonical_slug
      FROM public.listings l JOIN public.public_listings_view v ON v.id = l.id
     WHERE l.short_id = v_parts[4] AND (public.slug__parts(l.slug))[4] = l.short_id
       AND (v_parts[3] IS NULL OR v_parts[3] = (public.slug__parts(l.slug))[3]);
    IF FOUND THEN outcome := 'redirect'; END IF;
  END IF;
  RETURN NEXT;
END;
$$;

-- The key a page puts in its media URLs.
CREATE FUNCTION public.listing_asset_key(p_listing_id uuid)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT l.asset_route_key FROM public.listings l JOIN public.public_listings_view v ON v.id = l.id
   WHERE l.id = p_listing_id
$$;

-- The reachable listing behind the first segment of a media URL.
CREATE FUNCTION public.asset_route_resolve(p_key text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH k AS (SELECT CASE WHEN p_key ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN p_key::uuid END AS key)
  SELECT v.id
    FROM k JOIN public.listings l ON l.asset_route_key = k.key OR (l.id = k.key AND l.legacy_asset_route)
    JOIN public.public_listings_view v ON v.id = l.id
$$;

-- ---------------------------------------------------------------------------
-- 7. Rotation (mirasa_ops)
-- ---------------------------------------------------------------------------

-- Give a listing a new generated slug and retire the old one. The caller recompiles the
-- dossier in the same transaction (section 4 and 015 refuse to commit otherwise).
--
-- When the new slug carries a new short ID the media route key changes with it, the
-- listing-ID route is switched off, and every old alias dies. That is required for `gone`
-- and for a stricter precision, which in turn must be `gone`: a 301 would publish the very
-- mapping the change is meant to end. Precision can only become stricter. It is applied to
-- the home, because offers of one home share its tour.
CREATE FUNCTION public.listing_rotate_slug(
  p_listing_id     uuid,
  p_expected_slug  text,
  p_new_slug       text,
  p_disposition    text,
  p_unit_precision text,          -- NULL keeps the current one
  p_title          text,          -- NULL keeps the current one
  p_reason         text,
  p_actor          text,
  p_request_id     text,
  p_now            timestamptz
)
RETURNS TABLE (property_id uuid, short_id text, asset_route_key uuid, ids_rotated boolean, unit_precision text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_property  uuid;
  v_old       public.listings%ROWTYPE;
  v_parts     text[] := public.slug__parts(p_new_slug);
  v_rotate    boolean;
  v_before    text;
  v_after     text;
  v_tighten   boolean;
  v_title     text;
  v_asset_key uuid;
  v_error     text;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  v_property := public.property_lock(NULL, p_listing_id);
  SELECT * INTO v_old FROM public.listings l WHERE l.id = p_listing_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'rotate: listing not found' USING ERRCODE = '22023'; END IF;
  IF v_old.slug IS DISTINCT FROM p_expected_slug THEN
    RAISE EXCEPTION 'slug_changed' USING ERRCODE = 'MR006';
  END IF;

  SELECT public.precision__stricter(p.unit_precision, v_old.unit_precision) INTO v_before
    FROM public.properties p WHERE p.id = v_property;
  v_after := public.precision__stricter(v_before, COALESCE(p_unit_precision, v_before));
  v_tighten := v_after <> v_before;
  v_rotate := v_parts[4] IS DISTINCT FROM v_old.short_id;
  v_title := COALESCE(NULLIF(trim(p_title), ''), v_old.title);

  v_error := CASE
    WHEN v_parts IS NULL THEN 'the new slug was not generated'
    WHEN p_disposition IS NULL OR p_disposition NOT IN ('redirect', 'gone') THEN 'disposition must be redirect or gone'
    WHEN COALESCE(trim(p_actor), '') = '' OR COALESCE(trim(p_reason), '') = '' THEN 'actor and reason are required'
    WHEN p_unit_precision IS NOT NULL AND p_unit_precision <> v_after THEN 'precision can only become stricter'
    -- A name that was never public needs no tombstone, so there is nothing to retire.
    WHEN v_old.published_at IS NULL THEN 'the listing was never public'
    WHEN v_tighten AND p_disposition <> 'gone' THEN 'a stricter precision needs disposition gone'
    WHEN p_disposition = 'gone' AND NOT v_rotate THEN 'disposition gone needs a new short ID'
    WHEN p_disposition = 'redirect' AND v_after <> 'exact' AND public.property__names_unit(v_property, v_old.slug, true)
      THEN 'the old slug names the unit and cannot redirect'
    WHEN public.property__names_unit(v_property, p_new_slug, true) THEN 'the new slug names the unit'
    WHEN v_after = 'hidden' AND v_parts[3] IS NOT NULL THEN 'a hidden listing cannot name its site'
    WHEN v_after <> 'exact' AND public.property__names_unit(v_property, v_title, false) THEN 'the title names the unit'
    -- The other offers become stricter too, and their old URLs would still say too much.
    WHEN v_tighten AND EXISTS (
      SELECT 1 FROM public.listings o
       WHERE o.property_id = v_property AND o.id <> p_listing_id
         AND (o.legacy_asset_route OR public.slug__parts(o.slug) IS NULL
              OR (v_after = 'hidden' AND (public.slug__parts(o.slug))[3] IS NOT NULL)))
      THEN 'rotate the other offers of this home first'
  END;
  IF v_error IS NOT NULL THEN RAISE EXCEPTION 'rotate: %', v_error USING ERRCODE = '22023'; END IF;

  IF v_tighten THEN
    -- The recompiled dossiers will show these as withheld. Without a fact behind them the
    -- compiler would add one halfway through and find the other offers out of date.
    PERFORM public.fact__write(v_property, p_listing_id, k, '{"state": "withheld"}', NULL, NULL, p_now)
       FROM unnest(ARRAY['unit_number', 'floor_level', 'floor_band']) AS k
      WHERE NOT EXISTS (SELECT 1 FROM public.property_facts f
                         WHERE f.property_id = v_property AND f.field_key = k AND f.superseded_at IS NULL);
    -- A new facts version hides every live offer until it is recompiled.
    UPDATE public.properties p
       SET unit_precision = v_after, facts_version = p.facts_version + 1, updated_at = p_now
     WHERE p.id = v_property;
    UPDATE public.listings l
       SET unit_precision = public.precision__stricter(l.unit_precision, v_after), entry_level = NULL,
           floor_band = CASE WHEN v_after = 'hidden' THEN NULL ELSE l.floor_band END
     WHERE l.property_id = v_property;
  END IF;
  UPDATE public.listings l
     SET slug = p_new_slug, short_id = v_parts[4], title = v_title, modification_timestamp = p_now,
         asset_route_key = CASE WHEN v_rotate THEN gen_random_uuid() ELSE l.asset_route_key END,
         legacy_asset_route = l.legacy_asset_route AND NOT v_rotate
   WHERE l.id = p_listing_id
  RETURNING l.asset_route_key INTO v_asset_key;

  INSERT INTO public.listing_slug_redirects (old_slug, listing_id, disposition, reason, created_at, created_by)
  VALUES (v_old.slug, p_listing_id, p_disposition, p_reason, p_now, p_actor);
  -- Older redirects would lead to the new name just the same.
  IF p_disposition = 'gone' THEN
    UPDATE public.listing_slug_redirects r SET disposition = 'gone'
     WHERE r.disposition = 'redirect'
       AND r.listing_id IN (SELECT l.id FROM public.listings l
                             WHERE l.id = p_listing_id OR (v_tighten AND l.property_id = v_property));
  END IF;

  UPDATE public.app_config c SET value = to_jsonb(p_new_slug)
   WHERE c.key = 'pilot_listing_slug' AND c.value = to_jsonb(v_old.slug);

  INSERT INTO public.audit_events (actor, action, subject_type, subject_id, request_id, result_ref, detail)
  VALUES (p_actor, 'ops.listing.rotate_slug', 'listing', p_listing_id::text, p_request_id, p_new_slug,
    jsonb_build_object('old_slug', v_old.slug, 'new_slug', p_new_slug, 'disposition', p_disposition,
      'ids_rotated', v_rotate, 'unit_precision_before', v_before, 'unit_precision_after', v_after, 'reason', p_reason));

  RETURN QUERY SELECT v_property, v_parts[4], v_asset_key, v_rotate, v_after;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Privileges
-- ---------------------------------------------------------------------------
REVOKE ALL ON
  public.slug_claims, public.reserved_slugs, public.listing_slug_redirects, public.short_id_claims
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;
REVOKE ALL ON FUNCTION
  public.short_id__generate(),
  public.slug__parts(text),
  public.property__names_unit(uuid, text, boolean),
  public.reserved_slugs__claim(),
  public.listing_slug_redirects__claim(),
  public.properties__assign_short_id(),
  public.listings__assign_identity(),
  public.short_id__claim(),
  public.listings__claim_slug(),
  public.listing__public_key(uuid),
  public.listings__check_identity(),
  public.tour_jobs__check_slug(),
  public.slug_resolve(text),
  public.listing_asset_key(uuid),
  public.asset_route_resolve(text),
  public.listing_rotate_slug(uuid, text, text, text, text, text, text, text, text, timestamptz)
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;

GRANT EXECUTE ON FUNCTION
  public.slug_resolve(text), public.listing_asset_key(uuid), public.asset_route_resolve(text)
TO mirasa_app;
GRANT EXECUTE ON FUNCTION
  public.listing_rotate_slug(uuid, text, text, text, text, text, text, text, text, timestamptz)
TO mirasa_ops;
-- Lets an operator who lost a rotation response find the new name.
GRANT SELECT ON public.listing_slug_redirects TO mirasa_ops;

DO $$
DECLARE
  v_role  text;
  v_table text;
  v_fn    regprocedure;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_app', 'mirasa_auth', 'mirasa_ops'] LOOP
    FOREACH v_table IN ARRAY ARRAY['slug_claims', 'reserved_slugs', 'listing_slug_redirects', 'short_id_claims'] LOOP
      IF has_any_column_privilege(v_role, 'public.' || v_table, 'INSERT, UPDATE, REFERENCES')
         OR has_table_privilege(v_role, 'public.' || v_table, 'DELETE, TRUNCATE, TRIGGER')
         OR (v_role <> 'mirasa_ops' AND has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT')) THEN
        RAISE EXCEPTION '016: % has a privilege on %', v_role, v_table;
      END IF;
    END LOOP;
    FOR v_fn IN
      SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace
         AND (p.proname LIKE '%\_\_%'
              OR (v_role <> 'mirasa_ops' AND p.proname IN ('listing_rotate_slug', 'property_compile_state', 'listing_dossier_commit')))
    LOOP
      IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION '016: % can execute %', v_role, v_fn;
      END IF;
    END LOOP;
  END LOOP;
  -- The E0 and E1 boundary still holds for the public role.
  FOREACH v_table IN ARRAY ARRAY['listings', 'properties', 'property_private', 'listing_private', 'listing_dossiers', 'leads'] LOOP
    IF has_any_column_privilege('mirasa_app', 'public.' || v_table, 'SELECT, INSERT, UPDATE') THEN
      RAISE EXCEPTION '016: mirasa_app has a privilege on %', v_table;
    END IF;
  END LOOP;
END;
$$;
