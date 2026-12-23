-- 021_retention.sql
-- Slice E5: retention schedule for the classes promised on /privacy
-- (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §6.1, §6.2, §6.6). Append-only. Depends on
-- 001..012 only, so it merges independently of 013..020.
--
--   R1  raw intake media of a published job              published_at  + 90 days
--   R2  raw intake media and bundle, rejected/cancelled  closed_at     + 14 days
--   R3  idle drafts never submitted                      last activity + 30 days
--   R4  leads                                            retain_until  (12 months)
--   R5  questions and askers                             first_asked_at / asked_at + 12 months
--   R6  Mira chat text                                   created_at    + 12 months
--   R7  reply tokens                                     expires_at    + 30 days
--
-- DEPLOY: every class starts in 'dry_run', which counts and deletes nothing. Only the
-- migration role can change app_config, so enforcing a class is a deliberate step:
--   UPDATE app_config SET value = jsonb_set(value, '{R3}', '"enforce"') WHERE key = 'retention_mode';
-- ROLLBACK: set the class to 'off'. Deletions are not reversible, by design.
--
-- LOCK ORDER (§3.5): account, draft, job, listing, question; then rows of the class.
-- Claims use NOWAIT and skip a busy subject instead of queueing behind user traffic.
--
-- ERROR CODES: MR021 draft_retention_fenced   the draft's data is being, or was, deleted
--              MR022 turn_in_progress         a chat turn still has an open hold or budget
SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------
-- 1. Stored lead deadline: the date shown to a visitor is the date that is enforced.
--    timestamp + interval clamps month ends (29 Feb 2028 -> 28 Feb 2029).
-- ---------------------------------------------------------------------------
ALTER TABLE public.leads ADD COLUMN retain_until timestamptz;

