# E0–E5 review, 22 December 2026

Reviewed the combined app changes from e9f184c to 0665550. This checkpoint is local only. No live system was contacted or changed.

## Findings addressed

- A previous public UUID could still address Mira after a slug rotation. Mira now resolves the current asset route or an explicitly preserved legacy route. A redirect preserving the short ID also preserves public history. A deferred check prevents an operator's noindex override from retaining previously public identifiers. Change visibility through the listing command before republishing. Redirects carry no-store and noindex. Visitor notices link only to the matching indexable page.
- A broker could grant a property owner the listing-agent role, including contact access. Current listing grants now exclude owners. Permission and expiry are checked again at delivery. A question, its opt-ins and a lead stop being usable at their respective deadlines. Fresh questions no longer join expired open rows. Lead detail already checked the deadline. Counts and lists now use the wall clock even inside an older transaction.
- The account screen lets an owner hold an already paused offer. Releasing a hold requires the displayed revision, checked under lock. Dossier updates including published answers advance revisions. Null cannot confirm reopening a rental. The listing endpoint caps bodies at 16 KiB and limits commands to 120 per signed-in user per minute. Invalid revisions, option labels and database errors are handled without echoing submitted text. Hidden SQL dossiers drop coordinates.
- Draft, media and job reads observe the sweep deadlines. Creating a replacement open draft closes the idle one without erasing it. Chat history masks expired content while retaining the key needed to refuse retries without charging. R3 and R6 respect related holds, including a new hold before row cleanup. Only retention readers see hold reasons and operator names. A released claim cannot commit with a null token, and media cannot be reassigned around a draft fence.

## Verification and handoff

The PG17 suites exercise an upgrade from 001–011 with an undeclared verified pilot lister, active tour, published dossier, questions and a lead. The pilot remained reachable as an authorized agent and after owner confirmation. The catalog check covers every public-schema definer's effective PUBLIC execute permission and fixed search path. R5 removes answer requests and detaches FAQ sources while preserving the physical fact. The visibility guard is deferred so a transaction can finish rotating its link before the check.

Release gates for this commit are typecheck, lint, serial Vitest with PG17 required, standalone build, contract validation, clean diff and no leaked clusters. The coordinating session receives the exact-head results. The ledger suite skips its missing-Postgres prerequisite when PostgreSQL is available.

## ASUS cutover

This review edits unreleased 017, 018, 020 and 021 in place for an 001–011 baseline. Check the migration ledger first. If a previous checksum for a changed file has already landed, stop and prepare a forward migration. Never change recorded checksums.

1. Stage the matching build and verify a backup. Stop the old app, outbox and scheduled workers. Keep PostgreSQL and object storage up. Run `cd app && npm run db:migrate` with the migration role through 021. There is no 019. Do not serve traffic between migrations. If 020 refuses a disappearing page, repair the active tour, manifest digest or authority before resuming.
2. With ops credentials, verify the pilot's property and account independently. The owner must be verified. Confirm only the actual owner. Use the following in psql with the approved UUIDs and actor supplied as variables.

```sql
SELECT l.property_id, l.lister_account_id, a.status, a.lister_kind, m.role,
       EXISTS (SELECT FROM public.public_listings_view v WHERE v.id = l.id) AS reachable
FROM public.listings l JOIN public.accounts a ON a.id = l.lister_account_id
JOIN public.property_members m ON m.property_id = l.property_id AND m.account_id = a.id AND m.status = 'active'
WHERE l.slug = 'zr3-1615';

SELECT public.property_owner_confirm(:'property_id'::uuid, :'owner_account_id'::uuid,
                                     :'actor', 'Verified pilot ownership at E0-E5 cutover');
```

3. Recheck membership, reachability, lead deadlines and seven dry-run classes. Start only the matching standalone build and workers. Smoke-test the page, media, sign-in and dashboard. Keep retention in dry run for seven days of reviewed results and resolve OD-R2 and OD-R3 before enforcement. Fix forward if cutover fails. Never restart pre-012 code against tightened grants.

Residual follow-up includes scanning already published FAQ prose for copied personal data and the separate takedown and consent-withdrawal workflows.
