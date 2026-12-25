# Public listing page `/p/[slug]` — PR1 Slice A3

Implements `docs/APP_ARCHITECTURE_PLAN.md` §3.4.8, §4.1–4.2, §4.5, §4.8–4.9 and
§8.1–8.2 for the public renter-facing page. All user-facing VI/EN strings come
verbatim from `contracts/copy.json` and `contracts/listing-fields.seed.json`.
The page does not define its own UI strings. The only exceptions are the
JSON-LD connective phrases listed under "Known gaps".

## What a visitor sees (portal layout, 2026-12-25)

The structure follows what renters know from Vietnamese property portals: search first, then listings with price, area and
rooms in one line, then a detail page with a contact box beside it. The colours, words and pages are our own. The 3D tour is
the first thing on both pages.

| Page | Order |
| --- | --- |
| `/` | Picture from inside a tour with links to its rooms, search box, listings, three things a tour answers, Mira's example exchange, owner band |
| `/p/[slug]` | Tour, tabs (3D, photos, video), rooms, title, key numbers, description. Beside it price and contact, and Mira's chat. Below: move-in costs, rooms with photos, video, facts, missing facts, map, FAQ, form |

- **Search** (`lib/listings/search.ts`) is a plain GET form: `deal`, `q`, `type`, `price`, `area`, `beds`, `tour`, `sort`. Every
  result page is a link that can be shared, and works without JavaScript. Filter links with counts appear from four homes on.
- **Title and description** (`lib/listings/describe.ts`) are built from confirmed facts only. A fact nobody confirmed is left out,
  never guessed. Neither names the unit or the exact floor.
- **Mira's box** (`components/tour/MiraChatBox.tsx`) is a chat window in the page: greeting, suggested questions, message field. The
  drawer over the tour shows the same conversation, because `MiraRoot` owns it. The floating button hides while the box is visible.
- **The label "3D"** stands only on `tour-still.jpg`, a picture taken inside the tour (`foundation/tools/still.py`). The bundle's poster
  is always a real photo, so without a still the page labels it as a photo.
- **`?view=<id>&enter=1#tour`** starts the tour at a room right away. The visitor asked for it with the click on the page before.
- **The code of a listing** is its short ID. The first listing's old address has none, so the page shows no code there.
- All strings are in the `portal` group of `contracts/copy.json`. After a change there, renew `contracts/COPY_SHA256`.

## Layout of the code

| Path | Role |
| --- | --- |
| `app/src/lib/listings/schema.ts` | Zod `mirasa.listing/1` parser (strict fact union, media, tour summary, FAQ). |
| `app/src/lib/listings/copy.ts` | Locked copy loader, `vi` default, `?lang=en`; field registry helpers. Server-only by convention (it imports the full copy JSON). |
| `app/src/lib/listings/interpolate.ts` | Single-pass `{placeholder}` interpolation; client components import this, never `copy.ts`. |
| `app/src/lib/listings/config.ts` | Env → page config (origins, asset base, Turnstile site key, supply CTA, sign-in URL, tour mode). |
| `app/src/lib/listings/loader.ts` | `public_listings_view` loader + fixture source; `getPublishedListing` (React `cache`). |
| `app/src/lib/listings/privacy.ts` | `toPublicDossier`: applies the stricter of dossier/DB `unit_precision`, withholds unit/floor, deletes plan stack, scrubs unit/stack strings from every free-text field. |
| `app/src/lib/listings/projection.ts` | Schema.org JSON-LD (byte-equal to the ZR3 fixture), OG/Twitter tags, safe `<script>` serialization (`<`, `>`, `&`, U+2028/2029 escaped). |
| `app/src/lib/listings/view-model.ts` | Dossier → render model (price, fee note, terms, facts by state, photos, video, tour). |
| `app/src/lib/listings/quick.ts` | Deterministic Tier-0 chip answers precomputed server-side (fallback when `/api/mira/quick` is unavailable). |
| `app/src/lib/listings/client-api.ts` | Browser calls to `/api/leads`, `/api/questions`, `/api/mira/quick` with outcome → locked-copy mapping. |
| `app/src/components/tour/*` | `TourStage` (tap-to-enter, WebView/WebGL2/metered gates), `TourBridgeHost` (host side of `mirasa.tour/1`), `MiraRoot`, `MiraChat` (shared thread and field), `MiraChatBox`, `MiraDrawer`, dev-only mock tour. |
| `app/src/components/listing/*` | Heading and key numbers, price and contact box, room strip and room photos, lightbox, video, facts, lead form, ask-owner dialog, Turnstile slot, supply CTA. |
| `app/src/app/p/[slug]/page.tsx` | Route: metadata, JSON-LD, page composition, `?view=` / `?photo=` deep links. |
| `app/src/app/p/[slug]/media/[...path]/route.ts` | Fixture-only SVG placards (`/p/_fixture/media/...`); refuses outside fixture mode. |
| `app/src/components/home/*`, `app/src/app/page.tsx` | Home page: search box, listing card, filters, order. |
| `app/tests/portal.test.ts` | Unit tests of the portal layout: search, titles, descriptions, privacy of the list, the still, Mira's box. |
| `app/tests/listing-projection.test.ts` | Unit tests: copy, JSON-LD, XSS escaping, OG, privacy (broker floor-band), loader, config, bridge. |

