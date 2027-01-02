# Accounts, first-touch referral and signed-in Mira — PR2 Slice B2

Implements `docs/APP_ARCHITECTURE_PLAN.md` §3.1 (consent), §3.3 (referral and
signup, first touch), §4.8 (anonymous vs signed-in Mira) and the §8.3 B2 gate.
It builds on A0 (Better Auth), A2 (locked copy), A3 (`/p/[slug]`, drawer), A5
(quick answers, leads, questions), B1 (ledger, signup completion, referrals) and
B3 (`/api/mira/turn`). Every user-facing VI/EN string is read verbatim from
`contracts/copy.json`; see "Copy mapping" for the keys reused where no
slice-specific key exists.

## Layout of the code

| Path | Role |
| --- | --- |
| `app/src/app/api/referral/_lib/first-touch.ts` | Code grammar + normalisation, safe `next`, signed first-touch cookie (encode/decode/capture/clear), device-id cookie. |
| `app/src/app/r/[code]/{route,handler}.ts` | `GET /r/<code>`: first touch, then `302 /signin?mode=signup[&next=…][&lang=en]`. |
| `app/src/app/api/referral/capture/{route,handler}.ts` | `POST /api/referral/capture {code}`: same rule, used for `/signin?ref=CODE`. |
| `app/src/app/api/account/_lib/session.ts` | Better Auth session → `AuthUser` (any failure reads as signed out). |
| `app/src/app/api/account/_lib/store.ts` | `AccountStore` port + PG impl over A0/B1 SQL functions (`auth_bootstrap_pending_account`, `account_complete_signup`, `entitlement_balances_get`, `referral_summary_get`), the 011 owner readers (`account_list_owned_listings`, `account_list_recent_leads`) and A0 `consent_receipts`. |
| `app/src/app/api/account/_lib/consent.ts` | The exact localized notice shown on the sign-in card, its version string and SDK `digestNotice`. |
| `app/src/app/api/account/summary/{route,handler}.ts` | `GET /api/account/summary`. |
| `app/src/app/api/account/complete-signup/{route,handler}.ts` | `POST /api/account/complete-signup`: the trusted verified-session bridge. |
| `app/src/app/signin/page.tsx`, `app/src/components/account/SignInCard.tsx` | Google + email OTP (Turnstile) sign-in, bound referral code chip, consent notice, completion and return to `next`. |
| `app/src/app/account/page.tsx`, `app/src/components/account/AccountDashboard.tsx` | Balances, owner dashboard, referral link + `COUNT(*)` stats, create-tour entry, sign out. |
| `app/src/components/account/OwnerDashboard.tsx` | "My properties" cards and "Recent leads" rows (see Owner dashboard below). |
| `app/src/app/account/leads/[id]/page.tsx` | Owner lead detail inside `AccountShell`, with a localized back link to `/account`. |
| `app/database/migrations/011_account_owner_dashboard.sql` | Owner dashboard definer readers. |
| `app/tests/account-dashboard.test.ts` | Owner dashboard gate (16 tests; 5 on real PostgreSQL 17 with migrations 001..011). |
| `app/src/components/account/AccountShell.tsx` | Brand + VI/EN frame for both pages. |
| `app/src/lib/listings/client-api.ts` | A5/B3/B2 browser adapters: `toLeadWire`, `toQuestionWire`, `requestQuickAnswer`, `sendMiraTurn`, `getAccountSession`, `completeAccountSignup`. |
| `app/src/components/tour/{MiraContext,MiraDrawer}.tsx` | Signed-in state, remaining badge, LC2 turns, limit/resting notices, post-sign-in resume. |
| `app/tests/account-referral.test.ts` | B2 gate (29 tests; 3 run on real PostgreSQL 17). |

## Flows

### First touch (`/r/<code>`, `/signin?ref=<code>`)

- Grammar `^MIRA-[0-9A-F]{16}$` (case-insensitive) is checked on the raw input,
  then the code is upper-cased. Anything else sets nothing.
- Cookie `__Host-mirasa_ft` on HTTPS (Secure, `Path=/`, no `Domain`), `mirasa_ft`
  on local HTTP, mirroring Better Auth's `useSecureCookies`. HttpOnly,
  `SameSite=Lax`, `Max-Age` 90 days. Value `v1.<CODE>.<issuedAt>.<HMAC>` keyed
  by `BETTER_AUTH_SECRET` (domain-separated) and age-checked on read.
