# App session log

## 2026-12-22: Slice E0, grant hygiene and adapter cutover (migration 012)

Branch `t3/tighten-app-grants-cutover`. Source: `docs/DOMAIN_AND_ATUM_ARCHITECTURE.md` §3.5, §6.4
and §6.6. Only `app/**` changed.

### What changed

- **`012_app_grants_tighten.sql`.** `mirasa_app` loses all access to `leads`, `listing_questions`
  and `question_askers`, and reads only six columns of `accounts` (no email). Public writes go
  through `lead_create` and `question_create_or_join`. The dashboard uses `account_list_listings`
  and `account_list_leads`, which take the Better Auth session token and find the account inside
  PostgreSQL. The two UUID readers from 011 remain for `mirasa_ops` only. The migration ends by
  checking effective privileges and aborts if a manual or inherited grant would survive.
- **Session token.** `resolveAuthSessionFromHeaders` returns the user and the raw token from
  `getSession`, so the cookie name and signature stay Better Auth's concern. The token is a
  credential: bind it as a SQL parameter, never log or return it. Keep PostgreSQL parameter
  logging off (`log_parameter_max_length = 0`) if statement logging is ever enabled.
- **Signed-in visitors.** `/api/leads` and `/api/questions` now record the account of a signed-in
  visitor. Someone whose sign-up is unfinished, or whose account is suspended, is recorded as an
  anonymous visitor, as before.
- **Mira.** Escalated questions pass the session token through the turn executor to the same RPC.

### Decisions

- The design brief wrote `accounts.status = 'active'`. The schema has `pending`, `verified` and
  `suspended`, so the session helper requires `verified`.
- A visitor UUID proves nothing. An anonymous call never changes an asker row that has an email; a
  different email for the same UUID becomes its own row, with the key `visitor:<uuid>:<random>`.
- Recording accounts on the public form would have started emailing signed-in people who left the
  opt-in unticked. `submitOwnerReply` now emails an account address only when the question came
  from a Mira chat (as today). Form askers need the opt-in.
- Lead and question timestamps, consent times and the Vietnam calendar day come from the database
  clock.

### Deploy and rollback

Old builds cannot write leads or questions, or read the dashboard, after 012. New builds need 012.
Stop the old app process, run `npm run db:migrate`, then start the new build. To roll back, keep
012 and fix forward. An older build needs the revoked grants restored by a new migration, which
reopens the exposure.

### Verification

See `tests/e0-grants.test.ts`: real PostgreSQL 17, connected as `mirasa_app`, on a clean install
and on an upgraded 001 to 011 database. It compares every runtime privilege before and after.

- `npm run typecheck`, `npm run lint`, `npm run build`: clean.
- `npx vitest run --fileParallelism=false`: 22 files, 389 passed, 1 skipped (that skip predates
  this slice). Earlier full runs failed on fixed 15 s and 30 s limits in `ops-publish`,
  `intake-skill`, `account-dashboard` and `uploads` while the Mac was swapping heavily. No limit
  was changed; the same command passed once the load dropped.

### Open items

1. `loadOwnerLead` and `submitOwnerReply` still use the `ops` pool, and `mirasa_app` still reads
   conversations, drafts and jobs directly and passes account ids to ledger functions. E3 owns these.
2. `docs/ACCOUNT_REFERRAL.md` still names the 011 dashboard functions.
3. The live database's ACLs were not inspected. If 012 aborts, it names the unexpected grant.

## 2026-12-22: Wave 1 frontend (audit steps 1–6), Concept C "The Enfilade"

Branch `t3/enfilade-wave-one-frontend`. Source: `docs/UI_UX_REDESIGN_AUDIT.md` and the locked
copy in `contracts/copy.json`. Only `app/**` changed. No npm packages added.

### What changed

- **Brand and foundation.** Enfilade mark, favicon, SVG icon and Apple icon. Source Serif 4 is
  self-hosted in three subsets (Latin, Latin Extended, Vietnamese; licence in
  `public/fonts/OFL.txt`). Colour, type and control rules live in `src/app/globals.css`.
  The Docker image now copies `public/`.
- **Shared header and footer** (`src/components/site/`). `middleware.ts` passes the locale to
  the server so `<html lang>` and the chrome match the page.
- **Legal pages.** `/privacy` and `/terms` render only `legal.*` copy; the footer renders only
  `site.footer.*`. Neither shows a personal or corporate name.
- **Listing page.** Photo-led hero, price rail, rooms with photos and 3D jumps together, one
  home per fact, video, lightbox, and a mobile action bar. Replaces `ListingHero`,
  `PhotoGallery` and `FactsPanel`.
- **Landing and `/create`.** Real rooms from the sample listing, photo beside 3D render, and a
  Mira example. `/create` is indexable.
