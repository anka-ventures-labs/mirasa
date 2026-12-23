-- 004_ledger_signup_referrals.sql
-- PR2 Slice B1: atomic entitlement ledger, signup completion and referral rewards
-- (docs/APP_ARCHITECTURE_PLAN.md §3.2, §3.3, §6.2 T1-T8, §8.3).
--
-- One ledger for both scarce units: `tour_credit` (a reconstruction slot) and
-- `chat_message` (an LC2 turn). Same lifecycle, same functions, same drift check.
--
-- LOCK ORDER (every function in this file follows it; callers composing these
-- functions inside a larger transaction must follow it too):
--   1. accounts rows, ascending uuid, FOR NO KEY UPDATE. The account row is the
--      mutex for all entitlement and referral state of that account. It is always
--      taken first, so a later foreign-key check never waits on an account.
--   2. entitlement_balances rows of an already locked account, ascending kind.
--   3. the entitlement_holds row.
--   4. the referrals row.
--   5. inserts: audit_events, entitlement_ledger.
-- Immutable identifiers (a hold's account, a referral's referrer) are discovered
-- without row locks and revalidated after locking. All functions require READ
-- COMMITTED: cap counting and replay detection read rows committed while the
-- function was waiting for its locks.
--
-- Runtime roles never write these tables. `mirasa_app` may only reserve, settle
-- and release holds and read two scoped projections. Minting (`entitlement_grant`)
-- is internal: it is reachable only through signup completion, an audited operator
-- grant or an audited referral decision.

-- ---------------------------------------------------------------------------
-- 0. Config (writable only by the migration role, §3.1)
-- ---------------------------------------------------------------------------
INSERT INTO public.app_config (key, value) VALUES
  ('chat_hold_ttl_seconds', '120'::jsonb),
  ('operator_adjust_max_tour_credits', '5'::jsonb),
  ('operator_adjust_max_chat_messages', '100'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- New functions must not be executable by PUBLIC. The per-schema form used in
-- 003 cannot remove the built-in global default, so set the global default for
-- the migrating role here and revoke explicitly for every function below.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 1. Balance cache: one row per (account, kind), locked for every spend
-- ---------------------------------------------------------------------------
CREATE TABLE public.entitlement_balances (
  account_id uuid NOT NULL REFERENCES public.accounts(id),
  kind       text NOT NULL CHECK (kind IN ('tour_credit', 'chat_message')),
  available  integer NOT NULL DEFAULT 0 CHECK (available >= 0),
  reserved   integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  consumed   integer NOT NULL DEFAULT 0 CHECK (consumed >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, kind)
);

-- ---------------------------------------------------------------------------
-- 2. Holds (reservations). A scope is reserved at most once, ever: a replayed
--    reserve returns the original hold instead of charging again (T3, T4).
-- ---------------------------------------------------------------------------
CREATE TABLE public.entitlement_holds (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES public.accounts(id),
  kind          text NOT NULL,
  amount        integer NOT NULL CHECK (amount > 0),
  status        text NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'settled', 'released', 'expired')),
  scope_key     text NOT NULL,
  expires_at    timestamptz,          -- NULL for tour jobs; short TTL for chat turns
  created_at    timestamptz NOT NULL DEFAULT now(),
  closed_at     timestamptz,
  closed_reason text,
  FOREIGN KEY (account_id, kind)
    REFERENCES public.entitlement_balances (account_id, kind),
  CONSTRAINT entitlement_holds_shape CHECK (
    amount = 1
    AND (
      (kind = 'tour_credit' AND scope_key ~ '^tour_job:[A-Za-z0-9_-]{1,128}$'
        AND expires_at IS NULL)
      OR
      (kind = 'chat_message' AND scope_key ~ '^chat_turn:[A-Za-z0-9_-]{1,128}$'
        AND expires_at IS NOT NULL)
    )
  ),
  CONSTRAINT entitlement_holds_closed CHECK ((status = 'active') = (closed_at IS NULL)),
  CONSTRAINT entitlement_holds_identity UNIQUE (id, account_id, kind),
  CONSTRAINT entitlement_holds_scope_once UNIQUE (kind, scope_key)
);

-- At most one active hold per (account, kind, scope); also serves "active holds
-- of this account" lookups.
CREATE UNIQUE INDEX entitlement_holds_one_active_idx
  ON public.entitlement_holds (account_id, kind, scope_key)
  WHERE status = 'active';

