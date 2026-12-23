-- 008_tour_jobs.sql
-- PR3 Slice C2: Broker/landlord intake jobs, immutable transition audit trail,
-- deferred FKs on listing_private.intake_job_id and tour_bundles.job_id,
-- atomic SECURITY DEFINER lifecycle functions (tour_job_submit,
-- tour_job_transition, publish_listing_job), and least-privilege role grants
-- (docs/APP_ARCHITECTURE_PLAN.md §3.5, §3.7, §5.4–5.5, §7.3, §8.1, §8.4 Slice C2).
--
-- Append-only migration: never modifies 001..007. Preserves all B1/B3/B4/C1 grants.
--
-- LOCK ORDER (strictly aligned with B1 004_ledger_signup_referrals.sql):
--   1. accounts row(s), FOR NO KEY UPDATE.
--   2. domain rows: listing_drafts, tour_jobs, listings.
--   3. entitlement_balances (via entitlement_reserve / settle / release).
--   4. entitlement_holds.
--   5. inserts: tour_job_events, notification_outbox, audit_events, entitlement_ledger.

-- ---------------------------------------------------------------------------
-- 1. Tour jobs: frozen mirasa.intake/1 submission + 1 tour_credit hold
--    Partial unique index guarantees at most one active non-terminal job
--    per account (§3.5, §6.1, T2, T4).
-- ---------------------------------------------------------------------------
CREATE TABLE public.tour_jobs (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id             uuid NOT NULL UNIQUE REFERENCES public.listing_drafts(id),
  account_id           uuid NOT NULL REFERENCES public.accounts(id),
  listing_id           uuid REFERENCES public.listings(id),
  status               text NOT NULL DEFAULT 'submitted'
                       CHECK (status IN (
                         'submitted',
                         'accepted',
                         'in_progress',
                         'needs_info',
                         'review',
                         'published',
                         'rejected',
                         'cancelled'
                       )),
  operator             text CHECK (operator IS NULL OR (char_length(trim(operator)) > 0 AND char_length(operator) <= 128)),
  revision             integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  idempotency_key      text NOT NULL UNIQUE
                       CHECK (char_length(trim(idempotency_key)) BETWEEN 1 AND 255),
  entitlement_hold_id  uuid NOT NULL UNIQUE REFERENCES public.entitlement_holds(id),
  frozen_bundle_json   jsonb NOT NULL CHECK (jsonb_typeof(frozen_bundle_json) = 'object'),
  frozen_bundle_sha256 text NOT NULL CHECK (frozen_bundle_sha256 ~ '^[0-9a-f]{64}$'),
  rights_attested_at   timestamptz NOT NULL,
  state_reason         text CHECK (state_reason IS NULL OR char_length(state_reason) <= 1000),
  accepted_at          timestamptz,
  published_at         timestamptz,
  closed_at            timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (draft_id, account_id)
    REFERENCES public.listing_drafts (id, account_id)
);

CREATE UNIQUE INDEX tour_jobs_one_active_per_account_idx
  ON public.tour_jobs (account_id)
  WHERE status IN ('submitted', 'accepted', 'in_progress', 'needs_info', 'review');

CREATE INDEX tour_jobs_account_created_idx
  ON public.tour_jobs (account_id, created_at DESC);

CREATE INDEX tour_jobs_status_created_idx
  ON public.tour_jobs (status, created_at ASC);

-- ---------------------------------------------------------------------------
-- 2. Immutable append-only audit trail per transition (§3.5, §7.3)
-- ---------------------------------------------------------------------------
CREATE TABLE public.tour_job_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id      uuid NOT NULL REFERENCES public.tour_jobs(id),
  from_status text CHECK (
                from_status IS NULL OR from_status IN (
                  'submitted',
                  'accepted',
                  'in_progress',
                  'needs_info',
                  'review',
                  'published',
                  'rejected',
                  'cancelled'
                )
              ),
  to_status   text NOT NULL CHECK (to_status IN (
                'submitted',
                'accepted',
                'in_progress',
                'needs_info',
                'review',
                'published',
                'rejected',
                'cancelled'
              )),
  actor_type  text NOT NULL CHECK (actor_type IN ('account', 'operator', 'system')),
  actor_id    text NOT NULL CHECK (char_length(trim(actor_id)) BETWEEN 1 AND 128),
  revision    integer NOT NULL CHECK (revision >= 1),
  note        text CHECK (note IS NULL OR char_length(note) <= 1000),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX tour_job_events_job_id_idx
  ON public.tour_job_events (job_id, id ASC);

