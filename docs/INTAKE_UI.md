# Broker intake UI: `/create` and `/intake/[draftId]` (PR3 Slice C5)

This slice implements `docs/APP_ARCHITECTURE_PLAN.md` §5.4–5.5 and the §8.4 C5
row: the supply prompts, the `/create` landing and the broker intake workspace.

It is UI only and builds on these slices:

| Slice | What C5 uses |
| --- | --- |
| C1 | Resumable multipart uploads |
| C2 | `tour_jobs`, the intake draft/submit/jobs API, `mirasa.intake/1` |
| B1 / B2 | Ledger, signup completion, first-touch referral, `/signin`, `/account` |
| A3 | `/p/[slug]` and the Mira drawer |

Every VI/EN string is read verbatim from `contracts/copy.json` or the field
registry `contracts/listing-fields.seed.json`. The "Copy mapping" section lists
the locked keys reused where no intake-specific key exists.

The workspace works fully with the LLM disabled. Mira is an optional side panel,
and every step can be completed through the structured cards.

## Layout of the code

| Path | Role |
| --- | --- |
| `app/src/app/create/page.tsx` | Server page. Resolves locale and `?ref=`, checks sign-in, renders `AccountShell` and `CreateLanding`. |
| `app/src/components/intake/CreateLanding.tsx` | Hero, free-first-tour badge, 3-step how-it-works, referral bonus section, illustration. |
| `app/src/components/intake/CreateStartPanel.tsx` | Signed-in start button (`POST /api/intake/draft` → `/intake/<id>`), credits chip, job list (`GET /api/intake/jobs`) with status badges and the `needs_info` reason. |
| `app/src/app/intake/[draftId]/page.tsx` | Validates the UUID (otherwise 404). Redirects signed-out visitors to sign-in with `next` back here. Passes copy slices and the rights-notice version and digest. |
| `app/src/components/intake/IntakeWorkspace.tsx` | Loads the draft and account session. Desktop has two panes; mobile has a tablist (Form / Mira) with arrow keys, and Esc in Mira returns to Form. Autosaves and submit run through one serial queue. Includes `focusCard` and the submitted state. |
| `app/src/components/intake/LocationUnitCard.tsx` | Development, address, city, tower, floor and exact unit. The unit is entered only here and is never sent to Mira. |
| `app/src/components/intake/PrivacyCard.tsx` | `unit_precision` (`exact` / `floor_band` / `hidden`, default `floor_band`), with the exact-recall warning. |
| `app/src/components/intake/PricingTermsCard.tsx` | Property and terms cards. Tri-state facts are stored as `fact_states` confirmed/excluded/unknown; enum selects come from the registry. |
| `app/src/components/intake/MediaUploadCard.tsx` | Photo, walkthrough and plan tiles. Shows progress, cancel/abort, retry/resume, auto-resume on `online`, type badges, the usage bar and the 2 GB guidance. |
| `app/src/components/intake/ReviewSubmitCard.tsx` | Completeness bar, step list, attestation with the locked PDPL copy, `tour_credit` indicator, submit. |
| `app/src/components/intake/IntakeMiraPanel.tsx` | Conversational helper. Calls `POST /api/intake/mira/turn`, degrades to the locked checklist text, shows the N/10 remaining badge and acts on `request_form_card`. |
| `app/src/components/intake/intake-client.ts` | Browser adapters and pure builders: draft/patch/submit/jobs, form ⇄ payload mapping, progress, Mira wire and response parser, `redactExactUnit`, `stableSubmitKey`. |
| `app/src/components/intake/upload-client.ts` | `MultipartUpload` (C1 create → sign-part → PUT → complete / abort), with a session store for resume and error mapping. |
| `app/src/components/intake/copy-slices.ts` | Server-side copy slices and the rights notice text, version and digest. |
| `app/src/components/intake/supply-cta.ts` | `/create` href builders, ref normalisation, `resolveSupplyCtaHref`. |
| `app/src/components/intake/ui.tsx` | Shared card, field and segmented controls, `SaveIndicator`, `useAutosave`. |
| `app/src/app/p/[slug]/page.tsx` | Supply CTA now defaults to `/create?ref=…`. The Mira drawer gets `rate_limited`, `network_error` and `retry`. |
| `app/src/components/tour/TourStage.tsx` | `host.ready` advertises `features.cta` only when a supply href exists. Framed `tour.ui` `cta_click` navigates there. |
| `app/src/components/listing/SupplyCtaBanner.tsx` | Adds a `data-supply-target` attribute (`create`, `external` or `path`). |
| `app/tests/intake-ui.test.ts` | C5 gate (23 tests). |

## Flows

### Supply CTA and referral survival

- **Banner href.** `/p/[slug]` resolves the banner href with
  `resolveSupplyCtaHref(MIRASA_SUPPLY_CTA_URL, {ref, locale})`:
  - Unset, or the legacy `/#list-your-property`: becomes `/create`, with `?ref=MIRA-…` and `lang=en` carried over.
  - An explicit external URL or other path: returned untouched. The operator override still wins.
