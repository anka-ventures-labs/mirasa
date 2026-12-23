-- 005_llm_budgets.sql
-- PR2 Slice B4: Atomic LLM daily budget guard, immutable per-call usage
-- accounting, conservative unknown-cost reconciliation, expired reservation
-- sweeping, and 80% spend alert claiming (§5.1, §6.1–6.2 T10/T18, §8.1, §8.3).
--
-- Cleanly independent of 004_ledger_signup_referrals.sql: references only
-- PR1 tables/roles from 001_core_auth_consent.sql,
-- 002_listings_media_questions_outbox.sql, and 003_pr1_roles_grants.sql.
-- Slice B3 adds the llm_usage_events.turn_id FK after creating turns.

-- ---------------------------------------------------------------------------
-- 1. Configurable budget defaults in app_config (D-4: $3/day global, $1/day listing)
--    Writable only by the migration role (§2.7, §3.1).
-- ---------------------------------------------------------------------------
INSERT INTO public.app_config (key, value) VALUES
  ('llm_budget_global_daily_microusd', '3000000'::jsonb),
  ('llm_budget_listing_daily_microusd', '1000000'::jsonb),
  ('llm_budget_alert_threshold_pct', '80'::jsonb),
  ('llm_budget_default_ttl_seconds', '120'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Daily budget buckets per Vietnam calendar day (Asia/Ho_Chi_Minh)
-- ---------------------------------------------------------------------------
CREATE TABLE public.llm_budget_daily (
  budget_date       date NOT NULL,
  scope             text NOT NULL
                    CHECK (
                      scope = 'global'
                      OR scope ~ '^(listing|account):[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                    ),
  cap_microusd      bigint NOT NULL CHECK (cap_microusd >= 0),
  reserved_microusd bigint NOT NULL DEFAULT 0 CHECK (reserved_microusd >= 0),
  spent_microusd    bigint NOT NULL DEFAULT 0 CHECK (spent_microusd >= 0),
  alert_80_sent_at  timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (budget_date, scope)
);

CREATE INDEX llm_budget_daily_alert_idx
  ON public.llm_budget_daily (budget_date)
  WHERE alert_80_sent_at IS NULL;

-- ---------------------------------------------------------------------------
-- 3. Immutable per-call LLM accounting log
-- ---------------------------------------------------------------------------
CREATE TABLE public.llm_usage_events (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key   text NOT NULL UNIQUE
                    CHECK (char_length(trim(idempotency_key)) > 0),
  budget_date       date NOT NULL,
  scope             text NOT NULL DEFAULT 'global'
                    CHECK (
                      scope = 'global'
                      OR scope ~ '^(listing|account):[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                    ),
  listing_id        uuid REFERENCES public.listings(id),
  account_id        uuid REFERENCES public.accounts(id),
  turn_id           uuid, -- nullable without FK until Slice B3 creates turns
  model_route       text NOT NULL CHECK (char_length(trim(model_route)) > 0),
  status            text NOT NULL DEFAULT 'reserved'
                    CHECK (status IN ('reserved', 'settled', 'released', 'expired')),
  reserved_microusd bigint NOT NULL CHECK (reserved_microusd > 0),
  actual_microusd   bigint CHECK (actual_microusd IS NULL OR actual_microusd >= 0),
  input_tokens      integer CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens     integer CHECK (output_tokens IS NULL OR output_tokens >= 0),
  unknown_cost      boolean NOT NULL DEFAULT false,
  release_reason    text,
  expires_at        timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  settled_at        timestamptz,
  CHECK (status = 'reserved' OR settled_at IS NOT NULL),
  CHECK (status <> 'settled' OR actual_microusd IS NOT NULL),
  CHECK (NOT unknown_cost OR status = 'settled')
);

CREATE INDEX llm_usage_events_expired_idx
  ON public.llm_usage_events (budget_date, expires_at)
  WHERE status = 'reserved';

CREATE INDEX llm_usage_events_scope_idx
  ON public.llm_usage_events (budget_date, scope);

CREATE INDEX llm_usage_events_listing_idx
  ON public.llm_usage_events (listing_id)
  WHERE listing_id IS NOT NULL;

CREATE INDEX llm_usage_events_turn_idx
  ON public.llm_usage_events (turn_id)
  WHERE turn_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. Internal config helper (reads non-negative bigint caps from app_config)
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.llm_budget_config_bigint(
  p_key     text,
  p_default bigint
)
RETURNS bigint
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_raw jsonb;
  v_val bigint;
BEGIN
  SELECT value INTO v_raw
    FROM public.app_config
   WHERE key = p_key;

  IF v_raw IS NULL THEN
    RETURN p_default;
  END IF;

  BEGIN
    v_val := (v_raw #>> '{}')::bigint;
  EXCEPTION
    WHEN invalid_text_representation OR numeric_value_out_of_range THEN
      RETURN p_default;
  END;

  IF v_val < 0 THEN
    RETURN p_default;
  END IF;

  RETURN v_val;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Atomic pre-call budget guard: llm_budget_take
--    Deterministic lock order: (budget_date, 'global') ALWAYS locked before
--    (budget_date, secondary_scope) -> zero deadlocks under high concurrency.
--    Idempotent on p_idempotency_key. Inline-sweeps expired holds for today.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.llm_budget_take(
  p_idempotency_key  text,
  p_listing_id       uuid DEFAULT NULL,
  p_account_id       uuid DEFAULT NULL,
  p_model_route      text DEFAULT 'unknown',
  p_reserve_microusd bigint DEFAULT 0,
  p_ttl_seconds      integer DEFAULT 120,
  p_turn_id          uuid DEFAULT NULL
)
RETURNS TABLE (
  ok                         boolean,
  usage_id                   uuid,
  reason                     text,
  global_remaining_microusd  bigint,
  listing_remaining_microusd bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_key              text;
  v_route            text;
  v_ttl              integer;
  v_budget_date      date;
  v_secondary_scope  text;
  v_global_cap       bigint;
  v_secondary_cap    bigint;
  v_global_row       public.llm_budget_daily%ROWTYPE;
  v_secondary_row    public.llm_budget_daily%ROWTYPE;
  v_existing         public.llm_usage_events%ROWTYPE;
  v_expired          RECORD;
  v_usage_id         uuid;
  v_global_rem       bigint;
  v_secondary_rem    bigint;
BEGIN
  v_key := NULLIF(trim(COALESCE(p_idempotency_key, '')), '');
  IF v_key IS NULL THEN
    RAISE EXCEPTION 'llm_budget_take: p_idempotency_key is required';
  END IF;

  v_route := NULLIF(trim(COALESCE(p_model_route, '')), '');
  IF v_route IS NULL THEN
    RAISE EXCEPTION 'llm_budget_take: p_model_route is required';
  END IF;

  IF p_reserve_microusd IS NULL OR p_reserve_microusd <= 0 THEN
    RAISE EXCEPTION 'llm_budget_take: p_reserve_microusd must be positive';
  END IF;

  v_ttl := COALESCE(
    p_ttl_seconds,
    public.llm_budget_config_bigint('llm_budget_default_ttl_seconds', 120)::integer
  );
  IF v_ttl <= 0 OR v_ttl > 3600 THEN
    RAISE EXCEPTION 'llm_budget_take: p_ttl_seconds must be between 1 and 3600';
  END IF;

  -- Fast-path idempotency check (handles cross-day replay without touching today's locks).
  -- If an existing 'reserved' hold is already past expires_at, fall through so the
  -- locked inline sweep expires it atomically before returning reservation_expired.
  SELECT * INTO v_existing
    FROM public.llm_usage_events
   WHERE idempotency_key = v_key;

  IF FOUND AND NOT (v_existing.status = 'reserved' AND v_existing.expires_at <= now()) THEN
    SELECT GREATEST(0, cap_microusd - spent_microusd - reserved_microusd)
      INTO v_global_rem
      FROM public.llm_budget_daily
     WHERE budget_date = v_existing.budget_date
       AND scope = 'global';

    IF v_existing.scope <> 'global' THEN
      SELECT GREATEST(0, cap_microusd - spent_microusd - reserved_microusd)
        INTO v_secondary_rem
        FROM public.llm_budget_daily
       WHERE budget_date = v_existing.budget_date
         AND scope = v_existing.scope;
    END IF;

    IF v_existing.status IN ('reserved', 'settled') THEN
      RETURN QUERY SELECT
        true,
        v_existing.id,
        'idempotent_replay'::text,
        COALESCE(v_global_rem, 0::bigint),
        v_secondary_rem;
      RETURN;
    ELSIF v_existing.status = 'expired' THEN
      RETURN QUERY SELECT
        false,
        v_existing.id,
        'reservation_expired'::text,
        COALESCE(v_global_rem, 0::bigint),
        v_secondary_rem;
      RETURN;
    ELSE
      RETURN QUERY SELECT
        false,
        v_existing.id,
        'reservation_released'::text,
        COALESCE(v_global_rem, 0::bigint),
        v_secondary_rem;
      RETURN;
    END IF;
  END IF;

  v_budget_date := (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;

  IF p_listing_id IS NOT NULL THEN
    v_secondary_scope := 'listing:' || p_listing_id::text;
  ELSIF p_account_id IS NOT NULL THEN
    v_secondary_scope := 'account:' || p_account_id::text;
  ELSE
    v_secondary_scope := NULL;
  END IF;

  v_global_cap := public.llm_budget_config_bigint(
    'llm_budget_global_daily_microusd',
    3000000
  );
  v_secondary_cap := public.llm_budget_config_bigint(
    'llm_budget_listing_daily_microusd',
    1000000
  );

  -- Ensure daily rows exist (preserving any pre-configured cap_microusd for today)
  INSERT INTO public.llm_budget_daily (budget_date, scope, cap_microusd)
  VALUES (v_budget_date, 'global', v_global_cap)
  ON CONFLICT (budget_date, scope) DO NOTHING;

  IF v_secondary_scope IS NOT NULL THEN
    INSERT INTO public.llm_budget_daily (budget_date, scope, cap_microusd)
    VALUES (v_budget_date, v_secondary_scope, v_secondary_cap)
    ON CONFLICT (budget_date, scope) DO NOTHING;
  END IF;

  -- Lock order step 1: ALWAYS lock ('global') FIRST
  SELECT * INTO v_global_row
    FROM public.llm_budget_daily
   WHERE budget_date = v_budget_date
     AND scope = 'global'
     FOR UPDATE;

  -- Inline sweep of any expired reservations for today while holding ('global') lock.
  -- Because every budget function locks ('global') first, locking secondary scopes
  -- in ascending scope order here cannot deadlock.
  FOR v_expired IN
    SELECT e.id, e.scope, e.reserved_microusd
      FROM public.llm_usage_events AS e
     WHERE e.budget_date = v_budget_date
       AND e.status = 'reserved'
       AND e.expires_at <= now()
     ORDER BY e.scope ASC, e.id ASC
  LOOP
    IF v_expired.scope <> 'global' THEN
      PERFORM 1
        FROM public.llm_budget_daily
       WHERE budget_date = v_budget_date
         AND scope = v_expired.scope
         FOR UPDATE;
    END IF;

    UPDATE public.llm_usage_events
       SET status = 'expired',
           release_reason = COALESCE(release_reason, 'ttl_expired'),
           settled_at = now()
     WHERE id = v_expired.id
       AND status = 'reserved'
       AND expires_at <= now();

    IF FOUND THEN
      UPDATE public.llm_budget_daily
         SET reserved_microusd = reserved_microusd - v_expired.reserved_microusd,
             updated_at = now()
       WHERE budget_date = v_budget_date
         AND scope = 'global';

      IF v_expired.scope <> 'global' THEN
        UPDATE public.llm_budget_daily
           SET reserved_microusd = reserved_microusd - v_expired.reserved_microusd,
               updated_at = now()
         WHERE budget_date = v_budget_date
           AND scope = v_expired.scope;
      END IF;
    END IF;
  END LOOP;

  -- Refresh global row after any inline sweep
  SELECT * INTO v_global_row
    FROM public.llm_budget_daily
   WHERE budget_date = v_budget_date
     AND scope = 'global';

  -- Lock order step 2: lock secondary scope ('listing:<uuid>' or 'account:<uuid>')
  IF v_secondary_scope IS NOT NULL THEN
    SELECT * INTO v_secondary_row
      FROM public.llm_budget_daily
     WHERE budget_date = v_budget_date
       AND scope = v_secondary_scope
       FOR UPDATE;
  END IF;

  -- Re-check idempotency_key under the ('global') lock to eliminate concurrent take races
  SELECT * INTO v_existing
    FROM public.llm_usage_events
   WHERE idempotency_key = v_key;

  IF FOUND THEN
    v_global_rem := GREATEST(
      0,
      v_global_row.cap_microusd - v_global_row.spent_microusd - v_global_row.reserved_microusd
    );
    IF v_secondary_scope IS NOT NULL THEN
      v_secondary_rem := GREATEST(
        0,
        v_secondary_row.cap_microusd - v_secondary_row.spent_microusd - v_secondary_row.reserved_microusd
      );
    ELSE
      v_secondary_rem := NULL;
    END IF;

    IF v_existing.status IN ('reserved', 'settled') THEN
      RETURN QUERY SELECT true, v_existing.id, 'idempotent_replay'::text, v_global_rem, v_secondary_rem;
      RETURN;
    ELSIF v_existing.status = 'expired' THEN
      RETURN QUERY SELECT false, v_existing.id, 'reservation_expired'::text, v_global_rem, v_secondary_rem;
      RETURN;
    ELSE
      RETURN QUERY SELECT false, v_existing.id, 'reservation_released'::text, v_global_rem, v_secondary_rem;
      RETURN;
    END IF;
  END IF;

  v_global_rem := GREATEST(
    0,
    v_global_row.cap_microusd - v_global_row.spent_microusd - v_global_row.reserved_microusd
  );
  IF v_secondary_scope IS NOT NULL THEN
    v_secondary_rem := GREATEST(
      0,
      v_secondary_row.cap_microusd - v_secondary_row.spent_microusd - v_secondary_row.reserved_microusd
    );
  ELSE
    v_secondary_rem := NULL;
  END IF;

  -- Enforce global cap (refuses immediately when cap = 0 or remaining < reserve)
  IF (v_global_row.spent_microusd + v_global_row.reserved_microusd + p_reserve_microusd)
     > v_global_row.cap_microusd THEN
    RETURN QUERY SELECT
      false,
      NULL::uuid,
      'global_budget_exhausted'::text,
      v_global_rem,
      v_secondary_rem;
    RETURN;
  END IF;

  -- Enforce secondary cap (listing or intake account)
  IF v_secondary_scope IS NOT NULL
     AND (v_secondary_row.spent_microusd + v_secondary_row.reserved_microusd + p_reserve_microusd)
         > v_secondary_row.cap_microusd THEN
    RETURN QUERY SELECT
      false,
      NULL::uuid,
      CASE
        WHEN p_listing_id IS NOT NULL THEN 'listing_budget_exhausted'::text
        ELSE 'account_budget_exhausted'::text
      END,
      v_global_rem,
      v_secondary_rem;
    RETURN;
  END IF;

  -- Reserve atomically on both global and secondary rows, then record usage event
  UPDATE public.llm_budget_daily
     SET reserved_microusd = reserved_microusd + p_reserve_microusd,
         updated_at = now()
   WHERE budget_date = v_budget_date
     AND scope = 'global';

  IF v_secondary_scope IS NOT NULL THEN
    UPDATE public.llm_budget_daily
       SET reserved_microusd = reserved_microusd + p_reserve_microusd,
           updated_at = now()
     WHERE budget_date = v_budget_date
       AND scope = v_secondary_scope;
  END IF;

  INSERT INTO public.llm_usage_events (
    idempotency_key,
    budget_date,
    scope,
    listing_id,
    account_id,
    turn_id,
    model_route,
    status,
    reserved_microusd,
    expires_at
  )
  VALUES (
    v_key,
    v_budget_date,
    COALESCE(v_secondary_scope, 'global'),
    p_listing_id,
    p_account_id,
    p_turn_id,
    v_route,
    'reserved',
    p_reserve_microusd,
    now() + make_interval(secs => v_ttl)
  )
  RETURNING id INTO v_usage_id;

  v_global_rem := GREATEST(
    0,
    v_global_row.cap_microusd - v_global_row.spent_microusd - (v_global_row.reserved_microusd + p_reserve_microusd)
  );
  IF v_secondary_scope IS NOT NULL THEN
    v_secondary_rem := GREATEST(
      0,
      v_secondary_row.cap_microusd - v_secondary_row.spent_microusd - (v_secondary_row.reserved_microusd + p_reserve_microusd)
    );
  ELSE
    v_secondary_rem := NULL;
  END IF;

  RETURN QUERY SELECT
    true,
    v_usage_id,
    'reserved'::text,
    v_global_rem,
    v_secondary_rem;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Usage reconciliation: llm_budget_reconcile
--    Transitions 'reserved' -> 'settled' idempotently.
--    When p_unknown_cost = true (or p_actual_microusd IS NULL), settles at
--    GREATEST(reserved_microusd, COALESCE(p_actual_microusd, 0)) so unknown
--    provider cost NEVER silently settles to 0 or undercounts.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.llm_budget_reconcile(
  p_usage_id        uuid,
  p_actual_microusd bigint DEFAULT NULL,
  p_input_tokens    integer DEFAULT NULL,
  p_output_tokens   integer DEFAULT NULL,
  p_unknown_cost    boolean DEFAULT false
)
RETURNS TABLE (
  ok               boolean,
  status           text,
  settled_microusd bigint,
  unknown_cost     boolean,
  reason           text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_meta            RECORD;
  v_event           public.llm_usage_events%ROWTYPE;
  v_is_unknown      boolean;
  v_effective_cost  bigint;
BEGIN
  IF p_usage_id IS NULL THEN
    RAISE EXCEPTION 'llm_budget_reconcile: p_usage_id is required';
  END IF;
  IF p_actual_microusd IS NOT NULL AND p_actual_microusd < 0 THEN
    RAISE EXCEPTION 'llm_budget_reconcile: p_actual_microusd cannot be negative';
  END IF;
  IF p_input_tokens IS NOT NULL AND p_input_tokens < 0 THEN
    RAISE EXCEPTION 'llm_budget_reconcile: p_input_tokens cannot be negative';
  END IF;
  IF p_output_tokens IS NOT NULL AND p_output_tokens < 0 THEN
    RAISE EXCEPTION 'llm_budget_reconcile: p_output_tokens cannot be negative';
  END IF;

  SELECT e.budget_date, e.scope, e.status, e.actual_microusd, e.unknown_cost
    INTO v_meta
    FROM public.llm_usage_events AS e
   WHERE e.id = p_usage_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::text, 0::bigint, false, 'not_found'::text;
    RETURN;
  END IF;

  -- Lock in global order: (budget_date, 'global') -> (budget_date, secondary) -> event
  PERFORM 1
    FROM public.llm_budget_daily
   WHERE budget_date = v_meta.budget_date
     AND scope = 'global'
     FOR UPDATE;

  IF v_meta.scope <> 'global' THEN
    PERFORM 1
      FROM public.llm_budget_daily
     WHERE budget_date = v_meta.budget_date
       AND scope = v_meta.scope
       FOR UPDATE;
  END IF;

  SELECT * INTO v_event
    FROM public.llm_usage_events
   WHERE id = p_usage_id
     FOR UPDATE;

  IF v_event.status = 'settled' THEN
    RETURN QUERY SELECT
      true,
      v_event.status,
      COALESCE(v_event.actual_microusd, 0::bigint),
      v_event.unknown_cost,
      'already_settled'::text;
    RETURN;
  END IF;

  IF v_event.status <> 'reserved' THEN
    RETURN QUERY SELECT
      false,
      v_event.status,
      0::bigint,
      v_event.unknown_cost,
      ('already_' || v_event.status)::text;
    RETURN;
  END IF;

  v_is_unknown := COALESCE(p_unknown_cost, false) OR (p_actual_microusd IS NULL);

  IF v_is_unknown THEN
    -- Conservative worst-case settlement: never undercount or silently settle to 0
    v_effective_cost := GREATEST(v_event.reserved_microusd, COALESCE(p_actual_microusd, 0::bigint));
  ELSE
    v_effective_cost := p_actual_microusd;
  END IF;

  UPDATE public.llm_budget_daily
     SET reserved_microusd = reserved_microusd - v_event.reserved_microusd,
         spent_microusd    = spent_microusd + v_effective_cost,
         updated_at        = now()
   WHERE budget_date = v_event.budget_date
     AND scope = 'global';

  IF v_event.scope <> 'global' THEN
    UPDATE public.llm_budget_daily
       SET reserved_microusd = reserved_microusd - v_event.reserved_microusd,
           spent_microusd    = spent_microusd + v_effective_cost,
           updated_at        = now()
     WHERE budget_date = v_event.budget_date
       AND scope = v_event.scope;
  END IF;

  UPDATE public.llm_usage_events
     SET status          = 'settled',
         actual_microusd = v_effective_cost,
         input_tokens    = COALESCE(p_input_tokens, input_tokens),
         output_tokens   = COALESCE(p_output_tokens, output_tokens),
         unknown_cost    = v_is_unknown,
         settled_at      = now()
   WHERE id = p_usage_id;

  RETURN QUERY SELECT
    true,
    'settled'::text,
    v_effective_cost,
    v_is_unknown,
    CASE WHEN v_is_unknown THEN 'settled_unknown_cost'::text ELSE 'settled'::text END;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Reservation release: llm_budget_release
--    Transitions 'reserved' -> 'released' | 'expired' idempotently, restoring
--    budget cleanly on failed or timed-out calls.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.llm_budget_release(
  p_usage_id uuid,
  p_reason   text DEFAULT 'released'
)
RETURNS TABLE (
  ok                boolean,
  status            text,
  released_microusd bigint,
  reason            text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_meta          RECORD;
  v_event         public.llm_usage_events%ROWTYPE;
  v_clean_reason  text;
  v_target_status text;
BEGIN
  IF p_usage_id IS NULL THEN
    RAISE EXCEPTION 'llm_budget_release: p_usage_id is required';
  END IF;

  v_clean_reason := NULLIF(trim(COALESCE(p_reason, '')), '');
  v_target_status := CASE
    WHEN lower(COALESCE(v_clean_reason, '')) IN ('expired', 'timeout', 'deadline_exceeded', 'ttl_expired')
      THEN 'expired'
    ELSE 'released'
  END;

  SELECT e.budget_date, e.scope, e.status
    INTO v_meta
    FROM public.llm_usage_events AS e
   WHERE e.id = p_usage_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::text, 0::bigint, 'not_found'::text;
    RETURN;
  END IF;

  -- Lock in global order: (budget_date, 'global') -> (budget_date, secondary) -> event
  PERFORM 1
    FROM public.llm_budget_daily
   WHERE budget_date = v_meta.budget_date
     AND scope = 'global'
     FOR UPDATE;

  IF v_meta.scope <> 'global' THEN
    PERFORM 1
      FROM public.llm_budget_daily
     WHERE budget_date = v_meta.budget_date
       AND scope = v_meta.scope
       FOR UPDATE;
  END IF;

  SELECT * INTO v_event
    FROM public.llm_usage_events
   WHERE id = p_usage_id
     FOR UPDATE;

  IF v_event.status IN ('released', 'expired') THEN
    RETURN QUERY SELECT
      true,
      v_event.status,
      0::bigint,
      ('already_' || v_event.status)::text;
    RETURN;
  END IF;

  IF v_event.status = 'settled' THEN
    RETURN QUERY SELECT
      false,
      'settled'::text,
      0::bigint,
      'already_settled'::text;
    RETURN;
  END IF;

  UPDATE public.llm_budget_daily
     SET reserved_microusd = reserved_microusd - v_event.reserved_microusd,
         updated_at        = now()
   WHERE budget_date = v_event.budget_date
     AND scope = 'global';

  IF v_event.scope <> 'global' THEN
    UPDATE public.llm_budget_daily
       SET reserved_microusd = reserved_microusd - v_event.reserved_microusd,
           updated_at        = now()
     WHERE budget_date = v_event.budget_date
       AND scope = v_event.scope;
  END IF;

  UPDATE public.llm_usage_events
     SET status         = v_target_status,
         release_reason = COALESCE(v_clean_reason, v_target_status),
         settled_at     = now()
   WHERE id = p_usage_id;

  RETURN QUERY SELECT
    true,
    v_target_status,
    v_event.reserved_microusd,
    v_target_status;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Stale reservation reaper: llm_budget_sweep_expired
--    Expires all 'reserved' rows past expires_at across all dates in
--    deterministic lock order.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.llm_budget_sweep_expired()
RETURNS TABLE (
  expired_count     integer,
  released_microusd bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_date            date;
  v_event           RECORD;
  v_expired_count   integer := 0;
  v_released_total  bigint := 0;
BEGIN
  FOR v_date IN
    SELECT DISTINCT e.budget_date
      FROM public.llm_usage_events AS e
     WHERE e.status = 'reserved'
       AND e.expires_at <= now()
     ORDER BY e.budget_date ASC
  LOOP
    PERFORM 1
      FROM public.llm_budget_daily
     WHERE budget_date = v_date
       AND scope = 'global'
       FOR UPDATE;

    FOR v_event IN
      SELECT e.id, e.scope, e.reserved_microusd
        FROM public.llm_usage_events AS e
       WHERE e.budget_date = v_date
         AND e.status = 'reserved'
         AND e.expires_at <= now()
       ORDER BY e.scope ASC, e.id ASC
    LOOP
      IF v_event.scope <> 'global' THEN
        PERFORM 1
          FROM public.llm_budget_daily
         WHERE budget_date = v_date
           AND scope = v_event.scope
           FOR UPDATE;
      END IF;

      UPDATE public.llm_usage_events
         SET status         = 'expired',
             release_reason = COALESCE(release_reason, 'ttl_expired'),
             settled_at     = now()
       WHERE id = v_event.id
         AND status = 'reserved'
         AND expires_at <= now();

      IF FOUND THEN
        UPDATE public.llm_budget_daily
           SET reserved_microusd = reserved_microusd - v_event.reserved_microusd,
               updated_at        = now()
         WHERE budget_date = v_date
           AND scope = 'global';

        IF v_event.scope <> 'global' THEN
          UPDATE public.llm_budget_daily
             SET reserved_microusd = reserved_microusd - v_event.reserved_microusd,
                 updated_at        = now()
           WHERE budget_date = v_date
             AND scope = v_event.scope;
        END IF;

        v_expired_count := v_expired_count + 1;
        v_released_total := v_released_total + v_event.reserved_microusd;
      END IF;
    END LOOP;
  END LOOP;

  RETURN QUERY SELECT v_expired_count, v_released_total;
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Atomic 80% spend alert claimer: llm_budget_claim_alerts
--    Marks alert_80_sent_at atomically (at most once per day per scope),
--    enqueues a deduplicated ops_alert row in notification_outbox, and
--    appends an audit_events record.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.llm_budget_claim_alerts(
  p_budget_date       date DEFAULT NULL,
  p_threshold_pct     integer DEFAULT NULL,
  p_recipient_address text DEFAULT NULL
)
RETURNS TABLE (
  budget_date       date,
  scope             text,
  cap_microusd      bigint,
  spent_microusd    bigint,
  reserved_microusd bigint,
  utilization_pct   numeric(7, 2),
  alert_80_sent_at  timestamptz,
  outbox_id         uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_date            date;
  v_threshold_pct   integer;
  v_recipient       text;
  v_row             public.llm_budget_daily%ROWTYPE;
  v_now             timestamptz := now();
  v_util_pct        numeric(7, 2);
  v_dedupe_key      text;
  v_payload         jsonb;
  v_outbox_id       uuid;
BEGIN
  v_date := COALESCE(p_budget_date, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
  v_threshold_pct := COALESCE(
    p_threshold_pct,
    public.llm_budget_config_bigint('llm_budget_alert_threshold_pct', 80)::integer
  );
  IF v_threshold_pct <= 0 OR v_threshold_pct > 100 THEN
    RAISE EXCEPTION 'llm_budget_claim_alerts: p_threshold_pct must be between 1 and 100';
  END IF;

  v_recipient := NULLIF(trim(COALESCE(p_recipient_address, '')), '');

  FOR v_row IN
    SELECT *
      FROM public.llm_budget_daily AS b
     WHERE b.budget_date = v_date
       AND b.alert_80_sent_at IS NULL
       AND b.cap_microusd > 0
       AND ((b.spent_microusd + b.reserved_microusd)::numeric * 100)
           >= (b.cap_microusd::numeric * v_threshold_pct::numeric)
     ORDER BY CASE WHEN b.scope = 'global' THEN 0 ELSE 1 END, b.scope ASC
       FOR UPDATE
  LOOP
    UPDATE public.llm_budget_daily
       SET alert_80_sent_at = v_now,
           updated_at       = v_now
     WHERE public.llm_budget_daily.budget_date = v_row.budget_date
       AND public.llm_budget_daily.scope = v_row.scope;

    v_util_pct := round(
      ((v_row.spent_microusd + v_row.reserved_microusd)::numeric * 100)
      / v_row.cap_microusd::numeric,
      2
    );
    v_dedupe_key := 'llm_budget_80:' || v_row.budget_date::text || ':' || v_row.scope;

    v_payload := jsonb_build_object(
      'kind', 'llm_budget_threshold',
      'budget_date', v_row.budget_date::text,
      'scope', v_row.scope,
      'cap_microusd', v_row.cap_microusd,
      'spent_microusd', v_row.spent_microusd,
      'reserved_microusd', v_row.reserved_microusd,
      'utilization_pct', v_util_pct,
      'threshold_pct', v_threshold_pct,
      'alerted_at', v_now
    );

    v_outbox_id := NULL;
    INSERT INTO public.notification_outbox (
      recipient_account_id,
      recipient_address,
      channel,
      template,
      payload,
      dedupe_key
    )
    VALUES (
      NULL,
      v_recipient,
      'email',
      'ops_alert',
      v_payload,
      v_dedupe_key
    )
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id INTO v_outbox_id;

    INSERT INTO public.audit_events (
      actor,
      action,
      subject_type,
      subject_id,
      request_id,
      detail
    )
    VALUES (
      'cron:budget-alert',
      'llm_budget_threshold_alert',
      'llm_budget_daily',
      v_row.budget_date::text || ':' || v_row.scope,
      v_dedupe_key,
      v_payload
    )
    ON CONFLICT (request_id) DO NOTHING;

    RETURN QUERY SELECT
      v_row.budget_date,
      v_row.scope,
      v_row.cap_microusd,
      v_row.spent_microusd,
      v_row.reserved_microusd,
      v_util_pct,
      v_now,
      v_outbox_id;
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- 10. Least-privilege grants (§3.1, §8.3 Slice B4)
--     - PUBLIC: zero privileges on new tables and functions
--     - mirasa_app: EXECUTE ONLY on take / reconcile / release;
--       ZERO direct DML or SELECT on llm_budget_daily / llm_usage_events
--     - mirasa_ops: SELECT on budget/usage tables + EXECUTE on sweep / alerts
--     - mirasa_auth: zero privileges
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE public.llm_budget_daily, public.llm_usage_events FROM PUBLIC;
REVOKE ALL ON FUNCTION public.llm_budget_config_bigint(text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.llm_budget_take(text, uuid, uuid, text, bigint, integer, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.llm_budget_reconcile(uuid, bigint, integer, integer, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.llm_budget_release(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.llm_budget_sweep_expired() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.llm_budget_claim_alerts(date, integer, text) FROM PUBLIC;

DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_auth', 'mirasa_app', 'mirasa_ops']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.llm_budget_daily, public.llm_usage_events FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON FUNCTION public.llm_budget_config_bigint(text, bigint) FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON FUNCTION public.llm_budget_take(text, uuid, uuid, text, bigint, integer, uuid) FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON FUNCTION public.llm_budget_reconcile(uuid, bigint, integer, integer, boolean) FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON FUNCTION public.llm_budget_release(uuid, text) FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON FUNCTION public.llm_budget_sweep_expired() FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON FUNCTION public.llm_budget_claim_alerts(date, integer, text) FROM %I', v_role);
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_app') THEN
    GRANT EXECUTE ON FUNCTION public.llm_budget_take(
      text, uuid, uuid, text, bigint, integer, uuid
    ) TO mirasa_app;

    GRANT EXECUTE ON FUNCTION public.llm_budget_reconcile(
      uuid, bigint, integer, integer, boolean
    ) TO mirasa_app;

    GRANT EXECUTE ON FUNCTION public.llm_budget_release(
      uuid, text
    ) TO mirasa_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_ops') THEN
    GRANT SELECT ON
      public.llm_budget_daily,
      public.llm_usage_events
    TO mirasa_ops;

    GRANT EXECUTE ON FUNCTION public.llm_budget_sweep_expired() TO mirasa_ops;
    GRANT EXECUTE ON FUNCTION public.llm_budget_claim_alerts(
      date, integer, text
    ) TO mirasa_ops;
  END IF;
END;
$$;