## Behaviour notes

- **Progressive enhancement.** The full listing renders without JS: headline,
  price, facts, photos (links to originals), FAQ and JSON-LD. Without JS, "Enter 3D"
  is a plain link to the standalone tour on `TOURS_ORIGIN`, and the lead form
  stays disabled. It uses `method="post"`, so PII cannot end up in a URL.
- **Tour never loads before a tap.** No iframe and no request reach
  `TOURS_ORIGIN` until the visitor taps Enter. Android/iOS in-app WebViews get
  the copy-link card. Without WebGL2 the visitor gets the unsupported card.
  On metered connections they get a size confirmation first.
- **The tour is a window of its own.** On every screen size it covers the whole page (`role="dialog"`, a portal in
  `document.body`). The page keeps its place, does not scroll and takes no focus meanwhile. "Close" or Esc outside the
  frame ends it, and the focus goes back to what opened it. Esc inside the frame belongs to the tour. A question or a
  failure (metered data, no WebGL2, lost context) is told under the picture on the page.
- **Bridge (`contracts/mirasa.tour-bridge-1.md`).** Messages use an exact
  `targetOrigin` and are checked for `origin`, `source` and per-mount nonce
  (the nonce is reused for a retried hello). Schemas are strict, unknown keys
  are rejected, payloads are capped at 16 KiB and acks time out after 3000 ms.
  Pause reasons (`host`, `chat-input`) are replayed after `ready`.
  Opening Mira pauses the tour and focusing the chat input adds a second reason.
- **Mira drawer shell.** Conversation state lives in `MiraRoot`. The drawer is
  portalled into the running tour, or into `document.body` when no tour is
  running. Tier-0 chips call `POST /api/mira/quick`. On any non-OK result they
  fall back to the precomputed deterministic answers, which never guess:
  `unknown` gives "not listed" plus Ask owner, and `withheld` gives contact.
  Free-text input shows the sign-in prompt and keeps the draft in
  `sessionStorage`.
- **Privacy.** For non-`exact` precision, `unit_number`/`floor_level` become
  `withheld`. For `hidden`, `floor_band` is withheld too. The plan stack is
  removed and unit/stack strings are scrubbed from all display text. The DB
  `unit_precision` wins when it is stricter. Non-exact listings must use
  non-identifying slugs (the loader cannot scrub the slug itself).

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `APP_ORIGIN` | `https://mirasa.atumplatform.com` | Canonical URLs, OG, bridge `parent_origin`. |
| `TOURS_ORIGIN` | `https://mirasa-tours.atumplatform.com` | Tour iframe origin (exact `targetOrigin`). |
| `PUBLIC_ASSET_BASE_URL` | fixture: `/p/_fixture/media` | `<base>/tours/<listing_key>/<bundle_sha>/<path>` for photos, video, posters. |
| `TURNSTILE_SITE_KEY` | empty → no widget | Public site key for lead/question forms. |
| `MIRASA_SUPPLY_CTA_URL` | `/create` | Optional override for supply CTA target (`/path`, `https:`, `mailto:`, `tel:` only). |
| `MIRASA_SIGNIN_URL` | `/signin` | Sign-in prompt target (page arrives in PR2). |
| `MIRASA_FIXTURE_MODE=1` | off | Serve `zr3-1615` and `mwh-westb-mid-7a9c2e` from contract fixtures, no DB. Refused when `MIRASA_ENV=production`. |
| `MIRASA_TOUR_MOCK=1` | off | Same-document srcdoc mock tour for local bridge work. Refused in production. |

