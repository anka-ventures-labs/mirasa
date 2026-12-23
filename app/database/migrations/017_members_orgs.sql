-- 017_members_orgs.sql
-- Slice E3, step 1 of 2: who may act on a home or an offer
-- (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §3.1-3.3, §4.1, §7 OD-E4).
--
-- Adds the organization seam (empty), property and listing grants, the ownership epoch,
-- verification requests, and the state 018 needs: visibility, owner limits, a listing
-- revision and answer idempotency. Runtime roles get nothing in this file except read
-- access for mirasa_ops, without invitation secrets.
--
-- OWNERS ARE NEVER GUESSED. A legacy lister becomes `property_owner` only if the account
-- says lister_kind = 'owner' and no other owner account lists the same home. Every other
-- legacy lister (broker, agency, undeclared, ambiguous) keeps running the offer as
-- `authorized_agent`. An operator settles those with property_owner_confirm (018).
--
-- DEPLOY (017-018 run together): stop the old app, migrate, start the new build. The old
-- build answers questions through privileges that 018 removes.
-- Numbered before 021 but may run after it. Neither file depends on the other's order.

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Organizations: a seam, not a feature. No row, no power.
-- ---------------------------------------------------------------------------
CREATE TABLE public.organizations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug       text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name       text NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 200),
  kind       text NOT NULL CHECK (kind IN ('agency', 'developer')),
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.organization_members (
  org_id     uuid NOT NULL REFERENCES public.organizations(id),
  account_id uuid NOT NULL REFERENCES public.accounts(id),
  role       text NOT NULL CHECK (role IN ('agency_admin', 'agent')),
  status     text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, account_id)
);
CREATE INDEX organization_members_account_idx ON public.organization_members (account_id);

-- ---------------------------------------------------------------------------
-- 2. New state on existing tables
-- ---------------------------------------------------------------------------
ALTER TABLE public.accounts
  ADD COLUMN broker_verification text NOT NULL DEFAULT 'self_declared'
    CHECK (broker_verification IN ('self_declared', 'verified_broker'));

ALTER TABLE public.properties
  ADD COLUMN org_id uuid REFERENCES public.organizations(id),
  ADD COLUMN ownership_epoch integer NOT NULL DEFAULT 1 CHECK (ownership_epoch >= 1),
  -- Set when the owner closes the home. Blocks new offers: `sold` until handover,
  -- `rented` (leases only) until the owner says it is available again.
  ADD COLUMN availability_hold text CHECK (availability_hold IN ('rented', 'sold'));

ALTER TABLE public.listings
  ADD COLUMN org_id uuid REFERENCES public.organizations(id),
  -- The epoch the offer was made in. After a handover nobody reaches it through the home.
  ADD COLUMN ownership_epoch integer NOT NULL DEFAULT 1 CHECK (ownership_epoch >= 1),
  ADD COLUMN visibility text CHECK (visibility IN ('public', 'unlisted', 'private')),
  ADD COLUMN visibility_set_at timestamptz,           -- NULL: nobody has chosen yet
  -- Limits the home's owner put on someone else's offer. Delegates cannot lift them.
  ADD COLUMN visibility_ceiling text CHECK (visibility_ceiling IN ('unlisted', 'private')),
  ADD COLUMN owner_paused boolean NOT NULL DEFAULT false,
  -- Counts lifecycle and visibility changes, so a pause and resume is not mistaken for no change.
  ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1);

