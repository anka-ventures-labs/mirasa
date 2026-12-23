-- Migration 009: Scoped listing management grants for mirasa_ops (rollback & unpublish, Slice C4)
-- Append-only follow-up to 003_pr1_roles_grants.sql and 008_tour_jobs.sql.

GRANT UPDATE (
  status,
  current_bundle_id,
  dossier_version,
  plan_status,
  plan_source,
  modification_timestamp
) ON public.listings TO mirasa_ops;

GRANT INSERT ON public.listing_dossiers, public.notification_outbox TO mirasa_ops;