-- ---------------------------------------------------------------------------
-- 3. Immutability guards (even the table owner cannot delete jobs or edit events)
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.tour_jobs__forbid_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% on %.% is not allowed: immutable audit history',
    TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

CREATE TRIGGER tour_job_events_append_only
  BEFORE UPDATE OR DELETE ON public.tour_job_events
  FOR EACH ROW EXECUTE FUNCTION public.tour_jobs__forbid_mutation();

CREATE TRIGGER tour_job_events_no_truncate
  BEFORE TRUNCATE ON public.tour_job_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.tour_jobs__forbid_mutation();

CREATE TRIGGER tour_jobs_no_delete
  BEFORE DELETE ON public.tour_jobs
  FOR EACH ROW EXECUTE FUNCTION public.tour_jobs__forbid_mutation();

CREATE TRIGGER tour_jobs_no_truncate
  BEFORE TRUNCATE ON public.tour_jobs
  FOR EACH STATEMENT EXECUTE FUNCTION public.tour_jobs__forbid_mutation();

-- ---------------------------------------------------------------------------
-- 4. Deferred foreign keys wired in PR3 Slice C2 (§3.5, §8.1)
-- ---------------------------------------------------------------------------
ALTER TABLE public.listing_private
  ADD CONSTRAINT listing_private_intake_job_id_fkey
  FOREIGN KEY (intake_job_id)
  REFERENCES public.tour_jobs(id);

ALTER TABLE public.tour_bundles
  ADD CONSTRAINT tour_bundles_job_id_fkey
  FOREIGN KEY (job_id)
  REFERENCES public.tour_jobs(id);