UPDATE public.leads
   SET retain_until = ((created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '12 months')
                      AT TIME ZONE 'Asia/Ho_Chi_Minh';

ALTER TABLE public.leads ALTER COLUMN retain_until SET NOT NULL;
CREATE INDEX leads_retain_until_idx ON public.leads (retain_until);

CREATE FUNCTION public.leads__set_retain_until()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.retain_until IS NULL THEN
    NEW.retain_until := ((NEW.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '12 months')
                        AT TIME ZONE 'Asia/Ho_Chi_Minh';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER leads_set_retain_until
  BEFORE INSERT ON public.leads
  FOR EACH ROW EXECUTE FUNCTION public.leads__set_retain_until();

-- ---------------------------------------------------------------------------
-- 2. Fence and tombstone columns, surrogate keys, indexes
-- ---------------------------------------------------------------------------
ALTER TABLE public.listing_drafts
  ADD COLUMN retention_fenced_at timestamptz,  -- deletion has begun; never cleared
  ADD COLUMN retention_purged_at timestamptz,  -- storage verified empty and rows cleaned
  ADD CONSTRAINT listing_drafts_retention_order
    CHECK (retention_purged_at IS NULL OR retention_fenced_at IS NOT NULL),
  ADD CONSTRAINT listing_drafts_retention_not_open
    CHECK (retention_fenced_at IS NULL OR status <> 'open');

ALTER TABLE public.media_assets
  ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT media_assets_tombstone CHECK (
    deleted_at IS NULL
    OR (status = 'deleted' AND original_filename IS NULL AND upload_id IS NULL AND sha256 IS NULL)
  );

-- frozen_bundle_sha256 stays as evidence of the original submission only.
ALTER TABLE public.tour_jobs
  ADD COLUMN scrubbed_at timestamptz,
  ADD CONSTRAINT tour_jobs_scrubbed_bundle CHECK (
    scrubbed_at IS NULL
    OR (status IN ('rejected', 'cancelled')
        AND frozen_bundle_json ->> 'schema' = 'mirasa.intake-tombstone/1')
  );

-- Opaque subject keys: audit and task rows must not carry a token hash or a visitor id.
ALTER TABLE public.question_askers
  ADD COLUMN retention_key uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE public.question_reply_tokens
  ADD COLUMN retention_key uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;

ALTER TABLE public.conversation_turns
  ADD COLUMN anonymized_at timestamptz,
  DROP CONSTRAINT conversation_turns_committed_payload,
  ADD CONSTRAINT conversation_turns_committed_payload CHECK (
    CASE WHEN anonymized_at IS NOT NULL THEN
      status <> 'admitted'
      AND num_nonnulls(user_text_redacted, canonical_text, assistant_text,
                       parts_json, effects_json, failure_reason) = 0
    ELSE
      status <> 'committed'
      OR (assistant_text IS NOT NULL AND parts_json IS NOT NULL)
    END
  );

-- Keep the idempotency record so an expired retry cannot reserve credit again.
-- Neither chat history nor replay should load a payload while R6 deletion is pending.
CREATE VIEW public.chat_turn_history_v AS
SELECT t.id, t.conversation_id, t.account_id, t.listing_id, t.idempotency_key, t.input_hmac,
       t.tier, t.status, t.gate_outcome, t.locale, t.dossier_version, t.charged,
       t.entitlement_hold_id, t.usage_event_id, t.cost_microusd, t.created_at, t.committed_at,
       x.expired,
       CASE WHEN NOT x.expired THEN t.user_text_redacted END AS user_text_redacted,
       CASE WHEN NOT x.expired THEN t.canonical_text END AS canonical_text,
       CASE WHEN NOT x.expired THEN t.assistant_text END AS assistant_text,
       CASE WHEN NOT x.expired THEN t.parts_json END AS parts_json,
       CASE WHEN NOT x.expired THEN t.effects_json END AS effects_json,
       CASE WHEN NOT x.expired THEN t.failure_reason END AS failure_reason
  FROM public.conversation_turns t
  CROSS JOIN LATERAL (SELECT t.anonymized_at IS NOT NULL OR
    ((t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '12 months')
      AT TIME ZONE 'Asia/Ho_Chi_Minh' <= clock_timestamp() AS expired) x;
REVOKE ALL ON public.chat_turn_history_v FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;
GRANT SELECT ON public.chat_turn_history_v TO mirasa_app;

CREATE INDEX conversation_turns_retention_idx
  ON public.conversation_turns (created_at) WHERE anonymized_at IS NULL;
CREATE INDEX conversations_draft_idx
  ON public.conversations (draft_id) WHERE draft_id IS NOT NULL;
CREATE INDEX listing_drafts_retention_idx
  ON public.listing_drafts (updated_at) WHERE retention_purged_at IS NULL;
CREATE INDEX media_assets_s3_key_prefix_idx
  ON public.media_assets (s3_key text_pattern_ops);
CREATE INDEX tour_jobs_published_at_idx
  ON public.tour_jobs (published_at) WHERE status = 'published';
CREATE INDEX tour_jobs_closed_at_idx
  ON public.tour_jobs (closed_at) WHERE status IN ('rejected', 'cancelled');
CREATE INDEX listing_questions_first_asked_idx ON public.listing_questions (first_asked_at);
CREATE INDEX question_askers_asked_idx ON public.question_askers (asked_at);
CREATE INDEX question_reply_tokens_expires_idx ON public.question_reply_tokens (expires_at);
CREATE INDEX question_reply_tokens_question_idx ON public.question_reply_tokens (question_id);
CREATE INDEX listing_faq_source_question_idx
  ON public.listing_faq (source_question_id) WHERE source_question_id IS NOT NULL;

-- Subject references for notices. Expression indexes cover every existing row and
-- leave the writers in 008, 010 and the app untouched.
CREATE INDEX notification_outbox_lead_ref_idx
  ON public.notification_outbox ((payload ->> 'lead_id')) WHERE payload ->> 'lead_id' IS NOT NULL;
CREATE INDEX notification_outbox_question_ref_idx
  ON public.notification_outbox ((payload ->> 'question_id')) WHERE payload ->> 'question_id' IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Configuration, runs, tasks and holds
-- ---------------------------------------------------------------------------
INSERT INTO public.app_config (key, value) VALUES
  ('retention_mode', '{"R1":"dry_run","R2":"dry_run","R3":"dry_run","R4":"dry_run","R5":"dry_run","R6":"dry_run","R7":"dry_run"}'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE public.retention_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mode        text NOT NULL CHECK (mode IN ('off', 'dry_run', 'enforce', 'mixed')),
  started_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  counts      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(counts) = 'object'),
  error       text CHECK (char_length(error) <= 200)
);
CREATE INDEX retention_runs_started_idx ON public.retention_runs (started_at DESC);

CREATE TABLE public.retention_tasks (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id              uuid NOT NULL REFERENCES public.retention_runs(id), -- last run that touched it
  class               text NOT NULL CHECK (class IN ('R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7')),
  subject_table       text NOT NULL CHECK (subject_table IN (
                        'tour_jobs', 'listing_drafts', 'leads', 'listing_questions',
                        'question_askers', 'conversation_turns', 'question_reply_tokens')),
  subject_id          uuid NOT NULL,
  generation          integer NOT NULL DEFAULT 1 CHECK (generation >= 1),
  object_prefix       text CHECK (object_prefix ~ '^private/drafts/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/$'),
  due_at              timestamptz NOT NULL,
  state               text NOT NULL DEFAULT 'planned' CHECK (state IN (
                        'planned', 'deleting', 'objects_deleted', 'done', 'failed', 'held', 'cancelled')),
  attempts            integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error          text CHECK (char_length(last_error) <= 200), -- codes only, never keys or personal data
  claim_id            uuid,
  lease_until         timestamptz,
  drain_until         timestamptz, -- do not delete before signed upload URLs have expired
  objects_verified_at timestamptz, -- the prefix was listed empty; retries resume at the commit
  objects_deleted     integer NOT NULL DEFAULT 0,
  uploads_aborted     integer NOT NULL DEFAULT 0,
  reconcile_after     timestamptz, -- list the prefix once more after this, for late writes
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  finished_at         timestamptz,
  UNIQUE (class, subject_table, subject_id, generation),
  CHECK ((object_prefix IS NOT NULL) = (class IN ('R1', 'R2', 'R3')))
);
CREATE UNIQUE INDEX retention_tasks_one_live_idx
  ON public.retention_tasks (class, subject_table, subject_id)
  WHERE state NOT IN ('done', 'cancelled');
CREATE INDEX retention_tasks_subject_idx ON public.retention_tasks (subject_table, subject_id);
CREATE INDEX retention_tasks_live_idx
  ON public.retention_tasks (class, state) WHERE state NOT IN ('done', 'cancelled');
CREATE INDEX retention_tasks_reconcile_idx
  ON public.retention_tasks (class, reconcile_after) WHERE reconcile_after IS NOT NULL;

CREATE TABLE public.retention_holds (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_table text NOT NULL CHECK (subject_table IN (
                  'tour_jobs', 'listing_drafts', 'leads', 'listing_questions', 'question_askers',
                  'conversations', 'conversation_turns', 'question_reply_tokens')),
  subject_id    uuid NOT NULL,
  reason        text NOT NULL CHECK (char_length(trim(reason)) BETWEEN 1 AND 500),
  until         timestamptz, -- NULL: until released
  created_by    text NOT NULL CHECK (char_length(trim(created_by)) BETWEEN 1 AND 128),
  created_at    timestamptz NOT NULL DEFAULT now(),
  released_at   timestamptz,
  released_by   text
);
CREATE INDEX retention_holds_subject_idx
  ON public.retention_holds (subject_table, subject_id) WHERE released_at IS NULL;

-- ---------------------------------------------------------------------------
-- 4. Due subjects: the single definition of every deadline. Planning, the recheck at
--    commit and the proof view all read this view.
--    held   an active hold on the subject or on something it depends on
--    ready  false while a chat turn still has an open credit hold or budget reservation
--    The plain comparison next to each deadline is a coarse filter that can use an index.
-- ---------------------------------------------------------------------------
CREATE VIEW public.retention_due_v AS
WITH holds AS (
  SELECT h.subject_table, h.subject_id
    FROM public.retention_holds h
   WHERE h.released_at IS NULL AND (h.until IS NULL OR h.until > now())
), due AS (
  SELECT 'R1'::text AS class, 'tour_jobs'::text AS subject_table, j.id AS subject_id, j.draft_id,
         ((j.published_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '90 days') AT TIME ZONE 'Asia/Ho_Chi_Minh' AS due_at,
         EXISTS (SELECT 1 FROM holds h WHERE (h.subject_table, h.subject_id) IN (('tour_jobs', j.id), ('listing_drafts', j.draft_id))) AS held,
         true AS ready
    FROM public.tour_jobs j
    JOIN public.listing_drafts d ON d.id = j.draft_id
   WHERE j.status = 'published' AND j.published_at <= now() - interval '89 days'
     AND d.retention_purged_at IS NULL
  UNION ALL
  SELECT 'R2', 'tour_jobs', j.id, j.draft_id,
         ((j.closed_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '14 days') AT TIME ZONE 'Asia/Ho_Chi_Minh',
         EXISTS (SELECT 1 FROM holds h WHERE (h.subject_table, h.subject_id) IN (('tour_jobs', j.id), ('listing_drafts', j.draft_id))),
         true
    FROM public.tour_jobs j
    JOIN public.listing_drafts d ON d.id = j.draft_id
   WHERE j.status IN ('rejected', 'cancelled') AND j.closed_at <= now() - interval '13 days'
     AND (d.retention_purged_at IS NULL OR j.scrubbed_at IS NULL)
  UNION ALL
  -- Activity is the latest edit, upload or intake chat turn. A draft linked to a job or a
  -- listing is never idle.
  SELECT 'R3', 'listing_drafts', d.id, d.id,
         ((GREATEST(d.updated_at, a.last_at, c.last_at) AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '30 days') AT TIME ZONE 'Asia/Ho_Chi_Minh',
         EXISTS (SELECT 1 FROM holds h
                  WHERE (h.subject_table = 'listing_drafts' AND h.subject_id = d.id)
                     OR (h.subject_table = 'conversations' AND h.subject_id IN
                         (SELECT k.id FROM public.conversations k WHERE k.draft_id = d.id))
                     OR (h.subject_table = 'conversation_turns' AND h.subject_id IN
                         (SELECT t.id FROM public.conversations k JOIN public.conversation_turns t ON t.conversation_id = k.id
                           WHERE k.draft_id = d.id))),
         true
    FROM public.listing_drafts d
    CROSS JOIN LATERAL (
      SELECT max(GREATEST(m.created_at, m.completed_at)) AS last_at
        FROM public.media_assets m WHERE m.draft_id = d.id
    ) a
    CROSS JOIN LATERAL (
      SELECT max(t.created_at) AS last_at
        FROM public.conversations k JOIN public.conversation_turns t ON t.conversation_id = k.id
       WHERE k.draft_id = d.id
    ) c
   WHERE d.status IN ('open', 'abandoned') AND d.updated_at <= now() - interval '29 days'
     AND d.retention_purged_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.tour_jobs j WHERE j.draft_id = d.id)
     AND NOT EXISTS (SELECT 1 FROM public.listings l WHERE l.draft_id = d.id)
  UNION ALL
  SELECT 'R4', 'leads', ld.id, NULL, ld.retain_until,
         EXISTS (SELECT 1 FROM holds h WHERE h.subject_table = 'leads' AND h.subject_id = ld.id),
         true
    FROM public.leads ld
   WHERE ld.retain_until <= now()
  UNION ALL
  -- Deleting a question deletes its askers and tokens, so a hold on any of them holds it.
  SELECT 'R5', 'listing_questions', q.id, NULL,
         ((q.first_asked_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '12 months') AT TIME ZONE 'Asia/Ho_Chi_Minh',
         EXISTS (SELECT 1 FROM holds h
                  WHERE (h.subject_table = 'listing_questions' AND h.subject_id = q.id)
                     OR (h.subject_table = 'question_askers' AND h.subject_id IN
                          (SELECT qa.retention_key FROM public.question_askers qa WHERE qa.question_id = q.id))
                     OR (h.subject_table = 'question_reply_tokens' AND h.subject_id IN
                          (SELECT rt.retention_key FROM public.question_reply_tokens rt WHERE rt.question_id = q.id))),
         true
    FROM public.listing_questions q
   WHERE q.first_asked_at <= now() - interval '364 days'
  UNION ALL
  -- An asker who is due before the question goes alone.
  SELECT 'R5', 'question_askers', qa.retention_key, NULL,
         ((qa.asked_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '12 months') AT TIME ZONE 'Asia/Ho_Chi_Minh',
         EXISTS (SELECT 1 FROM holds h WHERE (h.subject_table, h.subject_id) IN (('question_askers', qa.retention_key), ('listing_questions', qa.question_id))),
         true
    FROM public.question_askers qa
    JOIN public.listing_questions q ON q.id = qa.question_id
   WHERE qa.asked_at <= now() - interval '364 days'
     AND ((q.first_asked_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '12 months') AT TIME ZONE 'Asia/Ho_Chi_Minh' > now()
  UNION ALL
  SELECT 'R6', 'conversation_turns', t.id, NULL,
         ((t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '12 months') AT TIME ZONE 'Asia/Ho_Chi_Minh',
         EXISTS (SELECT 1 FROM holds h
                  WHERE (h.subject_table, h.subject_id) IN (('conversation_turns', t.id), ('conversations', t.conversation_id))
                     OR (h.subject_table = 'listing_drafts' AND h.subject_id =
                         (SELECT k.draft_id FROM public.conversations k WHERE k.id = t.conversation_id))),
         t.status <> 'admitted' OR NOT (
           EXISTS (SELECT 1 FROM public.entitlement_holds eh WHERE eh.id = t.entitlement_hold_id AND eh.status = 'active')
           OR EXISTS (SELECT 1 FROM public.llm_usage_events ue WHERE ue.turn_id = t.id AND ue.status = 'reserved'))
    FROM public.conversation_turns t
   WHERE t.anonymized_at IS NULL AND t.created_at <= now() - interval '364 days'
  UNION ALL
  SELECT 'R7', 'question_reply_tokens', rt.retention_key, NULL,
         ((rt.expires_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + interval '30 days') AT TIME ZONE 'Asia/Ho_Chi_Minh',
         EXISTS (SELECT 1 FROM holds h WHERE (h.subject_table, h.subject_id) IN (('question_reply_tokens', rt.retention_key), ('listing_questions', rt.question_id))),
         true
    FROM public.question_reply_tokens rt
   WHERE rt.expires_at <= now() - interval '29 days'
)
SELECT class, subject_table, subject_id, draft_id, due_at, held, ready
  FROM due
 WHERE due_at <= now();

-- The same cutoffs apply to reads while a sweep is disabled, delayed or held.
-- Publish only the draft and class, never a hold or a task.
CREATE VIEW public.expired_drafts_v AS
  SELECT draft_id, class FROM public.retention_due_v WHERE class IN ('R1','R2','R3');
REVOKE ALL ON public.expired_drafts_v FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;
GRANT SELECT ON public.expired_drafts_v TO mirasa_app, mirasa_ops;

CREATE VIEW public.draft_access_v AS
SELECT d.id, d.account_id,
       CASE WHEN e.class = 'R3' THEN 'abandoned' ELSE d.status END AS status,
       CASE WHEN e.class IN ('R2', 'R3') THEN '{}'::jsonb ELSE d.payload_json END AS payload_json,
       CASE WHEN e.class IS NULL THEN d.total_bytes ELSE 0 END AS total_bytes,
       d.created_at, d.updated_at
  FROM public.listing_drafts d LEFT JOIN public.expired_drafts_v e ON e.draft_id = d.id;
REVOKE ALL ON public.draft_access_v FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;
GRANT SELECT ON public.draft_access_v TO mirasa_app;

-- Proof that the schedule is kept: overdue must be zero for an enforced class.
CREATE VIEW public.retention_overdue_v AS
SELECT c.class,
       count(d.subject_id) FILTER (WHERE NOT d.held) AS overdue,
       count(d.subject_id) FILTER (WHERE d.held)     AS held,
       min(d.due_at) FILTER (WHERE NOT d.held)       AS oldest_due_at
  FROM (VALUES ('R1'), ('R2'), ('R3'), ('R4'), ('R5'), ('R6'), ('R7')) AS c(class)
  LEFT JOIN public.retention_due_v d ON d.class = c.class
 GROUP BY c.class;

-- ---------------------------------------------------------------------------
-- 5. Guards. mirasa_app has table-wide UPDATE on drafts, media and turns, so the new
--    columns are protected here. A retention write must come from a function owned by the
--    owner of retention_tasks AND belong to a claimed task for that very subject.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.retention__guard_draft()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_trusted boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.retention_fenced_at IS NULL AND NEW.retention_purged_at IS NULL THEN
      RETURN NEW;
    END IF;
  ELSIF OLD.retention_fenced_at IS NULL AND NEW.retention_fenced_at IS NULL
        AND NEW.retention_purged_at IS NULL THEN
    RETURN NEW;
  ELSIF current_user = (SELECT pg_get_userbyid(k.relowner) FROM pg_class k
                         WHERE k.oid = 'public.retention_tasks'::regclass) THEN
    v_trusted := (OLD.retention_fenced_at IS NULL OR NEW.retention_fenced_at = OLD.retention_fenced_at)
      AND NEW.id = OLD.id
      AND EXISTS (
        SELECT 1 FROM public.retention_tasks t
         WHERE t.object_prefix = 'private/drafts/' || OLD.id::text || '/'
           AND t.state IN ('planned', 'failed', 'deleting', 'objects_deleted'));
  END IF;
  IF NOT v_trusted THEN
    RAISE EXCEPTION 'draft_retention_fenced' USING ERRCODE = 'MR021';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER listing_drafts_retention_guard
  BEFORE INSERT OR UPDATE ON public.listing_drafts
  FOR EACH ROW EXECUTE FUNCTION public.retention__guard_draft();

-- Stops a late upload completion or a late verification from reviving a fenced asset.
CREATE FUNCTION public.retention__guard_media()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_fenced  boolean;
  v_trusted boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.draft_id IS DISTINCT FROM OLD.draft_id THEN
    RAISE EXCEPTION 'draft_retention_fenced' USING ERRCODE = 'MR021';
  END IF;
  SELECT d.retention_fenced_at IS NOT NULL INTO v_fenced
    FROM public.listing_drafts d WHERE d.id = NEW.draft_id;
  IF NOT COALESCE(v_fenced, false) AND NEW.deleted_at IS NULL
     AND (TG_OP = 'INSERT' OR OLD.deleted_at IS NULL) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.deleted_at IS NOT NULL AND NEW.draft_id = OLD.draft_id
     AND current_user = (SELECT pg_get_userbyid(k.relowner) FROM pg_class k
                          WHERE k.oid = 'public.retention_tasks'::regclass) THEN
    v_trusted := EXISTS (
      SELECT 1 FROM public.retention_tasks t
       WHERE t.object_prefix = 'private/drafts/' || NEW.draft_id::text || '/'
         AND t.state = 'objects_deleted');
  END IF;
  IF NOT v_trusted THEN
    RAISE EXCEPTION 'draft_retention_fenced' USING ERRCODE = 'MR021';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER media_assets_retention_guard
  BEFORE INSERT OR UPDATE ON public.media_assets
  FOR EACH ROW EXECUTE FUNCTION public.retention__guard_media();

CREATE FUNCTION public.retention__guard_turn_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.anonymized_at IS NOT NULL THEN
    RAISE EXCEPTION 'conversation_turns.anonymized_at is set by the retention sweep only'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- No new intake chat on a draft whose content is being deleted.
  IF EXISTS (SELECT 1 FROM public.conversations c
               JOIN public.listing_drafts d ON d.id = c.draft_id
              WHERE c.id = NEW.conversation_id
                AND d.status = 'abandoned' AND d.retention_fenced_at IS NOT NULL) THEN
    RAISE EXCEPTION 'draft_retention_fenced' USING ERRCODE = 'MR021';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER conversation_turns_retention_insert
  BEFORE INSERT ON public.conversation_turns
  FOR EACH ROW EXECUTE FUNCTION public.retention__guard_turn_insert();

-- Same rules as 006, plus one exception: the first redaction of a terminal turn. Every
-- column other than the six content columns and the marker must be unchanged; comparing
-- whole rows also covers columns added later.
CREATE OR REPLACE FUNCTION public.conversation_turns__guard_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  c_content CONSTANT text[] := ARRAY['user_text_redacted', 'canonical_text', 'assistant_text',
                                     'parts_json', 'effects_json', 'failure_reason', 'anonymized_at'];
BEGIN
  IF OLD.status <> 'admitted' THEN
    IF OLD.anonymized_at IS NULL AND NEW.anonymized_at IS NOT NULL
       AND (to_jsonb(NEW) - c_content) = (to_jsonb(OLD) - c_content)
       AND current_user = (SELECT pg_get_userbyid(k.relowner) FROM pg_class k
                            WHERE k.oid = 'public.retention_tasks'::regclass) THEN
      -- Separate statement: other roles may not read retention_tasks at all.
      IF EXISTS (
        SELECT 1 FROM public.retention_tasks t
         WHERE (t.class = 'R6' AND t.state = 'deleting'
                AND t.subject_table = 'conversation_turns' AND t.subject_id = OLD.id)
            OR (t.class = 'R3' AND t.state = 'objects_deleted'
                AND t.subject_table = 'listing_drafts'
                AND t.subject_id = (SELECT c.draft_id FROM public.conversations c
                                     WHERE c.id = OLD.conversation_id))) THEN
        RETURN NEW; -- the table CHECK requires all six content columns to be NULL
      END IF;
    END IF;
    RAISE EXCEPTION 'conversation_turns row % is terminal (%) and cannot be modified',
      OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF NEW.anonymized_at IS NOT NULL THEN
    RAISE EXCEPTION 'conversation_turns.anonymized_at is set by the retention sweep only'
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

-- ---------------------------------------------------------------------------
-- 6. Private helpers. No runtime role may execute them.
-- ---------------------------------------------------------------------------
-- Anything missing or misspelt means dry_run: a typo can never delete.
CREATE FUNCTION public.retention__mode(p_class text)
RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT CASE WHEN c.value ->> p_class IN ('off', 'enforce') THEN c.value ->> p_class ELSE 'dry_run' END
    FROM (SELECT (SELECT value FROM public.app_config WHERE key = 'retention_mode') AS value) c
$$;

-- Placing a hold takes this lock exclusively, claims and commits take it shared. A hold is
-- therefore either seen by the sweep or told that deletion already started.
CREATE FUNCTION public.retention__holds_lock_key()
RETURNS bigint LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT 7020261222021::bigint $$;

-- Clears one notice but keeps an opaque key, so a replay cannot send it again. Clearing
-- claim_id fences a delivery worker that is holding the row.
CREATE FUNCTION public.retention__scrub_outbox(p_ref text, p_id uuid, p_asker_key text DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.notification_outbox o
     SET status = CASE WHEN o.status = 'sent' THEN 'sent' ELSE 'dead' END,
         recipient_account_id = NULL,
         recipient_address = NULL,
         payload = '{}'::jsonb,
         dedupe_key = 'retention:' || encode(sha256(convert_to(o.dedupe_key, 'UTF8')), 'hex'),
         last_error = NULL,
         provider_message_id = NULL,
         claim_id = NULL,
         lease_until = NULL
   WHERE ((p_ref = 'lead' AND o.payload ->> 'lead_id' = p_id::text)
       OR (p_ref = 'question' AND o.payload ->> 'question_id' = p_id::text))
     AND (p_asker_key IS NULL OR o.payload ->> 'asker_key' = p_asker_key);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE FUNCTION public.retention__redact_turn(p_turn_id uuid)
RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_turn public.conversation_turns%ROWTYPE;
BEGIN
  SELECT * INTO v_turn FROM public.conversation_turns t WHERE t.id = p_turn_id FOR UPDATE;
  IF NOT FOUND OR v_turn.anonymized_at IS NOT NULL THEN
    RETURN 0;
  END IF;
  -- A process died mid-turn long ago. Close it through the normal path, but leave open
  -- credits and budgets to their own recovery (budget-alert cron) first.
  IF v_turn.status = 'admitted' THEN
    IF EXISTS (SELECT 1 FROM public.entitlement_holds h
                WHERE h.id = v_turn.entitlement_hold_id AND h.status = 'active')
       OR EXISTS (SELECT 1 FROM public.llm_usage_events e
                   WHERE e.turn_id = p_turn_id AND e.status = 'reserved') THEN
      RAISE EXCEPTION 'turn_in_progress' USING ERRCODE = 'MR022';
    END IF;
    UPDATE public.conversation_turns t
       SET status = 'failed', committed_at = now(), failure_reason = 'abandoned'
     WHERE t.id = p_turn_id;
  END IF;
  UPDATE public.conversation_turns t
     SET user_text_redacted = NULL, canonical_text = NULL, assistant_text = NULL,
         parts_json = NULL, effects_json = NULL, failure_reason = NULL,
         anonymized_at = now()
   WHERE t.id = p_turn_id;
  RETURN 1;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Entry points for the sweep (mirasa_ops only)
-- ---------------------------------------------------------------------------
-- The caller holds the session advisory lock, so an unfinished run is a crashed one.
CREATE FUNCTION public.retention_run_start()
RETURNS TABLE (run_id uuid, mode text, class_modes jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_modes jsonb;
  v_mode  text;
  v_id    uuid;
BEGIN
  UPDATE public.retention_runs r
     SET finished_at = clock_timestamp(), error = 'interrupted'
   WHERE r.finished_at IS NULL;

  SELECT jsonb_object_agg(c, public.retention__mode(c)),
         CASE WHEN count(DISTINCT public.retention__mode(c)) > 1 THEN 'mixed'
              ELSE min(public.retention__mode(c)) END
    INTO v_modes, v_mode
    FROM unnest(ARRAY['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7']) AS c;

  INSERT INTO public.retention_runs (mode) VALUES (v_mode) RETURNING id INTO v_id;
  RETURN QUERY SELECT v_id, v_mode, v_modes;
END;
$$;

-- Counts due subjects per class and stores them on the run. Deletes and claims nothing.
CREATE FUNCTION public.retention_dry_run_summary(p_run_id uuid)
RETURNS TABLE (class text, mode text, candidates bigint, held bigint, oldest_due_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_counts jsonb;
BEGIN
  SELECT jsonb_object_agg(v.class, jsonb_build_object(
           'mode', public.retention__mode(v.class), 'candidates', v.overdue,
           'held', v.held, 'oldest_due_at', v.oldest_due_at))
    INTO v_counts
    FROM public.retention_overdue_v v;

  UPDATE public.retention_runs r SET counts = v_counts
   WHERE r.id = p_run_id AND r.finished_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'retention_dry_run_summary: unknown or finished run' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
    SELECT e.key, e.value ->> 'mode', (e.value ->> 'candidates')::bigint,
           (e.value ->> 'held')::bigint, (e.value ->> 'oldest_due_at')::timestamptz
      FROM jsonb_each(v_counts) e ORDER BY e.key;
END;
$$;

-- Claims up to p_limit due subjects of an enforced class. Each media subject is locked,
-- checked again and fenced; from then on its draft cannot be opened, uploaded to or
-- submitted. A task is returned at most once per run.
CREATE FUNCTION public.retention_plan(p_run_id uuid, p_class text, p_limit integer)
RETURNS TABLE (
  task_id       uuid,
  claim_id      uuid,
  subject_table text,
  subject_id    uuid,
  object_prefix text,   -- NULL for database-only classes
  needs_objects boolean -- false when an earlier attempt already verified the prefix empty
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  c_lease CONSTANT interval := interval '5 minutes';
  c_drain CONSTANT interval := interval '10 minutes'; -- signed part URLs live 5 minutes
  v_pick        record;
  v_task        public.retention_tasks%ROWTYPE;
  v_draft       public.listing_drafts%ROWTYPE;
  v_draft_id    uuid;
  v_account_id  uuid;
  v_prefix      text;
  v_claimed     integer := 0;
  v_media       boolean := p_class IN ('R1', 'R2', 'R3');
BEGIN
  IF p_class IS NULL OR p_class NOT IN ('R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7')
     OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'retention_plan: invalid input' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.retention_runs r WHERE r.id = p_run_id AND r.finished_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'retention_plan: unknown or finished run' USING ERRCODE = '22023';
  END IF;
  IF public.retention__mode(p_class) <> 'enforce' THEN
    RETURN;
  END IF;
  PERFORM public.entitlement__require_read_committed();
  PERFORM pg_advisory_xact_lock_shared(public.retention__holds_lock_key());

  -- Holds first: wake tasks whose hold ended, park and record held ones. A prefix that was
  -- already verified empty is past holding.
  UPDATE public.retention_tasks t
     SET state = 'planned', updated_at = now()
   WHERE t.class = p_class AND t.state = 'held'
     AND NOT EXISTS (SELECT 1 FROM public.retention_due_v d
                      WHERE d.class = p_class AND d.subject_table = t.subject_table
                        AND d.subject_id = t.subject_id AND d.held);
  UPDATE public.retention_tasks t
     SET state = 'held', claim_id = NULL, lease_until = NULL, updated_at = now()
   WHERE t.class = p_class AND t.objects_verified_at IS NULL
     AND (t.state IN ('planned', 'failed')
          OR (t.state = 'deleting' AND COALESCE(t.lease_until, '-infinity') < now()))
     AND EXISTS (SELECT 1 FROM public.retention_due_v d
                  WHERE d.class = p_class AND d.subject_table = t.subject_table
                    AND d.subject_id = t.subject_id AND d.held);
  INSERT INTO public.retention_tasks (run_id, class, subject_table, subject_id, generation, object_prefix, due_at, state)
  SELECT p_run_id, p_class, d.subject_table, d.subject_id,
         1 + COALESCE((SELECT max(t.generation) FROM public.retention_tasks t
                        WHERE t.class = p_class AND t.subject_table = d.subject_table AND t.subject_id = d.subject_id), 0),
         CASE WHEN v_media THEN 'private/drafts/' || d.draft_id::text || '/' END, d.due_at, 'held'
    FROM public.retention_due_v d
   WHERE d.class = p_class AND d.held
     AND NOT EXISTS (SELECT 1 FROM public.retention_tasks t
                      WHERE t.class = p_class AND t.subject_table = d.subject_table
                        AND t.subject_id = d.subject_id AND t.state NOT IN ('done', 'cancelled'))
   LIMIT p_limit;

  FOR v_pick IN
    SELECT * FROM (
      -- resume: retries, expired leases and finished drains
      SELECT t.id AS task_id, t.subject_table, t.subject_id, t.due_at, t.attempts, false AS reconcile
        FROM public.retention_tasks t
       WHERE t.class = p_class
         AND t.state IN ('planned', 'deleting', 'objects_deleted', 'failed')
         AND COALESCE(t.lease_until, '-infinity') < now()
         AND COALESCE(t.drain_until, '-infinity') <= now()
         AND (t.run_id <> p_run_id OR t.attempts = 0)
      UNION ALL
      SELECT NULL, d.subject_table, d.subject_id, d.due_at, 0, false
        FROM public.retention_due_v d
       WHERE d.class = p_class AND NOT d.held AND d.ready
         AND NOT EXISTS (SELECT 1 FROM public.retention_tasks t
                          WHERE t.class = p_class AND t.subject_table = d.subject_table
                            AND t.subject_id = d.subject_id AND t.state NOT IN ('done', 'cancelled'))
      UNION ALL
      -- one more look at a purged prefix, in case an upload landed late
      SELECT NULL, t.subject_table, t.subject_id, t.reconcile_after, 0, true
        FROM public.retention_tasks t
       WHERE t.class = p_class AND t.state = 'done' AND t.reconcile_after <= now()
    ) p
    ORDER BY p.attempts, p.due_at, p.subject_id
    LIMIT p_limit
  LOOP
    BEGIN -- a busy subject is skipped, its partial work undone, and tried next tick
      v_prefix := NULL;
      IF v_media THEN
        IF v_pick.subject_table = 'tour_jobs' THEN
          SELECT j.draft_id INTO v_draft_id FROM public.tour_jobs j WHERE j.id = v_pick.subject_id;
        ELSE
          v_draft_id := v_pick.subject_id;
        END IF;
        SELECT d.account_id INTO v_account_id FROM public.listing_drafts d WHERE d.id = v_draft_id;
        PERFORM 1 FROM public.accounts a WHERE a.id = v_account_id FOR NO KEY UPDATE NOWAIT;
        SELECT * INTO v_draft FROM public.listing_drafts d WHERE d.id = v_draft_id FOR UPDATE NOWAIT;
        PERFORM 1 FROM public.tour_jobs j WHERE j.draft_id = v_draft_id FOR UPDATE NOWAIT;
        -- From the locked row, never from a payload or a stored object key.
        v_prefix := 'private/drafts/' || v_draft.id::text || '/';
      END IF;

      -- Recheck under the locks. A verified or purged prefix only needs its commit.
      IF NOT v_pick.reconcile AND NOT EXISTS (
        SELECT 1 FROM public.retention_due_v d
         WHERE d.class = p_class AND d.subject_table = v_pick.subject_table
           AND d.subject_id = v_pick.subject_id AND NOT d.held
      ) AND NOT EXISTS (
        SELECT 1 FROM public.retention_tasks t
         WHERE t.id = v_pick.task_id AND (t.objects_verified_at IS NOT NULL OR (v_media AND v_draft.retention_purged_at IS NOT NULL))
      ) THEN
        UPDATE public.retention_tasks t
           SET state = 'cancelled', last_error = 'not_due', claim_id = NULL, lease_until = NULL,
               finished_at = now(), updated_at = now(), run_id = p_run_id
         WHERE t.id = v_pick.task_id;
        CONTINUE;
      END IF;

      IF v_pick.reconcile THEN
        UPDATE public.retention_tasks t SET reconcile_after = NULL
         WHERE t.class = p_class AND t.subject_table = v_pick.subject_table
           AND t.subject_id = v_pick.subject_id AND t.reconcile_after IS NOT NULL;
      END IF;
      IF v_pick.task_id IS NULL THEN
        INSERT INTO public.retention_tasks (run_id, class, subject_table, subject_id, generation, object_prefix, due_at)
        SELECT p_run_id, p_class, v_pick.subject_table, v_pick.subject_id,
               1 + COALESCE(max(t.generation), 0), v_prefix, v_pick.due_at
          FROM public.retention_tasks t
         WHERE t.class = p_class AND t.subject_table = v_pick.subject_table AND t.subject_id = v_pick.subject_id
        RETURNING * INTO v_task;
      ELSE
        SELECT * INTO v_task FROM public.retention_tasks t WHERE t.id = v_pick.task_id FOR UPDATE;
      END IF;

      IF v_media AND v_draft.retention_fenced_at IS NULL THEN
        -- Quarantine a prefix whose keys and rows disagree about the owner.
        IF EXISTS (SELECT 1 FROM public.media_assets m
                    WHERE (m.draft_id = v_draft.id) IS DISTINCT FROM (m.s3_key LIKE v_prefix || '%')
                      AND (m.draft_id = v_draft.id OR m.s3_key LIKE v_prefix || '%')) THEN
          UPDATE public.retention_tasks t
             SET state = 'failed', last_error = 'object_key_ownership', attempts = t.attempts + 1,
                 run_id = p_run_id, updated_at = now()
           WHERE t.id = v_task.id;
          CONTINUE;
        END IF;

        UPDATE public.listing_drafts d
           SET retention_fenced_at = now(),
               status = CASE WHEN p_class = 'R3' THEN 'abandoned' ELSE d.status END
         WHERE d.id = v_draft.id;

        -- An open upload may hold signed URLs or be completing right now. Wait them out.
        IF p_class = 'R3' AND EXISTS (SELECT 1 FROM public.media_assets m
                                       WHERE m.draft_id = v_draft.id AND m.status = 'uploading') THEN
          UPDATE public.retention_tasks t
             SET drain_until = now() + c_drain, run_id = p_run_id, updated_at = now()
           WHERE t.id = v_task.id;
          CONTINUE;
        END IF;
      END IF;

      UPDATE public.retention_tasks t
         SET state = CASE WHEN t.objects_verified_at IS NOT NULL THEN 'objects_deleted' ELSE 'deleting' END,
             claim_id = gen_random_uuid(), lease_until = now() + c_lease,
             attempts = t.attempts + 1, run_id = p_run_id, updated_at = now()
       WHERE t.id = v_task.id
      RETURNING * INTO v_task;
      v_claimed := v_claimed + 1;
      RETURN QUERY SELECT v_task.id, v_task.claim_id, v_task.subject_table, v_task.subject_id,
                          v_task.object_prefix, v_media AND v_task.objects_verified_at IS NULL;
    EXCEPTION
      WHEN lock_not_available THEN
        CONTINUE;
    END;
  END LOOP;
END;
$$;

-- The worker calls this only after listing the prefix empty: keys, versions and uploads.
CREATE FUNCTION public.retention_objects_done(
  p_task_id uuid, p_claim_id uuid, p_objects_deleted integer, p_uploads_aborted integer
)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE public.retention_tasks t
     SET state = 'objects_deleted',
         objects_verified_at = now(),
         objects_deleted = t.objects_deleted + GREATEST(COALESCE(p_objects_deleted, 0), 0),
         uploads_aborted = t.uploads_aborted + GREATEST(COALESCE(p_uploads_aborted, 0), 0),
         updated_at = now()
   WHERE t.id = p_task_id AND t.claim_id = p_claim_id
     AND t.state = 'deleting' AND t.object_prefix IS NOT NULL;
  RETURN FOUND;
END;
$$;

-- Database cleanup, audit row and task completion in one transaction.
--   done | cancelled (subject gone or no longer due) | held | disabled
--   | not_ready (objects not verified) | stale_claim
CREATE FUNCTION public.retention_commit(p_task_id uuid, p_claim_id uuid)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_task       public.retention_tasks%ROWTYPE;
  v_draft      public.listing_drafts%ROWTYPE;
  v_draft_id   uuid;
  v_account_id uuid;
  v_listing_id uuid;
  v_question   uuid;
  v_asker_key  text;
  v_held       boolean;
  v_counts     jsonb := '{}'::jsonb;
  v_n          integer;
  v_m          integer;
  v_k          integer;
BEGIN
  PERFORM public.entitlement__require_read_committed();
  PERFORM pg_advisory_xact_lock_shared(public.retention__holds_lock_key());
  SELECT * INTO v_task FROM public.retention_tasks t WHERE t.id = p_task_id FOR UPDATE;
  IF NOT FOUND OR p_claim_id IS NULL OR v_task.claim_id IS DISTINCT FROM p_claim_id THEN
    RETURN 'stale_claim';
  END IF;
  IF v_task.state = 'done' THEN
    RETURN 'done'; -- the previous response was lost
  END IF;

  IF v_task.object_prefix IS NOT NULL THEN
    -- Storage may already be gone. A later hold still protects the payload and chat.
    IF v_task.state <> 'objects_deleted' THEN
      RETURN 'not_ready';
    END IF;
    IF EXISTS (SELECT 1 FROM public.retention_due_v d
                WHERE d.class = v_task.class AND d.subject_table = v_task.subject_table
                  AND d.subject_id = v_task.subject_id AND d.held) THEN
      UPDATE public.retention_tasks SET state = 'held', claim_id = NULL, lease_until = NULL, updated_at = now()
       WHERE id = v_task.id;
      RETURN 'held';
    END IF;
    IF v_task.subject_table = 'tour_jobs' THEN
      SELECT j.draft_id INTO v_draft_id FROM public.tour_jobs j WHERE j.id = v_task.subject_id;
    ELSE
      v_draft_id := v_task.subject_id;
    END IF;
    SELECT d.account_id INTO v_account_id FROM public.listing_drafts d WHERE d.id = v_draft_id;
    PERFORM 1 FROM public.accounts a WHERE a.id = v_account_id FOR NO KEY UPDATE;
    SELECT * INTO v_draft FROM public.listing_drafts d WHERE d.id = v_draft_id FOR UPDATE;
    IF v_task.object_prefix <> 'private/drafts/' || v_draft.id::text || '/'
       OR v_draft.retention_fenced_at IS NULL THEN
      RAISE EXCEPTION 'retention_commit: draft is not fenced for this task';
    END IF;

    v_counts := jsonb_build_object('objects', v_task.objects_deleted, 'uploads_aborted', v_task.uploads_aborted);
    IF v_draft.retention_purged_at IS NULL THEN
      UPDATE public.media_assets m
         SET status = 'deleted', deleted_at = now(), original_filename = NULL, upload_id = NULL, sha256 = NULL
       WHERE m.draft_id = v_draft.id AND m.deleted_at IS NULL;
      GET DIAGNOSTICS v_n = ROW_COUNT;
      v_counts := v_counts || jsonb_build_object('media_assets', v_n);

      -- The draft payload repeats the address and unit. A published job keeps it.
      UPDATE public.listing_drafts d
         SET payload_json = CASE WHEN v_task.class = 'R1' THEN d.payload_json ELSE '{}'::jsonb END,
             total_bytes = 0,
             retention_purged_at = now()
       WHERE d.id = v_draft.id;

      IF v_task.class = 'R3' THEN
        SELECT COALESCE(sum(public.retention__redact_turn(t.id)), 0)::integer INTO v_n
          FROM public.conversation_turns t
          JOIN public.conversations c ON c.id = t.conversation_id
         WHERE c.draft_id = v_draft.id AND t.anonymized_at IS NULL;
        v_counts := v_counts || jsonb_build_object('conversation_turns', v_n);
      END IF;
    END IF;

    IF v_task.class = 'R2' THEN
      -- OD-R3: site, trace, notes, fields and media list all go with the bundle.
      UPDATE public.tour_jobs j
         SET frozen_bundle_json = jsonb_build_object(
               'schema', 'mirasa.intake-tombstone/1',
               'job_id', j.id, 'draft_id', j.draft_id,
               'reason', 'retention', 'scrubbed_at', now()),
             scrubbed_at = now()
       WHERE j.id = v_task.subject_id AND j.scrubbed_at IS NULL;
      GET DIAGNOSTICS v_n = ROW_COUNT;
      v_counts := v_counts || jsonb_build_object('bundles_scrubbed', v_n);
    END IF;
  ELSE
    IF v_task.state <> 'deleting' THEN
      RETURN 'stale_claim';
    END IF;
    IF public.retention__mode(v_task.class) <> 'enforce' THEN
      UPDATE public.retention_tasks t
         SET state = 'planned', claim_id = NULL, lease_until = NULL, updated_at = now()
       WHERE t.id = v_task.id;
      RETURN 'disabled';
    END IF;

    -- Take the parent locks first, then ask the due view again.
    CASE v_task.subject_table
      WHEN 'leads' THEN
        PERFORM 1 FROM public.leads l WHERE l.id = v_task.subject_id FOR UPDATE;
      WHEN 'conversation_turns' THEN
        SELECT t.account_id INTO v_account_id FROM public.conversation_turns t WHERE t.id = v_task.subject_id;
        PERFORM 1 FROM public.accounts a WHERE a.id = v_account_id FOR NO KEY UPDATE;
      WHEN 'question_reply_tokens' THEN
        PERFORM 1 FROM public.question_reply_tokens rt WHERE rt.retention_key = v_task.subject_id FOR UPDATE;
      ELSE
        IF v_task.subject_table = 'question_askers' THEN
          SELECT qa.question_id, qa.asker_key INTO v_question, v_asker_key
            FROM public.question_askers qa WHERE qa.retention_key = v_task.subject_id;
        ELSE
          v_question := v_task.subject_id;
        END IF;
        SELECT q.listing_id INTO v_listing_id FROM public.listing_questions q WHERE q.id = v_question;
        -- question_create_or_join and submitOwnerReply take this lock, so nobody joins or
        -- answers a question while it is being removed.
        PERFORM 1 FROM public.listings l WHERE l.id = v_listing_id FOR UPDATE;
        PERFORM 1 FROM public.listing_questions q WHERE q.id = v_question FOR UPDATE;
    END CASE;

    SELECT d.held INTO v_held FROM public.retention_due_v d
     WHERE d.class = v_task.class AND d.subject_table = v_task.subject_table AND d.subject_id = v_task.subject_id;
    IF NOT FOUND THEN
      UPDATE public.retention_tasks t
         SET state = 'cancelled', last_error = 'not_due', lease_until = NULL,
             finished_at = now(), updated_at = now()
       WHERE t.id = v_task.id;
      RETURN 'cancelled';
    ELSIF v_held THEN
      UPDATE public.retention_tasks t
         SET state = 'held', claim_id = NULL, lease_until = NULL, updated_at = now()
       WHERE t.id = v_task.id;
      RETURN 'held';
    END IF;

    CASE v_task.subject_table
      WHEN 'leads' THEN
        v_n := public.retention__scrub_outbox('lead', v_task.subject_id);
        DELETE FROM public.leads l WHERE l.id = v_task.subject_id;
        v_counts := jsonb_build_object('leads', 1, 'notices', v_n);
      WHEN 'listing_questions' THEN
        v_n := public.retention__scrub_outbox('question', v_question);
        UPDATE public.listing_faq f SET source_question_id = NULL WHERE f.source_question_id = v_question;
        DELETE FROM public.question_reply_tokens rt WHERE rt.question_id = v_question;
        GET DIAGNOSTICS v_m = ROW_COUNT;
        DELETE FROM public.question_askers qa WHERE qa.question_id = v_question;
        GET DIAGNOSTICS v_k = ROW_COUNT;
        DELETE FROM public.listing_questions q WHERE q.id = v_question;
        v_counts := jsonb_build_object('questions', 1, 'askers', v_k, 'tokens', v_m, 'notices', v_n);
      WHEN 'question_askers' THEN
        v_n := public.retention__scrub_outbox('question', v_question, v_asker_key);
        DELETE FROM public.question_askers qa WHERE qa.question_id = v_question AND qa.asker_key = v_asker_key;
        v_counts := jsonb_build_object('askers', 1, 'notices', v_n);
      WHEN 'conversation_turns' THEN
        v_counts := jsonb_build_object('conversation_turns', public.retention__redact_turn(v_task.subject_id));
      WHEN 'question_reply_tokens' THEN
        DELETE FROM public.question_reply_tokens rt WHERE rt.retention_key = v_task.subject_id;
        v_counts := jsonb_build_object('tokens', 1);
    END CASE;
  END IF;

  INSERT INTO public.audit_events (actor, action, subject_type, subject_id, request_id, detail)
  VALUES ('retention', 'retention.commit', v_task.subject_table, v_task.subject_id::text,
          'retention:' || v_task.id::text,
          jsonb_build_object('class', v_task.class, 'generation', v_task.generation, 'counts', v_counts));

  UPDATE public.retention_tasks t
     SET state = 'done', last_error = NULL, lease_until = NULL, finished_at = now(), updated_at = now(),
         reconcile_after = CASE WHEN t.object_prefix IS NOT NULL AND v_draft.retention_purged_at IS NULL
                                THEN now() + interval '1 day' END
   WHERE t.id = v_task.id;
  RETURN 'done';
END;
$$;

-- p_error NULL returns an unfinished claim (time ran out); a code records a failed attempt.
CREATE FUNCTION public.retention_release(p_task_id uuid, p_claim_id uuid, p_error text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_error !~ '^[a-z0-9_:]{1,120}$' THEN
    RAISE EXCEPTION 'retention_release: error must be a short code' USING ERRCODE = '22023';
  END IF;
  UPDATE public.retention_tasks t
     SET state = CASE WHEN p_error IS NULL THEN t.state ELSE 'failed' END,
         last_error = COALESCE(p_error, t.last_error),
         attempts = CASE WHEN p_error IS NULL THEN GREATEST(t.attempts - 1, 0) ELSE t.attempts END,
         claim_id = NULL, lease_until = NULL, updated_at = now()
   WHERE t.id = p_task_id AND t.claim_id = p_claim_id
     AND t.state IN ('deleting', 'objects_deleted');
  RETURN FOUND;
END;
$$;

CREATE FUNCTION public.retention_run_finish(p_run_id uuid, p_counts jsonb, p_error text)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE public.retention_runs r
     SET finished_at = clock_timestamp(), counts = COALESCE(p_counts, r.counts), error = left(p_error, 200)
   WHERE r.id = p_run_id AND r.finished_at IS NULL
$$;

-- Holds for disputes and legal requests. 'already_started' means some or all of the data
-- may be gone; the hold still stops whatever has not been deleted yet.
CREATE FUNCTION public.retention_hold_place(
  p_subject_table text, p_subject_id uuid, p_reason text, p_until timestamptz, p_created_by text
)
RETURNS TABLE (hold_id uuid, outcome text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_exists   boolean;
  v_started  boolean;
  v_draft_id uuid;
  v_id       uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(public.retention__holds_lock_key());

  v_exists := CASE p_subject_table
    WHEN 'tour_jobs'             THEN EXISTS (SELECT 1 FROM public.tour_jobs x WHERE x.id = p_subject_id)
    WHEN 'listing_drafts'        THEN EXISTS (SELECT 1 FROM public.listing_drafts x WHERE x.id = p_subject_id)
    WHEN 'leads'                 THEN EXISTS (SELECT 1 FROM public.leads x WHERE x.id = p_subject_id)
    WHEN 'listing_questions'     THEN EXISTS (SELECT 1 FROM public.listing_questions x WHERE x.id = p_subject_id)
    WHEN 'question_askers'       THEN EXISTS (SELECT 1 FROM public.question_askers x WHERE x.retention_key = p_subject_id)
    WHEN 'conversations'         THEN EXISTS (SELECT 1 FROM public.conversations x WHERE x.id = p_subject_id)
    WHEN 'conversation_turns'    THEN EXISTS (SELECT 1 FROM public.conversation_turns x WHERE x.id = p_subject_id)
    WHEN 'question_reply_tokens' THEN EXISTS (SELECT 1 FROM public.question_reply_tokens x WHERE x.retention_key = p_subject_id)
    ELSE false END;
  v_draft_id := CASE p_subject_table
    WHEN 'listing_drafts' THEN p_subject_id
    WHEN 'tour_jobs' THEN (SELECT x.draft_id FROM public.tour_jobs x WHERE x.id = p_subject_id) END;

  -- A hold on a draft or its job concerns the same prefix.
  v_started := EXISTS (
    SELECT 1 FROM public.retention_tasks t
     WHERE (t.object_prefix = 'private/drafts/' || v_draft_id::text || '/'
            AND t.state <> 'cancelled'
            AND (t.lease_until IS NOT NULL OR t.objects_verified_at IS NOT NULL
                 OR (t.attempts > 0 AND t.last_error IS DISTINCT FROM 'object_key_ownership')))
        OR (t.subject_table = p_subject_table AND t.subject_id = p_subject_id AND t.state = 'done'))
    OR (p_subject_table = 'conversation_turns' AND EXISTS (
         SELECT 1 FROM public.conversation_turns x WHERE x.id = p_subject_id AND x.anonymized_at IS NOT NULL))
    OR (p_subject_table = 'conversations' AND EXISTS (
         SELECT 1 FROM public.conversation_turns x
          WHERE x.conversation_id = p_subject_id AND x.anonymized_at IS NOT NULL));

  -- A mistyped id must not look like protection.
  IF NOT v_exists AND NOT v_started THEN
    RAISE EXCEPTION 'retention_hold_place: subject not found' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.retention_holds (subject_table, subject_id, reason, until, created_by)
  VALUES (p_subject_table, p_subject_id, p_reason, p_until, p_created_by)
  RETURNING id INTO v_id;
  INSERT INTO public.audit_events (actor, action, subject_type, subject_id, result_ref)
  VALUES (p_created_by, 'retention.hold_placed', p_subject_table, p_subject_id::text, 'retention_hold:' || v_id::text);

  RETURN QUERY SELECT v_id, CASE WHEN v_started THEN 'already_started' ELSE 'placed' END;
END;
$$;

CREATE FUNCTION public.retention_hold_release(p_hold_id uuid, p_actor text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_hold public.retention_holds%ROWTYPE;
BEGIN
  IF p_actor IS NULL OR char_length(trim(p_actor)) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'retention_hold_release: actor is required' USING ERRCODE = '22023';
  END IF;
  UPDATE public.retention_holds h SET released_at = now(), released_by = p_actor
   WHERE h.id = p_hold_id AND h.released_at IS NULL
  RETURNING * INTO v_hold;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.audit_events (actor, action, subject_type, subject_id, result_ref)
  VALUES (p_actor, 'retention.hold_released', v_hold.subject_table, v_hold.subject_id::text, 'retention_hold:' || v_hold.id::text);
  RETURN true;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Privileges: mirasa_ops reads the state and runs the entry points, nobody else
-- ---------------------------------------------------------------------------
REVOKE ALL ON
  public.retention_runs, public.retention_tasks, public.retention_holds,
  public.retention_due_v, public.retention_overdue_v
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;
GRANT SELECT ON
  public.retention_runs, public.retention_tasks, public.retention_holds, public.retention_overdue_v
TO mirasa_ops;

REVOKE ALL ON FUNCTION
  public.leads__set_retain_until(),
  public.conversation_turns__guard_update(),
  public.retention__guard_draft(),
  public.retention__guard_media(),
  public.retention__guard_turn_insert(),
  public.retention__mode(text),
  public.retention__holds_lock_key(),
  public.retention__scrub_outbox(text, uuid, text),
  public.retention__redact_turn(uuid),
  public.retention_run_start(),
  public.retention_dry_run_summary(uuid),
  public.retention_plan(uuid, text, integer),
  public.retention_objects_done(uuid, uuid, integer, integer),
  public.retention_commit(uuid, uuid),
  public.retention_release(uuid, uuid, text),
  public.retention_run_finish(uuid, jsonb, text),
  public.retention_hold_place(text, uuid, text, timestamptz, text),
  public.retention_hold_release(uuid, text)
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;

GRANT EXECUTE ON FUNCTION
  public.retention_run_start(),
  public.retention_dry_run_summary(uuid),
  public.retention_plan(uuid, text, integer),
  public.retention_objects_done(uuid, uuid, integer, integer),
  public.retention_commit(uuid, uuid),
  public.retention_release(uuid, uuid, text),
  public.retention_run_finish(uuid, jsonb, text),
  public.retention_hold_place(text, uuid, text, timestamptz, text),
  public.retention_hold_release(uuid, text)
TO mirasa_ops;

-- ---------------------------------------------------------------------------
-- 9. Check the effective result
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_role text;
  v_leak text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_app', 'mirasa_auth'] LOOP
    SELECT string_agg(o.name, ', ') INTO v_leak
      FROM (
        SELECT c.relname AS name FROM pg_catalog.pg_class c
         WHERE c.relnamespace = 'public'::regnamespace AND c.relname LIKE 'retention\_%' AND c.relkind IN ('r', 'v')
           AND (has_any_column_privilege(v_role, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
                OR has_table_privilege(v_role, c.oid, 'DELETE, TRUNCATE, TRIGGER'))
        UNION ALL
        SELECT p.proname FROM pg_catalog.pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'retention\_%'
           AND has_function_privilege(v_role, p.oid, 'EXECUTE')
      ) o;
    IF v_leak IS NOT NULL THEN
      RAISE EXCEPTION '021: % can reach retention objects: %', v_role, v_leak;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM unnest(ARRAY['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7']) c
              WHERE public.retention__mode(c) = 'enforce') THEN
    RAISE EXCEPTION '021: a class would enforce before its dry runs were reviewed';
  END IF;
END;
$$;