-- ---------------------------------------------------------------------------
-- 3. Grants. Rows are history: only status, dates and a pending recipient ever change.
--    An invitation stores hashes, never the address or the secret.
-- ---------------------------------------------------------------------------
CREATE TABLE public.property_members (
  grant_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id       uuid NOT NULL REFERENCES public.properties(id),
  account_id        uuid REFERENCES public.accounts(id),   -- NULL until the invitation is accepted
  role              text NOT NULL CHECK (role IN ('property_owner', 'authorized_agent', 'viewer')),
  status            text NOT NULL CHECK (status IN ('invited', 'active', 'revoked')),
  verification      text NOT NULL DEFAULT 'self_declared' CHECK (verification IN ('self_declared', 'verified_owner')),
  ownership_epoch   integer NOT NULL CHECK (ownership_epoch >= 1),
  parent_grant_id   uuid REFERENCES public.property_members(grant_id),   -- the owner grant it derives from
  private_access    boolean NOT NULL DEFAULT false,        -- may read the unit and address
  origin            text NOT NULL CHECK (origin IN ('migration', 'publication', 'invitation', 'operator')),
  granted_by        uuid REFERENCES public.accounts(id),   -- NULL: the system or an operator
  granted_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz,
  revoked_at        timestamptz,
  invite_token_hash bytea UNIQUE CHECK (octet_length(invite_token_hash) = 32),
  recipient_hash    bytea CHECK (octet_length(recipient_hash) = 32),
  invite_expires_at timestamptz,
  CHECK (status <> 'active' OR account_id IS NOT NULL),
  CHECK ((status = 'invited') = (invite_token_hash IS NOT NULL)),
  CHECK (num_nonnulls(invite_token_hash, recipient_hash, invite_expires_at) IN (0, 3)),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CHECK (origin <> 'invitation' OR (granted_by IS NOT NULL AND parent_grant_id IS NOT NULL)),
  CHECK (account_id IS DISTINCT FROM granted_by OR account_id IS NULL),
  -- Ownership is never given by invitation, never derived and does not run out.
  CHECK (role <> 'property_owner' OR (origin <> 'invitation' AND parent_grant_id IS NULL AND expires_at IS NULL)),
  CHECK (verification = 'self_declared' OR role = 'property_owner')
);
CREATE UNIQUE INDEX property_members_one_active
  ON public.property_members (property_id, account_id, ownership_epoch) WHERE status = 'active';
CREATE INDEX property_members_account_idx ON public.property_members (account_id) WHERE status = 'active';
CREATE INDEX property_members_parent_idx ON public.property_members (parent_grant_id) WHERE parent_grant_id IS NOT NULL;

-- parent_grant_id is the lister's own grant on the home, so losing that ends these too.
CREATE TABLE public.listing_members (
  grant_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id        uuid NOT NULL REFERENCES public.listings(id),
  account_id        uuid REFERENCES public.accounts(id),
  role              text NOT NULL CHECK (role IN ('authorized_agent', 'viewer')),
  status            text NOT NULL CHECK (status IN ('invited', 'active', 'revoked')),
  parent_grant_id   uuid NOT NULL REFERENCES public.property_members(grant_id),
  private_access    boolean NOT NULL DEFAULT false,
  granted_by        uuid NOT NULL REFERENCES public.accounts(id),
  granted_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz,
  revoked_at        timestamptz,
  invite_token_hash bytea UNIQUE CHECK (octet_length(invite_token_hash) = 32),
  recipient_hash    bytea CHECK (octet_length(recipient_hash) = 32),
  invite_expires_at timestamptz,
  CHECK (status <> 'active' OR account_id IS NOT NULL),
  CHECK ((status = 'invited') = (invite_token_hash IS NOT NULL)),
  CHECK (num_nonnulls(invite_token_hash, recipient_hash, invite_expires_at) IN (0, 3)),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CHECK (account_id IS DISTINCT FROM granted_by)
);
CREATE UNIQUE INDEX listing_members_one_active
  ON public.listing_members (listing_id, account_id) WHERE status = 'active';
CREATE INDEX listing_members_account_idx ON public.listing_members (account_id) WHERE status = 'active';
CREATE INDEX listing_members_parent_idx ON public.listing_members (parent_grant_id);

