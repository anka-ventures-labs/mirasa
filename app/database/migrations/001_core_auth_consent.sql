-- 001_core_auth_consent.sql
-- PR1 Slice A0: Core accounts, identity claims, app_config, rate limits,
-- audit log, ops tokens, Better Auth (ba_*) tables, and consent receipts.
-- PR2 (entitlements, referrals, turns, LLM budgets) and PR3 (drafts, media_assets,
-- tour_jobs) land in subsequent append-only migrations (§8.1).

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------------------
-- Core accounts & permanent identity claims (§3.1)
-- ---------------------------------------------------------------------------
CREATE TABLE accounts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_user_id       text UNIQUE,
  role               text NOT NULL DEFAULT 'lister'
                     CHECK (role IN ('lister', 'operator', 'admin')),
  lister_kind        text
                     CHECK (lister_kind IN ('owner', 'broker', 'agency')),
  display_name       text,
  email              citext,
  locale             text NOT NULL DEFAULT 'vi'
                     CHECK (locale IN ('vi', 'en')),
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'verified', 'suspended')),
  verified_at        timestamptz,
  verified_via       text
                     CHECK (verified_via IN ('email_otp', 'google')),
  grant_status       text
                     CHECK (grant_status IN ('granted', 'duplicate_identity')),
  signup_ref_code    text,
  signup_ip_hash     bytea,
  signup_device_hash bytea,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX accounts_email_idx ON accounts (email);
CREATE INDEX accounts_status_idx ON accounts (status);

-- A verified identity is claimed once, forever. Rows are never deleted or reassigned.
CREATE TABLE identity_claims (
  kind       text NOT NULL CHECK (kind IN ('email', 'zalo_uid', 'phone')),
  value_hash bytea NOT NULL,
  account_id uuid NOT NULL REFERENCES accounts(id),
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, value_hash)
);

CREATE INDEX identity_claims_account_idx ON identity_claims (account_id);

-- ---------------------------------------------------------------------------
-- Immutable-to-runtime config (§3.1) — writable only by the migration role
-- ---------------------------------------------------------------------------
CREATE TABLE app_config (
  key   text PRIMARY KEY,
  value jsonb NOT NULL
);

