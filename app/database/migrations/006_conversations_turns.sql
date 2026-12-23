-- 006_conversations_turns.sql
-- PR2 Slice B3: Scoped conversations, verified turn persistence, deferred FKs
-- for llm_usage_events.turn_id and question_askers.conversation_id, terminal
-- turn immutability guards, and least-privilege role grants
-- (docs/APP_ARCHITECTURE_PLAN.md §3.6, §5.1–5.3, §8.1, §8.3 Slice B3).
--
-- Append-only migration: never modifies 001..005. Preserves all B1/B4 grants.

-- ---------------------------------------------------------------------------
-- 1. Conversations: strictly scoped to one account + one surface + one listing
--    (or one draft in PR3). History is NEVER shared across listings or surfaces.
-- ---------------------------------------------------------------------------
CREATE TABLE public.conversations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES public.accounts(id),
  listing_id   uuid REFERENCES public.listings(id),
  draft_id     uuid, -- nullable without FK until PR3 creates listing_drafts (§8.1)
  surface      text NOT NULL DEFAULT 'listing_public'
               CHECK (surface IN ('listing_public', 'intake')),
  skill        text NOT NULL DEFAULT 'mira.listing'
               CHECK (skill IN ('mira.listing', 'mira.intake')),
  locale       text NOT NULL DEFAULT 'vi'
               CHECK (locale IN ('vi', 'en')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  last_turn_at timestamptz,
  CONSTRAINT conversations_surface_target CHECK (
    (surface = 'listing_public' AND listing_id IS NOT NULL AND draft_id IS NULL)
    OR (surface = 'intake' AND draft_id IS NOT NULL AND listing_id IS NULL)
  ),
  CONSTRAINT conversations_surface_skill CHECK (
    (surface = 'listing_public' AND skill = 'mira.listing')
    OR (surface = 'intake' AND skill = 'mira.intake')
  )
);

CREATE INDEX conversations_account_listing_idx
  ON public.conversations (account_id, listing_id)
  WHERE listing_id IS NOT NULL;

