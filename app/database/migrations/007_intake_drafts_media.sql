-- 007_intake_drafts_media.sql
-- PR3 Slice C1: Broker/landlord intake drafts, private media assets for
-- resumable multipart MinIO uploads, deferred FKs on listings.draft_id and
-- conversations.draft_id, and strict least-privilege grants
-- (docs/APP_ARCHITECTURE_PLAN.md §2.3, §2.5, §3.5, §8.1, §8.4 Slice C1).
--
-- Append-only migration: never modifies 001..006.

-- ---------------------------------------------------------------------------
-- 1. Listing drafts: at most one 'open' draft per account (§3.5, §6.1, T19)
-- ---------------------------------------------------------------------------
CREATE TABLE public.listing_drafts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES public.accounts(id),
  status       text NOT NULL DEFAULT 'open'
               CHECK (status IN ('open', 'submitted', 'abandoned')),
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  total_bytes  bigint NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, account_id)
);

CREATE UNIQUE INDEX listing_drafts_one_open_per_account_idx
  ON public.listing_drafts (account_id)
  WHERE status = 'open';

CREATE INDEX listing_drafts_account_updated_idx
  ON public.listing_drafts (account_id, updated_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Private media assets bound to one draft and one account (§2.5, §3.5)
--    Composite FK (draft_id, account_id) structurally prevents cross-account
--    or cross-draft asset attachment at the database layer.
-- ---------------------------------------------------------------------------
CREATE TABLE public.media_assets (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id          uuid NOT NULL REFERENCES public.listing_drafts(id),
  account_id        uuid NOT NULL REFERENCES public.accounts(id),
  kind              text NOT NULL CHECK (kind IN ('photo', 'video', 'document')),
  s3_key            text NOT NULL UNIQUE
                    CHECK (
                      s3_key ~ '^private/drafts/[A-Za-z0-9_-]{8,128}/[A-Za-z0-9_-]{8,128}\.[a-z0-9]{2,5}$'
                    ),
  upload_id         text,
  original_filename text,
  declared_mime     text,
  detected_mime     text,
  size_bytes        bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  sha256            text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  status            text NOT NULL DEFAULT 'uploading'
                    CHECK (status IN ('uploading', 'uploaded', 'verified', 'rejected', 'deleted')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  completed_at      timestamptz,
  FOREIGN KEY (draft_id, account_id)
    REFERENCES public.listing_drafts (id, account_id)
);

CREATE UNIQUE INDEX media_assets_upload_id_unique_idx
  ON public.media_assets (upload_id)
  WHERE upload_id IS NOT NULL;

CREATE INDEX media_assets_draft_status_idx
  ON public.media_assets (draft_id, status, created_at ASC);

CREATE INDEX media_assets_account_created_idx
  ON public.media_assets (account_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 3. Deferred foreign keys wired in PR3 Slice C1 (§8.1)
-- ---------------------------------------------------------------------------
ALTER TABLE public.listings
  ADD CONSTRAINT listings_draft_id_fkey
  FOREIGN KEY (draft_id)
  REFERENCES public.listing_drafts(id);

ALTER TABLE public.conversations
  ADD CONSTRAINT conversations_draft_id_fkey
  FOREIGN KEY (draft_id)
  REFERENCES public.listing_drafts(id);

-- ---------------------------------------------------------------------------
-- 4. Least-privilege grants (§3.1, §8.1, §8.4 Slice C1)
--    - PUBLIC: zero grants
--    - mirasa_app: SELECT, INSERT, UPDATE on listing_drafts & media_assets
--      (NO DELETE / TRUNCATE; soft delete via status='deleted'/'abandoned')
--    - mirasa_ops: SELECT on listing_drafts & media_assets + scoped verify
--      UPDATE (status, detected_mime, sha256) on media_assets
--    - mirasa_auth: zero grants
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE
  public.listing_drafts,
  public.media_assets
FROM PUBLIC;

DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_auth', 'mirasa_app', 'mirasa_ops']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      EXECUTE format(
        'REVOKE ALL ON TABLE public.listing_drafts, public.media_assets FROM %I',
        v_role
      );
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_app') THEN
    GRANT SELECT, INSERT, UPDATE ON
      public.listing_drafts,
      public.media_assets
    TO mirasa_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'mirasa_ops') THEN
    GRANT SELECT ON
      public.listing_drafts,
      public.media_assets
    TO mirasa_ops;

    GRANT UPDATE (status, detected_mime, sha256) ON
      public.media_assets
    TO mirasa_ops;
  END IF;
END;
$$;
