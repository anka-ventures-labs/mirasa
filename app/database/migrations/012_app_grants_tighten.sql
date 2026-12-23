-- 012_app_grants_tighten.sql
-- Slice E0: grant hygiene and coordinated adapter cutover
-- (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §3.5, §6.4, §6.6). Append-only follow-up to
-- 003, 010 and 011.
--
-- Before: mirasa_app could read every lead's and asker's contact details, every
-- account's email, and any account's dashboard by choosing its UUID.
-- After: public writes go through two narrow definer functions, the dashboard is
-- keyed by the caller's Better Auth session token, and the tables are closed.
--
-- DEPLOY: this is a cutover. App builds older than this migration cannot create
-- leads or questions or read the dashboard once it has run, and newer builds need
-- it. Stop the old app process, migrate, start the new one.
--
-- SESSION MODEL (Better Auth 1.7.31, verified against the installed package): the
-- browser cookie is HMAC-signed, `ba_session.token` holds the raw random token.
-- The app verifies the signature through `api.getSession` and passes the resulting
-- `session.token`; a cookie string or an account id is never accepted here.
--
-- ERROR CODES raised to the app:
--   28000 session_invalid         absent, forged, expired or revoked session, or an
--                                 account that is not verified (one message for all)
--   MR002 conversation_not_found  missing, foreign, or for another listing
--   22023 invalid input           static messages only, never the submitted value
--
-- LOCK ORDER: account, session, listing, then question and askers (§3.5 rule 1).