The last four are new. They should be added to `app/.env.example` by the slice
that owns that file.

## Local run

```sh
cd app
npm ci --prefer-offline --no-audit --no-fund
npm run typecheck && npm run lint && npm run test && npm run build
MIRASA_FIXTURE_MODE=1 MIRASA_TOUR_MOCK=1 MIRASA_ENV=development \
  APP_ORIGIN=http://127.0.0.1:3193 npx next start -H 127.0.0.1 -p 3193
# open http://127.0.0.1:3193/p/zr3-1615 (and ?lang=en)
```

## API contracts this page expects (owned by Slice A5)

> **Superseded by PR2 Slice B2 (2026-12-21).** The shapes below were the A3 draft.
> A5's real routes validate strict Zod bodies and `/api/mira/quick` returns
> `cards`, not `answers`. `client-api.ts` now translates the A3 view types into
> the exact A5 wire bodies and maps A5/B3 responses back. See
> `docs/ACCOUNT_REFERRAL.md` § "Wire alignment" for the current contract.

Until A5 lands these routes return 404. The page then degrades gracefully:
deterministic chip answers, and the locked `storage_failed_error`/retry copy with
the visitor's text kept.

- `POST /api/mira/quick` `{slug, locale, chip?, text?}` →
  `{ok:true, answers:[{field_key,state,text,prefix?,note?,label?}], effects?:[{effect_id, cmd:"jump"|"open_photo", view_id?, photo_id?}]}`.
- `POST /api/leads` `{slug, locale, source, name, phone?, email?, zalo?, intent,
  preferred_time?, message?, consent:true, consent_notice:"listing.lead_form.privacy_notice",
  copy_version, context, turnstile_token?}`. A 2xx or 409 (duplicate) response counts as success.
  The other outcomes are 403 (Turnstile), 429 (rate limited), 400/422 (validation, `{code}`) and 5xx (storage).
- `POST /api/questions` `{slug, locale, field_key|null, question_text (≤500),
  notify_email?, notify_opt_in, turnstile_token?}` with the same status mapping.

## Known gaps / follow-ups

1. **Deploy build context.** `app/` imports `../contracts/*.json` at build time,
   but `app/Dockerfile` copies only `app/`. The image build needs the repo root
   (or a copy of `contracts/`) in context. This belongs to infra/ops.
2. **JSON-LD connective phrases.** The fixture JSON-LD uses ", " in the VI title
   where `og_templates.lease_title` uses " · ". It also uses English price-spec
   names ("Monthly rent", …) that do not exist in `copy.json`. These are
   kept as constants in `projection.ts` (marked TODO) until the copy owner locks
   `jsonld` templates.
3. ~~`/signin` page (PR2)~~ (landed in B2, see `docs/ACCOUNT_REFERRAL.md`), fullscreen tour button (no locked copy key yet) is not
   implemented.

## Verification (2026-12-21)

- `npm ci && npm run typecheck && npm run lint && npm run test && npm run build`:
  all green. Tests: 5 files and 41 tests in total; 24 are in `listing-projection.test.ts`.
  `/p/[slug]` first-load JS is 123 kB.
- Live Playwright gate against `next start` in fixture mode plus a cross-origin
  mock tour server (scratch script, not committed): 42/42 checks pass, 3 runs in a row.
  - JS-off completeness.
  - Zero horizontal overflow at 390×844 and 1440×900 (VI, EN, broker floor-band listing, landing).
  - No tour request and no iframe before the tap.
  - Cross-origin handshake, pause/jump, drawer-in-tour, and Esc clearing the pause.
  - Keyboard Tab/Enter/Esc with focus restoration on the gallery, Mira, Ask owner and the lead form.
  - Same-document mock bridge.
