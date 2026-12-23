# 2026-12-22: Slice E3, members and session-bound RPCs (migrations 017 and 018)

Branch `t3/720aaa0c`, on top of E0, E1, E2 and E5 (`630e3c0`). Source:
`docs/DOMAIN_AND_ATUM_ARCHITECTURE.md` §1.4, §3, §4.1, §6.3-6.6, §7 (OD-E4, OD-E5, OD-E6). Only `app/**` and
this file changed.

## Do this when deploying

1. **Stop the app, migrate 017 and 018 together, start the new build.** The old build answers questions with
   `mirasa_ops` privileges that 018 removes, and the new build needs the 018 functions.
2. **Confirm the owner of every existing home.** Nothing in the app has ever written `accounts.lister_kind`, so
   in production 017 will probably find no owner at all. Every current lister then becomes `authorized_agent`:
   they keep running their listing (leads, answers, lifecycle), but nobody can publish a fact about the home
   itself (area, bedrooms, building), read its private address or invite members. For each home, as `mirasa_ops`:

   ```sql
   SELECT public.property_owner_confirm('<property id>', '<account id>', '<operator>', '<why>');
   ```

   Find what is missing with:

   ```sql
   SELECT p.id, l.slug, l.lister_account_id FROM public.properties p JOIN public.listings l ON l.property_id = p.id
    WHERE NOT EXISTS (SELECT 1 FROM public.property_members m WHERE m.property_id = p.id AND m.role = 'property_owner'
                         AND m.status = 'active' AND m.ownership_epoch = p.ownership_epoch);
   ```

Rolling back means the old build **and** giving `mirasa_ops` back `UPDATE` on `listing_questions`, `question_askers`,
`question_reply_tokens` and `INSERT` on `listing_faq`. This was not tried. Prefer fixing forward.

## What changed

**`017_members_orgs.sql`**

- `organizations`, `organization_members`, `verification_requests`: empty, no function writes to them.
- `property_members` and `listing_members`: grants as history. A grant can be accepted or revoked, never edited or
  deleted. Invitations store hashes of the address and the secret.
- `properties.ownership_epoch`: a handover raises it, which voids every older grant and offer.
- `listings.visibility`, `visibility_ceiling`, `owner_paused` and `revision`. `noindex` now follows `visibility`.
- Views that answer "who may act right now" (`property_grants_current_v`, `listing_authority_v`,
  `listing_grants_current_v`, `listing_contacts_v`) and `account_identities_v`.
- Backfill: `property_owner` only if the account says `lister_kind = 'owner'` and no other owner lists the home.

**`018_session_rpcs.sql`**

- For `mirasa_app`, each taking the raw session token: `account_get_self`, `account_list_identities`,
  `account_list_properties`, `account_list_listings`, `account_list_leads`, `account_get_lead`,
  `account_list_questions`, `owner_question_by_link`, `owner_answer_question`, `listing_transition`,
  `listing_release_hold`, `listing_set_visibility`, `listing_create_from_property`, `property_get_private`,
  `property_list_members`, `property_member_invite`, `property_member_accept`, `property_member_revoke`.
- For `mirasa_ops`, each with an actor and a reason: `property_owner_confirm`, `property_transfer`,
  `ops_listing_transition`, `ops_listing_set_visibility`, `ops_member_revoke`.
- `listing__roles` is the one place that decides lister, agent, viewer or owner.
- `public_listings_view` also requires a public or unlisted offer whose lister still has authority.
- Errors: `MR010` (missing, not allowed, or a bad session: always the same), `MR011` (conflict), `MR012` (rejected).
  The five list and self functions raise `28000` instead, because they name no row.
- The compiler exists in SQL too (`dossier__compile`), so an answer sent as `mirasa_app` never carries page JSON.

**App**

- No public route uses the `ops` pool. Operator and worker code moved out of shared modules into `ops.ts` files
  in `ledger`, `referrals` and `budgets`, and `questions/reply-token-ops.ts`.
- `/reply/<token>` sends signed-out visitors to `/signin?next=/reply/<token>` before looking anything up. Unknown,
  expired and other people's links show one identical page.
- Publishing is two steps: the form shows the exact public text, then the owner confirms it.
- `POST /api/questions/reply` needs `idempotency_key`; publishing also needs `expected_fact_id` and, in the second
  call, `confirmation`. Signed out is `401 signin_required`; a link the caller may not use is `404 not_found`.
- Lead and question emails go to the lister and their agents. Both are checked again just before sending.

## Decisions

