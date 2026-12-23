# 2026-12-22: Slice E4, visibility, the public catalogue and self-serve listing pages (migration 020)

Branch `t3/visibility-selfserve-controls`, on top of E0-E3 and E5 (`3ed35a6`). Source:
`docs/DOMAIN_AND_ATUM_ARCHITECTURE.md` §2.4, §4, §6.4, §6.6, §7 (OD-E3, OD-E7). Only `app/**` and this file changed.

## Do this when deploying

1. **Check for pages without a tour first.** A page is now served only while the tour it was compiled from is the
   listing's current one and is not withdrawn. 020 stops with `020: N public pages would disappear` and changes
   nothing if a page that is live now fails that. Republish or unpublish those listings, then migrate again.
2. **Stop the app, migrate 020, start the new build.** The old build reads `tour_bundles` as `mirasa_app`, and 020
   removes that right, so its media route would fail.
3. **Remove `GATED_MEDIA_CACHE_CONTROL`** if a server sets it. It has no effect any more: media is always
   `private, no-store`.

Pages that are live today get no expiry date. They get one the first time somebody renews them.
Rolling back was not tried. Prefer fixing forward.

## What changed

**`020_visibility_catalog.sql`**

- `listings.expires_at`: 60 days from publication; `account_renew_listing` sets it to 60 days from now. Pausing
  does not stop the clock, and resuming does not reset it.
- `public_listings_view`: same columns; also requires an unexpired listing and a matching, current tour. It masks
  its columns at the stricter precision of the home and the offer.
- `catalog_listings_v`: public listings only. The home page, `/create`, `/account` and the sitemap read nothing else.
- `noindex` follows `visibility` through a trigger, and a constraint holds it there.
- **Public to unlisted replaces the link.** The listing gets a new slug, short ID and media key; the old address
  answers 410 and its files 404. `slug_was_public` remembers this through a private or paused period.
- Session functions: `account_get_listing_manage`, `account_get_listing_preview`, `account_get_listing_still`,
  `account_get_question`, `account_update_listing_facts`, `account_renew_listing`. `account_list_listings` also
  returns `short_id`, `expires_at`, `reachable` and `can_answer`.
- `mirasa_app` can no longer read `tour_bundles`, `listing_media` or `listing_faq`. Media goes through
  `public_asset_lookup`.

**App**

- `/account/listings/<shortId>`: status, who can see the page, expiry, price and terms, open questions, relist.
  `/preview` below it shows any state to members with photographs only. `/account/questions/<id>` answers a question.
- `POST /api/account/listings/<shortId>` takes one command (`transition`, `visibility`, `facts`, `renew`,
  `release_hold`, `relist`) and requires the site's `Origin`. `GET .../media/<still>` checks the session for each photograph.
- `/reply/<token>` sends the signed-in lister to `/account/questions/<id>`.
- `/p/<slug>`: every address without a page gets the same static 404. Methods other than GET and HEAD get 405.
- Cache, robots and referrer headers as in §4.3, set in the middleware and the gate behind it.

## Decisions

- **An edit carries values, never page JSON.** Nine fields are accepted. PostgreSQL validates them, refuses phone
  numbers and the home's private identifiers in the fee note, and compiles the page itself.
- **Every command except release and relist carries the revision it was based on.** A stale screen gets 409.
- **A preview compiles inside a transaction that is rolled back**, so it is current and writes nothing.
- **The home's owner sees how many questions a broker's offer has, but is not asked to answer them.** Found while
  looking at the pages: the header badge and "needs you" list sent owners to questions only the lister can open.
- **Hidden listings are never featured** on the home page.

## Not done

- **Nothing writes the state `expired`.** A listing that has run out is hidden by its date alone, and nobody is emailed
  beforehand.
- **No rate limit** on listing commands beyond the session and the revision check.
- **New copy lives in `app/src/lib/account/manage-copy.ts`**, because `contracts/**` was out of scope.
- An owner cannot place a hold on an offer that its lister has already paused.
- Pages for `/thue`, `/ban` and `/toa-nha` are a later slice; `catalog_listings_v` is ready for them.

## Verification

Real PostgreSQL 17 clusters with the real login roles, Node 22, macOS. `tests/e4-visibility-selfserve.test.ts`,
26 tests; sessions come from real email OTP sign-ins.

| Gate (§6.6, E4) | Result |
| --- | --- |
| 1 Clean install and upgrade (001-018 + 021, then 020) | Same `pg_dump -s`; a second run applies nothing; live pages survive; refuses to run when one would not |
| 2 No existence oracle | Private, paused, rented, sold, archived, expired (by date and by state), lister without authority, malformed and nonexistent: same status, headers and bytes in both languages, signed in or not; no `Set-Cookie` |
| 3 Unlisted | 200 with the documented headers, Open Graph, no JSON-LD; absent from the catalogue, home page and sitemap |
| 4 Public to unlisted | Old slug 410, old alias and media 404, new link works; also when paused or private in between |
| 5 Session isolation | Follows every import of `/p/**`: no session helper, cookie or request header. The `ops` pool test still passes |
| 6 Self-serve | Every command through the HTTP route with a real cookie; the page, the view and Mira show the new price; relisting adds no tour row and copies no file; members preview a private listing, others get 404 |

- Tests: all 27 files, 499 passed, 1 skipped (the ledger case for machines without PG17). Run as three shards at the
  same time, each with `--fileParallelism=false --hookTimeout=60000`.
- `npm run typecheck`, `npm run lint`, `npm run build` pass. `node contracts/validate.mjs`: 73 passed.
- The standalone build against PG17, over HTTP: headers were checked on public, unlisted, 301, 404 and 410 pages, `/`,
  `/sitemap.xml`, `/account/**`, `/reply/**`, `/api/**` and tour files. None was duplicated or overridden by Next.
- In headless Chrome at 390 and 1280 px: no sideways scrolling and no console errors on the pages checked. Saved a
  price, paused, resumed, marked under offer and switched to unlisted by clicking. Relist, renew and answering a
  question were tested through the routes, not by clicking.

### Changed expectations in existing tests

- `e2-slugs-redirects`, `e3-members-rpcs`: going unlisted changes the slug; unlisted aliases carry private headers;
  reply links redirect to the account page.
- `storage`: media is always `private, no-store`.
- `e0-grants`, `lc2-executor`, `intake-skill`, `intake-jobs`: their published pages now have a tour.
- `ops-fulfilment`: looks tours up through the real function instead of its own copy of the old query.
- `site-ui`, `account-dashboard`, `account-referral`: new fields and links.