-- Expiry sweeper candidates.
CREATE INDEX entitlement_holds_due_idx
  ON public.entitlement_holds (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Append-only ledger. Every row moves `amount` between three buckets:
--      grant    +available
--      reserve   available -> reserved
--      settle    reserved  -> consumed
--      release   reserved  -> available   (also used for expiry)
--      revoke   -available
--    `delta` is the net change of the spendable balance (available + reserved):
--    positive for a grant, negative for a settle or a revoke, zero otherwise.
-- ---------------------------------------------------------------------------
CREATE TABLE public.entitlement_ledger (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id      uuid NOT NULL REFERENCES public.accounts(id),
  kind            text NOT NULL,
  entry_type      text NOT NULL
                  CHECK (entry_type IN ('grant', 'reserve', 'settle', 'release', 'revoke')),
  amount          integer NOT NULL CHECK (amount > 0),
  available_delta integer NOT NULL,
  reserved_delta  integer NOT NULL,
  consumed_delta  integer NOT NULL,
  delta           integer GENERATED ALWAYS AS (available_delta + reserved_delta) STORED,
  reason          text NOT NULL,
  idempotency_key text NOT NULL,
  hold_id         uuid,
  ref_type        text,
  ref_id          text,
  actor           text NOT NULL DEFAULT 'system' CHECK (length(actor) BETWEEN 1 AND 128),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT entitlement_ledger_idempotency_key UNIQUE (idempotency_key),
  FOREIGN KEY (account_id, kind)
    REFERENCES public.entitlement_balances (account_id, kind),
  FOREIGN KEY (hold_id, account_id, kind)
    REFERENCES public.entitlement_holds (id, account_id, kind),
  CONSTRAINT entitlement_ledger_hold_link CHECK (
    (entry_type IN ('reserve', 'settle', 'release')) = (hold_id IS NOT NULL)
  ),
  CONSTRAINT entitlement_ledger_deltas CHECK (
    (entry_type = 'grant'
      AND available_delta = amount AND reserved_delta = 0 AND consumed_delta = 0)
    OR (entry_type = 'reserve'
      AND available_delta = -amount AND reserved_delta = amount AND consumed_delta = 0)
    OR (entry_type = 'settle'
      AND available_delta = 0 AND reserved_delta = -amount AND consumed_delta = amount)
    OR (entry_type = 'release'
      AND available_delta = amount AND reserved_delta = -amount AND consumed_delta = 0)
    OR (entry_type = 'revoke'
      AND available_delta = -amount AND reserved_delta = 0 AND consumed_delta = 0)
  ),
  CONSTRAINT entitlement_ledger_reason CHECK (
    (entry_type = 'grant' AND reason IN ('signup', 'referral', 'operator', 'purchase'))
    OR (entry_type IN ('reserve', 'settle', 'release') AND reason IN ('tour_job', 'chat_turn'))
    OR (entry_type = 'revoke' AND reason IN ('abuse', 'operator'))
  )
);

CREATE INDEX entitlement_ledger_account_idx
  ON public.entitlement_ledger (account_id, kind, id);
CREATE UNIQUE INDEX entitlement_ledger_one_reserve_idx
  ON public.entitlement_ledger (hold_id) WHERE entry_type = 'reserve';
CREATE UNIQUE INDEX entitlement_ledger_one_terminal_idx
  ON public.entitlement_ledger (hold_id) WHERE entry_type IN ('settle', 'release');

-- ---------------------------------------------------------------------------
-- 4. Referral codes and attribution (§3.3). No stored counter: caps are counted
--    under the referrer's account lock.
-- ---------------------------------------------------------------------------
CREATE TABLE public.referral_codes (
  account_id uuid PRIMARY KEY REFERENCES public.accounts(id),
  code       text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{2,12}-[0-9A-F]{4,16}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.referrals (
  referee_id  uuid PRIMARY KEY REFERENCES public.accounts(id),   -- one referrer, ever
  referrer_id uuid NOT NULL REFERENCES public.accounts(id),
  code        text NOT NULL,
  -- 'pending' is reserved for a later qualifier (Zalo-verified). The Day 1 rule
  -- decides at signup, so no Day 1 row is ever 'pending'.
  status      text NOT NULL
              CHECK (status IN ('pending', 'rewarded', 'held_review', 'rejected', 'ineligible')),
  hold_reason text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  rewarded_at timestamptz,
  decided_at  timestamptz,
  decided_by  text,
  CONSTRAINT referrals_no_self_referral CHECK (referee_id <> referrer_id),
  CONSTRAINT referrals_rewarded_at CHECK ((status = 'rewarded') = (rewarded_at IS NOT NULL)),
  CONSTRAINT referrals_decision CHECK ((decided_at IS NULL) = (decided_by IS NULL))
);

CREATE INDEX referrals_referrer_status_created_idx
  ON public.referrals (referrer_id, status, created_at);

-- ---------------------------------------------------------------------------
-- 5. Immutability guards. They also bind the table owner, so a bug in a
--    SECURITY DEFINER function cannot rewrite history.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.entitlement__forbid_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% on %.% is not allowed: the table is append-only',
    TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

CREATE TRIGGER entitlement_ledger_append_only
  BEFORE UPDATE OR DELETE ON public.entitlement_ledger
  FOR EACH ROW EXECUTE FUNCTION public.entitlement__forbid_mutation();
CREATE TRIGGER entitlement_ledger_no_truncate
  BEFORE TRUNCATE ON public.entitlement_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION public.entitlement__forbid_mutation();

CREATE TRIGGER entitlement_holds_no_delete
  BEFORE DELETE ON public.entitlement_holds
  FOR EACH ROW EXECUTE FUNCTION public.entitlement__forbid_mutation();
CREATE TRIGGER entitlement_holds_no_truncate
  BEFORE TRUNCATE ON public.entitlement_holds
  FOR EACH STATEMENT EXECUTE FUNCTION public.entitlement__forbid_mutation();

CREATE TRIGGER entitlement_balances_no_delete
  BEFORE DELETE ON public.entitlement_balances
  FOR EACH ROW EXECUTE FUNCTION public.entitlement__forbid_mutation();
CREATE TRIGGER entitlement_balances_no_truncate
  BEFORE TRUNCATE ON public.entitlement_balances
  FOR EACH STATEMENT EXECUTE FUNCTION public.entitlement__forbid_mutation();

CREATE TRIGGER referrals_no_delete
  BEFORE DELETE ON public.referrals
  FOR EACH ROW EXECUTE FUNCTION public.entitlement__forbid_mutation();
CREATE TRIGGER referrals_no_truncate
  BEFORE TRUNCATE ON public.referrals
  FOR EACH STATEMENT EXECUTE FUNCTION public.entitlement__forbid_mutation();

CREATE TRIGGER referral_codes_immutable
  BEFORE UPDATE OR DELETE ON public.referral_codes
  FOR EACH ROW EXECUTE FUNCTION public.entitlement__forbid_mutation();

-- A hold leaves 'active' exactly once and keeps its identity forever.
CREATE FUNCTION public.entitlement__guard_hold_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.status <> 'active' THEN
    RAISE EXCEPTION 'entitlement hold % is terminal (%) and cannot change', OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.id, NEW.account_id, NEW.kind, NEW.amount, NEW.scope_key, NEW.created_at)
       IS DISTINCT FROM
     (OLD.id, OLD.account_id, OLD.kind, OLD.amount, OLD.scope_key, OLD.created_at)
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'entitlement hold % identity is immutable', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER entitlement_holds_guard_update
  BEFORE UPDATE ON public.entitlement_holds
  FOR EACH ROW EXECUTE FUNCTION public.entitlement__guard_hold_update();

-- The referrer never changes (Moon2 M3) and only a held row can be decided.
CREATE FUNCTION public.entitlement__guard_referral_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF (NEW.referee_id, NEW.referrer_id, NEW.code, NEW.created_at)
       IS DISTINCT FROM (OLD.referee_id, OLD.referrer_id, OLD.code, OLD.created_at) THEN
    RAISE EXCEPTION 'referral attribution for % is immutable', OLD.referee_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status NOT IN ('held_review', 'pending') THEN
    RAISE EXCEPTION 'referral for % is terminal (%) and cannot change', OLD.referee_id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER referrals_guard_update
  BEFORE UPDATE ON public.referrals
  FOR EACH ROW EXECUTE FUNCTION public.entitlement__guard_referral_update();

-- ---------------------------------------------------------------------------
-- 6. Drift check (§3.2). Must always be empty. Runs after the concurrency tests
--    and nightly; any row is an alert.
-- ---------------------------------------------------------------------------
CREATE VIEW public.entitlement_drift AS
WITH ledger_totals AS (
  SELECT l.account_id, l.kind,
         SUM(l.available_delta)::bigint AS available,
         SUM(l.reserved_delta)::bigint  AS reserved,
         SUM(l.consumed_delta)::bigint  AS consumed
    FROM public.entitlement_ledger l
   GROUP BY l.account_id, l.kind
),
hold_totals AS (
  SELECT h.account_id, h.kind,
         COALESCE(SUM(h.amount) FILTER (WHERE h.status = 'active'), 0)::bigint  AS reserved,
         COALESCE(SUM(h.amount) FILTER (WHERE h.status = 'settled'), 0)::bigint AS consumed
    FROM public.entitlement_holds h
   GROUP BY h.account_id, h.kind
),
keys AS (
  SELECT account_id, kind FROM public.entitlement_balances
  UNION
  SELECT account_id, kind FROM ledger_totals
  UNION
  SELECT account_id, kind FROM hold_totals
),
hold_entries AS (
  SELECT l.hold_id,
         COUNT(*) FILTER (WHERE l.entry_type = 'reserve') AS reserve_entries,
         COUNT(*) FILTER (WHERE l.entry_type = 'settle')  AS settle_entries,
         COUNT(*) FILTER (WHERE l.entry_type = 'release') AS release_entries,
         MIN(l.amount) AS min_amount,
         MAX(l.amount) AS max_amount
    FROM public.entitlement_ledger l
   WHERE l.hold_id IS NOT NULL
   GROUP BY l.hold_id
)
-- 6a. balance cache = ledger sums = hold sums
SELECT 'balance_mismatch'::text AS problem,
       k.account_id,
       k.kind,
       NULL::uuid AS hold_id,
       format('balance=(%s,%s,%s) ledger=(%s,%s,%s) holds=(reserved %s, consumed %s)',
              b.available, b.reserved, b.consumed,
              COALESCE(l.available, 0), COALESCE(l.reserved, 0), COALESCE(l.consumed, 0),
              COALESCE(h.reserved, 0), COALESCE(h.consumed, 0)) AS detail
  FROM keys k
  LEFT JOIN public.entitlement_balances b
         ON b.account_id = k.account_id AND b.kind = k.kind
  LEFT JOIN ledger_totals l ON l.account_id = k.account_id AND l.kind = k.kind
  LEFT JOIN hold_totals h   ON h.account_id = k.account_id AND h.kind = k.kind
 WHERE b.account_id IS NULL
    OR b.available <> COALESCE(l.available, 0)
    OR b.reserved  <> COALESCE(l.reserved, 0)
    OR b.consumed  <> COALESCE(l.consumed, 0)
    OR b.reserved  <> COALESCE(h.reserved, 0)
    OR b.consumed  <> COALESCE(h.consumed, 0)
UNION ALL
-- 6b. each hold has exactly one equal reserve entry and the terminal entry its
--     status requires (catches errors that cancel out in the sums)
SELECT 'hold_entry_mismatch'::text,
       h.account_id,
       h.kind,
       h.id,
       format('status=%s amount=%s reserve=%s settle=%s release=%s',
              h.status, h.amount,
              COALESCE(e.reserve_entries, 0), COALESCE(e.settle_entries, 0),
              COALESCE(e.release_entries, 0))
  FROM public.entitlement_holds h
  LEFT JOIN hold_entries e ON e.hold_id = h.id
 WHERE COALESCE(e.reserve_entries, 0) <> 1
    OR e.min_amount <> h.amount
    OR e.max_amount <> h.amount
    OR COALESCE(e.settle_entries, 0)  <> (CASE WHEN h.status = 'settled' THEN 1 ELSE 0 END)
    OR COALESCE(e.release_entries, 0)
         <> (CASE WHEN h.status IN ('released', 'expired') THEN 1 ELSE 0 END)
UNION ALL
-- 6c. a rewarded referral and its grant exist together (Moon2 M1)
SELECT 'referral_reward_mismatch'::text,
       COALESCE(r.referrer_id, g.account_id),
       'tour_credit'::text,
       NULL::uuid,
       format('referee=%s status=%s grant=%s',
              COALESCE(r.referee_id::text, g.ref_id), COALESCE(r.status, 'missing'),
              CASE WHEN g.id IS NULL THEN 'missing' ELSE 'present' END)
  FROM (SELECT * FROM public.referrals WHERE status = 'rewarded') r
  FULL JOIN (SELECT * FROM public.entitlement_ledger
              WHERE entry_type = 'grant' AND reason = 'referral') g
         ON g.idempotency_key = 'referral:' || r.referee_id::text
        AND g.account_id = r.referrer_id
 WHERE r.referee_id IS NULL OR g.id IS NULL OR g.kind <> 'tour_credit';

-- ---------------------------------------------------------------------------
-- 7. Internal helpers (no runtime role may execute these)
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.entitlement__require_read_committed()
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'entitlement functions require READ COMMITTED isolation (got %)',
      current_setting('transaction_isolation')
      USING ERRCODE = 'feature_not_supported';
  END IF;
END;
$$;

CREATE FUNCTION public.entitlement__config_int(p_key text)
RETURNS integer
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_value jsonb;
  v_int   integer;
BEGIN
  SELECT c.value INTO v_value FROM public.app_config c WHERE c.key = p_key;
  IF v_value IS NULL OR jsonb_typeof(v_value) <> 'number' THEN
    RAISE EXCEPTION 'app_config.% must be a number', p_key;
  END IF;
  v_int := (v_value #>> '{}')::integer;
  IF v_int < 0 THEN
    RAISE EXCEPTION 'app_config.% must not be negative', p_key;
  END IF;
  RETURN v_int;
END;
$$;

-- Appends one ledger row with the deltas its entry type implies.
-- Returns false when the idempotency key already exists.
CREATE FUNCTION public.entitlement__ledger_append(
  p_account    uuid,
  p_kind       text,
  p_entry_type text,
  p_amount     integer,
  p_reason     text,
  p_key        text,
  p_hold       uuid,
  p_actor      text,
  p_ref_type   text,
  p_ref_id     text
)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  INSERT INTO public.entitlement_ledger (
    account_id, kind, entry_type, amount,
    available_delta, reserved_delta, consumed_delta,
    reason, idempotency_key, hold_id, actor, ref_type, ref_id
  )
  VALUES (
    p_account, p_kind, p_entry_type, p_amount,
    CASE p_entry_type
      WHEN 'grant' THEN p_amount WHEN 'release' THEN p_amount
      WHEN 'reserve' THEN -p_amount WHEN 'revoke' THEN -p_amount ELSE 0 END,
    CASE p_entry_type
      WHEN 'reserve' THEN p_amount
      WHEN 'settle' THEN -p_amount WHEN 'release' THEN -p_amount ELSE 0 END,
    CASE p_entry_type WHEN 'settle' THEN p_amount ELSE 0 END,
    p_reason, p_key, p_hold, p_actor, p_ref_type, p_ref_id
  )
  ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN FOUND;
END;
$$;

-- Claims an ops request id. A repeat with the same operation, actor and payload
-- returns the saved outcome; anything else under that id is a conflict.
CREATE FUNCTION public.entitlement__audit_claim(
  p_request_id   text,
  p_actor        text,
  p_action       text,
  p_subject_type text,
  p_subject_id   text,
  p_digest       bytea,
  p_result_ref   text,
  p_detail       jsonb
)
RETURNS TABLE (claimed boolean, request_conflict boolean, saved_detail jsonb)
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_action text;
  v_digest bytea;
  v_detail jsonb;
BEGIN
  INSERT INTO public.audit_events (
    actor, action, subject_type, subject_id, request_id, input_digest, result_ref, detail
  )
  VALUES (
    p_actor, p_action, p_subject_type, p_subject_id, p_request_id, p_digest, p_result_ref, p_detail
  )
  ON CONFLICT (request_id) DO NOTHING;
  IF FOUND THEN
    RETURN QUERY SELECT true, false, p_detail;
    RETURN;
  END IF;

  SELECT e.action, e.input_digest, e.detail
    INTO v_action, v_digest, v_detail
    FROM public.audit_events e
   WHERE e.request_id = p_request_id;

  RETURN QUERY SELECT
    false,
    (v_action IS DISTINCT FROM p_action OR v_digest IS DISTINCT FROM p_digest),
    v_detail;
END;
$$;

CREATE FUNCTION public.entitlement__check_ops_request(p_request_id text, p_actor text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_request_id IS NULL OR p_request_id !~ '^[A-Za-z0-9_.:-]{8,128}$' THEN
    RAISE EXCEPTION 'ops request id must match [A-Za-z0-9_.:-]{8,128}'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_actor IS NULL OR length(btrim(p_actor)) = 0 OR length(p_actor) > 128 THEN
    RAISE EXCEPTION 'ops actor is required (1-128 characters)'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. entitlement_grant: INTERNAL mint. Never granted to a runtime role.
--    Returns true when the grant was applied, false on an identical replay.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.entitlement_grant(
  p_account  uuid,
  p_kind     text,
  p_amount   integer,
  p_reason   text,
  p_key      text,
  p_actor    text DEFAULT 'system',
  p_ref_type text DEFAULT NULL,
  p_ref_id   text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_existing public.entitlement_ledger%ROWTYPE;
BEGIN
  PERFORM public.entitlement__require_read_committed();

  IF p_account IS NULL OR p_kind IS NULL
     OR p_kind NOT IN ('tour_credit', 'chat_message') THEN
    RAISE EXCEPTION 'entitlement_grant: invalid account or kind'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'entitlement_grant: amount must be positive'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_key IS NULL OR length(p_key) NOT BETWEEN 1 AND 255 THEN
    RAISE EXCEPTION 'entitlement_grant: idempotency key is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'entitlement_grant: account % not found', p_account
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  INSERT INTO public.entitlement_balances (account_id, kind)
  VALUES (p_account, p_kind)
  ON CONFLICT (account_id, kind) DO NOTHING;
  PERFORM 1 FROM public.entitlement_balances b
   WHERE b.account_id = p_account AND b.kind = p_kind
     FOR UPDATE;

  IF NOT public.entitlement__ledger_append(
       p_account, p_kind, 'grant', p_amount, p_reason, p_key, NULL,
       COALESCE(p_actor, 'system'), p_ref_type, p_ref_id) THEN
    SELECT * INTO v_existing
      FROM public.entitlement_ledger l
     WHERE l.idempotency_key = p_key;
    IF (v_existing.account_id, v_existing.kind, v_existing.entry_type,
        v_existing.amount, v_existing.reason)
         IS DISTINCT FROM (p_account, p_kind, 'grant', p_amount, p_reason) THEN
      RAISE EXCEPTION 'entitlement_grant: idempotency key % was used for a different grant', p_key
        USING ERRCODE = 'unique_violation';
    END IF;
    RETURN false;
  END IF;

  UPDATE public.entitlement_balances b
     SET available = b.available + p_amount, updated_at = now()
   WHERE b.account_id = p_account AND b.kind = p_kind;
  RETURN true;
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. entitlement_reserve: hold one unit for a scope. Idempotent per scope.
--    outcome: reserved | replay_active | replay_settled | replay_released
--             | replay_expired | insufficient | scope_conflict | account_ineligible
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.entitlement_reserve(
  p_account     uuid,
  p_kind        text,
  p_scope_key   text,
  p_amount      integer DEFAULT 1,
  p_ttl_seconds integer DEFAULT NULL
)
RETURNS TABLE (
  outcome         text,
  hold_id         uuid,
  hold_status     text,
  hold_expires_at timestamptz,
  available_after integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account_status text;
  v_bal            public.entitlement_balances%ROWTYPE;
  v_has_balance    boolean;
  v_hold           public.entitlement_holds%ROWTYPE;
  v_purpose        text;
  v_ttl            integer;
  v_expires        timestamptz;
BEGIN
  PERFORM public.entitlement__require_read_committed();

  IF p_account IS NULL OR p_kind IS NULL
     OR p_kind NOT IN ('tour_credit', 'chat_message') THEN
    RAISE EXCEPTION 'entitlement_reserve: invalid account or kind'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_amount IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'entitlement_reserve: amount must be 1'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_kind = 'tour_credit' THEN
    v_purpose := 'tour_job';
    IF p_ttl_seconds IS NOT NULL THEN
      RAISE EXCEPTION 'entitlement_reserve: tour credit holds do not expire'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  ELSE
    v_purpose := 'chat_turn';
    v_ttl := COALESCE(p_ttl_seconds, public.entitlement__config_int('chat_hold_ttl_seconds'));
    IF v_ttl NOT BETWEEN 1 AND 600 THEN
      RAISE EXCEPTION 'entitlement_reserve: chat hold ttl must be 1-600 seconds'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;
  IF p_scope_key IS NULL
     OR p_scope_key !~ ('^' || v_purpose || ':[A-Za-z0-9_-]{1,128}$') THEN
    RAISE EXCEPTION 'entitlement_reserve: scope key must be %:<id>', v_purpose
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- 1. account, 2. balance
  SELECT a.status INTO v_account_status
    FROM public.accounts a
   WHERE a.id = p_account
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'account_ineligible'::text, NULL::uuid, NULL::text,
                        NULL::timestamptz, NULL::integer;
    RETURN;
  END IF;

  SELECT * INTO v_bal
    FROM public.entitlement_balances b
   WHERE b.account_id = p_account AND b.kind = p_kind
     FOR UPDATE;
  v_has_balance := FOUND;

  -- A scope is reserved once. A replay reports the original hold.
  SELECT * INTO v_hold
    FROM public.entitlement_holds h
   WHERE h.kind = p_kind AND h.scope_key = p_scope_key;
  IF FOUND THEN
    IF v_hold.account_id <> p_account OR v_hold.amount <> p_amount THEN
      RETURN QUERY SELECT 'scope_conflict'::text, NULL::uuid, NULL::text,
                          NULL::timestamptz, NULL::integer;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'replay_' || v_hold.status, v_hold.id, v_hold.status,
                        v_hold.expires_at, v_bal.available;
    RETURN;
  END IF;

  IF v_account_status <> 'verified' THEN
    RETURN QUERY SELECT 'account_ineligible'::text, NULL::uuid, NULL::text,
                        NULL::timestamptz, NULL::integer;
    RETURN;
  END IF;

  IF NOT v_has_balance OR v_bal.available < p_amount THEN
    RETURN QUERY SELECT 'insufficient'::text, NULL::uuid, NULL::text,
                        NULL::timestamptz, COALESCE(v_bal.available, 0);
    RETURN;
  END IF;

  -- Wall time after the locks, so time spent waiting does not eat the TTL.
  IF v_ttl IS NOT NULL THEN
    v_expires := clock_timestamp() + make_interval(secs => v_ttl);
  END IF;

  INSERT INTO public.entitlement_holds (account_id, kind, amount, scope_key, expires_at)
  VALUES (p_account, p_kind, p_amount, p_scope_key, v_expires)
  ON CONFLICT (kind, scope_key) DO NOTHING
  RETURNING * INTO v_hold;
  IF NOT FOUND THEN
    -- Another account reserved this scope while we waited.
    RETURN QUERY SELECT 'scope_conflict'::text, NULL::uuid, NULL::text,
                        NULL::timestamptz, NULL::integer;
    RETURN;
  END IF;

  IF NOT public.entitlement__ledger_append(
       p_account, p_kind, 'reserve', p_amount, v_purpose,
       'reserve:' || v_hold.id::text, v_hold.id, 'system', NULL, NULL) THEN
    RAISE EXCEPTION 'entitlement_reserve: ledger key collision for hold %', v_hold.id;
  END IF;

  UPDATE public.entitlement_balances b
     SET available = b.available - p_amount,
         reserved  = b.reserved + p_amount,
         updated_at = now()
   WHERE b.account_id = p_account AND b.kind = p_kind
  RETURNING * INTO v_bal;

  RETURN QUERY SELECT 'reserved'::text, v_hold.id, v_hold.status,
                      v_hold.expires_at, v_bal.available;
END;
$$;

-- ---------------------------------------------------------------------------
-- 10. entitlement_settle: consume an active, unexpired hold.
--     outcome: settled | replay_settled | hold_released | hold_expired | not_found
--     A refusal writes nothing. `hold_expired` covers both a hold already swept
--     and one past its expiry that is still 'active' (release it or let the
--     sweeper do so).
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.entitlement_settle(
  p_account uuid,
  p_hold_id uuid
)
RETURNS TABLE (outcome text, hold_id uuid, hold_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_owner uuid;
  v_kind  text;
  v_hold  public.entitlement_holds%ROWTYPE;
BEGIN
  PERFORM public.entitlement__require_read_committed();

  -- Immutable identifiers, read without a lock.
  SELECT h.account_id, h.kind INTO v_owner, v_kind
    FROM public.entitlement_holds h
   WHERE h.id = p_hold_id;
  IF NOT FOUND OR p_account IS NULL OR v_owner <> p_account THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = v_owner FOR NO KEY UPDATE;
  PERFORM 1 FROM public.entitlement_balances b
   WHERE b.account_id = v_owner AND b.kind = v_kind
     FOR UPDATE;
  SELECT * INTO v_hold
    FROM public.entitlement_holds h
   WHERE h.id = p_hold_id
     FOR UPDATE;

  IF v_hold.status = 'settled' THEN
    RETURN QUERY SELECT 'replay_settled'::text, v_hold.id, v_hold.status;
    RETURN;
  ELSIF v_hold.status = 'released' THEN
    RETURN QUERY SELECT 'hold_released'::text, v_hold.id, v_hold.status;
    RETURN;
  ELSIF v_hold.status = 'expired' THEN
    RETURN QUERY SELECT 'hold_expired'::text, v_hold.id, v_hold.status;
    RETURN;
  END IF;

  IF v_hold.expires_at IS NOT NULL AND clock_timestamp() >= v_hold.expires_at THEN
    RETURN QUERY SELECT 'hold_expired'::text, v_hold.id, v_hold.status;
    RETURN;
  END IF;

  UPDATE public.entitlement_holds h
     SET status = 'settled', closed_at = clock_timestamp(), closed_reason = 'settled'
   WHERE h.id = v_hold.id;

  IF NOT public.entitlement__ledger_append(
       v_hold.account_id, v_hold.kind, 'settle', v_hold.amount,
       CASE v_hold.kind WHEN 'tour_credit' THEN 'tour_job' ELSE 'chat_turn' END,
       'settle:' || v_hold.id::text, v_hold.id, 'system', NULL, NULL) THEN
    RAISE EXCEPTION 'entitlement_settle: ledger key collision for hold %', v_hold.id;
  END IF;

  UPDATE public.entitlement_balances b
     SET reserved = b.reserved - v_hold.amount,
         consumed = b.consumed + v_hold.amount,
         updated_at = now()
   WHERE b.account_id = v_hold.account_id AND b.kind = v_hold.kind;

  RETURN QUERY SELECT 'settled'::text, v_hold.id, 'settled'::text;
END;
$$;

-- ---------------------------------------------------------------------------
-- 11. entitlement_release: return an active hold to the available balance.
--     A hold past its expiry closes as 'expired', otherwise as 'released'.
--     outcome: released | expired | replay_released | replay_expired
--              | hold_settled | not_found
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.entitlement_release(
  p_account uuid,
  p_hold_id uuid,
  p_reason  text DEFAULT NULL
)
RETURNS TABLE (outcome text, hold_id uuid, hold_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_owner  uuid;
  v_kind   text;
  v_hold   public.entitlement_holds%ROWTYPE;
  v_status text;
BEGIN
  PERFORM public.entitlement__require_read_committed();

  IF p_reason IS NOT NULL AND p_reason !~ '^[a-z0-9_]{1,64}$' THEN
    RAISE EXCEPTION 'entitlement_release: reason must match [a-z0-9_]{1,64}'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT h.account_id, h.kind INTO v_owner, v_kind
    FROM public.entitlement_holds h
   WHERE h.id = p_hold_id;
  IF NOT FOUND OR p_account IS NULL OR v_owner <> p_account THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = v_owner FOR NO KEY UPDATE;
  PERFORM 1 FROM public.entitlement_balances b
   WHERE b.account_id = v_owner AND b.kind = v_kind
     FOR UPDATE;
  SELECT * INTO v_hold
    FROM public.entitlement_holds h
   WHERE h.id = p_hold_id
     FOR UPDATE;

  IF v_hold.status = 'settled' THEN
    RETURN QUERY SELECT 'hold_settled'::text, v_hold.id, v_hold.status;
    RETURN;
  ELSIF v_hold.status IN ('released', 'expired') THEN
    RETURN QUERY SELECT 'replay_' || v_hold.status, v_hold.id, v_hold.status;
    RETURN;
  END IF;

  v_status := CASE
    WHEN v_hold.expires_at IS NOT NULL AND clock_timestamp() >= v_hold.expires_at
      THEN 'expired'
    ELSE 'released'
  END;

  UPDATE public.entitlement_holds h
     SET status = v_status, closed_at = clock_timestamp(),
         closed_reason = COALESCE(p_reason, v_status)
   WHERE h.id = v_hold.id;

  IF NOT public.entitlement__ledger_append(
       v_hold.account_id, v_hold.kind, 'release', v_hold.amount,
       CASE v_hold.kind WHEN 'tour_credit' THEN 'tour_job' ELSE 'chat_turn' END,
       'release:' || v_hold.id::text, v_hold.id, 'system', NULL, NULL) THEN
    RAISE EXCEPTION 'entitlement_release: ledger key collision for hold %', v_hold.id;
  END IF;

  UPDATE public.entitlement_balances b
     SET reserved  = b.reserved - v_hold.amount,
         available = b.available + v_hold.amount,
         updated_at = now()
   WHERE b.account_id = v_hold.account_id AND b.kind = v_hold.kind;

  RETURN QUERY SELECT v_status, v_hold.id, v_status;
END;
$$;

-- ---------------------------------------------------------------------------
-- 12. entitlement_expire_due: sweeper (ops timer). Scans candidates without
--     locks, then closes each in ascending account order under the normal locks.
--     Returns the number of holds it expired.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.entitlement_expire_due(p_limit integer DEFAULT 100)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_candidate record;
  v_outcome   text;
  v_count     integer := 0;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'entitlement_expire_due: limit must be 1-1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  FOR v_candidate IN
    SELECT h.id, h.account_id
      FROM public.entitlement_holds h
     WHERE h.status = 'active'
       AND h.expires_at IS NOT NULL
       AND h.expires_at <= clock_timestamp()
     ORDER BY h.account_id, h.kind, h.id
     LIMIT p_limit
  LOOP
    SELECT r.outcome INTO v_outcome
      FROM public.entitlement_release(v_candidate.account_id, v_candidate.id, 'expired_sweep') r;
    IF v_outcome = 'expired' THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- 13. entitlement_operator_grant: audited, bounded operator grant (ops only).
--     Ledger key is server-generated: operator:<request id>.
--     outcome: granted | account_ineligible | not_found | request_conflict
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.entitlement_operator_grant(
  p_request_id text,
  p_actor      text,
  p_account    uuid,
  p_kind       text,
  p_amount     integer,
  p_note       text DEFAULT NULL
)
RETURNS TABLE (outcome text, replayed boolean, amount integer, available integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account_status text;
  v_max            integer;
  v_outcome        text;
  v_digest         bytea;
  v_claim          record;
  v_available      integer;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  PERFORM public.entitlement__check_ops_request(p_request_id, p_actor);

  IF p_account IS NULL OR p_kind IS NULL
     OR p_kind NOT IN ('tour_credit', 'chat_message') THEN
    RAISE EXCEPTION 'entitlement_operator_grant: invalid account or kind'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_max := public.entitlement__config_int(
    CASE p_kind WHEN 'tour_credit' THEN 'operator_adjust_max_tour_credits'
                ELSE 'operator_adjust_max_chat_messages' END);
  IF p_amount IS NULL OR p_amount NOT BETWEEN 1 AND v_max THEN
    RAISE EXCEPTION 'entitlement_operator_grant: amount must be 1-% for %', v_max, p_kind
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_note IS NOT NULL AND length(p_note) > 500 THEN
    RAISE EXCEPTION 'entitlement_operator_grant: note is limited to 500 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT a.status INTO v_account_status
    FROM public.accounts a
   WHERE a.id = p_account
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, false, 0, NULL::integer;
    RETURN;
  END IF;

  INSERT INTO public.entitlement_balances (account_id, kind)
  VALUES (p_account, p_kind)
  ON CONFLICT (account_id, kind) DO NOTHING;
  PERFORM 1 FROM public.entitlement_balances b
   WHERE b.account_id = p_account AND b.kind = p_kind
     FOR UPDATE;

  v_outcome := CASE WHEN v_account_status = 'verified' THEN 'granted'
                    ELSE 'account_ineligible' END;
  v_digest := sha256(convert_to(concat_ws(E'\x1f',
    'entitlement_operator_grant', p_actor, p_account::text, p_kind, p_amount::text,
    COALESCE(p_note, '')), 'UTF8'));

  SELECT * INTO v_claim
    FROM public.entitlement__audit_claim(
      p_request_id, p_actor, 'entitlement_operator_grant', 'account', p_account::text,
      v_digest, 'ledger:operator:' || p_request_id,
      jsonb_build_object('outcome', v_outcome, 'kind', p_kind, 'amount', p_amount,
                         'note', p_note));

  SELECT b.available INTO v_available
    FROM public.entitlement_balances b
   WHERE b.account_id = p_account AND b.kind = p_kind;

  IF NOT v_claim.claimed THEN
    IF v_claim.request_conflict THEN
      RETURN QUERY SELECT 'request_conflict'::text, false, 0, v_available;
    ELSE
      RETURN QUERY SELECT v_claim.saved_detail ->> 'outcome', true,
        CASE WHEN v_claim.saved_detail ->> 'outcome' = 'granted' THEN p_amount ELSE 0 END,
        v_available;
    END IF;
    RETURN;
  END IF;

  IF v_outcome <> 'granted' THEN
    RETURN QUERY SELECT v_outcome, false, 0, v_available;
    RETURN;
  END IF;

  IF NOT public.entitlement_grant(
       p_account, p_kind, p_amount, 'operator', 'operator:' || p_request_id,
       p_actor, 'ops_request', p_request_id) THEN
    RAISE EXCEPTION 'entitlement_operator_grant: ledger key operator:% already exists', p_request_id;
  END IF;

  RETURN QUERY SELECT 'granted'::text, false, p_amount, v_available + p_amount;
END;
$$;

-- ---------------------------------------------------------------------------
-- 14. entitlement_revoke: audited, bounded operator clawback (ops only).
--     Debits the available balance only; never touches reserved or consumed.
--     outcome: revoked | insufficient | not_found | request_conflict
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.entitlement_revoke(
  p_request_id text,
  p_actor      text,
  p_account    uuid,
  p_kind       text,
  p_amount     integer,
  p_reason     text DEFAULT 'abuse',
  p_note       text DEFAULT NULL
)
RETURNS TABLE (outcome text, replayed boolean, amount integer, available integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_max       integer;
  v_available integer;
  v_outcome   text;
  v_digest    bytea;
  v_claim     record;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  PERFORM public.entitlement__check_ops_request(p_request_id, p_actor);

  IF p_account IS NULL OR p_kind IS NULL
     OR p_kind NOT IN ('tour_credit', 'chat_message') THEN
    RAISE EXCEPTION 'entitlement_revoke: invalid account or kind'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('abuse', 'operator') THEN
    RAISE EXCEPTION 'entitlement_revoke: reason must be abuse or operator'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_max := public.entitlement__config_int(
    CASE p_kind WHEN 'tour_credit' THEN 'operator_adjust_max_tour_credits'
                ELSE 'operator_adjust_max_chat_messages' END);
  IF p_amount IS NULL OR p_amount NOT BETWEEN 1 AND v_max THEN
    RAISE EXCEPTION 'entitlement_revoke: amount must be 1-% for %', v_max, p_kind
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_note IS NOT NULL AND length(p_note) > 500 THEN
    RAISE EXCEPTION 'entitlement_revoke: note is limited to 500 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM 1 FROM public.accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, false, 0, NULL::integer;
    RETURN;
  END IF;

  SELECT b.available INTO v_available
    FROM public.entitlement_balances b
   WHERE b.account_id = p_account AND b.kind = p_kind
     FOR UPDATE;
  v_available := COALESCE(v_available, 0);

  v_outcome := CASE WHEN v_available >= p_amount THEN 'revoked' ELSE 'insufficient' END;
  v_digest := sha256(convert_to(concat_ws(E'\x1f',
    'entitlement_revoke', p_actor, p_account::text, p_kind, p_amount::text, p_reason,
    COALESCE(p_note, '')), 'UTF8'));

  SELECT * INTO v_claim
    FROM public.entitlement__audit_claim(
      p_request_id, p_actor, 'entitlement_revoke', 'account', p_account::text,
      v_digest, 'ledger:revoke:' || p_request_id,
      jsonb_build_object('outcome', v_outcome, 'kind', p_kind, 'amount', p_amount,
                         'reason', p_reason, 'note', p_note));

  IF NOT v_claim.claimed THEN
    IF v_claim.request_conflict THEN
      RETURN QUERY SELECT 'request_conflict'::text, false, 0, v_available;
    ELSE
      RETURN QUERY SELECT v_claim.saved_detail ->> 'outcome', true,
        CASE WHEN v_claim.saved_detail ->> 'outcome' = 'revoked' THEN p_amount ELSE 0 END,
        v_available;
    END IF;
    RETURN;
  END IF;

  IF v_outcome <> 'revoked' THEN
    RETURN QUERY SELECT v_outcome, false, 0, v_available;
    RETURN;
  END IF;

  IF NOT public.entitlement__ledger_append(
       p_account, p_kind, 'revoke', p_amount, p_reason, 'revoke:' || p_request_id,
       NULL, p_actor, 'ops_request', p_request_id) THEN
    RAISE EXCEPTION 'entitlement_revoke: ledger key revoke:% already exists', p_request_id;
  END IF;

  UPDATE public.entitlement_balances b
     SET available = b.available - p_amount, updated_at = now()
   WHERE b.account_id = p_account AND b.kind = p_kind;

  RETURN QUERY SELECT 'revoked'::text, false, p_amount, v_available - p_amount;
END;
$$;

-- ---------------------------------------------------------------------------
-- 15. account_complete_signup (§3.3): one transaction that completes a pending,
--     verified account, claims its canonical identity, grants the signup
--     allowance and settles the first-touch referral.
--
--     The referral code and abuse hashes are read from the snapshot frozen by
--     auth_bootstrap_pending_account, never from the caller. The caller supplies
--     only the HMAC of the canonical email (the pepper lives in the app) and the
--     account's own precomputed referral code.
--
--     outcome: verified | verified_no_grant | suspended | not_verified
--              | not_found | code_collision
--     `replayed` is true when the account was already completed; the original
--     result is returned and nothing is granted again.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.account_complete_signup(
  p_account       uuid,
  p_identity_hash bytea,
  p_verified_via  text,
  p_own_code      text
)
RETURNS TABLE (
  outcome         text,
  replayed        boolean,
  grant_status    text,
  tour_credits    integer,
  chat_messages   integer,
  referral_status text,
  referral_code   text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_acct          public.accounts%ROWTYPE;
  v_referrer_row  public.accounts%ROWTYPE;
  v_ref_code      text;
  v_ref_code_now  text;
  v_referrer      uuid;
  v_lock_id       uuid;
  v_claim_owner   uuid;
  v_own_code      text;
  v_hex           text;
  v_tour          integer;
  v_chat          integer;
  v_reward        integer;
  v_cap_total     integer;
  v_cap_daily     integer;
  v_rewarded      integer;
  v_recent        integer;
  v_shared        integer;
  v_status        text;
  v_hold_reason   text;
BEGIN
  PERFORM public.entitlement__require_read_committed();

  IF p_account IS NULL THEN
    RAISE EXCEPTION 'account_complete_signup: account is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_identity_hash IS NULL OR octet_length(p_identity_hash) <> 32 THEN
    RAISE EXCEPTION 'account_complete_signup: identity hash must be 32 bytes'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_verified_via IS NULL OR p_verified_via NOT IN ('email_otp', 'google') THEN
    RAISE EXCEPTION 'account_complete_signup: verified_via must be email_otp or google'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_own_code IS NULL OR p_own_code !~ '^[A-Z0-9]{2,12}-[0-9A-F]{4,16}$' THEN
    RAISE EXCEPTION 'account_complete_signup: own referral code is malformed'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- 1. Resolve the referrer from the immutable first-touch snapshot, unlocked.
  SELECT a.signup_ref_code INTO v_ref_code
    FROM public.accounts a
   WHERE a.id = p_account;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, false, NULL::text, 0, 0, NULL::text, NULL::text;
    RETURN;
  END IF;
  v_ref_code := NULLIF(
    regexp_replace(upper(btrim(COALESCE(v_ref_code, ''))), '[^A-Z0-9-]', '', 'g'), '');
  IF v_ref_code IS NOT NULL THEN
    SELECT c.account_id INTO v_referrer
      FROM public.referral_codes c
     WHERE c.code = v_ref_code;
  END IF;
  IF v_referrer = p_account THEN
    v_referrer := NULL;                       -- same-account self-referral
  END IF;

  -- 2. Lock both account rows in ascending id order.
  FOR v_lock_id IN
    SELECT t.id
      FROM unnest(ARRAY[p_account, v_referrer]) AS t(id)
     WHERE t.id IS NOT NULL
     ORDER BY t.id
  LOOP
    PERFORM 1 FROM public.accounts a WHERE a.id = v_lock_id FOR NO KEY UPDATE;
  END LOOP;

  -- 3. Revalidate under the lock.
  SELECT * INTO v_acct FROM public.accounts a WHERE a.id = p_account;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, false, NULL::text, 0, 0, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF v_acct.status = 'suspended' THEN
    RETURN QUERY SELECT 'suspended'::text, false, v_acct.grant_status, 0, 0,
                        NULL::text, NULL::text;
    RETURN;
  END IF;

  IF v_acct.status = 'verified' THEN
    -- Replay: report the original result from the stored records.
    RETURN QUERY
    SELECT CASE WHEN v_acct.grant_status = 'granted' THEN 'verified'
                ELSE 'verified_no_grant' END,
           true,
           v_acct.grant_status,
           COALESCE((SELECT SUM(l.amount)::integer FROM public.entitlement_ledger l
                      WHERE l.account_id = p_account AND l.kind = 'tour_credit'
                        AND l.entry_type = 'grant' AND l.reason = 'signup'), 0),
           COALESCE((SELECT SUM(l.amount)::integer FROM public.entitlement_ledger l
                      WHERE l.account_id = p_account AND l.kind = 'chat_message'
                        AND l.entry_type = 'grant' AND l.reason = 'signup'), 0),
           (SELECT r.status FROM public.referrals r WHERE r.referee_id = p_account),
           (SELECT c.code FROM public.referral_codes c WHERE c.account_id = p_account);
    RETURN;
  END IF;

  -- Pending. The first-touch snapshot must not have moved while we waited.
  v_ref_code_now := NULLIF(
    regexp_replace(upper(btrim(COALESCE(v_acct.signup_ref_code, ''))), '[^A-Z0-9-]', '', 'g'), '');
  IF v_ref_code_now IS DISTINCT FROM v_ref_code THEN
    RAISE EXCEPTION 'account_complete_signup: first-touch snapshot changed; retry'
      USING ERRCODE = 'serialization_failure';
  END IF;

  -- The account must be bound to a provider record whose email is verified.
  IF v_acct.auth_user_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.ba_user u
        WHERE u.id = v_acct.auth_user_id AND u.email_verified) THEN
    RETURN QUERY SELECT 'not_verified'::text, false, NULL::text, 0, 0, NULL::text, NULL::text;
    RETURN;
  END IF;

  -- Everything below is one subtransaction so a referral-code collision leaves
  -- no trace and the caller can retry with a fresh salt.
  BEGIN
    -- 4. A canonical identity is claimed once, forever.
    INSERT INTO public.identity_claims (kind, value_hash, account_id)
    VALUES ('email', p_identity_hash, p_account)
    ON CONFLICT (kind, value_hash) DO NOTHING;
    IF FOUND THEN
      v_claim_owner := p_account;
    ELSE
      SELECT c.account_id INTO v_claim_owner
        FROM public.identity_claims c
       WHERE c.kind = 'email' AND c.value_hash = p_identity_hash;
    END IF;

    IF v_claim_owner <> p_account THEN
      -- An alias of an identity that already earned: the account works, but it
      -- gets no allowance and does not count as a referral.
      UPDATE public.accounts a
         SET status = 'verified', verified_at = now(), verified_via = p_verified_via,
             grant_status = 'duplicate_identity', updated_at = now()
       WHERE a.id = p_account;
      IF v_referrer IS NOT NULL THEN
        INSERT INTO public.referrals (referee_id, referrer_id, code, status, hold_reason)
        VALUES (p_account, v_referrer, v_ref_code, 'ineligible',
                CASE WHEN v_claim_owner = v_referrer THEN 'self_referral'
                     ELSE 'duplicate_identity' END)
        ON CONFLICT (referee_id) DO NOTHING;
      END IF;
      RETURN QUERY SELECT 'verified_no_grant'::text, false, 'duplicate_identity'::text, 0, 0,
                          CASE WHEN v_referrer IS NOT NULL THEN 'ineligible' END, NULL::text;
      RETURN;
    END IF;

    -- 5. The account's own referral code.
    INSERT INTO public.referral_codes (account_id, code)
    VALUES (p_account, p_own_code)
    ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
      SELECT c.code INTO v_own_code
        FROM public.referral_codes c
       WHERE c.account_id = p_account;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'referral code collision' USING ERRCODE = 'MR001';
      END IF;
    ELSE
      v_own_code := p_own_code;
    END IF;

    -- 6. Complete the account.
    UPDATE public.accounts a
       SET status = 'verified', verified_at = now(), verified_via = p_verified_via,
           grant_status = 'granted', updated_at = now()
     WHERE a.id = p_account;

    -- 7. Signup allowance, keyed by the identity so it can never fire twice.
    v_tour      := public.entitlement__config_int('signup_tour_credits');
    v_chat      := public.entitlement__config_int('signup_chat_messages');
    v_reward    := public.entitlement__config_int('referral_tour_credits');
    v_cap_total := public.entitlement__config_int('referral_auto_grant_cap');
    v_cap_daily := public.entitlement__config_int('referral_daily_auto_cap');
    v_hex       := encode(p_identity_hash, 'hex');

    IF v_chat > 0 AND NOT public.entitlement_grant(
         p_account, 'chat_message', v_chat, 'signup', 'signup:chat_message:' || v_hex) THEN
      RAISE EXCEPTION 'account_complete_signup: signup chat allowance already granted';
    END IF;
    IF v_tour > 0 AND NOT public.entitlement_grant(
         p_account, 'tour_credit', v_tour, 'signup', 'signup:tour_credit:' || v_hex) THEN
      RAISE EXCEPTION 'account_complete_signup: signup tour credit already granted';
    END IF;

    -- 8. Referral (Day 1 rule: a verified signup with a first-touch code counts).
    IF v_referrer IS NOT NULL THEN
      SELECT * INTO v_referrer_row FROM public.accounts a WHERE a.id = v_referrer;

      IF v_referrer_row.status = 'verified' AND v_referrer_row.grant_status = 'granted' THEN
        v_status := 'rewarded';

        -- Counted under the referrer's account lock: there is no counter to race.
        SELECT COUNT(*)::integer,
               (COUNT(*) FILTER (WHERE r.rewarded_at > now() - interval '24 hours'))::integer
          INTO v_rewarded, v_recent
          FROM public.referrals r
         WHERE r.referrer_id = v_referrer AND r.status = 'rewarded';

        SELECT COUNT(*)::integer INTO v_shared
          FROM public.referrals r
          JOIN public.accounts ra ON ra.id = r.referee_id
         WHERE r.referrer_id = v_referrer
           AND ((v_acct.signup_ip_hash IS NOT NULL
                 AND ra.signup_ip_hash = v_acct.signup_ip_hash)
             OR (v_acct.signup_device_hash IS NOT NULL
                 AND ra.signup_device_hash = v_acct.signup_device_hash));

        IF v_rewarded >= v_cap_total THEN
          v_status := 'held_review'; v_hold_reason := 'auto_grant_cap';
        ELSIF v_recent >= v_cap_daily THEN
          v_status := 'held_review'; v_hold_reason := 'daily_auto_cap';
        ELSIF (v_acct.signup_ip_hash IS NOT NULL
               AND v_acct.signup_ip_hash = v_referrer_row.signup_ip_hash)
           OR (v_acct.signup_device_hash IS NOT NULL
               AND v_acct.signup_device_hash = v_referrer_row.signup_device_hash) THEN
          v_status := 'held_review'; v_hold_reason := 'shared_signal_with_referrer';
        ELSIF v_shared >= 2 THEN
          v_status := 'held_review'; v_hold_reason := 'repeated_signal_among_referees';
        END IF;
      ELSE
        v_status := 'ineligible'; v_hold_reason := 'referrer_ineligible';
      END IF;

      INSERT INTO public.referrals (
        referee_id, referrer_id, code, status, hold_reason, rewarded_at)
      VALUES (
        p_account, v_referrer, v_ref_code, v_status, v_hold_reason,
        CASE WHEN v_status = 'rewarded' THEN now() END)
      ON CONFLICT (referee_id) DO NOTHING;

      IF NOT FOUND THEN
        SELECT r.status INTO v_status FROM public.referrals r WHERE r.referee_id = p_account;
      ELSIF v_status = 'rewarded' AND v_reward > 0 THEN
        -- The reward is tied to the transition, not to an event (Moon2 M4).
        IF NOT public.entitlement_grant(
             v_referrer, 'tour_credit', v_reward, 'referral',
             'referral:' || p_account::text, 'system', 'referral', p_account::text) THEN
          RAISE EXCEPTION 'account_complete_signup: referral reward for % already granted',
            p_account;
        END IF;
      END IF;
    END IF;

    RETURN QUERY SELECT 'verified'::text, false, 'granted'::text, v_tour, v_chat,
                        v_status, v_own_code;
    RETURN;
  EXCEPTION
    WHEN SQLSTATE 'MR001' THEN
      RETURN QUERY SELECT 'code_collision'::text, false, NULL::text, 0, 0,
                          NULL::text, NULL::text;
      RETURN;
  END;
END;
$$;

-- ---------------------------------------------------------------------------
-- 16. referral_decide: ops review of a held referral. Approving grants the
--     reward with the same key the automatic path uses, so it can fire once.
--     outcome: rewarded | rejected | already_decided | decision_conflict
--              | not_reviewable | ineligible | not_found | request_conflict
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.referral_decide(
  p_request_id text,
  p_actor      text,
  p_referee    uuid,
  p_decision   text,
  p_note       text DEFAULT NULL
)
RETURNS TABLE (outcome text, replayed boolean, referral_status text, referrer_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_referrer     uuid;
  v_lock_id      uuid;
  v_ref          public.referrals%ROWTYPE;
  v_referrer_row public.accounts%ROWTYPE;
  v_referee_row  public.accounts%ROWTYPE;
  v_reward       integer;
  v_outcome      text;
  v_digest       bytea;
  v_claim        record;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  PERFORM public.entitlement__check_ops_request(p_request_id, p_actor);

  IF p_referee IS NULL OR p_decision IS NULL OR p_decision NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'referral_decide: referee and decision (approve|reject) are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_note IS NOT NULL AND length(p_note) > 500 THEN
    RAISE EXCEPTION 'referral_decide: note is limited to 500 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The referrer of a referee never changes: read it unlocked.
  SELECT r.referrer_id INTO v_referrer
    FROM public.referrals r
   WHERE r.referee_id = p_referee;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, false, NULL::text, NULL::uuid;
    RETURN;
  END IF;

  FOR v_lock_id IN
    SELECT t.id FROM unnest(ARRAY[p_referee, v_referrer]) AS t(id) ORDER BY t.id
  LOOP
    PERFORM 1 FROM public.accounts a WHERE a.id = v_lock_id FOR NO KEY UPDATE;
  END LOOP;

  v_reward := public.entitlement__config_int('referral_tour_credits');
  IF p_decision = 'approve' AND v_reward > 0 THEN
    INSERT INTO public.entitlement_balances (account_id, kind)
    VALUES (v_referrer, 'tour_credit')
    ON CONFLICT (account_id, kind) DO NOTHING;
    PERFORM 1 FROM public.entitlement_balances b
     WHERE b.account_id = v_referrer AND b.kind = 'tour_credit'
       FOR UPDATE;
  END IF;

  SELECT * INTO v_ref
    FROM public.referrals r
   WHERE r.referee_id = p_referee
     FOR UPDATE;
  SELECT * INTO v_referrer_row FROM public.accounts a WHERE a.id = v_referrer;
  SELECT * INTO v_referee_row  FROM public.accounts a WHERE a.id = p_referee;

  v_outcome := CASE
    WHEN v_ref.status = 'held_review' AND p_decision = 'reject' THEN 'rejected'
    WHEN v_ref.status = 'held_review'
         AND v_referrer_row.status = 'verified' AND v_referrer_row.grant_status = 'granted'
         AND v_referee_row.status = 'verified' AND v_referee_row.grant_status = 'granted'
      THEN 'rewarded'
    WHEN v_ref.status = 'held_review' THEN 'ineligible'
    WHEN (v_ref.status = 'rewarded' AND p_decision = 'approve')
      OR (v_ref.status = 'rejected' AND p_decision = 'reject') THEN 'already_decided'
    WHEN v_ref.status IN ('rewarded', 'rejected') THEN 'decision_conflict'
    ELSE 'not_reviewable'
  END;

  v_digest := sha256(convert_to(concat_ws(E'\x1f',
    'referral_decide', p_actor, p_referee::text, p_decision, COALESCE(p_note, '')), 'UTF8'));

  SELECT * INTO v_claim
    FROM public.entitlement__audit_claim(
      p_request_id, p_actor, 'referral_decide', 'referral', p_referee::text,
      v_digest, 'referral:' || p_referee::text,
      jsonb_build_object('outcome', v_outcome, 'decision', p_decision,
                         'referrer_id', v_referrer, 'note', p_note));

  IF NOT v_claim.claimed THEN
    IF v_claim.request_conflict THEN
      RETURN QUERY SELECT 'request_conflict'::text, false, v_ref.status, v_referrer;
    ELSE
      RETURN QUERY SELECT v_claim.saved_detail ->> 'outcome', true, v_ref.status, v_referrer;
    END IF;
    RETURN;
  END IF;

  IF v_outcome = 'rewarded' THEN
    UPDATE public.referrals r
       SET status = 'rewarded', rewarded_at = now(), decided_at = now(), decided_by = p_actor
     WHERE r.referee_id = p_referee;
    IF v_reward > 0 AND NOT public.entitlement_grant(
         v_referrer, 'tour_credit', v_reward, 'referral',
         'referral:' || p_referee::text, p_actor, 'referral', p_referee::text) THEN
      RAISE EXCEPTION 'referral_decide: referral reward for % already granted', p_referee;
    END IF;
    RETURN QUERY SELECT 'rewarded'::text, false, 'rewarded'::text, v_referrer;
  ELSIF v_outcome = 'rejected' THEN
    UPDATE public.referrals r
       SET status = 'rejected', decided_at = now(), decided_by = p_actor
     WHERE r.referee_id = p_referee;
    RETURN QUERY SELECT 'rejected'::text, false, 'rejected'::text, v_referrer;
  ELSE
    RETURN QUERY SELECT v_outcome, false, v_ref.status, v_referrer;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 17. Scoped read projections for the public app role (counts only, §3.3)
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.entitlement_balances_get(p_account uuid)
RETURNS TABLE (kind text, available integer, reserved integer, consumed integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT k.kind,
         COALESCE(b.available, 0),
         COALESCE(b.reserved, 0),
         COALESCE(b.consumed, 0)
    FROM (VALUES ('chat_message'::text), ('tour_credit'::text)) AS k(kind)
    LEFT JOIN public.entitlement_balances b
           ON b.account_id = p_account AND b.kind = k.kind
   ORDER BY k.kind;
$$;

CREATE FUNCTION public.referral_summary_get(p_account uuid)
RETURNS TABLE (
  referral_code       text,
  referred_count      integer,
  rewarded_count      integer,
  in_review_count     integer,
  tour_credits_earned integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    (SELECT c.code FROM public.referral_codes c WHERE c.account_id = p_account),
    (SELECT COUNT(*)::integer FROM public.referrals r
      WHERE r.referrer_id = p_account AND r.status <> 'ineligible'),
    (SELECT COUNT(*)::integer FROM public.referrals r
      WHERE r.referrer_id = p_account AND r.status = 'rewarded'),
    (SELECT COUNT(*)::integer FROM public.referrals r
      WHERE r.referrer_id = p_account AND r.status IN ('held_review', 'pending')),
    (SELECT COALESCE(SUM(l.amount), 0)::integer FROM public.entitlement_ledger l
      WHERE l.account_id = p_account AND l.kind = 'tour_credit'
        AND l.entry_type = 'grant' AND l.reason = 'referral');
$$;

-- ---------------------------------------------------------------------------
-- 18. Least-privilege grants (§3.1, T5)
-- ---------------------------------------------------------------------------
REVOKE ALL ON
  public.entitlement_balances,
  public.entitlement_holds,
  public.entitlement_ledger,
  public.referral_codes,
  public.referrals,
  public.entitlement_drift
FROM PUBLIC;
REVOKE ALL ON SEQUENCE public.entitlement_ledger_id_seq FROM PUBLIC;

-- Strip every privilege on every function of this migration (all overloads)
-- from PUBLIC and the runtime roles, then grant back exactly what is needed.
DO $$
DECLARE
  v_fn   regprocedure;
  v_role text;
BEGIN
  FOR v_fn IN
    SELECT p.oid::regprocedure
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = ANY (ARRAY[
         'entitlement__forbid_mutation',
         'entitlement__guard_hold_update',
         'entitlement__guard_referral_update',
         'entitlement__require_read_committed',
         'entitlement__config_int',
         'entitlement__ledger_append',
         'entitlement__audit_claim',
         'entitlement__check_ops_request',
         'entitlement_grant',
         'entitlement_reserve',
         'entitlement_settle',
         'entitlement_release',
         'entitlement_expire_due',
         'entitlement_operator_grant',
         'entitlement_revoke',
         'account_complete_signup',
         'referral_decide',
         'entitlement_balances_get',
         'referral_summary_get'
       ])
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
    FOREACH v_role IN ARRAY ARRAY['mirasa_auth', 'mirasa_app', 'mirasa_ops']
    LOOP
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', v_fn, v_role);
      END IF;
    END LOOP;
  END LOOP;

  FOREACH v_role IN ARRAY ARRAY['mirasa_auth', 'mirasa_app', 'mirasa_ops']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      EXECUTE format(
        'REVOKE ALL ON public.entitlement_balances, public.entitlement_holds, '
        'public.entitlement_ledger, public.referral_codes, public.referrals, '
        'public.entitlement_drift FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON SEQUENCE public.entitlement_ledger_id_seq FROM %I', v_role);
    END IF;
  END LOOP;
END;
$$;

-- mirasa_auth: the trusted verified-session bridge completes signups. Nothing else.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_auth') THEN
    GRANT EXECUTE ON FUNCTION public.account_complete_signup(uuid, bytea, text, text)
      TO mirasa_auth;
  END IF;
END;
$$;

-- mirasa_app: hold lifecycle and two scoped projections. No table access at all,
-- no grant, no revoke, no referral decision, no sweeper.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_app') THEN
    GRANT EXECUTE ON FUNCTION public.entitlement_reserve(uuid, text, text, integer, integer)
      TO mirasa_app;
    GRANT EXECUTE ON FUNCTION public.entitlement_settle(uuid, uuid) TO mirasa_app;
    GRANT EXECUTE ON FUNCTION public.entitlement_release(uuid, uuid, text) TO mirasa_app;
    GRANT EXECUTE ON FUNCTION public.entitlement_balances_get(uuid) TO mirasa_app;
    GRANT EXECUTE ON FUNCTION public.referral_summary_get(uuid) TO mirasa_app;
  END IF;
END;
$$;

-- mirasa_ops: read-only review of the ledger, the drift check, the sweeper and
-- the three audited operator routines. Never the raw mint.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_ops') THEN
    GRANT SELECT ON
      public.entitlement_balances,
      public.entitlement_holds,
      public.entitlement_ledger,
      public.referral_codes,
      public.referrals,
      public.entitlement_drift
    TO mirasa_ops;

    GRANT EXECUTE ON FUNCTION public.entitlement_operator_grant(
      text, text, uuid, text, integer, text) TO mirasa_ops;
    GRANT EXECUTE ON FUNCTION public.entitlement_revoke(
      text, text, uuid, text, integer, text, text) TO mirasa_ops;
    GRANT EXECUTE ON FUNCTION public.referral_decide(text, text, uuid, text, text)
      TO mirasa_ops;
    GRANT EXECUTE ON FUNCTION public.entitlement_expire_due(integer) TO mirasa_ops;
    GRANT EXECUTE ON FUNCTION public.entitlement_balances_get(uuid) TO mirasa_ops;
    GRANT EXECUTE ON FUNCTION public.referral_summary_get(uuid) TO mirasa_ops;
  END IF;
END;
$$;