CREATE INDEX conversations_account_updated_idx
  ON public.conversations (account_id, updated_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Conversation turns: completion-only verified turns with server-derived
--    idempotency key, input HMAC binding, entitlement hold link, and usage ref.
-- ---------------------------------------------------------------------------
CREATE TABLE public.conversation_turns (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id     uuid NOT NULL REFERENCES public.conversations(id),
  account_id          uuid NOT NULL REFERENCES public.accounts(id),
  listing_id          uuid REFERENCES public.listings(id),
  idempotency_key     text NOT NULL UNIQUE
                      CHECK (char_length(trim(idempotency_key)) > 0),
  input_hmac          bytea NOT NULL
                      CHECK (octet_length(input_hmac) = 32),
  tier                text NOT NULL DEFAULT 'lc2'
                      CHECK (tier IN ('deterministic', 'lc2')),
  status              text NOT NULL DEFAULT 'admitted'
                      CHECK (status IN ('admitted', 'committed', 'failed', 'fallback')),
  gate_outcome        text
                      CHECK (gate_outcome IN ('passed', 'repaired', 'fallback')),
  locale              text NOT NULL DEFAULT 'vi'
                      CHECK (locale IN ('vi', 'en')),
  dossier_version     integer
                      CHECK (dossier_version IS NULL OR dossier_version > 0),
  charged             boolean NOT NULL DEFAULT false,
  user_text_redacted  text,
  canonical_text      text,
  assistant_text      text,
  parts_json          jsonb,
  effects_json        jsonb,
  entitlement_hold_id uuid UNIQUE REFERENCES public.entitlement_holds(id),
  usage_event_id      uuid, -- last usage event id (llm_usage_events.turn_id holds the authoritative FK to conversation_turns)
  cost_microusd       bigint CHECK (cost_microusd IS NULL OR cost_microusd >= 0),
  failure_reason      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  committed_at        timestamptz,
  CONSTRAINT conversation_turns_charge_invariant CHECK (
    NOT charged
    OR (status = 'committed' AND tier = 'lc2' AND entitlement_hold_id IS NOT NULL)
  ),
  CONSTRAINT conversation_turns_terminal_ts CHECK (
    (status = 'admitted' AND committed_at IS NULL)
    OR (status <> 'admitted' AND committed_at IS NOT NULL)
  ),
  CONSTRAINT conversation_turns_committed_payload CHECK (
    status <> 'committed'
    OR (assistant_text IS NOT NULL AND parts_json IS NOT NULL)
  )
);

CREATE INDEX conversation_turns_conv_created_idx
  ON public.conversation_turns (conversation_id, created_at DESC);

CREATE INDEX conversation_turns_account_created_idx
  ON public.conversation_turns (account_id, created_at DESC);

CREATE INDEX conversation_turns_listing_created_idx
  ON public.conversation_turns (listing_id, created_at DESC)
  WHERE listing_id IS NOT NULL;

CREATE INDEX conversation_turns_admitted_idx
  ON public.conversation_turns (created_at)
  WHERE status = 'admitted';

-- ---------------------------------------------------------------------------
-- 3. Deferred foreign keys wired in PR2 Slice B3 (§8.1, §8.3)
-- ---------------------------------------------------------------------------
ALTER TABLE public.llm_usage_events
  ADD CONSTRAINT llm_usage_events_turn_id_fkey
  FOREIGN KEY (turn_id)
  REFERENCES public.conversation_turns(id);

ALTER TABLE public.question_askers
  ADD CONSTRAINT question_askers_conversation_id_fkey
  FOREIGN KEY (conversation_id)
  REFERENCES public.conversations(id);

-- ---------------------------------------------------------------------------
-- 4. Terminal-turn immutability guard (§5.1: late result cannot overwrite a
--    terminal turn; identity columns never mutate).
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.conversation_turns__guard_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.status <> 'admitted' THEN
    RAISE EXCEPTION 'conversation_turns row % is terminal (%) and cannot be modified',
      OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF (NEW.id, NEW.conversation_id, NEW.account_id, NEW.listing_id,
      NEW.idempotency_key, NEW.input_hmac, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.conversation_id, OLD.account_id, OLD.listing_id,
      OLD.idempotency_key, OLD.input_hmac, OLD.created_at) THEN
    RAISE EXCEPTION 'conversation_turns row % identity fields are immutable', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER conversation_turns_guard_update
  BEFORE UPDATE ON public.conversation_turns
  FOR EACH ROW EXECUTE FUNCTION public.conversation_turns__guard_update();

-- ---------------------------------------------------------------------------
-- 5. Least-privilege grants (§3.1, §8.3 Slice B3)
--    - PUBLIC: zero grants on new tables and trigger function
--    - mirasa_app: SELECT, INSERT, UPDATE on conversations & conversation_turns
--      (NO DELETE / TRUNCATE)
--    - mirasa_ops: SELECT on conversations & conversation_turns
--    - mirasa_auth: zero grants
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE
  public.conversations,
  public.conversation_turns
FROM PUBLIC;

REVOKE ALL ON FUNCTION public.conversation_turns__guard_update() FROM PUBLIC;

DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_auth', 'mirasa_app', 'mirasa_ops']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      EXECUTE format(
        'REVOKE ALL ON TABLE public.conversations, public.conversation_turns FROM %I',
        v_role
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION public.conversation_turns__guard_update() FROM %I',
        v_role
      );
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_app') THEN
    GRANT SELECT, INSERT, UPDATE ON
      public.conversations,
      public.conversation_turns
    TO mirasa_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_ops') THEN
    GRANT SELECT ON
      public.conversations,
      public.conversation_turns
    TO mirasa_ops;
  END IF;
END;
$$;
