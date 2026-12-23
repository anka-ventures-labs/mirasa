-- 018_session_rpcs.sql
-- Slice E3, step 2 of 2: every owner and member read or change is a function that takes
-- the raw session token and works out the acting account itself
-- (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §1.4, §3.4, §3.5, §4.1, §7 OD-E5 and OD-E6).
--
-- WHO MAY DO WHAT is decided in one place, listing__roles (section 1):
--   lister   runs the offer: contacts, answers, lifecycle, visibility, own delegates
--   agent    a delegate of that lister on one offer: contacts, answers, pause and resume
--   owner    of the home: counts, pause or archive any offer on it, visibility, members.
--            NEVER the contacts or questions of another lister's offer (OD-E5)
--   viewer   counts
--
-- ERRORS. The app shows `message` as a code; it never contains submitted text.
--   MR010 not_found   the row is missing, the caller may not see or do this, or the
--                     session is absent, forged, expired or revoked. One error for all, so
--                     no answer says whether something exists.
--   MR011 conflict    an authorized caller worked from something outdated
--   MR012 rejected    an authorized caller sent content or a request that cannot be used
--   28000             the four account_* lists and account_get_self, which name no row
--
-- LOCK ORDER (§3.5 rule 1): advisory key, account, session, home, its listings by ID,
-- grants, question. READ COMMITTED is required, and everything is read again under lock.
--
-- NOT DONE HERE: the superseded 010-012 functions are kept without any app access and are
-- dropped one release later (019). Drafts, uploads, chat, credits and jobs still use the
-- grants of 004-008 with an account ID the server resolved; see the session log.

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Private helpers: errors, the acting account, and what it may do
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.rpc__not_found()
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$ BEGIN RAISE EXCEPTION 'not_found' USING ERRCODE = 'MR010'; END; $$;

