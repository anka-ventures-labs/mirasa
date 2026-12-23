# Entitlement ledger, signup completion and referrals (PR2 Slice B1)

Source of truth: `app/database/migrations/004_ledger_signup_referrals.sql`.
Plan: `docs/APP_ARCHITECTURE_PLAN.md` §3.2, §3.3, §6.2 (T1–T8), §8.3.
Gate: `app/tests/ledger-concurrency.test.ts` (real PostgreSQL 17, real concurrent connections).

One ledger covers both scarce units: `tour_credit` (a reconstruction slot) and
`chat_message` (an LC2 turn). All state changes happen inside SQL functions. The
TypeScript in this directory and in `../referrals` is a thin typed wrapper.

## What to import

| You are building | Import | DB role |
|---|---|---|
| Chat turn admission and commit (B3), tour job submit (C2) | `reserveEntitlement`, `settleEntitlement`, `releaseEntitlement`, `chatTurnScope`, `tourJobScope` from `@/lib/ledger` | `app` |
| Account page (B2) | `getAccountBalances` from `@/lib/ledger`, `getReferralSummary` from `@/lib/referrals` | `app` |
| Verified-session bridge (B2) | `completeAccountSignup` from `@/lib/referrals` | `auth` |
| Ops API and timers (B4, C4) | `grantOperatorEntitlement`, `revokeOperatorEntitlement`, `expireDueEntitlementHolds`, `getEntitlementDrift` from `@/lib/ledger`, `decideHeldReferral` from `@/lib/referrals` | `ops` |

Every adapter takes an optional `{ db }` executor. Pass your own transaction
client to make a ledger call atomic with your domain writes. Without it the call
runs on the role's pool as its own transaction and is retried (bounded) on a
deadlock or serialization failure.

Results are discriminated unions in the vocabulary of
`@anka-ventures/expert-commerce`: a reserve is a claim (`acquired`, `replay`,
`refused`), a settle is `settled`, a release is `compensated`, and a repeated
call reports `source: "replayed"`. A refusal is a normal outcome, not an
exception. Only malformed arguments and database failures throw.

## Hold lifecycle

```
reserve ──► active ──► settled     (consumed; terminal)
                 ├───► released    (returned to available; terminal)
                 └───► expired     (returned to available; terminal; chat holds only)
```

- A scope key (`chat_turn:<turn id>`, `tour_job:<draft id>`) is reserved **once,
  ever**. Reserving it again returns the original hold as `replay`, whatever its
  state, and never charges a second time. A held row is not proof that the work
  ran: read the domain record for that.
- Chat holds expire (default `app_config.chat_hold_ttl_seconds` = 120, bounded to
  1–600). Tour credit holds never expire.
- `settleEntitlement` refuses a hold that is past its expiry, swept or not, and
  writes nothing when it refuses. On `hold_expired` do not commit the work:
  release the hold in the transaction that fails the turn.
- `releaseEntitlement` is idempotent. A hold past its expiry closes as `expired`.
- `expireDueEntitlementHolds` is the sweeper for the ops timer (every minute).

## Signup and referrals (Day 1 rule)

`completeAccountSignup` completes a pending account that is bound to a Better
Auth user with a verified email, in one transaction:

1. claims the canonical email identity (`identity_claims`), once, forever;
2. grants 1 tour credit and 10 chat messages (`app_config`), keyed by the identity;
3. creates the account's own referral code (`MIRA-<16 hex>`);
4. settles the first-touch referral code that `auth_bootstrap_pending_account`
   froze on the account. The code is never taken from the caller.

Call it on every authenticated request until it reports `completed`; a repeat
returns the original result with `source: "replayed"`.

| Situation | Result |
|---|---|
| Alias of an identity that already earned (`a.b+x@gmail.com` vs `ab@gmail.com`) | Account verified, `grantStatus: "duplicate_identity"`, nothing granted, referral `ineligible`, no referral code |
| Referrer below both caps | Referral `rewarded`, referrer gets +1 tour credit in the same transaction |
| Referrer already has 5 rewarded referrals, or 3 in the last 24 h | Referral `held_review`, no credit until an operator approves |
| Referee shares a signup IP or device hash with the referrer, or with two earlier referees | `held_review` |
| Referrer suspended or not a granted account | Referral `ineligible` |
| Account suspended | `refused: "suspended"`, nothing written |