- **Owner reply, sign-in, intake, account and lead pages.** Typed reply parsing in
  `reply-value.ts`; invite-only notice on sign-in; submitted requests show real job status;
  the dashboard opens with tasks.
- **Config.** `MIRASA_SUPPLY_CONTACT_URL` removed. Blank `MIRASA_SUPPLY_CTA_URL` means `/create`.

### Decision: `HydrationGate`

Next.js splits larger server payload rows. React could begin hydrating before the browser had
finished parsing the document, hit a chunk that had not arrived, and discard the server HTML
(React error 418). It occurred in 18 of 132 loads of `/` and 5 of 130 loads of a listing.
`src/components/site/HydrationGate.tsx` holds hydration until just after DOMContentLoaded.
Afterwards: 0 of 132 and 0 of 130. The server HTML is unchanged, so pages work without
JavaScript. Repeat that load test before removing the gate, for example after a Next upgrade.

### Verification

- `npm run typecheck`, `npm run lint`, `npm run build`: clean. Do not run typecheck and build
  at the same time; they race on `.next/types`.
- `npx vitest run --fileParallelism=false`: 349 passed, 1 skipped.
- Playwright against `next start` with a temporary Postgres: 19 pages at 1440x900 and 390x844.
  No horizontal overflow, no mobile target under 44px, no text under 12px. Listing and legal
  pages are complete with JavaScript disabled.
- Console errors were limited to a deliberate 404 page and broker fixture photos that have no
  files locally.
- Not exercised in a browser: Turnstile, real Google or email sign-in, email delivery, uploads.

### Open items

1. **Retention promises.** The privacy and consent copy promises automatic deletion (leads 12
   months; uploads 90 or 14 days; drafts 30 days). No such job was found in this repo;
   section 3.8 of `docs/APP_ARCHITECTURE_PLAN.md` plans them.
   The lead page therefore omits its "deleted after" date. Build the jobs or change the copy
   before launch.
2. There is no API to reopen a submitted request, so "needs information" goes to support email.
3. `docs/PUBLIC_LISTING_PAGE.md` still mentions `MIRASA_SUPPLY_CONTACT_URL`.
4. The sample video has no still, so a drawn cover shows. Stills and smaller image sizes belong
   in the publishing pipeline.

Next step: owner review of the screenshots, then push and open one pull request.

## 2026-12-22 — Slice E1: Zero-Copy Property vs Listing Split (Opus 5.6)
- Added append-only migrations `013_properties_expand.sql`, `014_properties_backfill.sql`, `015_properties_switch.sql` separating `properties` (3D digital twin, verified plan, physical facts, `property_private`) from `listings` (commercial offers, 8-state lifecycle).
- Implemented zero-copy pilot backfill (`properties.id = listings.id`), composite same-property FKs, property-first locking, trusted ops RPCs, and shared-bundle media/publish cutover (`22/22` PG17 E1 tests pass).

## 2026-12-22 — Isolated delivery integration: stored Brotli and the shared engine
- Tours and `/engine/*` are served by `src/pages/api/{media,engine}` through rewrites, because Next drops
  `Content-Encoding` and `Content-Length` from App Router responses. Do not move them back.
- Both publish handlers share `lib/storage/publish-bundle.ts`. `scripts/release-engine.mjs` releases an engine.
- `compress` is off in Next; Caddy compresses the app host. New variable: `TRUSTED_CLIENT_ACCEPT_ENCODING_HEADER` (blank).
- Details, checks and open items: `session-logs/2026-12-22-delivery-integration.md`.

## 2027-01-02: Supply link in the 3D tour's top bar (Opus 5.6)

Branch `t3/add-visible-supply-cta-pill-to-tourstage`. Not pushed, not deployed.

- **What and why.** Inside the tour, the only way to start a listing was in the controls guide. `TourStage` now shows
  a link beside Close, with the same referral-carrying href. The `supplyCta` copy is optional; without it nothing is
  shown. All text comes from existing keys in `contracts/copy.json`.
- **Spacing.** On phones the top bar's gaps and button padding are 4 px tighter, so "Ask Mira", the link and Close fit
  at 320 px while the tour loads.
- **Checked.** Typecheck, lint, build and `foundation/acceptance/bridge.mjs` pass. The built app with the mock tour was
  measured in Chrome at 320, 360, 390, 640 and 1280 px in both languages: one 56 px row, no overflow. Focus, Escape and
  the landing on `/create?ref=…` were checked at 1280 px.
- **Known.** On this Mac three tests in `ops-publish.test.ts` fail with `EROFS`: they write to
  `/Volumes/AtumRelease57`, which is mounted read-only. They pass from a copy that uses the system temp folder.