-- Evidence for a future badge (OD-E4). Nothing writes here yet and no function can set a
-- verified tier, so every badge reads as self-declared.
CREATE TABLE public.verification_requests (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL REFERENCES public.accounts(id),
  kind           text NOT NULL CHECK (kind IN ('verified_owner', 'verified_broker')),
  property_id    uuid REFERENCES public.properties(id),
  grant_id       uuid REFERENCES public.property_members(grant_id),
  evidence_keys  text[] NOT NULL DEFAULT '{}',
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  reviewer       text,
  decision_note  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  decided_at     timestamptz,
  CHECK ((kind = 'verified_owner') = (property_id IS NOT NULL)),
  CHECK ((status IN ('approved', 'rejected')) = (reviewer IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK (array_to_string(evidence_keys, ' ', '') = ''
         OR array_to_string(evidence_keys, ' ', '') ~ ('^(private/verification/' || id::text || '/[A-Za-z0-9._/-]+( |$))+$'))
);
CREATE INDEX verification_requests_open_idx ON public.verification_requests (created_at) WHERE status = 'pending';

-- One row per answer, so that a retry returns the first result instead of answering twice.
CREATE TABLE public.question_answer_requests (
  account_id      uuid NOT NULL REFERENCES public.accounts(id),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_.:-]{8,128}$'),
  question_id     uuid NOT NULL REFERENCES public.listing_questions(id) ON DELETE CASCADE,
  payload_sha256  bytea NOT NULL CHECK (octet_length(payload_sha256) = 32),
  result          jsonb NOT NULL,   -- outcome, IDs and versions only
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, idempotency_key)
);
CREATE INDEX question_answer_requests_question_idx ON public.question_answer_requests (question_id);

-- ---------------------------------------------------------------------------
-- 4. The grants that count right now. Every reader and writer asks these views, so an
--    expiry, suspension, revocation or handover takes effect at once, before any cleanup.
--    The person acting must also be `verified`; the session helper (012) checks that.
-- ---------------------------------------------------------------------------
CREATE VIEW public.property_grants_current_v AS
SELECT g.grant_id, g.property_id, g.account_id, g.role, g.verification, g.private_access, g.parent_grant_id
  FROM public.property_members g
  JOIN public.properties p ON p.id = g.property_id AND p.ownership_epoch = g.ownership_epoch
  JOIN public.accounts a ON a.id = g.account_id AND a.status <> 'suspended'
 WHERE g.status = 'active'
   AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
   AND (g.parent_grant_id IS NULL OR EXISTS (
     SELECT 1 FROM public.property_members o JOIN public.accounts oa ON oa.id = o.account_id AND oa.status <> 'suspended'
      WHERE o.grant_id = g.parent_grant_id AND o.role = 'property_owner' AND o.status = 'active'
        AND o.property_id = g.property_id AND o.ownership_epoch = p.ownership_epoch));

-- Offers of the current epoch whose lister still has authority over the home.
CREATE VIEW public.listing_authority_v AS
SELECT l.id AS listing_id, l.property_id, l.lister_account_id, g.grant_id AS lister_grant_id
  FROM public.listings l
  JOIN public.properties p ON p.id = l.property_id AND p.ownership_epoch = l.ownership_epoch
  JOIN public.property_grants_current_v g
    ON g.property_id = l.property_id AND g.account_id = l.lister_account_id
   AND g.role IN ('property_owner', 'authorized_agent');

CREATE VIEW public.listing_grants_current_v AS
SELECT m.grant_id, m.listing_id, m.account_id, m.role, m.private_access
  FROM public.listing_members m
  JOIN public.listing_authority_v v ON v.listing_id = m.listing_id AND v.lister_grant_id = m.parent_grant_id
  JOIN public.accounts a ON a.id = m.account_id AND a.status <> 'suspended'
 WHERE m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > clock_timestamp())
   -- OD-E5 also covers a delegate who subsequently becomes a co-owner.
   AND NOT EXISTS (SELECT 1 FROM public.property_grants_current_v o
                    WHERE o.property_id = v.property_id AND o.account_id = m.account_id
                      AND o.role = 'property_owner');

-- Who works an offer's leads and questions, and so who is told about them.
CREATE VIEW public.listing_contacts_v AS
SELECT v.listing_id, v.lister_account_id AS account_id, true AS is_lister FROM public.listing_authority_v v
UNION ALL
SELECT g.listing_id, g.account_id, false FROM public.listing_grants_current_v g WHERE g.role = 'authorized_agent';

