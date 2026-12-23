-- 020: public, unlisted and private listings; the catalog; self-serve listing management.
-- Slice E4 of docs/DOMAIN_AND_ATUM_ARCHITECTURE.md (§1.4, §2.4, §4, OD-E3, OD-E7).
--
-- A page is served when its offer is live, public or unlisted, not expired, run by a lister
-- who still has authority, and compiled from the home's current facts and tour.
-- `public_listings_view` answers that and nothing else does. `catalog_listings_v` is the
-- subset anybody may be shown without asking for it; every list of homes reads it.
--
-- EXPIRY: an offer activated or renewed from now on runs for 60 days. Offers that are live
-- today have no date (NULL) and keep running until somebody renews or closes them.
--
-- LINKS: public to unlisted replaces the slug, short ID and media key. The old address
-- answers 410 for good.
--
-- mirasa_app loses SELECT on tour_bundles, listing_media and listing_faq. The media route
-- asks public_asset_lookup instead.
--
-- Independent of 021: applies before or after it.

SET LOCAL lock_timeout = '5s';

-- What the public can open right now. Compared again at the end.
CREATE TEMP TABLE e4_reachable ON COMMIT DROP AS SELECT v.id FROM public.public_listings_view v;

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
ALTER TABLE public.listings
  ADD COLUMN expires_at      timestamptz,
  ADD COLUMN slug_was_public boolean NOT NULL DEFAULT false;
UPDATE public.listings l SET slug_was_public = true WHERE l.visibility = 'public' AND l.published_at IS NOT NULL;
-- 017 keeps the two in step with a trigger. This makes it a fact.
ALTER TABLE public.listings
  ADD CONSTRAINT listings_noindex_follows_visibility CHECK (noindex = (visibility <> 'public'));

-- ---------------------------------------------------------------------------
-- 2. Private helpers
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.listing__next_expiry()
RETURNS timestamptz
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT now() + interval '60 days' $$;