- **In-tour CTA.** Inside the tour, the HUD's `tour.ui {action:"cta_click"}` is honoured only when `host.ready` advertised `cta: true`. `TourStage` re-validates the href with `safeSupplyHref`, which accepts:
  - same-origin paths with no `//`, backslash or control characters;
  - http(s) URLs, which open with `noopener,noreferrer`.
- **Tour window top bar.** The same href is always visible beside Close as `tour-shell-supply-cta` when the page passes `copy.supplyCta`. Phones show `portal.nav_post`, wider screens `listing.supply_cta.page_banner_cta`. It uses `safeSupplyHref` too. External targets open in a new tab.
- **Signed-out `/create`.** The start link goes to `/r/<CODE>?next=%2Fcreate`. `/r` sets the first-touch cookie and sends the visitor to `/signin?mode=signup&next=/create`. With no ref, the link goes straight to `/signin?mode=signup&next=%2Fcreate`.
- **Signed-in `/create`.** "Start" posts the draft. If the server reports `account_not_verified`, the panel runs `completeAccountSignup` once and retries. It then routes to `/intake/<id>`.

### Workspace

- **Card order** follows §5.4: location → media → property → terms → privacy → review. Each card autosaves via `PATCH /api/intake/draft/<id>`:
  - edits are debounced;
  - saves are serialised, so the server's last write equals the user's last edit;
  - each card shows a save indicator with retry.
- **Location.**
  - Payload: `site.{development_name, address, city, tower, floor, unit_exact}`.
  - An address that appears to contain the unit is flagged with the locked `unit_helper`.
- **Property and terms.** Blank fields send `null`.
  - Tri-state "no" is sent as `{state:"excluded", value:false}`.
  - Lease-only fields are cleared when switching to sale.
  - `list_price` frequency is `Monthly` for rent and `OneTime` for sale.
- **Media.** Uses C1 multipart uploads:
  - 16 MiB parts, 3 in flight, up to 4 attempts with backoff;
  - a failed PUT re-signs its part;
  - the session is stored per file fingerprint in `localStorage`, so after a reload, picking the same file resumes only the missing parts;
  - cancel calls abort.
  - Prechecks match `DEFAULT_UPLOAD_LIMITS`: 2 GiB per draft; photo 40×25 MB, video 2×800 MB, document 5×30 MB.
  - Browsers must be able to read the part `ETag` (see gaps).
- **Submit.**
  - The body is `IntakeSubmitRequestSchema`: `rights_attested: true` plus the notice version and SHA-256 digest of the exact attestation text shown.
  - The `Idempotency-Key` is a UUID kept per draft in `sessionStorage`, so double clicks and reloads reuse it.
  - `checklist_incomplete.details.missing` focuses the first missing card.
  - Insufficient credits shows the locked no-credit notice.
- **Mira.**
  - The wire format is `{draft_id, locale, text, client_turn_id, conversation_id?, channel}`, with no site fields.
  - The user text passes through `redactExactUnit` first:
    - the unit typed in the Location card is masked as `[unit]`;
    - for units shorter than 3 characters, only whole tokens are masked.
  - Failure handling:
    - 404/405/501/503, `model_disabled` and `budget_exhausted` show the locked checklist fallback.
    - Quota and rate limits show the locked quota titles.
    - Retry reuses the same `client_turn_id`.
  - Response effects:
    - `request_form_card` (also `intake.card` / `show_intake_card`) scrolls to and focuses that card's heading and highlights it.
    - On mobile, these effects switch to the Form tab.

## Copy mapping

Keys below are reused because the intake slice has no dedicated key. Everything
else comes from `intake.*` directly. The copy authority should add dedicated
keys where marked †.

| UI element | Locked key used |
| --- | --- |
| Save indicator "saved" † | `listing.fact_states.confirmed_badge` |
| Save indicator "saving" | `common.loading` |
| Rent / sale toggle † | Halves of the `list_price` field label, capitalised: `Giá thuê` / `Giá bán`, `Rent` / `List price`. Legend is the `property_type` label. |
| Tri-state yes / no / unknown | `listing.fact_states.{confirmed,excluded,unknown}_badge` |
| Enum options | `listing.fact_states.{furnishing,direction,pet_policy,parking_policy,legal_status}_labels` |
| Workspace title, form tab, progress label | `intake.checklist.intro_title` |
| Mira tab and panel title | `mira.drawer_title` / `drawer_subtitle` |
| Mira opening bubble and offline fallback | `intake.checklist.intro_body` (+ media guides) |
| Mira quota and resting | `mira.quota.remaining_badge` / `limit_reached_title` / `resting_title` |
| Mira input | `mira.input_placeholder_signed_in`, `mira.send_cta` |
| Address-contains-unit warning | `intake.location_card.unit_helper` |
| Upload type, size or count rejection | The kind's `intake.media_card.*_guide_body` |
| Draft full | `intake.media_card.limits_note` |
| Network upload error | `intake.media_card.upload_failed_retry` |
| Asset ok / rejected badge | `listing.fact_states.confirmed_badge` / `excluded_badge` |
| Job list | `auth_account.account.my_listings_title` / `my_listings_empty` + `intake.job_states.*` |
| Credits chip | `auth_account.account.tour_credits_label` / `tour_credits_available` |
| Referral bonus section | `auth_account.referral.card_title` / `card_body` |
| Submitted state | `intake.job_states.submitted`, `intake.review_card.credit_hold_note`, `intake.landing.turnaround_note` |
| Active job exists † | `common.unknown_error` |

