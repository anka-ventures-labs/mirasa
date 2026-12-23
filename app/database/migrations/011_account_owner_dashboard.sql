-- Migration 011: owner dashboard reads for /account ("My properties & leads").
-- Append-only follow-up to 002 (listings, leads, listing_questions) and 003 (roles).
--
-- mirasa_app still has no direct SELECT on public.listings or public.leads. These
-- SECURITY DEFINER functions are the only app-role path, and each one is scoped to
-- the caller-supplied account id. The route derives that id from the verified
-- session, never from request input. Neither function returns listing_private
-- columns (unit_number, stack, unparsed_address) or raw lead contact fields;
-- contact details stay behind /account/leads/[id] (loadOwnerLead).
--
-- Counting rules:
--   lead_count          = leads on the listing, excluding status 'spam'
--   open_question_count = questions still waiting on the owner ('open', 'sent')

CREATE OR REPLACE FUNCTION public.account_list_owned_listings(p_account_id uuid)
RETURNS TABLE (
  id                     uuid,
  slug                   text,
  title                  text,
  status                 text,
  plan_status            text,
  unit_precision         text,
  property_type          text,
  list_price             numeric,
  list_price_currency    text,
  list_price_frequency   text,
  published_at           timestamptz,
  modification_timestamp timestamptz,
  lead_count             bigint,
  open_question_count    bigint
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT l.id,
         l.slug,
         l.title,
         l.status,
         l.plan_status,
         l.unit_precision,
         l.property_type,
         l.list_price,
         l.list_price_currency::text,
         l.list_price_frequency,
         l.published_at,
         l.modification_timestamp,
         (SELECT count(*) FROM public.leads ld
           WHERE ld.listing_id = l.id AND ld.status <> 'spam') AS lead_count,
         (SELECT count(*) FROM public.listing_questions q
           WHERE q.listing_id = l.id AND q.status IN ('open', 'sent')) AS open_question_count
    FROM public.listings l
   WHERE p_account_id IS NOT NULL
     AND l.owner_account_id = p_account_id
   ORDER BY l.modification_timestamp DESC, l.created_at DESC, l.id
$$;

REVOKE ALL ON FUNCTION public.account_list_owned_listings(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_list_owned_listings(uuid) TO mirasa_app, mirasa_ops;

CREATE OR REPLACE FUNCTION public.account_list_recent_leads(p_account_id uuid, p_limit integer DEFAULT 20)
RETURNS TABLE (
  id            uuid,
  listing_id    uuid,
  listing_slug  text,
  listing_title text,
  name          text,
  intent        text,
  created_at    timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT ld.id,
         l.id,
         l.slug,
         l.title,
         ld.name,
         CASE WHEN ld.context->>'intent' IN ('viewing', 'question', 'offer')
              THEN ld.context->>'intent' END,
         ld.created_at
    FROM public.leads ld
    JOIN public.listings l ON l.id = ld.listing_id
   WHERE p_account_id IS NOT NULL
     AND l.owner_account_id = p_account_id
     AND ld.status <> 'spam'
   ORDER BY ld.created_at DESC, ld.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 50)
$$;

REVOKE ALL ON FUNCTION public.account_list_recent_leads(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_list_recent_leads(uuid, integer) TO mirasa_app, mirasa_ops;