- **A valid first touch is never overwritten.** An absent, expired or
  tampered cookie may be replaced. If the signing secret is unavailable the
  visit still redirects; attribution is skipped (no 500 on an invite link).
- `?next=` must be a same-origin relative path. Absolute, protocol-relative,
  backslash, control-character, `/api/*`, `/r/*` and `/signin` targets are dropped.
  The `Location` header is relative so the tunnel's internal host never leaks.
- A random `mirasa_did` device cookie (1 year, HttpOnly) is minted if absent; only
  its HMAC reaches the database.

### Sign-in and the verified-session bridge

1. `/signin` shows Google (hidden in in-app WebViews with the locked note) and
   email OTP. The OTP send carries `x-captcha-response` when
   `TURNSTILE_SITE_KEY` is configured. All calls go to the A0 allowlisted Better
   Auth endpoints (`/email-otp/send-verification-otp`, `/sign-in/email-otp`,
   `/sign-in/social`, `/sign-out`).
2. After a verified session exists (OTP success, Google return with
   `?complete=1`, or an already signed-in visitor) the card calls
   `POST /api/account/complete-signup`, then `location.replace(next)`.
3. The bridge (Origin required) derives everything server-side: the verified
   Better Auth user; on first call only, `signup_ip` rate limit, then
   `auth_bootstrap_pending_account` with the signed first-touch code and
   HMAC(`IDENTITY_PEPPER`) of IP and device id (SQL freezes them on first insert);
   `verified_via` from `ba_account` (`google` if a Google row exists), or `atum` for
   an account created with Atum (`docs/ATUM_ID_LOGIN.md`); then B1
   `completeAccountSignup` (1 tour credit, 10 messages, referral settle).
   It records `core` and `mira_chat` consent receipts for the exact notice
   shown, with change id `signup:<purpose>:<digest prefix>`. A repeat is a
   no-op, so a later withdrawal is never revived. Finally it clears the
   first-touch cookie.
4. Repeats return `source: "replayed"` and grant nothing. Errors: 401 signed out,
   403 unverified/suspended/bad Origin, 429 rate limited, 503 storage. The
   bridge never returns 500.

### Account summary and dashboard

`GET /api/account/summary`:

| Situation | Response |
| --- | --- |
| Signed out (or any session failure) | `200 { authenticated: false }`, no DB access |
| Signed in, no or pending account | `200 { authenticated: true, completed: false, status: "missing" \| "pending" }` |
| Suspended | `200 { …, completed: false, status: "suspended" }` |
| Verified | `200 { authenticated, completed: true, status, grant_status, balances: { tour_credit, chat_message: { available, reserved, consumed } }, chat: { available, allowance: 10 }, referral: { code, invite_path: "/r/<code>", invite_url, referred_count, rewarded_count, in_review_count, tour_credits_earned } }` |
| Storage failure | `503 { authenticated: true, completed: false, status: "unavailable" }` |

The verified response also carries `owner_dashboard: "ready" | "unavailable"`,
`owned_listings[]` and `recent_leads[]` (see "Owner dashboard").

Referral numbers are B1's `referral_summary_get`, which counts the rows with `COUNT(*)`
at read time (no stored counter). `/account` redirects signed-out visitors to
`/signin?next=/account`. The dashboard completes a pending account once before
rendering.

### Owner dashboard ("My properties & leads", migration 011)

`/account` shows the signed-in account's own properties and its newest leads
between the balance cards and the referral card.

- **SQL.** Migration 011 adds two `SECURITY DEFINER` readers with
  `search_path = pg_catalog, public, pg_temp`, `REVOKE ALL FROM PUBLIC` and
  `EXECUTE` for `mirasa_app` and `mirasa_ops` only. `mirasa_app` still has no
  `SELECT` on `public.listings` or `listing_private`.
  - `account_list_owned_listings(account_id)`: listings where
    `owner_account_id = account_id`, newest `modification_timestamp` first.
    Returns id, slug, title, status, plan status, unit precision, property type,
    price, currency, frequency, `published_at`, `modification_timestamp`,
    `lead_count` (leads except `spam`) and `open_question_count` (questions in
    `open` or `sent`, the two "waiting on the owner" states of
    `listing_questions.status`). No `listing_private` column is returned.
  - `account_list_recent_leads(account_id, limit = 20)`: newest non-spam leads on
    the account's listings, capped by `LEAST(GREATEST(COALESCE(limit, 20), 1), 50)`.
    Returns id, listing id/slug/title, visitor name, a validated `intent`
    (`viewing`/`question`/`offer` or null) and `created_at`. **No phone, email,
    Zalo or message.** Contact details stay on `/account/leads/[id]`, where
    `loadOwnerLead(id, user.id)` re-checks ownership.