The rights notice is the joined text of `intake.review_card` (attestation title,
body, retention notice and checkbox). Its version string is
`mirasa-copy/<COPY_VERSION>:intake.review_card:<locale>`, and the digest is
`digestNotice(text)`.

## Decisions

- **Privacy card.** The brief places the precision toggle inside
  `LocationUnitCard`. It is a separate `PrivacyCard` (step 5) instead, because §5.4
  orders it after the terms step. It still defaults to `floor_band`.
- **Supply CTA override.** `MIRASA_SUPPLY_CTA_URL` still overrides. Only an empty
  value or the legacy pilot anchor resolves to `/create`.
- **Mira text.** No Mira text is invented. Every fallback joins locked strings.

## Known gaps and follow-ups

1. **No C3 endpoint yet.** `/api/intake/mira/turn` (C3) is not merged on this
   base. The panel receives 404 and shows the checklist fallback. Once C3 lands,
   check the effect names it emits against `parseIntakeMiraResponse`.
2. **Bucket CORS.** S3/MinIO bucket CORS must expose `ETag`
   (`ExposeHeaders: ["ETag"]`) and allow `PUT` from the app origin. Otherwise
   browser part uploads cannot be completed.
3. **No `needs_info` reply card.** The job list shows the reason, but replying
   needs C4's ops flow.
4. **HUD CTA rendering.** `web/` must render its CTA when
   `host.ready.features.cta` is true; that file is outside C5. A standalone tour
   gets no CTA, because `TourStage` does not run there.
5. **Missing copy keys.** Ask the copy authority for the † keys above: "saved",
   the rent/sale pair and the active-job error.

## Verification (2026-12-21)

- **Install, typecheck, lint, build.**
  - `npm ci --prefer-offline --no-audit --no-fund` → ok.
  - `npm run typecheck` → pass.
  - `npm run lint` → pass.
  - `npm run build` → pass. First-load sizes: `/create` 119 kB, `/intake/[draftId]` 145 kB.
- **Tests.**
  - `npm run test`: 285 passed and 1 skipped (pre-existing).
  - `tests/ops-publish.test.ts` fails 3 tests on this machine with
    `EACCES mkdir /Volumes/AtumRelease57/...`. That is an environment volume
    permission, in a file this slice does not touch.
  - `intake-ui.test.ts` passes 23/23:
    - **Referral:** survives from CTA through `/r` and `/signin` to `/create`, using the real `handleReferralVisit`.
    - **Schemas:** builders parse with the server Zod schemas.
    - **C2 draft and submit:** real handlers over an in-memory store, covering patch, checklist, submit idempotency and missing-card mapping.
    - **C1 uploads:** real handlers with `MemoryStorageDriver`, covering a 3-part upload with a dropped part, resume after reload, cancel → abort, and a spoofed type.
    - **Mira:** zero unit leakage.
    - **Copy:** every shipped string is locked.
    - **Digest:** stable.
- **Live Playwright pass.**
  - Setup: playwright-core with system Chrome, against `next start` and local PostgreSQL 17 with the migrations applied. `MIRASA_FIXTURE_MODE=1`. Sign-in used a seeded Better Auth session, because production-mode OTP needs Resend.
  - Viewports: 390×844 and 1440×900.
  - Pages: `/p/zr3-1615?ref=`, `/create` signed out and signed in, `/signin`, `/account`, `/intake/<id>`.
  - **All pages:**
    - no horizontal overflow;
    - 0 console or page errors, apart from the expected C3 404;
    - every Tab stop visible.
  - **Supply and referral:**
    - CTA href is `/create?ref=MIRA-…`;
    - the signed-out start link is `/r/CODE?next=%2Fcreate`;
    - `/signin` shows the referral chip and the first-touch cookie is set.
  - **Workspace:**
    - the DB stored unit `12A05` with precision `floor_band`;
    - taxes were saved as `excluded`;
    - progress showed 50%.
  - **Mira:**
    - the fallback rendered;
    - no unit appeared in Mira requests;
    - a mocked `request_form_card` focused `card-media-title`;
    - the badge read "Còn 9/10 lượt hỏi Mira";
    - mobile Esc returned focus to the Form tab.