-- ---------------------------------------------------------------------------
-- 1. Session helpers. Private: no runtime role may execute them.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.auth_session_account(p_session_token text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account_id uuid;
BEGIN
  SELECT a.id
    INTO v_account_id
    FROM public.ba_session s
    JOIN public.ba_user u ON u.id = s.user_id
    JOIN public.accounts a ON a.auth_user_id = u.id
   WHERE s.token = p_session_token
     AND s.expires_at > clock_timestamp()
     AND u.email_verified IS TRUE
     AND a.status = 'verified';

  IF v_account_id IS NULL THEN
    RAISE EXCEPTION 'session_invalid' USING ERRCODE = '28000';
  END IF;
  RETURN v_account_id;
END;
$$;

-- For mutations: lock the account and session, then check again, so a sign-out or
-- suspension that commits while we wait is honoured.
CREATE FUNCTION public.auth_session_account_locked(p_session_token text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account_id uuid;
BEGIN
  v_account_id := public.auth_session_account(p_session_token);
  PERFORM 1 FROM public.accounts a WHERE a.id = v_account_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.ba_session s WHERE s.token = p_session_token FOR SHARE;
  IF public.auth_session_account(p_session_token) IS DISTINCT FROM v_account_id THEN
    RAISE EXCEPTION 'session_invalid' USING ERRCODE = '28000';
  END IF;
  RETURN v_account_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. lead_create: the only app-role path into public.leads
--    No row        unknown, unpublished or dossier-less listing
--    created=true  inserted; lead_owner_notice (010) queued the owner email
--    created=false this contact already asked today; lead_id is NULL and nothing
--                  about the earlier lead is returned
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.lead_create(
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

  -- Same eligibility as public_listings_view (002). The lock keeps the listing
  -- published until the owner notice trigger has run.
  SELECT l.id
    INTO v_listing_id
    FROM public.listings l
   WHERE l.slug = p_listing_slug
     AND l.status = 'published'
     AND EXISTS (SELECT 1 FROM public.listing_dossiers d
                  WHERE d.listing_id = l.id AND d.version = l.dossier_version)
   FOR SHARE OF l;
  IF v_listing_id IS NULL THEN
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

-- ---------------------------------------------------------------------------
-- 3. question_create_or_join: the only app-role path into listing_questions and
--    question_askers. Replaces lock_question_listing plus the app-side dedupe read.
--    Returns no row when the listing is unknown or unpublished.
--
--    A session holder updates their own subscription. A visitor UUID proves
--    nothing, so an anonymous call never changes a row that already has an email:
--    a different email for the same UUID becomes its own asker row. The caller
--    therefore cannot overwrite, or detect, somebody else's subscription.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.question_create_or_join(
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

  -- Same lock as lock_question_listing (010): serializes joining and closing.
  SELECT l.id, l.dossier_version
    INTO v_listing_id, v_dossier_version
    FROM public.listings l
   WHERE l.slug = p_listing_slug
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
-- 4. Session-bound dashboard reads. Same rows and columns as 011, but the account
--    comes from the session. E3 extends these two to memberships.
-- ---------------------------------------------------------------------------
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
  open_question_count    bigint
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT * FROM public.account_list_owned_listings(public.auth_session_account(p_session_token))
$$;

CREATE FUNCTION public.account_list_leads(p_session_token text, p_limit integer DEFAULT 20)
RETURNS TABLE (
  id            uuid,
  listing_id    uuid,
  listing_slug  text,
  listing_title text,
  name          text,
  intent        text,
  created_at    timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT * FROM public.account_list_recent_leads(public.auth_session_account(p_session_token), p_limit)
$$;

-- ---------------------------------------------------------------------------
-- 5. Privileges
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  public.auth_session_account(text),
  public.auth_session_account_locked(text),
  public.lead_create(text, text, uuid, text, text, text, text, text, text, text, jsonb, uuid,
                     text, text, bytea, bytea, text),
  public.question_create_or_join(text, text, uuid, uuid, text, text, text, text, text, text, text),
  public.account_list_listings(text),
  public.account_list_leads(text, integer)
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;

GRANT EXECUTE ON FUNCTION
  public.lead_create(text, text, uuid, text, text, text, text, text, text, text, jsonb, uuid,
                     text, text, bytea, bytea, text),
  public.question_create_or_join(text, text, uuid, uuid, text, text, text, text, text, text, text),
  public.account_list_listings(text),
  public.account_list_leads(text, integer)
TO mirasa_app;

-- Superseded entry points. mirasa_ops keeps the two 011 readers.
REVOKE ALL ON FUNCTION
  public.lock_question_listing(text),
  public.account_list_owned_listings(uuid),
  public.account_list_recent_leads(uuid, integer)
FROM mirasa_app;

-- A table-level REVOKE also drops column grants, including those from 010.
REVOKE ALL ON public.leads, public.listing_questions, public.question_askers FROM mirasa_app;

-- Account bootstrap, uploads, intake, turn and Mira stores read only these.
REVOKE ALL ON public.accounts FROM mirasa_app;
GRANT SELECT (id, auth_user_id, status, role, lister_kind, grant_status)
  ON public.accounts TO mirasa_app;

-- ---------------------------------------------------------------------------
-- 6. Check the effective result. The grant audit was made against migrations, not
--    a live ACL dump, so a privilege reaching the app through PUBLIC, a role
--    membership or a manual grant must stop the cutover rather than survive it.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_table text;
  v_leak  text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['public.leads', 'public.listing_questions', 'public.question_askers']
  LOOP
    IF has_any_column_privilege('mirasa_app', v_table, 'SELECT, INSERT, UPDATE, REFERENCES')
       OR has_table_privilege('mirasa_app', v_table, 'DELETE, TRUNCATE, TRIGGER') THEN
      RAISE EXCEPTION '012: mirasa_app still has privileges on %', v_table;
    END IF;
  END LOOP;

  SELECT string_agg(a.attname, ', ')
    INTO v_leak
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.accounts'::regclass
     AND a.attnum > 0
     AND NOT a.attisdropped
     AND a.attname NOT IN ('id', 'auth_user_id', 'status', 'role', 'lister_kind', 'grant_status')
     AND has_column_privilege('mirasa_app', a.attrelid, a.attnum, 'SELECT');
  IF v_leak IS NOT NULL THEN
    RAISE EXCEPTION '012: mirasa_app can still read accounts columns: %', v_leak;
  END IF;

  IF has_function_privilege('mirasa_app', 'public.lock_question_listing(text)', 'EXECUTE')
     OR has_function_privilege('mirasa_app', 'public.account_list_owned_listings(uuid)', 'EXECUTE')
     OR has_function_privilege('mirasa_app', 'public.account_list_recent_leads(uuid, integer)', 'EXECUTE')
     OR has_function_privilege('mirasa_app', 'public.auth_session_account(text)', 'EXECUTE')
     OR has_function_privilege('mirasa_app', 'public.auth_session_account_locked(text)', 'EXECUTE') THEN
    RAISE EXCEPTION '012: mirasa_app can still execute a superseded or private function';
  END IF;

  -- 003 skips this revoke when it lacks the privilege.
  IF has_schema_privilege('mirasa_app', 'public', 'CREATE')
     OR has_schema_privilege('mirasa_auth', 'public', 'CREATE')
     OR has_schema_privilege('mirasa_ops', 'public', 'CREATE') THEN
    RAISE EXCEPTION '012: a runtime role can create objects in schema public';
  END IF;
END;
$$;