-- What every command returns, so a screen can go on from it. The slug and short ID may
-- have changed.
CREATE FUNCTION public.listing__state(p_listing_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT jsonb_build_object('listing_id', l.id, 'short_id', l.short_id, 'slug', l.slug, 'lifecycle', l.lifecycle,
           'visibility', l.visibility, 'owner_paused', l.owner_paused, 'revision', l.revision, 'expires_at', l.expires_at)
    FROM public.listings l WHERE l.id = p_listing_id
$$;

-- A new name for an existing offer. The same rules as in listing_create_from_property (018).
CREATE FUNCTION public.listing__fresh_slug(p_property_id uuid, p_unit_precision text)
RETURNS text
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_type  text;
  v_beds  text;
  v_place text;
  v_slug  text;
BEGIN
  SELECT CASE p.property_sub_type WHEN 'Apartment' THEN 'can-ho' WHEN 'Condominium' THEN 'can-ho'
           WHEN 'Townhouse' THEN 'nha-pho' WHEN 'SingleFamilyResidence' THEN 'nha-rieng' ELSE 'nha' END
    INTO STRICT v_type FROM public.properties p WHERE p.id = p_property_id;
  SELECT '-' || (f.value #>> '{}') || 'pn' INTO v_beds FROM public.property_facts f
   WHERE f.property_id = p_property_id AND f.field_key = 'bedrooms_total' AND f.superseded_at IS NULL
     AND f.state = 'confirmed' AND (f.value #>> '{}') ~ '^[1-9][0-9]?$';
  IF p_unit_precision <> 'hidden' THEN
    SELECT '-' || (public.slug__parts(l.slug))[3] INTO v_place FROM public.listings l
     WHERE l.property_id = p_property_id AND (public.slug__parts(l.slug))[3] IS NOT NULL ORDER BY l.created_at DESC LIMIT 1;
  END IF;
  FOR i IN 1..20 LOOP
    v_slug := concat(v_type, v_beds, v_place, '-', public.short_id__generate());
    IF public.slug__parts(v_slug) IS NOT NULL AND NOT public.property__names_unit(p_property_id, v_slug, true) THEN
      RETURN v_slug;
    END IF;
    IF i = 10 THEN v_beds := NULL; v_place := NULL; END IF;   -- the decoration itself says too much
  END LOOP;
  RAISE EXCEPTION 'could not generate a slug';
END;
$$;

-- The offer behind a short ID in an /account URL, for an account with any role on it. A
-- short ID that was replaced still works here: only members can ask.
CREATE FUNCTION public.listing__by_short_id(p_account_id uuid, p_short_id text)
RETURNS uuid
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_id uuid;
BEGIN
  SELECT c.subject_id INTO v_id
    FROM public.short_id_claims c CROSS JOIN LATERAL public.listing__roles(p_account_id, c.subject_id) r
   WHERE c.short_id = p_short_id AND c.kind = 'listing' AND (r.is_lister OR r.is_agent OR r.is_viewer OR r.is_owner);
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. 017 and 018, now with expiry and link replacement
-- ---------------------------------------------------------------------------

-- 017, plus: a renewal counts as a change, and `slug_was_public`.
CREATE OR REPLACE FUNCTION public.listings__sync_visibility()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT p.ownership_epoch INTO NEW.ownership_epoch FROM public.properties p WHERE p.id = NEW.property_id;
    NEW.visibility := COALESCE(NEW.visibility,
      CASE WHEN NEW.lifecycle = 'draft' THEN 'private' WHEN NEW.noindex THEN 'unlisted' ELSE 'public' END);
  ELSE
    IF NEW.ownership_epoch IS DISTINCT FROM OLD.ownership_epoch THEN
      RAISE EXCEPTION 'listings.ownership_epoch is immutable' USING ERRCODE = 'check_violation';
    END IF;
    -- A writer that only knows noindex can restrict, never publish.
    IF NEW.visibility IS NOT DISTINCT FROM OLD.visibility AND NEW.noindex AND NOT OLD.noindex AND NEW.visibility = 'public' THEN
      NEW.visibility := 'unlisted';
    END IF;
    IF (NEW.lifecycle, NEW.visibility, NEW.visibility_ceiling, NEW.owner_paused, NEW.lister_account_id, NEW.expires_at, NEW.dossier_version)
       IS DISTINCT FROM (OLD.lifecycle, OLD.visibility, OLD.visibility_ceiling, OLD.owner_paused, OLD.lister_account_id, OLD.expires_at, OLD.dossier_version) THEN
      NEW.revision := OLD.revision + 1;
    END IF;
  END IF;
  NEW.noindex := NEW.visibility <> 'public';
  -- Remembers that search engines could have found the current address, through any number
  -- of later changes, until the address itself is replaced.
  NEW.slug_was_public := (NEW.visibility = 'public' AND NEW.lifecycle IN ('active', 'under_offer'))
    OR (TG_OP = 'UPDATE' AND NEW.short_id = OLD.short_id AND OLD.slug_was_public);
  RETURN NEW;
END;
$$;

-- An operator-supplied noindex dossier also triggers a visibility change. Check the
-- final state because listing__set_visibility rotates after changing visibility.
-- A first publication (no prior dossier) has no publicly shared URL to retire.
CREATE FUNCTION public.listings__check_unlisted_link()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.listings l WHERE l.id = OLD.id AND l.visibility = 'unlisted'
               AND (l.short_id = OLD.short_id OR l.asset_route_key = OLD.asset_route_key)) THEN
    RAISE EXCEPTION 'change_visibility_first' USING ERRCODE = '22023';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.listings__check_unlisted_link() FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;
CREATE CONSTRAINT TRIGGER listings_check_unlisted_link
  AFTER UPDATE ON public.listings DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.visibility <> 'unlisted' AND NEW.visibility = 'unlisted'
                     AND OLD.slug_was_public AND OLD.dossier_version > 0)
  EXECUTE FUNCTION public.listings__check_unlisted_link();

-- 018, plus: a first or renewed publication by an operator starts 60 days.
CREATE OR REPLACE FUNCTION public.listing__activate(p_listing_id uuid, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM public.listings l JOIN public.properties p ON p.id = l.property_id
    WHERE l.id = p_listing_id
      AND (p.ownership_epoch <> l.ownership_epoch OR p.availability_hold = 'sold'
           OR (p.availability_hold = 'rented' AND l.transaction_type = 'lease'));
  IF FOUND THEN
    RAISE EXCEPTION 'publish: the home was sold, let or handed over' USING ERRCODE = '22023';
  END IF;
  UPDATE public.listings l
     SET lifecycle = CASE WHEN l.lifecycle IN ('draft', 'archived') THEN 'active' ELSE l.lifecycle END,
         visibility = CASE WHEN l.published_at IS NULL AND l.visibility_set_at IS NULL AND l.visibility = 'private'
                           THEN 'public' ELSE l.visibility END,
         expires_at = CASE WHEN l.published_at IS NULL OR l.lifecycle IN ('draft', 'archived')
                           THEN public.listing__next_expiry() ELSE l.expires_at END,
         published_at = COALESCE(l.published_at, p_now), modification_timestamp = p_now
   WHERE l.id = p_listing_id;
END;
$$;

-- 018, plus: activation starts 60 days, an expired offer cannot simply be resumed, and a
-- page compiled under an older name is compiled again.
CREATE OR REPLACE FUNCTION public.listing__transition(
  p_listing_id uuid, p_to text, p_expected_revision integer, p_confirm boolean,
  p_is_lister boolean, p_is_agent boolean, p_is_owner boolean, p_actor text, p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old      public.listings%ROWTYPE;
  v_home     public.properties%ROWTYPE;
  v_dossier  jsonb;
  v_others   uuid[] := '{}';
BEGIN
  SELECT * INTO STRICT v_old FROM public.listings l WHERE l.id = p_listing_id;
  SELECT * INTO STRICT v_home FROM public.properties p WHERE p.id = v_old.property_id;
  IF p_to IS NULL OR p_to NOT IN ('active', 'under_offer', 'paused', 'rented', 'sold', 'archived') THEN
    PERFORM public.rpc__reject('invalid_transition');   -- drafts are created, expiry is a job
  END IF;
  -- What the caller's role covers.
  IF NOT (p_is_lister
          OR (p_is_agent AND (p_to = 'paused' OR (p_to = 'active' AND v_old.lifecycle = 'paused')))
          OR (p_is_owner AND p_to IN ('paused', 'archived'))) THEN
    PERFORM public.rpc__not_found();
  END IF;
  IF v_old.revision IS DISTINCT FROM p_expected_revision THEN PERFORM public.rpc__conflict('listing_changed'); END IF;
  -- An owner may pause an offer that is already paused, to keep others from resuming it.
  IF (CASE v_old.lifecycle
        WHEN 'draft'       THEN p_to IN ('active', 'archived')
        WHEN 'active'      THEN p_to IN ('paused', 'under_offer', 'rented', 'sold', 'archived')
        WHEN 'under_offer' THEN p_to IN ('active', 'paused', 'rented', 'sold', 'archived')
        WHEN 'paused'      THEN p_to IN ('active', 'archived') OR (p_to = 'paused' AND p_is_owner)
        WHEN 'expired'     THEN p_to IN ('active', 'archived')
        WHEN 'rented'      THEN p_to = 'archived'
        WHEN 'sold'        THEN p_to = 'archived'
        ELSE false END) IS NOT TRUE
     OR (p_to = 'rented' AND v_old.transaction_type <> 'lease') OR (p_to = 'sold' AND v_old.transaction_type <> 'sale') THEN
    PERFORM public.rpc__conflict('invalid_transition');
  END IF;

  -- An offer that ran out comes back through a renewal, not by resuming it.
  IF p_to IN ('active', 'under_offer') AND v_old.lifecycle NOT IN ('draft', 'expired') AND v_old.expires_at <= clock_timestamp() THEN
    PERFORM public.rpc__conflict('listing_expired');
  END IF;

  IF p_to IN ('active', 'under_offer') AND v_old.lifecycle NOT IN ('active', 'under_offer') THEN
    IF v_old.owner_paused AND NOT p_is_owner THEN PERFORM public.rpc__conflict('owner_hold'); END IF;
    IF v_home.status <> 'active' OR v_home.availability_hold = 'sold'
       OR (v_home.availability_hold = 'rented' AND v_old.transaction_type = 'lease' AND NOT (p_is_owner AND COALESCE(p_confirm, false))) THEN
      PERFORM public.rpc__conflict('property_closed');
    END IF;
    IF v_home.current_bundle_id IS NULL THEN PERFORM public.rpc__conflict('dossier_needs_publication'); END IF;
    IF v_old.list_price IS NULL THEN PERFORM public.rpc__conflict('price_missing'); END IF;
    PERFORM 1 FROM public.listings l
      WHERE l.property_id = v_old.property_id AND l.id <> p_listing_id AND l.transaction_type = v_old.transaction_type
        AND l.lister_account_id = v_old.lister_account_id AND l.lifecycle IN ('active', 'under_offer', 'paused');
    IF FOUND THEN PERFORM public.rpc__conflict('offer_already_live'); END IF;
    IF v_home.availability_hold = 'rented' AND v_old.transaction_type = 'lease' THEN
      UPDATE public.properties p SET availability_hold = NULL, updated_at = p_now WHERE p.id = v_home.id;
    END IF;
  END IF;

  -- The owner's own sale or lease takes the whole home off the market. Anybody else closes
  -- only the offer they run.
  IF p_to IN ('rented', 'sold') AND p_is_owner THEN
    SELECT COALESCE(array_agg(l.id ORDER BY l.id), '{}') INTO v_others FROM public.listings l
     WHERE l.property_id = v_old.property_id AND l.id <> p_listing_id
       AND l.lifecycle IN ('draft', 'active', 'under_offer', 'paused')
       AND (p_to = 'sold' OR l.transaction_type = 'lease');
    IF v_others <> '{}' AND NOT COALESCE(p_confirm, false) THEN PERFORM public.rpc__conflict('confirm_property_closure'); END IF;
    UPDATE public.listings l SET lifecycle = 'archived', modification_timestamp = p_now WHERE l.id = ANY (v_others);
    UPDATE public.properties p
       SET availability_hold = CASE WHEN p.availability_hold = 'sold' THEN 'sold' ELSE p_to END, updated_at = p_now
     WHERE p.id = v_home.id;
  END IF;

  UPDATE public.listings l
     SET lifecycle = p_to, modification_timestamp = p_now,
         published_at = CASE WHEN p_to = 'active' THEN COALESCE(l.published_at, p_now) ELSE l.published_at END,
         expires_at = CASE WHEN p_to = 'active' AND v_old.lifecycle IN ('draft', 'expired')
                           THEN public.listing__next_expiry() ELSE l.expires_at END,
         current_bundle_id = CASE WHEN p_to = 'active' THEN v_home.current_bundle_id ELSE l.current_bundle_id END,
         plan_status = CASE WHEN p_to = 'active' THEN v_home.plan_status ELSE l.plan_status END,
         plan_source = CASE WHEN p_to = 'active' THEN v_home.plan_source ELSE l.plan_source END,
         -- Only a co-owner who is not the lister puts a hold on somebody else's offer.
         owner_paused = CASE WHEN p_to = 'paused' AND p_is_owner AND NOT p_is_lister THEN true
                             WHEN p_to IN ('active', 'under_offer') AND p_is_owner THEN false ELSE l.owner_paused END
   WHERE l.id = p_listing_id;

  IF p_to = 'active' THEN
    SELECT d.body INTO v_dossier FROM public.listing_dossiers d JOIN public.properties p ON p.id = v_home.id
     WHERE d.listing_id = p_listing_id AND d.version = v_old.dossier_version AND d.property_facts_version = p.facts_version
       AND (d.body ->> 'slug', d.body ->> 'listing_key') = (v_old.slug, public.listing__public_key(p_listing_id));
    IF v_dossier IS NULL OR v_dossier ->> 'standard_status' <> 'Active' THEN
      PERFORM public.listing__mirror_home(p_listing_id);
      PERFORM public.property__recompile(v_home.id, p_listing_id, p_now);
    END IF;
  END IF;

  PERFORM public.audit__write(p_actor, 'listing.transition', 'listing', p_listing_id,
    jsonb_build_object('from', v_old.lifecycle, 'to', p_to, 'also_archived', to_jsonb(v_others)));
  RETURN public.listing__state(p_listing_id) || jsonb_build_object('also_archived', to_jsonb(v_others));
END;
$$;

-- 018, plus: a public address that becomes unlisted is replaced.
CREATE OR REPLACE FUNCTION public.listing__set_visibility(
  p_listing_id uuid, p_visibility text, p_expected_revision integer,
  p_is_lister boolean, p_is_owner boolean, p_actor text, p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old       public.listings%ROWTYPE;
  v_precision text;
  v_rotated   boolean := false;
BEGIN
  SELECT * INTO STRICT v_old FROM public.listings l WHERE l.id = p_listing_id;
  IF p_visibility IS NULL OR p_visibility NOT IN ('public', 'unlisted', 'private') THEN
    PERFORM public.rpc__reject('invalid_visibility');
  END IF;
  IF v_old.revision IS DISTINCT FROM p_expected_revision THEN PERFORM public.rpc__conflict('listing_changed'); END IF;
  IF NOT p_is_owner AND (v_old.visibility_ceiling = 'private' AND p_visibility <> 'private'
                         OR v_old.visibility_ceiling = 'unlisted' AND p_visibility = 'public') THEN
    PERFORM public.rpc__conflict('owner_hold');
  END IF;
  UPDATE public.listings l
     SET visibility = p_visibility, visibility_set_at = p_now, modification_timestamp = p_now,
         visibility_ceiling = CASE WHEN NOT p_is_owner THEN l.visibility_ceiling
                                   WHEN p_visibility = 'public' OR p_is_lister THEN NULL ELSE p_visibility END
   WHERE l.id = p_listing_id;
  -- An address that was public can be found again in search results and old shares, so
  -- "only people with the link" starts with a new link. The old one is gone for good, with
  -- every alias and media URL (§2.4). `private` needs nothing: it answers 404 at once, and
  -- the address is replaced if the listing ever comes back as unlisted.
  IF p_visibility = 'unlisted' AND v_old.slug_was_public THEN
    SELECT public.precision__stricter(p.unit_precision, v_old.unit_precision) INTO v_precision
      FROM public.properties p WHERE p.id = v_old.property_id;
    PERFORM public.listing_rotate_slug(p_listing_id, v_old.slug, public.listing__fresh_slug(v_old.property_id, v_precision),
      'gone', NULL,
      -- The page has never shown a title that names the unit; the new address may not keep one.
      CASE WHEN v_precision <> 'exact' AND public.property__names_unit(v_old.property_id, v_old.title, false)
           THEN CASE v_old.transaction_type WHEN 'lease' THEN 'Căn hộ cho thuê' ELSE 'Căn hộ bán' END END,
      'public to unlisted', p_actor, NULL, p_now);
    v_rotated := true;
  END IF;
  -- Otherwise a restriction works through the view and the noindex column at once and needs
  -- no new page. Lifting one needs a page that no longer says noindex.
  IF v_rotated THEN
    IF v_old.lifecycle IN ('active', 'under_offer', 'paused') THEN
      PERFORM public.property__recompile(v_old.property_id, p_listing_id, p_now);
    END IF;
  ELSIF p_visibility = 'public' AND v_old.lifecycle IN ('active', 'under_offer', 'paused') AND EXISTS (
       SELECT 1 FROM public.listing_dossiers d WHERE d.listing_id = p_listing_id AND d.version = v_old.dossier_version
          AND d.body -> 'noindex' = 'true'::jsonb) THEN
    PERFORM public.property__recompile(v_old.property_id, p_listing_id, p_now);
  END IF;
  PERFORM public.audit__write(p_actor, 'listing.visibility', 'listing', p_listing_id,
    jsonb_build_object('from', v_old.visibility, 'to', p_visibility, 'link_replaced', v_rotated));
  RETURN public.listing__state(p_listing_id) || jsonb_build_object('link_replaced', v_rotated);
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. What the public can open, and what it can find
-- ---------------------------------------------------------------------------

-- Same columns, order and types as 018. New: expiry, the current tour, and every column
-- masked at the effective precision. `hidden` keeps the district and city.
CREATE OR REPLACE VIEW public.public_listings_view AS
SELECT
  l.id,
  l.slug,
  -- A legacy site key can contain the unit (the pilot's does).
  CASE x.unit_precision WHEN 'exact' THEN l.site_id WHEN 'floor_band' THEN s.slug END AS site_id,
  l.status,
  l.standard_status,
  -- The dossier's title has been through dossier__withhold; the column has not.
  CASE x.unit_precision WHEN 'exact' THEN l.title ELSE d.body #>> '{title,vi}' END AS title,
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
  CASE x.unit_precision WHEN 'exact' THEN l.entry_level END AS entry_level,
  CASE WHEN x.unit_precision <> 'hidden' THEN l.stories_total END AS stories_total,
  CASE WHEN x.unit_precision <> 'hidden' THEN l.direction_faces END AS direction_faces,
  l.availability_date,
  CASE WHEN x.unit_precision <> 'hidden' THEN l.building_name END AS building_name,
  CASE WHEN x.unit_precision <> 'hidden' THEN l.subdivision_name END AS subdivision_name,
  l.city,
  l.state_or_province,
  l.country,
  l.district,
  CASE WHEN x.unit_precision <> 'hidden' THEN l.ward END AS ward,
  CASE WHEN x.unit_precision <> 'hidden' THEN l.floor_band END AS floor_band,
  CASE WHEN x.unit_precision <> 'hidden' THEN l.balcony_direction END AS balcony_direction,
  l.legal_status,
  l.furnishing_level,
  l.deposit_months,
  l.advance_payment_months,
  l.min_lease_months,
  l.taxes_and_fees_included,
  l.pet_policy,
  l.foreigner_registration_supported,
  l.parking_policy,
  (CASE WHEN x.unit_precision <> 'hidden' THEN l.latitude END)::numeric(9,6) AS latitude,
  (CASE WHEN x.unit_precision <> 'hidden' THEN l.longitude END)::numeric(9,6) AS longitude,
  x.unit_precision,
  l.plan_status,
  CASE WHEN x.unit_precision = 'exact' THEN l.plan_source
       WHEN x.unit_precision = 'floor_band' AND jsonb_typeof(l.plan_source) = 'object' AND NOT EXISTS (
         SELECT 1 FROM public.property_private AS s1, LATERAL (VALUES (trim(s1.unit_number)), (trim(s1.stack))) AS t(secret)
          WHERE s1.property_id = p.id AND length(t.secret) >= 2
            AND strpos(lower((l.plan_source - 'stack')::text), lower(t.secret)) > 0)
         THEN l.plan_source - 'stack' END AS plan_source,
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
CROSS JOIN LATERAL (SELECT CASE   -- precision__stricter(), which a caller of the view may not execute
    WHEN p.unit_precision = 'exact' AND l.unit_precision = 'exact' THEN 'exact'
    WHEN p.unit_precision IN ('exact', 'floor_band') AND l.unit_precision IN ('exact', 'floor_band') THEN 'floor_band'
    ELSE 'hidden' END AS unit_precision) AS x
JOIN public.listing_dossiers AS d
  ON d.listing_id = l.id
 AND d.version = l.dossier_version
 AND d.property_facts_version = p.facts_version
-- The tour and photos the page points at are the ones the media route will serve.
JOIN public.tour_bundles AS b
  ON b.id = l.current_bundle_id
 AND b.property_id = l.property_id
 AND b.withdrawn_at IS NULL
 AND b.content_sha256 = d.body #>> '{tour,bundle_sha256}'
WHERE l.lifecycle IN ('active', 'under_offer')
  AND l.visibility IN ('public', 'unlisted')
  AND (l.expires_at IS NULL OR l.expires_at > clock_timestamp())
  AND EXISTS (SELECT 1 FROM public.listing_authority_v AS a WHERE a.listing_id = l.id);

-- The only source for lists of homes: the home page, the sitemap and the coming /thue, /ban
-- and /toa-nha/<slug>. An offer at `hidden` precision has no building here, so it can
-- neither appear on a building page nor count towards one (§4.2).
CREATE VIEW public.catalog_listings_v AS
SELECT
  v.id,
  l.property_id,
  l.transaction_type,
  v.slug,
  v.title,
  v.property_type,
  v.property_sub_type,
  v.list_price,
  v.list_price_currency,
  v.list_price_frequency,
  v.bedrooms_total,
  v.bathrooms_total_integer,
  v.living_area,
  v.furnishing_level,
  v.unit_precision,
  CASE WHEN v.unit_precision <> 'hidden' THEN p.building_id END AS building_id,
  v.building_name,
  v.subdivision_name,
  v.district,
  v.city,
  v.published_at,
  v.modification_timestamp
FROM public.public_listings_view AS v
JOIN public.listings AS l ON l.id = v.id
JOIN public.properties AS p ON p.id = l.property_id
WHERE l.visibility = 'public'
  AND NOT v.noindex
  AND v.dossier_body -> 'noindex' IS DISTINCT FROM 'true'::jsonb;

-- 016, plus the visibility of the page a name leads to, so that headers, redirect and page
-- all come from one answer.
DROP FUNCTION public.slug_resolve(text);
CREATE FUNCTION public.slug_resolve(p_slug text)
RETURNS TABLE (outcome text, canonical_slug text, visibility text)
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
  IF canonical_slug IS NOT NULL THEN
    SELECT l.visibility INTO visibility FROM public.listings l WHERE l.slug = canonical_slug;
  END IF;
  RETURN NEXT;
END;
$$;

-- The one stored tour a public media URL may read. Replaces the app's SELECT on tour_bundles.
CREATE FUNCTION public.public_asset_lookup(p_key text, p_bundle_sha256 text)
RETURNS TABLE (listing_id uuid, property_id uuid, bundle_id uuid, content_sha256 text, storage_prefix text, files jsonb)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT v.id, b.property_id, b.id, b.content_sha256, b.storage_prefix, b.manifest -> 'files'
    FROM public.public_listings_view v
    JOIN public.tour_bundles b ON b.id = v.current_bundle_id AND b.withdrawn_at IS NULL
   WHERE v.id = public.asset_route_resolve(p_key) AND b.content_sha256 = p_bundle_sha256
$$;

-- ---------------------------------------------------------------------------
-- 5. Reads for /account (mirasa_app)
-- ---------------------------------------------------------------------------

-- 018, plus what a card needs to link to the management page and say what is true now.
DROP FUNCTION public.account_list_listings(text);
CREATE FUNCTION public.account_list_listings(p_session_token text)
RETURNS TABLE (
  id                     uuid,
  slug                   text,
  title                  text,
  status                 text,
  plan_status            text,
  unit_precision         text,
  property_type          text,
  list_price             numeric,
  list_price_currency    text,
  list_price_frequency   text,
  published_at           timestamptz,
  modification_timestamp timestamptz,
  lead_count             bigint,
  open_question_count    bigint,
  my_role                text,
  property_id            uuid,
  transaction_type       text,
  lifecycle              text,
  visibility             text,
  owner_paused           boolean,
  revision               integer,
  short_id               text,
  expires_at             timestamptz,
  reachable              boolean,
  -- The counts are for every member; only the lister and the offer's agents can answer.
  can_answer             boolean
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT l.id, l.slug, l.title, l.status, l.plan_status, public.precision__stricter(p.unit_precision, l.unit_precision),
         l.property_type, l.list_price, l.list_price_currency::text, l.list_price_frequency, l.published_at,
         l.modification_timestamp, o.lead_count, o.open_question_count, o.my_role, l.property_id, l.transaction_type,
         l.lifecycle, l.visibility, l.owner_paused, l.revision,
         l.short_id, l.expires_at, EXISTS (SELECT 1 FROM public.public_listings_view v WHERE v.id = l.id),
         r.is_lister OR r.is_agent
    FROM public.auth_session_account(p_session_token) a (id)
    CROSS JOIN LATERAL public.account__offers(a.id) o
    JOIN public.listings l ON l.id = o.listing_id JOIN public.properties p ON p.id = l.property_id
    CROSS JOIN LATERAL public.listing__roles(a.id, l.id) r
   ORDER BY l.modification_timestamp DESC, l.id
$$;

-- Everything the management page shows. Terms and questions are for the people who work the
-- offer; an owner who does not gets the fact requests of 018, and a viewer the counts.
CREATE FUNCTION public.account_get_listing_manage(p_session_token text, p_short_id text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid := public.session__actor(p_session_token, false);
  v_id      uuid := public.listing__by_short_id(v_account, p_short_id);
  v_role    record;
  v_works   boolean;
BEGIN
  SELECT * INTO v_role FROM public.listing__roles(v_account, v_id);
  v_works := v_role.is_lister OR v_role.is_agent;
  RETURN (
    SELECT public.listing__state(l.id) || jsonb_build_object(
        'title', l.title,
        'property_id', l.property_id,
        'transaction_type', l.transaction_type,
        'visibility_ceiling', l.visibility_ceiling,
        'unit_precision', public.precision__stricter(p.unit_precision, l.unit_precision),
        'availability_hold', p.availability_hold,
        'published_at', l.published_at,
        'modification_timestamp', l.modification_timestamp,
        'expired', l.lifecycle = 'expired'
                   OR (l.lifecycle IN ('active', 'under_offer', 'paused') AND COALESCE(l.expires_at <= clock_timestamp(), false)),
        -- Set only while the address answers 200.
        'share_path', (SELECT '/p/' || v.slug FROM public.public_listings_view v WHERE v.id = l.id),
        'link_will_change', l.slug_was_public,
        'is_lister', v_role.is_lister, 'is_agent', v_role.is_agent, 'is_owner', v_role.is_owner,
        'can_relist', EXISTS (SELECT 1 FROM public.property__role(v_account, l.property_id) r
                               WHERE r.role IN ('property_owner', 'authorized_agent')),
        'lead_count', (SELECT count(*) FROM public.leads d
                        WHERE d.listing_id = l.id AND d.status <> 'spam' AND d.retain_until > clock_timestamp()),
        'open_question_count', (SELECT count(*) FROM public.listing_questions q
                                 WHERE q.listing_id = l.id AND q.status IN ('open', 'sent') AND public.question_current(q.first_asked_at)),
        'list_price', l.list_price,
        'facts', CASE WHEN v_works THEN (
          SELECT COALESCE(jsonb_object_agg(f.field_key, jsonb_build_object('state', f.state, 'value', f.value)), '{}')
            FROM public.listing_facts f
           WHERE f.listing_id = l.id AND f.superseded_at IS NULL AND f.field_key = ANY (public.listing__editable_fields())) END,
        'questions', CASE WHEN v_works OR v_role.is_owner THEN (
          SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', q.kind, 'question_id', q.question_id, 'field_key', q.field_key,
                   'question_text', q.question_text, 'asker_count', q.asker_count, 'first_asked_at', q.first_asked_at)
                   ORDER BY q.first_asked_at, q.field_key), '[]')
            FROM public.account_list_questions(p_session_token, l.id) q WHERE q.status IN ('open', 'sent')) END)
      FROM public.listings l JOIN public.properties p ON p.id = l.property_id
     WHERE l.id = v_id);
END;
$$;

-- The offer as its page would show it, for every member, whatever its lifecycle and
-- visibility. `dossier` is the stored page when it is up to date. Otherwise it is compiled
-- here and not kept: looking must not publish, adopt or lock anything for longer than this.
-- NULL when there is no tour to show yet.
CREATE FUNCTION public.account_get_listing_preview(p_session_token text, p_short_id text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid := public.session__actor(p_session_token, false);
  v_id      uuid := public.listing__by_short_id(v_account, p_short_id);
  v_listing public.listings%ROWTYPE;
  v_stored  jsonb;
  v_body    jsonb;
  v_state   jsonb;
  v_donor   jsonb;
BEGIN
  SELECT * INTO STRICT v_listing FROM public.listings l WHERE l.id = v_id;
  SELECT d.body, CASE WHEN d.property_facts_version = p.facts_version THEN d.body END INTO v_stored, v_body
    FROM public.listing_dossiers d JOIN public.properties p ON p.id = v_listing.property_id
   WHERE d.listing_id = v_id AND d.version = v_listing.dossier_version;
  IF v_body IS NULL THEN
    BEGIN
      SELECT s.state INTO v_state FROM public.property_compile_state(v_listing.property_id, v_id, now()) s WHERE s.listing_id = v_id;
      SELECT d.body INTO v_donor FROM public.listing_dossiers d JOIN public.listings l ON l.id = d.listing_id
       WHERE l.property_id = v_listing.property_id AND d.body #> '{tour,bundle_sha256}' = v_state #> '{bundle,sha256}'
       ORDER BY d.created_at DESC, d.version DESC LIMIT 1;
      v_body := public.dossier__compile(v_state, v_donor, now());
      RAISE EXCEPTION USING ERRCODE = 'MRP00';   -- undo everything but the variables
    EXCEPTION
      WHEN SQLSTATE 'MRP00' THEN NULL;
      WHEN SQLSTATE 'MR011' THEN v_body := v_stored;   -- no tour, or one this page was not made for
    END;
  END IF;
  RETURN public.listing__state(v_id) || jsonb_build_object(
    'title', v_listing.title,
    'unit_precision', (SELECT public.precision__stricter(p.unit_precision, v_listing.unit_precision)
                         FROM public.properties p WHERE p.id = v_listing.property_id),
    'dossier', v_body);
END;
$$;

-- One photograph of a listing the caller is a member of. Photographs and the rendered
-- poster only: the walkthrough is a program and is never served on the account's origin
-- (OD-E3). The app builds the storage key itself.
CREATE FUNCTION public.account_get_listing_still(p_session_token text, p_short_id text, p_still text)
RETURNS TABLE (property_id uuid, bundle_sha256 text, path text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_id   uuid := public.listing__by_short_id(public.session__actor(p_session_token, false), p_short_id);
  v_path text := CASE WHEN p_still ~ '^[0-9a-f]{64}$' THEN 'godot/photos/' || p_still || '.jpg' WHEN p_still = 'poster' THEN 'poster.jpg' END;
BEGIN
  RETURN QUERY
  SELECT b.property_id, b.content_sha256, v_path
    FROM public.listings l JOIN public.tour_bundles b
      ON b.id = l.current_bundle_id AND b.property_id = l.property_id AND b.withdrawn_at IS NULL
   WHERE l.id = v_id AND EXISTS (SELECT 1 FROM jsonb_array_elements(b.manifest -> 'files') f WHERE f ->> 'path' = v_path);
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
END;
$$;

-- One question by its own ID, for /account/questions/<id>. The columns of
-- owner_question_by_link (018), plus the answer once there is one.
CREATE FUNCTION public.account_get_question(p_session_token text, p_question_id uuid)
RETURNS TABLE (question_id uuid, listing_id uuid, listing_slug text, listing_title text, field_key text,
               question_text text, locale text, status text, asker_count bigint, dossier_version integer,
               unit_precision text, property_type text, current_fact_id uuid, can_publish boolean,
               listing_short_id text, answer_text text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account uuid := public.session__actor(p_session_token, false);
BEGIN
  RETURN QUERY
  SELECT q.id, l.id, l.slug, l.title, q.field_key, q.question_text, q.locale, q.status,
         (SELECT count(*) FROM public.question_askers a WHERE a.question_id = q.id AND public.question_current(a.asked_at)),
         l.dossier_version, x.unit_precision, l.property_type,
         (SELECT f.fact_id FROM public.field__current_fact(l.property_id, l.id, q.field_key) f),
         public.question__can_publish(q.field_key, r.is_owner, x.unit_precision, l.transaction_type),
         l.short_id, q.answer_text
    FROM public.listing_questions q
    JOIN public.listings l ON l.id = q.listing_id
    JOIN public.properties p ON p.id = l.property_id
    CROSS JOIN LATERAL public.listing__roles(v_account, l.id) r
    CROSS JOIN LATERAL (SELECT public.precision__stricter(p.unit_precision, l.unit_precision) AS unit_precision) x
   WHERE q.id = p_question_id AND q.status <> 'spam' AND public.question_current(q.first_asked_at) AND (r.is_lister OR r.is_agent);
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Commands for /account (mirasa_app)
-- ---------------------------------------------------------------------------

-- The terms a lister may change on their own page.
CREATE FUNCTION public.listing__editable_fields()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT ARRAY['list_price', 'deposit_months', 'advance_payment_months', 'availability_date', 'furnishing_level',
               'pet_policy', 'parking_policy', 'taxes_and_fees_included', 'fee_responsibility_note']
$$;

-- p_patch holds typed values, never a dossier:
--   {"list_price": 16000000, "deposit_months": 2, "availability_date": null,
--    "pet_policy": {"value": "allowed", "display": {"vi": "…", "en": "…"}}}
-- A key that is absent stays as it is. null means "not stated" and is refused for the price.
-- Zero months of deposit or advance payment is an answer of its own. A choice may carry its
-- wording from the locked copy, as in owner_answer_question. The page is rebuilt from the
-- stored facts in the same transaction, so Mira and the page read one version.
CREATE FUNCTION public.account_update_listing_facts(
  p_session_token text, p_listing_id uuid, p_expected_revision integer, p_patch jsonb
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account   uuid := public.session__actor(p_session_token, true);
  v_role      record;
  v_listing   public.listings%ROWTYPE;
  v_now       timestamptz := date_trunc('milliseconds', clock_timestamp());
  v_precision text;
  v_field     public.listing_fields%ROWTYPE;
  v_key       text;
  v_item      jsonb;
  v_words     jsonb;
  v_old       jsonb;
  v_entry     jsonb;
  v_prose     text;
  v_has_page  boolean;
  v_changed   text[] := '{}';
BEGIN
  PERFORM public.property_lock(NULL, p_listing_id);
  SELECT * INTO v_role FROM public.listing__roles(v_account, p_listing_id);
  IF (v_role.is_lister OR v_role.is_agent) IS NOT TRUE THEN PERFORM public.rpc__not_found(); END IF;
  SELECT * INTO STRICT v_listing FROM public.listings l WHERE l.id = p_listing_id;
  IF v_listing.revision IS DISTINCT FROM p_expected_revision THEN PERFORM public.rpc__conflict('listing_changed'); END IF;
  IF v_listing.lifecycle NOT IN ('draft', 'active', 'under_offer', 'paused', 'expired') THEN PERFORM public.rpc__conflict('listing_closed'); END IF;
  IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' OR octet_length(p_patch::text) > 16384 OR p_patch = '{}'
     OR p_patch - public.listing__editable_fields() <> '{}' THEN
    PERFORM public.rpc__reject('invalid_patch');
  END IF;
  SELECT public.precision__stricter(p.unit_precision, v_listing.unit_precision) INTO v_precision
    FROM public.properties p WHERE p.id = v_listing.property_id;
  -- Take over what only the published page knows before anything is superseded.
  v_has_page := EXISTS (SELECT 1 FROM public.listing_dossiers d WHERE d.listing_id = p_listing_id AND d.version = v_listing.dossier_version);
  IF v_has_page THEN PERFORM 1 FROM public.property_compile_state(v_listing.property_id, p_listing_id, v_now); END IF;

  FOREACH v_key IN ARRAY public.listing__editable_fields() LOOP
    CONTINUE WHEN NOT p_patch ? v_key;
    v_item := p_patch -> v_key;
    v_words := NULL;
    SELECT * INTO STRICT v_field FROM public.listing_fields f WHERE f.key = v_key;
    IF v_listing.transaction_type <> ALL (v_field.applies_to) THEN PERFORM public.rpc__reject('field_not_applicable_to_listing'); END IF;
    IF v_field.value_kind = 'enum' AND jsonb_typeof(v_item) = 'object' THEN
      IF v_item - ARRAY['value', 'display'] <> '{}' THEN PERFORM public.rpc__reject('invalid_patch'); END IF;
      v_words := v_item -> 'display';
      v_item := COALESCE(v_item -> 'value', 'null');
    END IF;
    v_old := (SELECT f.entry FROM public.field__current_fact(v_listing.property_id, p_listing_id, v_key) f);

    IF v_item = 'null'::jsonb THEN
      IF v_key = 'list_price' THEN PERFORM public.rpc__reject('price_missing'); END IF;
      v_entry := '{"state": "unknown"}';
    ELSIF v_key = 'taxes_and_fees_included' THEN
      IF jsonb_typeof(v_item) <> 'boolean' THEN PERFORM public.rpc__reject('invalid_fact_value'); END IF;
      v_entry := CASE WHEN v_item = 'true'::jsonb
        THEN '{"state": "confirmed", "value": true, "display": {"vi": "Đã bao gồm thuế và phí", "en": "Taxes and fees included"}}'
        ELSE '{"state": "excluded", "value": false, "display": {"vi": "Chưa bao gồm thuế và phí", "en": "Taxes and fees not included"}}' END::jsonb;
    ELSIF v_key IN ('deposit_months', 'advance_payment_months') AND v_item = '0'::jsonb THEN
      v_entry := '{"state": "excluded", "value": null}'::jsonb || jsonb_build_object('display', CASE v_key
        WHEN 'deposit_months' THEN '{"vi": "Không cần đặt cọc", "en": "No deposit"}'
        ELSE '{"vi": "Không cần trả trước", "en": "No advance payment"}' END::jsonb);
    ELSE
      v_entry := public.fact__from_answer(v_field, v_listing.transaction_type, v_precision, NULL, 'confirmed', v_item, NULL,
        v_words ->> 'vi', v_words ->> 'en', NULL, NULL, v_now) - 'source_ref';
      IF v_field.value_kind IN ('enum', 'text_i18n') THEN
        v_prose := concat_ws(E'\n', v_entry #>> '{display,vi}', v_entry #>> '{display,en}');
        IF public.text__unsafe(v_prose) THEN PERFORM public.rpc__reject('unsafe_text'); END IF;
        IF public.text__has_contact(v_prose)
           OR (v_precision <> 'exact' AND public.text__names_home(v_listing.property_id, v_prose)) THEN
          PERFORM public.rpc__reject('private_answer_content');
        END IF;
      END IF;
    END IF;
    IF v_entry ->> 'state' <> 'unknown' THEN
      v_entry := v_entry || jsonb_build_object('provenance', 'owner_intake', 'confirmed_at', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD'))
        || CASE WHEN v_old ->> 'note_ref' <> '' THEN jsonb_build_object('note_ref', v_old -> 'note_ref')
                WHEN v_key = 'taxes_and_fees_included' THEN '{"note_ref": "fee_responsibility_note"}' ELSE '{}' END::jsonb;
    END IF;
    -- Saying the same thing again changes nothing, not even who said it first.
    CONTINUE WHEN COALESCE(v_old ->> 'state', 'unknown') = v_entry ->> 'state'
              AND COALESCE(v_old -> 'value', 'null') = COALESCE(v_entry -> 'value', 'null');
    PERFORM public.fact__apply(p_listing_id, v_key, v_entry, v_account, v_now);
    v_changed := v_changed || v_key;
  END LOOP;

  IF v_changed <> '{}' THEN
    -- A dossier commit advances the revision, including edits made through Q&A or ops.
    IF v_has_page AND v_listing.lifecycle <> 'draft' THEN
      PERFORM public.property__recompile(v_listing.property_id, p_listing_id, v_now);
    ELSE
      UPDATE public.listings l SET revision = l.revision + 1, modification_timestamp = v_now WHERE l.id = p_listing_id;
    END IF;
    PERFORM public.audit__write('account:' || v_account, 'listing.facts', 'listing', p_listing_id,
      jsonb_build_object('fields', to_jsonb(v_changed)));
  END IF;
  RETURN public.listing__state(p_listing_id) || jsonb_build_object('changed', to_jsonb(v_changed),
    'dossier_version', (SELECT l.dossier_version FROM public.listings l WHERE l.id = p_listing_id));
END;
$$;

-- Another 60 days, counted from today. An offer that already ran out goes live again; a
-- paused one stays paused.
CREATE FUNCTION public.account_renew_listing(p_session_token text, p_listing_id uuid, p_expected_revision integer)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid := public.session__actor(p_session_token, true);
  v_role    record;
  v_old     public.listings%ROWTYPE;
BEGIN
  PERFORM public.property_lock(NULL, p_listing_id);
  SELECT * INTO v_role FROM public.listing__roles(v_account, p_listing_id);
  IF v_role.is_lister IS NOT TRUE THEN PERFORM public.rpc__not_found(); END IF;
  SELECT * INTO STRICT v_old FROM public.listings l WHERE l.id = p_listing_id;
  IF v_old.lifecycle = 'expired' THEN
    RETURN public.listing__transition(p_listing_id, 'active', p_expected_revision, false,
      v_role.is_lister, v_role.is_agent, v_role.is_owner, 'account:' || v_account, clock_timestamp());
  END IF;
  IF v_old.revision IS DISTINCT FROM p_expected_revision THEN PERFORM public.rpc__conflict('listing_changed'); END IF;
  IF v_old.lifecycle NOT IN ('active', 'under_offer', 'paused') THEN PERFORM public.rpc__conflict('invalid_transition'); END IF;
  UPDATE public.listings l SET expires_at = public.listing__next_expiry(), modification_timestamp = clock_timestamp()
   WHERE l.id = p_listing_id;
  PERFORM public.audit__write('account:' || v_account, 'listing.renew', 'listing', p_listing_id,
    jsonb_build_object('from', v_old.expires_at, 'to', public.listing__next_expiry()));
  RETURN public.listing__state(p_listing_id);
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Privileges, and proof of the result
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_fn regprocedure;
BEGIN
  FOR v_fn IN
    SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND (p.proname LIKE '%\_\_%' OR p.proname IN (
         'slug_resolve', 'public_asset_lookup', 'account_list_listings', 'account_get_listing_manage',
         'account_get_listing_preview', 'account_get_listing_still', 'account_get_question',
         'account_update_listing_facts', 'account_renew_listing'))
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops', v_fn);
  END LOOP;
END;
$$;
GRANT EXECUTE ON FUNCTION
  public.slug_resolve(text),
  public.public_asset_lookup(text, text),
  public.account_list_listings(text),
  public.account_get_listing_manage(text, text),
  public.account_get_listing_preview(text, text),
  public.account_get_listing_still(text, text, text),
  public.account_get_question(text, uuid),
  public.account_update_listing_facts(text, uuid, integer, jsonb),
  public.account_renew_listing(text, uuid, integer)
TO mirasa_app;

REVOKE ALL ON public.catalog_listings_v FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;
GRANT SELECT ON public.catalog_listings_v TO mirasa_app;
REVOKE ALL ON public.tour_bundles, public.listing_media, public.listing_faq FROM mirasa_app, mirasa_auth;

DO $$
DECLARE
  v_role  text;
  v_table text;
  v_leak  text;
  v_lost  bigint;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_app', 'mirasa_auth'] LOOP
    FOREACH v_table IN ARRAY ARRAY['listings', 'listing_dossiers', 'listing_facts', 'listing_private', 'properties',
      'property_private', 'property_facts', 'tour_bundles', 'listing_media', 'listing_faq', 'listing_questions', 'leads'] LOOP
      IF has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION '020: % has a privilege on %', v_role, v_table;
      END IF;
    END LOOP;
  END LOOP;
  SELECT string_agg(r.role || ' ' || p.oid::regprocedure::text, ', ') INTO v_leak
    FROM pg_catalog.pg_proc p, unnest(ARRAY['mirasa_app', 'mirasa_auth', 'mirasa_ops']) AS r(role)
   WHERE p.pronamespace = 'public'::regnamespace AND has_function_privilege(r.role, p.oid, 'EXECUTE')
     AND (p.proname LIKE '%\_\_%' OR (r.role = 'mirasa_ops' AND p.prosecdef AND 'p_session_token' = ANY (p.proargnames)));
  IF v_leak IS NOT NULL THEN RAISE EXCEPTION '020: can execute: %', v_leak; END IF;

  SELECT count(*) INTO v_lost FROM pg_temp.e4_reachable r
   WHERE NOT EXISTS (SELECT 1 FROM public.public_listings_view v WHERE v.id = r.id);
  IF v_lost > 0 THEN RAISE EXCEPTION '020: % public pages would disappear (their tour is missing or withdrawn)', v_lost; END IF;
END;
$$;