-- Sign-in identities of an account. Later slices add their branches (Atum, Zalo).
CREATE VIEW public.account_identities_v AS
SELECT a.id AS account_id, 'email_otp'::text AS provider, u.email::text AS label,
       u.email_verified AS verified, u.created_at AS linked_at
  FROM public.accounts a JOIN public.ba_user u ON u.id = a.auth_user_id
UNION ALL
SELECT a.id, 'google', u.email::text, true, b.created_at
  FROM public.accounts a JOIN public.ba_user u ON u.id = a.auth_user_id
  JOIN public.ba_account b ON b.user_id = u.id AND b.provider_id = 'google';

-- ---------------------------------------------------------------------------
-- 5. Rules every writer is held to
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.members__guard_history()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_mutable text[] := ARRAY['status', 'account_id', 'granted_at', 'expires_at', 'revoked_at', 'verification',
                                  'invite_token_hash', 'recipient_hash', 'invite_expires_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'grants are never deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF to_jsonb(NEW) - v_mutable IS DISTINCT FROM to_jsonb(OLD) - v_mutable
     OR (OLD.account_id IS NOT NULL AND NEW.account_id IS DISTINCT FROM OLD.account_id)
     OR (OLD.status <> 'invited' AND NEW.expires_at IS DISTINCT FROM OLD.expires_at)
     OR (NEW.status <> OLD.status AND (OLD.status, NEW.status) NOT IN
           (('invited', 'active'), ('invited', 'revoked'), ('active', 'revoked')))
     OR OLD.status = 'revoked' THEN
    RAISE EXCEPTION 'a grant can only be accepted or revoked' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER property_members_guard_history
  BEFORE UPDATE OR DELETE ON public.property_members
  FOR EACH ROW EXECUTE FUNCTION public.members__guard_history();
CREATE TRIGGER listing_members_guard_history
  BEFORE UPDATE OR DELETE ON public.listing_members
  FOR EACH ROW EXECUTE FUNCTION public.members__guard_history();

-- A home that has an owner keeps one. A home whose legacy lister could not be shown to be
-- the owner has none until an operator confirms one, and nobody has owner powers on it.
CREATE FUNCTION public.property__check_owner()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_property uuid := (to_jsonb(NEW) ->> CASE TG_TABLE_NAME WHEN 'properties' THEN 'id' ELSE 'property_id' END)::uuid;
BEGIN
  PERFORM 1 FROM public.properties p
    WHERE p.id = v_property
      AND (p.ownership_epoch > 1 OR EXISTS (
            SELECT 1 FROM public.property_members m
             WHERE m.property_id = p.id AND m.role = 'property_owner' AND m.ownership_epoch = p.ownership_epoch))
      AND NOT EXISTS (
            SELECT 1 FROM public.property_members m
             WHERE m.property_id = p.id AND m.role = 'property_owner' AND m.ownership_epoch = p.ownership_epoch
               AND m.status = 'active');
  IF FOUND THEN
    RAISE EXCEPTION 'a home needs at least one owner' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER property_members_check_owner
  AFTER INSERT OR UPDATE ON public.property_members
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.role = 'property_owner')
  EXECUTE FUNCTION public.property__check_owner();
CREATE CONSTRAINT TRIGGER properties_check_owner
  AFTER UPDATE ON public.properties
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.ownership_epoch IS DISTINCT FROM NEW.ownership_epoch)
  EXECUTE FUNCTION public.property__check_owner();

-- The grant behind a lister who has none: a legacy offer, or one an operator published.
CREATE FUNCTION public.lister__seed_grant(p_property_id uuid, p_account_id uuid, p_origin text)
RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_epoch integer;
  v_owner boolean;