- **API.** The summary handler passes the session's `account.id` only. Query
  parameters are ignored. Wire fields are snake_case like the rest of the
  summary: `owned_listings`, `recent_leads`. If either reader fails (for example
  011 is not applied yet), balances and referral still return `200`, with
  `owner_dashboard: "unavailable"` and empty arrays. The Mira drawer's session
  check therefore never depends on 011. A new account gets `"ready"` with empty
  arrays.
- **UI.** Each property card shows a status badge (`published`→"Đang hiển thị"/"Live",
  `draft`, `paused`, `closed`, `archived`), the compact price (+ `/tháng` when
  monthly), "Updated {date}", lead and unanswered-question pills (the question
  pill is accent-highlighted when > 0) and, for published listings only, a
  "View listing" link to `/p/<slug>`. Each lead row shows an initial, name, intent pill
  (`listing.lead_form.intent_*`), property title and the time in
  Asia/Ho_Chi_Minh, linking to `/account/leads/<id>`. Every link keeps
  `?lang=en`. The empty properties state keeps the old create-tour, sample
  listing and credit-hold note (`account-create`, `account-listing` test ids). The
  header shows "Add a property" once the account owns a listing. New strings
  live under `auth_account.dashboard.*` in `contracts/copy.json`.
- **Rollout.** Apply 011 with `node app/scripts/migrate.mjs` (append-only,
  checksummed, idempotent). App-before-migration deploys are safe because of
  the degraded state above.

### Mira drawer