INSERT INTO app_config (key, value) VALUES
  ('signup_tour_credits', '1'::jsonb),
  ('signup_chat_messages', '10'::jsonb),
  ('referral_tour_credits', '1'::jsonb),
  ('referral_qualifier', '"verified_signup"'::jsonb),
  ('referral_auto_grant_cap', '5'::jsonb),
  ('referral_daily_auto_cap', '3'::jsonb),
  ('pilot_listing_slug', '"zr3-1615"'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Atomic fixed-window rate limiter (§3.1, §6.3; Moon2 migration-114 pattern)
-- ---------------------------------------------------------------------------
CREATE TABLE rate_limits (
  bucket       text NOT NULL,
  key_hash     bytea NOT NULL,
  window_start timestamptz NOT NULL,
  count        integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (bucket, key_hash, window_start)
);

CREATE INDEX rate_limits_window_start_idx ON rate_limits (window_start);

CREATE FUNCTION public.rate_limit_hit(
  p_bucket         text,
  p_key_hash       bytea,
  p_limit          integer,
  p_window_seconds integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_window_start timestamptz;
  v_count        integer;
BEGIN
  IF p_bucket IS NULL OR length(p_bucket) = 0 THEN
    RAISE EXCEPTION 'rate_limit_hit: bucket is required';
  END IF;
  IF p_key_hash IS NULL OR octet_length(p_key_hash) = 0 THEN
    RAISE EXCEPTION 'rate_limit_hit: key_hash is required';
  END IF;
  IF p_limit IS NULL OR p_limit <= 0 THEN
    RETURN false;
  END IF;
  IF p_window_seconds IS NULL OR p_window_seconds <= 0 THEN
    RAISE EXCEPTION 'rate_limit_hit: p_window_seconds must be positive';
  END IF;

  v_window_start := to_timestamp(
    floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds
  );

  INSERT INTO public.rate_limits (bucket, key_hash, window_start, count)
  VALUES (p_bucket, p_key_hash, v_window_start, 1)
  ON CONFLICT (bucket, key_hash, window_start)
  DO UPDATE SET count = public.rate_limits.count + 1
  RETURNING count INTO v_count;

  RETURN v_count <= p_limit;
END;
$$;

-- ---------------------------------------------------------------------------
-- Append-only audit log (§3.1, §7.4)
-- ---------------------------------------------------------------------------
CREATE TABLE audit_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor        text NOT NULL,
  action       text NOT NULL,
  subject_type text,
  subject_id   text,
  request_id   text UNIQUE,
  input_digest bytea,
  result_ref   text,
  detail       jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX audit_events_created_at_idx ON audit_events (created_at DESC);
CREATE INDEX audit_events_subject_idx ON audit_events (subject_type, subject_id);

-- ---------------------------------------------------------------------------
-- Scoped hashed bearer tokens for private ops API (§3.5, §7.4, §8.1)
-- ---------------------------------------------------------------------------
CREATE TABLE ops_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  token_hash   bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  capabilities text[] NOT NULL CHECK (cardinality(capabilities) > 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

CREATE FUNCTION public.ops_authenticate_token(p_token_hash bytea)
RETURNS TABLE (
  id           uuid,
  name         text,
  capabilities text[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_token_hash IS NULL OR octet_length(p_token_hash) <> 32 THEN
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE public.ops_tokens AS t
     SET last_used_at = now()
   WHERE t.token_hash = p_token_hash
     AND t.revoked_at IS NULL
  RETURNING t.id, t.name, t.capabilities;
END;
$$;

-- ---------------------------------------------------------------------------
-- Better Auth 1.7.x tables (prefixed ba_*; grafted from Nobitax 009 + §3.1)
-- ---------------------------------------------------------------------------
CREATE TABLE ba_user (
  id             text PRIMARY KEY,
  name           text NOT NULL,
  email          text NOT NULL UNIQUE,
  email_verified boolean NOT NULL DEFAULT false,
  image          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ba_session (
  id         text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  token      text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ip_address text,
  user_agent text,
  user_id    text NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE
);

CREATE INDEX ba_session_user_id_idx ON ba_session (user_id);

CREATE TABLE ba_account (
  id                       text PRIMARY KEY,
  account_id               text NOT NULL,
  provider_id              text NOT NULL,
  user_id                  text NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
  access_token             text,
  refresh_token            text,
  id_token                 text,
  access_token_expires_at  timestamptz,
  refresh_token_expires_at timestamptz,
  scope                    text,
  password                 text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, account_id)
);

CREATE INDEX ba_account_user_id_idx ON ba_account (user_id);

CREATE TABLE ba_verification (
  id         text PRIMARY KEY,
  identifier text NOT NULL,
  value      text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ba_verification_identifier_idx ON ba_verification (identifier);

CREATE TABLE ba_rate_limit (
  id           text PRIMARY KEY,
  key          text NOT NULL UNIQUE,
  count        integer NOT NULL,
  last_request bigint NOT NULL
);

-- Scoped pending account bootstrap for trusted Better Auth session bridge (§3.1, §8.1).
-- Freezes first-touch ref code and signup abuse hashes on initial insert only;
-- PR2 B1 completes pending verified accounts atomically in account_complete_signup.
CREATE FUNCTION public.auth_bootstrap_pending_account(
  p_auth_user_id  text,
  p_email         text,
  p_display_name  text,
  p_locale        text DEFAULT 'vi',
  p_ref_code      text DEFAULT NULL,
  p_ip_hash       bytea DEFAULT NULL,
  p_device_hash   bytea DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account_id uuid;
  v_locale     text;
BEGIN
  IF p_auth_user_id IS NULL OR length(trim(p_auth_user_id)) = 0 THEN
    RAISE EXCEPTION 'auth_bootstrap_pending_account: auth_user_id is required';
  END IF;

  v_locale := CASE WHEN p_locale IN ('vi', 'en') THEN p_locale ELSE 'vi' END;

  INSERT INTO public.accounts (
    auth_user_id,
    email,
    display_name,
    locale,
    status,
    signup_ref_code,
    signup_ip_hash,
    signup_device_hash
  )
  VALUES (
    p_auth_user_id,
    NULLIF(lower(trim(COALESCE(p_email, ''))), ''),
    NULLIF(trim(COALESCE(p_display_name, '')), ''),
    v_locale,
    'pending',
    NULLIF(trim(COALESCE(p_ref_code, '')), ''),
    p_ip_hash,
    p_device_hash
  )
  ON CONFLICT (auth_user_id) DO NOTHING
  RETURNING id INTO v_account_id;

  IF v_account_id IS NULL THEN
    SELECT id INTO v_account_id
      FROM public.accounts
     WHERE auth_user_id = p_auth_user_id;
  END IF;

  RETURN v_account_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- Consent receipts & withdrawal effects (§3.1; @anka-ventures/expert-consent)
-- ---------------------------------------------------------------------------
CREATE TABLE consent_receipts (
  seq            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  app_id         text NOT NULL DEFAULT 'mirasa',
  account_id     uuid NOT NULL REFERENCES accounts(id),
  change_id      text NOT NULL,
  purpose        text NOT NULL,
  action         text NOT NULL CHECK (action IN ('grant', 'withdraw')),
  notice_version text NOT NULL,
  notice_digest  text NOT NULL,
  receipt        jsonb NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (app_id, account_id, change_id)
);

CREATE INDEX consent_receipts_account_purpose_seq_idx
  ON consent_receipts (app_id, account_id, purpose, seq DESC);

CREATE TABLE consent_withdrawal_effects (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  receipt_seq bigint NOT NULL REFERENCES consent_receipts(seq),
  app_id      text NOT NULL DEFAULT 'mirasa',
  account_id  uuid NOT NULL REFERENCES accounts(id),
  effect      text NOT NULL CHECK (effect IN ('stop_memory', 'cancel_queued_work')),
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  applied_at  timestamptz
);

CREATE INDEX consent_withdrawal_effects_pending_idx
  ON consent_withdrawal_effects (account_id, status)
  WHERE status = 'pending';
