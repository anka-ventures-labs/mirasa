# 2026-12-22: Slice E2, opaque slugs, short IDs and retired URLs (migration 016)

Branch `t3/02c63f7d`, on top of E0, E1 and E5 (`642c54a`). Source:
`docs/DOMAIN_AND_ATUM_ARCHITECTURE.md` §2, §6.4, §6.6 and §7 (OD-E1). Only `app/**` and this file changed.

**Nothing is renamed by deploying this.** `/p/zr3-1615` works as before until an operator rotates it.

## What changed

**Database (`app/database/migrations/016_slugs_redirects.sql`)**

- `slug_claims` holds every public name ever used (canonical, historical or reserved). Its primary key
  stops a name from being reused, by any listing. `short_id_claims` does the same for short IDs.
- `listings.short_id` and `properties.short_id`: 10 lowercase Crockford characters from the CSPRNG.
- `reserved_slugs` (the §2.4 names) and `listing_slug_redirects` (`redirect` or `gone`).
- `listings.asset_route_key`: a random key for media URLs. `legacy_asset_route` keeps listing-ID media
  URLs alive for listings that already had them, until rotation.
- Triggers, so that every writer is covered: names and IDs are claimed on insert; a slug can only change
  together with a redirect row and a recompiled dossier; a job can only publish a generated slug that
  does not name the unit, stack, floor or address numbers.
- For `mirasa_app`: `slug_resolve`, `listing_asset_key`, `asset_route_resolve`. It cannot read or write
  any of the new tables. For `mirasa_ops`: `listing_rotate_slug` and read access to redirects.
- `public_listings_view` has the same columns. Below `exact` it now also masks the legacy site key
  (the pilot's contains `1615`) and the stack in `plan_source`.

**App (`app/src`)**

- `lib/listings/slug.ts` generates `<type>-<n>pn-<site>-<short ID>`. Words that would name something
  private are dropped. `jobs/[id]/publish` always uses it; `slug` and `slug_hint` are still accepted but
  ignored, and the response returns the real slug.
- `lib/listings/slug-gate.ts`, called by the middleware, answers `/p/<slug>` with a real 301 or 410
  before rendering, or 429 above 120 lookups a minute per address. Redirects keep only a valid `lang`,
  `view` and `photo`. Next's trailing-slash redirect moved into the middleware, because it would have
  put a 308 in front of these answers. The middleware now runs on Node, for `pg`.
- `POST /api/ops/listings/<slug>/rotate` (`ops.listing.manage`) does the whole rotation in one transaction.
- Home, `/create` and `/account` show the pilot from `app_config` while it is public, otherwise the
  newest indexable listing, otherwise nothing. The fixtures are used only in fixture mode.
- Public pages carry the route key instead of the listing ID. `tour.asset_key` exists in memory only: the
  contract schema is closed, so stored dossiers do not contain it.

## Decisions

- **`sites.slug` is not used in URLs.** It is still the placeholder from E1. The site part is the public
  development name in ASCII. A later slice can give sites real slugs without changing old URLs.
- **An alias must repeat the listing's own site words or have none.** Otherwise anyone could put text of
  their choice in a Mirasa URL, or find out which site a `hidden` listing is on.
- **`gone` needs a new short ID, and a stricter precision needs `gone`.** A 301 would publish the link
  between the old name and the new one. Precision changes apply to the home and all its offers.
- **Database unreachable:** the shared limiter fails closed, so `/p/<slug>` answers 429 with `Retry-After`.

## Deploy

Stop the old app, run `npm run db:migrate`, start the new build. The new build needs 016. The old one
cannot publish a job after 016, because the database refuses its slugs. To roll the app back, keep 016:
old pages and media URLs work until a listing is rotated. After a rotation, only roll forward.

## Rotating the pilot (OD-E1)

1. Look at every photo, the plan image, the video and the tour in the current bundle. If any shows the
   unit, floor or stack, publish a cleaned bundle first. Software cannot see this, so the endpoint asks
   for the SHA-256 of the bundle that was checked.
2. `POST /api/ops/listings/zr3-1615/rotate` with
   `{"disposition":"gone","unit_precision":"floor_band","reviewed_bundle_sha256":"<sha>","reason":"OD-E1"}`.
   The title becomes "Zurich 3" unless `title` is given. The response has the new slug. Repeating the call
   returns `409 slug_retired` with the current slug.
3. Purge `/p/zr3-1615` and the old `/tours/<listing ID>/` URLs at the CDN, then check that both are dead.

## Known limits and follow-up

- Photo IDs and the bundle SHA-256 do not change in a rotation. Someone who saved the old exact page can
  still match it to the new one by its photos.
- `ops/mirasa-ops` was out of scope. It has no `rotate` command yet, and `publish --pilot` still defaults
  to `--slug zr3-1615`, so pass `--slug <new slug>` after the rotation. `--listing-key` stays the same.
- `contracts/mirasa.listing-1.schema.json` was not revised, so other consumers do not know `asset_key`.
- Not changed here: `app/Dockerfile` copies `.next/standalone/app`, but a local build puts `server.js` directly
  in `.next/standalone`, which is what `infra/asus` runs. Check the Dockerfile before the AWS cutover.

## Verification

Real PostgreSQL 17 clusters with the real login roles, Node 22, macOS.

| Gate (§6.6, E2) | Result |
| --- | --- |
| 1 Clean install (001–016 + 021) and upgrade (001–015 + 021, then 016) | Both apply; the schemas are identical; a second run applies nothing; stored dossiers are byte-identical |
| 2 Generator | 100 slugs with no private value or reserved word, all at most 63 characters with a 10-character ID; TypeScript and SQL parse them alike |
| 3 Resolver | 19 cases through the middleware: 200, 301 (one hop, clean query), 404, and 410 without `Location`, also for a tombstone that ends in a current short ID |
| 4 OD-E1 | `/p/zr3-1615` gives 410; IDs, slug and `pilot_listing_slug` change; old media keys give 404 and the new one 200; no unit, stack or floor in the page or the view; two concurrent rotations, one wins |
| 5 Sitemap and registry | Exactly the reachable canonical slugs; no name or short ID can be reused; no loops |
| 6 Privileges | `mirasa_app`, `mirasa_auth` and `mirasa_ops` cannot write any new table or reach the helpers |

- Tests: `npx vitest run --fileParallelism=false --hookTimeout=60000`, in parts. All 25 files: 452 passed, 1
  skipped (a ledger test this slice does not touch), no assertion failures. E2 has 16 tests, E1 22, E0 40
  and E5 25. `ops-fulfilment` and `e0-grants` first timed out in setup or mid-run on the busy machine and
  passed when rerun alone, with `initdb --no-sync` through `PG17_BIN`.
- `npm run typecheck`, `npm run lint`, `npm run build` pass. `node contracts/validate.mjs`: 73 passed.
- The standalone production build was run against PG17 with `MIRASA_ENV=production` and the pilot rotated
  through the real endpoint. Statuses and headers are as above on the wire, including `HEAD`, RSC and
  trailing-slash requests, and the 121st lookup in a minute gives 429. This caught two faults the unit
  tests could not see: Next rejects a relative `Location` from middleware, and behind a proxy it takes its
  own origin to be `localhost`.
- The hook timeout is raised because the machine was short of memory and disk bandwidth. With the default
  10 seconds, cluster shutdown timed out in three files whose tests had all passed.

### Changed expectations in existing tests

- `ops-fulfilment`: a publish returns a generated slug, not the requested one.
- `intake-jobs`: uses a generated slug, and checks that the database refuses any other.
- `storage`, `site-ui`: await the middleware, which may now be asynchronous.