`decideHeldReferral` moves a `held_review` referral to `rewarded` (granting with
the same ledger key the automatic path uses, so it can fire once) or `rejected`.

## Lock order

Every function follows this order. If you compose ledger calls inside a larger
transaction, follow it too.

1. `accounts` rows, ascending id, `FOR NO KEY UPDATE`. The account row is the
   mutex for all entitlement and referral state of that account. Take your own
   account lock **before** calling a ledger function, never after.
2. Your domain rows (draft, job, conversation, turn).
3. `entitlement_balances` of an already locked account, ascending kind
   (`chat_message` before `tour_credit`).
4. The hold, then the referral row.
5. Inserts: `audit_events`, `entitlement_ledger`.

The functions require READ COMMITTED and raise `0A000` under any other isolation
level: cap counting and replay detection read rows that committed while the
function waited for its locks.

## Privileges

| Role | May |
|---|---|
| `mirasa_app` | Execute `entitlement_reserve`, `entitlement_settle`, `entitlement_release`, `entitlement_balances_get`, `referral_summary_get`. No access to any ledger table, not even `SELECT`. |
| `mirasa_auth` | Execute `account_complete_signup`. |
| `mirasa_ops` | `SELECT` the five tables and `entitlement_drift`; execute `entitlement_operator_grant`, `entitlement_revoke`, `referral_decide`, `entitlement_expire_due` and the two read projections. |
| nobody | `entitlement_grant` (the raw mint) and the `entitlement__*` helpers. They run only inside the functions above. |

Operator routines take an ops request id bound to the operation, the actor and
the payload. They write one `audit_events` row with the saved outcome. A repeat
returns that outcome; the same id with anything else is `request_conflict`.
Amounts are bounded by `app_config.operator_adjust_max_*`.

`entitlement_ledger` is append-only and holds, referrals and referral codes
cannot be deleted or rewritten once terminal. Triggers enforce this for the
table owner as well.

## Drift check

`SELECT * FROM entitlement_drift` must always return no rows. It compares each
balance with the ledger sums and the hold sums, checks that each hold has exactly
one reserve entry and the terminal entry its status requires, and checks that
each rewarded referral has its grant. Run it nightly and after any incident; any
row is an alert.

## Running the gate

```sh
cd app && npm run test                     # includes tests/ledger-concurrency.test.ts
```

The suite needs PostgreSQL 17 binaries (`initdb`, `pg_ctl`). It finds Homebrew
and Debian installs by itself; otherwise set `PG17_BIN`. It boots a throwaway
cluster under `/Volumes/AtumRelease57/mirasa-work/tmp-b1-pg` when that volume
exists (else the OS temp directory; override with `MIRASA_B1_PG_TMP`) and deletes
it when it finishes. Without PostgreSQL 17 the suite is skipped with a warning
locally and **fails** when `CI` or `MIRASA_REQUIRE_PG17=1` is set, so the CI job
for PR2 must install PostgreSQL 17.

## Decisions and known limits

- **Names.** The plan's sketch says `unit`, `entitlement_reservations` and
  `referral_attributions`. The B1 brief fixed the names used here: `kind`,
  `entitlement_holds` (`active|settled|released|expired`) and `referrals`.
- **Ledger keys are globally unique** (`UNIQUE (idempotency_key)`), so the kind
  is part of the signup key: `signup:<kind>:<identity hex>`. Other keys:
  `referral:<referee id>`, `reserve|settle|release:<hold id>`,
  `operator:<request id>`, `revoke:<request id>`.
- **`mirasa_app` can call reserve, settle and release directly.** The plan's end
  state is that only domain functions (turn admission, `tour_job_submit`) call
  them. When B3 and C2 add those functions, revoke the three direct grants in
  their migration.
- **No suspend routine yet.** Suspension is honoured everywhere (no signup, no
  reserve, no referral reward) but nothing in PR2 sets it. An ops routine that
  does must lock the account row first.
- **Default privileges.** 003's per-schema `ALTER DEFAULT PRIVILEGES … REVOKE`
  cannot remove PostgreSQL's built-in `EXECUTE` for `PUBLIC`. 004 sets the global
  default for the migrating role, so functions created by later migrations start
  with no `PUBLIC` access and must be granted explicitly.
- **Function owner.** Objects are owned by the role that runs the migration
  (`mirasa_migrate` on the ASUS box), as in 001–003. Moving ownership to the
  non-login `mirasa_owner` is a separate infra change.