CREATE FUNCTION public.rpc__conflict(p_code text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$ BEGIN RAISE EXCEPTION '%', p_code USING ERRCODE = 'MR011'; END; $$;

CREATE FUNCTION public.rpc__reject(p_code text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$ BEGIN RAISE EXCEPTION '%', p_code USING ERRCODE = 'MR012'; END; $$;

-- The session's account. A bad session looks exactly like a missing row.
CREATE FUNCTION public.session__actor(p_session_token text, p_lock boolean)
RETURNS uuid
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_lock THEN
    PERFORM public.entitlement__require_read_committed();
    RETURN public.auth_session_account_locked(p_session_token);
  END IF;
  RETURN public.auth_session_account(p_session_token);
EXCEPTION WHEN invalid_authorization_specification THEN
  PERFORM public.rpc__not_found();
END;
$$;

-- What an account is to one offer, right now. No row for an unknown offer or one made
-- before the home changed hands.
CREATE FUNCTION public.listing__roles(p_account_id uuid, p_listing_id uuid)
RETURNS TABLE (property_id uuid, is_lister boolean, is_agent boolean, is_viewer boolean, is_owner boolean, lister_grant_id uuid)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT l.property_id,
         COALESCE(v.lister_account_id = p_account_id, false),
         EXISTS (SELECT 1 FROM public.listing_grants_current_v g
                  WHERE g.listing_id = l.id AND g.account_id = p_account_id AND g.role = 'authorized_agent'),
         EXISTS (SELECT 1 FROM public.listing_grants_current_v g
                  WHERE g.listing_id = l.id AND g.account_id = p_account_id AND g.role = 'viewer')
           OR EXISTS (SELECT 1 FROM public.property_grants_current_v g
                  WHERE g.property_id = l.property_id AND g.account_id = p_account_id AND g.role = 'viewer'),
         EXISTS (SELECT 1 FROM public.property_grants_current_v g
                  WHERE g.property_id = l.property_id AND g.account_id = p_account_id AND g.role = 'property_owner'),
         v.lister_grant_id
    FROM public.listings l
    JOIN public.properties p ON p.id = l.property_id AND p.ownership_epoch = l.ownership_epoch
    LEFT JOIN public.listing_authority_v v ON v.listing_id = l.id
   WHERE l.id = p_listing_id
$$;

CREATE FUNCTION public.property__role(p_account_id uuid, p_property_id uuid)
RETURNS TABLE (role text, grant_id uuid, private_access boolean, verification text)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT g.role, g.grant_id, g.private_access, g.verification FROM public.property_grants_current_v g
   WHERE g.property_id = p_property_id AND g.account_id = p_account_id
$$;

CREATE FUNCTION public.audit__write(p_actor text, p_action text, p_type text, p_id uuid, p_detail jsonb)
RETURNS void
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
  INSERT INTO public.audit_events (actor, action, subject_type, subject_id, detail)
  VALUES (p_actor, p_action, p_type, p_id::text, p_detail)
$$;

-- Text an owner is about to publish: markup, and contact details. The app runs a wider
-- filter first; this one holds if the app does not.
CREATE FUNCTION public.text__unsafe(p_text text)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT COALESCE(p_text ~* '<\s*/?\s*[a-z][^>]*>' OR p_text ~* 'javascript:', false) $$;

CREATE FUNCTION public.text__has_contact(p_text text)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE(p_text ~* '[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}'
      OR p_text ~* '(https?://|www\.)\S'
      OR p_text ~* '(zalo|zl)\s*[:#-]?\s*(\+?\d[\d\s.-]{7,14}|@[a-z0-9._-]{3,32})'
      OR p_text ~ '(^|[^0-9])((\+|00)84|0)[\s.-]?[35789]([\s.-]?[0-9]){8}([^0-9]|$)', false)
$$;

-- Does the text contain the unit or the stack as a word of its own?
CREATE FUNCTION public.text__names_home(p_property_id uuid, p_text text)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.property_private s, LATERAL (VALUES (trim(s.unit_number)), (trim(s.stack))) AS x(secret)
     WHERE s.property_id = p_property_id AND length(x.secret) >= 2
       AND p_text ~* ('(^|[^a-z0-9])' || regexp_replace(x.secret, '([]*+.?^${}()|\\[-])', '\\\1', 'g') || '([^a-z0-9]|$)'))
$$;

-- ---------------------------------------------------------------------------
-- 2. Existing objects that now ask the grants of 017. Signatures and columns are the same.
-- ---------------------------------------------------------------------------

-- 016, plus: visibility, the current epoch, and a lister who still has authority.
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
WHERE l.lifecycle IN ('active', 'under_offer')
  AND l.visibility IN ('public', 'unlisted')
  AND EXISTS (SELECT 1 FROM public.listing_authority_v AS a WHERE a.listing_id = l.id);

-- Same Vietnam calendar anniversary as R5. Access ends even during a hold or dry run.
CREATE FUNCTION public.question_current(p_created_at timestamptz)
RETURNS boolean
LANGUAGE sql VOLATILE STRICT
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT ((p_created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '12 months')
          AT TIME ZONE 'Asia/Ho_Chi_Minh' > clock_timestamp()
$$;
REVOKE ALL ON FUNCTION public.question_current(timestamptz) FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;
GRANT EXECUTE ON FUNCTION public.question_current(timestamptz) TO mirasa_ops;

-- 015, for offers the public can open.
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
  -- Only an offer the public can open takes questions.
  PERFORM 1 FROM public.public_listings_view v WHERE v.id = v_listing_id;
  IF NOT FOUND THEN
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

  -- Release the partial unique key without deleting a retained or held question.
  UPDATE public.listing_questions q SET status = 'dismissed'
   WHERE q.listing_id = v_listing_id AND q.dedupe_hash = v_dedupe_hash
     AND q.status IN ('open', 'sent') AND NOT public.question_current(q.first_asked_at);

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
  -- Mira chat are answered at their account address (owner_answer_question).
  RETURN QUERY SELECT v_question_id, v_field_key, v_created,
    p_notify_email IS NOT NULL
      OR (v_account_id IS NOT NULL AND p_conversation_id IS NOT NULL);
END;
$$;

-- 010 told listings.owner_account_id. Now everybody who works the offer's leads is told:
-- the lister under the same key as before, delegates under a key that names nobody.
CREATE OR REPLACE FUNCTION public.notify_listing_owner()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_lead boolean := TG_TABLE_NAME = 'leads';
BEGIN
  INSERT INTO public.notification_outbox (recipient_account_id, channel, template, payload, dedupe_key)
  SELECT c.account_id, 'email',
         CASE WHEN v_lead THEN 'owner_new_lead' ELSE 'owner_first_question' END,
         jsonb_build_object('listing_id', l.id, 'listing_slug', l.slug, 'locale', NEW.locale,
                            CASE WHEN v_lead THEN 'lead_id' ELSE 'question_id' END, NEW.id),
         CASE WHEN v_lead THEN 'owner_new_lead:' ELSE 'owner_question:' END || NEW.id
           || CASE WHEN c.is_lister THEN '' ELSE ':' || left(encode(sha256(convert_to(NEW.id::text || c.account_id, 'UTF8')), 'hex'), 16) END
    FROM public.listings l JOIN public.listing_contacts_v c ON c.listing_id = l.id
   WHERE l.id = NEW.listing_id AND l.status = 'published';
  IF NOT FOUND THEN RAISE EXCEPTION 'Listing unavailable'; END IF;
  RETURN NEW;
END;
$$;

-- 016, plus the visibility the dossier's `noindex` follows.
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
    'visibility', l.visibility,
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

-- 015, plus: the first publication by an operator makes a listing public unless somebody
-- chose otherwise, and a home that was sold, let or handed over stays off the market.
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
         published_at = COALESCE(l.published_at, p_now), modification_timestamp = p_now
   WHERE l.id = p_listing_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. The dossier compiler, inside the database
--
--    mirasa_app cannot send a dossier, or any part of one. It sends a typed answer and the
--    functions below rebuild the page from stored facts. This is compileListingDossier()
--    in lib/questions/dossier-builder.ts for an offer whose tour did not change; a test
--    compiles the same homes with both and requires equal documents. New tours are still
--    compiled by the publisher, under mirasa_ops.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.vnd__format(p_amount numeric, p_locale text)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT regexp_replace(round(p_amount)::text, '(\d)(?=(\d{3})+$)',
           CASE p_locale WHEN 'vi' THEN '\1.' ELSE '\1,' END, 'g') || CASE p_locale WHEN 'vi' THEN ' đ' ELSE ' VND' END
$$;

CREATE FUNCTION public.json__contains_any(p_value jsonb, p_secrets text[])
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM unnest(p_secrets) s
                  WHERE strpos(lower(COALESCE(p_value #>> '{}', '')), lower(s)) > 0)
$$;

-- toPublicDossier() in lib/listings/privacy.ts, told the real unit and stack.
CREATE FUNCTION public.dossier__withhold(p_body jsonb, p_private jsonb)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_withheld constant jsonb := '{"state": "withheld"}';
  v_fields  jsonb := p_body -> 'fields';
  v_unit    jsonb := v_fields -> 'unit_number';
  v_plan    jsonb := v_fields -> 'plan_status';
  v_secrets text[];
  v_out     jsonb := p_body;
  v_row     record;
  v_fact    jsonb;
BEGIN
  IF p_private ->> 'unit_number' <> '' THEN
    v_unit := jsonb_build_object('state', 'confirmed', 'value', p_private -> 'unit_number');
  END IF;
  SELECT array_agg(DISTINCT trim(s)) INTO v_secrets FROM unnest(ARRAY[
      CASE WHEN v_unit ->> 'state' = 'confirmed' AND jsonb_typeof(v_unit -> 'value') = 'string' THEN v_unit ->> 'value' END,
      CASE WHEN v_unit ->> 'state' = 'confirmed' THEN v_unit #>> '{display,vi}' END,
      CASE WHEN v_unit ->> 'state' = 'confirmed' THEN v_unit #>> '{display,en}' END,
      CASE WHEN v_plan ->> 'state' = 'confirmed' THEN COALESCE(NULLIF(p_private ->> 'stack', ''), v_plan ->> 'stack') END
    ]) AS s WHERE length(trim(s)) >= 2;
  v_secrets := COALESCE(v_secrets, '{}');

  v_fields := v_fields || jsonb_build_object('unit_number', v_withheld, 'floor_level', v_withheld);
  IF p_body ->> 'unit_precision' = 'hidden' THEN
    v_out := v_out - 'coordinates';
    v_fields := v_fields || jsonb_build_object('floor_band', v_withheld);
  END IF;
  IF v_plan ->> 'state' = 'confirmed' THEN
    v_plan := v_plan - 'stack';
    IF public.json__contains_any(v_plan -> 'display', v_secrets) THEN v_plan := v_plan - 'display'; END IF;
    IF public.json__contains_any(v_plan -> 'source', v_secrets) THEN v_plan := v_plan - 'source'; END IF;
    v_fields := v_fields || jsonb_build_object('plan_status', v_plan);
  END IF;
  FOR v_row IN SELECT e.key, e.value FROM jsonb_each(v_fields) e WHERE e.value ->> 'state' IN ('confirmed', 'excluded') LOOP
    v_fact := v_row.value;
    IF public.json__contains_any(v_fact -> 'display', v_secrets)
       OR (v_fact ->> 'state' = 'confirmed' AND jsonb_typeof(v_fact -> 'value') IN ('object', 'array', 'string')
           AND public.json__contains_any(v_fact -> 'value', v_secrets)) THEN
      v_fact := v_withheld;
    ELSIF public.json__contains_any(v_fact -> 'note', v_secrets) THEN
      v_fact := v_fact - 'note';
    END IF;
    v_fields := v_fields || jsonb_build_object(v_row.key, v_fact);
  END LOOP;
  v_out := v_out || jsonb_build_object('fields', v_fields);

  IF public.json__contains_any(v_out -> 'title', v_secrets) THEN v_out := v_out - 'title'; END IF;
  v_out := v_out || jsonb_build_object(
    'media', (SELECT COALESCE(jsonb_agg(m.value - COALESCE((
                SELECT array_agg(k) FROM unnest(ARRAY['short_description', 'short_description_vi', 'poster_url', 'thumbnail_url']) k
                 WHERE public.json__contains_any(m.value -> k, v_secrets)), '{}') ORDER BY m.n), '[]')
                FROM jsonb_array_elements(v_out -> 'media') WITH ORDINALITY AS m(value, n)),
    'faq', (SELECT COALESCE(jsonb_agg(q.value ORDER BY q.n), '[]')
              FROM jsonb_array_elements(v_out -> 'faq') WITH ORDINALITY AS q(value, n)
             WHERE NOT public.json__contains_any(q.value -> 'question', v_secrets)
               AND NOT public.json__contains_any(q.value -> 'answer', v_secrets)),
    'calc', (SELECT COALESCE(jsonb_object_agg(c.key, CASE WHEN public.json__contains_any(c.value -> 'display', v_secrets)
                                                          THEN c.value - 'display' ELSE c.value END), '{}')
               FROM jsonb_each(v_out -> 'calc') c),
    'caveats', (SELECT COALESCE(jsonb_object_agg(c.key, c.value), '{}')
                  FROM jsonb_each(v_out -> 'caveats') c WHERE NOT public.json__contains_any(c.value, v_secrets)));
  RETURN jsonb_set(v_out, '{tour,views}', (
    SELECT jsonb_agg(CASE WHEN public.json__contains_any(v.value -> 'label', v_secrets)
             THEN v.value || jsonb_build_object('label', jsonb_build_object('vi', v.value -> 'id', 'en', v.value -> 'id'))
             ELSE v.value END ORDER BY v.n)
      FROM jsonb_array_elements(v_out #> '{tour,views}') WITH ORDINALITY AS v(value, n)));
END;
$$;

-- p_state is one row of property_compile_state. An offer that has never been published
-- takes its photos, tour and caveats from another dossier of the same home and tour.
CREATE FUNCTION public.dossier__compile(p_state jsonb, p_donor jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old     jsonb := NULLIF(p_state -> 'dossier', 'null'::jsonb);
  v_source  jsonb := COALESCE(NULLIF(p_state -> 'dossier', 'null'::jsonb), p_donor);
  v_fields  jsonb := p_state -> 'fields';
  v_price   jsonb := v_fields -> 'list_price';
  v_dep     jsonb := v_fields -> 'deposit_months';
  v_adv     jsonb := v_fields -> 'advance_payment_months';
  v_d       numeric;
  v_a       numeric;
  v_total   numeric;
  v_monthly jsonb := v_old #> '{calc,monthly_total}';
  v_calc    jsonb := '{}';
  v_title   jsonb := CASE WHEN v_old IS NULL
                          THEN jsonb_build_object('vi', p_state -> 'title', 'en', p_state -> 'title') ELSE v_old -> 'title' END;
  v_body    jsonb;
BEGIN
  IF v_source IS NULL OR v_source #>> '{tour,bundle_sha256}' IS NULL
     OR v_source #>> '{tour,bundle_sha256}' IS DISTINCT FROM
        COALESCE(p_state #>> '{bundle,sha256}', v_source #>> '{tour,bundle_sha256}') THEN
    PERFORM public.rpc__conflict('dossier_needs_publication');
  END IF;

  IF p_state ->> 'property_type' = 'ResidentialLease'
     AND v_price ->> 'state' = 'confirmed' AND jsonb_typeof(v_price -> 'value') = 'number'
     AND COALESCE(v_price ->> 'currency', 'VND') = 'VND' AND COALESCE(v_price ->> 'frequency', 'Monthly') = 'Monthly'
     AND v_dep ->> 'state' = 'confirmed' AND jsonb_typeof(v_dep -> 'value') = 'number'
     AND v_adv ->> 'state' = 'confirmed' AND jsonb_typeof(v_adv -> 'value') = 'number' THEN
    v_d := trim_scale((v_dep ->> 'value')::numeric);
    v_a := trim_scale((v_adv ->> 'value')::numeric);
    v_total := round((v_d + v_a) * (v_price ->> 'value')::numeric);
    v_calc := jsonb_build_object('move_in_total', jsonb_build_object(
      'inputs', jsonb_build_array('list_price', 'deposit_months', 'advance_payment_months'),
      'value', v_total, 'currency', 'VND',
      'display', jsonb_build_object(
        'vi', format('%s (%s tháng đặt cọc + %s tháng thanh toán trước)', public.vnd__format(v_total, 'vi'), v_d, v_a),
        'en', format('%s (%s %s deposit + %s %s paid in advance)', public.vnd__format(v_total, 'en'),
                     v_d, CASE v_d WHEN 1 THEN 'month' ELSE 'months' END, v_a, CASE v_a WHEN 1 THEN 'month' ELSE 'months' END)))
      || CASE WHEN v_price ->> 'note_ref' <> '' THEN jsonb_build_object('note_ref', v_price -> 'note_ref') ELSE '{}' END);
  END IF;
  -- An operator's monthly total stands only while each input is what it was.
  IF jsonb_typeof(v_monthly) = 'object' AND p_state ->> 'property_type' = 'ResidentialLease'
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_monthly -> 'inputs') i
                      WHERE (v_fields -> i = v_old -> 'fields' -> i) IS NOT TRUE) THEN
    v_calc := v_calc || jsonb_build_object('monthly_total', v_monthly);
  END IF;

  v_body := jsonb_build_object(
      'schema', 'mirasa.listing/1',
      'listing_key', p_state -> 'listing_key',
      'slug', p_state -> 'slug',
      'version', (p_state ->> 'dossier_version')::integer + 1,
      'standard_status', p_state -> 'standard_status',
      'property_type', p_state -> 'property_type',
      'unit_precision', p_state -> 'unit_precision',
      'modification_timestamp', to_char(p_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'fields', v_fields,
      'calc', v_calc,
      'media', (SELECT COALESCE(jsonb_agg(CASE
                  WHEN v_source ->> 'slug' <> p_state ->> 'slug' AND starts_with(m.value ->> 'media_key', (v_source ->> 'slug') || '-')
                    THEN m.value || jsonb_build_object('media_key',
                           (p_state ->> 'slug') || substr(m.value ->> 'media_key', length(v_source ->> 'slug') + 1))
                  ELSE m.value END ORDER BY m.n), '[]')
                  FROM jsonb_array_elements(v_source -> 'media') WITH ORDINALITY AS m(value, n)),
      'tour', v_source -> 'tour',
      'caveats', v_source -> 'caveats',
      'faq', p_state -> 'faq')
    || CASE WHEN p_state ->> 'property_sub_type' <> '' THEN jsonb_build_object('property_sub_type', p_state -> 'property_sub_type') ELSE '{}' END
    || CASE WHEN jsonb_typeof(v_title) = 'object' THEN jsonb_build_object('title', v_title) ELSE '{}' END
    || CASE WHEN v_old ->> 'published_at' <> '' THEN jsonb_build_object('published_at', v_old -> 'published_at')
            WHEN v_old IS NULL AND p_state ->> 'published_at' IS NOT NULL THEN jsonb_build_object('published_at',
              to_char((p_state ->> 'published_at')::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ELSE '{}' END
    || CASE WHEN p_state ->> 'visibility' <> 'public' THEN '{"noindex": true}'
            WHEN v_old ? 'noindex' THEN '{"noindex": false}' ELSE '{}' END::jsonb
    || CASE WHEN v_old ? 'coordinates' THEN jsonb_build_object('coordinates', v_old -> 'coordinates') ELSE '{}' END;

  IF p_state ->> 'unit_precision' <> 'exact' THEN
    v_body := public.dossier__withhold(v_body, p_state -> 'secrets');
  END IF;
  IF v_body #> '{caveats,dimensions}' IS NULL THEN
    PERFORM public.rpc__conflict('dossier_needs_publication');
  END IF;
  RETURN v_body;
END;
$$;

-- recompilePropertyDossiers(): p_listing_id always, its siblings only when the home itself
-- changed. Returns the new version of p_listing_id. The caller holds the home.
CREATE FUNCTION public.property__recompile(p_property_id uuid, p_listing_id uuid, p_now timestamptz)
RETURNS integer
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row     record;
  v_donor   jsonb;
  v_version integer;
BEGIN
  FOR v_row IN SELECT s.listing_id, s.state FROM public.property_compile_state(p_property_id, p_listing_id, p_now) s ORDER BY 1 LOOP
    CONTINUE WHEN (v_row.state ->> 'current')::boolean AND v_row.listing_id <> p_listing_id;
    v_donor := NULL;
    IF jsonb_typeof(v_row.state -> 'dossier') IS DISTINCT FROM 'object' THEN
      SELECT d.body INTO v_donor FROM public.listing_dossiers d JOIN public.listings l ON l.id = d.listing_id
       WHERE l.property_id = p_property_id AND d.body #> '{tour,bundle_sha256}' = v_row.state #> '{bundle,sha256}'
       ORDER BY d.created_at DESC, d.version DESC LIMIT 1;
    END IF;
    PERFORM public.listing_dossier_commit(v_row.listing_id, (v_row.state ->> 'dossier_version')::integer,
      (v_row.state ->> 'facts_version')::integer, public.dossier__compile(v_row.state, v_donor, p_now), p_now);
    IF v_row.listing_id = p_listing_id THEN v_version := (v_row.state ->> 'dossier_version')::integer + 1; END IF;
  END LOOP;
  RETURN v_version;
END;
$$;

-- validateAndFormatPromotedFact(): the dossier entry for one answered field, built only
-- from typed input. The wording of a choice comes from the locked copy, which lives in the
-- app; every other wording is made here from the value.
CREATE FUNCTION public.fact__from_answer(
  p_field public.listing_fields, p_type text, p_precision text, p_question_id uuid,
  p_state text, p_value jsonb, p_answer text, p_display_vi text, p_display_en text,
  p_note_vi text, p_note_en text, p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_note_vi text := NULLIF(trim(p_note_vi), '');
  v_note_en text := NULLIF(trim(p_note_en), '');
  v_value   jsonb := p_value;
  v_kind    text := jsonb_typeof(p_value);
  v_n       numeric;
  v_vi      text;
  v_en      text;
  v_extra   jsonb := '{}';
  v_bad     text;
BEGIN
  IF p_field.key IN ('property_type', 'plan_status') THEN PERFORM public.rpc__reject('field_not_editable'); END IF;
  IF p_precision <> 'exact' AND p_field.key IN ('unit_number', 'floor_level') THEN
    PERFORM public.rpc__reject('privacy_change_forbidden');
  END IF;
  IF p_type <> ALL (p_field.applies_to) THEN PERFORM public.rpc__reject('field_not_applicable_to_listing'); END IF;
  IF length(v_note_vi) > 500 OR length(v_note_en) > 500 THEN PERFORM public.rpc__reject('invalid_note'); END IF;
  IF p_state = 'excluded' THEN
    v_vi := COALESCE(v_note_vi, p_answer);
    v_en := COALESCE(v_note_en, p_answer);
    RETURN jsonb_build_object('state', 'excluded',
        'value', CASE WHEN p_field.value_kind = 'boolean' THEN 'false'::jsonb ELSE 'null'::jsonb END,
        'provenance', 'owner_qa_reply', 'confirmed_at', to_char(p_now AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
        'source_ref', p_question_id, 'display', jsonb_build_object('vi', v_vi, 'en', v_en))
      || CASE WHEN num_nonnulls(v_note_vi, v_note_en) > 0
              THEN jsonb_build_object('note', jsonb_build_object('vi', COALESCE(v_note_vi, v_vi), 'en', COALESCE(v_note_en, v_en)))
              ELSE '{}' END;
  ELSIF p_state IS DISTINCT FROM 'confirmed' THEN
    PERFORM public.rpc__reject('invalid_fact_state');
  END IF;
  IF v_value IS NULL OR v_value IN ('null'::jsonb, 'false'::jsonb) THEN
    PERFORM public.rpc__reject('confirmed_fact_requires_positive_value');
  END IF;

  IF p_field.value_kind IN ('money_vnd', 'integer', 'decimal', 'area', 'months') THEN
    v_bad := CASE p_field.value_kind WHEN 'money_vnd' THEN 'invalid_money_vnd' WHEN 'integer' THEN 'invalid_integer'
                                     WHEN 'months' THEN 'invalid_months' ELSE 'invalid_numeric' END;
    IF v_kind <> 'number' THEN PERFORM public.rpc__reject(v_bad); END IF;
    v_n := trim_scale((v_value #>> '{}')::numeric);
  END IF;
  CASE p_field.value_kind
    WHEN 'money_vnd' THEN
      IF v_n <= 0 OR v_n > 1000000000000 THEN PERFORM public.rpc__reject(v_bad); END IF;
      v_n := round(v_n);
      v_value := to_jsonb(v_n);
      v_vi := public.vnd__format(v_n, 'vi');
      v_en := public.vnd__format(v_n, 'en');
      IF p_field.key = 'management_fee_vnd' OR (p_field.key = 'list_price' AND p_type = 'lease') THEN
        v_vi := v_vi || '/tháng';
        v_en := v_en || '/month';
      END IF;
      v_extra := '{"currency": "VND"}'::jsonb || CASE WHEN p_field.key = 'list_price'
        THEN jsonb_build_object('frequency', CASE p_type WHEN 'sale' THEN 'OneTime' ELSE 'Monthly' END) ELSE '{}' END;
    WHEN 'integer' THEN
      IF v_n <> trunc(v_n) OR v_n < 0 OR v_n > 1000 THEN PERFORM public.rpc__reject(v_bad); END IF;
      v_vi := v_n::text;
      v_en := v_vi;
    WHEN 'decimal', 'area' THEN
      IF v_n <= 0 OR v_n > 10000 THEN PERFORM public.rpc__reject(v_bad); END IF;
      v_vi := v_n::text;
      v_en := v_vi;
      IF p_field.value_kind = 'area' THEN
        v_vi := replace(v_vi, '.', ',') || ' m²';
        v_en := v_en || ' m²';
        v_extra := '{"units": "SquareMeters"}';
      END IF;
    WHEN 'months' THEN
      IF v_n <= 0 OR v_n > 120 THEN PERFORM public.rpc__reject(v_bad); END IF;
      v_vi := CASE p_field.key WHEN 'min_lease_months' THEN 'Tối thiểu ' ELSE '' END || v_n || ' tháng';
      v_en := CASE p_field.key WHEN 'min_lease_months' THEN 'Minimum ' ELSE '' END || v_n || CASE v_n WHEN 1 THEN ' month' ELSE ' months' END;
    WHEN 'boolean' THEN
      IF v_value <> 'true'::jsonb THEN PERFORM public.rpc__reject('boolean_confirmed_must_be_true'); END IF;
      v_vi := 'Có hỗ trợ';
      v_en := 'Supported';
    WHEN 'enum' THEN
      IF v_kind <> 'string' OR (p_field.enum_values IS NOT NULL AND (v_value #>> '{}') <> ALL (p_field.enum_values)) THEN
        PERFORM public.rpc__reject('invalid_enum_value');
      END IF;
      v_vi := COALESCE(NULLIF(trim(p_display_vi), ''), v_value #>> '{}');
      v_en := COALESCE(NULLIF(trim(p_display_en), ''), v_value #>> '{}');
      IF length(v_vi) > 120 OR length(v_en) > 120 THEN PERFORM public.rpc__reject('invalid_enum_value'); END IF;
    WHEN 'enum_set' THEN
      IF v_kind <> 'array' OR jsonb_array_length(v_value) = 0 OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(v_value) i
            WHERE jsonb_typeof(i) <> 'string' OR (p_field.enum_values IS NOT NULL AND (i #>> '{}') <> ALL (p_field.enum_values))) THEN
        PERFORM public.rpc__reject('invalid_enum_set');
      END IF;
      SELECT string_agg(i, ', ' ORDER BY n) INTO v_vi FROM jsonb_array_elements_text(v_value) WITH ORDINALITY AS e(i, n);
      v_en := v_vi;
    WHEN 'date' THEN
      IF v_kind <> 'string' OR (v_value #>> '{}') !~ '^\d{4}-\d{2}-\d{2}$' OR NOT pg_input_is_valid(v_value #>> '{}', 'date') THEN
        PERFORM public.rpc__reject('invalid_date');
      END IF;
      v_vi := v_value #>> '{}';
      v_en := v_vi;
    WHEN 'item_list' THEN
      IF v_kind <> 'array' OR jsonb_array_length(v_value) NOT BETWEEN 1 AND 100 OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(v_value) i
            WHERE (CASE jsonb_typeof(i)
                WHEN 'string' THEN length(i #>> '{}') BETWEEN 1 AND 120
                WHEN 'object' THEN jsonb_typeof(i -> 'item') = 'string' AND length(i ->> 'item') BETWEEN 1 AND 120
                  AND i - ARRAY['item', 'quantity', 'note'] = '{}'
                  AND (NOT i ? 'quantity' OR (jsonb_typeof(i -> 'quantity') = 'number' AND (i ->> 'quantity') ~ '^[1-9][0-9]?$'))
                  AND (NOT i ? 'note' OR (jsonb_typeof(i -> 'note') = 'string' AND length(i ->> 'note') <= 240))
                ELSE false END) IS NOT TRUE) THEN
        PERFORM public.rpc__reject('invalid_item_list');
      END IF;
      SELECT string_agg(CASE jsonb_typeof(i) WHEN 'object' THEN i ->> 'item' ELSE i #>> '{}' END, ', ' ORDER BY n)
        INTO v_vi FROM jsonb_array_elements(v_value) WITH ORDINALITY AS e(i, n);
      v_en := v_vi;
      IF length(v_vi) > 1000 THEN PERFORM public.rpc__reject('invalid_item_list'); END IF;
    WHEN 'text_i18n' THEN
      IF v_kind = 'string' THEN v_value := jsonb_build_object('vi', trim(v_value #>> '{}'), 'en', trim(v_value #>> '{}')); END IF;
      IF jsonb_typeof(v_value) <> 'object' OR v_value - ARRAY['vi', 'en'] <> '{}'
         OR (jsonb_typeof(v_value -> 'vi') = 'string' AND jsonb_typeof(v_value -> 'en') = 'string'
             AND length(v_value ->> 'vi') BETWEEN 1 AND 1000 AND length(v_value ->> 'en') BETWEEN 1 AND 1000) IS NOT TRUE THEN
        PERFORM public.rpc__reject('invalid_text_i18n');
      END IF;
      v_vi := v_value ->> 'vi';
      v_en := v_value ->> 'en';
    ELSE   -- text
      IF v_kind <> 'string' OR length(trim(v_value #>> '{}')) NOT BETWEEN 1 AND 500 THEN PERFORM public.rpc__reject('invalid_text'); END IF;
      v_vi := trim(v_value #>> '{}');
      v_en := v_vi;
      v_value := to_jsonb(v_vi);
  END CASE;

  RETURN jsonb_build_object('state', 'confirmed', 'value', v_value, 'provenance', 'owner_qa_reply',
      'confirmed_at', to_char(p_now AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 'source_ref', p_question_id,
      'display', jsonb_build_object('vi', v_vi, 'en', v_en))
    || v_extra
    || CASE WHEN num_nonnulls(v_note_vi, v_note_en) > 0
            THEN jsonb_build_object('note', jsonb_build_object('vi', COALESCE(v_note_vi, v_note_en), 'en', COALESCE(v_note_en, v_note_vi)))
            ELSE '{}' END;
END;
$$;

CREATE FUNCTION public.field__current_fact(p_property_id uuid, p_listing_id uuid, p_field_key text)
RETURNS TABLE (fact_id uuid, entry jsonb)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT f.id, public.fact__entry(f.entry, f.state, f.value, f.provenance, f.display_vi, f.display_en,
                                  f.note_vi, f.note_en, f.source_ref, f.confirmed_at)
    FROM public.property_facts f WHERE f.property_id = p_property_id AND f.field_key = p_field_key AND f.superseded_at IS NULL
  UNION ALL
  SELECT f.id, public.fact__entry(f.entry, f.state, f.value, f.provenance, f.display_vi, f.display_en,
                                  f.note_vi, f.note_en, f.source_ref, f.confirmed_at)
    FROM public.listing_facts f WHERE f.listing_id = p_listing_id AND f.field_key = p_field_key AND f.superseded_at IS NULL
   LIMIT 1
$$;

-- May this person publish an answer to this question? A fact about the home needs its owner.
CREATE FUNCTION public.question__can_publish(p_field_key text, p_is_owner boolean, p_precision text, p_type text)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT p_field_key IS NULL OR EXISTS (
    SELECT 1 FROM public.listing_fields f
     WHERE f.key = p_field_key AND (f.scope = 'listing' OR p_is_owner)
       AND f.key NOT IN ('property_type', 'plan_status') AND p_type = ANY (f.applies_to)
       AND (p_precision = 'exact' OR f.key NOT IN ('unit_number', 'floor_level')))
$$;

-- ---------------------------------------------------------------------------
-- 4. Self and dashboard reads (28000 for a bad session)
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.account_get_self(p_session_token text)
RETURNS TABLE (id uuid, email text, display_name text, locale text, status text, role text, lister_kind text,
               broker_verification text, grant_status text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT a.id, a.email::text, a.display_name, a.locale, a.status, a.role, a.lister_kind,
         a.broker_verification, a.grant_status, a.created_at
    FROM public.accounts a WHERE a.id = public.auth_session_account(p_session_token)
$$;

CREATE FUNCTION public.account_list_identities(p_session_token text)
RETURNS TABLE (provider text, label text, verified boolean, linked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT i.provider, i.label, i.verified, i.linked_at
    FROM public.account_identities_v i WHERE i.account_id = public.auth_session_account(p_session_token)
   ORDER BY i.linked_at, i.provider
$$;

-- Every offer the account may know about, with counts only. An owner and a property viewer
-- see each offer on the home; a property agent sees their own (they are its lister).
CREATE FUNCTION public.account__offers(p_account_id uuid)
RETURNS TABLE (listing_id uuid, property_id uuid, my_role text, lead_count bigint, open_question_count bigint)
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  SELECT l.id, l.property_id,
         CASE WHEN r.is_lister THEN 'lister' WHEN r.is_owner THEN 'property_owner'
              WHEN r.is_agent THEN 'authorized_agent' ELSE 'viewer' END,
         (SELECT count(*) FROM public.leads d
           WHERE d.listing_id = l.id AND d.status <> 'spam' AND d.retain_until > clock_timestamp()),
         (SELECT count(*) FROM public.listing_questions q WHERE q.listing_id = l.id AND q.status IN ('open', 'sent') AND public.question_current(q.first_asked_at))
    FROM public.listings l CROSS JOIN LATERAL public.listing__roles(p_account_id, l.id) r
   WHERE (l.property_id IN (SELECT m.property_id FROM public.property_members m
                             WHERE m.account_id = p_account_id AND m.status = 'active')
          OR l.id IN (SELECT m.listing_id FROM public.listing_members m
                       WHERE m.account_id = p_account_id AND m.status = 'active'))
     AND (r.is_lister OR r.is_agent OR r.is_viewer OR r.is_owner);
END;
$$;

CREATE FUNCTION public.account_list_properties(p_session_token text)
RETURNS TABLE (id uuid, short_id text, my_role text, verification text, private_access boolean,
               site_name text, building_name text, property_sub_type text, unit_precision text, plan_status text,
               availability_hold text, listing_count bigint, live_listing_count bigint,
               lead_count bigint, open_question_count bigint, updated_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_account uuid := public.auth_session_account(p_session_token);
BEGIN
  RETURN QUERY
  SELECT p.id, p.short_id, g.role, g.verification, g.private_access OR g.role = 'property_owner',
         s.name_vi, b.name, p.property_sub_type, p.unit_precision, p.plan_status, p.availability_hold,
         c.listings, c.live, c.leads, c.questions, p.updated_at
    FROM public.property_grants_current_v g
    JOIN public.properties p ON p.id = g.property_id
    JOIN public.sites s ON s.id = p.site_id
    LEFT JOIN public.buildings b ON b.id = p.building_id
    LEFT JOIN LATERAL (
      SELECT count(*) AS listings, count(*) FILTER (WHERE l.lifecycle IN ('active', 'under_offer')) AS live,
             COALESCE(sum(o.lead_count), 0)::bigint AS leads, COALESCE(sum(o.open_question_count), 0)::bigint AS questions
        FROM public.account__offers(v_account) o JOIN public.listings l ON l.id = o.listing_id
       WHERE o.property_id = p.id) c ON true
   WHERE g.account_id = v_account
   ORDER BY p.updated_at DESC, p.id;
END;
$$;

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
  revision               integer
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT l.id, l.slug, l.title, l.status, l.plan_status, public.precision__stricter(p.unit_precision, l.unit_precision),
         l.property_type, l.list_price, l.list_price_currency::text, l.list_price_frequency, l.published_at,
         l.modification_timestamp, o.lead_count, o.open_question_count, o.my_role, l.property_id, l.transaction_type,
         l.lifecycle, l.visibility, l.owner_paused, l.revision
    FROM public.account__offers(public.auth_session_account(p_session_token)) o
    JOIN public.listings l ON l.id = o.listing_id JOIN public.properties p ON p.id = l.property_id
   ORDER BY l.modification_timestamp DESC, l.id
$$;

-- Leads of the offers the account works itself. Being the home's owner is not enough.
CREATE OR REPLACE FUNCTION public.account_list_leads(p_session_token text, p_limit integer DEFAULT 20)
RETURNS TABLE (
  id            uuid,
  listing_id    uuid,
  listing_slug  text,
  listing_title text,
  name          text,
  intent        text,
  created_at    timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_account uuid := public.auth_session_account(p_session_token);
BEGIN
  RETURN QUERY
  SELECT d.id, l.id, l.slug, l.title, d.name,
         CASE WHEN d.context ->> 'intent' IN ('viewing', 'question', 'offer') THEN d.context ->> 'intent' END,
         d.created_at
    FROM public.listing_contacts_v c
    JOIN public.listings l ON l.id = c.listing_id
    JOIN public.leads d ON d.listing_id = l.id
   WHERE c.account_id = v_account AND d.status <> 'spam' AND d.retain_until > clock_timestamp()
   ORDER BY d.created_at DESC, d.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 50);
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. One lead, and questions (MR010 for anything the caller may not see)
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.account_get_lead(p_session_token text, p_lead_id uuid)
RETURNS TABLE (id uuid, listing_id uuid, title text, name text, phone_e164 text, email text, zalo text, message text,
               preferred_time text, intent text, consented_at timestamptz, created_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_account uuid := public.session__actor(p_session_token, true);
BEGIN
  RETURN QUERY
  SELECT d.id, l.id, l.title, d.name, d.phone_e164, d.email::text, d.zalo, d.message, d.preferred_time,
         d.context ->> 'intent', d.consented_at, d.created_at
    FROM public.leads d
    JOIN public.listings l ON l.id = d.listing_id
    JOIN public.listing_contacts_v c ON c.listing_id = l.id AND c.account_id = v_account
   WHERE d.id = p_lead_id AND d.retain_until > clock_timestamp();
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
  PERFORM public.audit__write('account:' || v_account, 'lead.viewed', 'lead', p_lead_id, NULL);
END;
$$;

-- The lister and their agents see the questions. An owner of the home who does not work the
-- offer sees which facts about the home are being asked for, and nothing else: no question
-- text, no asker, no IDs. A viewer has the counts.
CREATE FUNCTION public.account_list_questions(p_session_token text, p_listing_id uuid)
RETURNS TABLE (kind text, question_id uuid, field_key text, question_text text, locale text, status text,
               asker_count bigint, answer_text text, first_asked_at timestamptz, answered_at timestamptz, can_publish boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_role record;
BEGIN
  SELECT * INTO v_role FROM public.listing__roles(public.session__actor(p_session_token, false), p_listing_id);
  IF v_role.is_lister OR v_role.is_agent THEN
    RETURN QUERY
    SELECT 'question', q.id, q.field_key, q.question_text, q.locale, q.status,
           (SELECT count(*) FROM public.question_askers a WHERE a.question_id = q.id AND public.question_current(a.asked_at)),
           q.answer_text, q.first_asked_at, q.answered_at,
           q.status IN ('open', 'sent') AND public.question__can_publish(q.field_key, v_role.is_owner,
             public.precision__stricter(p.unit_precision, l.unit_precision), l.transaction_type)
      FROM public.listing_questions q
      JOIN public.listings l ON l.id = q.listing_id JOIN public.properties p ON p.id = l.property_id
     WHERE q.listing_id = p_listing_id AND public.question_current(q.first_asked_at) AND q.status <> 'spam'
     ORDER BY q.first_asked_at DESC, q.id LIMIT 200;
  ELSIF v_role.is_owner THEN
    RETURN QUERY
    SELECT DISTINCT 'field_request', NULL::uuid, q.field_key, NULL::text, NULL::text, 'open', NULL::bigint,
           NULL::text, NULL::timestamptz, NULL::timestamptz, false
      FROM public.listing_questions q JOIN public.listing_fields f ON f.key = q.field_key AND f.scope = 'property'
     WHERE q.listing_id = p_listing_id AND public.question_current(q.first_asked_at) AND q.status IN ('open', 'sent')
     ORDER BY 3;
  ELSE
    PERFORM public.rpc__not_found();
  END IF;
END;
$$;

-- What an emailed link points at. The link identifies the question; the session decides
-- (OD-E6). The caller hashes the token, so the secret itself never reaches the database.
CREATE FUNCTION public.owner_question_by_link(p_session_token text, p_token_hash text)
RETURNS TABLE (question_id uuid, listing_id uuid, listing_slug text, listing_title text, field_key text,
               question_text text, locale text, status text, asker_count bigint, dossier_version integer,
               unit_precision text, property_type text, current_fact_id uuid, can_publish boolean)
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
         public.question__can_publish(q.field_key, r.is_owner, x.unit_precision, l.transaction_type)
    FROM public.question_reply_tokens t
    JOIN public.listing_questions q ON q.id = t.question_id AND q.listing_id = t.listing_id AND q.status <> 'spam'
    JOIN public.listings l ON l.id = q.listing_id
    JOIN public.properties p ON p.id = l.property_id
    CROSS JOIN LATERAL public.listing__roles(v_account, l.id) r
    CROSS JOIN LATERAL (SELECT public.precision__stricter(p.unit_precision, l.unit_precision) AS unit_precision) x
   WHERE t.token_hash = p_token_hash AND t.expires_at > clock_timestamp() AND public.question_current(q.first_asked_at)
     AND (r.is_lister OR r.is_agent);
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
END;
$$;

-- Answer, publish or dismiss one question.
--   answer    private: only the people who asked are told
--   publish   a first call with p_confirmation NULL writes nothing and returns the exact
--             public text with a digest; the second call must send that digest back, so what
--             is published is what was shown. A fact about the home needs its owner.
-- The result of a finished call is kept under (account, key) and returned for an identical
-- retry, as long as the caller still works the offer.
CREATE FUNCTION public.owner_answer_question(
  p_session_token            text,
  p_question_id              uuid,
  p_idempotency_key          text,
  p_action                   text,
  p_expected_dossier_version integer,
  p_answer_text              text    DEFAULT NULL,
  p_fact_state               text    DEFAULT NULL,
  p_fact_value               jsonb   DEFAULT NULL,
  p_display_vi               text    DEFAULT NULL,   -- wording of a choice, from the locked copy
  p_display_en               text    DEFAULT NULL,
  p_note_vi                  text    DEFAULT NULL,
  p_note_en                  text    DEFAULT NULL,
  p_expected_fact_id         uuid    DEFAULT NULL,
  p_confirmation             text    DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account   uuid;
  v_listing   public.listings%ROWTYPE;
  v_question  public.listing_questions%ROWTYPE;
  v_field     public.listing_fields%ROWTYPE;
  v_role      record;
  v_previous  public.question_answer_requests%ROWTYPE;
  v_now       timestamptz := date_trunc('milliseconds', clock_timestamp());
  v_answer    text := trim(p_answer_text);
  v_digest    bytea;
  v_confirm   text;
  v_precision text;
  v_prose     text;
  v_entry     jsonb;
  v_fact      record;
  v_faq_id    uuid;
  v_version   integer;
  v_count     integer := 0;
  v_result    jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9_.:-]{8,128}$' THEN
    PERFORM public.rpc__reject('invalid_idempotency_key');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mirasa:question:' || p_question_id::text, 0));
  v_account := public.session__actor(p_session_token, true);
  SELECT q.listing_id INTO v_listing.id FROM public.listing_questions q WHERE q.id = p_question_id;
  SELECT l.property_id INTO v_listing.property_id FROM public.listings l WHERE l.id = v_listing.id;
  PERFORM public.property__lock(v_listing.property_id);
  SELECT * INTO v_role FROM public.listing__roles(v_account, v_listing.id);
  IF (v_role.is_lister OR v_role.is_agent) IS NOT TRUE THEN PERFORM public.rpc__not_found(); END IF;
  SELECT * INTO STRICT v_listing FROM public.listings l WHERE l.id = v_listing.id;
  SELECT * INTO v_question FROM public.listing_questions q WHERE q.id = p_question_id AND q.status <> 'spam' AND public.question_current(q.first_asked_at) FOR UPDATE;
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;

  v_digest := sha256(convert_to(public.jsonb__canonical(jsonb_build_object(
    'question', p_question_id, 'action', p_action, 'version', p_expected_dossier_version, 'answer', v_answer,
    'state', p_fact_state, 'value', p_fact_value, 'display_vi', p_display_vi, 'display_en', p_display_en,
    'note_vi', p_note_vi, 'note_en', p_note_en, 'fact', p_expected_fact_id)), 'UTF8'));
  SELECT * INTO v_previous FROM public.question_answer_requests r
   WHERE r.account_id = v_account AND r.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_previous.payload_sha256 <> v_digest THEN PERFORM public.rpc__conflict('idempotency_conflict'); END IF;
    RETURN v_previous.result;
  END IF;

  IF p_action IS NULL OR p_action NOT IN ('answer', 'publish', 'dismiss') THEN PERFORM public.rpc__reject('invalid_action'); END IF;
  IF v_question.status NOT IN ('open', 'sent') THEN PERFORM public.rpc__conflict('question_already_closed'); END IF;
  IF v_listing.dossier_version IS DISTINCT FROM p_expected_dossier_version THEN
    PERFORM public.rpc__conflict('stale_dossier_version');
  END IF;
  v_version := v_listing.dossier_version;
  IF p_action <> 'dismiss' AND (v_answer IS NULL OR length(v_answer) NOT BETWEEN 1 AND 1000 OR public.text__unsafe(v_answer)) THEN
    PERFORM public.rpc__reject('invalid_answer_text');
  END IF;

  IF p_action = 'publish' THEN
    SELECT public.precision__stricter(p.unit_precision, v_listing.unit_precision) INTO v_precision
      FROM public.properties p WHERE p.id = v_listing.property_id;
    IF v_question.field_key IS NOT NULL THEN
      SELECT * INTO STRICT v_field FROM public.listing_fields f WHERE f.key = v_question.field_key;
      IF v_field.scope = 'property' AND NOT v_role.is_owner THEN PERFORM public.rpc__reject('property_owner_required'); END IF;
      IF p_expected_fact_id IS DISTINCT FROM (
           SELECT f.fact_id FROM public.field__current_fact(v_listing.property_id, v_listing.id, v_field.key) f) THEN
        PERFORM public.rpc__conflict('stale_fact');
      END IF;
      v_entry := public.fact__from_answer(v_field, v_listing.transaction_type, v_precision, p_question_id,
        p_fact_state, p_fact_value, v_answer, p_display_vi, p_display_en, p_note_vi, p_note_en, v_now);
    ELSIF num_nonnulls(p_fact_state, p_fact_value, p_expected_fact_id) > 0 THEN
      PERFORM public.rpc__reject('question_has_no_field');
    END IF;
    v_prose := concat_ws(E'\n', v_question.question_text, v_answer, p_note_vi, p_note_en,
                         CASE WHEN v_field.value_kind IN ('money_vnd', 'integer', 'decimal', 'area', 'months', 'date')
                              THEN NULL ELSE concat_ws(E'\n', v_entry ->> 'value', v_entry ->> 'display') END);
    IF public.text__unsafe(v_prose) THEN PERFORM public.rpc__reject('unsafe_text'); END IF;
    IF public.text__has_contact(v_prose)
       OR (v_precision <> 'exact' AND public.text__names_home(v_listing.property_id, v_prose)) THEN
      PERFORM public.rpc__reject('private_answer_content');
    END IF;

    v_confirm := encode(sha256(convert_to('publish:' || v_account::text || ':' || encode(v_digest, 'hex'), 'UTF8')), 'hex');
    IF p_confirmation IS NULL THEN
      RETURN jsonb_build_object('outcome', 'preview', 'question_id', p_question_id, 'dossier_version', v_version,
        'confirmation', v_confirm, 'field_key', v_question.field_key, 'question', v_question.question_text,
        'answer', v_answer, 'display', v_entry -> 'display', 'note', v_entry -> 'note');
    ELSIF p_confirmation <> v_confirm THEN
      PERFORM public.rpc__conflict('confirmation_mismatch');
    END IF;

    -- Take over what only the published page knows before anything is superseded.
    PERFORM 1 FROM public.property_compile_state(v_listing.property_id, v_listing.id, v_now);
    IF v_entry IS NOT NULL THEN
      SELECT * INTO v_fact FROM public.fact__apply(v_listing.id, v_field.key, v_entry, v_account, v_now);
    ELSE
      SELECT NULL::uuid AS fact_id, NULL::text AS fact_scope INTO v_fact;
    END IF;
    INSERT INTO public.listing_faq (listing_id, field_key, question_vi, question_en, answer_vi, answer_en,
                                    source_question_id, status, created_at)
    VALUES (v_listing.id, v_question.field_key, v_question.question_text, v_question.question_text, v_answer, v_answer,
            p_question_id, 'published', v_now)
    RETURNING id INTO v_faq_id;
    v_version := public.property__recompile(v_listing.property_id, v_listing.id, v_now);
  ELSE
    SELECT NULL::uuid AS fact_id, NULL::text AS fact_scope INTO v_fact;
  END IF;

  UPDATE public.listing_questions q
     SET status = CASE p_action WHEN 'publish' THEN 'published' WHEN 'answer' THEN 'answered' ELSE 'dismissed' END,
         answer_text = CASE WHEN p_action = 'dismiss' THEN q.answer_text ELSE v_answer END,
         answer_fact_id = CASE WHEN v_fact.fact_scope = 'listing' THEN v_fact.fact_id END,
         answer_property_fact_id = CASE WHEN v_fact.fact_scope = 'property' THEN v_fact.fact_id END,
         answer_faq_id = v_faq_id, answered_at = v_now
   WHERE q.id = p_question_id;

  IF p_action <> 'dismiss' THEN
    -- An address needs its own opt-in. Somebody who asked in a Mira chat is told at their
    -- account address; being signed in while using the public form is not an opt-in.
    WITH subscribed AS (
      UPDATE public.question_askers a SET notified_at = v_now
       WHERE a.question_id = p_question_id AND public.question_current(a.asked_at)
         AND ((a.notify_email IS NOT NULL AND a.notify_consented_at IS NOT NULL)
              OR (a.account_id IS NOT NULL AND a.conversation_id IS NOT NULL))
      RETURNING a.asker_key, a.account_id, CASE WHEN a.notify_consented_at IS NOT NULL THEN a.notify_email END AS address
    )
    INSERT INTO public.notification_outbox (recipient_account_id, recipient_address, channel, template, payload, dedupe_key)
    SELECT s.account_id, s.address, 'email', 'asker_answer',
           jsonb_build_object('listing_id', v_listing.id, 'listing_slug', v_listing.slug, 'question_id', p_question_id,
                              'asker_key', s.asker_key, 'locale', v_question.locale),
           'asker_answer:' || p_question_id || ':' || s.asker_key || ':v' || v_version
      FROM subscribed s ON CONFLICT (dedupe_key) DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
  END IF;
  UPDATE public.question_reply_tokens t SET used_at = v_now WHERE t.question_id = p_question_id AND t.used_at IS NULL;

  v_result := jsonb_build_object(
    'outcome', CASE p_action WHEN 'publish' THEN 'published' WHEN 'answer' THEN 'answered' ELSE 'dismissed' END,
    'question_id', p_question_id, 'dossier_version', v_version, 'fact_id', v_fact.fact_id, 'faq_id', v_faq_id,
    'notified_askers', v_count);
  PERFORM public.audit__write('account:' || v_account, 'question.' || (v_result ->> 'outcome'), 'question', p_question_id,
    jsonb_build_object('listing_id', v_listing.id, 'field_key', v_question.field_key, 'dossier_version', v_version,
                       'fact_id', v_fact.fact_id, 'faq_id', v_faq_id));
  INSERT INTO public.question_answer_requests (account_id, idempotency_key, question_id, payload_sha256, result)
  VALUES (v_account, p_idempotency_key, p_question_id, v_digest, v_result);
  RETURN v_result;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Lifecycle, visibility and new offers
-- ---------------------------------------------------------------------------

-- Column mirrors of the home's facts, for an offer that did not exist when they changed.
CREATE FUNCTION public.listing__mirror_home(p_listing_id uuid)
RETURNS void
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT public.listing__mirror_fact(l.id, f.field_key,
           public.fact__entry(f.entry, f.state, f.value, f.provenance, f.display_vi, f.display_en,
                              f.note_vi, f.note_en, f.source_ref, f.confirmed_at))
    FROM public.listings l JOIN public.property_facts f ON f.property_id = l.property_id AND f.superseded_at IS NULL
   WHERE l.id = p_listing_id
$$;

-- The state machine of §1.4 for a caller who holds the home's lock and whose powers over
-- the offer are known. Taking an offer off the market never depends on compiling a page.
CREATE FUNCTION public.listing__transition(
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
         current_bundle_id = CASE WHEN p_to = 'active' THEN v_home.current_bundle_id ELSE l.current_bundle_id END,
         plan_status = CASE WHEN p_to = 'active' THEN v_home.plan_status ELSE l.plan_status END,
         plan_source = CASE WHEN p_to = 'active' THEN v_home.plan_source ELSE l.plan_source END,
         -- Only a co-owner who is not the lister puts a hold on somebody else's offer.
         owner_paused = CASE WHEN p_to = 'paused' AND p_is_owner AND NOT p_is_lister THEN true
                             WHEN p_to IN ('active', 'under_offer') AND p_is_owner THEN false ELSE l.owner_paused END
   WHERE l.id = p_listing_id;

  IF p_to = 'active' THEN
    SELECT d.body INTO v_dossier FROM public.listing_dossiers d JOIN public.properties p ON p.id = v_home.id
     WHERE d.listing_id = p_listing_id AND d.version = v_old.dossier_version AND d.property_facts_version = p.facts_version;
    IF v_dossier IS NULL OR v_dossier ->> 'standard_status' <> 'Active' THEN
      PERFORM public.listing__mirror_home(p_listing_id);
      PERFORM public.property__recompile(v_home.id, p_listing_id, p_now);
    END IF;
  END IF;

  PERFORM public.audit__write(p_actor, 'listing.transition', 'listing', p_listing_id,
    jsonb_build_object('from', v_old.lifecycle, 'to', p_to, 'also_archived', to_jsonb(v_others)));
  RETURN (SELECT jsonb_build_object('listing_id', l.id, 'lifecycle', l.lifecycle, 'visibility', l.visibility,
                                    'owner_paused', l.owner_paused, 'revision', l.revision, 'also_archived', to_jsonb(v_others))
            FROM public.listings l WHERE l.id = p_listing_id);
END;
$$;

CREATE FUNCTION public.listing_transition(
  p_session_token text, p_listing_id uuid, p_to text, p_expected_revision integer, p_confirm boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid := public.session__actor(p_session_token, true);
  v_role    record;
BEGIN
  PERFORM public.property_lock(NULL, p_listing_id);
  SELECT * INTO v_role FROM public.listing__roles(v_account, p_listing_id);
  IF (v_role.is_lister OR v_role.is_agent OR v_role.is_owner) IS NOT TRUE THEN PERFORM public.rpc__not_found(); END IF;
  RETURN public.listing__transition(p_listing_id, p_to, p_expected_revision, p_confirm,
    v_role.is_lister, v_role.is_agent, v_role.is_owner, 'account:' || v_account, clock_timestamp());
END;
$$;

-- The owner lets the lister resume again, without putting the offer back themselves.
CREATE FUNCTION public.listing_release_hold(p_session_token text, p_listing_id uuid, p_expected_revision integer)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid := public.session__actor(p_session_token, true);
BEGIN
  PERFORM public.property_lock(NULL, p_listing_id);
  PERFORM 1 FROM public.listing__roles(v_account, p_listing_id) r WHERE r.is_owner;
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
  IF (SELECT l.revision FROM public.listings l WHERE l.id = p_listing_id) IS DISTINCT FROM p_expected_revision THEN
    PERFORM public.rpc__conflict('listing_changed');
  END IF;
  UPDATE public.listings l SET owner_paused = false WHERE l.id = p_listing_id AND l.owner_paused;
  IF FOUND THEN
    PERFORM public.audit__write('account:' || v_account, 'listing.release_hold', 'listing', p_listing_id, NULL);
  END IF;
  RETURN (SELECT jsonb_build_object('revision', l.revision, 'slug', l.slug, 'short_id', l.short_id,
                                     'expires_at', to_jsonb(l) -> 'expires_at')
            FROM public.listings l WHERE l.id = p_listing_id);
END;
$$;

CREATE FUNCTION public.listing__set_visibility(
  p_listing_id uuid, p_visibility text, p_expected_revision integer,
  p_is_lister boolean, p_is_owner boolean, p_actor text, p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old public.listings%ROWTYPE;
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
  -- A restriction works through the view and the noindex column at once and needs no new
  -- page. Lifting one needs a page that no longer says noindex.
  IF p_visibility = 'public' AND v_old.lifecycle IN ('active', 'under_offer', 'paused') AND EXISTS (
       SELECT 1 FROM public.listing_dossiers d WHERE d.listing_id = p_listing_id AND d.version = v_old.dossier_version
          AND d.body -> 'noindex' = 'true'::jsonb) THEN
    PERFORM public.property__recompile(v_old.property_id, p_listing_id, p_now);
  END IF;
  PERFORM public.audit__write(p_actor, 'listing.visibility', 'listing', p_listing_id,
    jsonb_build_object('from', v_old.visibility, 'to', p_visibility));
  RETURN (SELECT jsonb_build_object('listing_id', l.id, 'lifecycle', l.lifecycle, 'visibility', l.visibility, 'revision', l.revision)
            FROM public.listings l WHERE l.id = p_listing_id);
END;
$$;

CREATE FUNCTION public.listing_set_visibility(
  p_session_token text, p_listing_id uuid, p_visibility text, p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid := public.session__actor(p_session_token, true);
  v_role    record;
BEGIN
  PERFORM public.property_lock(NULL, p_listing_id);
  SELECT * INTO v_role FROM public.listing__roles(v_account, p_listing_id);
  IF (v_role.is_lister OR v_role.is_owner) IS NOT TRUE THEN PERFORM public.rpc__not_found(); END IF;
  RETURN public.listing__set_visibility(p_listing_id, p_visibility, p_expected_revision,
    v_role.is_lister, v_role.is_owner, 'account:' || v_account, clock_timestamp());
END;
$$;

-- A private draft on a home the caller owns or represents. It gets its own identity and
-- offer terms and shares the home's facts and tour.
CREATE FUNCTION public.listing_create_from_property(
  p_session_token text, p_property_id uuid, p_transaction_type text, p_title text, p_list_price numeric,
  p_confirm_available boolean DEFAULT false
)
RETURNS TABLE (listing_id uuid, slug text, revision integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account uuid := public.session__actor(p_session_token, true);
  v_role    text;
  v_home    public.properties%ROWTYPE;
  v_title   text := trim(p_title);
  v_now     timestamptz := date_trunc('milliseconds', clock_timestamp());
  v_id      uuid := gen_random_uuid();
  v_beds    text;
  v_place   text;
  v_type    text;
  v_slug    text;
  v_price   jsonb;
BEGIN
  PERFORM public.property__lock(p_property_id);
  SELECT r.role INTO v_role FROM public.property__role(v_account, p_property_id) r;
  IF (v_role IN ('property_owner', 'authorized_agent')) IS NOT TRUE THEN PERFORM public.rpc__not_found(); END IF;
  SELECT * INTO STRICT v_home FROM public.properties p WHERE p.id = p_property_id;

  IF p_transaction_type IS NULL OR p_transaction_type NOT IN ('lease', 'sale') THEN PERFORM public.rpc__reject('invalid_transaction_type'); END IF;
  IF v_title IS NULL OR length(v_title) NOT BETWEEN 1 AND 200 OR public.text__unsafe(v_title) OR public.text__has_contact(v_title)
     OR (v_home.unit_precision <> 'exact' AND public.property__names_unit(p_property_id, v_title, false)) THEN
    PERFORM public.rpc__reject('invalid_title');
  END IF;
  IF p_list_price IS NULL OR p_list_price <> trunc(p_list_price) OR p_list_price NOT BETWEEN 1 AND 1000000000000 THEN
    PERFORM public.rpc__reject('invalid_money_vnd');
  END IF;
  IF v_home.status <> 'active' OR v_home.availability_hold = 'sold'
     OR (v_home.availability_hold = 'rented' AND p_transaction_type = 'lease'
         AND NOT (v_role = 'property_owner' AND COALESCE(p_confirm_available, false))) THEN
    PERFORM public.rpc__conflict('property_closed');
  END IF;
  PERFORM 1 FROM public.listings l
    WHERE l.property_id = p_property_id AND l.ownership_epoch = v_home.ownership_epoch AND l.lister_account_id = v_account
      AND l.transaction_type = p_transaction_type AND l.lifecycle IN ('draft', 'active', 'under_offer', 'paused');
  IF FOUND THEN PERFORM public.rpc__conflict('offer_already_exists'); END IF;
  IF v_home.availability_hold = 'rented' AND p_transaction_type = 'lease' THEN
    UPDATE public.properties p SET availability_hold = NULL, updated_at = v_now WHERE p.id = p_property_id;
  END IF;

  -- The slug says what the generator in lib/listings/slug.ts would say. The place is taken
  -- from an existing generated slug of this home, which has passed the privacy check.
  v_type := CASE v_home.property_sub_type WHEN 'Apartment' THEN 'can-ho' WHEN 'Condominium' THEN 'can-ho'
              WHEN 'Townhouse' THEN 'nha-pho' WHEN 'SingleFamilyResidence' THEN 'nha-rieng' ELSE 'nha' END;
  SELECT '-' || (f.value #>> '{}') || 'pn' INTO v_beds FROM public.property_facts f
   WHERE f.property_id = p_property_id AND f.field_key = 'bedrooms_total' AND f.superseded_at IS NULL
     AND f.state = 'confirmed' AND (f.value #>> '{}') ~ '^[1-9][0-9]?$';
  IF v_home.unit_precision <> 'hidden' THEN
    SELECT '-' || (public.slug__parts(l.slug))[3] INTO v_place FROM public.listings l
     WHERE l.property_id = p_property_id AND (public.slug__parts(l.slug))[3] IS NOT NULL ORDER BY l.created_at DESC LIMIT 1;
  END IF;
  FOR i IN 1..20 LOOP
    v_slug := concat(v_type, v_beds, v_place, '-', public.short_id__generate());
    EXIT WHEN public.slug__parts(v_slug) IS NOT NULL AND NOT public.property__names_unit(p_property_id, v_slug, true);
    IF i = 10 THEN v_beds := NULL; v_place := NULL; END IF;   -- the decoration itself says too much
    IF i = 20 THEN RAISE EXCEPTION 'could not generate a slug'; END IF;
  END LOOP;

  INSERT INTO public.listings (id, property_id, slug, owner_account_id, lister_account_id, site_id, lifecycle, visibility, title,
                               property_type, property_sub_type, unit_precision, plan_status, plan_source, current_bundle_id,
                               org_id, latitude, longitude)
  SELECT v_id, p_property_id, v_slug, v_account, v_account, COALESCE(s.legacy_site_key, s.slug), 'draft', 'private', v_title,
         CASE p_transaction_type WHEN 'lease' THEN 'ResidentialLease' ELSE 'Residential' END,
         v_home.property_sub_type, v_home.unit_precision, v_home.plan_status, v_home.plan_source, v_home.current_bundle_id,
         v_home.org_id, x.latitude, x.longitude
    FROM public.sites s
    LEFT JOIN LATERAL (SELECT l.latitude, l.longitude FROM public.listings l
                        WHERE l.property_id = p_property_id AND l.latitude IS NOT NULL ORDER BY l.created_at LIMIT 1) x ON true
   WHERE s.id = v_home.site_id;
  PERFORM public.listing__mirror_home(v_id);

  -- Its own terms start out unknown, apart from the two the caller has stated.
  v_price := jsonb_build_object('state', 'confirmed', 'value', p_list_price::bigint, 'provenance', 'owner_intake',
    'confirmed_at', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 'currency', 'VND',
    'frequency', CASE p_transaction_type WHEN 'sale' THEN 'OneTime' ELSE 'Monthly' END,
    'display', jsonb_build_object(
      'vi', public.vnd__format(p_list_price, 'vi') || CASE p_transaction_type WHEN 'lease' THEN '/tháng' ELSE '' END,
      'en', public.vnd__format(p_list_price, 'en') || CASE p_transaction_type WHEN 'lease' THEN '/month' ELSE '' END));
  PERFORM public.fact__apply(v_id, f.key, CASE f.key
            WHEN 'list_price' THEN v_price
            WHEN 'property_type' THEN jsonb_build_object('state', 'confirmed', 'provenance', 'owner_intake', 'value',
              CASE p_transaction_type WHEN 'lease' THEN 'ResidentialLease' ELSE 'Residential' END)
            ELSE '{"state": "unknown"}' END, v_account, v_now)
     FROM (SELECT f.key FROM public.listing_fields f
            WHERE f.scope = 'listing' AND p_transaction_type = ANY (f.applies_to) ORDER BY f.key) f;
  PERFORM public.audit__write('account:' || v_account, 'listing.create', 'listing', v_id,
    jsonb_build_object('property_id', p_property_id, 'transaction_type', p_transaction_type));
  RETURN QUERY SELECT l.id, l.slug, l.revision FROM public.listings l WHERE l.id = v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. The private address, and members
-- ---------------------------------------------------------------------------

-- Owners, and members whose grant says so. Intake notes are never returned.
CREATE FUNCTION public.property_get_private(p_session_token text, p_property_id uuid)
RETURNS TABLE (property_id uuid, unit_number text, unparsed_address text, stack text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_account uuid := public.session__actor(p_session_token, true);
BEGIN
  PERFORM 1 FROM public.property__role(v_account, p_property_id) r WHERE r.role = 'property_owner' OR r.private_access;
  IF NOT FOUND THEN
    PERFORM 1 FROM public.listing_grants_current_v g JOIN public.listings l ON l.id = g.listing_id
      WHERE l.property_id = p_property_id AND g.account_id = v_account AND g.private_access;
    IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
  END IF;
  PERFORM public.audit__write('account:' || v_account, 'property.private_viewed', 'property', p_property_id, NULL);
  RETURN QUERY SELECT p.id, s.unit_number, s.unparsed_address, s.stack
    FROM public.properties p LEFT JOIN public.property_private s ON s.property_id = p.id WHERE p.id = p_property_id;
END;
$$;

-- Everybody with access to a home, for its owner: the grant IDs that can be revoked.
-- Delegates of a lister are shown as grants on that offer, without their name.
CREATE FUNCTION public.property_list_members(p_session_token text, p_property_id uuid)
RETURNS TABLE (grant_id uuid, listing_id uuid, role text, status text, verification text, private_access boolean,
               display_name text, is_me boolean, granted_at timestamptz, expires_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_account uuid := public.session__actor(p_session_token, false);
BEGIN
  PERFORM 1 FROM public.property__role(v_account, p_property_id) r WHERE r.role = 'property_owner';
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
  RETURN QUERY
  SELECT m.grant_id, NULL::uuid, m.role, m.status, m.verification, m.private_access, a.display_name,
         m.account_id IS NOT DISTINCT FROM v_account, m.granted_at, m.expires_at
    FROM public.property_members m
    JOIN public.properties p ON p.id = m.property_id AND p.ownership_epoch = m.ownership_epoch
    LEFT JOIN public.accounts a ON a.id = m.account_id
   WHERE m.property_id = p_property_id AND m.status <> 'revoked'
  UNION ALL
  SELECT m.grant_id, m.listing_id, m.role, m.status, 'self_declared', m.private_access, NULL,
         m.account_id IS NOT DISTINCT FROM v_account, m.granted_at, m.expires_at
    FROM public.listing_members m
    JOIN public.property_members g ON g.grant_id = m.parent_grant_id AND g.property_id = p_property_id
    JOIN public.properties p ON p.id = g.property_id AND p.ownership_epoch = g.ownership_epoch
   WHERE m.status <> 'revoked'
   ORDER BY 9, 1;
END;
$$;

-- Loss of authority takes an account's offers on the home off the market. Getting it back
-- does not put them back.
CREATE FUNCTION public.lister__pause_offers(p_property_id uuid, p_account_id uuid, p_now timestamptz)
RETURNS void
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE public.listings l SET lifecycle = 'paused', modification_timestamp = p_now
   WHERE l.property_id = p_property_id AND l.lister_account_id = p_account_id AND l.lifecycle IN ('active', 'under_offer')
$$;

-- An invitation for one verified address: p_property_id by an owner, or p_listing_id by its
-- lister. The secret is returned once and only its hash is stored; the caller delivers it.
CREATE FUNCTION public.property_member_invite(
  p_session_token text, p_property_id uuid, p_listing_id uuid, p_role text, p_recipient_email text,
  p_private_access boolean DEFAULT false, p_expires_at timestamptz DEFAULT NULL
)
RETURNS TABLE (grant_id uuid, invite_token text, invite_expires_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account   uuid := public.session__actor(p_session_token, true);
  v_property  uuid;
  v_parent    uuid;
  v_owner     boolean;
  v_epoch     integer;
  v_email     text := lower(trim(p_recipient_email));
  v_token     text := encode(sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())), 'hex');
  v_until     timestamptz := now() + interval '7 days';
BEGIN
  IF num_nonnulls(p_property_id, p_listing_id) <> 1 THEN PERFORM public.rpc__reject('invalid_scope'); END IF;
  v_property := public.property_lock(p_property_id, p_listing_id);
  IF p_listing_id IS NULL THEN
    SELECT r.grant_id, true INTO v_parent, v_owner FROM public.property__role(v_account, v_property) r WHERE r.role = 'property_owner';
  ELSE
    SELECT r.lister_grant_id, r.is_owner INTO v_parent, v_owner FROM public.listing__roles(v_account, p_listing_id) r WHERE r.is_lister;
  END IF;
  IF v_parent IS NULL THEN PERFORM public.rpc__not_found(); END IF;

  IF p_role IS NULL OR p_role NOT IN ('authorized_agent', 'viewer') THEN PERFORM public.rpc__reject('invalid_role'); END IF;
  IF v_email IS NULL OR length(v_email) > 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN PERFORM public.rpc__reject('invalid_recipient'); END IF;
  IF p_expires_at <= now() THEN PERFORM public.rpc__reject('invalid_expiry'); END IF;
  -- Showing somebody the address is the owner's decision alone.
  IF COALESCE(p_private_access, false) AND NOT v_owner THEN PERFORM public.rpc__reject('property_owner_required'); END IF;
  PERFORM 1 FROM public.accounts a JOIN public.ba_user u ON u.id = a.auth_user_id
    WHERE a.id = v_account AND (lower(u.email::text) = v_email OR lower(a.email::text) = v_email);
  IF FOUND THEN PERFORM public.rpc__reject('self_invite'); END IF;

  IF p_listing_id IS NULL THEN
    SELECT p.ownership_epoch INTO STRICT v_epoch FROM public.properties p WHERE p.id = v_property;
    INSERT INTO public.property_members AS m (property_id, role, status, ownership_epoch, parent_grant_id, private_access, origin,
                                              granted_by, expires_at, invite_token_hash, recipient_hash, invite_expires_at)
    VALUES (v_property, p_role, 'invited', v_epoch, v_parent, COALESCE(p_private_access, false), 'invitation', v_account,
            p_expires_at, sha256(convert_to(v_token, 'UTF8')), sha256(convert_to(v_email, 'UTF8')), v_until)
    RETURNING m.grant_id INTO grant_id;
  ELSE
    INSERT INTO public.listing_members AS m (listing_id, role, status, parent_grant_id, private_access,
                                             granted_by, expires_at, invite_token_hash, recipient_hash, invite_expires_at)
    VALUES (p_listing_id, p_role, 'invited', v_parent, COALESCE(p_private_access, false), v_account,
            p_expires_at, sha256(convert_to(v_token, 'UTF8')), sha256(convert_to(v_email, 'UTF8')), v_until)
    RETURNING m.grant_id INTO grant_id;
  END IF;
  PERFORM public.audit__write('account:' || v_account, 'member.invite', 'grant', grant_id,
    jsonb_build_object('property_id', v_property, 'listing_id', p_listing_id, 'role', p_role, 'private_access', COALESCE(p_private_access, false)));
  invite_token := v_token;
  invite_expires_at := v_until;
  RETURN NEXT;
END;
$$;

-- Accepting needs the secret and the invited address, verified, on the caller's own
-- account. The person who invited must still hold the authority they invited with.
CREATE FUNCTION public.property_member_accept(p_session_token text, p_invite_token text)
RETURNS TABLE (grant_id uuid, property_id uuid, listing_id uuid, role text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account  uuid := public.session__actor(p_session_token, true);
  v_hash     bytea := sha256(convert_to(COALESCE(p_invite_token, ''), 'UTF8'));
  v_email    bytea;
  v_property uuid;
  v_listing  uuid;
  v_grant    uuid;
  v_new_role text;
  v_have     record;
  v_now      timestamptz := clock_timestamp();
BEGIN
  SELECT i.property_id, i.listing_id INTO v_property, v_listing FROM (
    SELECT m.property_id, NULL::uuid AS listing_id FROM public.property_members m WHERE m.invite_token_hash = v_hash
    UNION ALL
    SELECT l.property_id, l.id FROM public.listing_members m JOIN public.listings l ON l.id = m.listing_id WHERE m.invite_token_hash = v_hash) i;
  PERFORM public.property__lock(v_property);
  SELECT sha256(convert_to(lower(u.email::text), 'UTF8')) INTO v_email
    FROM public.accounts a JOIN public.ba_user u ON u.id = a.auth_user_id AND u.email_verified WHERE a.id = v_account;

  IF v_listing IS NULL THEN
    SELECT m.grant_id, m.role INTO v_grant, v_new_role
      FROM public.property_members m JOIN public.properties p ON p.id = m.property_id AND p.ownership_epoch = m.ownership_epoch
      JOIN public.property_grants_current_v o ON o.grant_id = m.parent_grant_id AND o.role = 'property_owner'
     WHERE m.invite_token_hash = v_hash AND m.status = 'invited' AND m.recipient_hash = v_email
       AND m.invite_expires_at > v_now AND (m.expires_at IS NULL OR m.expires_at > v_now) AND m.granted_by <> v_account;
    IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
    SELECT r.role INTO v_have FROM public.property__role(v_account, v_property) r;
    IF FOUND AND NOT (v_have.role = 'viewer' AND v_new_role = 'authorized_agent') THEN PERFORM public.rpc__conflict('already_member'); END IF;
    UPDATE public.property_members m SET status = 'revoked', revoked_at = v_now
     WHERE m.property_id = v_property AND m.account_id = v_account AND m.status = 'active' AND m.role <> 'property_owner';
    PERFORM public.lister__pause_offers(v_property, v_account, v_now);
    UPDATE public.property_members m
       SET status = 'active', account_id = v_account, granted_at = v_now,
           invite_token_hash = NULL, recipient_hash = NULL, invite_expires_at = NULL
     WHERE m.grant_id = v_grant;
  ELSE
    SELECT m.grant_id, m.role INTO v_grant, v_new_role
      FROM public.listing_members m
      JOIN public.listing_authority_v v ON v.listing_id = m.listing_id AND v.lister_grant_id = m.parent_grant_id
     WHERE m.invite_token_hash = v_hash AND m.status = 'invited' AND m.recipient_hash = v_email
       AND m.invite_expires_at > v_now AND (m.expires_at IS NULL OR m.expires_at > v_now) AND m.granted_by <> v_account;
    IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
    SELECT g.role INTO v_have FROM public.listing_grants_current_v g WHERE g.listing_id = v_listing AND g.account_id = v_account;
    IF FOUND AND NOT (v_have.role = 'viewer' AND v_new_role = 'authorized_agent') THEN PERFORM public.rpc__conflict('already_member'); END IF;
    UPDATE public.listing_members m SET status = 'revoked', revoked_at = v_now
     WHERE m.listing_id = v_listing AND m.account_id = v_account AND m.status = 'active';
    UPDATE public.listing_members m
       SET status = 'active', account_id = v_account, granted_at = v_now,
           invite_token_hash = NULL, recipient_hash = NULL, invite_expires_at = NULL
     WHERE m.grant_id = v_grant;
  END IF;
  PERFORM public.audit__write('account:' || v_account, 'member.accept', 'grant', v_grant, NULL);
  RETURN QUERY SELECT v_grant, v_property, v_listing, v_new_role;
END;
$$;

-- End one grant and everything that hangs from it, and pause the offers that lose their
-- lister. The caller holds the home's lock.
CREATE FUNCTION public.member__revoke(p_property_id uuid, p_grant_id uuid, p_actor text, p_reason text, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_grants uuid[];
BEGIN
  SELECT array_agg(m.grant_id ORDER BY m.grant_id) INTO v_grants FROM public.property_members m
   WHERE (m.grant_id = p_grant_id OR m.parent_grant_id = p_grant_id) AND m.status <> 'revoked';
  UPDATE public.listing_members m
     SET status = 'revoked', revoked_at = p_now, invite_token_hash = NULL, recipient_hash = NULL, invite_expires_at = NULL
   WHERE (m.grant_id = p_grant_id OR m.parent_grant_id = ANY (v_grants)) AND m.status <> 'revoked';
  UPDATE public.property_members m
     SET status = 'revoked', revoked_at = p_now, invite_token_hash = NULL, recipient_hash = NULL, invite_expires_at = NULL
   WHERE m.grant_id = ANY (v_grants);
  PERFORM public.lister__pause_offers(p_property_id, m.account_id, p_now)
     FROM public.property_members m WHERE m.grant_id = ANY (v_grants) AND m.account_id IS NOT NULL;
  PERFORM public.audit__write(p_actor, 'member.revoke', 'grant', p_grant_id,
    jsonb_strip_nulls(jsonb_build_object('property_id', p_property_id, 'reason', p_reason)));
END;
$$;

-- An owner ends any delegated grant on the home; a lister ends grants on their own offer.
-- Nobody ends an owner's grant here: that is an operator's decision.
CREATE FUNCTION public.property_member_revoke(p_session_token text, p_grant_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account  uuid := public.session__actor(p_session_token, true);
  v_property uuid;
  v_listing  uuid;
BEGIN
  SELECT i.property_id, i.listing_id INTO v_property, v_listing FROM (
    SELECT m.property_id, NULL::uuid AS listing_id FROM public.property_members m WHERE m.grant_id = p_grant_id
    UNION ALL
    SELECT l.property_id, l.id FROM public.listing_members m JOIN public.listings l ON l.id = m.listing_id WHERE m.grant_id = p_grant_id) i;
  PERFORM public.property__lock(v_property);
  PERFORM 1
    FROM public.properties p
   WHERE p.id = v_property
     AND (EXISTS (SELECT 1 FROM public.property__role(v_account, p.id) r WHERE r.role = 'property_owner')
          OR EXISTS (SELECT 1 FROM public.listing__roles(v_account, v_listing) r WHERE r.is_lister))
     AND (EXISTS (SELECT 1 FROM public.property_members m WHERE m.grant_id = p_grant_id AND m.status <> 'revoked'
                     AND m.role <> 'property_owner' AND m.ownership_epoch = p.ownership_epoch)
          OR EXISTS (SELECT 1 FROM public.listing_members m JOIN public.listings l ON l.id = m.listing_id
                      WHERE m.grant_id = p_grant_id AND m.status <> 'revoked' AND l.ownership_epoch = p.ownership_epoch));
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
  PERFORM public.member__revoke(v_property, p_grant_id, 'account:' || v_account, NULL, clock_timestamp());
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Operator commands (mirasa_ops): what no member may do. Always audited.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.ops__require(p_actor text, p_reason text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM public.entitlement__require_read_committed();
  IF COALESCE(trim(p_actor), '') = '' OR COALESCE(trim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'ops: actor and reason are required' USING ERRCODE = '22023';
  END IF;
END;
$$;

-- Say who owns a home that 017 could not decide about, or add a co-owner. The account keeps
-- its offers; an agent grant it held is replaced.
CREATE FUNCTION public.property_owner_confirm(p_property_id uuid, p_account_id uuid, p_actor text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now   timestamptz := clock_timestamp();
  v_epoch integer;
  v_id    uuid;
BEGIN
  PERFORM public.ops__require(p_actor, p_reason);
  PERFORM 1 FROM public.accounts a WHERE a.id = p_account_id AND a.status = 'verified' FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ops: the account is not verified' USING ERRCODE = '22023'; END IF;
  PERFORM public.property__lock(p_property_id);
  SELECT p.ownership_epoch INTO v_epoch FROM public.properties p WHERE p.id = p_property_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'ops: property not found' USING ERRCODE = '22023'; END IF;
  SELECT m.grant_id INTO v_id FROM public.property_members m
   WHERE m.property_id = p_property_id AND m.account_id = p_account_id AND m.ownership_epoch = v_epoch
     AND m.status = 'active' AND m.role = 'property_owner';
  IF FOUND THEN RETURN v_id; END IF;
  UPDATE public.listing_members m SET status = 'revoked', revoked_at = v_now, invite_token_hash = NULL, recipient_hash = NULL, invite_expires_at = NULL
    FROM public.property_members g
   WHERE m.parent_grant_id = g.grant_id AND g.property_id = p_property_id AND g.account_id = p_account_id AND m.status <> 'revoked';
  UPDATE public.property_members m SET status = 'revoked', revoked_at = v_now
   WHERE m.property_id = p_property_id AND m.account_id = p_account_id AND m.status = 'active';
  INSERT INTO public.property_members (property_id, account_id, role, status, ownership_epoch, origin)
  VALUES (p_property_id, p_account_id, 'property_owner', 'active', v_epoch, 'operator') RETURNING grant_id INTO v_id;
  PERFORM public.audit__write(p_actor, 'ops.property.owner_confirm', 'property', p_property_id,
    jsonb_build_object('account_id', p_account_id, 'grant_id', v_id, 'reason', p_reason));
  RETURN v_id;
END;
$$;

-- Handover. Every offer, grant and invitation of the old epoch ends. The new owner starts
-- self-declared and needs a new tour publication before the home can be offered again.
CREATE FUNCTION public.property_transfer(
  p_property_id uuid, p_new_owner uuid, p_expected_epoch integer, p_actor text, p_reason text
)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now   timestamptz := clock_timestamp();
  v_epoch integer;
BEGIN
  PERFORM public.ops__require(p_actor, p_reason);
  PERFORM 1 FROM public.accounts a WHERE a.id = p_new_owner AND a.status = 'verified' FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ops: the account is not verified' USING ERRCODE = '22023'; END IF;
  PERFORM public.property__lock(p_property_id);
  SELECT p.ownership_epoch INTO v_epoch FROM public.properties p WHERE p.id = p_property_id AND p.status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'ops: property not found' USING ERRCODE = '22023'; END IF;
  IF v_epoch IS DISTINCT FROM p_expected_epoch THEN PERFORM public.rpc__conflict('property_changed'); END IF;

  UPDATE public.listings l SET lifecycle = 'archived', modification_timestamp = v_now
   WHERE l.property_id = p_property_id AND l.lifecycle NOT IN ('rented', 'sold', 'expired', 'archived');
  UPDATE public.listing_members m SET status = 'revoked', revoked_at = v_now, invite_token_hash = NULL, recipient_hash = NULL, invite_expires_at = NULL
    FROM public.listings l WHERE l.id = m.listing_id AND l.property_id = p_property_id AND m.status <> 'revoked';
  UPDATE public.property_members m SET status = 'revoked', revoked_at = v_now, invite_token_hash = NULL, recipient_hash = NULL, invite_expires_at = NULL
   WHERE m.property_id = p_property_id AND m.status <> 'revoked';
  UPDATE public.tour_bundle_promotions t SET status = 'cancelled', updated_at = v_now
   WHERE t.property_id = p_property_id AND t.status = 'pending';
  UPDATE public.properties p
     SET ownership_epoch = v_epoch + 1, availability_hold = NULL, current_bundle_id = NULL, org_id = NULL, updated_at = v_now
   WHERE p.id = p_property_id;
  INSERT INTO public.property_members (property_id, account_id, role, status, ownership_epoch, origin)
  VALUES (p_property_id, p_new_owner, 'property_owner', 'active', v_epoch + 1, 'operator');
  PERFORM public.audit__write(p_actor, 'ops.property.transfer', 'property', p_property_id,
    jsonb_build_object('new_owner', p_new_owner, 'epoch', v_epoch + 1, 'reason', p_reason));
  RETURN v_epoch + 1;
END;
$$;

CREATE FUNCTION public.ops_listing_transition(
  p_listing_id uuid, p_to text, p_expected_revision integer, p_confirm boolean, p_actor text, p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM public.ops__require(p_actor, p_reason);
  PERFORM public.property_lock(NULL, p_listing_id);
  PERFORM 1 FROM public.listings l JOIN public.properties p ON p.id = l.property_id AND p.ownership_epoch = l.ownership_epoch
    WHERE l.id = p_listing_id;
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
  RETURN public.listing__transition(p_listing_id, p_to, p_expected_revision, p_confirm, true, false, true, p_actor, clock_timestamp());
END;
$$;

CREATE FUNCTION public.ops_listing_set_visibility(
  p_listing_id uuid, p_visibility text, p_expected_revision integer, p_actor text, p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM public.ops__require(p_actor, p_reason);
  PERFORM public.property_lock(NULL, p_listing_id);
  PERFORM 1 FROM public.listings l WHERE l.id = p_listing_id;
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
  RETURN public.listing__set_visibility(p_listing_id, p_visibility, p_expected_revision, true, true, p_actor, clock_timestamp());
END;
$$;

-- Any grant, an owner's included. The last owner cannot be removed (017).
CREATE FUNCTION public.ops_member_revoke(p_grant_id uuid, p_actor text, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_property uuid;
BEGIN
  PERFORM public.ops__require(p_actor, p_reason);
  SELECT i.property_id INTO v_property FROM (
    SELECT m.property_id FROM public.property_members m WHERE m.grant_id = p_grant_id AND m.status <> 'revoked'
    UNION ALL
    SELECT l.property_id FROM public.listing_members m JOIN public.listings l ON l.id = m.listing_id
     WHERE m.grant_id = p_grant_id AND m.status <> 'revoked') i;
  IF NOT FOUND THEN PERFORM public.rpc__not_found(); END IF;
  PERFORM public.property__lock(v_property);
  PERFORM public.member__revoke(v_property, p_grant_id, p_actor, p_reason, clock_timestamp());
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Privileges, and proof of the result
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_fn regprocedure;
BEGIN
  -- Everything created or replaced here starts closed, for PUBLIC and every runtime role.
  FOR v_fn IN
    SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND (p.proname LIKE '%\_\_%' OR p.proname IN (
         'account_get_self', 'account_list_identities', 'account_list_properties', 'account_list_listings',
         'account_list_leads', 'account_get_lead', 'account_list_questions', 'owner_question_by_link',
         'owner_answer_question', 'listing_transition', 'listing_release_hold', 'listing_set_visibility',
         'listing_create_from_property', 'property_get_private', 'property_list_members', 'property_member_invite',
         'property_member_accept', 'property_member_revoke', 'property_owner_confirm', 'property_transfer',
         'ops_listing_transition', 'ops_listing_set_visibility', 'ops_member_revoke', 'notify_listing_owner',
         'lock_question_listing'))
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops', v_fn);
  END LOOP;
END;
$$;

GRANT EXECUTE ON FUNCTION
  public.account_get_self(text),
  public.account_list_identities(text),
  public.account_list_properties(text),
  public.account_list_listings(text),
  public.account_list_leads(text, integer),
  public.account_get_lead(text, uuid),
  public.account_list_questions(text, uuid),
  public.owner_question_by_link(text, text),
  public.owner_answer_question(text, uuid, text, text, integer, text, text, jsonb, text, text, text, text, uuid, text),
  public.listing_transition(text, uuid, text, integer, boolean),
  public.listing_release_hold(text, uuid, integer),
  public.listing_set_visibility(text, uuid, text, integer),
  public.listing_create_from_property(text, uuid, text, text, numeric, boolean),
  public.property_get_private(text, uuid),
  public.property_list_members(text, uuid),
  public.property_member_invite(text, uuid, uuid, text, text, boolean, timestamptz),
  public.property_member_accept(text, text),
  public.property_member_revoke(text, uuid)
TO mirasa_app;

GRANT EXECUTE ON FUNCTION
  public.property_owner_confirm(uuid, uuid, text, text),
  public.property_transfer(uuid, uuid, integer, text, text),
  public.ops_listing_transition(uuid, text, integer, boolean, text, text),
  public.ops_listing_set_visibility(uuid, text, integer, text, text),
  public.ops_member_revoke(uuid, text, text)
TO mirasa_ops;

-- owner_answer_question replaces these direct writes (010, 015). The delivery worker still
-- inserts and reads links.
REVOKE UPDATE ON public.listing_questions, public.question_askers, public.question_reply_tokens FROM mirasa_ops;
REVOKE INSERT ON public.listing_faq FROM mirasa_ops;

DO $$
DECLARE
  v_role  text;
  v_table text;
  v_leak  text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_app', 'mirasa_auth'] LOOP
    FOREACH v_table IN ARRAY ARRAY['leads', 'listing_questions', 'question_askers', 'question_reply_tokens', 'listings',
      'listing_private', 'listing_facts', 'listing_dossiers', 'properties', 'property_private', 'property_facts',
      'property_members', 'listing_members', 'organizations', 'organization_members', 'verification_requests',
      'question_answer_requests', 'account_identities_v'] LOOP
      IF has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT, INSERT, UPDATE, REFERENCES')
         OR has_table_privilege(v_role, 'public.' || v_table, 'DELETE, TRUNCATE, TRIGGER') THEN
        RAISE EXCEPTION '018: % has a privilege on %', v_role, v_table;
      END IF;
    END LOOP;
    -- No helper, no operator command and no superseded function that trusts an account ID.
    SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_leak FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace AND has_function_privilege(v_role, p.oid, 'EXECUTE')
       AND (p.proname LIKE '%\_\_%' OR p.proname LIKE 'ops\_%' OR p.proname LIKE 'auth\_session\_%'
            OR p.proname IN ('property_owner_confirm', 'property_transfer', 'property_lock', 'property_compile_state', 'fact_record',
              'listing_dossier_commit', 'listing_unpublish', 'property_withdraw', 'listing_rotate_slug', 'notify_listing_owner',
              'lock_question_listing', 'account_list_owned_listings', 'account_list_recent_leads'));
    IF v_leak IS NOT NULL THEN RAISE EXCEPTION '018: % can execute %', v_role, v_leak; END IF;
  END LOOP;
  -- The operator role acts through its own commands, never as a member.
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_leak FROM pg_catalog.pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace AND has_function_privilege('mirasa_ops', p.oid, 'EXECUTE')
     AND (p.proname LIKE '%\_\_%' OR (p.prosecdef AND 'p_session_token' = ANY (p.proargnames)));
  IF v_leak IS NOT NULL THEN RAISE EXCEPTION '018: mirasa_ops can execute %', v_leak; END IF;
END;
$$;