-- ---------------------------------------------------------------------------
-- 5. tour_job_submit: atomic draft submission + 1 tour_credit hold (§3.5, §5.5)
--    Outcomes:
--      submitted | replayed | rights_not_attested | account_ineligible
--      | draft_not_found | forbidden | draft_not_open | active_job_exists
--      | insufficient_credits | idempotency_conflict | credit_conflict
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.tour_job_submit(
  p_account_id           uuid,
  p_draft_id             uuid,
  p_idempotency_key      text,
  p_frozen_bundle_json   jsonb,
  p_frozen_bundle_sha256 text,
  p_rights_attested      boolean
)
RETURNS TABLE (
  outcome             text,
  replayed            boolean,
  job_id              uuid,
  job_status          text,
  revision            integer,
  entitlement_hold_id uuid,
  available_credits   integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account_status text;
  v_draft          public.listing_drafts%ROWTYPE;
  v_existing       public.tour_jobs%ROWTYPE;
  v_res_outcome    text;
  v_hold_id        uuid;
  v_avail          integer;
  v_job_id         uuid;
  v_bundle_job_id  text;
  v_now            timestamptz := now();
BEGIN
  PERFORM public.entitlement__require_read_committed();

  IF p_account_id IS NULL OR p_draft_id IS NULL THEN
    RAISE EXCEPTION 'tour_job_submit: account_id and draft_id are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_idempotency_key IS NULL
     OR char_length(trim(p_idempotency_key)) NOT BETWEEN 1 AND 255 THEN
    RAISE EXCEPTION 'tour_job_submit: idempotency_key must be 1-255 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_frozen_bundle_json IS NULL
     OR jsonb_typeof(p_frozen_bundle_json) <> 'object' THEN
    RAISE EXCEPTION 'tour_job_submit: frozen_bundle_json must be a JSON object'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_frozen_bundle_sha256 IS NULL
     OR p_frozen_bundle_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'tour_job_submit: frozen_bundle_sha256 must be a 64-char hex sha256'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_rights_attested IS DISTINCT FROM true THEN
    RETURN QUERY SELECT
      'rights_not_attested'::text, false, NULL::uuid, NULL::text,
      NULL::integer, NULL::uuid, NULL::integer;
    RETURN;
  END IF;

  -- Lock order step 1: accounts row FOR NO KEY UPDATE (mutex for account's jobs & credits)
  SELECT a.status INTO v_account_status
    FROM public.accounts a
   WHERE a.id = p_account_id
     FOR NO KEY UPDATE;

  IF NOT FOUND OR v_account_status <> 'verified' THEN
    RETURN QUERY SELECT
      'account_ineligible'::text, false, NULL::uuid, NULL::text,
      NULL::integer, NULL::uuid, NULL::integer;
    RETURN;
  END IF;

  -- Check idempotency replay by idempotency_key first
  SELECT * INTO v_existing
    FROM public.tour_jobs j
   WHERE j.idempotency_key = p_idempotency_key;

  IF FOUND THEN
    IF v_existing.account_id <> p_account_id OR v_existing.draft_id <> p_draft_id THEN
      RETURN QUERY SELECT
        'idempotency_conflict'::text, false, NULL::uuid, NULL::text,
        NULL::integer, NULL::uuid, NULL::integer;
      RETURN;
    END IF;

    SELECT COALESCE(b.available, 0) INTO v_avail
      FROM public.entitlement_balances b
     WHERE b.account_id = p_account_id AND b.kind = 'tour_credit';

    RETURN QUERY SELECT
      'replayed'::text, true, v_existing.id, v_existing.status,
      v_existing.revision, v_existing.entitlement_hold_id, COALESCE(v_avail, 0);
    RETURN;
  END IF;

  -- Lock order step 2: lock draft row FOR UPDATE
  SELECT * INTO v_draft
    FROM public.listing_drafts d
   WHERE d.id = p_draft_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT
      'draft_not_found'::text, false, NULL::uuid, NULL::text,
      NULL::integer, NULL::uuid, NULL::integer;
    RETURN;
  END IF;

  IF v_draft.account_id <> p_account_id THEN
    RETURN QUERY SELECT
      'forbidden'::text, false, NULL::uuid, NULL::text,
      NULL::integer, NULL::uuid, NULL::integer;
    RETURN;
  END IF;

  -- Check idempotency replay by draft_id (same draft submitted twice with different key or race)
  SELECT * INTO v_existing
    FROM public.tour_jobs j
   WHERE j.draft_id = p_draft_id;

  IF FOUND THEN
    SELECT COALESCE(b.available, 0) INTO v_avail
      FROM public.entitlement_balances b
     WHERE b.account_id = p_account_id AND b.kind = 'tour_credit';

    RETURN QUERY SELECT
      'replayed'::text, true, v_existing.id, v_existing.status,
      v_existing.revision, v_existing.entitlement_hold_id, COALESCE(v_avail, 0);
    RETURN;
  END IF;

  IF v_draft.status <> 'open' THEN
    RETURN QUERY SELECT
      'draft_not_open'::text, false, NULL::uuid, NULL::text,
      NULL::integer, NULL::uuid, NULL::integer;
    RETURN;
  END IF;

  -- Enforce at most one active non-terminal job per account
  IF EXISTS (
    SELECT 1
      FROM public.tour_jobs j
     WHERE j.account_id = p_account_id
       AND j.status IN ('submitted', 'accepted', 'in_progress', 'needs_info', 'review')
  ) THEN
    SELECT COALESCE(b.available, 0) INTO v_avail
      FROM public.entitlement_balances b
     WHERE b.account_id = p_account_id AND b.kind = 'tour_credit';

    RETURN QUERY SELECT
      'active_job_exists'::text, false, NULL::uuid, NULL::text,
      NULL::integer, NULL::uuid, COALESCE(v_avail, 0);
    RETURN;
  END IF;

  -- Lock order steps 3-5: reserve 1 tour_credit atomically via B1's ledger (tour_job:<draftId>)
  SELECT r.outcome, r.hold_id, r.available_after
    INTO v_res_outcome, v_hold_id, v_avail
    FROM public.entitlement_reserve(
      p_account_id,
      'tour_credit',
      'tour_job:' || p_draft_id::text,
      1,
      NULL
    ) AS r;

  IF v_res_outcome = 'insufficient' THEN
    RETURN QUERY SELECT
      'insufficient_credits'::text, false, NULL::uuid, NULL::text,
      NULL::integer, NULL::uuid, COALESCE(v_avail, 0);
    RETURN;
  ELSIF v_res_outcome = 'account_ineligible' THEN
    RETURN QUERY SELECT
      'account_ineligible'::text, false, NULL::uuid, NULL::text,
      NULL::integer, NULL::uuid, NULL::integer;
    RETURN;
  ELSIF v_res_outcome NOT IN ('reserved', 'replay_active') OR v_hold_id IS NULL THEN
    RETURN QUERY SELECT
      'credit_conflict'::text, false, NULL::uuid, NULL::text,
      NULL::integer, NULL::uuid, COALESCE(v_avail, 0);
    RETURN;
  END IF;

  -- Honor valid UUID job_id from frozen bundle so tour_jobs.id matches listing.json
  v_bundle_job_id := p_frozen_bundle_json ->> 'job_id';
  IF v_bundle_job_id IS NOT NULL
     AND v_bundle_job_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
     AND NOT EXISTS (SELECT 1 FROM public.tour_jobs j WHERE j.id = v_bundle_job_id::uuid) THEN
    v_job_id := v_bundle_job_id::uuid;
  ELSE
    v_job_id := gen_random_uuid();
  END IF;

  -- Transition draft to submitted
  UPDATE public.listing_drafts d
     SET status = 'submitted',
         updated_at = v_now
   WHERE d.id = p_draft_id;

  -- Insert job row
  INSERT INTO public.tour_jobs (
    id,
    draft_id,
    account_id,
    status,
    revision,
    idempotency_key,
    entitlement_hold_id,
    frozen_bundle_json,
    frozen_bundle_sha256,
    rights_attested_at,
    created_at,
    updated_at
  )
  VALUES (
    v_job_id,
    p_draft_id,
    p_account_id,
    'submitted',
    1,
    p_idempotency_key,
    v_hold_id,
    p_frozen_bundle_json,
    p_frozen_bundle_sha256,
    v_now,
    v_now,
    v_now
  );

  -- Append initial job event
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
    v_job_id,
    NULL,
    'submitted',
    'account',
    p_account_id::text,
    1,
    'Intake submission frozen and tour credit reserved',
    v_now
  );

  -- Enqueue operator notification (IDs only, zero PII)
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
    NULL,
    NULL,
    'email',
    'ops_job_submitted',
    jsonb_build_object(
      'job_id', v_job_id,
      'draft_id', p_draft_id,
      'account_id', p_account_id,
      'bundle_sha256', p_frozen_bundle_sha256
    ),
    'ops_job_submitted:' || v_job_id::text,
    'pending',
    v_now
  )
  ON CONFLICT (dedupe_key) DO NOTHING;

  RETURN QUERY SELECT
    'submitted'::text, false, v_job_id, 'submitted'::text,
    1, v_hold_id, COALESCE(v_avail, 0);
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. tour_job_transition: state-machine transition + atomic credit release on
--    terminal rejected / cancelled (§3.5, §3.7, §7.3, T6).
--    Generic transition into 'published' is rejected here: publish must go
--    through publish_listing_job so bundle/dossier + credit settle are atomic.
--    Outcomes:
--      transitioned | not_found | revision_mismatch | invalid_transition
--      | forbidden_actor
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.tour_job_transition(
  p_job_id            uuid,
  p_expected_revision integer,
  p_to_status         text,
  p_actor_type        text,
  p_actor_id          text,
  p_note              text DEFAULT NULL
)
RETURNS TABLE (
  outcome       text,
  job_id        uuid,
  from_status   text,
  to_status     text,
  revision      integer,
  hold_released boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_account_id    uuid;
  v_job           public.tour_jobs%ROWTYPE;
  v_next_rev      integer;
  v_edge_valid    boolean := false;
  v_hold_released boolean := false;
  v_rel_outcome   text;
  v_template      text;
  v_now           timestamptz := now();
BEGIN
  PERFORM public.entitlement__require_read_committed();

  IF p_job_id IS NULL THEN
    RAISE EXCEPTION 'tour_job_transition: job_id is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_expected_revision IS NULL OR p_expected_revision < 1 THEN
    RAISE EXCEPTION 'tour_job_transition: expected_revision must be >= 1'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_to_status IS NULL OR p_to_status NOT IN (
    'accepted', 'in_progress', 'needs_info', 'review',
    'published', 'rejected', 'cancelled'
  ) THEN
    RAISE EXCEPTION 'tour_job_transition: invalid target status %', p_to_status
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_actor_type IS NULL OR p_actor_type NOT IN ('account', 'operator', 'system') THEN
    RAISE EXCEPTION 'tour_job_transition: actor_type must be account, operator, or system'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_actor_id IS NULL OR char_length(trim(p_actor_id)) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'tour_job_transition: actor_id must be 1-128 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_note IS NOT NULL AND char_length(p_note) > 1000 THEN
    RAISE EXCEPTION 'tour_job_transition: note is limited to 1000 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Discover immutable account_id unlocked, then follow B1 lock order
  SELECT j.account_id INTO v_account_id
    FROM public.tour_jobs j
   WHERE j.id = p_job_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT
      'not_found'::text, NULL::uuid, NULL::text, NULL::text, NULL::integer, false;
    RETURN;
  END IF;

  -- Lock order step 1: accounts row
  PERFORM 1 FROM public.accounts a WHERE a.id = v_account_id FOR NO KEY UPDATE;

  -- Lock order step 2: tour_jobs row
  SELECT * INTO v_job
    FROM public.tour_jobs j
   WHERE j.id = p_job_id
     FOR UPDATE;

  IF v_job.revision <> p_expected_revision THEN
    RETURN QUERY SELECT
      'revision_mismatch'::text, v_job.id, v_job.status, v_job.status,
      v_job.revision, false;
    RETURN;
  END IF;

  -- Generic transition into 'published' is forbidden; use publish_listing_job
  IF p_to_status = 'published' THEN
    RETURN QUERY SELECT
      'invalid_transition'::text, v_job.id, v_job.status, v_job.status,
      v_job.revision, false;
    RETURN;
  END IF;

  -- Validate state-machine edges (§3.7)
  v_edge_valid := (
    (v_job.status = 'submitted'   AND p_to_status IN ('accepted', 'rejected', 'cancelled'))
    OR (v_job.status = 'accepted'    AND p_to_status IN ('in_progress', 'rejected', 'cancelled'))
    OR (v_job.status = 'in_progress' AND p_to_status IN ('needs_info', 'review', 'rejected', 'cancelled'))
    OR (v_job.status = 'needs_info'  AND p_to_status IN ('in_progress', 'rejected', 'cancelled'))
    OR (v_job.status = 'review'      AND p_to_status IN ('in_progress', 'rejected'))
  );

  IF NOT v_edge_valid THEN
    RETURN QUERY SELECT
      'invalid_transition'::text, v_job.id, v_job.status, v_job.status,
      v_job.revision, false;
    RETURN;
  END IF;

  -- Account actor may only cancel own submitted job or reply to needs_info
  IF p_actor_type = 'account' THEN
    IF p_actor_id <> v_job.account_id::text
       OR NOT (
         (v_job.status = 'submitted' AND p_to_status = 'cancelled')
         OR (v_job.status = 'needs_info' AND p_to_status = 'in_progress')
       ) THEN
      RETURN QUERY SELECT
        'forbidden_actor'::text, v_job.id, v_job.status, v_job.status,
        v_job.revision, false;
      RETURN;
    END IF;
  END IF;

  v_next_rev := v_job.revision + 1;

  -- Release held tour_credit atomically on terminal rejected or cancelled
  IF p_to_status IN ('rejected', 'cancelled') THEN
    SELECT r.outcome INTO v_rel_outcome
      FROM public.entitlement_release(
        v_job.account_id,
        v_job.entitlement_hold_id,
        CASE WHEN p_to_status = 'rejected' THEN 'job_rejected' ELSE 'job_cancelled' END
      ) AS r;

    IF v_rel_outcome NOT IN ('released', 'replay_released') THEN
      RAISE EXCEPTION 'tour_job_transition: failed to release hold % (%)',
        v_job.entitlement_hold_id, v_rel_outcome;
    END IF;

    v_hold_released := (v_rel_outcome = 'released');
  END IF;

  UPDATE public.tour_jobs j
     SET status = p_to_status,
         revision = v_next_rev,
         operator = CASE
           WHEN p_actor_type = 'operator'
                AND p_to_status IN ('accepted', 'in_progress', 'needs_info', 'review', 'rejected')
             THEN p_actor_id
           ELSE j.operator
         END,
         state_reason = COALESCE(p_note, j.state_reason),
         accepted_at = CASE
           WHEN p_to_status = 'accepted' AND j.accepted_at IS NULL THEN v_now
           ELSE j.accepted_at
         END,
         closed_at = CASE
           WHEN p_to_status IN ('rejected', 'cancelled') THEN v_now
           ELSE j.closed_at
         END,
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
    p_to_status,
    p_actor_type,
    p_actor_id,
    v_next_rev,
    p_note,
    v_now
  );

  -- Enqueue lister notification on customer-visible milestones
  v_template := CASE p_to_status
    WHEN 'accepted'   THEN 'job_accepted'
    WHEN 'needs_info' THEN 'job_needs_info'
    WHEN 'rejected'   THEN 'job_rejected'
    WHEN 'cancelled'  THEN 'job_cancelled'
    ELSE NULL
  END;

  IF v_template IS NOT NULL THEN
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
      v_template,
      jsonb_build_object(
        'job_id', v_job.id,
        'from_status', v_job.status,
        'to_status', p_to_status,
        'revision', v_next_rev,
        'note', p_note
      ),
      'job_status:' || v_job.id::text || ':rev:' || v_next_rev::text,
      'pending',
      v_now
    )
    ON CONFLICT (dedupe_key) DO NOTHING;
  END IF;

  RETURN QUERY SELECT
    'transitioned'::text, v_job.id, v_job.status, p_to_status,
    v_next_rev, v_hold_released;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. publish_listing_job: atomic review -> published (or republish) with
