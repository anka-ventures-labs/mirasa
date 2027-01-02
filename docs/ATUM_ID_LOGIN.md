# Atum: connected accounts and "Continue with Atum"

Two things share one link between a Mirasa account and an Atum account:

- **Integration.** Mirasa asks Atum for a claim (`atum.claims/2`, or `/1` to reconnect) and Atum confirms or removes
  the link with a signed event (`atum.app-lifecycle/2`).
- **Sign-in.** `atum.id/1`, OpenID Connect with a signed client, PKCE and a per-app subject.

Status: built, **off**. Nothing shows until the environment is complete, and while the founder gate is set only
browsers that opened the preview link see it. Registration: app `023b282d-bb95-499b-8fac-ff041edb9c61`, slug `mirasa`,
client `mirasa-web`, redirect `https://mirasa.atumplatform.com/auth/atum/callback`, events to
`https://mirasa.atumplatform.com/api/atum/link-events`, claim return address `https://mirasa.atumplatform.com/account`.

## The rule

**Only a signed event links an account, and a sign-in needs that link at the epoch Atum names.** An ID token or a
"complete" receipt alone never opens a session.

## What a person sees

| Situation | What happens |
|---|---|
| Atum already connected | `/signin` → Atum → signed in |
| First time, logged out | One question: "Bạn đã dùng Mirasa chưa?" |
| … "Đã có tài khoản Mirasa" | Normal sign-in by email or Google, then connected without another tap |
| … "Tạo tài khoản Mirasa mới" | New account, then the normal sign-up completion, which records the consent shown beside the button |
| Signed in, `/account` | "Kết nối tài khoản Atum" → Atum → "Đã liên kết" |
| Either side connected elsewhere | Refused. The old link stays |
| Disconnected at Atum | Told so. After a normal sign-in, one confirmation on Atum's own page connects again |
| Account made with Atum, now disconnected | A recovery code from `/account`. This account has no email |

In an in-app browser the button is hidden, like Google.

## Where it is

| Path | Role |
|---|---|
| `app/database/migrations/022_atum_id_and_lifecycle.sql` | Seven tables and every decision |
| `app/src/lib/atum/config.ts` | Environment, founder gate, invited-only pilot |
| `app/src/lib/atum/flow.ts` | The routes under `/auth/atum/*` |
| `app/src/lib/atum/{claims,lifecycle}.ts` | Ask for a claim; receive signed events |
| `app/src/lib/atum/session.ts` | Better Auth plugin: opens a session, has no URL |
| `app/src/lib/atum/{store,seal,http,step}.ts` | SQL calls, encryption, cookies, the answers to the browser |
| `app/src/components/account/{AtumContinue,AtumAccountCard}.tsx` | `/signin/atum` and the card on `/account` |
| `app/tests/atum-id.test.ts` | The gate, on PostgreSQL 17 with a fake Atum |

`@anka-ventures/expert-atum-id` does the OpenID Connect work and throws in a browser bundle. Client components import
types only from `lib/atum`; a test holds that.

## Flow

1. `POST /auth/atum/start` `{intent: login|link, next, locale}` returns the address on Atum. State, nonce and PKCE
   verifier are stored encrypted for ten minutes and tied to this browser (`__Host-atum-id-rp`).
2. `GET /auth/atum/callback` spends the state once, checks the ID token and opens a *continuation*
   (`__Host-atum-id-flow`, ten minutes). It never signs anyone in.
3. `/signin/atum` posts to `status` and follows the answer. `decision` takes `existing`, `connect`, `create`, `cancel`.
   "Existing" moves the continuation to `__Host-atum-id-link`, and `/signin?atum_connect=1` comes back here.
4. `connect` and `create` ask for a claim, store it, and send it to Atum. For a bound claim, the link receipt and
   the signed redemption must agree on the claim, installation and epoch. Either can arrive first. After a lost
   receipt, `status` asks Atum for the committed result. An open or unknown result keeps the browser waiting.
5. To sign in, a Better Auth session is created and `atum_id_activate` records its lineage under the link's lock. The
   cookie leaves the server only after that.

Atum's access token lasts five minutes. If signing in took longer, the browser goes through Atum once more by itself.

## Database access

No runtime role has any privilege on the tables. `mirasa_auth` runs the functions; `mirasa_app` and `mirasa_ops` run
none. The migration fails if that is not so. Raw claim tokens, access tokens and recovery codes are never stored in
the clear.

`ba_user.email` is required by Better Auth, so an account made with Atum has `atum+<hash>@identity.invalid` there.
`accounts.email` stays empty, no code is ever sent to it, and it is not listed as an identity. Such an owner gets **no
email notices** until an email can be added (not built).

Removing a link deletes only sessions with lineage `atum-id/1`. A replacement installation or newer epoch retires
the old Atum sessions even if the previous disconnect arrives late. Email, Google and recovery-code sessions stay.
Recovery is available directly on the sign-in card when enabled, including when the owner cannot reach Atum.

An Atum person gets the signup allowance once, also across installations. Somebody who already earned it by email and
then creates a second account with Atum gets it again; the two identities cannot be compared.

## Turning it on

1. Register the app at Atum with the values above, including the claim return address.
2. Apply migration 022 before the new code: the sign-up completion of the new code calls it for Atum accounts only.
3. Set the variables of `app/.env.example`. `ATUM_ID_APP_ID` = `ATUM_APP_ID`, `ATUM_ID_APPROVED_VERSION` =
   `ATUM_APP_VERSION_ID`, `ATUM_LIFECYCLE_AUDIENCE` = `APP_ORIGIN`. One mismatch keeps everything off.
4. Set `ATUM_ID_FOUNDER_GATE_TOKEN` (`openssl rand -hex 32`) **before** `ATUM_ID_LOGIN_ENABLED=true`.
5. Open `/auth/atum/preview?token=<it>` once. The cookie lasts a day. In that browser, `?clear=1` removes it. The link is a secret.
   Access logs keep it, so change the token if it leaked.
6. Check `GET /auth/atum/start`: everyone else must get `{"enabled":false,"signupEnabled":false,"recoveryOnly":false}`.

With `MIRASA_PILOT_OWNER_ONLY=1`, Atum works for pilot-owner emails and for whoever passed the founder gate. Without
the gate nobody can create an account with Atum.

If Atum is down: `ATUM_ID_LOGIN_ENABLED=false` and `ATUM_ID_RECOVERY_ONLY_ENABLED=true` leave only recovery codes.
Links and events are unaffected.

## When something is wrong

| Sign | Meaning |
|---|---|
| Webhook 503 `lifecycle_unconfigured` | A key, token or address is missing |
| Webhook 503 `lifecycle_apply_failed` | Conflict or database error, named in the log: `atum_claim_unknown`, `account_already_linked`, `atum_event_collision`. Atum retries, then gives up |
| Webhook 401 or 403 | Wrong bearer or signature; wrong app, version or audience |
| People stop at "Kết nối đang chậm" | The event is not arriving. Look at Atum's delivery log |

After a new app version at Atum, put the old version ID in `ATUM_LIFECYCLE_PRIOR_APP_VERSION_IDS`, or disconnects of
people who linked earlier are refused.
