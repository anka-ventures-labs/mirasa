# Atum: account linking and sign-in, 2 January 2027

Owners can link Mirasa to Atum, and sign in or sign up with Atum. Branch `feat/atum-id-login`, from `faf7e45`. Not deployed, and off
until it is configured. How it works, the environment and the rollout order stand in `docs/ATUM_ID_LOGIN.md`.

## Where it is

| File | What |
|---|---|
| `app/database/migrations/022_atum_id_and_lifecycle.sql` | Seven tables and the functions that make every decision |
| `app/src/lib/atum/` | Configuration and founder gate, claims, lifecycle events, the sign-in flow, the session plugin |
| `app/src/app/api/atum/link-events/`, `app/src/app/auth/atum/*` | The webhook, and `preview`, `start`, `callback`, `decision`, `status`, `recovery` |
| `app/src/app/signin/atum/`, `app/src/components/account/Atum*` | The choice after Atum, recovery codes, the card on `/account` |
| `app/vendor/sdk/` | `expert-atum` 0.5.0 replaces 0.1.0; `expert-atum-id` 0.1.0 is new and runs on the server only |
| `contracts/copy.json` | `auth_account.atum`, both languages |
| `app/tests/atum-id.test.ts` | 33 tests on a real PostgreSQL 17, with Atum's side faked |

## Decisions

- **Only Atum's signed events write a link.** Sign-in reads the local link, at the epoch Atum names. Without it, nobody gets a session.
- **The database decides.** `mirasa_auth` may run the functions, and no runtime role has any privilege on the seven tables.
- **Unlinking ends the sessions that came from Atum**, and leaves email and Google sessions alone.
- **No address is invented for the customer.** An account made with Atum has `atum+<hex>@identity.invalid` in Better Auth and no email in
  `accounts`. Matching by email never happens; an existing owner signs in first and then links.
- **An open founder gate counts as the pilot invitation**, so `MIRASA_PILOT_OWNER_ONLY` can stay on.
- **Anything missing or inconsistent in the environment keeps Atum off.** `start` then answers 200 with three times `false`, the other
  routes 404.

## Checked

Node 22, PostgreSQL 17, M2.

- `npm run typecheck` and `npm run lint`: clean.
- `npm test -- --maxWorkers=2 --minWorkers=1`: 31 files, 667 passed, 1 skipped (the old one in `ledger-concurrency`). With the default
  number of workers on a busy machine (load about 42), five tests in `delivery-integration`, `e3-members-rpcs`, `ops-fulfilment` and
  `intake-skill` failed on time limits; those four files passed when run serially (127).
- `node contracts/validate.mjs`: 73 passed.
- `npm run build`, then the standalone server with throwaway keys and no database: the public sees no button, 404 on the routes and
  `start` all `false`; the founder's browser sees the button and the page; the webhook refuses a wrong bearer with 401. The SDK is in the
  standalone output and not in the browser's files.

Not checked: anything against the real Atum, and the screens in a browser.

On this Mac PostgreSQL 17 starts only with `LC_ALL=en_US.UTF-8`.

## Open

1. At Atum: register the app version, its lifecycle address and key, the client `mirasa-web` with our public key, and put
   `https://mirasa.atumplatform.com/account` on the list of allowed return addresses.
2. Set the environment, apply migration 022, and only then deploy. Keep the founder gate set for the first run.
3. **Without an email, an owner gets no email notices**, and recovery codes are the only way back if Atum is lost. Adding an address later
   is not built.
4. The sign-up allowance is given once per Atum identity. Somebody with a separate email account can get it twice.
5. A conflicting lifecycle event answers 503, as the SDK does, so Atum retries it until it gives up.

## Independent review of PR 16 at 2b59b4c

The original signup accepted a matching account link from another attempt and ignored the epoch in the SDK
receipt. Migration 022 now binds the pending claim to both the receipt and the signed event, and checks both
again while activating a session. A lost receipt is resolved through the SDK's committed status. Newer links
retire superseded Atum sessions even when an unlink arrives late. Recovery and ordinary sessions survive.

The migration can be reapplied directly, including after a partial run. The migration runner still checks
recorded checksums. Use this revision for the first deployment of 022. The fixed definer search path matches
the existing schema gate and 022 rejects runtime CREATE access on public.

The preview refuses unauthenticated clears and unsupported HTTP methods. The webhook requires current
credentials during rotation. The sign-in page exposes recovery while Atum login is enabled and accepts the
verified account summary when an unlinked recovery session cannot repeat signup.

Local verification with Node 22, LC_ALL=en_US.UTF-8 and MIRASA_REQUIRE_PG17=1 ran
`npm test -- --maxWorkers=2 --minWorkers=1 tests/atum-id.test.ts tests/e1-property-split.test.ts`.
All 63 passed on PostgreSQL 17, including both conflict directions, out-of-order events, a non-email
founder in pilot mode, and direct SQL reruns. `node contracts/validate.mjs` from the repository root passed
73 checks. The Atum service was simulated. Live sign-in and deployment remain with the coordinator.