- **An owner's pause holds.** The lister cannot resume until the owner does, or calls `listing_release_hold`. The
  same goes for an owner's visibility limit.
- **Losing authority pauses the lister's live offers.** Getting it back does not put them online again.
- **An owner's sale, or lease, closes the home** and archives competing offers, after an explicit confirmation. A
  broker closing their own offer changes nothing else.
- **Owners see a broker's questions only as field names**, without text or asker (§3.4).
- **A new offer is a private draft** until its lister publishes it. The first publication by an operator still
  makes a listing public, as before, unless somebody chose otherwise.

## Not done

- **`019` (drop the superseded functions).** Deferred one release, per §6.4. 018 fails if `mirasa_app` or
  `mirasa_auth` can execute any of them.
- **The app role is not fully session-bound yet.** Drafts, uploads, chat, credits and jobs still use the grants of
  004-008 with an account ID the server resolved, and `mirasa_app` can still read six columns of `accounts`.
  They are outside this slice's function list.
- **No screens or HTTP routes** for lifecycle, visibility, new offers or members (E4), and no `ops/mirasa-ops`
  commands for the five operator functions (`ops/**` was out of scope).
- **Invitation emails are not sent.** `property_member_invite` returns the secret to its caller, and no route calls
  it yet. A co-lister whose offer is archived is not told either. Both need new copy.
- Missing cells of §3.4: agency admin (no organizations exist), preview of a private listing (E4), changing
  `unit_precision` by members (operators rotate, stricter only), and owners editing or confirming facts without
  answering a question on their own listing.
- Nothing moves a listing to `expired`.

## Verification

Real PostgreSQL 17 clusters with the real login roles, Node 22, macOS. `tests/e3-members-rpcs.test.ts`, 21 tests;
sessions come from real email OTP sign-ins.

| Gate (§6.6, E3) | Result |
| --- | --- |
| 1 Clean install (001-018 + 021) and upgrade (001-016 + 021, then 017-018) | Both apply; `pg_dump -s` is identical; a second run applies nothing |
| 2 Matrix of §3.4 | 20 actions for 8 roles as `mirasa_app`, 160 cells, plus the operator commands; exceptions under "Not done" |
| 2 OD-E5 | The owner sees `1` lead, can pause and archive, and gets the same error for the real lead as for a random ID |
| 2 Bad sessions | 13 functions, 8 kinds of caller (none, empty, random, altered, truncated, expired, signed out, unrelated account): the error of a missing row in every field |
| 2 Revocation, expiry, epoch | Derived grants and pending invitations end at once; the offer leaves the public view |
| 3 OD-E6 | Page and API as described above; the answer reaches the page with `OPS_DATABASE_URL` pointing at a database that does not exist |
| 4 `ops` pool | Follows every run-time import from everything in `src/app` except `/api/ops` and `/api/cron`, plus the middleware |
| 5 SQL and TypeScript compilers | Same page from the same state, for `floor_band` and `exact`, public and unlisted |

- Tests: all 26 files, 473 passed, 1 skipped (a ledger test this slice does not touch). Run as four shards, one
  after another, with `--fileParallelism=false --hookTimeout=60000`; every shard exited 0. A single run of the
  whole suite just before also passed every test but exited 1, because Vitest's own reporter call
  (`onTaskUpdate`) timed out while other work kept the machine busy.
- `npm run typecheck`, `npm run lint`, `npm run build` pass. `node contracts/validate.mjs`: 73 passed.
- The standalone build, run against PG17 with an unreachable `OPS_DATABASE_URL`: signed-out `/reply/<token>` gives
  307 to `/signin?next=...`, signed-out `POST /api/questions/reply` gives 401. The signed-in reply flow was tested
  through the page and route functions, not in a browser, so look at the new preview step once before release.
- Fixed while testing: the check for unit and stack numbers in answers used a regular expression PostgreSQL rejects.

### Changed expectations in existing tests

- `leads-questions`: 401 or 404 instead of 403 for signed-out, foreign, expired and used links; publishing is
  previewed first.
- `e0-grants`, `ops-fulfilment`: leads and reply links are opened with a session token instead of a user ID or none.
- `e1-property-split`: the listers are confirmed as owners, because they publish facts about the home; its second
  offer is set public; a direct update of a question runs as superuser, because `mirasa_ops` no longer can.
- `e2-slugs-redirects`: "before 016" no longer includes 017 and 018.
- `budgets`, `intake-skill`, `ledger-concurrency`, `lc2-executor`, `lc2-gate`, `site-ui`: moved imports and props.
