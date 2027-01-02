-- 022_atum_id_and_lifecycle.sql
-- Atum account linking (atum.claims/2 and atum.app-lifecycle/2) and "Continue with Atum"
-- (atum.id/1). See docs/ATUM_ID_LOGIN.md.
--
-- WHO MAY TOUCH THIS. No runtime role has any privilege on the seven tables. mirasa_auth,
-- the role that already owns sign-in, runs the functions of section 3; mirasa_app and
-- mirasa_ops run none of them. Section 5 checks the result.
--
-- WHAT LINKS AN ACCOUNT. Only atum_lifecycle_apply, which the app calls after it verified
-- the bearer token and the Ed25519 signature. An ID token or a link receipt never does.
--
-- WHAT UNLINKING REVOKES. Only sessions that an Atum sign-in opened (lineage 'atum-id/1').
-- Email, Google and recovery-code sessions stay.
--
-- ERRORS. MR011 is a conflict that the webhook reports as a failure; 28000 is a bad session.
--
-- LOCK ORDER: advisory key of the Atum subject, account, continuation, claim, link.

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------
ALTER TABLE public.accounts DROP CONSTRAINT IF EXISTS accounts_verified_via_check;
ALTER TABLE public.accounts ADD CONSTRAINT accounts_verified_via_check
  CHECK (verified_via IN ('email_otp', 'google', 'atum'));

-- One row per Atum person and installation. The epoch only grows.
CREATE TABLE IF NOT EXISTS public.atum_account_links (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id                uuid NOT NULL REFERENCES public.accounts(id),
  subject_id                text NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 256),
  installation_id           uuid NOT NULL,
  external_account_ref_hash text NOT NULL CHECK (external_account_ref_hash ~ '^[A-Za-z0-9_-]{43}$'),
  link_epoch                integer NOT NULL CHECK (link_epoch >= 1),
  status                    text NOT NULL CHECK (status IN ('linked', 'unlinked')),
  linked_at                 timestamptz NOT NULL DEFAULT now(),
  unlinked_at               timestamptz,
  unlink_reason             text CHECK (length(unlink_reason) <= 64),
  UNIQUE (subject_id, installation_id),
  CHECK ((status = 'unlinked') = (unlinked_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS atum_account_links_one_atum_per_account ON public.atum_account_links (account_id) WHERE status = 'linked';
CREATE UNIQUE INDEX IF NOT EXISTS atum_account_links_one_account_per_atum ON public.atum_account_links (subject_id) WHERE status = 'linked';

CREATE TABLE IF NOT EXISTS public.atum_lifecycle_events (
  event_id         uuid PRIMARY KEY,
  event_type       text NOT NULL CHECK (event_type IN ('claim.redeemed', 'link.unlinked')),
  payload_sha256   text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  account_id       uuid NOT NULL REFERENCES public.accounts(id),
  link_epoch       integer NOT NULL,
  outcome          text NOT NULL CHECK (outcome IN ('applied', 'replayed')),
  sessions_revoked integer NOT NULL DEFAULT 0,
  received_at      timestamptz NOT NULL DEFAULT now()
);

-- Before the callback. `sealed` is the encrypted state, nonce and PKCE verifier.
CREATE TABLE IF NOT EXISTS public.atum_id_transactions (
  state_hash   bytea PRIMARY KEY CHECK (octet_length(state_hash) = 32),
  binding_hash bytea NOT NULL CHECK (octet_length(binding_hash) = 32),
  sealed       bytea,
  intent       text NOT NULL CHECK (intent IN ('login', 'link')),
  next_path    text NOT NULL CHECK (next_path LIKE '/%' AND length(next_path) <= 2048),
  locale       text NOT NULL CHECK (locale IN ('vi', 'en')),
  account_id   uuid REFERENCES public.accounts(id),
  expires_at   timestamptz NOT NULL,
  spent_at     timestamptz,
  CHECK ((intent = 'link') = (account_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS atum_id_transactions_expires_idx ON public.atum_id_transactions (expires_at);

-- After the callback: one verified Atum identity waiting for the person to decide.
-- `sealed` is the encrypted access token and link attempt.
CREATE TABLE IF NOT EXISTS public.atum_id_continuations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  handle_hash      bytea NOT NULL UNIQUE CHECK (octet_length(handle_hash) = 32),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'linking', 'done', 'failed', 'cancelled')),
  intent           text NOT NULL CHECK (intent IN ('login', 'link')),
  subject_id       text NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 256),
  installation_id  uuid NOT NULL,
  link_state       text NOT NULL CHECK (link_state IN ('never_linked', 'linked', 'unlinked')),
  link_epoch       integer NOT NULL CHECK (link_epoch >= 0),
  sealed           bytea,
  token_expires_at timestamptz NOT NULL,
  next_path        text NOT NULL CHECK (next_path LIKE '/%' AND length(next_path) <= 2048),
  locale           text NOT NULL CHECK (locale IN ('vi', 'en')),
  account_id       uuid REFERENCES public.accounts(id),
  creates_account  boolean NOT NULL DEFAULT false,
  failure          text CHECK (length(failure) <= 64),
  expires_at       timestamptz NOT NULL,
  CHECK (status <> 'linking' OR account_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS atum_id_continuations_expires_idx ON public.atum_id_continuations (expires_at);

-- What we asked Atum to link. The raw claim token is never stored.
CREATE TABLE IF NOT EXISTS public.atum_id_pending_claims (
  claim_id                  uuid PRIMARY KEY,
  account_id                uuid NOT NULL REFERENCES public.accounts(id),
  continuation_id           uuid REFERENCES public.atum_id_continuations(id) ON DELETE SET NULL,
  external_account_ref_hash text NOT NULL CHECK (external_account_ref_hash ~ '^[A-Za-z0-9_-]{43}$'),
  subject_id                text,   -- set when Atum bound the claim to one identity
  installation_id           uuid,
  status                    text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'redeemed', 'failed')),
  created_at                timestamptz NOT NULL DEFAULT now(),
  expires_at                timestamptz NOT NULL,
  redeemed_at               timestamptz
);
CREATE INDEX IF NOT EXISTS atum_id_pending_claims_continuation_idx ON public.atum_id_pending_claims (continuation_id);
-- The receipt (or committed status) and the signed event can arrive in either order.
-- Keep them on the exact claim so concurrent attempts cannot complete one another.
ALTER TABLE public.atum_id_pending_claims
  ADD COLUMN IF NOT EXISTS receipt_epoch integer CHECK (receipt_epoch >= 1),
  ADD COLUMN IF NOT EXISTS redeemed_epoch integer CHECK (redeemed_epoch >= 1);

-- The way back in for an account that Atum created and that has no email.
CREATE TABLE IF NOT EXISTS public.atum_id_recovery_codes (
  code_hash  bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
  account_id uuid NOT NULL REFERENCES public.accounts(id),
  batch_id   uuid NOT NULL,
  status     text NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'active', 'used')),
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at    timestamptz
);
CREATE INDEX IF NOT EXISTS atum_id_recovery_codes_account_idx ON public.atum_id_recovery_codes (account_id);

