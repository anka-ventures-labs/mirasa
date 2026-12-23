-- 003_pr1_roles_grants.sql
-- PR1 Slice A0: Least-privilege database roles and grants (§3.1, §8.1).
-- Establishes clean separation between:
--   mirasa_owner   (NOLOGIN object owner; assumed by mirasa_migrate)
--   mirasa_migrate (migration runner role; member of mirasa_owner)
--   mirasa_auth    (Better Auth adapter + pending account bootstrap only)
--   mirasa_app     (public read projections + scoped lead/question/consent/rate-limit)
--   mirasa_ops     (private ops + timers; scoped reads, ops token auth, append-only audit)

-- ---------------------------------------------------------------------------
-- 1. Ensure roles exist when migration runs with CREATEROLE privilege
--    (on ASUS, bootstrap-pg17.sh also provisions login passwords separately).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY[
    'mirasa_owner',
    'mirasa_migrate',
    'mirasa_auth',
    'mirasa_app',
    'mirasa_ops'
  ]
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      BEGIN
        EXECUTE format('CREATE ROLE %I NOLOGIN', v_role);
      EXCEPTION
        WHEN insufficient_privilege THEN
          RAISE NOTICE 'Skipping CREATE ROLE % (insufficient privilege; expected pre-provisioned by bootstrap).', v_role;
      END;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_owner')
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_migrate') THEN
    BEGIN
      GRANT mirasa_owner TO mirasa_migrate;
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipping GRANT mirasa_owner TO mirasa_migrate (insufficient privilege).';
    END;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Lock down schema public and revoke all PUBLIC defaults & privileges (§3.1)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  BEGIN
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  EXCEPTION
    WHEN insufficient_privilege THEN
      RAISE NOTICE 'Skipping REVOKE CREATE ON SCHEMA public (already restricted or not schema owner).';
  END;
END;
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC;

-- Revoke prior broad grants from runtime roles so re-grants below are minimal & explicit.
DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_auth', 'mirasa_app', 'mirasa_ops']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', v_role);
      EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', v_role);
    END IF;
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. mirasa_auth: CRUD on ba_* + scoped pending account bootstrap ONLY (§3.1)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_auth') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.ba_user,
      public.ba_session,
      public.ba_account,
      public.ba_verification,
      public.ba_rate_limit
    TO mirasa_auth;

    GRANT EXECUTE ON FUNCTION public.auth_bootstrap_pending_account(
      text, text, text, text, text, bytea, bytea
    ) TO mirasa_auth;

    GRANT EXECUTE ON FUNCTION public.rate_limit_hit(
      text, bytea, integer, integer
    ) TO mirasa_auth;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. mirasa_app: public projections + scoped writes ONLY (§3.1)
--    Explicitly NO access to listing_private, ops_tokens, audit_events, ba_*,
--    and NO writes on app_config, accounts, identity_claims, listings,
--    listing_facts, listing_dossiers, tour_bundles, listing_media, or outbox.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_app') THEN
    -- Read-only public & reference tables/views
    GRANT SELECT ON
      public.public_listings_view,
      public.listing_fields,
      public.listing_media,
      public.listing_faq,
      public.tour_bundles,
      public.app_config,
      public.accounts
    TO mirasa_app;

    -- Scoped PR1 public write tables (leads, questions, askers, consent receipts)
    GRANT SELECT, INSERT ON
      public.leads,
      public.listing_questions,
      public.question_askers,
      public.consent_receipts,
      public.consent_withdrawal_effects
    TO mirasa_app;

    GRANT USAGE, SELECT ON SEQUENCE
      public.consent_receipts_seq_seq,
      public.consent_withdrawal_effects_id_seq
    TO mirasa_app;

    -- Atomic rate limiter
    GRANT EXECUTE ON FUNCTION public.rate_limit_hit(
      text, bytea, integer, integer
    ) TO mirasa_app;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. mirasa_ops: private ops & timers (§3.1, §7.4)
--    Scoped reads, append-only audit_events insert, ops_authenticate_token().
--    NO write access to app_config or ops_tokens; NO access to ba_*;
--    NO inheritance of mirasa_app or mirasa_auth.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_ops') THEN
    GRANT SELECT ON
      public.accounts,
      public.identity_claims,
      public.app_config,
      public.listings,
      public.listing_private,
      public.listing_fields,
      public.listing_facts,
      public.tour_bundles,
      public.listing_media,
      public.listing_faq,
      public.listing_dossiers,
      public.public_listings_view,
      public.leads,
      public.listing_questions,
      public.question_askers,
      public.notification_outbox,
      public.audit_events
    TO mirasa_ops;

    -- Append-only audit log
    GRANT INSERT ON public.audit_events TO mirasa_ops;
    GRANT USAGE, SELECT ON SEQUENCE public.audit_events_id_seq TO mirasa_ops;

    -- Scoped SECURITY DEFINER ops token authenticator & rate limiter
    GRANT EXECUTE ON FUNCTION public.ops_authenticate_token(bytea) TO mirasa_ops;
    GRANT EXECUTE ON FUNCTION public.rate_limit_hit(
      text, bytea, integer, integer
    ) TO mirasa_ops;
  END IF;
END;
$$;