- **Signed out:** unchanged A3 behaviour. Chips and free text go to Tier 0. An
  unresolved free-text question shows the sign-in prompt and keeps the draft in
  `sessionStorage`. The sign-in link sets a resume flag, so on return the
  drawer reopens with the draft in the input (locked copy: "press Send right
  after signing in").
- **Session check:** lazy, on the first drawer open (`GET /api/account/summary`).
  A pending account is completed once.
- **Signed in:** the header shows `mira.quota.remaining_badge` (`N/10`). Free
  text first tries Tier 0. A complete, unambiguous match (every card confirmed,
  excluded or calc, or a tour command) is answered free (§4.8). Anything else goes
  to `POST /api/mira/turn` with a fresh UUID `client_turn_id` per
  message. A network/rate-limit retry reuses the same key, and B3 replays without
  a second charge. The drawer renders the verified `text`, `fact.card`/`calc.card`
  cards and `tour.jump`/`tour.open_photo` chips. A chip runs only on tap, through
  the existing `mirasa:tour-jump`/`mirasa:open-photo` events into `TourBridgeHost`
  (§4.6); unknown view ids are dropped. `lead.offer` and an unrecorded
  `question.card` show contact / ask-owner. `messages_remaining` updates the badge.
- **No messages left:** a `quota_exhausted` response or `available === 0` shows
  `mira.quota.limit_reached_*` above the input. The same text then gets a free
  Tier-0 answer, and ask-owner and contact keep working. `resting: true` shows
  `mira.quota.resting_*`.

## Wire alignment (A3 ↔ A5 ↔ B3)

| Endpoint | Before B2 (A3 draft) | Now (`client-api.ts`) |
| --- | --- | --- |
| `POST /api/mira/quick` | sent `chip`, expected `answers[]` | sends `{slug, text, locale}` (chip label as text); parses A5 `cards[]`/`effects[]`/`kind`/`field_keys`. A chip keeps its precomputed answers unless the live result covers every chip field. |
| `POST /api/leads` | `consent`, `consent_notice`, `copy_version`, `intent`, `null`s, `context:null` → rejected by A5's strict schema | `toLeadWire`: `consent_accepted:true`, optional fields omitted when empty, `context` only when non-empty |
| `POST /api/questions` | `notify_email:null`, `turnstile_token:null` → rejected | `toQuestionWire`: nulls omitted; opt-in only with an address |
| `POST /api/mira/turn` | — | `toMiraTurnWire`: `{slug, locale, text, client_turn_id, conversation_id?, channel:"web"}` |

Every wire body is tested against the server's exported Zod schema, and
`/api/mira/quick` and `/api/mira/turn` are exercised through their real handlers.

## Copy mapping (locked keys reused; no new strings)

| UI need | Key used | Note |
| --- | --- | --- |
| Sign-in consent notice | `intake.review_card.consent_retention_notice` | No sign-in consent key exists. This is the only locked notice covering chat retention and withdrawal. **Ask copy authority for `auth_account.signin.consent_notice`.** |
| Bound referral code on sign-in | (code itself, no label) | `auth_account.referral.code_label` means "your own code"; not reused for the referee. |
| Create a 3D tour (dashboard) | `listing.supply_cta.page_banner_cta` → `/create` | `/create` lands in PR3. |
| Footnote under create | `intake.review_card.credit_hold_note` | |
| Back to the sample listing | `emails.asker_answer_notification.cta_label` | → `/p/zr3-1615` |
| Signed-in quick section title | `listing.quick_answers.section_title` | `anon_banner.title` says "no sign-in needed". |
| Google provider error | `common.unknown_error` | |
| Locale switch | `common.locale_vi` / `common.locale_en` | |
| Tour credits consumed | not shown | No locked key. Available and reserved are shown. |

## Known gaps / follow-ups

0. **Owner dashboard (011).** No pagination beyond 20 leads or per-listing lead
   filters yet. Unanswered questions are counted, not listed; the
   `questions_inbox_*` copy is ready for an inbox. The app has no `/favicon.ico`,
   so the first page of a browser session logs one 404. That is pre-existing
   and outside the account pages.

1. **Canonical invites.** Both referral summary and dashboard use `/r/<code>`.
   Sign-in captures `?ref=` directly. The listing CTA carries it through `/create`.
2. **Issuer existence check deferred.** `mirasa_app` cannot read
   `referral_codes`. A well-formed but unknown code is stored and settles to "no
   referral" at completion, but it occupies the first-touch slot. Add a
   `referral_code_exists(text)` definer function if this matters.
3. **Lead intent.** The form sends a validated `intent` and the server stores it
   in `leads.context`. The owner follows the email link to `/account/leads/[id]`.
4. **A3 page passes a minimal `common`.** `p/[slug]/page.tsx` gives the drawer
   only `close`/`unknown_error`. Rate-limit and network errors therefore fall back
   to `unknown_error`, and retry uses `mira.send_cta`. One-line follow-up: also
   pass `rate_limited`, `network_error` and `retry`. **Resolved in C5**
   (`docs/INTAKE_UI.md`).
5. **Consent UX.** Consent is recorded at the verified sign-in with the notice
   displayed beside the actions. There is no checkbox, because no locked checkbox
   copy exists for sign-in.
6. `signup_ip` (5/day/IP) applies to the first bootstrap only. Shared NAT
   networks can hit it (429, retry later).
7. The free Tier-0 fast path for signed-in users is done in the drawer
   (`isCompleteQuickAnswer`), because B3's route does not set
   `allowTier0FastPath`. A non-browser client calling `/api/mira/turn` directly
   is charged for lookups. Neon: enable it server-side.
8. No Playwright pass this slice: the `/signin` and `/account` visuals were not
   browser-checked at 390/1440 px. C5 has since checked both pages at 390×844 and 1440×900
   (no overflow, no console errors, every Tab stop visible); see `docs/INTAKE_UI.md`.

## Verification (2026-12-21)

- `cd app && npm ci --prefer-offline --no-audit --no-fund && npm run typecheck && npm run lint && npm run test && npm run build`:
  all green. 14 files, 239 passed and 1 skipped (pre-existing, in
  `ledger-concurrency`). `account-referral.test.ts` has 29 tests, 3 of them
  against real PostgreSQL 17 with migrations 001..006:
  - A referrer and a referee ("two browsers" as two cookie jars):
    invite → cookie → second invite does not overwrite → verified signup →
    `rewarded`, referrer +1 credit. Summary equals a direct
    `COUNT(*)` over `referrals`. Replay grants nothing. Consent is active for B3.
    `entitlement_drift` is empty.
  - A referee on the referrer's IP gets `held_review`. A Gmail alias gets
    `duplicate_identity`, nothing granted and no code.
  - Real Better Auth OTP sign-in (PG adapter) → session cookie → default
    resolver → bridge → live summary (10/10 messages, 1 credit).
- `next start` smoke: `/r/<code>` 302 with the `__Host-` cookie; `//evil.com`
  next dropped; a second invite keeps the first cookie; `/signin` renders the
  bound code; `/account` 307 → `/signin?next=%2Faccount`; summary
  `{"authenticated":false}`; capture without Origin 403. Missing
  `BETTER_AUTH_SECRET` still redirects without a cookie.
- `/signin` first-load JS 114 kB, `/account` 112 kB.

## Closed-beta integration review, 2026-12-21

The local review starts at 7a0aa48. Apply the append-only migration 010 after
009. It seeds the v1 listing field registry and adds contact delivery triggers,
separate hashed owner reply tokens, and scoped operator grants. Existing migration
checksums stay intact. The app role cannot choose an outbox recipient or access
Better Auth verification. Only the delivery worker constructs reply links.
Retries of a delivery use the same token. Rotating BETTER_AUTH_SECRET changes
the link generated on a subsequent delivery attempt.

The tour host exposes /hosts.json and rewrites /tours/* to the gated media
handler. Keep TOURS_ORIGIN distinct from APP_ORIGIN and preserve Host through
Caddy. Public dossier validation now covers the generated trace displays and
derived move-in total. Republishing must keep the same site identifier. Each
staged copy uses the ETag observed during verification. The intake panel
recognizes all five intake.form_card effects. Rights and submission both focus
the review card, and neither automatically submits.

The installer schedules authenticated outbox and budget-alert calls once a
minute, including expired message hold recovery. Reinstall the managed crons on
the deployment host during rollout. Configure OPERATOR_ALERT_EMAIL. The worker
retries withdrawn object deletion from archived database manifests. First-turn
retries use a stable account and target scoped conversation ID. Failed answers
release message holds while dispatched calls count toward provider spend.
MIRA_ALLOW_LIVE_LLM defaults off. Zero in either budget environment setting stops
dispatch. Positive caps are controlled by the PostgreSQL app_config defaults and
the current day's llm_budget_daily rows.

Local verification uses disposable PostgreSQL 17 clusters in the system temp
directory. Run Vitest serially with --fileParallelism=false. The fulfilment test
uses mirasa_ops directly for rollback and unpublish and follows both owner email
targets through the database, including stale replies, privacy rejection, and
promotion. The stress test samples drift immediately during concurrent work.
The full gate also runs contract validation, SDK checksums, clean installation,
typecheck, lint, standalone build and the standalone/framed HUD protocol tests.
No deployment or live model, mail or MinIO integration is part of this review.

## Owner dashboard verification (2026-12-22)

- `node contracts/validate.mjs`: 67 passed, 0 failed (new `auth_account.dashboard.*`
  keys with VI/EN parity, `COPY_SHA256` recomputed).
- `cd app && npm run typecheck && npm run lint`: 0 errors, 0 warnings.
- `npx vitest run --fileParallelism=false` with `MIRASA_REQUIRE_PG17=1`: 20 files,
  321 passed, 1 skipped (pre-existing `ledger-concurrency` skip).
  `account-dashboard.test.ts` covers the following on real PG17:
  - 001..011 apply, and a second run is a no-op;
  - owner A sees a draft and a published listing, with 3 leads (spam excluded) and
    2 open questions (`answered`/`spam` excluded);
  - owner B sees only their own listing; an empty account sees `[]`;
  - the limit is clamped;
  - `mirasa_app` raw `SELECT` on `listings`/`listing_private` fails with 42501;
  - `mirasa_auth` cannot execute the readers.
- `npm run build`: passes; `/account` first-load JS is 115 kB.
- Live smoke: playwright-core with system Chrome against `next start`, a throwaway
  PG17 cluster and a seeded Better Auth session; everything was torn down
  afterwards. It covered `/account` (owner with 3 listings/4 leads, and an empty
  account) and `/account/leads/<id>`, at 390×844 and 1440×900 in VI and EN.
  - No horizontal overflow and no clipped elements.
  - Every link keeps `?lang=en` in EN.
  - The `/account` text contains no lead phone or email.
  - No console or page errors, apart from the favicon 404 above.