BEGIN
  PERFORM 1 FROM public.property_grants_current_v g
    WHERE g.property_id = p_property_id AND g.account_id = p_account_id AND g.role IN ('property_owner', 'authorized_agent');
  IF FOUND THEN RETURN; END IF;
  SELECT p.ownership_epoch INTO STRICT v_epoch FROM public.properties p WHERE p.id = p_property_id;
  -- An owner only if the account says so, nobody else is, and no other lister says so too.
  SELECT a.lister_kind IS NOT DISTINCT FROM 'owner' INTO v_owner FROM public.accounts a WHERE a.id = p_account_id;
  v_owner := v_owner
    AND NOT EXISTS (SELECT 1 FROM public.property_members m
                     WHERE m.property_id = p_property_id AND m.ownership_epoch = v_epoch AND m.role = 'property_owner')
    AND NOT EXISTS (SELECT 1 FROM public.listings l JOIN public.accounts a ON a.id = l.lister_account_id
                     WHERE l.property_id = p_property_id AND l.lister_account_id <> p_account_id AND a.lister_kind = 'owner');
  -- A viewer, or a grant that has run out, makes way.
  UPDATE public.property_members m SET status = 'revoked', revoked_at = now()
   WHERE m.property_id = p_property_id AND m.account_id = p_account_id AND m.ownership_epoch = v_epoch
     AND m.status = 'active' AND m.role <> 'property_owner';
  INSERT INTO public.property_members (property_id, account_id, role, status, ownership_epoch, origin)
  VALUES (p_property_id, p_account_id, CASE WHEN v_owner THEN 'property_owner' ELSE 'authorized_agent' END,
          'active', v_epoch, p_origin)
  ON CONFLICT DO NOTHING;   -- a suspended owner keeps the grant they have
END;
$$;

CREATE FUNCTION public.listings__seed_lister()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM public.lister__seed_grant(NEW.property_id, NEW.lister_account_id, 'publication');
  RETURN NULL;
END;
$$;

-- Visibility leads and `noindex` follows (§4.1). Named to run after listings_sync_offer.
CREATE FUNCTION public.listings__sync_visibility()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT p.ownership_epoch INTO NEW.ownership_epoch FROM public.properties p WHERE p.id = NEW.property_id;
    NEW.visibility := COALESCE(NEW.visibility,
      CASE WHEN NEW.lifecycle = 'draft' THEN 'private' WHEN NEW.noindex THEN 'unlisted' ELSE 'public' END);
  ELSE
    IF NEW.ownership_epoch IS DISTINCT FROM OLD.ownership_epoch THEN
      RAISE EXCEPTION 'listings.ownership_epoch is immutable' USING ERRCODE = 'check_violation';
    END IF;
    -- A writer that only knows noindex can restrict, never publish.
    IF NEW.visibility IS NOT DISTINCT FROM OLD.visibility AND NEW.noindex AND NOT OLD.noindex AND NEW.visibility = 'public' THEN
      NEW.visibility := 'unlisted';
    END IF;
    IF (NEW.lifecycle, NEW.visibility, NEW.visibility_ceiling, NEW.owner_paused, NEW.lister_account_id)
       IS DISTINCT FROM (OLD.lifecycle, OLD.visibility, OLD.visibility_ceiling, OLD.owner_paused, OLD.lister_account_id) THEN
      NEW.revision := OLD.revision + 1;
    END IF;
  END IF;
  NEW.noindex := NEW.visibility <> 'public';
  RETURN NEW;
END;
$$;

-- A dossier that asks not to be indexed is never on a public listing.
CREATE FUNCTION public.listing_dossiers__restrict_visibility()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE public.listings l SET visibility = 'unlisted' WHERE l.id = NEW.listing_id AND l.visibility = 'public';
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Backfill
-- ---------------------------------------------------------------------------
UPDATE public.listings l
   SET visibility = CASE
         WHEN l.published_at IS NULL AND l.lifecycle = 'draft' THEN 'private'
         WHEN l.noindex OR EXISTS (SELECT 1 FROM public.listing_dossiers d
                WHERE d.listing_id = l.id AND d.version = l.dossier_version AND d.body -> 'noindex' = 'true'::jsonb)
           THEN 'unlisted'
         ELSE 'public' END;
UPDATE public.listings l SET noindex = true WHERE l.visibility <> 'public' AND NOT l.noindex;
ALTER TABLE public.listings ALTER COLUMN visibility SET NOT NULL;