-- How a Better Auth session was opened. No row means email or Google.
CREATE TABLE IF NOT EXISTS public.atum_id_session_lineage (
  session_id text PRIMARY KEY REFERENCES public.ba_session(id) ON DELETE CASCADE,
  method     text NOT NULL CHECK (method IN ('atum-id/1', 'atum-id-recovery/1')),
  account_id uuid NOT NULL REFERENCES public.accounts(id),
  link_id    uuid REFERENCES public.atum_account_links(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((method = 'atum-id/1') = (link_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS atum_id_session_lineage_link_idx ON public.atum_id_session_lineage (link_id);

-- An account made with Atum has a placeholder in ba_user.email, which Better Auth requires.
-- It is not an email identity, so it is not listed as one.
CREATE OR REPLACE FUNCTION public.atum_id__is_placeholder(p_email text)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT COALESCE(p_email ~ '^atum\+[0-9a-f]{32}@identity\.invalid$', false) $$;

CREATE OR REPLACE VIEW public.account_identities_v AS
SELECT a.id AS account_id, 'email_otp'::text AS provider, u.email::text AS label,
       u.email_verified AS verified, u.created_at AS linked_at
  FROM public.accounts a JOIN public.ba_user u ON u.id = a.auth_user_id
 WHERE NOT public.atum_id__is_placeholder(u.email)
UNION ALL
SELECT a.id, 'google', u.email::text, true, b.created_at
  FROM public.accounts a JOIN public.ba_user u ON u.id = a.auth_user_id
  JOIN public.ba_account b ON b.user_id = u.id AND b.provider_id = 'google'
UNION ALL
SELECT l.account_id, 'atum', 'Atum', true, l.linked_at
  FROM public.atum_account_links l WHERE l.status = 'linked';

-- ---------------------------------------------------------------------------
-- 2. The signed lifecycle event: the only writer of atum_account_links
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.atum_lifecycle_apply(
  p_event_id        uuid,
  p_event_type      text,
  p_payload_sha256  text,
  p_claim_id        uuid,   -- NULL for link.unlinked
  p_subject_id      text,
  p_installation_id uuid,
  p_ref_hash        text,
  p_link_epoch      integer,
  p_reason          text
)
RETURNS TABLE (outcome text, sessions_revoked integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_sha     text;
  v_claim   public.atum_id_pending_claims%ROWTYPE;
  v_link    public.atum_account_links%ROWTYPE;
  v_account uuid;
  v_revoked integer := 0;
  v_stale   boolean;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  IF p_event_type NOT IN ('claim.redeemed', 'link.unlinked') OR p_link_epoch IS NULL OR p_link_epoch < 1 THEN
    RAISE EXCEPTION 'atum_lifecycle_apply: invalid event' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('atum-lifecycle:' || p_subject_id, 0));

  SELECT e.payload_sha256 INTO v_sha FROM public.atum_lifecycle_events e WHERE e.event_id = p_event_id;
  IF FOUND THEN
    IF v_sha <> p_payload_sha256 THEN PERFORM public.rpc__conflict('atum_event_collision'); END IF;
    RETURN QUERY SELECT 'replayed'::text, 0;
    RETURN;
  END IF;

  -- An unlink names no claim. When it overtakes its redemption, the account's pseudonym does.
  SELECT * INTO v_claim FROM public.atum_id_pending_claims c
   WHERE CASE WHEN p_event_type = 'claim.redeemed' THEN c.claim_id = p_claim_id ELSE c.external_account_ref_hash = p_ref_hash END
   ORDER BY c.created_at DESC LIMIT 1;
  SELECT * INTO v_link FROM public.atum_account_links l
   WHERE l.subject_id = p_subject_id AND l.installation_id = p_installation_id;

  -- A redemption belongs to the account that asked for it, an unlink to the linked one.
  IF p_event_type = 'claim.redeemed' THEN
    v_account := v_claim.account_id;
    IF v_account IS NULL
       OR v_claim.external_account_ref_hash <> p_ref_hash
       OR COALESCE(v_claim.subject_id, p_subject_id) <> p_subject_id
       OR COALESCE(v_claim.installation_id, p_installation_id) <> p_installation_id THEN
      PERFORM public.rpc__conflict('atum_claim_unknown');
    END IF;
  ELSE
    v_account := COALESCE(v_link.account_id, v_claim.account_id);
    IF v_account IS NULL OR COALESCE(v_link.external_account_ref_hash, v_claim.external_account_ref_hash) <> p_ref_hash THEN
      PERFORM public.rpc__conflict('atum_link_unknown');
    END IF;
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = v_account FOR NO KEY UPDATE;
  SELECT * INTO v_link FROM public.atum_account_links l
   WHERE l.subject_id = p_subject_id AND l.installation_id = p_installation_id FOR UPDATE;

  IF p_event_type = 'claim.redeemed' THEN
    SELECT * INTO v_claim FROM public.atum_id_pending_claims c WHERE c.claim_id = p_claim_id FOR UPDATE;
    IF v_claim.receipt_epoch <> p_link_epoch OR v_claim.redeemed_epoch <> p_link_epoch THEN
      PERFORM public.rpc__conflict('atum_claim_epoch_mismatch');
    END IF;
    IF v_link.status = 'linked' AND v_link.link_epoch = p_link_epoch AND v_link.account_id <> v_account THEN
      PERFORM public.rpc__conflict('atum_already_linked');
    END IF;
  END IF;

  -- At the same epoch an unlink wins: a late redemption never reopens a link.
  v_stale := v_link.id IS NOT NULL AND (
    p_link_epoch < v_link.link_epoch
    OR (p_link_epoch = v_link.link_epoch AND (p_event_type = 'claim.redeemed' OR v_link.status = 'unlinked')));

  IF NOT v_stale AND p_event_type = 'claim.redeemed' THEN
    PERFORM 1 FROM public.atum_account_links l
      WHERE l.account_id = v_account AND l.status = 'linked' AND l.subject_id <> p_subject_id;
    IF FOUND THEN PERFORM public.rpc__conflict('account_already_linked'); END IF;
    PERFORM 1 FROM public.atum_account_links l
      WHERE l.subject_id = p_subject_id AND l.status = 'linked' AND l.account_id <> v_account;
    IF FOUND THEN PERFORM public.rpc__conflict('atum_already_linked'); END IF;

    -- A replacement may overtake the previous unlink. Its late delivery will be
    -- stale, so retire sessions of the superseded installation or epoch now.
    DELETE FROM public.ba_session s USING public.atum_id_session_lineage x, public.atum_account_links old
     WHERE s.id = x.session_id AND x.method = 'atum-id/1' AND x.link_id = old.id
       AND old.account_id = v_account AND old.status = 'linked';
    GET DIAGNOSTICS v_revoked = ROW_COUNT;
    UPDATE public.atum_account_links l SET status = 'unlinked', unlinked_at = now(), unlink_reason = 'superseded'
     WHERE l.account_id = v_account AND l.status = 'linked' AND l.id IS DISTINCT FROM v_link.id;

    INSERT INTO public.atum_account_links AS l
      (account_id, subject_id, installation_id, external_account_ref_hash, link_epoch, status)
    VALUES (v_account, p_subject_id, p_installation_id, p_ref_hash, p_link_epoch, 'linked')
    ON CONFLICT (subject_id, installation_id) DO UPDATE
      SET account_id = EXCLUDED.account_id, external_account_ref_hash = EXCLUDED.external_account_ref_hash,
          link_epoch = EXCLUDED.link_epoch, status = 'linked', linked_at = now(), unlinked_at = NULL, unlink_reason = NULL
    RETURNING l.* INTO v_link;
    PERFORM public.audit__write('atum', 'atum.linked', 'accounts', v_account, jsonb_build_object('link_epoch', p_link_epoch));
  ELSIF NOT v_stale THEN
    -- The row is written even when the redemption has not arrived yet.
    INSERT INTO public.atum_account_links AS l
      (account_id, subject_id, installation_id, external_account_ref_hash, link_epoch, status, unlinked_at, unlink_reason)
    VALUES (v_account, p_subject_id, p_installation_id, p_ref_hash, p_link_epoch, 'unlinked', now(), left(p_reason, 64))
    ON CONFLICT (subject_id, installation_id) DO UPDATE
      SET link_epoch = EXCLUDED.link_epoch, status = 'unlinked', unlinked_at = now(), unlink_reason = EXCLUDED.unlink_reason
    RETURNING l.* INTO v_link;
    DELETE FROM public.ba_session s USING public.atum_id_session_lineage x
     WHERE x.session_id = s.id AND x.method = 'atum-id/1' AND x.link_id = v_link.id;
    GET DIAGNOSTICS v_revoked = ROW_COUNT;
    PERFORM public.audit__write('atum', 'atum.unlinked', 'accounts', v_account,
      jsonb_build_object('link_epoch', p_link_epoch, 'sessions_revoked', v_revoked));
  END IF;

  IF p_event_type = 'claim.redeemed' THEN
    UPDATE public.atum_id_pending_claims c SET status = 'redeemed', redeemed_at = now(), redeemed_epoch = p_link_epoch
     WHERE c.claim_id = p_claim_id;
  END IF;
  INSERT INTO public.atum_lifecycle_events (event_id, event_type, payload_sha256, account_id, link_epoch, outcome, sessions_revoked)
  VALUES (p_event_id, p_event_type, p_payload_sha256, v_account, p_link_epoch,
          CASE WHEN v_stale THEN 'replayed' ELSE 'applied' END, v_revoked);
  RETURN QUERY SELECT CASE WHEN v_stale THEN 'replayed' ELSE 'applied' END, v_revoked;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Sign-in with Atum
-- ---------------------------------------------------------------------------

-- The verified account behind a session token, or NULL.
CREATE OR REPLACE FUNCTION public.atum_id__actor(p_session_token text)
RETURNS uuid
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RETURN public.auth_session_account(p_session_token);
EXCEPTION WHEN invalid_authorization_specification THEN
  RETURN NULL;
END;
$$;

-- outcome: ok | signed_out | account_already_linked
CREATE OR REPLACE FUNCTION public.atum_id_begin(
  p_state_hash    bytea,
  p_binding_hash  bytea,
  p_sealed        bytea,
  p_intent        text,
  p_next_path     text,
  p_locale        text,
  p_session_token text,   -- used only to link
  p_expires_at    timestamptz
)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid;
BEGIN
  DELETE FROM public.atum_id_transactions t WHERE t.expires_at < now() - interval '1 day';
  DELETE FROM public.atum_id_continuations c WHERE c.expires_at < now() - interval '1 day';
  IF p_intent = 'link' THEN
    v_account := public.atum_id__actor(p_session_token);
    IF v_account IS NULL THEN RETURN 'signed_out'; END IF;
    PERFORM 1 FROM public.atum_account_links l WHERE l.account_id = v_account AND l.status = 'linked';
    IF FOUND THEN RETURN 'account_already_linked'; END IF;
  END IF;
  INSERT INTO public.atum_id_transactions (state_hash, binding_hash, sealed, intent, next_path, locale, account_id, expires_at)
  VALUES (p_state_hash, p_binding_hash, p_sealed, p_intent, p_next_path, p_locale, v_account, p_expires_at);
  RETURN 'ok';
END;
$$;

-- Spends the state once. Another browser cannot spend it.
-- status: ok | unknown | binding_mismatch | spent | expired
CREATE OR REPLACE FUNCTION public.atum_id_spend(p_state_hash bytea, p_binding_hash bytea)
RETURNS TABLE (status text, sealed bytea, intent text, next_path text, locale text, account_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_tx public.atum_id_transactions%ROWTYPE;
  v_status text;
BEGIN
  SELECT * INTO v_tx FROM public.atum_id_transactions t WHERE t.state_hash = p_state_hash FOR UPDATE;
  v_status := CASE
    WHEN v_tx.state_hash IS NULL THEN 'unknown'
    WHEN v_tx.binding_hash IS DISTINCT FROM p_binding_hash THEN 'binding_mismatch'
    WHEN v_tx.spent_at IS NOT NULL THEN 'spent'
    WHEN v_tx.expires_at <= clock_timestamp() THEN 'expired'
    ELSE 'ok' END;
  IF v_status <> 'ok' THEN
    RETURN QUERY SELECT v_status, NULL::bytea, NULL::text, NULL::text, NULL::text, NULL::uuid;
    RETURN;
  END IF;
  UPDATE public.atum_id_transactions t SET spent_at = now(), sealed = NULL WHERE t.state_hash = p_state_hash;
  RETURN QUERY SELECT 'ok'::text, v_tx.sealed, v_tx.intent, v_tx.next_path, v_tx.locale, v_tx.account_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.atum_id_open(
  p_id uuid, p_handle_hash bytea, p_intent text, p_subject_id text, p_installation_id uuid,
  p_link_state text, p_link_epoch integer, p_sealed bytea, p_token_expires_at timestamptz,
  p_next_path text, p_locale text, p_account_id uuid, p_expires_at timestamptz
)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  INSERT INTO public.atum_id_continuations
    (id, handle_hash, intent, subject_id, installation_id, link_state, link_epoch, sealed, token_expires_at,
     next_path, locale, account_id, expires_at)
  VALUES (p_id, p_handle_hash, p_intent, p_subject_id, p_installation_id, p_link_state, p_link_epoch, p_sealed,
          p_token_expires_at, p_next_path, p_locale, p_account_id, p_expires_at)
$$;

-- Everything the app needs to choose the next step. No row for an unknown or expired handle.
-- `link_account_id` is the account this Atum identity is linked to here, at the epoch that
-- Atum named or, while we are linking, at the one the event committed.
CREATE OR REPLACE FUNCTION public.atum_id_read(p_handle_hash bytea, p_session_token text)
RETURNS TABLE (
  id uuid, status text, intent text, subject_id text, installation_id uuid, link_state text, sealed bytea,
  token_live boolean, next_path text, locale text, account_id uuid, creates_account boolean, failure text,
  actor_account_id uuid, claim_id uuid, claim_age_seconds integer,
  link_account_id uuid, link_removed boolean, link_user_id text, link_email text, link_account_status text
)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT c.id, c.status, c.intent, c.subject_id, c.installation_id, c.link_state, c.sealed,
         c.token_expires_at > clock_timestamp(), c.next_path, c.locale, c.account_id, c.creates_account, c.failure,
         public.atum_id__actor(p_session_token), p.claim_id,
         CASE WHEN p.receipt_epoch IS NULL THEN extract(epoch FROM clock_timestamp() - p.created_at)::integer END,
         a.id, COALESCE(l.status = 'unlinked', false), a.auth_user_id, u.email, a.status
    FROM public.atum_id_continuations c
    LEFT JOIN public.atum_id_pending_claims p ON p.continuation_id = c.id
    LEFT JOIN public.atum_account_links l ON l.subject_id = c.subject_id AND l.installation_id = c.installation_id
    LEFT JOIN public.accounts a ON a.id = l.account_id AND l.status = 'linked'
          AND ((c.status = 'linking' AND l.account_id = c.account_id AND p.status = 'redeemed'
                AND p.redeemed_epoch = l.link_epoch AND (c.link_state = 'unlinked' OR p.receipt_epoch = l.link_epoch))
               OR (c.status <> 'linking' AND (c.link_state <> 'linked' OR l.link_epoch = c.link_epoch)))
    LEFT JOIN public.ba_user u ON u.id = a.auth_user_id
   WHERE c.handle_hash = p_handle_hash AND c.expires_at > clock_timestamp()
$$;

-- "I already have an account": the next signed-in account in this browser gets connected.
CREATE OR REPLACE FUNCTION public.atum_id_handoff(p_handle_hash bytea)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE public.atum_id_continuations c SET intent = 'link'
   WHERE c.handle_hash = p_handle_hash AND c.status = 'open' AND c.link_state <> 'linked'
     AND c.expires_at > clock_timestamp();
  RETURN FOUND;
END;
$$;

-- The signed-in account takes this Atum identity. Nothing is linked yet.
-- outcome: ok | signed_out | expired | account_changed | account_already_linked | atum_already_linked
CREATE OR REPLACE FUNCTION public.atum_id_bind(p_handle_hash bytea, p_session_token text)
RETURNS TABLE (outcome text, account_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor uuid;
  v_cont  public.atum_id_continuations%ROWTYPE;
  v_out   text;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  BEGIN
    v_actor := public.auth_session_account_locked(p_session_token);
  EXCEPTION WHEN invalid_authorization_specification THEN
    RETURN QUERY SELECT 'signed_out'::text, NULL::uuid;
    RETURN;
  END;
  SELECT * INTO v_cont FROM public.atum_id_continuations c WHERE c.handle_hash = p_handle_hash FOR UPDATE;
  v_out := CASE
    WHEN v_cont.id IS NULL OR v_cont.status <> 'open' OR v_cont.expires_at <= clock_timestamp() THEN 'expired'
    WHEN v_cont.intent <> 'link' OR v_cont.link_state = 'linked' THEN 'expired'
    WHEN v_cont.account_id <> v_actor THEN 'account_changed'
    WHEN EXISTS (SELECT 1 FROM public.atum_account_links l WHERE l.account_id = v_actor AND l.status = 'linked')
      THEN 'account_already_linked'
    WHEN EXISTS (SELECT 1 FROM public.atum_account_links l WHERE l.subject_id = v_cont.subject_id AND l.status = 'linked')
      THEN 'atum_already_linked'
    ELSE 'ok' END;
  IF v_out = 'ok' THEN
    UPDATE public.atum_id_continuations c SET status = 'linking', account_id = v_actor WHERE c.id = v_cont.id;
  END IF;
  RETURN QUERY SELECT v_out, CASE WHEN v_out = 'ok' THEN v_actor END;
END;
$$;

-- "Create a new account": the Better Auth user and the pending account, in one step. The
-- person still goes through the normal signup completion, which records the consent.
-- outcome: ok | expired | atum_already_linked
CREATE OR REPLACE FUNCTION public.atum_id_create_account(
  p_handle_hash bytea, p_email text, p_locale text, p_ref_code text, p_ip_hash bytea, p_device_hash bytea
)
RETURNS TABLE (outcome text, account_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_cont    public.atum_id_continuations%ROWTYPE;
  v_user    text;
  v_account uuid;
BEGIN
  IF NOT public.atum_id__is_placeholder(p_email) THEN
    RAISE EXCEPTION 'atum_id_create_account: not a placeholder address' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_cont FROM public.atum_id_continuations c WHERE c.handle_hash = p_handle_hash FOR UPDATE;
  IF v_cont.id IS NULL OR v_cont.status <> 'open' OR v_cont.intent <> 'login'
     OR v_cont.link_state <> 'never_linked' OR v_cont.expires_at <= clock_timestamp() THEN
    RETURN QUERY SELECT 'expired'::text, NULL::uuid;
    RETURN;
  END IF;

  -- The same identity gets the same row, so a retry leaves nothing behind.
  INSERT INTO public.ba_user (id, name, email, email_verified)
  VALUES (gen_random_uuid()::text, 'Atum', p_email, true) ON CONFLICT (email) DO NOTHING;
  SELECT u.id INTO v_user FROM public.ba_user u WHERE u.email = p_email;
  v_account := public.auth_bootstrap_pending_account(v_user, NULL, NULL, p_locale, p_ref_code, p_ip_hash, p_device_hash);

  IF EXISTS (SELECT 1 FROM public.atum_account_links l WHERE l.subject_id = v_cont.subject_id AND l.status = 'linked')
     OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = v_account AND a.status = 'pending') THEN
    RETURN QUERY SELECT 'atum_already_linked'::text, NULL::uuid;
    RETURN;
  END IF;
  UPDATE public.atum_id_continuations c
     SET status = 'linking', account_id = v_account, creates_account = true WHERE c.id = v_cont.id;
  RETURN QUERY SELECT 'ok'::text, v_account;
END;
$$;

-- Written before Atum may redeem the claim, so the signed event always finds it.
CREATE OR REPLACE FUNCTION public.atum_id_claim_open(
  p_handle_hash bytea, p_claim_id uuid, p_ref_hash text, p_bound boolean, p_expires_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  INSERT INTO public.atum_id_pending_claims
    (claim_id, account_id, continuation_id, external_account_ref_hash, subject_id, installation_id, expires_at)
  SELECT p_claim_id, c.account_id, c.id, p_ref_hash,
         CASE WHEN p_bound THEN c.subject_id END, CASE WHEN p_bound THEN c.installation_id END, p_expires_at
    FROM public.atum_id_continuations c WHERE c.handle_hash = p_handle_hash AND c.status = 'linking';
  RETURN FOUND;
END;
$$;

-- Only the server-side SDK supplies a receipt. This cannot establish a link.
CREATE OR REPLACE FUNCTION public.atum_id_claim_confirm(
  p_handle_hash bytea, p_claim_id uuid, p_installation_id uuid, p_epoch integer
)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE public.atum_id_pending_claims p SET receipt_epoch = p_epoch
    FROM public.atum_id_continuations c
   WHERE c.handle_hash = p_handle_hash AND c.status = 'linking' AND c.expires_at > clock_timestamp()
     AND p.continuation_id = c.id AND p.claim_id = p_claim_id AND p.installation_id = p_installation_id
     AND p.status IN ('pending', 'redeemed') AND p_epoch >= 1
     AND (p.receipt_epoch IS NULL OR p.receipt_epoch = p_epoch)
     AND (p.redeemed_epoch IS NULL OR p.redeemed_epoch = p_epoch);
  RETURN FOUND;
END;
$$;

-- Ends a continuation. A claim that Atum did redeem is still applied by its event.
CREATE OR REPLACE FUNCTION public.atum_id_close(p_handle_hash bytea, p_status text, p_failure text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_status NOT IN ('done', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'atum_id_close: invalid status' USING ERRCODE = '22023';
  END IF;
  UPDATE public.atum_id_continuations c SET status = p_status, failure = left(p_failure, 64), sealed = NULL
   WHERE c.handle_hash = p_handle_hash AND c.status IN ('open', 'linking')
  RETURNING c.id INTO v_id;
  IF p_status <> 'done' THEN
    UPDATE public.atum_id_pending_claims p SET status = 'failed' WHERE p.continuation_id = v_id AND p.status = 'pending';
  END IF;
END;
$$;

-- Gives a Better Auth session its Atum lineage, under the link's lock. The cookie is sent
-- only after this returned true; otherwise the session is removed here.
CREATE OR REPLACE FUNCTION public.atum_id_activate(p_handle_hash bytea, p_session_id text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid;
  v_link    uuid;
  v_cont    uuid;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  SELECT a.id INTO v_account FROM public.ba_session s JOIN public.accounts a ON a.auth_user_id = s.user_id
   WHERE s.id = p_session_id FOR NO KEY UPDATE OF a;
  SELECT c.id INTO v_cont FROM public.atum_id_continuations c
   WHERE c.handle_hash = p_handle_hash AND c.intent = 'login' AND c.expires_at > clock_timestamp()
     AND ((c.status = 'open' AND c.link_state = 'linked') OR (c.status = 'linking' AND c.creates_account))
   FOR UPDATE;
  SELECT l.id INTO v_link
    FROM public.atum_account_links l
    JOIN public.atum_id_continuations c ON c.id = v_cont AND c.subject_id = l.subject_id AND c.installation_id = l.installation_id
    JOIN public.accounts a ON a.id = l.account_id AND a.status <> 'suspended'
   WHERE l.account_id = v_account AND l.status = 'linked'
     AND CASE WHEN c.status = 'linking' THEN c.account_id = v_account AND EXISTS (
       SELECT 1 FROM public.atum_id_pending_claims p
        WHERE p.continuation_id = c.id AND p.account_id = v_account AND p.status = 'redeemed'
          AND p.subject_id = l.subject_id AND p.installation_id = l.installation_id
          AND p.receipt_epoch = l.link_epoch AND p.redeemed_epoch = l.link_epoch
     ) ELSE c.link_epoch = l.link_epoch END
   FOR SHARE OF l;
  IF v_link IS NULL THEN
    DELETE FROM public.ba_session s WHERE s.id = p_session_id;
    RETURN false;
  END IF;
  INSERT INTO public.atum_id_session_lineage (session_id, method, account_id, link_id)
  VALUES (p_session_id, 'atum-id/1', v_account, v_link);
  UPDATE public.atum_id_continuations c SET status = 'done', sealed = NULL WHERE c.id = v_cont;
  RETURN true;
END;
$$;

-- For /account. No row without a verified session.
CREATE OR REPLACE FUNCTION public.atum_id_account_status(p_session_token text)
RETURNS TABLE (linked boolean, atum_only boolean, recovery_codes integer)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM public.atum_account_links l WHERE l.account_id = a.id AND l.status = 'linked'),
         public.atum_id__is_placeholder(u.email),
         (SELECT count(*)::integer FROM public.atum_id_recovery_codes r WHERE r.account_id = a.id AND r.status = 'active')
    FROM public.accounts a JOIN public.ba_user u ON u.id = a.auth_user_id
   WHERE a.id = public.atum_id__actor(p_session_token)
$$;

-- The Atum subject that vouches for a user that Atum created. NULL for everyone else.
CREATE OR REPLACE FUNCTION public.atum_id_signup_subject(p_auth_user_id text)
RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT l.subject_id FROM public.accounts a
    JOIN public.ba_user u ON u.id = a.auth_user_id AND public.atum_id__is_placeholder(u.email)
    JOIN public.atum_account_links l ON l.account_id = a.id AND l.status = 'linked'
   WHERE a.auth_user_id = p_auth_user_id
$$;

-- account_complete_signup of 004, recorded as verified by Atum. The identity hash is keyed
-- "atum:<subject>" by the app, so one Atum person earns the signup allowance once.
CREATE OR REPLACE FUNCTION public.atum_id_complete_signup(p_account uuid, p_identity_hash bytea, p_own_code text)
RETURNS TABLE (outcome text, replayed boolean, grant_status text, tour_credits integer,
               chat_messages integer, referral_status text, referral_code text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_row record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = p_account AND a.status <> 'pending')
     AND NOT EXISTS (SELECT 1 FROM public.atum_account_links l WHERE l.account_id = p_account AND l.status = 'linked') THEN
    RETURN QUERY SELECT 'not_verified'::text, false, NULL::text, 0, 0, NULL::text, NULL::text;
    RETURN;
  END IF;
  SELECT * INTO v_row FROM public.account_complete_signup(p_account, p_identity_hash, 'email_otp', p_own_code);
  IF v_row.outcome IN ('verified', 'verified_no_grant') AND NOT v_row.replayed THEN
    UPDATE public.accounts a SET verified_via = 'atum' WHERE a.id = p_account;
  END IF;
  RETURN QUERY SELECT v_row.outcome, v_row.replayed, v_row.grant_status, v_row.tour_credits,
                      v_row.chat_messages, v_row.referral_status, v_row.referral_code;
END;
$$;

-- New codes do nothing until the person proves they kept them by typing one back.
CREATE OR REPLACE FUNCTION public.atum_id_recovery_stage(p_session_token text, p_hashes bytea[])
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid := public.auth_session_account_locked(p_session_token);
  v_batch   uuid := gen_random_uuid();
BEGIN
  IF cardinality(p_hashes) IS DISTINCT FROM 8 OR NOT EXISTS (
       SELECT 1 FROM public.accounts a JOIN public.ba_user u ON u.id = a.auth_user_id
        WHERE a.id = v_account AND public.atum_id__is_placeholder(u.email)) THEN
    RETURN false;
  END IF;
  DELETE FROM public.atum_id_recovery_codes r WHERE r.account_id = v_account AND r.status = 'staged';
  INSERT INTO public.atum_id_recovery_codes (code_hash, account_id, batch_id)
  SELECT h, v_account, v_batch FROM unnest(p_hashes) AS h;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.atum_id_recovery_confirm(p_session_token text, p_hash bytea)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid := public.auth_session_account_locked(p_session_token);
  v_batch   uuid;
BEGIN
  SELECT r.batch_id INTO v_batch FROM public.atum_id_recovery_codes r
   WHERE r.code_hash = p_hash AND r.account_id = v_account AND r.status = 'staged';
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM public.atum_id_recovery_codes r WHERE r.account_id = v_account AND r.status = 'active';
  UPDATE public.atum_id_recovery_codes r SET status = 'active' WHERE r.batch_id = v_batch;
  PERFORM public.audit__write('account', 'atum.recovery_codes_set', 'accounts', v_account, NULL);
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.atum_id_recovery_user(p_hash bytea)
RETURNS TABLE (user_id text)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT a.auth_user_id FROM public.atum_id_recovery_codes r
    JOIN public.accounts a ON a.id = r.account_id AND a.status = 'verified'
   WHERE r.code_hash = p_hash AND r.status = 'active'
$$;

-- Spends the code and gives the session its lineage together, or removes the session.
CREATE OR REPLACE FUNCTION public.atum_id_recovery_activate(p_hash bytea, p_session_id text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_account uuid;
BEGIN
  UPDATE public.atum_id_recovery_codes r SET status = 'used', used_at = now()
    FROM public.accounts a, public.ba_session s
   WHERE r.code_hash = p_hash AND r.status = 'active' AND a.id = r.account_id AND a.status = 'verified'
     AND s.id = p_session_id AND s.user_id = a.auth_user_id
  RETURNING r.account_id INTO v_account;
  IF v_account IS NULL THEN
    DELETE FROM public.ba_session s WHERE s.id = p_session_id;
    RETURN false;
  END IF;
  INSERT INTO public.atum_id_session_lineage (session_id, method, account_id)
  VALUES (p_session_id, 'atum-id-recovery/1', v_account);
  PERFORM public.audit__write('account', 'atum.recovery_code_used', 'accounts', v_account, NULL);
  RETURN true;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Privileges: no table to anyone, the functions to mirasa_auth
-- ---------------------------------------------------------------------------
REVOKE ALL ON
  public.atum_account_links, public.atum_lifecycle_events, public.atum_id_transactions, public.atum_id_continuations,
  public.atum_id_pending_claims, public.atum_id_recovery_codes, public.atum_id_session_lineage, public.account_identities_v
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;

DO $$
DECLARE
  v_fn regprocedure;
BEGIN
  FOR v_fn IN SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
               WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'atum\_%' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops', v_fn);
  END LOOP;
END;
$$;

GRANT EXECUTE ON FUNCTION
  public.atum_lifecycle_apply(uuid, text, text, uuid, text, uuid, text, integer, text),
  public.atum_id_begin(bytea, bytea, bytea, text, text, text, text, timestamptz),
  public.atum_id_spend(bytea, bytea),
  public.atum_id_open(uuid, bytea, text, text, uuid, text, integer, bytea, timestamptz, text, text, uuid, timestamptz),
  public.atum_id_read(bytea, text),
  public.atum_id_handoff(bytea),
  public.atum_id_bind(bytea, text),
  public.atum_id_create_account(bytea, text, text, text, bytea, bytea),
  public.atum_id_claim_open(bytea, uuid, text, boolean, timestamptz),
  public.atum_id_claim_confirm(bytea, uuid, uuid, integer),
  public.atum_id_close(bytea, text, text),
  public.atum_id_activate(bytea, text),
  public.atum_id_account_status(text),
  public.atum_id_signup_subject(text),
  public.atum_id_complete_signup(uuid, bytea, text),
  public.atum_id_recovery_stage(text, bytea[]),
  public.atum_id_recovery_confirm(text, bytea),
  public.atum_id_recovery_user(bytea),
  public.atum_id_recovery_activate(bytea, text)
TO mirasa_auth;

-- ---------------------------------------------------------------------------
-- 5. Check the effective result
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_role text;
  v_leak text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_app', 'mirasa_ops', 'mirasa_auth'] LOOP
    -- Definer functions use the repository's fixed pg_catalog, public, pg_temp path.
    IF has_schema_privilege(v_role, 'public', 'CREATE') THEN
      RAISE EXCEPTION '022: % can create objects in the definer search path', v_role;
    END IF;
    SELECT string_agg(o.name, ', ') INTO v_leak
      FROM (
        SELECT c.relname AS name FROM pg_catalog.pg_class c
         WHERE c.relnamespace = 'public'::regnamespace AND c.relname LIKE 'atum\_%' AND c.relkind IN ('r', 'v')
           AND (has_any_column_privilege(v_role, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
                OR has_table_privilege(v_role, c.oid, 'DELETE, TRUNCATE, TRIGGER'))
        UNION ALL
        SELECT p.proname FROM pg_catalog.pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'atum\_%'
           AND (v_role <> 'mirasa_auth' OR p.proname LIKE 'atum\_id\_\_%')
           AND has_function_privilege(v_role, p.oid, 'EXECUTE')
      ) o;
    IF v_leak IS NOT NULL THEN
      RAISE EXCEPTION '022: % can reach Atum objects: %', v_role, v_leak;
    END IF;
  END LOOP;
END;
$$;