--    idempotent publication_key, listing + bundle + dossier + facts creation,
--    first-publish credit settlement (never charging again on republish!),
--    event append, and lister publish notification (§3.5, §7.2, C4).
--    Outcomes:
--      published | replayed | not_found | revision_mismatch | invalid_status
--      | publication_conflict
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.publish_listing_job(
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
  v_plan_status         text;
  v_plan_source         jsonb;
  v_site_id             text;
  v_initial_bytes       bigint;
  v_storage_prefix      text;
  v_approved_input_sha  text;
  v_dossier_body        jsonb;
  v_dossier_sha256      text;
  v_fact_key            text;
  v_fact_entry          jsonb;
  v_fact_state          text;
  v_fact_value          jsonb;
  v_fact_provenance     text;
  v_fact_display_vi     text;
  v_fact_display_en     text;
  v_fact_note_vi        text;
  v_fact_note_en        text;
  v_fact_source_ref     text;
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
  IF p_dossier_json IS NULL OR jsonb_typeof(p_dossier_json) <> 'object' THEN
    RAISE EXCEPTION 'publish_listing_job: dossier_json must be a JSON object'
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

  v_plan_status := COALESCE(NULLIF(p_manifest_json -> 'plan' ->> 'status', ''), 'estimated');
  IF v_plan_status NOT IN ('verified', 'estimated') THEN
    v_plan_status := 'estimated';
  END IF;
  v_plan_source := p_manifest_json -> 'plan' -> 'source';

  v_site_id := COALESCE(
    NULLIF(p_manifest_json ->> 'site_id', ''),
    'site-' || left(replace(v_job.id::text, '-', ''), 12)
  );
  v_initial_bytes := GREATEST(0, COALESCE((p_manifest_json ->> 'initial_bytes')::bigint, 0));

  -- Create or lock existing listing
  IF v_job.listing_id IS NULL THEN
    INSERT INTO public.listings (
      slug,
      owner_account_id,
      draft_id,
      site_id,
      status,
      title,
      property_type,
      property_sub_type,
      unit_precision,
      plan_status,
      plan_source,
      dossier_version
    )
    VALUES (
      p_slug,
      v_job.account_id,
      v_job.draft_id,
      v_site_id,
      'draft',
      trim(p_title),
      v_property_type,
      v_property_sub_type,
      v_unit_precision,
      v_plan_status,
      v_plan_source,
      0
    )
    RETURNING id INTO v_listing_id;

    INSERT INTO public.listing_private (
      listing_id,
      unit_number,
      unparsed_address,
      stack,
      intake_job_id,
      owner_notes
    )
    VALUES (
      v_listing_id,
      COALESCE(NULLIF(v_job.frozen_bundle_json -> 'site' ->> 'unit', ''), 'unknown'),
      NULLIF(v_job.frozen_bundle_json -> 'site' ->> 'address', ''),
      NULLIF(v_job.frozen_bundle_json -> 'trace' ->> 'stack', ''),
      v_job.id,
      NULLIF(v_job.frozen_bundle_json ->> 'renovation_notes', '')
    );

    v_cur_dossier_ver := 0;
  ELSE
    SELECT l.id, l.dossier_version
      INTO v_listing_id, v_cur_dossier_ver
      FROM public.listings l
     WHERE l.id = v_job.listing_id
       FOR UPDATE;
  END IF;

  -- Insert tour bundle row
  SELECT COALESCE(MAX(tb.version), 0) + 1
    INTO v_next_bundle_ver
    FROM public.tour_bundles tb
   WHERE tb.listing_id = v_listing_id;

  v_storage_prefix := 'public/tours/' || v_listing_id::text || '/' || p_bundle_sha256 || '/';
  v_approved_input_sha := encode(
    sha256(convert_to(v_job.frozen_bundle_sha256 || ':' || p_bundle_sha256, 'UTF8')),
    'hex'
  );

  INSERT INTO public.tour_bundles (
    listing_id,
    version,
    content_sha256,
    storage_prefix,
    manifest,
    initial_bytes,
    publication_key,
    approved_input_sha256,
    job_id,
    created_at
  )
  VALUES (
    v_listing_id,
    v_next_bundle_ver,
    p_bundle_sha256,
    v_storage_prefix,
    p_manifest_json,
    v_initial_bytes,
    p_publication_key,
    v_approved_input_sha,
    v_job.id,
    v_now
  )
  RETURNING id INTO v_bundle_id;

  -- Upsert append-only listing_facts if supplied (matching seeded listing_fields keys)
  IF p_facts_json IS NOT NULL THEN
    FOR v_fact_key, v_fact_entry IN
      SELECT kv.key, kv.value
        FROM jsonb_each(p_facts_json) AS kv(key, value)
       WHERE jsonb_typeof(kv.value) = 'object'
         AND EXISTS (SELECT 1 FROM public.listing_fields f WHERE f.key = kv.key)
       ORDER BY kv.key
    LOOP
      v_fact_state := COALESCE(NULLIF(v_fact_entry ->> 'state', ''), 'unknown');
      IF v_fact_state NOT IN ('confirmed', 'excluded', 'unknown', 'withheld') THEN
        CONTINUE;
      END IF;

      UPDATE public.listing_facts lf
         SET superseded_at = v_now
       WHERE lf.listing_id = v_listing_id
         AND lf.field_key = v_fact_key
         AND lf.superseded_at IS NULL;

      IF v_fact_state IN ('unknown', 'withheld') THEN
        v_fact_value := NULL;
        v_fact_provenance := NULL;
        v_fact_display_vi := NULL;
        v_fact_display_en := NULL;
        v_fact_note_vi := NULL;
        v_fact_note_en := NULL;
        v_fact_source_ref := NULL;
      ELSE
        v_fact_value := v_fact_entry -> 'value';
        IF v_fact_state = 'confirmed' AND (v_fact_value IS NULL OR v_fact_value IN ('null'::jsonb, 'false'::jsonb)) THEN
          CONTINUE;
        END IF;
        IF v_fact_state = 'excluded' AND v_fact_value IS NOT NULL AND v_fact_value <> 'false'::jsonb THEN
          v_fact_value := NULL;
        END IF;
        v_fact_provenance := COALESCE(NULLIF(v_fact_entry ->> 'provenance', ''), 'owner_intake');
        IF v_fact_provenance NOT IN ('owner_intake', 'owner_qa_reply', 'verified_plan', 'media_observed', 'operator') THEN
          v_fact_provenance := 'owner_intake';
        END IF;
        v_fact_display_vi := NULLIF(v_fact_entry ->> 'display_vi', '');
        v_fact_display_en := NULLIF(v_fact_entry ->> 'display_en', '');
        v_fact_note_vi := NULLIF(v_fact_entry ->> 'note_vi', '');
        v_fact_note_en := NULLIF(v_fact_entry ->> 'note_en', '');
        v_fact_source_ref := NULLIF(v_fact_entry ->> 'source_ref', '');
      END IF;

      INSERT INTO public.listing_facts (
        listing_id,
        field_key,
        state,
        value,
        display_vi,
        display_en,
        note_vi,
        note_en,
        provenance,
        source_ref,
        confirmed_by,
        confirmed_at,
        created_at
      )
      VALUES (
        v_listing_id,
        v_fact_key,
        v_fact_state,
        v_fact_value,
        v_fact_display_vi,
        v_fact_display_en,
        v_fact_note_vi,
        v_fact_note_en,
        v_fact_provenance,
        v_fact_source_ref,
        CASE WHEN v_fact_state IN ('confirmed', 'excluded') THEN v_job.account_id ELSE NULL END,
        CASE WHEN v_fact_state IN ('confirmed', 'excluded') THEN v_now ELSE NULL END,
        v_now
      );
    END LOOP;
  END IF;

  -- Insert immutable dossier snapshot
  v_next_dossier_ver := v_cur_dossier_ver + 1;
  v_dossier_body := p_dossier_json
    || jsonb_build_object(
         'listing_key', v_listing_id::text,
         'slug', p_slug,
         'version', v_next_dossier_ver
       );
  v_dossier_sha256 := encode(sha256(convert_to(v_dossier_body::text, 'UTF8')), 'hex');

  INSERT INTO public.listing_dossiers (
    listing_id,
    version,
    body,
    sha256,
    created_at
  )
  VALUES (
    v_listing_id,
    v_next_dossier_ver,
    v_dossier_body,
    v_dossier_sha256,
    v_now
  );

  -- Promote listing pointer to published
  UPDATE public.listings l
     SET status = 'published',
         title = trim(p_title),
         current_bundle_id = v_bundle_id,
         dossier_version = v_next_dossier_ver,
         plan_status = v_plan_status,
         plan_source = v_plan_source,
         unit_precision = v_unit_precision,
         published_at = COALESCE(l.published_at, v_now),
         modification_timestamp = v_now
   WHERE l.id = v_listing_id;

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
-- 8. Strict least-privilege grants (§3.1, §8.1, §8.4 Slice C2)
--    - PUBLIC: ZERO grants on tables, sequences, or functions
--    - mirasa_app: SELECT on tour_jobs & tour_job_events; EXECUTE on tour_job_submit ONLY
--      (ZERO direct INSERT/UPDATE/DELETE/TRUNCATE on tour_jobs or tour_job_events)
--    - mirasa_ops: SELECT on tour_jobs & tour_job_events; EXECUTE on
--      tour_job_transition & publish_listing_job ONLY
--    - mirasa_auth: ZERO grants
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE
  public.tour_jobs,
  public.tour_job_events
FROM PUBLIC;

REVOKE ALL ON SEQUENCE public.tour_job_events_id_seq FROM PUBLIC;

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
         'tour_jobs__forbid_mutation',
         'tour_job_submit',
         'tour_job_transition',
         'publish_listing_job'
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
        'REVOKE ALL ON TABLE public.tour_jobs, public.tour_job_events FROM %I',
        v_role
      );
      EXECUTE format(
        'REVOKE ALL ON SEQUENCE public.tour_job_events_id_seq FROM %I',
        v_role
      );
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_app') THEN
    GRANT SELECT ON
      public.tour_jobs,
      public.tour_job_events
    TO mirasa_app;

    GRANT EXECUTE ON FUNCTION public.tour_job_submit(
      uuid, uuid, text, jsonb, text, boolean
    ) TO mirasa_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_ops') THEN
    GRANT SELECT ON
      public.tour_jobs,
      public.tour_job_events
    TO mirasa_ops;

    GRANT EXECUTE ON FUNCTION public.tour_job_transition(
      uuid, integer, text, text, text, text
    ) TO mirasa_ops;

    GRANT EXECUTE ON FUNCTION public.publish_listing_job(
      uuid, integer, text, text, text, jsonb, text, text, jsonb, jsonb
    ) TO mirasa_ops;
  END IF;
END;
$$;