DO $$
DECLARE v_row record;
BEGIN
  FOR v_row IN
    SELECT DISTINCT l.property_id, l.lister_account_id FROM public.listings l ORDER BY 1, 2
  LOOP
    PERFORM public.lister__seed_grant(v_row.property_id, v_row.lister_account_id, 'migration');
  END LOOP;
END;
$$;

CREATE TRIGGER listings_sync_visibility
  BEFORE INSERT OR UPDATE ON public.listings
  FOR EACH ROW EXECUTE FUNCTION public.listings__sync_visibility();
CREATE TRIGGER listings_seed_lister
  AFTER INSERT ON public.listings
  FOR EACH ROW EXECUTE FUNCTION public.listings__seed_lister();
CREATE TRIGGER listing_dossiers_restrict_visibility
  AFTER INSERT ON public.listing_dossiers
  FOR EACH ROW WHEN (NEW.body -> 'noindex' = 'true'::jsonb)
  EXECUTE FUNCTION public.listing_dossiers__restrict_visibility();

-- ---------------------------------------------------------------------------
-- 7. Privileges, and proof of the result
-- ---------------------------------------------------------------------------
REVOKE ALL ON
  public.organizations, public.organization_members, public.property_members, public.listing_members,
  public.verification_requests, public.question_answer_requests, public.property_grants_current_v,
  public.listing_authority_v, public.listing_grants_current_v, public.listing_contacts_v, public.account_identities_v
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;
REVOKE ALL ON FUNCTION
  public.members__guard_history(), public.property__check_owner(), public.lister__seed_grant(uuid, uuid, text),
  public.listings__seed_lister(), public.listings__sync_visibility(), public.listing_dossiers__restrict_visibility()
FROM PUBLIC, mirasa_app, mirasa_auth, mirasa_ops;

GRANT SELECT ON public.organizations, public.organization_members, public.listing_contacts_v TO mirasa_ops;
GRANT SELECT (grant_id, property_id, account_id, role, status, verification, ownership_epoch, parent_grant_id,
              private_access, origin, granted_by, granted_at, expires_at, revoked_at, invite_expires_at)
  ON public.property_members TO mirasa_ops;
GRANT SELECT (grant_id, listing_id, account_id, role, status, parent_grant_id, private_access,
              granted_by, granted_at, expires_at, revoked_at, invite_expires_at)
  ON public.listing_members TO mirasa_ops;

DO $$
DECLARE
  v_role  text;
  v_table text;
  v_bad   bigint;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['mirasa_app', 'mirasa_auth', 'mirasa_ops'] LOOP
    FOREACH v_table IN ARRAY ARRAY['organizations', 'organization_members', 'property_members', 'listing_members',
      'verification_requests', 'question_answer_requests', 'property_grants_current_v', 'listing_authority_v',
      'listing_grants_current_v', 'listing_contacts_v', 'account_identities_v'] LOOP
      IF has_any_column_privilege(v_role, 'public.' || v_table, 'INSERT, UPDATE, REFERENCES')
         OR has_table_privilege(v_role, 'public.' || v_table, 'DELETE, TRUNCATE, TRIGGER')
         OR (v_role <> 'mirasa_ops' AND has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT')) THEN
        RAISE EXCEPTION '017: % has a privilege on %', v_role, v_table;
      END IF;
    END LOOP;
  END LOOP;

  -- Nobody lost an offer, and nobody became an owner without saying so.
  SELECT count(*) INTO v_bad FROM public.listings l JOIN public.accounts a ON a.id = l.lister_account_id
   WHERE a.status <> 'suspended' AND NOT EXISTS (SELECT 1 FROM public.listing_authority_v v WHERE v.listing_id = l.id);
  IF v_bad > 0 THEN RAISE EXCEPTION '017: % listings lost their lister', v_bad; END IF;
  SELECT count(*) INTO v_bad FROM public.property_members m JOIN public.accounts a ON a.id = m.account_id
   WHERE m.role = 'property_owner' AND a.lister_kind IS DISTINCT FROM 'owner';
  IF v_bad > 0 THEN RAISE EXCEPTION '017: % accounts were made owners without declaring it', v_bad; END IF;
END;
$$;
