# Mirasa — App Architecture Plan

**Web app · embedded walkthrough agent (Mira) · broker intake loop · credits and referral · manual Astra concierge**

| | |
|---|---|
| Date | 2026-12-21 |
| Status | Pre-build design. Nothing in this document has been built or run. |
| Branch | `t3/mirasa-app-architecture` (from `feat/spatial-reconstruction`, Mirasa `6abbf9e`) |
| Scope of this change | This file only. No code, no `aaa/`, `foundation/`, `pipeline/`, `web/` or `tests/` edits. |
| Next step | Freeze A0/A2 contracts and copy, then build the staged pilot in §8. |

---

## 0. Reading guide

### 0.1 What was inspected

Every `file:line` below was read at these revisions. Paths are relative to the named repository.

| Short name | Path | HEAD |
|---|---|---|
| **Mirasa** | this worktree | `6abbf9e` |
| **SDK** | `/Users/nmmacmini/projects/expert-app-sdk` | `4c36069` |
| **Nobitax** | `/Users/nmmacmini/.t3/projects/notax` | `420e924` |
| **reso-tools** | `github.com/RESOStandards/reso-tools` (read through the GitHub API) | `0c8af5b` |
| **transport** | `github.com/RESOStandards/transport` | `6c94f12` |
| **mlsgrid-sync** | `github.com/piotrsenkow/mlsgrid-sync` | `73ddbc2` |

### 0.2 Owner decisions (locked, 2026-12-21)

| # | Decision | Where it lands |
|---|---|---|
| OD-1 | **No Vercel, no Supabase.** Day 1 is self-hosted on the ASUS box (`anka-asus-ci`): Next.js standalone, local Postgres, existing MinIO via the AWS S3 client for closed beta, Cloudflare Tunnel. Future target is AWS + Cloudflare, reached by configuration only. | §2.3–2.5 |
| OD-2 | **Zalo verification is waived for Day 1.** A verified email or Google account is the verified identity. Zalo linking stays as a `VerificationProvider` seam for Phase 2. | §3.3, §3.6 |
| OD-3 | **Referral rule Day 1:** signing up with a referral code counts. One free tour credit on verified signup, plus one per referred verified signup. Basic anti-abuse only: unique verified account, self-referral block, rate limits, atomic ledger. | §3.2–3.3, §6 |
| OD-4 | **Chat quota:** every account gets 10 free messages with Mira, held in an atomic message entitlement ledger. Anonymous visitors get value without an unauthenticated token drain. | §4.8, §3.2 |
| OD-5 | **LC2 chat path is required**, as in Nobitax, on `@anka-ventures/expert-runtime`: writer, localizer, bounded verification and repair, with model facts kept apart from UI cards and tour commands. | §5.1–5.3 |
| OD-6 | **ZR3-1615 terms:** rent 15,000,000 VND per month; one month deposit; three months paid in advance; taxes and fees not included, renter deals directly with building management. | §4.9 |
| OD-7 | **Unknown-information rule for every listing:** Mira separates confirmed facts from everything else, never guesses, records each unanswered question, and sends it to the listing owner. Atum first by design, email (Resend or SMTP) now. The owner's reply notifies the asker and can become a confirmed fact. | §5.3, §3.4 |
| OD-8 | **Standards-based listing data model.** RESO Data Dictionary 2.0 semantics in typed Postgres columns, Vietnam portal extensions, explicit confirmed / excluded / unknown fact states with provenance, a versioned JSONB dossier (`mirasa.listing/1`) validated by Zod, and Schema.org JSON-LD plus Open Graph generated from it. | §1.5, §3.4 |
| — | Use permissive application dependencies. The owner allows existing MinIO and optional PostGIS as hosted services for closed beta. Revisit licensing before public launch or AWS cutover. Reconstruction remains manual in the owner’s Astra session, with no paid inference. | §1.6, §7 |

Two consequences of these decisions are worth stating once, plainly:

- **OD-3 trades abuse resistance for a simpler funnel.** An email address costs nothing, so a determined person can mint referees. The scarce resource is the owner's reconstruction time, so §6 bounds the damage structurally (per-referrer cap with review, one active job per account, operator acceptance before any work) and §3.6 keeps the switch to a Zalo-qualified reward a configuration change.
- **Closed beta first.** Use the existing MinIO server on ASUS. Restrict the pilot to invited testers, including the listing, tour and share previews. Use the private HTTPS tailnet path for beta if available to testers, otherwise gate app access at ingress and serve protected media through an equally restricted route. Keep the public-shaped URL and anonymous Tier 0 within that boundary. Never rely on an obscure slug or noindex for access control.

### 0.3 Day 1 versus later

| Capability | Day 1 | Later |
|---|---|---|
| Hosting | ASUS + Cloudflare Tunnel | AWS (RDS, ECS or EC2) + Cloudflare R2 and CDN |
| Identity | better-auth: email OTP and Google | + Zalo linking (`VerificationProvider`) |
| Referral qualifier | Verified signup | Optionally Zalo-verified signup |
| Chat for visitors | Deterministic answers from confirmed facts, zero model tokens | Optional small anonymous model allowance (flag, default 0) |
| Chat for accounts | LC2, 10 messages | Paid top-ups through `expert-commerce` and PayOS |
| Owner notification | Email | Atum Bot card, then Zalo |
| Fulfilment | Owner runs Astra by hand; `mirasa-ops` CLI | Same contract, more operators |

### 0.4 Assumptions made to avoid stalling

1. **Hostnames.** `mirasa.atumplatform.com` for the app and `mirasa-tours.atumplatform.com` for tour bundles, following Nobitax's `nobitax.atumplatform.com` on the existing tunnel (Nobitax `docs/SESSION_LOG.md:96-97`). Single-level subdomains because Cloudflare's universal certificate covers only one level. A dedicated domain is recommended before broker launch (§9 D-2).
2. **LC2 model routes** default to the ones Nobitax ships (`src/lib/nobi/lc2-pipeline.ts:26-28`) through OpenRouter. They are environment values, not code.
3. **`AGENTS.md`'s "no paid inference API" rule governs reconstruction.** LC2 chat is a separate, budgeted inference path that OD-5 requires. The two never share a code path.
4. **Vietnamese first, English second.** All user-facing strings in this plan are placeholders. Gemini 4 Neon authors and locks the copy before any builder uses it (Playbook copy rule).

---

## 1. Adopt-and-reuse inventory

**Adopt** = depend on it unchanged. **Graft** = copy specific code with attribution. **Pattern** = re-implement the design on our ports. **Reject** = not used.

### 1.1 Expert App SDK (Apache-2.0)

Pin only packages used in the slice as reviewed tarballs under `app/vendor/sdk/` with a `SHA256SUMS` file, exactly as Nobitax does (`package.json` dependencies, `vendor/sdk/SHA256SUMS`). `expert-zalo` is not in Nobitax's vendor set; pack it from SDK `4c36069` when Phase 2 needs it.

| Package | Version | Seam used (SDK `file:line`) | What the host must still supply |
|---|---|---|---|
| `@anka-ventures/expert-runtime` | 0.1.2 | `createExpertRuntime` `packages/runtime/src/runtime.ts:44`; `defineSkill` `:31`; one bounded repair `packages/runtime/src/types.ts:40-54`, `:84-90`; `OrdinaryPrivateScope` `:7-12`; OpenRouter request, accounting and cost helpers `packages/runtime/src/openrouter.ts:113`, `:154`, `:188`, `:214`; `renderAppNavigationPrompt` `packages/runtime/src/app-navigation.ts:46` | Text only: the tool loop lives in our writer. Deltas are emitted before verification, so the host never forwards them (§5.1). |
| `@anka-ventures/expert-react` | 0.1.3 | `createExpertChatController` `packages/react/src/controller.ts:70`; `ExpertChat` `packages/react/src/ExpertChat.tsx:221`; opaque `host` message parts `packages/react/src/types.ts:29-34`; `renderMessagePart` `:122-126`; `ExpertInlineActions` `packages/react/src/inline-actions.tsx:40`; `ExpertNudgeBar` `packages/react/src/nudges.tsx:189`; `ExpertMissionControl` `packages/react/src/mission-control.tsx:173` | Headless. Fact cards, photo strips, the lead form and tour commands are our `host` part renderers. |
| `@anka-ventures/expert-commerce` | 0.1.2 | `runCommerceOperation` `packages/commerce/src/coordinator.ts:22`; `CommerceHost` `packages/commerce/src/types.ts:101-125`; claim outcomes `:19-32`; `deriveReferralCode` `packages/commerce/src/referrals.ts:91`; `normalizeReferralCode` `:83`; `buildReferralInviteLink` `:108`; `buildReferralSummary` `:117` (message-specific, skip) | No ledger, no pricing. **`claimReferral` (`referrals.ts:147-215`) is not used**: it records attribution and grants in two separate host calls (`:182-199`), which is the two-write shape §3.3 removes. |
| `@anka-ventures/expert-workflows` | 0.1.0 | `runDurableArtifactWorkflow` `packages/workflows/src/workflow.ts:57`; `WorkflowLeasePort` `packages/workflows/src/types.ts:81`; `WorkflowStorePort` `:169`; fixed stages `:3` | No queue or persistence. One path: prepare → interpret → render → publish. Defer this package for manual jobs (§7.3). |
| `@anka-ventures/expert-console` | 0.1.1 | `authorizeConsoleRequest` `packages/console/src/auth.ts:55`; `MissionControlPayload` `packages/console/src/types.ts:223`; `AttentionItem` `:73-82`; `computePnlReport` `packages/console/src/pnl.ts:65`; `createSharedSnapshotCache` `packages/console/src/snapshot.ts:11` | Capabilities are view-only (`types.ts:3-10`). Queue mutations are host-defined and reach the database only through the ops API (§7). |
| `@anka-ventures/expert-consent` | 0.1.0 | `definePurposes` `packages/consent/src/index.ts:29`; `digestNotice` `:61`; `recordConsent` `:188`; `requireConsent` `:345` | `ConsentScope` needs an account (`:6-8`). An anonymous lead stores the same notice version and digest on its own row. |
| `@anka-ventures/expert-atum` | 0.1.0 | `createAtumPrivateTurnRoute` `packages/atum/src/route.ts:65`; `createAtumBotClient` from `@anka-ventures/expert-atum/bot-api` `packages/atum/src/bot-api.ts:97` | Phase 3. Day 1 only keeps the scope shape and the completion-only execution compatible. |
| `@anka-ventures/expert-memory` | 0.1.0 | `createLocalMemory` `packages/memory/src/local.ts:183` | Deferred. Committed turns are the future extraction source. |
| `@anka-ventures/expert-zalo` | 0.1.0 | `deliverZaloReply` `packages/zalo/src/delivery.ts:87`; `ZaloTransport` `packages/zalo/src/types.ts:77-79` | **Delivery only.** It contains no verification or binding logic; Phase 2 adds it. |

### 1.2 Nobitax (first-party; the newest reference app)

| # | Source (Nobitax `file:line`) | Decision | Mirasa seam | What changes |
|---|---|---|---|---|
| N1 | `src/lib/auth/better-auth.ts:139-241` (better-auth 1.7.31, MIT; `ba_*` model mapping `:179-223`; Google linking `:212-215`; database rate limits `:224-240`; Cloudflare client IP `:144-149`) and `database/migrations/009_public_auth_and_rate_limits.sql:6-66` | Graft | `app/src/lib/auth/better-auth.ts`, migration `002_auth.sql` | Email and password is replaced by the `emailOTP` plugin. The `captcha` plugin adds Turnstile. Both ship in the installed package (`node_modules/better-auth/dist/plugins/`). |
| N2 | `src/lib/auth/account-bridge.ts:31-47` | Pattern | `ensureAccountForAuthUser` | The bridge calls one SQL function that verifies, grants and attributes in a single transaction (§3.3). |
| N3 | `src/lib/nobi/lc2-pipeline.ts:802` (Stage A writer, four-round tool loop at `:861`), `:969` (Stage B localizer), `:1044` (repair writer), `:111-127` (zero-retention request, no provider fallback, temperature 0.1), `:34-45` (byte-stable prefix) | Pattern | `app/src/lib/mira/lc2/` | Claim tokens become fact tokens. Tool results are split into model facts and host effects (§5.2). |
| N4 | `src/lib/turn/executor.ts:238-267` (runtime skill with one repair), `:769-956` (private Stage A and B), `:989-1020` (honest no-charge fallback), `:1030` (single commit), `:1341` (`createCompletionOnlyExecution`), `:63-64` (one deadline) | Pattern | `app/src/lib/turn/executor.ts` | Same shape, shorter deadline, two skills. |
| N5 | `src/lib/turn/gate.ts:71` (`verifyDraftPrivately`), `:144` (`verifyTurnOutput`), `:232` (English check), `:272` (fallback copy), `:303` (`scrubTurnPii`) | Pattern | `app/src/lib/turn/gate.ts` | Rules are real-estate rules (§5.3). |
| N6 | `database/migrations/006_sol_r2_hardening.sql:190-204` (grant-once index, reservations) and `src/lib/commerce/ledger.ts:371-530` | Pattern, **tightened** | `003_entitlements_referrals.sql` | Nobitax reads the balance and then inserts (`ledger.ts:391-417`) and selects before inserting a reservation (`:441-482`). Mirasa moves every step into one row-locked SQL function (§3.2). |
| N7 | Nobitax 006 workflow tables | Skip | §7.3 | The existing job and event rows cover manual work. |
| N8 | `database/migrations/007_console_llm_usage_and_referrals.sql:4-23` (`llm_usage_events`), `:25-41` (referral tables); `src/app/api/cron/llm-spend-watchdog/route.ts:19-78` | Graft | `001_core.sql`, `003_…sql` | The budget is enforced before each model call, not only reported afterwards (§4.8). |
| N9 | `src/lib/storage/adapter.ts:21-50` | Pattern only | `app/src/lib/storage/` | Use AWS SDK presigning directly. Skip the buffered vault and custom token code. |
| N10 | `scripts/migrate.mjs` (advisory lock, per-file SHA-256) | Graft | `app/scripts/migrate.mjs` | — |
| N11 | `infra/asus/` (`bootstrap-pg17.sh`, `deploy-prod.sh`, `cloudflare-tunnel.md`, `cloudflared-nobitax-ingress.yml.example`, `backup-nobitax.sh`, `install-systemd-and-crons.sh`, `healthcheck.sh`) | Graft | `infra/asus/` in Mirasa | New service directory and ports (§2.3). |
| N12 | `docs/reviews/ASTRA_PLAN_REVIEW_R1.md:33-41` (verify privately, expose only the committed answer), `:43-49` (typed claims), `:143-158` (fewer tools, stable prefix); `docs/reviews/ASTRA_TAX_AGENCY_AUDIT_R1.md:25` (tool results leaked cards into the model loop), `:26` (surfaces shared history and replay identity), `:32` (the offline path invented values) | Lessons | §5.1–5.3 invariants | Applied from the first commit rather than after an audit. |

### 1.3 Lessons from an earlier chat product (first-party)

| # | Rule | How Mirasa keeps it | When |
|---|---|---|---|
| M1 | Attribution is one transaction. | One SQL function, one transaction (§3.3). | Day 1 |
| M2 | Never store a counter that can be derived. | Counts are `COUNT(*)` over attributions; credits come from the ledger. | Day 1 |
| M3 | A first referrer is final. | `referee_account_id` is the primary key; insert-or-nothing. | Day 1 |
| M4 | A bonus belongs to a state change, never to an event. | Grants fire only inside the transition that earns them, keyed by the account (§3.2 idempotency keys). | Day 1 |
| M5 | Grants are idempotent by key. | `UNIQUE (unit, idempotency_key)` on the ledger. | Day 1 |
| M6 | Rate limits are atomic fixed windows keyed by an opaque HMAC, never a raw identifier. | `rate_limit_hit()` (§3.1). | Day 1 |
| M7 | First touch is captured once in an HttpOnly cookie and claimed atomically after the account exists. | `__Host-mirasa_ft` cookie, written once, consumed by the signup function. | Day 1 |
| M8 | Channel binding starts on the web: the session mints a short code, the user sends it, one locked function claims it and refuses every collision. | Behind `VerificationProvider` (§3.6). | Phase 2 |
| M9 | Eligibility is decided where the claim is made. | The claim function decides "first verification" under its own lock and grants in the same transaction. | Phase 2 |
| M10 | Locks fail closed. | A read error counts as locked. | Phase 2 |
| M11 | A missing secret stops the server. | Startup error in production. | Phase 2 |
| M12 | An external identity is used once, for good. | A permanent identity row; rebinding to another account is refused. | Phase 2 |
| M13 | Bridge messages carry an HMAC over `timestamp.rawBody` with a five-minute replay window. | Same scheme. | Phase 2 |
| M14 | A tool-using writer, then a second stage for tone, with checks after it. | The Nobitax form of LC2, because its checks enforce rather than observe (N3–N5). | Day 1 |

An unofficial Zalo client is a terms-of-service risk. The owner must accept it explicitly, or choose an official route, before Phase 2 (D-11).

### 1.4 Mirasa contracts consumed unchanged

| Contract | Source | Used by the app as |
|---|---|---|
| Intake fields and steps | `pipeline/intake.py:7` (`address`, `building`, `floor`, `unit`), `:8-12` (media types), `:28-41` (conflicts and step), `:48-50` (plan query), `:54-55` (assets to request) | The shape of `listing.json` and the intake state machine (§5.4–5.5). |
| Privacy rule for plan search | `AGENTS.md:8`; `pipeline/test_intake.py:31` | The exact unit never enters a model prompt or a search query (§5.4). |
| HUD bridge | `docs/HUD.md:18-28`; `web/godot-controls.js:5`, `:46-54`, `:76-81`, `:151-176`; `aaa/main.gd:83-107` | The base of `mirasa.tour/1` (§4). |
| Tour spec | `unit.views`, `unit.photos` (`docs/HUD.md:20`, `:30-34`); photo `src` carries the file's SHA-256 (`aaa/photos.py:31-32`, enforced at export `aaa/export_web.py:94-105`) | View and photo identifiers for Mira's commands. |
| Web export | `aaa/export_web.py:63-64` (no extensions, no threads), `:67-69` (adaptive canvas, focus on start, no PWA), `:74-92` (HUD inlined into the shell) | Delivery headers and embedding rules (§2.6). |
| Plan provenance | `data/zr3.trace.json` → `trace.source`, `stack`, `area_m2`, `identity_confirmed`; `AGENTS.md:8` | The verified or estimated plan badge. |

### 1.5 Real-estate data standards

The listing schema follows published standards instead of inventing field names (OD-8).

| Source | Licence | Decision | What is used | Evidence |
|---|---|---|---|---|
| **RESO Data Dictionary 2.0** (`Property`, `Media`, `Member`) | RESO EULA (a standard, not a library) | Adopt the **semantics** | Field names, types and lookup values for the hot columns in §3.4.1–3.4.2 | Reference metadata `reso-common/reference-metadata/dd-2.0.json` in `RESOStandards/reso-tools`: 1,745 fields and 3,683 lookup values. Every RESO name in §3.4.2 was checked against it. It also showed what DD 2.0 lacks: no currency field and no security-deposit field on `Property`, which is why those are extensions. |
| **RESO Common Format** | RESO EULA | Pattern, later | The export shape `{ "@reso.context": "urn:reso:metadata:2.0:resource:property", "value": [...] }` | `RESOStandards/transport`, `proposals/reso-common-format.md` (context URN and single- and multi-valued payloads) |
| **`RESOStandards/reso-tools`** | RESO EULA | Reference, not vendored | Reference metadata for checking names; its certification tooling becomes relevant only if Mirasa ever serves a RESO Web API | `reso-common/`, `reso-certification/` |
| **`piotrsenkow/mlsgrid-sync`** | Apache-2.0 | Pattern | Its Postgres contract: `snake_case` renderings of RESO names, whole-unit `numeric` money, typed core columns beside a JSONB record, a guaranteed index set, a versioned schema contract | `docs/schema-contract.md:16`, `:19`, `:20`, `:22`, `:241`. It is a Go replication service for MLS Grid feeds; no code is taken. |
| **Schema.org** (`RealEstateListing`, `Apartment`, `Offer`, `PriceSpecification`) with GoodRelations business functions and UN/CEFACT unit codes | CC BY-SA 3.0 vocabulary; using the terms carries no obligation | Adopt | The JSON-LD projection in §3.4.8 | — |
| **`zod-to-json-schema`** | Verify pin | Adopt | Generates `contracts/mirasa.listing-1.schema.json` from the Zod schema | — |

Two licence notes. The RESO repositories are published under the RESO end-user licence, not an open-source licence, so nothing from them is copied into this repo; Mirasa mirrors the public dictionary's names and keeps its own mapping table (§9 D-13). PostGIS, which the future geo filtering might suggest, is GPL-2.0-or-later and is not used (§3.4.1, §9 D-12).

### 1.6 Third-party OSS

| Library | Licence | Role |
|---|---|---|
| Next.js 15, React 19 | MIT | Web app, `output: "standalone"` |
| better-auth 1.7.x | MIT | Sessions, email OTP, Google, Turnstile captcha plugin |
| `pg` 8.x | MIT | Postgres client, raw SQL migrations |
| PostgreSQL 17 | PostgreSQL Licence | Database (run as a service) |
| zod 3.x | MIT | Tool and API input validation |
| Tailwind CSS 4 | MIT | Styling |
| `resend` 6.x | MIT | Email (OTP and owner notifications); `nodemailer` (verify pinned licence before enabling SMTP) as the SMTP driver |
| `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` | Apache-2.0 | One client for ASUS MinIO now, R2 or S3 later |
| `@uppy/core`, `@uppy/aws-s3` | MIT | Resumable multipart upload, headless (no Dashboard UI) |
| Caddy 2 | Apache-2.0 | Local reverse proxy and static tour server on the ASUS box |
| cloudflared | Apache-2.0 | Tunnel |
| Mac ImageIO | Native OS facility | Photo derivatives, **on the operator Mac only** |
| AVFoundation | Native OS facility | Video derivative and metadata strip, operator Mac only, H.264 hardware encoder. Do not import the pipeline’s CLI dependencies into the app. |
| Playwright | Apache-2.0 | Tests, already used by `aaa/godot-web-test.mjs` |
| Godot 4.7.2 Web template | MIT | Tour engine (`aaa/DATA.md`) |
| `disposable-email-domains` list | CC0 | Signup blocklist |
| Adobe S3Mock | Apache-2.0 | CI emulator for the S3 driver contract tests |

Closed beta uses the existing MinIO service. Rejected: `claimReferral` from the SDK (two writes); Supabase and Vercel (OD-1); Documenso and similar (AGPL, already recorded in `docs/OSS_FOUNDATION_RESEARCH.md:132`). Cloudflare Turnstile is a free service, not a library.

### 1.7 The custom gap

Everything not listed here is reuse.

1. **Entitlement ledger and signup function** in SQL: two units, one lifecycle, one drift check (§3.2–3.3).
2. **Listing data model glue**: the field registry, the fact-state writer `listing_fact_set`, the `mirasa.listing/1` dossier builder and its JSON-LD and Open Graph projection (§3.4). The field names themselves are RESO's.
3. **Mira's verification gate and fact-token renderer** for property facts, plus the deterministic answerer (§5.2–5.3).
4. **Unanswered-question capture and owner reply** (§5.3.4).
5. **`mirasa.tour/1` bridge**: a small extension of three HUD files and a host component (§4).
6. **Intake state machine, upload endpoints and the `mirasa.intake/1` bundle** (§5.4–5.5).
7. **`mirasa-ops` CLI and ops API**, including the media sanitiser (§7).
8. **Host adapters** for chat delivery, consent storage and notifications.

**What is the native or existing equivalent, why isn't this using it, and what custom code/tables here can be deleted or simplified?** Use Better Auth's OTP and sessions, the SDK's runtime, React controller and consent checks, Uppy multipart hooks, PG row locks and the existing job events. Delete the parallel workflow tables, manual lease runner, separate commerce coordinator for free credits and second frozen-manifest store. The SDK has no cross-request ledger or human queue. Keep just the SQL transitions below. Start console with authorized attention items only (§7.4). Defer memory, Atum, Zalo and payments. Pin the actual tarball exports in a typecheck. Use native Mac derivatives. Review service licences and audited dependency/asset inventory before public launch or AWS migration.

---

## 2. System topology, repo layout, hosting and storage

### 2.1 Topology (Day 1)

```
 Visitor / broker browser
        │  HTTPS
 Cloudflare edge ── DNS, TLS, WAF rate rules, cache, Turnstile
        │  Cloudflare Tunnel (outbound from the ASUS box; no inbound ports)
 ┌──────┴──────────────── ASUS  anka-asus-ci ────────────────────────────┐
 │ cloudflared ─► Caddy 127.0.0.1:3200                                    │
 │    ├─ mirasa.atumplatform.com        ─► Next.js standalone :3210      │
 │    └─ mirasa-tours.atumplatform.com  ─► Next → published MinIO objects (GET/HEAD)
 │    └─ mirasa-uploads.atumplatform.com ─► signed UploadPart PUT + OPTIONS
 │ Next.js ─► Postgres 17  127.0.0.1:55434                                │
 │         ─► MinIO S3 API (dedicated scoped buckets)
 │         ─► OpenRouter (LC2) · Resend · Turnstile siteverify            │
 │ Caddy on the tailnet address :8846 ─► Next.js /api/ops/*               │
 │         (never listed in the tunnel ingress)                           │
 └───────────────────────────────────────────────────────────────────────┘
        ▲  Tailscale only
 Operator Mac ── mirasa-ops CLI ── Astra session, pipeline/, aaa/ export,
                                    media sanitiser
```

Ports are proposals chosen to avoid the ones already in use on the host (Nobitax Postgres `:55433` and web `:3100`, Moon Postgres `:55432`, runner Postgres `:5432`, MinIO `:9000/:9001`; Nobitax `infra/asus/README.md:9-15`). Confirm they are free during bootstrap.

**Only the Next.js process talks to Postgres.** The CLI, the tour iframe and the browser never do.

### 2.2 Repo layout

```
mirasa/
├─ app/                         NEW  Next.js 15 app (the only database client)
│  ├─ next.config.ts            output: "standalone"; images.unoptimized: true
│  ├─ vendor/sdk/*.tgz          pinned SDK tarballs + SHA256SUMS
│  ├─ database/migrations/      001_core … 007_roles (raw SQL)
│  ├─ scripts/migrate.mjs
│  └─ src/
│     ├─ app/
│     │  ├─ p/[slug]/           public property page
│     │  ├─ create/  intake/[draftId]/      broker signup and intake
│     │  ├─ account/            credits, referral link, my listings, questions
│     │  ├─ console/            operator mission control (read-only)
│     │  └─ api/  auth/[...all] · mira/turn · mira/quick · leads · questions
│     │           uploads/* · ops/* · cron/* · health
│     ├─ lib/  auth db ledger referrals verification storage turn mira
│     │        listings leads questions notify mail ratelimit ops consent console
│     └─ components/  listing tour mira intake
├─ contracts/                   NEW  language-neutral JSON Schemas + fixtures
│  ├─ mirasa.intake-1.schema.json        intake bundle (§5.5)
│  ├─ mirasa.listing-1.schema.json       listing dossier, generated from Zod (§3.4)
│  ├─ mirasa.tour-bundle-1.schema.json    published tour manifest (§7.4)
│  ├─ mirasa.tour-bridge-1.md             postMessage protocol (§4.3)
│  └─ fixtures/
├─ ops/mirasa-ops/              NEW  Node CLI; HTTPS to the ops API, no database access
├─ infra/asus/                  NEW  deploy, bootstrap, backup scripts (grafted from Nobitax)
└─ aaa/ foundation/ pipeline/ web/ tests/ data/     existing; not imported by app/
```

**Dependency rule.** `app/` imports nothing from `aaa/`, `foundation/`, `pipeline/` or `web/`, and they import nothing from `app/`. They meet only at `contracts/`. A lint rule (`no-restricted-imports`) and a CI grep enforce it. This is the seam that lets the reconstruction engine change, or a second product such as Wanderlust reuse the app shell, without either side knowing the other's internals (§8.6).

### 2.3 Day 1 hosting on the ASUS box

The host is small: two cores (i5-3317U) and 3.2 GiB of RAM, shared with Nobitax, Moon's database and a dormant CI runner (Nobitax `infra/asus/README.md:3`, `:9-15`). The design follows from that.

| Concern | Decision | Basis |
|---|---|---|
| Service layout | `~/services/mirasa/{.env.prod, app, pgdata, backups, logs, run, bin}`; systemd user units `mirasa-pg.service`, `mirasa-web.service`, `mirasa-caddy.service` | Nobitax layout, same README |
| Postgres | Own PG17 cluster on `127.0.0.1:55434`; `shared_buffers` 96 MB, `max_connections` 30; app pool of 8 | `infra/asus/bootstrap-pg17.sh` |
| Build | Build and smoke the standalone artifact on matching Linux x64 + Node off-box, include `.next/static` and `public`. Inspect traced dependencies and native binaries. | Unoptimized images alone cannot guarantee portability. |
| Derivatives | Photo and video processing stays on the Mac. | Keep CPU and memory off ASUS. |
| Public ingress | For tunnel ingress add app, tours and uploads hosts above catch-all. Keep admin endpoints private | `infra/asus/cloudflared-nobitax-ingress.yml.example` |
| Cron | systemd timers that POST to `/api/cron/*` with a secret read from the env file, never from argv | `infra/asus/install-systemd-and-crons.sh:6`, `:144` |
| Deploys | Manual script over Tailscale SSH: rsync, migrate, restart, health check. No self-hosted runner in product CI. | Global CI rule; `infra/asus/healthcheck.sh` |
| Backups | Nightly encrypted, versioned PG dump + immutable objects to independent off-box storage. Hold GC through copy, verify referenced keys/digests and retain recovery secrets separately. Restore roles, schema, data and objects in isolation, invalidate sessions, reconcile pending sends/uploads and replay takedowns before serving. | Test before first public traffic. |
| Disk guard | Uploads are refused when free space on the MinIO volume would fall below the measured safety floor (initially 20 GB) | New |

**Bootstrap gate.** Read current ports, free RAM/swap and disk on the shared box. Require persistent user services (linger), PG readiness before web, bounded restart/backoff and log rotation. Bind PG, Next and public Caddy ingress to loopback only. Reuse the existing supervised tunnel with exact host rules and a deny catch-all. Never copy Nobitax's LAN bindings. Set a measured Node heap/pool limit across roles, stream uploads without buffering, cap concurrency and test reboot, health, peak RSS and disk under concurrent uploads, chat and tour reads alongside neighbours. Refuse rollout on pressure. Separate runtime secrets from migration and backup credentials.

**Private routes.** Caddy on tailnet HTTPS only, trusted certificate and ACL, proxies ops with a private ingress secret. Local timers call loopback with a different cron secret. Public Caddy rejects private routes, strips internal and spoofed proxy headers, accepts client IP only from the trusted tunnel and overwrites upstream Host. Next independently requires the correct ingress secret plus scoped ops bearer for every ops handler, cron secret for cron. Reject ambiguous encoded paths and alternate rewrites. Never cache app API, cookie-bearing or private responses. Redact tokens, query strings, cookies, bodies and personal data from logs.

Known Day 1 limits, accepted for the guinea-pig phase: one machine, one uplink, no redundancy. A power or network loss at the box takes the site down. Edge caches cannot guarantee availability.

### 2.4 Hosting options considered

| Option | Monthly cost at pilot scale | Hard limits that matter here | Verdict |
|---|---|---|---|
| **ASUS + Cloudflare Tunnel** | ~0 | Single host, home uplink, 3.2 GiB RAM; Cloudflare caps a proxied request body at 100 MB on Free and Pro | **Day 1 (OD-1)** |
| **AWS + Cloudflare** (RDS PG17, ECS or EC2, R2 or S3) | Roughly 30–60 USD small | None relevant | **Target**; cutover is §2.8 |
| Vercel + Neon or Supabase | 0–45 USD | Hobby plan is non-commercial; 4.5 MB function body; no long-lived uploads; Supabase free projects pause | Rejected (OD-1) |
| Fly.io or Render | 10–30 USD | A third vendor without an existing footprint here | Not needed |

### 2.5 One S3 client, no local multipart implementation

Use `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` against the existing ASUS MinIO API. Configure endpoint, region, path style, credentials and buckets. Separate least-privilege Mirasa buckets from all existing data. No root credentials, public listing, anonymous writes or console ingress. Keep private originals, publish staging and approved derivatives isolated. Use opaque server-generated keys only. Store keys and digests in PG, derive URLs from configuration.

```
private/drafts/<draftId>/<assetId>.<ext>
private/staging/<publicationId>/…
public/tours/<listingId>/<bundleSha>/godot/{index.html,index.js,index.wasm,index.pck,blueprint.png,…}
public/tours/<listingId>/<bundleSha>/godot/photos/<sha256>.jpg
public/tours/<listingId>/<bundleSha>/video/walkthrough-720p.mp4
public/tours/<listingId>/<bundleSha>/{poster.jpg,og.jpg,bundle.json}
```

Use headless Uppy AWS S3 multipart hooks `createMultipartUpload`, `listParts`, `signPart`, `completeMultipartUpload` and `abortMultipartUpload`. Server performs control-plane calls. Browser sends 16 MiB parts directly to MinIO through a dedicated HTTPS proxy. Sign the actual browser-visible endpoint. Preserve Host, path, query and signed headers byte-for-byte. Limit proxy methods, bucket, prefix and body size. Allow CORS only for the app origin, expose ETag, omit cookies. Use a network boundary for closed beta compatible with credential-free iframe, preflight and presigned PUT. Never inject an interactive challenge on signed subrequests. CLI private downloads use short-lived GETs over a separately reachable private S3 endpoint. No signed URL logging.

**Upload limits** (per draft; environment-tunable defaults):

| Kind | Extensions (`pipeline/intake.py:8-12`) | Count | Per file | Check |
|---|---|---|---|---|
| Photos | `.jpeg .jpg .png .webp .heic .avif` | ≤ 40 | ≤ 25 MB | Extension and magic bytes of the first part |
| Videos | `.mov .mp4 .m4v .webm` | ≤ 2 | ≤ 800 MB | Same |
| Documents | `.pdf .dwg .dxf` | ≤ 5 | ≤ 30 MB | Same |
| Whole draft | | | ≤ 2 GB | Sum of declared sizes at `createMultipartUpload`, re-checked at complete |

Lock account and draft for admission. Check verified owner, mutable state, eligibility, counts and bytes including pending uploads, and serialize disk reservations across accounts in PG. Reserve planned outstanding bytes including staging and retries against measured free MinIO volume space and quota. Fail closed on stale/unavailable measurements. Cap parallel uploads. Bind each short-lived URL to one server-held upload ID, key, part number and exact length (signed Content-Length and ingress cap, test actual browser). Enforce 1…ceil(size/16 MiB), last-part length and exact declared size. Reauthorize every hook. Validate ListParts, ordered ETags and counts, complete server-side, verify HEAD, magic bytes and streaming full SHA-256 before accepting. Never trust a multipart ETag as a digest. Freeze completed keys and recheck draft state before attaching. Recover lost completion via object verification. Resume by upload ID and ListParts. Expire/abort abandoned uploads and orphan objects with lifecycle cleanup. Release reservations after cleanup.

Uploaded files are never executed, transcoded or rendered on the server. They are stored, hashed and handed to the operator.

### 2.6 Tour delivery

The Godot export is single-threaded (`aaa/export_web.py:63-64`), so it needs no cross-origin isolation headers and can be framed normally. The first load is about 61 MB (`aaa/README.md:95-98`).

| Rule | Detail |
|---|---|
| Separate, cookieless origin | Tours are served from `mirasa-tours.…`. Auth cookies are host-only on the app hostname, so the tour origin never receives them. |
| Versioned paths | Use content hashes. Browser revalidation required, bounded edge TTL only for approved bundle assets. Purge the full prefix on withdrawal (§7.2). |
| Correct types | `.wasm` → `application/wasm` (required for streaming compilation), `.pck` → `application/octet-stream`, `X-Content-Type-Options: nosniff` everywhere. |
| Compression | Use standard HTTP negotiation at the proxy, `Vary: Accept-Encoding` and identity fallback. No sidecar files required. |
| Framing | The tour shell sends `Content-Security-Policy: frame-ancestors https://mirasa.atumplatform.com`. The app allows the tours origin and Turnstile challenge origin in `frame-src`, permits the challenge script and blocks framing of itself. Allow Godot inline boot code via hashes and WASM on the isolated tour origin. No credentials, third-party scripts or broad cookie Domain. Set `referrerpolicy="no-referrer"` on frames. |
| Edge cache | Cache only eligible public assets. Bypass private paths, errors and `/hosts.json`. Test edge MIME, ranges, encoding variants and invalidation. |
| Video | One 720p fast-start H.264 derivative with metadata stripped, served with `Range` support. |
| Never auto-boot | The page shows a poster and the download size. The engine starts on an explicit tap (§4.2). |

Two delivery risks to settle before sending real traffic:

- **Cloudflare's terms for video on the CDN.** My reading is that the self-serve plans expect video and other large files to be served from R2 or Stream rather than through the proxy. Verify the current service-specific terms. If confirmed, move the `public/` prefix to R2 only with owner approval. Verify delivery terms before public pilot, keep Day 1 storage on ASUS and disable ineligible CDN delivery.
- **Sibling subdomains are same-site.** Other apps live under `atumplatform.com`. Session cookies are `Secure`, `HttpOnly`, `SameSite=Lax`, host-only with `__Host-` names and `Path=/`, every mutation checks `Origin`, and better-auth's `trustedOrigins` lists only the app origin. A dedicated domain removes the class of problem (§9 D-2).

### 2.7 Configuration

Use runtime server configuration, including origins passed to the client at request time. Document variables in `.env.example` and inject secrets per process.

| Group | Variables |
|---|---|
| Origins | `APP_ORIGIN`, `TOURS_ORIGIN`, `PUBLIC_ASSET_BASE_URL`, `OPS_BIND_ADDR`, `OPS_INGRESS_SECRET` |
| Database | `DATABASE_URL` (role `mirasa_app`), `OPS_DATABASE_URL` (role `mirasa_ops`), `AUTH_DATABASE_URL`, `MIGRATION_DATABASE_URL` (migration process only) |
| Auth | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, `IDENTITY_PEPPER`, `RATE_LIMIT_HMAC_SECRET` |
| Storage | `S3_ENDPOINT`, `S3_PRESIGN_ENDPOINT`, `S3_REGION`, `S3_FORCE_PATH_STYLE`, `S3_BUCKET_PRIVATE`, `S3_BUCKET_PUBLIC`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `MINIO_DATA_VOLUME` (ASUS only) |
| Mira | `OPENROUTER_API_KEY`, `MIRA_WRITER_MODEL`, `MIRA_LOCALIZER_MODEL`, `MIRA_REPAIR_MODEL`, `MIRA_DAILY_BUDGET_USD` (default 3), `MIRA_LISTING_DAILY_BUDGET_USD` (default 1, also per intake account) |
| Mail | `MAIL_DRIVER=resend\|smtp`, `RESEND_API_KEY`, `SMTP_URL`, `MAIL_FROM`, `OPERATOR_ALERT_EMAIL` |
| Cron | `CRON_SECRET`, `REQUEST_HMAC_SECRET` |

Credit amounts and referral caps are **not** environment values. They live in the `app_config` table, which only the migration role can write (§3.1), so the running app cannot raise its own grant sizes.

### 2.8 Cutover to AWS + Cloudflare

| Step | Action | Code change |
|---|---|---|
| 0 | Quiesce writes, uploads and workers. Drain or abort in-flight multipart sessions and expire links. Prepare roles, extensions, object policies and matching delivery headers. | None |
| 1 | `pg_dump` from the box, restore into RDS PostgreSQL 17, run `migrate.mjs` (no-op) | None |
| 2 | Copy the MinIO buckets to R2 or S3 buckets with the same keys | None |
| 3 | Switch all DB URLs and origin policies, set `S3_*` values and replace local disk guard with bucket quota, `PUBLIC_ASSET_BASE_URL`, `TOURS_ORIGIN` | None |
| 4 | Build a container from the same standalone output; run on ECS or EC2 | None (ship container recipe with A0) |
| 5 | Check manifests, restore integrity, cookies, framing and private routing before switching DNS and resuming one writer. After new writes, rollback requires a reverse sync under the same freeze | None |
| 6 | Move the ops API behind a private network path (Tailscale subnet router or VPN) | None |

Run the same contract against CI S3Mock and the isolated MinIO beta buckets before release. Exercise replacement endpoint signatures, CORS, checksums, range delivery and cleanup before cutover.

---

## 3. Database schema and state machines

PostgreSQL 17, raw SQL migrations, one file per concern. The sketches below are complete enough to implement; column lists for grafted tables are abbreviated where the source is cited.

### 3.1 Core, auth and roles

```sql
-- 001_core.sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE accounts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_user_id  text UNIQUE,                       -- ba_user.id
  role          text NOT NULL DEFAULT 'lister'  CHECK (role IN ('lister','operator','admin')),
  lister_kind   text CHECK (lister_kind IN ('owner','broker','agency')),
  display_name  text,
  email         citext,                            -- for notifications only
  locale        text NOT NULL DEFAULT 'vi'      CHECK (locale IN ('vi','en')),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','suspended')),
  verified_at   timestamptz,
  verified_via  text CHECK (verified_via IN ('email_otp','google')),
  grant_status  text CHECK (grant_status IN ('granted','duplicate_identity')),
  signup_ref_code text,                            -- immutable first touch, set by bridge
  signup_ip_hash bytea, signup_device_hash bytea,  -- HMAC, never raw
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- A verified identity is claimed once, forever. Rows are never deleted or reassigned.
CREATE TABLE identity_claims (
  kind        text  NOT NULL CHECK (kind IN ('email','zalo_uid','phone')),
  value_hash  bytea NOT NULL,                      -- HMAC-SHA256(IDENTITY_PEPPER, canonical value)
  account_id  uuid  NOT NULL REFERENCES accounts(id),
  claimed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, value_hash)
);

-- Grant sizes and caps. Writable only by the migration role.
CREATE TABLE app_config (key text PRIMARY KEY, value jsonb NOT NULL);
INSERT INTO app_config VALUES
  ('signup_tour_credits','1'), ('signup_chat_messages','10'),
  ('referral_tour_credits','1'), ('referral_qualifier','"verified_signup"'),
  ('referral_auto_grant_cap','5'), ('referral_daily_auto_cap','3');

-- Atomic fixed-window limiter
CREATE TABLE rate_limits (
  bucket text NOT NULL, key_hash bytea NOT NULL, window_start timestamptz NOT NULL,
  count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, key_hash, window_start)
);
-- rate_limit_hit(p_bucket, p_key_hash, p_limit, p_window) RETURNS boolean
--   INSERT … ON CONFLICT DO UPDATE SET count = count + 1 … RETURNING count <= p_limit

-- LLM accounting (graft of Nobitax 007:4-23) plus an enforceable daily budget
CREATE TABLE llm_usage_events (
  call_key text PRIMARY KEY, turn_id uuid NOT NULL, stage text NOT NULL,
  model text NOT NULL, day date NOT NULL, scope text NOT NULL,
  reserved_usd numeric(16,8) NOT NULL CHECK (reserved_usd > 0),
  cost_usd numeric(16,8) CHECK (cost_usd >= 0), tokens integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE llm_budget_days (
  day date NOT NULL, scope text NOT NULL,
  spent_usd numeric(16,8) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
  PRIMARY KEY (day, scope)
);
-- llm_budget_take: atomic preauthorization per physical call, §5.1.
-- No HTTP inside a database transaction.

CREATE TABLE audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor text NOT NULL, action text NOT NULL, subject_type text, subject_id text,
  request_id text UNIQUE, input_digest bytea, result_ref text,
  detail jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
```

`002_auth.sql` is the Nobitax `ba_user`, `ba_session`, `ba_account`, `ba_verification`, `ba_rate_limit` set (`009_public_auth_and_rate_limits.sql:6-66`).

**Auth contract (Better Auth 1.7.31).** Keep N1's snake-case mappings and database rate limits. Replace password flows and rules. Use `emailOTP({sendVerificationOTP, expiresIn:600, allowedAttempts:3, storeOTP:"hashed"})`, type `sign-in` only, plus `captcha({provider:"cloudflare-turnstile",secretKey,allowedHostnames,expectedAction,endpoints:["/email-otp/send-verification-otp"]})` with `x-captcha-response`. Installed captcha defaults omit that path. Allowlist actual auth routes and methods, rate limit OTP send and `/sign-in/email-otp` by address and trusted IP before dispatch, close alternate verification, reset, linking and email-change paths. Check exact Origin on browser writes, preserve Better Auth's state/PKCE and callback validation for Google. Require verified Google email before account creation/link, matching verified local email for implicit linking, no trusted-provider bypass (`oauth2/link-account.mjs`). Unique provider/account pair and unique auth-user bridge. No account merge by alias. Normalize real session email for delivery separately from reward keys.

**Reward canonicalisation.** Trim, lowercase, normalize domain, map googlemail.com to gmail.com before stripping Gmail dots and plus tag. Strip tags only on providers with known alias semantics, reject malformed/empty results. Screen disposable domains for both flows. HMAC the canonical address under a durable versioned pepper. Never rotate into a fresh grant namespace.

**Database roles** (establish defaults before objects, grant in the creating migration):

| Role | Used by | Rights |
|---|---|---|
| `mirasa_owner` | Migrations only | Non-login object owner assumed by migrator. No runtime membership. |
| `mirasa_auth` | Better Auth adapter and trusted verified-session bridge | CRUD on `ba_*` only, execute scoped account bootstrap/completion. Derive identity from verified provider records, never request fields. |
| `mirasa_app` | Public handlers | Read current public projection and scoped account data. Execute only authorized domain operations for drafts, submit/cancel, owner answers/edits, leads, questions, turn admission/finalization, consent, rate and budget. No direct protected-table writes or arbitrary ledger, fact, status, outbox, identity, role or config setters. |
| `mirasa_ops` | Private ops and timers | Explicit scoped read/transition, publication, review, audited operator adjustment, delivery, expiry and recovery routines only. No generic grants or inherited app/auth role. |

In one migration transaction revoke `CREATE` on public from PUBLIC and runtime roles, revoke default and existing function EXECUTE from PUBLIC (including overloads, for each creator), revoke broad table, schema and sequence grants. Pin all privileged functions to `pg_catalog, public, pg_temp` with only trusted schemas before temp and qualified objects. Bind parameters, hardcode column mappings, use restricted non-login definers. Internal `entitlement_*` and `listing_fact_set` are inaccessible directly. Resolve actor from trusted session or scoped ops token, recheck resource ownership and status in the locked write and filter reads and replay. Never accept caller-specified actors, caps, grants or provenance. Role separation limits SQL privileges, it cannot defend against takeover of the shared Next process.

**Consent.** Use SDK `definePurposes` and `digestNotice` on the exact localized notice. Persist account receipts in PG (unique app/account/change ID, ordered sequence, receipt JSON) implementing `ConsentStorage.transact` under the account lock with withdrawal effects in the same transaction. Use `recordConsent`, `requireConsent` for required purposes and `captureConsent`/`recheckConsent` for scoped optional actions. Recheck the exact checkpoint at dispatch, commit, delivery and access. Withdrawal cancels pending work, regrant cannot revive it. Leave rights accessible. Use resource-bound explicit consent and version/digest for visitors.

### 3.2 Entitlement ledger

One ledger for both scarce things: `tour_credit` (a reconstruction slot) and `chat_message` (an LC2 turn). Same lifecycle, same functions, same drift check.

```sql
-- 003_entitlements_referrals.sql
CREATE TABLE entitlement_balances (
  account_id uuid NOT NULL REFERENCES accounts(id),
  unit       text NOT NULL CHECK (unit IN ('tour_credit','chat_message')),
  available  integer NOT NULL DEFAULT 0 CHECK (available >= 0),
  reserved   integer NOT NULL DEFAULT 0 CHECK (reserved  >= 0),
  consumed   integer NOT NULL DEFAULT 0 CHECK (consumed  >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, unit)
);

CREATE TABLE entitlement_reservations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id),
  unit         text NOT NULL,
  amount       integer NOT NULL CHECK (amount > 0),
  status       text NOT NULL DEFAULT 'held' CHECK (status IN ('held','consumed','released')),
  purpose_type text NOT NULL CHECK (purpose_type IN ('tour_job','chat_turn')),
  purpose_id   text NOT NULL,
  expires_at   timestamptz,                         -- NULL for tour jobs; now()+2 min for chat turns
  created_at   timestamptz NOT NULL DEFAULT now(),
  settled_at   timestamptz,
  FOREIGN KEY (account_id,unit) REFERENCES entitlement_balances(account_id,unit),
  CHECK (amount=1 AND ((unit='tour_credit' AND purpose_type='tour_job' AND expires_at IS NULL)
     OR (unit='chat_message' AND purpose_type='chat_turn' AND expires_at IS NOT NULL))),
  UNIQUE (id,account_id,unit), UNIQUE (unit, purpose_type, purpose_id)
);

CREATE TABLE entitlement_ledger (                   -- append-only
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id      uuid NOT NULL REFERENCES accounts(id),
  unit            text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('grant','reserve','consume','release','revoke')),
  amount          integer NOT NULL CHECK (amount > 0),
  reason          text NOT NULL,   -- signup | referral | operator | purchase | tour_job | chat_turn | abuse
  idempotency_key text NOT NULL,
  reservation_id  uuid REFERENCES entitlement_reservations(id),
  ref_type text, ref_id text,
  actor           text NOT NULL DEFAULT 'system',
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id,unit) REFERENCES entitlement_balances(account_id,unit),
  FOREIGN KEY (reservation_id,account_id,unit) REFERENCES entitlement_reservations(id,account_id,unit),
  CHECK ((kind IN ('reserve','consume','release')) = (reservation_id IS NOT NULL)),
  UNIQUE (unit, idempotency_key)
);
CREATE UNIQUE INDEX one_hold_entry ON entitlement_ledger(reservation_id) WHERE kind='reserve';
CREATE UNIQUE INDEX one_terminal_entry ON entitlement_ledger(reservation_id) WHERE kind IN ('consume','release');
```

```sql
CREATE FUNCTION entitlement_grant(p_account uuid, p_unit text, p_amount int,
                                  p_reason text, p_key text, p_actor text DEFAULT 'system')
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO entitlement_balances(account_id, unit) VALUES (p_account,p_unit)
    ON CONFLICT DO NOTHING;
  PERFORM 1 FROM entitlement_balances
    WHERE account_id=p_account AND unit=p_unit FOR UPDATE;
  INSERT INTO entitlement_ledger (account_id, unit, kind, amount, reason, idempotency_key, actor)
  VALUES (p_account, p_unit, 'grant', p_amount, p_reason, p_key, p_actor)
  ON CONFLICT (unit, idempotency_key) DO NOTHING;
  IF NOT FOUND THEN
    PERFORM 1 FROM entitlement_ledger WHERE unit=p_unit AND idempotency_key=p_key
      AND (account_id,kind,amount,reason,actor)=(p_account,'grant',p_amount,p_reason,p_actor);
    IF NOT FOUND THEN RAISE EXCEPTION 'grant key conflict'; END IF;
    RETURN false;
  END IF;
  UPDATE entitlement_balances SET available=available+p_amount, updated_at=now()
    WHERE account_id=p_account AND unit=p_unit;
  RETURN true;
END $$;

CREATE FUNCTION entitlement_reserve(p_account uuid, p_unit text, p_amount int,
                                    p_purpose_type text, p_purpose_id text, p_ttl interval)
RETURNS TABLE (outcome text, reservation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_bal entitlement_balances; v_res entitlement_reservations;
BEGIN
  -- The balance row is the lock that serialises every spend for this account and unit.
  SELECT * INTO v_bal FROM entitlement_balances
   WHERE account_id = p_account AND unit = p_unit FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'insufficient', NULL::uuid; RETURN; END IF;

  SELECT * INTO v_res FROM entitlement_reservations
   WHERE unit = p_unit AND purpose_type = p_purpose_type AND purpose_id = p_purpose_id;
  IF FOUND THEN
    IF v_res.account_id <> p_account OR v_res.amount <> p_amount THEN RETURN QUERY SELECT 'conflict', NULL::uuid; RETURN; END IF;
    RETURN QUERY SELECT 'replay_' || v_res.status, v_res.id; RETURN;
  END IF;

  IF v_bal.available < p_amount THEN RETURN QUERY SELECT 'insufficient', NULL::uuid; RETURN; END IF;

  INSERT INTO entitlement_reservations (account_id, unit, amount, purpose_type, purpose_id, expires_at)
  VALUES (p_account, p_unit, p_amount, p_purpose_type, p_purpose_id, now() + p_ttl)
  RETURNING * INTO v_res;
  INSERT INTO entitlement_ledger (account_id, unit, kind, amount, reason, idempotency_key, reservation_id)
  VALUES (p_account, p_unit, 'reserve', p_amount, p_purpose_type, 'reserve:' || v_res.id, v_res.id);
  UPDATE entitlement_balances
     SET available = available - p_amount, reserved = reserved + p_amount, updated_at = now()
   WHERE account_id = p_account AND unit = p_unit;
  RETURN QUERY SELECT 'reserved', v_res.id;
END $$;

-- entitlement_settle(p_reservation uuid, p_action text)   p_action ∈ ('consume','release')
--   1. after account and domain locks, read immutable reservation identifiers and lock balance FOR UPDATE
--   2. lock the reservation FOR UPDATE; if status <> 'held' → return 'replay_<status>'
--   3. set status, settled_at; insert ledger row keyed '<action>:<reservation id>'
--   4. consume: reserved -= n, consumed += n      release: reserved -= n, available += n
-- entitlement_revoke(p_account, p_unit, p_amount, p_key, p_actor)
--   locks the balance; on replay check the original request digest and return its stored result.
--   Require a positive amount and sufficient available balance or refuse without debit.
--   Write ledger + decrement in one transaction. Never touch reserved/consumed.
-- entitlement_release_expired()   releases 'held' rows past expires_at (cron, every minute)
```

**Transaction order.** Use READ COMMITTED. Discover immutable IDs without row locks, lock all affected accounts in UUID order first (no pre-lock by upsert or FK insertion), then draft → job → listing → conversation → turn → question/attribution when applicable, balances by account/unit, reservation, ledger and outbox. Revalidate after locking. Separate bootstrap of a pending account from completion. Never take a balance or reservation lock first in a sweeper. Scan candidate IDs unlocked and finalize one per transaction in the same order. Retry deadlock/serialization errors with the same request key, bounded, no external effect inside the retry. Bind ops request IDs to operation, actor and payload digest in the audit record with a unique key and saved outcome. Grant namespaces are server-generated.

Consume only a matching held reservation before expiry (check DB wall time after locks). Release only from held. A conflicting terminal action aborts the enclosing transaction. Expiry fails the still-running turn and releases together. Replays read the original domain outcome, never infer success from a reservation alone. Tour holds have NULL TTL. Check exact unit, purpose, owner and amount at every transition.

**Idempotency keys**

| Event | Key | Fires when |
|---|---|---|
| Signup tour credit | `signup:<identity hash>` | First verification of that identity |
| Signup chat allowance | `signup:<identity hash>` (unit `chat_message`) | Same |
| Referral reward | `referral:<referee account id>` | The attribution becomes `rewarded` |
| Tour job hold | `reserve:<reservation id>`, reservation unique on `('tour_job', draft id)` | Submit |
| Chat turn hold | reservation unique on `('chat_turn', turn id)` | Before the writer runs |
| Operator grant | `operator:<ops request id>` | `mirasa-ops grant` |

**Drift check** (runs in CI after the concurrency tests and nightly in production; any row is an alert):

```sql
CREATE VIEW entitlement_drift AS
SELECT account_id, unit, b.available, b.reserved, b.consumed, l.avail, l.resv, l.cons
FROM entitlement_balances b
FULL JOIN (SELECT account_id, unit,
        SUM(CASE kind WHEN 'grant' THEN amount WHEN 'release' THEN amount
                      WHEN 'reserve' THEN -amount WHEN 'revoke' THEN -amount ELSE 0 END) AS avail,
        SUM(CASE kind WHEN 'reserve' THEN amount WHEN 'consume' THEN -amount
                      WHEN 'release' THEN -amount ELSE 0 END) AS resv,
        SUM(CASE kind WHEN 'consume' THEN amount ELSE 0 END) AS cons
      FROM entitlement_ledger GROUP BY 1, 2) l USING (account_id, unit)
FULL JOIN (SELECT account_id, unit,
             SUM(amount) FILTER (WHERE status='held') AS held,
             SUM(amount) FILTER (WHERE status='consumed') AS used
           FROM entitlement_reservations GROUP BY 1,2) h USING (account_id,unit)
WHERE b.account_id IS NULL OR l.account_id IS NULL
   OR (b.available, b.reserved, b.consumed) IS DISTINCT FROM (l.avail, l.resv, l.cons)
   OR (b.reserved,b.consumed) IS DISTINCT FROM (COALESCE(h.held,0),COALESCE(h.used,0));
```

Also check each reservation against exactly one equal reserve entry, the correct terminal entry or none, and one corresponding job or turn in compatible state. Deliberately corrupt fixtures to prove detection, including missing rows and cancelling errors.

**Commerce boundary.** Keep grants and domain transitions atomic in PG. `runCommerceOperation` coordinates one execution through persistence and settlement. Its replay needs saved output, a held row is not a receipt, and unknown outcomes require reconciliation. Reserve it for a later paid operation with durable provider order IDs and authoritative payment checks.

### 3.3 Referral and signup (Day 1 rule)

```sql
CREATE TABLE referral_codes (
  account_id uuid PRIMARY KEY REFERENCES accounts(id),
  code       text NOT NULL UNIQUE,                  -- deriveReferralCode with prefix MIRA and length 16
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE referral_attributions (
  referee_account_id  uuid PRIMARY KEY REFERENCES accounts(id),   -- one referrer, ever
  referrer_account_id uuid NOT NULL REFERENCES accounts(id),
  code         text NOT NULL,
  status       text NOT NULL CHECK (status IN ('rewarded','held_review','rejected')),
  hold_reason  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  decided_at   timestamptz, decided_by text,
  CHECK (referee_account_id <> referrer_account_id)
);
CREATE INDEX ON referral_attributions (referrer_account_id, created_at);
```

There is no stored referral counter. The summary shown to a user is `COUNT(*)` over attributions. Return counts and tour credits only. SDK `buildReferralSummary` defaults to three bonus messages and projects referee names.

`account_complete_signup` runs in the trusted bridge after a verified Better Auth session exists. Upsert the pending account once by auth user ID in a short bootstrap transaction, freezing the valid first-touch code and abuse signals on insertion. Retry completion from that stored snapshot on authenticated requests after crashes. Recheck `ba_user.email_verified` and binding, derive all p_* inputs server-side from that user and snapshot. Do not rely solely on a provider hook.

```
 1. Resolve the referrer:  SELECT account_id FROM referral_codes WHERE code = p_ref_code
 2. Lock both account rows in id order:
      SELECT … FROM accounts WHERE id IN (p_account, v_referrer) ORDER BY id FOR UPDATE
 3. Require pending, bound account. Suspended/missing → refuse, verified → replay
 4. INSERT INTO identity_claims(kind,value_hash,account_id) VALUES ('email', hash, p_account) ON CONFLICT DO NOTHING
      not inserted and owned by another account     → status 'verified',
                                                      grant_status 'duplicate_identity',
                                                      return {outcome:'verified_no_grant'}
 5. UPDATE accounts SET status='verified', verified_at, verified_via, signup hashes, grant_status='granted'
 6. INSERT INTO referral_codes(account_id,code) VALUES (p_account,p_own_code)
    Host precomputes p_own_code with await deriveReferralCode(accountId,
    {prefix:'MIRA',length:16,salt:appSalt}). On code collision retry transaction with fresh salt.
 7. For the new account lock/create balances in unit order (chat_message before tour_credit).
    entitlement_grant(p_account, 'tour_credit',  cfg.signup_tour_credits,  'signup', 'signup:'||hex)
    entitlement_grant(p_account, 'chat_message', cfg.signup_chat_messages, 'signup', 'signup:'||hex)
 8. If a referrer was resolved and it is still verified, grant_status=granted, and distinct:
      v_status := 'rewarded'
      'held_review' when any of:
         rewarded count for the referrer ≥ cfg.referral_auto_grant_cap        (default 5)
         rewarded in the last 24 h      ≥ cfg.referral_daily_auto_cap         (default 3)
         p_ip_hash or p_device_hash equals the referrer's signup hashes
         the same hashes already appear on two of the referrer's referees
      INSERT INTO referral_attributions (…, v_status) ON CONFLICT (referee_account_id) DO NOTHING
      inserted and 'rewarded' →
         entitlement_grant(v_referrer, 'tour_credit', cfg.referral_tour_credits,
                           'referral', 'referral:'||p_account)
 9. return {outcome:'verified', granted:{…}, referral: v_status | null}
```

Properties, each traceable to a rule in §1.3:

- **One transaction** (M1). Rewarded attribution and its grant become visible together. Held or rejected rows carry no grant.
- **No counter to race** (M2). The cap is counted under the referrer's row lock taken in step 2.
- **The referrer cannot change** (M3). The referee is the primary key.
- **The grant is tied to the transition, not to an event** (M4). Signing in again, re-verifying or replaying a webhook reaches step 3 and returns.
- **Aliases earn once.** `a.b+x@gmail.com` and `ab@gmail.com` are one identity. The second account works but gets no credit and does not count as a referral.
- **Self-referral** is blocked three ways: same account (constraint), same identity (step 4 returns before step 8), same device or address (held for review).

`referral_decide` takes the same ordered account locks then locks the attribution, rechecks both accounts and eligibility, rejects conflicting retries and moves only `held_review` to `rewarded` (granting with the same key) or `rejected`.

**First touch.** `?ref=CODE` on any page sets an HttpOnly, `SameSite=Lax` cookie `__Host-mirasa_ft` for 90 days, signed, Secure, Path=/, validated before normalization against the full code grammar and an existing eligible issuer. Never overwrite a valid first touch. The server reads it when calling `account_complete_signup` and clears it after successful durable capture. No retroactive attribution on sign-in. Preserve it across OAuth redirects and OTP. Invite links come from `buildReferralInviteLink`, which produces `origin/?ref=CODE`.

### 3.4 Listing data model: RESO core, Vietnam extensions, fact states

The listing record is not an ad-hoc schema. It has three layers, written together and read separately.

| Layer | What | Why |
|---|---|---|
| **RESO Data Dictionary 2.0 core** | Typed columns on `listings`, named as `snake_case` renderings of RESO field names (`ListPrice` → `list_price`) | Marketplace filtering in plain SQL today; a mechanical export to RESO Common Format later |
| **Vietnam portal extensions** | Typed columns for what Vietnamese portals show: directions, legal status, furnishing level, deposit and advance terms | The attributes renters and buyers here actually compare |
| **Fact state and provenance** | `listing_facts`: one current row per field saying *confirmed*, *excluded*, *unknown* or *withheld*, with who said so | Lets Mira tell a stated value from a stated negative from silence, deterministically |

A versioned JSONB **dossier**, schema `mirasa.listing/1`, is generated from these and validated by Zod. It is the only listing data the public page and Mira read.

```
 intake cards · owner Q&A reply · operator trace
            │   listing_fact_set(listing, field, state, value, provenance)
            ▼
     listing_facts          append-only history; one current row per field
            │  same transaction
            ├──► listings.<hot column>     the confirmed value, else NULL
            └──► listing_dossiers          next version of mirasa.listing/1
                        │
      ┌─────────────────┼─────────────────────┐
      ▼                 ▼                     ▼
  Mira (tokens)   page · JSON-LD · Open Graph   RESO Common Format export (later)
```

#### 3.4.1 `listings`: hot typed columns

```sql
-- 004_listings.sql
CREATE TABLE listings (
  -- Identity and workflow
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),          -- RESO ListingKey
  slug             text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),  -- RESO ListingId
  owner_account_id uuid NOT NULL REFERENCES accounts(id),               -- RESO ListAgentKey → Member
  site_id          text NOT NULL,                  -- frame.site.id, e.g. vn-hn-vop-zr3-1615
  status           text NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft','published','paused','closed','archived')),
  standard_status  text GENERATED ALWAYS AS (CASE status                -- RESO StandardStatus
                     WHEN 'draft' THEN 'Incomplete' WHEN 'published' THEN 'Active'
                     WHEN 'paused' THEN 'Hold'      WHEN 'closed' THEN 'Closed'
                     ELSE 'Withdrawn' END) STORED,
  title            text NOT NULL,

  -- RESO Data Dictionary 2.0 core
  property_type     text NOT NULL CHECK (property_type IN ('ResidentialLease','Residential')),
  property_sub_type text
                    CHECK (property_sub_type IN ('Apartment','Condominium','Townhouse','SingleFamilyResidence')),
  list_price        numeric(14,0),                 -- ListPrice; whole VND
  bedrooms_total    smallint,                      -- BedroomsTotal
  bathrooms_total_integer smallint,                -- BathroomsTotalInteger
  living_area       numeric(8,2),                  -- LivingArea
  living_area_units text NOT NULL DEFAULT 'SquareMeters',               -- LivingAreaUnits
  furnished         text CHECK (furnished IN ('Furnished','Partially','Unfurnished','Negotiable')),
  lease_term        text,                          -- LeaseTerm lookup: SixMonths, TwelveMonths, …
  association_fee   numeric(12,0),                 -- AssociationFee = building management fee
  association_fee_frequency text,                  -- AssociationFeeFrequency (FeeFrequency lookup)
  association_fee_includes  text[],                -- AssociationFeeIncludes
  rent_includes     text[],                        -- RentIncludes
  utilities         text[],                        -- Utilities
  appliances        text[],                        -- Appliances
  pets_allowed      text[],                        -- PetsAllowed
  parking_total     smallint,                      -- ParkingTotal
  entry_level       smallint,                      -- EntryLevel = floor of the unit
  stories_total     smallint,                      -- StoriesTotal
  direction_faces   text,                          -- DirectionFaces = main door direction
  availability_date date,                          -- AvailabilityDate
  building_name     text,                          -- BuildingName
  subdivision_name  text,                          -- SubdivisionName = the development
  city              text,                          -- City
  state_or_province text,                          -- StateOrProvince
  country           char(2) NOT NULL DEFAULT 'VN', -- Country
  latitude          numeric(9,6),                  -- Latitude; building level, never the unit
  longitude         numeric(9,6),                  -- Longitude
  modification_timestamp timestamptz NOT NULL DEFAULT now(),            -- ModificationTimestamp

  -- Vietnam portal extensions (no RESO field exists)
  list_price_currency    char(3) NOT NULL DEFAULT 'VND',
  list_price_frequency   text CHECK (list_price_frequency IN ('Monthly','OneTime')),
  district               text,                     -- quận / huyện
  ward                   text,                     -- phường / xã
  floor_band             text CHECK (floor_band IN ('low','mid','high')),
  balcony_direction      text,                     -- Hướng ban công; DirectionFaces lookup values
  legal_status           text CHECK (legal_status IN
                           ('pink_book','red_book','spa_contract','pending_book','lease_50yr')),
  furnishing_level       text CHECK (furnishing_level IN ('full','basic','bare')),
  deposit_months         numeric(4,1),
  advance_payment_months numeric(4,1),
  min_lease_months       smallint,
  taxes_and_fees_included boolean,
  pet_policy             text CHECK (pet_policy IN
                           ('allowed','cats_only','small_pets','not_allowed','negotiable')),
  foreigner_registration_supported boolean,
  parking_policy         text CHECK (parking_policy IN
                           ('included','paid_available','waitlist','not_available')),

  -- Publication
  unit_precision   text NOT NULL DEFAULT 'floor_band'
                   CHECK (unit_precision IN ('exact','floor_band','hidden')),
  plan_status      text NOT NULL DEFAULT 'estimated' CHECK (plan_status IN ('verified','estimated')),
  plan_source      jsonb,                           -- {title, url, sheet, stack, checked_at}
  current_bundle_id uuid,                           -- → tour_bundles(id)
  dossier_version  integer NOT NULL DEFAULT 0,
  noindex          boolean NOT NULL DEFAULT false,
  published_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON listings (standard_status);
CREATE INDEX ON listings (property_type, city);
CREATE INDEX ON listings (list_price);
CREATE INDEX ON listings (latitude, longitude);
CREATE INDEX ON listings (modification_timestamp);
```

Conventions, taken from `piotrsenkow/mlsgrid-sync` (Apache-2.0; `docs/schema-contract.md:16`, `:19`, `:241` at `73ddbc2`): RESO names win for core columns; money is whole-unit `numeric`; the index set above is its contract-guaranteed set. One deliberate difference: that project keeps multi-value fields only in JSON (`:20`). Here the lookups a marketplace filter needs are `text[]` columns, with a GIN index added when a filter first uses one.

**A hot column is `NULL` unless the fact is confirmed.** For booleans, an *excluded* fact is stored as `false`. Nothing reads a hot column to decide what to tell a visitor; that is the dossier's job. Hot columns exist for filtering and sorting.

**Coordinates** are the building's, never the unit's, and stay `NULL` until the building is confirmed (`AGENTS.md:10`). They are plain numerics on Day 1. Radius search later can use `earthdistance` (PostgreSQL licence) or `h3-pg` (Apache-2.0). PostGIS is acceptable on ASUS if a real query needs it (§9 D-12).

#### 3.4.2 RESO mapping

Every RESO name below was checked against the Data Dictionary 2.0 reference metadata (`reso-common/reference-metadata/dd-2.0.json` in `RESOStandards/reso-tools` at `0c8af5b`).

| RESO resource and field | Type in DD 2.0 | Mirasa column | Note |
|---|---|---|---|
| Property.`ListingKey`, `ListingId` | String | `id`, `slug` | |
| Property.`StandardStatus` | Lookup (11 values) | `standard_status` | Generated from `status` |
| Property.`PropertyType` | Lookup | `property_type` | `ResidentialLease` for rent, `Residential` for sale |
| Property.`PropertySubType` | Lookup | `property_sub_type` | `Apartment` or `Condominium` for the pilot |
| Property.`ListPrice` | Decimal | `list_price` | DD 2.0 has no currency or rent-period field; see extensions |
| Property.`BedroomsTotal`, `BathroomsTotalInteger` | Decimal | same names | |
| Property.`LivingArea`, `LivingAreaUnits` | Decimal, Lookup | same names | `SquareMeters` |
| Property.`Furnished` | Lookup | `furnished` | Derived: `full` → `Furnished`, `basic` → `Partially`, `bare` → `Unfurnished` |
| Property.`LeaseTerm` | Lookup | `lease_term` | Only from an explicit lease term |
| Property.`AssociationFee`, `AssociationFeeFrequency`, `AssociationFeeIncludes` | Decimal, Lookup, Lookup[] | same names | Field key `management_fee_vnd` projects here |
| Property.`RentIncludes`, `Utilities`, `Appliances`, `PetsAllowed` | Lookup[] | same names | `pets_allowed` derived from `pet_policy` |
| Property.`ParkingTotal` | Decimal | `parking_total` | |
| Property.`EntryLevel`, `StoriesTotal` | Decimal | same names | `entry_level` is the Vietnamese *tầng* |
| Property.`DirectionFaces` | Lookup (8 values) | `direction_faces` | *Hướng cửa chính* |
| Property.`AvailabilityDate` | Date | `availability_date` | |
| Property.`BuildingName`, `SubdivisionName`, `City`, `StateOrProvince`, `Country` | String, Lookup | same names | |
| Property.`UnitNumber`, `UnparsedAddress` | String | `listing_private.unit_number`, `.unparsed_address` | Private by default (§3.4.4) |
| Property.`Latitude`, `Longitude` | Decimal | same names | Building level |
| Property.`ModificationTimestamp` | DateTimeOffset | `modification_timestamp` | |
| Property.`ListAgentKey` → Member.`MemberKey` | String | `owner_account_id` → `accounts.id` | |
| Member.`MemberFullName`, `MemberType`, `MemberEmail` | | `accounts.display_name`, `lister_kind`, `email` | Email is never exported |
| Media.`MediaKey`, `MediaCategory`, `Order`, `ShortDescription`, `MediaType`, `ImageWidth`, `ImageHeight`, `ResourceRecordKey` | | `listing_media` (§3.4.6) | Categories used: `Photo`, `Video`, `FloorPlan`, `UnbrandedVirtualTour` |

A later RESO Common Format export is a projection of these columns into `{ "@reso.context": "urn:reso:metadata:2.0:resource:property", "value": [ … ] }` (`RESOStandards/transport`, `proposals/reso-common-format.md`, at `6c94f12`). Not built on Day 1.

#### 3.4.3 Vietnam portal extensions

Attributes shown on Batdongsan.com.vn, Chợ Tốt Nhà and OneHousing listings that RESO does not carry. These names are Mirasa's; the conventions were not scraped or copied from those sites.

| Field key | Vietnamese label | Kind | Values |
|---|---|---|---|
| `balcony_direction` | Hướng ban công | enum | The eight `DirectionFaces` values |
| `main_door_direction` | Hướng cửa chính | enum | Same; hot column `direction_faces` |
| `floor_level`, `floor_band` | Tầng | integer, enum | Hot columns `entry_level`, `floor_band` (`low`, `mid`, `high`) |
| `legal_status` | Pháp lý | enum | `pink_book`, `red_book`, `spa_contract`, `pending_book`, `lease_50yr` |
| `furnishing_level` | Nội thất | enum | `full`, `basic`, `bare` |
| `furniture_items`, `appliance_items` | Nội thất, thiết bị | item list | `[{ item, quantity?, note? }]`, in the dossier only |
| `deposit_months` | Đặt cọc | months | |
| `advance_payment_months` | Thanh toán trước | months | |
| `min_lease_months` | Thời hạn thuê tối thiểu | months | |
| `taxes_and_fees_included` | Đã gồm thuế, phí | boolean | |
| `fee_responsibility_note` | Ghi chú về phí | bilingual text | Dossier only |
| `management_fee_vnd` | Phí quản lý | money | Hot column `association_fee`, frequency `Monthly` |
| `pet_policy` | Thú cưng | enum | `allowed`, `cats_only`, `small_pets`, `not_allowed`, `negotiable` |
| `foreigner_registration_supported` | Đăng ký tạm trú cho người nước ngoài | boolean | |
| `parking_policy` | Chỗ đậu xe | enum | `included`, `paid_available`, `waitlist`, `not_available`; covers availability |

#### 3.4.4 Private identity, kept apart

```sql
CREATE TABLE listing_private (
  listing_id       uuid PRIMARY KEY REFERENCES listings(id),
  unit_number      text NOT NULL,                  -- RESO UnitNumber; exact, with any letter suffix
  unparsed_address text,                           -- RESO UnparsedAddress; full line including the unit
  stack            text,                           -- plan stack identifier, e.g. CH15
  intake_job_id    uuid,
  owner_notes      text
);
```

- The public read path selects from a view joining published listings to their current dossier only. Never expose history or `listing_private`. Check freshness on status, privacy or fact changes, including share previews, chat replay and media access.
- The exact unit becomes public only when the lister chooses `unit_precision = 'exact'`. Publishing then writes `unit_number` as a confirmed fact. Otherwise withhold unit and precise floor in every projection including tokens, crops, stack, titles, slugs, manifest and packed frame. Use an opaque site ID and random slug. Hidden omits even the band. Changing from exact requires retiring revealing URLs and bundles and purging caches. Warn that downloaded copies cannot be recalled.
- Raw intake uploads stay under `private/` in storage (§2.5) and are never referenced by a dossier.
- A test publishes a fixture listing with `floor_band` precision and asserts that the unit string appears nowhere in the page, the dossier, the JSON-LD or any captured model request.

#### 3.4.5 Field registry and fact states

```sql
-- Every attribute Mira or the page can talk about. Seeded by migration.
CREATE TABLE listing_fields (
  key         text PRIMARY KEY,                    -- snake_case; the RESO rendering where one exists
  reso_field  text,                                -- 'ListPrice' …; NULL for extensions
  origin      text NOT NULL CHECK (origin IN ('reso','vn_ext','mirasa')),
  group_key   text NOT NULL,                       -- price | terms | fees | property | building
                                                   -- | availability | policy | location | legal
  value_kind  text NOT NULL CHECK (value_kind IN
                ('money_vnd','integer','decimal','area','months','boolean','enum','enum_set',
                 'text_i18n','text','date','item_list')),
  enum_values text[],
  hot_column  text,                                -- column on listings that mirrors the value
  applies_to  text[] NOT NULL DEFAULT '{lease,sale}',
  observable  boolean NOT NULL DEFAULT false,      -- may be confirmed from media alone
  private_default boolean NOT NULL DEFAULT false,  -- unit_number
  label_vi text NOT NULL, label_en text NOT NULL,
  detect_vi text[] NOT NULL DEFAULT '{}',          -- phrases the gate and Tier 0 use to spot the field
  detect_en text[] NOT NULL DEFAULT '{}',
  sort integer NOT NULL DEFAULT 0
);

CREATE TABLE listing_facts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id  uuid NOT NULL REFERENCES listings(id),
  field_key   text NOT NULL REFERENCES listing_fields(key),
  state       text NOT NULL CHECK (state IN ('confirmed','excluded','unknown','withheld')),
  value       jsonb,                               -- typed by value_kind
  display_vi  text, display_en text,               -- the only wording ever shown for this fact
  note_vi     text, note_en text,                  -- attached caveat, always rendered with the fact
  provenance  text CHECK (provenance IN
                ('owner_intake','owner_qa_reply','verified_plan','media_observed','operator')),
  source_ref  text,                                -- question id, plan sheet, photo id
  confirmed_by uuid REFERENCES accounts(id), confirmed_at timestamptz,
  superseded_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- 'confirmed' carries a positive value; a boolean false is recorded as 'excluded'
  CHECK ((state='confirmed' AND value IS NOT NULL AND value NOT IN ('null'::jsonb,'false'::jsonb))
      OR (state='excluded' AND (value IS NULL OR value='false'::jsonb))
      OR (state IN ('unknown','withheld') AND value IS NULL AND display_vi IS NULL
          AND display_en IS NULL AND note_vi IS NULL AND note_en IS NULL)),
  CHECK ((state IN ('confirmed','excluded')) = (provenance IS NOT NULL))
);
CREATE UNIQUE INDEX listing_facts_current ON listing_facts (listing_id, field_key)
  WHERE superseded_at IS NULL;
```

**The four states.** This table is the contract behind Mira's unknown-information guard (§5.3).

| State | Meaning | Value | Hot column | In the dossier | Mira | JSON-LD |
|---|---|---|---|---|---|---|
| `confirmed` | A positive value someone accountable stated | Required | The value | Value, provenance, date | States it through `{{fact:key}}` | Emitted |
| `excluded` | An explicit negative: not included, not offered, not allowed | `false` or absent, with a note | `false` for booleans, else `NULL` | `state: "excluded"` and the note | States the exclusion through `{{fact:key}}`, in the owner's wording | Emitted only where Schema.org has a negative |
| `unknown` | Nobody has provided it | None | `NULL` | **Present**, as `state: "unknown"` | Says it is not listed through `{{unknown:key}}`, records the question, notifies the owner | Omitted |
| `withheld` | Known, kept private by the lister's choice | In `listing_private` only | `NULL` | `state: "withheld"` | Says it is not shown publicly and offers the contact form | Omitted |

Rules:

- **Every registry field that applies to the listing has a current row.** Publishing writes `unknown` for anything not supplied. Mira is therefore told, field by field, what has *not* been provided; silence is never ambiguous.
- **A fact is never edited.** `listing_fact_set` supersedes the current row, inserts the new one, updates the hot column and writes the next dossier version, in one transaction. Each chat turn stores the dossier version it rendered.
- **Provenance limits what can be confirmed.** `media_observed` may confirm only fields marked `observable` (bedroom and bathroom counts, for example). Furniture visible in a photo does not confirm that furniture is included in the lease. `verified_plan` may confirm area, counts, stack and plan status. Commercial terms and policies need `owner_intake` or `owner_qa_reply`.
- **Promotion is explicit** (§5.3.4). A private reply alone never changes a public field. Enforce strict key/type/enum, bounded amounts, currency, frequency, provenance, attribution, applicability and privacy via the sole domain writer. Derive localized display and caveat references server-side. Constrain exclusions to valid explicit negatives. No implicit defaults for facts or inferred lease term from minimum duration. For a batch lock the listing, check expected version, apply changes once, validate the public snapshot and increment once. Reject unsafe text and conflicting updates.
- A nightly check compares each hot column with its current fact and alerts on any difference.

Day 1 registry seed (lease and sale unless noted):

| Group | Field keys |
|---|---|
| price | `property_type`, `property_sub_type`, `list_price` (includes validated currency and period), `management_fee_vnd`, `taxes_and_fees_included`, `fee_responsibility_note` |
| terms (lease) | `deposit_months`, `advance_payment_months`, `min_lease_months`, `availability_date` |
| property | `bedrooms_total`, `bathrooms_total_integer`, `living_area`, `floor_level`, `floor_band`, `unit_number`, `balcony_direction`, `main_door_direction`, `furnishing_level`, `furniture_items`, `appliance_items` |
| building | `building_name`, `subdivision_name`, `stories_total`, `parking_policy`, `parking_total`, `utilities` |
| policy | `pet_policy`, `foreigner_registration_supported` |
| legal (sale) | `legal_status` |
| location | `city`, `district`, `ward` |
| plan | `plan_status` |

#### 3.4.6 Media, bundles, FAQ and dossier snapshots

```sql
-- Published media. Mirrors the RESO Media resource.
CREATE TABLE listing_media (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),            -- MediaKey
  listing_id     uuid NOT NULL REFERENCES listings(id),                 -- ResourceRecordKey
  bundle_id      uuid NOT NULL,                                         -- → tour_bundles(id)
  media_category text NOT NULL CHECK (media_category IN
                   ('Photo','Video','FloorPlan','UnbrandedVirtualTour')),  -- MediaCategory
  media_order    integer NOT NULL,                                      -- Order
  short_description text,                                               -- ShortDescription
  media_type     text NOT NULL,                                         -- MediaType (MIME)
  image_width integer, image_height integer,                            -- ImageWidth, ImageHeight
  storage_key    text NOT NULL,                    -- public/tours/…; the URL is derived (§2.5)
  sha256         text NOT NULL,
  view_id        text,                             -- tour view this photo belongs to
  UNIQUE (bundle_id, media_category, media_order)
);

CREATE TABLE tour_bundles (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id      uuid NOT NULL REFERENCES listings(id),
  version         integer NOT NULL,
  content_sha256  text NOT NULL,                   -- digest of bundle.json
  storage_prefix  text NOT NULL,                   -- public/tours/<listing>/<sha>/
  manifest        jsonb NOT NULL,                  -- mirasa.tour-bundle/1
  initial_bytes   bigint NOT NULL,
  publication_key text NOT NULL UNIQUE, approved_input_sha256 text NOT NULL,
  job_id          uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (listing_id,id), UNIQUE (listing_id, version)
);

ALTER TABLE listings ADD FOREIGN KEY (id,current_bundle_id) REFERENCES tour_bundles(listing_id,id);
ALTER TABLE listing_media ADD FOREIGN KEY (listing_id,bundle_id) REFERENCES tour_bundles(listing_id,id);

-- Owner answers that do not fit a typed field
CREATE TABLE listing_faq (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL REFERENCES listings(id),
  field_key text REFERENCES listing_fields(key),
  question_vi text, question_en text, answer_vi text, answer_en text,
  source_question_id uuid,
  status text NOT NULL DEFAULT 'hidden' CHECK (status IN ('published','hidden')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Immutable snapshots of mirasa.listing/1. One row per dossier_version.
CREATE TABLE listing_dossiers (
  listing_id uuid NOT NULL REFERENCES listings(id),
  version    integer NOT NULL,
  body       jsonb NOT NULL,                       -- validated by the Zod schema before insert
  sha256     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (listing_id, version)
);
```

The Zod schema `ListingV1` lives in `app/src/lib/listings/schema.ts`. `contracts/mirasa.listing-1.schema.json` is generated from it with `zod-to-json-schema` (verify licence against pin), so other tools can validate a dossier without the app. A dossier that fails validation is not written and the transaction rolls back.

#### 3.4.7 Sample `mirasa.listing/1`: ZR3-1615

Abbreviated example. The executable fixture must include every applicable field, resolved references and real digests. Confirmed terms are the owner's (OD-6). Display strings are placeholders for Neon.

```json
{
  "schema": "mirasa.listing/1",
  "listing_key": "…", "slug": "zr3-1615", "version": 1,
  "standard_status": "Active",
  "property_type": "ResidentialLease",
  "property_sub_type": "Apartment",
  "unit_precision": "exact",
  "fields": {
    "list_price": {
      "state": "confirmed", "value": 15000000, "currency": "VND", "frequency": "Monthly",
      "provenance": "owner_intake", "confirmed_at": "2026-12-21",
      "note_ref": "taxes_and_fees_included"
    },
    "deposit_months":          { "state": "confirmed", "value": 1, "provenance": "owner_intake" },
    "advance_payment_months":  { "state": "confirmed", "value": 3, "provenance": "owner_intake" },
    "taxes_and_fees_included": { "state": "excluded",  "value": false, "provenance": "owner_intake",
                                 "note_ref": "fee_responsibility_note" },
    "fee_responsibility_note": { "state": "confirmed", "provenance": "owner_intake",
                                 "value": { "vi": "…",
                                            "en": "Not inclusive of any taxes or fees. The renter deals directly with building management." } },

    "bedrooms_total":          { "state": "confirmed", "value": 2,    "provenance": "verified_plan" },
    "bathrooms_total_integer": { "state": "confirmed", "value": 2,    "provenance": "verified_plan" },
    "living_area":             { "state": "confirmed", "value": 74.6, "units": "SquareMeters",
                                 "provenance": "verified_plan",
                                 "note": "Figure on the published plan sheet, not a survey." },
    "floor_level":             { "state": "confirmed", "value": 16,   "provenance": "owner_intake" },
    "unit_number":             { "state": "confirmed", "value": "1615", "provenance": "owner_intake" },
    "building_name":           { "state": "confirmed", "value": "Zurich 3",            "provenance": "owner_intake" },
    "subdivision_name":        { "state": "confirmed", "value": "Vinhomes Ocean Park", "provenance": "owner_intake" },
    "district":                { "state": "confirmed", "value": "Gia Lâm",             "provenance": "owner_intake" },
    "city":                    { "state": "confirmed", "value": "Hà Nội",              "provenance": "owner_intake" },
    "plan_status":             { "state": "confirmed", "value": "verified", "stack": "CH15",
                                 "provenance": "verified_plan",
                                 "source": "Published ZR3 sheet, floors 10–12 and 14–30" },

    "management_fee_vnd":      { "state": "unknown" },
    "min_lease_months":        { "state": "unknown" },
    "availability_date":       { "state": "unknown" },
    "pet_policy":              { "state": "unknown" },
    "parking_policy":          { "state": "unknown" },
    "parking_total":           { "state": "unknown" },
    "furnishing_level":        { "state": "unknown" },
    "furniture_items":         { "state": "unknown" },
    "appliance_items":         { "state": "unknown" },
    "balcony_direction":       { "state": "unknown" },
    "main_door_direction":     { "state": "unknown" },
    "utilities":               { "state": "unknown" },
    "foreigner_registration_supported": { "state": "unknown" }
  },
  "calc": {
    "move_in_total": { "inputs": ["list_price", "deposit_months", "advance_payment_months"],
                       "value": 60000000, "currency": "VND", "note_ref": "taxes_and_fees_included" }
  },
  "media": [
    { "media_key": "…", "media_category": "Photo", "order": 1, "short_description": "Living room",
      "path": "godot/photos/<sha256>.jpg", "photo_id": "<full sha256>", "view_id": "living_dining" },
    { "media_key": "…", "media_category": "UnbrandedVirtualTour", "order": 1, "path": "godot/index.html" }
  ],
  "tour":    { "bundle_sha256": "…", "views": [{ "id": "living_dining", "label": { "vi": "…", "en": "Living room" } }] },
  "caveats": { "dimensions": { "vi": "…", "en": "3D dimensions are estimates, not survey data." } },
  "faq": []
}
```

Reading it the way Mira does: the rent, the deposit, the advance and the plan are **confirmed**; taxes and fees are **excluded**, with the owner's sentence about building management; pets, minimum lease, management fee and parking are **unknown**, so Mira says they are not listed and forwards the question. Furniture is visible in the photos, and `furnishing_level` is still `unknown`, because nobody has said it is included.

`calc.move_in_total` (rent advance plus deposit subtotal only) is computed by code: (1 + 3) × 15,000,000 = 60,000,000 VND. It exists only while all three inputs are confirmed for the same monthly VND lease. Recompute after any change. Resolve the price → exclusion → responsibility note chain in every price and subtotal display, including previews and offer descriptions. Never treat exclusion as knowledge of the fee amount.

#### 3.4.8 Search and share projection: Schema.org JSON-LD and Open Graph

Generated by a pure function of the dossier, server-rendered in the page head. Use strict origin and URL allowlists. Serialize JSON-LD with a safe JSON serializer escaping `<` as `\u003c` before script insertion. Escape text/attributes and email independently, forbid raw HTML, Markdown links and recursive token expansion in owner data.

```json
{
  "@context": "https://schema.org",
  "@type": "RealEstateListing",
  "@id": "https://mirasa.atumplatform.com/p/zr3-1615",
  "url": "https://mirasa.atumplatform.com/p/zr3-1615",
  "name": "…",
  "inLanguage": "vi",
  "datePosted": "2026-12-21",
  "image": ["https://mirasa-tours.atumplatform.com/…/og.jpg"],
  "mainEntity": {
    "@type": "Apartment",
    "@id": "https://mirasa.atumplatform.com/p/zr3-1615#apartment",
    "name": "Zurich 3 · 1615",
    "numberOfBedrooms": 2,
    "numberOfBathroomsTotal": 2,
    "floorSize": { "@type": "QuantitativeValue", "value": 74.6, "unitCode": "MTK" },
    "floorLevel": "16",
    "address": { "@type": "PostalAddress", "streetAddress": "Zurich 3, Vinhomes Ocean Park",
                 "addressLocality": "Gia Lâm", "addressRegion": "Hà Nội", "addressCountry": "VN" }
  },
  "offers": {
    "@type": "Offer",
    "itemOffered": { "@id": "https://mirasa.atumplatform.com/p/zr3-1615#apartment" },
    "businessFunction": "http://purl.org/goodrelations/v1#LeaseOut",
    "priceSpecification": [
      { "@type": "UnitPriceSpecification", "name": "Monthly rent", "price": 15000000,
        "priceCurrency": "VND", "unitCode": "MON", "valueAddedTaxIncluded": false },
      { "@type": "PriceSpecification", "name": "Security deposit (1 month)",
        "price": 15000000, "priceCurrency": "VND" },
      { "@type": "PriceSpecification", "name": "Rent paid in advance (3 months)",
        "price": 45000000, "priceCurrency": "VND" }
    ]
  }
}
```

| Rule | Detail |
|---|---|
| Only stated facts | `confirmed` fields are emitted. `excluded` fields are emitted only where Schema.org can express a negative (`valueAddedTaxIncluded: false`, `petsAllowed: false`). `unknown` and `withheld` fields are omitted, never defaulted. That is why the sample has no `availability`, `leaseLength` or `petsAllowed`. |
| Units | `MTK` for square metres, `MON` for a monthly price (UN/CEFACT codes). |
| Lease or sale | `businessFunction` is the GoodRelations `LeaseOut` or `Sell` term, from `property_type`. |
| Itemised money | Deposit and advance are separate `PriceSpecification` entries, computed from months × rent. |
| Privacy | With `floor_band` precision the name and address carry no unit, and `floorLevel` is omitted. |
| `noindex` listings | No JSON-LD and a `robots` noindex tag. |

Open Graph, so a link pasted into Zalo or Facebook renders a card:

| Tag | Source |
|---|---|
| `og:type` | `website` |
| `og:title`, `og:description` | A locked template filled from confirmed fields only |
| `og:image`, `og:image:width`, `og:image:height` | `og.jpg`, a 1200 × 630 JPEG that `mirasa-ops publish` cuts from the poster |
| `og:url`, `og:site_name`, `og:locale` | Canonical URL, product name, `vi_VN` (`en_US` as alternate) |
| `twitter:card` | `summary_large_image` |

A unit test renders the ZR3-1615 dossier and compares the JSON-LD and tags with a checked-in expectation. A second test starts from an explicit no-pets policy, then flips `pet_policy` to `unknown` and asserts that `petsAllowed` disappears.

#### 3.4.9 Leads, questions and the outbox

```sql
CREATE TABLE leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL REFERENCES listings(id),
  account_id uuid REFERENCES accounts(id), visitor_id uuid,
  name text NOT NULL, phone_e164 text, email citext, zalo text,
  message text, preferred_time text,
  source  text NOT NULL CHECK (source IN ('page_form','mira_card','hud_cta')),
  context jsonb,                                   -- {view_id, photo_id, conversation_id}
  consent_notice_version text NOT NULL, consent_notice_digest text NOT NULL,
  consented_at timestamptz NOT NULL,
  contact_hash bytea NOT NULL,                     -- HMAC of the normalised phone or email
  created_day  date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','notified','contacted','closed','spam')),
  ip_hash bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(account_id,visitor_id)=1),
  CHECK (phone_e164 IS NOT NULL OR email IS NOT NULL),
  UNIQUE (listing_id, contact_hash, created_day)   -- one lead per contact per listing per day
);

CREATE TABLE listing_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL REFERENCES listings(id),
  field_key  text REFERENCES listing_fields(key),  -- NULL when outside the registry
  question_text text NOT NULL CHECK (char_length(question_text) <= 500),   -- PII-scrubbed
  dedupe_hash bytea NOT NULL,                      -- key + normalized intent/text + relevant revision
  locale text NOT NULL DEFAULT 'vi',
  status text NOT NULL DEFAULT 'open'
         CHECK (status IN ('open','sent','answered','published','dismissed','spam')),
  answer_text text, answer_fact_id uuid, answer_faq_id uuid,
  first_asked_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz, answered_at timestamptz,
  CHECK (char_length(question_text)>0)
);
CREATE UNIQUE INDEX open_question ON listing_questions(listing_id,dedupe_hash)
  WHERE status IN ('open','sent');

CREATE TABLE question_askers (
  question_id uuid NOT NULL REFERENCES listing_questions(id),
  asker_key   text NOT NULL,                       -- 'account:<id>' | 'visitor:<id>'
  account_id uuid REFERENCES accounts(id), visitor_id uuid, conversation_id uuid,
  notify_email citext, notify_consented_at timestamptz, notify_verified_at timestamptz,
  notice_version text, notice_digest text,
  asked_at timestamptz NOT NULL DEFAULT now(), notified_at timestamptz,
  CHECK (num_nonnulls(account_id,visitor_id)=1),
  PRIMARY KEY (question_id, asker_key)
);

CREATE TABLE notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_account_id uuid REFERENCES accounts(id), recipient_address text,
  channel  text NOT NULL CHECK (channel IN ('atum','email','zalo')),
  template text NOT NULL,       -- owner_new_lead | owner_question_digest | asker_answer | job_status | ops_alert
  payload  jsonb NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed','dead')),
  attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text, provider_message_id text, claim_id uuid, lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz
);
CREATE INDEX ON notification_outbox (next_attempt_at) WHERE status IN ('pending','failed');
```

- **How often a question was asked** is `COUNT(*)` over `question_askers`. No counter.
- Claim due rows and expired sending leases in short `FOR UPDATE SKIP LOCKED` transactions. Fence completion by claim ID, send outside locks, use provider idempotency when supported (SMTP is at least once). Recheck verified recipient, permission and current state. Payloads hold IDs, no contact or answer copies. Retry with backoff and alert on dead rows after eight attempts. Queue lead notifications atomically on first insert. Return identical generic acknowledgements on duplicate, never another submitter’s data.

### 3.5 Intake, media and jobs

```sql
-- 005_intake_jobs.sql
CREATE TABLE listing_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  UNIQUE (id,account_id),
  status text NOT NULL DEFAULT 'collecting'
         CHECK (status IN ('collecting','ready','submitted','abandoned')),
  revision bigint NOT NULL DEFAULT 1,
  step   text NOT NULL DEFAULT 'collect_location',   -- mirrors pipeline/intake.py:33-41
  site       jsonb NOT NULL DEFAULT '{}',   -- address, building, floor, unit, city, development, tower, district
  fields     jsonb NOT NULL DEFAULT '{}',   -- answers keyed by listing_fields.key, same shape as
                                            -- mirasa.listing/1 "fields"; blanks become 'unknown' at publish
  renovation_notes text,
  unit_precision text NOT NULL DEFAULT 'floor_band',
  rights_attested_at timestamptz, rights_notice_digest text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz
);
CREATE UNIQUE INDEX one_open_draft ON listing_drafts (account_id)
  WHERE status IN ('collecting','ready');

CREATE TABLE media_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id uuid NOT NULL REFERENCES listing_drafts(id),
  account_id uuid NOT NULL REFERENCES accounts(id),
  kind text NOT NULL CHECK (kind IN ('photo','video','document')),
  FOREIGN KEY (draft_id,account_id) REFERENCES listing_drafts(id,account_id),
  ext text NOT NULL, content_type text,
  size_bytes bigint NOT NULL CHECK (size_bytes>0), sha256 text,
  storage_key text NOT NULL UNIQUE,
  upload_id text,
  status text NOT NULL DEFAULT 'pending'
         CHECK (status IN ('pending','uploaded','verified','rejected','deleted')),
  created_at timestamptz NOT NULL DEFAULT now(), uploaded_at timestamptz
);

CREATE TABLE tour_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id   uuid NOT NULL UNIQUE REFERENCES listing_drafts(id),
  account_id uuid NOT NULL REFERENCES accounts(id),
  listing_id uuid REFERENCES listings(id),
  state text NOT NULL DEFAULT 'submitted' CHECK (state IN
        ('submitted','accepted','in_progress','needs_info','review','published','rejected','cancelled')),
  reservation_id uuid NOT NULL REFERENCES entitlement_reservations(id),
  FOREIGN KEY (draft_id,account_id) REFERENCES listing_drafts(id,account_id),
  UNIQUE (reservation_id),
  bundle_manifest jsonb NOT NULL,                  -- frozen mirasa.intake/1
  bundle_sha256   text NOT NULL,
  operator text, revision bigint NOT NULL DEFAULT 1, state_reason text,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz, published_at timestamptz, closed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_active_job ON tour_jobs (account_id)
  WHERE state IN ('submitted','accepted','in_progress','needs_info','review');

CREATE TABLE tour_job_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES tour_jobs(id),
  from_state text, to_state text NOT NULL, actor text NOT NULL, note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ops_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL, token_hash bytea NOT NULL UNIQUE,     -- SHA-256 of a 256-bit random token
  capabilities text[] NOT NULL,                             -- ops.queue.read, ops.job.pull, …
  created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz, revoked_at timestamptz
);

-- Add FKs for job references on tour_bundles and listing_private here.
```

**Transitions** use §3.2 lock order, server-derived IDs, validated ownership and event + notification writes in the same transaction.

| Function | One transaction containing |
|---|---|
| `tour_job_submit` | Recheck account and draft ownership. Return the existing job for a submitted draft. Require ready, current rights and consent, location, completed frozen assets and no active job. Build manifest and digest from locked rows. Generate the job and private draft listing ID/opaque site ID. Reserve one tour credit for draft ID with NULL TTL. Insert job, mark draft submitted. Insufficient or conflict rolls back everything. |
| `tour_job_transition` | Check expected state and allowed actor/edge (§3.7). Owner cancellation only from submitted. Reject from any nonterminal job with reason, including 14-day needs-info timeout. Reject/cancel and release atomically. No generic edge into published. Record needs-info responses as append-only, validated supplements with revision, recheck digest before publish. |
| `publish_listing_job` | Require assigned operator, matching review revision, owner, site and approved manifest. Publish only from review, lock listing and check expected version. Insert bundle and media, write facts and current dossier, consume hold, transition and notify once. Check replay before mutation (§7.2). |

### 3.6 Conversations and turns

```sql
-- 006_chat.sql
CREATE TABLE conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  surface text NOT NULL CHECK (surface IN ('listing_public','intake')),
  listing_id uuid REFERENCES listings(id), draft_id uuid REFERENCES listing_drafts(id),
  account_id uuid REFERENCES accounts(id), visitor_id uuid,
  locale text NOT NULL DEFAULT 'vi',
  created_at timestamptz NOT NULL DEFAULT now(), last_turn_at timestamptz,
  CHECK (num_nonnulls(account_id,visitor_id)=1),
  CHECK (surface <> 'intake' OR account_id IS NOT NULL),
  CHECK ((surface = 'listing_public') = (listing_id IS NOT NULL)),
  CHECK ((surface = 'intake') = (draft_id IS NOT NULL))
);

CREATE TABLE turns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  input_hmac bytea NOT NULL,
  request_key text NOT NULL,                       -- HMAC(server secret, conversation id ‖ client turn id)
  tier   text NOT NULL CHECK (tier IN ('deterministic','lc2')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','committed','fallback','failed')),
  gate_outcome text CHECK (gate_outcome IN ('passed','repaired','fallback')),
  reservation_id uuid UNIQUE REFERENCES entitlement_reservations(id),
  charged boolean NOT NULL DEFAULT false,
  dossier_version integer,
  user_text text,                                  -- PII-scrubbed before storage
  canonical_text text,                             -- token form, e.g. "… {{fact:list_price}} …"
  parts jsonb,                                     -- rendered text part + host parts, as delivered
  cost_usd numeric(10,6),
  started_at timestamptz NOT NULL DEFAULT now(), committed_at timestamptz,
  CHECK (NOT charged OR (status='committed' AND tier='lc2' AND reservation_id IS NOT NULL)),
  UNIQUE (conversation_id, request_key)
);
```

Add same-owner draft FK when intake lands. Restrict access by server-authenticated account or signed random visitor cookie and listing/draft on every read and write. Scope request IDs to the channel as well. A conversation belongs to exactly one surface and one listing or draft. History is never shared across surfaces or listings (Nobitax audit lesson, `ASTRA_TAX_AGENCY_AUDIT_R1.md:26`).

**Phase 2 verification seam** (designed now, built later):

```ts
// app/src/lib/verification/port.ts
export interface VerificationProvider {
  readonly kind: "email" | "zalo_bridge" | "zalo_oa" | "zalo_oauth" | "manual_operator";
  start(input: { accountId: string }): Promise<{ challenge: string; instructions: string; expiresAt: string }>;
  // Returns the provider's stable identifier for the person, or a refusal.
  complete(input: { accountId: string; proof: unknown }): Promise<
    | { ok: true; identityKind: "email" | "zalo_uid" | "phone"; identityValue: string }
    | { ok: false; reason: "expired" | "mismatch" | "locked" | "already_bound_elsewhere" }>;
}
```

Day 1 has one provider, `email`. Phase 2 adds `zalo_bridge` as a web-first binding (M8), with a `verification_attempts` table and a single claim function that inserts the `identity_claims` row and performs any grant in the same transaction (M9), fails closed on lock errors (M10), requires its secret (M11) and relies on the permanent claim row (M12). Switching `app_config.referral_qualifier` to `zalo_verified` then moves step 8 of the signup function into that claim function. Persist pending attribution until qualification and migrate the status constraint at that time. Zalo is never required for Day 1.

### 3.7 State machines

**Account**

```
 pending ──verified email or Google──► verified ──operator──► suspended
                                           ▲                      │
                                           └──────operator────────┘
```

**Entitlement reservation**

```
 held ──settle(consume)──► consumed
   └───settle(release) / expiry sweep──► released
```

**Referral attribution**

```
 (insert) ──► rewarded
        └──► held_review ──operator──► rewarded | rejected
```

**Listing draft and job**

```
 draft:  collecting ◄──► ready ──submit──► submitted          (collecting ──30 days idle──► abandoned)

 job:    submitted ──accept──► accepted ──pull──► in_progress ──► review ──publish──► published
             │                    │                   │  ▲            │
             │                    │                   ▼  │            └──► in_progress (rework)
             │                    │               needs_info
             ├──reject──► rejected (credit released)  │
             └──lister cancels before accept──► cancelled (credit released)
                                  └── reject / needs_info timeout 14 days ──► rejected (released)
```

Allowed edges are data in `tour_job_transition`. The credit is consumed on exactly one edge (`review → published`) and released on exactly the edges that end in `rejected` or `cancelled`.

**Listing**

```
 draft ──publish──► published ◄──► paused ──► archived
                        └──rented or sold──► closed          (RESO StandardStatus: Incomplete, Active,
                                                              Hold, Withdrawn, Closed)
```

**Question**

```
 open ──digest sent──► sent ──owner answers──► answered ──owner opts to publish──► published
   └──────────────── operator or owner ───────────────► dismissed | spam
```

**Turn**

```
 running ──gate passed or repaired──► committed   (consume only for charged LC2)
     ├─────gate failed twice────────► fallback    (reservation released, charged = false)
     └─────error or deadline────────► failed      (reservation released)
```

### 3.8 Retention

| Data | Default | Reason |
|---|---|---|
| Private originals (`private/drafts/…`) | Deleted 90 days after publish, 14 days after reject or cancel | They carry camera metadata and are the largest disk consumer |
| Abandoned drafts and their uploads | Deleted after 30 days idle | Disk |
| Leads | 12 months, then delete rows and contact-bearing derivatives | Personal data minimisation |
| Chat turns | 12 months; `user_text` is scrubbed of phone numbers and emails at write time | Same |
| Ledger, attributions, audit, identity claims | Kept | Integrity |

Purge asker contacts, private questions/replies, completed outbox payloads, auth logs and operator copies on completion or expiry under a documented maximum retention schedule. Include frozen manifests, old snapshots and backups in deletion/restore procedures. Retain only necessary pseudonymous integrity records. Lead capture and question follow-up collect personal data from the public. The consent notice wording and retention periods should be checked against Vietnam's personal data rules before broker launch (§9 D-9). This plan is not legal advice.

---

## 4. Godot walkthrough ↔ Mira chatbox integration contract

### 4.1 Embedding model

The listing page is a Next.js page on the app origin. The walkthrough is the existing Godot shell, loaded in an `<iframe>` from the tours origin. **Mira is a React drawer in the parent page**, not inside the Godot shell.

| Why the chat lives in the parent | Consequence |
|---|---|
| The session cookie, the quota and the turn API are on the app origin. Nothing with credentials runs on the tours origin. | The tour bundle stays a static, cacheable, credential-free artefact. |
| One conversation serves the listing page and the walkthrough. Entering the tour does not reset the chat. | The drawer is mounted once at page level. |
| The iframe is a hard keyboard boundary: keys typed in the chat never reach the Godot canvas. | The `typing()` guard in the HUD (`web/godot-controls.js:303`) does not need to know about the chat. |
| The HUD stays small and self-contained. | The standalone build keeps working on the private tailnet exactly as today. |

The cost is a message bridge, defined in §4.3.

**Fullscreen.** The parent requests fullscreen on the wrapper element that contains both the iframe and the drawer, never on the iframe, so the drawer remains visible. iPhone Safari has no element fullscreen; there the page uses a fixed full-viewport layout (`100dvh`), which is the default mobile presentation anyway.

### 4.2 Page anatomy and boot sequence for `/p/[slug]`

Server-rendered, useful before any script runs:

```
┌───────────────────────────────────────────────────────────────┐
│ Title · location · price (confirmed facts only)               │
│ ┌──────────────────────────────┐ ┌──────────────────────────┐ │
│ │ Poster of the tour           │ │ Facts panel              │ │
│ │ [ Enter 3D tour · 61 MB ]    │ │  confirmed  ✓ value      │ │
│ │ 12 photos · video            │ │  excluded   ✕ owner note │ │
│ │                              │ │  not listed · ask owner  │ │
│ └──────────────────────────────┘ │ Plan badge: verified /   │ │
│ Photo gallery (originals)        │   estimated + source     │ │
│ Walkthrough video                │ [ Contact about this ]   │ │
│                                  └──────────────────────────┘ │
│ Mira: quick-answer chips · input                              │
│ "List your own apartment — first 3D tour free"                │
└───────────────────────────────────────────────────────────────┘
```

Boot sequence, started only by the visitor's tap:

1. **Probe.** Check WebGL2. For Zalo, Facebook and TikTok WebViews default to gallery/video, copy link and external browser instructions with explicit try-3D if capable. UA hints alone are inconclusive. Consider `navigator.deviceMemory` and `connection.saveData` where present.
2. **Disclose.** The button shows the download size. On a metered or slow connection the page asks once more before starting.
3. **Mount** the iframe at `<TOURS_ORIGIN>/tours/<listing>/<sha>/godot/index.html`.
4. **Progress.** Show indeterminate loading until ready. The inlined HUD has no Godot loader callback. Use parent timeout, retry/remount and canvas context-loss handling.
5. **Fallback.** If the probe fails, the load errors or WebGL context is lost, the page keeps the photos and video and offers "open in your browser". Mira and lead capture work without the tour.

The verified-plan badge reads only safe plan fields in the current dossier. `verified` requires the identity check in `AGENTS.md:8` to have been recorded by the operator; otherwise the badge says the layout is estimated. The page always states that 3D dimensions are estimates, not survey data (`aaa/README.md:3`).

Google sign-in is blocked inside most in-app web views, so email OTP is the primary method there and Google is offered only in real browsers.

### 4.3 The `mirasa.tour/1` bridge

A small `postMessage` protocol layered on the existing HUD bridge (`docs/HUD.md:18-28`). Envelope:

```ts
type Envelope = { p: "mirasa.tour/1"; t: string; id?: string; n?: string /* required except hello */ } & Payload;
```

**Handshake and trust**

1. The shell loads. If `window.parent === window` it is **standalone**: no bridge, no Mira button, no supply CTA. `aaa/godot-web-test.mjs` keeps passing unchanged.
2. Framed, the shell fetches `/hosts.json` from the tours origin (a short-cached list of allowed parent origins, outside the immutable bundle so a domain change needs no republish) and posts `tour.hello` to each allowed origin by exact `targetOrigin`.
3. The parent accepts a message only when `event.origin === TOURS_ORIGIN` and `event.source === iframe.contentWindow`. It replies `host.ready` with a fresh nonce.
4. Shell accepts ready only from `window.parent` at an exact allowlisted origin. Register listeners before mounting/hello, retry hello within a bounded startup window and reuse the nonce on duplicate hello. Bind each handshake to one fresh frame instance, destroy on navigation, timeout or unmount. Reject null origins. Use exact targetOrigin both ways, strict versioned schemas, bounded payloads, origin, source and nonce on all later messages. No cookies, URLs or chat in the protocol. Buffer ready and initial state until both handshake and attachTour succeed. Validate IDs against this bundle and replay current pause state after remount. No DOM access across origins.

**Tour → host**

| Type | Payload | Source in the HUD |
|---|---|---|
| `tour.hello` | `{ v, engine }` | new |
| `tour.ready` | `{ views: [{id,label}], photos: [{id,label,view}] }` | `attachTour` spec (`web/godot-controls.js:5`) |
| `tour.state` | `{ view_id, period, lights, curtains, paused, pause_reasons, map_open }` on change, at most 4 per second | `syncTour` (`web/godot-controls.js:46-54`) |
| `tour.ui` | `{ event: "mira_button" \| "cta_click" \| "photo_opened" \| "modal_open" \| "modal_close", photo_id? }` | HUD click handlers |
| `tour.ack` | `{ id, ok, error? }` | reply to a command |
| `tour.error` | `{ code: "webgl_lost" }` | loader and canvas events |

**Host → tour**

| Type | Payload | Maps to |
|---|---|---|
| `host.ready` | `{ n, locale, features: { mira, cta } }` | — |
| `cmd.pause` | `{ id, reason: "chat-input" \| "host", on }` | pause-reason set (§4.4) |
| `cmd.jump` | `{ id, view_id }` | `viewIndex(view)` then `command('jump', i)` (`web/godot-controls.js:185`, `:76-81`) |
| `cmd.open_photo` | `{ id, photo_id }` | `open("gallery","close")` then `view(i)` lightbox (`web/godot-controls.js:214`) |
| `cmd.close_overlays` | `{ id }` | `closeViewer()` if shown, then `close()` and `setMap(false)` |

Commands require unique IDs, ack timeout and deduplication. Omit `cmd.set`. Lights and curtains are toggles. Map, pause and dialog changes must emit from the HUD handlers too. Godot `syncTour` reports only period, lit, closed and view index. Defer jumps while a native select or dialog is active.

Identifiers:

- **`view_id`** is tuple element `unit.views[i][0]`, for example `living_dining`. Unknown ids return `tour.ack { ok: false, error: "unknown_view" }`.
- **`photo_id`** is the full 64 hex characters of the photo's SHA-256, taken from its `src` (`photos/<sha256>.jpg`, `aaa/photos.py:31-32`). It is stable for as long as the file is.

**The engine needs no change.** `web_action` already handles `jump` regardless of pause state and `pause` already clears held keys (`aaa/main.gd:83-107`). The in-frame adapter belongs in the three HUD files. Framed boot configuration belongs in the packager.

### 4.4 Pause and input rules

Today a single `openModal` variable drives `command('pause', …)` (`web/godot-controls.js:151-176`). With a chat input, closing the photo viewer would resume movement while the visitor is still typing. The fix is a reason set:

```js
const pauseReasons = new Set();              // 'modal' | 'chat-input' | 'host' | 'hidden'
function setPause(reason, on) {
  const was = pauseReasons.size > 0;
  on ? pauseReasons.add(reason) : pauseReasons.delete(reason);
  const now = pauseReasons.size > 0;
  if (!was && now) release()               // clear stick and release pointer capture too
  if (was !== now) command('pause', now);    // only on the 0 ↔ 1 edge
}
```

| Event | Action |
|---|---|
| Chat input gains focus | `cmd.pause { id, reason: "chat-input", on: true }` |
| Chat input loses focus, or the drawer collapses to the pill | `cmd.pause { id, reason: "chat-input", on: false }` |
| HUD modal opens or closes | `setPause('modal', …)` (replaces the direct calls at `:160` and `:173`) |
| Page hidden (`visibilitychange`) | `setPause('hidden', …)` |
| Mira issues `cmd.jump` while paused | Executes unless a dialog or native select is active. The room changes behind the drawer; movement stays paused. |
| Visitor taps the canvas | With sheet collapsed, focus moves to the iframe and only the chat reason clears. The page never moves focus on its own. |

The blur handler (`web/godot-controls.js:125`) only releases the stick. Also hold a local blur reason until frame focus returns, ignore movement while paused and clear pointer capture. Preserve `#room` native keyboard handling (including Escape before global shortcuts), guide/gallery Tab trap and Esc priority viewer → dialog → map. Suppress `focusGame()` during host focus, including bubbling HUD button clicks. Guard exporter startup autofocus when framed (validated packaging-time shell config override, standalone unchanged). Use `ExpertChat` manual focus. Do not steal focus for replies or commands. On explicit return to tour, collapse, clear host reasons and focus the active dialog control or canvas. Resync on visibility and focus changes.

### 4.5 Drawer behaviour

| State | Desktop (≥ 900 px) | Mobile |
|---|---|---|
| `closed` | A Mira button in the HUD tool row | Same |
| `peek` | Not used | A bar above the bottom safe area: last answer in one line, chips |
| `half` | A 380 px panel docked right; the iframe narrows once | A bottom sheet at 45 % height, movement paused |
| `full` | Not used | Sheet at 85 % height |

- **Touch.** Closed leaves stick, dock and right-side swipe area unobstructed. Peek must avoid controls or collapse to the toolbar button. Half/full hold `host` pause independently of input focus, offer explicit return, and collapse before opening a photo. Never intercept swipes outside the visible sheet. Parent Esc collapses only when focus is in the parent.
- **Never opens itself.** It opens on the Mira button, a chip or a submitted question. Supply prompts use the HUD's own one-at-a-time nudge (`web/godot-controls.js:278-288`), not the drawer.
- **Mobile keyboard.** The sheet follows `visualViewport` so the input sits above the keyboard. The iframe is not resized on mobile, because the export uses the adaptive canvas policy (`aaa/export_web.py:67`) and every resize reallocates the framebuffer.
- **Desktop resize** happens once per open or close, with no width animation on the iframe.
- **Safe areas** reuse the HUD's variables (`web/godot-hud.css:7-8`) and breakpoint (`:200`).

Entry points: a `#mira` button added to `.hud-tools` (`web/godot-hud.html:20-30`) posts `tour.ui { event: "mira_button" }`. When the tour is not running, the parent shows its own Mira control. Only one is visible at a time.

### 4.6 From an answer to a tour command

Mira never emits a command as text. A tool call produces a host **effect** (§5.2), which arrives as a `host` message part:

```ts
{ type: "host", kind: "tour.command",
  payload: { effect_id: "…", cmd: "jump", view_id: "kitchen" } }
```

The parent's `TourBridge` executes an effect:

- **once on explicit user action** on a fresh committed part. History, automatic retries, failed turns and stale bundles never run effects. Deduplicate by `effect_id`;
- **only after validation** against the bundle manifest on the server and again by the shell;
- **as a chip when the tour is not running**: "See the kitchen in 3D" boots the tour on tap and then jumps, which keeps the start behind a user gesture;
- **in the page gallery** for `open_photo` when the tour is not running, using the same photo id.

### 4.7 Changes to the HUD files

Owned by slice A4 (§8), scheduled after the photorealism lane merges because that lane is active in `aaa/` now.

| File | Change |
|---|---|
| `web/godot-controls.js` | Pause-reason set; bridge module (handshake, router, `jumpTo(viewId)`, `openPhoto(photoId)`, `tour.state` from `syncTour`); Mira button; CTA |
| `web/godot-hud.html` | `#mira` in `.hud-tools`; supply CTA in a new shared guide footer (existing `.hud-foot` is keyboard only) |
| `web/godot-hud.css` | Button and CTA styles |
| `docs/HUD.md` | The bridge section; the untested-on-iPhone note stays until a physical test is recorded (`:77`) |
| `app/tests/tour-bridge.spec.ts` | Framed integration tests. Run the existing `aaa/godot-web-test.mjs` unchanged. |
| `aaa/main.gd`, `aaa/export_web.py` | **No change** |

Show the supply CTA only with authenticated handshake and `features.cta`. A click posts a fixed event and the parent opens its own `/create`. Standalone tours show neither control.

### 4.8 Anonymous visitors and the 10-message allowance (OD-4)

The rule: **no unauthenticated request can cause a model call.** Visitors still get answers, because most questions about a listing are lookups.

| | Anonymous visitor | Signed-in account |
|---|---|---|
| Page, photos, video, 3D tour | Yes | Yes |
| **Quick answers** (Tier 0): chips and fully matched questions about listed facts; room and photo jumps | Yes. Zero model tokens. | Yes. Free, not counted. |
| **Free-form Mira** (LC2) | Prompt to sign in. Retain input locally for explicit resubmission after sign-in. | 10 messages |
| Lead form | Yes, behind Turnstile | Yes |
| Send a question to the owner | Yes, behind Turnstile; optional email for the answer | Yes |

**Tier 0, the deterministic answerer** (`POST /api/mira/quick`):

1. Normalise the text (lowercase, strip Vietnamese diacritics, collapse spaces).
2. Match against `listing_fields.detect_vi` and `detect_en`, and against view and photo labels.
3. For each matched field return a card rendered from the dossier by state: the confirmed value with its caveat; the stated exclusion, an explicit privacy notice for withheld data or "not listed yet" for unknowns. Confirm forwarding only after durable capture.
4. For a matched room or photo return a tour command effect.
5. Partial, ambiguous, mixed and unmatched questions never count as fully answered. Route unresolved parts through §5.3.4. Offer sign-in and contact independently.

It is a table lookup. It cannot invent a value because it has no generator.

**Counting.** A message is charged only when an LC2 turn commits with a verified answer (`passed` or `repaired`). For signed-in users the executor tries Tier 0 first; a complete unambiguous match is answered free. Fallbacks, budget refusals and errors are never charged. The drawer shows the remaining count.

**After the tenth message** Tier 0, lead capture and ask-the-owner keep working. Paid top-ups are a later `expert-commerce` addition (§3.2).

**Budgets.** Before any model call, `llm_budget_take` must succeed for the global day and for the listing day (§3.1). When a budget is exhausted Mira says the assistant is resting and continues in Tier 0. A viral listing therefore cannot spend more than its daily cap.

Public endpoints and what each can cost:

| Endpoint | Model call | Writes | Guards |
|---|---|---|---|
| `POST /api/mira/quick` | Never | Unresolved questions via the same guarded write as `/api/questions` | 30 per minute per visitor and address, §5.3.4 on writes |
| `POST /api/leads` | Never | One row, deduplicated per contact per day | Turnstile, 5 per hour per address, consent required |
| `POST /api/questions` | Never | One active row per equivalent question | Turnstile, 5 per day per visitor per listing |
| `POST /api/mira/turn` | Yes | Turn, reservation | **Session required**, quota, budgets, 6 per minute per account |

### 4.9 The guinea-pig page: `/p/zr3-1615`

The page and Mira read one thing: the listing's current `mirasa.listing/1` dossier. The sample for the owner's unit is in §3.4.7. In short:

| State | Fields | What the visitor sees |
|---|---|---|
| **Confirmed** | Rent 15,000,000 VND per month; deposit 1 month; 3 months paid in advance; 2 bedrooms, 2 bathrooms; 74.6 m²; Zurich 3, Vinhomes Ocean Park, Gia Lâm, Hà Nội; floor 16, unit 1615; plan verified against the published ZR3 sheet, stack CH15 | The value, with its provenance on hover or tap |
| **Excluded** | Taxes and fees are not included. The renter deals directly with building management. | The owner's sentence, attached to the price everywhere the price appears |
| **Unknown** | Management fee, minimum lease, availability date, pets, parking, furnishing and what is included, balcony and door directions, utilities, foreigner registration | "Not listed yet", with an ask-the-owner button |

Derived values come from code, never from the model. The move-in total is (1 + 3) × 15,000,000 = **60,000,000 VND**, always shown with the taxes-and-fees exclusion.

The page head carries the JSON-LD and Open Graph projection from §3.4.8.

Before this page is public, three existing repo warnings must be cleared: the appliance wordmark is removed from the scene (`aaa/README.md:62`); the published photos and video carry no camera metadata (`aaa/README.md:140`, handled by §7.2); and the tour has been tried on a physical iPhone (`aaa/README.md:49`).

---

## 5. Mira conversational flows and tool contracts

### 5.1 One executor, two skills

Both chat surfaces go through the same `executeVerifiedTurn`, modelled on Nobitax's executor (N4). The public skill is `mira.listing`; the intake skill is `mira.intake`. A later Atum route calls the same function (§8.6).

```
POST /api/mira/turn { conversation_id, client_turn_id, text }
 1  Authenticate and authorize account, surface, resource, revision and consent.
    Bound body, check Origin, apply rate limits, start one deadline at ingress.
 2  Normalize and scrub before storage. Stable request key from channel, conversation
    and original turn ID. Bind a separate input HMAC to content, locale and scope.
 3  Admit once under lock. Running duplicate → pending, conflicting input → 409.
    Replay terminal results only after current access, privacy and revision checks.
 4  Tier 0 complete? Commit deterministic answer, free. Persist unresolved listing
    requests and enqueue owner delivery under §5.3.4 even on refusal or fallback.
 5  For LC2 reserve one chat_message (2 min) atomically with running turn.
    Insufficient → terminal quota response. No outbound work before commit.
 6  Before EACH physical model dispatch, recheck scope and reserve cost (§5.1).
 7  STAGE A · writer, Vietnamese          ≤ 4 tool rounds; tools return FACTS to the model
                                          and queue EFFECTS for the host
 8  PRIVATE GATE  verifyDraft(draft, factsSeen, dossier)
        fail → one repair through expert-runtime → gate again
        fail → honest fallback · release reservation · status 'fallback'                           ► done
 9  STAGE B · localizer                   only when locale ≠ vi; tokens preserved;
                                          verifyLocalization; fail → checked fallback in that locale
10  RENDER, zero model                    tokens → dossier display strings and caveats
11  COMMIT, one transaction: check running, deadline, live consent and revision,
    store verified canonical output, validated parts and version, consume the hold,
    mark charged, persist any additional unresolved questions and corresponding outbox.
12  Return a completion-only execution    no draft text leaves the server before step 11
```

Invariants, each from a Nobitax review finding:

| # | Invariant | Origin |
|---|---|---|
| I1 | **Verify privately; show only the committed answer.** The UI receives status events ("checking the listing"), never draft deltas. `expert-runtime` emits deltas before verification, so the host discards them and returns `createCompletionOnlyExecution`. | `ASTRA_PLAN_REVIEW_R1.md:33-41`; Nobitax `executor.ts:1341` |
| I2 | **The fallback states no facts and costs nothing.** | `executor.ts:989-1020`, `gate.ts:272` |
| I3 | **A failed translation never falls back to the other language's draft.** It falls back to a checked message in the requested language. | `ASTRA_PLAN_REVIEW_R1.md:33-41` |
| I4 | **Model facts and UI cards are separate objects.** The model never sees a card payload; no card is filled from model text. | `ASTRA_TAX_AGENCY_AUDIT_R1.md:25` |
| I5 | **Replay identity is server-derived**, and history is scoped to one surface and one listing or draft. | `ASTRA_TAX_AGENCY_AUDIT_R1.md:26` |
| I6 | **The zero-model path invents nothing.** Tier 0 is a lookup. | `ASTRA_TAX_AGENCY_AUDIT_R1.md:32` |
| I7 | **Few tools, stable prefix.** Six listing tools and four intake tools; the system prefix is byte-stable for prompt caching. | `ASTRA_PLAN_REVIEW_R1.md:143-158` |

**Use of `expert-runtime`.** As in Nobitax (`executor.ts:238-267`), a runtime skill wraps the draft: its verifier is the private gate, a `repair` verdict triggers exactly one repair call (`types.ts:40-54`), and a second failure routes to the fallback. Use `createExpertRuntime({skills,onUsage}).run({skillId,scope,writer,repair,signal}).completed` with `kind:"ordinary-private"` plus appId, accountId and conversationId. Writers return `{textStream,usage}`. Treat `repair_limit_exceeded` and any writer, verifier or accounting error as fallback. Keep evidence request-local. SDK usage callbacks are per writer/repair, so meter inner calls separately. The web adapter returns a React `ChatExecution` synchronously with no-op subscribe and completed promise of committed parts. The SDK controller allocates a new requestId on retry. Follow `retryOf` back to the original stable client turn ID across retries and reconnects.

**Models and budget.**

| Stage | Default route | Settings |
|---|---|---|
| A · writer | `openai/gpt-6-luna` | temperature 0.1, zero retention, no provider fallback (Nobitax `lc2-pipeline.ts:26-28`, `:111-127`) |
| Repair | `google/gemini-3.8-flash` | Same |
| B · localizer | `google/gemini-3.8-flash` | Same; skipped for Vietnamese (`lc2-pipeline.ts:969`) |

**Time and cost.** One 20 s ingress deadline, including tools, retries, SQL and settlement. Sub-budgets of at most 11 s writer, 4 repair, 4 localization and 1 reserved for commit, each clipped to remaining time. Propagate the abort signal through every call and bound DB waits. On error, budget denial, withdrawal, expiry, changed revision or abort, discard effects, release held credit and save a terminal safe response under lock. On ambiguous commit read back first. A late result cannot overwrite a terminal turn. Reaper handles process death. No DB locks over network calls.

For each stage/round/attempt create a unique call key, lock/upsert budget rows in fixed order global then listing (intake uses account scope), same Vietnam day. Authorize both or neither with a conservative rounded-up upper bound from approved model pricing, bounded input, maximum billed tokens including reasoning and fees. Reject missing bounds. Commit the usage reservation before dispatch. Never dispatch twice for a duplicate key. Reconcile once to actual on the original day, retain the upper bound on uncertain outcome or missing usage, even on free fallback. SDK `buildOpenRouterChatRequest` omits temperature for reasoning models, sets `data_collection:"deny"` for `zeroRetention` and disables fallback when requested. Verify effective endpoint retention and actual serialized parameters before enabling. Fail closed on an unsupported route.

**Prompt projection.** Stable rules and schema prefix, state-only field map, approved view IDs and opaque media aliases. Append at most six same-channel, same-revision verified intents/token plans and sanitized visitor intent. No raw dossier, slug, unit (even exact), location card, URL, filename, private keys, owner prose, original chat history or transport IDs. Normalize Unicode and redact names, addresses, exact unit variants, contact and identity numbers before persistence or egress. Project only allowlisted intent terms and safe typed values when uncertain, otherwise use the local path. Apply the same projection to serialized tool results, repair input (never echo a rejected draft), localization, telemetry and errors. Do not expose secrets, PII or raw provider errors.

### 5.2 Facts and effects

Every tool returns two things that never mix.

```ts
type ToolResult = {
  toModel: unknown;        // compact facts, serialised into the tool message
  effects: HostEffect[];   // cards and tour commands, queued for the host; never serialised to the model
};
```

**Tokens** are how the writer refers to a fact without restating it:

| Token | Rendered from | Example |
|---|---|---|
| `{{fact:<field>}}` | `display_*` of a `confirmed` or `excluded` fact, plus its note where one is attached | `{{fact:list_price}}`, `{{fact:taxes_and_fees_included}}` |
| `{{calc:<name>}}` | A value computed by code from confirmed facts | `{{calc:move_in_total}}` |
| `{{unknown:<field>}}` | A fixed "not listed yet" phrase for an `unknown` field, or "not shown publicly" for a `withheld` one | `{{unknown:management_fee_vnd}}` |
| `{{faq:<id>}}` | An owner-written answer, shown as the owner's words | |
| `{{view:<id>}}`, `{{photo:<id>}}` | The label from the tour manifest | `{{view:kitchen}}` |
| `{{caveat:dimensions}}` | The standing estimate notice | |

The writer sees only approved typed values for reasoning but must write the token. Digits in its text are rejected by the gate (G2), so a number on screen always comes from the dossier.

**Public skill `mira.listing`: six tools**

| Tool | Input (zod) | To the model | Host effect |
|---|---|---|---|
| `get_listing_facts` | `{ fields: FieldKey[] }` (max 8) | Per field: `state`, `provenance`, `token`, optional safe typed `value_for_reasoning`, caveat IDs | `fact.card` for each `confirmed` or `excluded` field, built from the dossier |
| `compute_cost` | `{ kind: "move_in" \| "monthly" }` | `token` and `value_for_reasoning`, or `unknown` naming the missing input | `calc.card` |
| `jump_to_room` | `{ view_id: string }` | `{ ok, label_token }` or `{ ok: false, reason: "unknown_view" }` | `tour.command { cmd: "jump", view_id }` |
| `open_photo` | `{ photo_id: string }` | `{ ok, label_token }` | `tour.command { cmd: "open_photo", photo_id }` and a thumbnail strip |
| `capture_lead` | `{ intent: "viewing" \| "question" \| "offer" }` | `{ ok: true, state: "form_shown" }` | `lead.form`, prefilled with the intent and the current room |
| `record_unanswered_question` | `{ field_key?: FieldKey }` (original scrubbed question comes from the host) | `{ ok: true, token }` | `question.card` with a notify-me opt-in |

Contract notes:

- **`capture_lead` never carries contact details.** The form posts name, phone or email and the consent tick straight to `POST /api/leads`. The model learns only that a form was shown. A phone number typed into chat is masked in step 3 and the form is offered.
- **`jump_to_room` and `open_photo` validate against the bundle manifest** on the server. An invalid id is a tool error the model can recover from, never an effect.
- **Identical tool calls in one turn** are de-duplicated by an opaque server key, and the loop stops after four rounds (Nobitax `lc2-pipeline.ts:861`).
- **Owner-written text stays out of model context.** Resolve only eligible published FAQ IDs through exact matching. Treat all tool outputs as proposals. Rebuild effects from validated IDs and host data only after verification. Discard abandoned rounds, dedupe actions, reject extra keys or invalid arguments, and never let tool calls send messages or mutate facts.

Delivered message parts (SDK `packages/react/src/types.ts:29-34`), rendered through `renderMessagePart` (`:122-126`):

```ts
[ { type: "text", text: "<rendered answer>" },
  { type: "host", kind: "fact.card",     payload: { field: "list_price", … } },
  { type: "host", kind: "tour.command",  payload: { effect_id, cmd: "jump", view_id: "kitchen" } },
  { type: "host", kind: "question.card", payload: { question_id, field: "management_fee_vnd" } } ]
```

### 5.3 Grounding, the private gate and escalation

#### 5.3.1 Gate rules

**Closed answer grammar.** The writer and localizer return only a bounded ordered list of approved template IDs and typed tokens. No arbitrary prose, connective, negation, qualifiers or HTML. Each template renders a complete labelled clause from current host data. Bind every claim to field, value, polarity, currency, unit, period, caveats and authorized resource revision. Compute requested intents independently. If coverage or relevance is uncertain, render only independently verified clauses and escalate the residual question. Intake uses only guidance/card IDs, with no property assertions. Run these checks on Stage A, repair and Stage B.

| Rule | Check | On failure |
|---|---|---|
| G1 Token validity | Every token resolves in this dossier version, the calc registry or the bundle manifest, and refers to turn-local evidence from authorized tools, including exact state and intended clause | Repair |
| G2 No free numbers | No digit, and no currency or unit word (`triệu`, `tỷ`, `tr`, `million`, `%`, `m²`, `km`, `phút`) outside a token | Repair |
| G3 Field coverage | A field detected in the **visitor's text** whose state is `unknown` or `withheld` must appear as `{{unknown:T}}`. A field detected in the **draft** must carry a token for that field. | Repair |
| G4 Forbidden claims | Guarantees and promises (`cam kết`, `đảm bảo`, `chắc chắn`), negotiability, availability, legal or tax advice, safety superlatives; any phone number, email or URL | Repair |
| G5 Leakage | Tool names, JSON, prompt fragments, malformed tokens | Repair |
| G6 Shape | At most 900 characters; Vietnamese at Stage A | Repair |
| G7 Dimension caveat | When an area or dimension token is present, `{{caveat:dimensions}}` is appended by code | Auto-fix, not a failure |

Localization must preserve ordered semantic clauses, state and references exactly. Reject any added, missing, reordered or contradictory claim, then render locked locale copy. Validate final parts against their strict schemas before commit and on replay. Limit output length after expansion without truncating caveats. No unsupported sentence can pass by avoiding a keyword.

#### 5.3.2 What Mira says in each case

| The visitor asks about | Mira |
|---|---|
| A `confirmed` field | States it through the token, with its caveat. A fact card appears. |
| An `excluded` field | States the exclusion in the owner's wording. For ZR3-1615: taxes and fees are not included, and the renter deals directly with building management. Does not soften it or guess an amount. |
| A `withheld` field | Says it is not shown publicly and offers the contact form. |
| An `unknown` field | Says plainly that the owner has not listed it, records the question, offers to notify the visitor when the owner replies. Never estimates, never quotes "typical" figures for the building. |
| Something outside the registry | Same: honest, recorded as free text, sent to the owner. |
| A room or a photo | Jumps or opens it, and names it through a label token. |
| Wanting to rent, view or negotiate | Shows the lead form. Does not negotiate and does not speak for the owner. |
| Advice on contracts, tax or law | Declines briefly and offers the contact form. |

#### 5.3.3 The honest fallback

When the gate fails twice, or anything errors, the visitor gets a fixed message per locale: Mira could not answer that reliably, here is how to ask the owner, here is the contact form. No facts, no charge, and the turn is stored as `fallback` for review.

#### 5.3.4 Unanswered questions: capture, owner notification, reply (OD-7)

```
 visitor asks ──► Mira answers honestly ──► question recorded ──► owner notified
                                                                        │
 asker notified ◄── answer stored ◄── owner replies in the app ◄────────┘
        │                  └── optional: becomes a confirmed fact or FAQ entry
        └── the next visitor asking the same thing gets the confirmed answer
```

1. **Capture by code.** At admission, compute unresolved intents independently of tools (including unclassified text, partial matches, missing calculation inputs and withheld requests). Persist sanitized question, asker and owner outbox together under the listing lock. Include a generic privacy-safe request for withheld fields, never the hidden value. Recheck at commit and idempotently add any gaps. Use the same path for quick answers, LC2, errors, quota and budget refusals. A free-text question needs no model token. Deduplicate only equivalent active questions on the partial index, never merge distinct subquestions by field alone. Lock the listing before joining or closing a question. A later inquiry can reopen as a new row after private answer, dismissal or fact change.
2. **Hygiene.** Disclose forwarding in the composer. For anonymous typed questions require Turnstile before accepting a write, retain input locally for retry on failure. Static chips alone can preview facts. Limit new questions before acceptance, five per asker/listing/day plus IP limit. Explicitly report refusal or storage failure, never claim delivery. Beyond 50 open, alert and batch, never silently discard accepted questions. Remove PII and URLs, cap at 500 characters. Hold ambiguous text for safe clarification. Per-asker access is session-bound. Require explicit opt-in and verified destination for follow-up.

3. **Owner notification through one port.**

   ```ts
   interface NotifyPort {
     send(input: { recipient: {accountId:string} | {questionId:string; askerKey:string}; template: string; payload: unknown; dedupeKey: string }): Promise<void>;
   }
   ```

   `send` writes a `notification_outbox` row. The worker resolves the channel in a configured order: **`atum` first** when the account has an Atum link (delivered with `createAtumBotClient`, SDK `packages/atum/src/bot-api.ts:97`), then **`email`**. Day 1 registers only the email channel (Resend, or SMTP through the same `MailPort`), so "Atum first" is an entry in a list, not a rewrite. The first question on a listing is sent at once; later ones are batched into a digest, at most one per listing every six hours. Lock the listing when scheduling. Include every pending question by ID and close a claimed batch before adding later arrivals. Mark sent only while still open. Use a fresh dedupe key per batch and one key per question/asker/answer revision.
4. **Owner reply.** Email contains an app link only. GET is inert. Require normal sign-in, verified active account, exact Origin and CSRF protection for POST. Under lock verify current listing ownership, matching listing/question, open or sent state and expected dossier version. Never treat a URL or message token as authority. An owner can answer privately, explicitly publish a previewed field/FAQ (default off), or dismiss.
5. **One answer transaction.** Bind an idempotency key to actor, question and payload. Check existing result first, reject conflicting retries, stale versions, wrong field and privacy changes. On explicit promotion only, validate against §3.4.5, derive provenance `owner_qa_reply` and question reference, supersede only the expected current fact or publish a separately reviewed sanitized FAQ, rebuild the dossier and mark published. Otherwise store a private answer. Never copy asker text directly to FAQ. No model extraction from free text. Queue each authorized asker once. Roll back together on error.
6. **Asker notification.** An email with the owner's answer and a link back to the listing. In the app, the conversation shows "the owner answered your question" the next time it is opened.
7. **Owner text is shown as the owner's**, attributed, escaped and length-capped. No model rewrites it.

Reply by answering the email directly, and signed one-click reply links, are deferred. Both add an inbound trust boundary that Day 1 does not need.

### 5.4 Broker and landlord intake (`/create` → `/intake/[draftId]`)

`/create` explains the offer (first 3D tour free), then sign-in with Google or email OTP. Verification runs `account_complete_signup` (§3.3) and opens a draft.

**The forms are the source of truth; Mira guides.** Every value is written by a validated card the lister confirms. The whole intake can be completed with the model switched off, which is also what happens when a budget is exhausted.

The checklist is `AGENTS.md:6`, in its order:

| Step | Card | Fields | Rule |
|---|---|---|---|
| 1 | `location` | Development or street address, city, tower or building, floor, unit including any letter suffix | Asked **in a single turn** (`AGENTS.md:6`). Posted directly to the server. |
| 2 | `media` | Room photos; one slow continuous walkthrough with doorway transitions; an existing plan if they have one | Resumable upload (§2.5). Guidance on how to film: slowly, one continuous take, pause in each doorway, walk the route back, mind mirrors (`AGENTS.md:12`). Missing items do not block; `pipeline/intake.py:54-55` lists what to request. |
| 3 | `property` | `living_area`, `bedrooms_total`, `bathrooms_total_integer`, `furnishing_level` and itemised furniture and appliances, `balcony_direction`, `main_door_direction`, renovation notes | Optional. Anything left blank is published as `unknown`, never guessed. |
| 4 | `terms` | Lease or sale; `list_price`; for a lease `deposit_months`, `advance_payment_months`, `min_lease_months`, `taxes_and_fees_included` with `fee_responsibility_note`, `management_fee_vnd`, `pet_policy`, `parking_policy`, `foreigner_registration_supported`; for a sale `legal_status` | Each answer becomes a `confirmed` or `excluded` fact with provenance `owner_intake` at publish. "No" and "not included" are recorded as `excluded`, which is different from leaving the question blank. |
| 5 | `privacy` | How precisely the unit is shown publicly: exact, floor band, hidden | Default `floor_band` for brokers |
| 6 | `review` | Summary; rights attestation; consent | Submit reserves one tour credit |

**The exact unit never enters a model prompt or a search query.** The location card posts to `PATCH /api/intake/<draft>/site`. The intake skill sees `unit: "provided"`. This extends the pipeline's own rule that the plan query omits the unit (`pipeline/intake.py:48-50`, asserted at `pipeline/test_intake.py:31`).

**Intake skill `mira.intake`: four tools**

| Tool | To the model | Host effect |
|---|---|---|
| `get_intake_state()` | Which fields are present or missing (names only), media counts, the step computed exactly as `pipeline/intake.py:33-41` | — |
| `show_intake_card({ card })` | `{ ok }` | `intake.card` for `location`, `media`, `property`, `terms`, `privacy` or `review` |
| `explain_capture({ topic })` | A guide token | A guide card with locked copy for `walkthrough`, `photos` or `plan` |
| `submit_for_reconstruction()` | `{ ok: false, missing: [...] }` or `{ ok: true, state: "confirm_shown" }` | `submit.confirm`; the lister's tap calls `tour_job_submit` |

Account LC2 turns share the same ten-message allowance on both surfaces. Deterministic intake cards remain free and always available.

**After submission** the lister sees the job state (§3.7). When the operator finds a mismatch, for example the video shows a different unit than the one typed (`AGENTS.md:8`), the job moves to `needs_info` with the operator's question. The lister answers through a structured card in the same thread, and the job returns to `in_progress`.

### 5.5 The submission bundle: `mirasa.intake/1`

Frozen at submit in `tour_jobs.bundle_manifest` with canonical digest, and materialised by `mirasa-ops pull` as:

```
jobs/<jobId>/
├─ listing.json
├─ media/                  originals, flat:  <kind>-<nn>-<asset8>.<ext>
└─ SHA256SUMS
```

```json
{
  "schema": "mirasa.intake/1",
  "job_id": "…", "draft_id": "…", "submitted_at": "2026-12-21T09:00:00+07:00",
  "site": {
    "address": "Vinhomes Ocean Park, Gia Lâm, Hà Nội",
    "building": "Zurich 3",
    "floor": 16,
    "unit": "1615",
    "city": "Hà Nội", "development": "Vinhomes Ocean Park", "tower": "ZR3", "district": "Gia Lâm"
  },
  "trace": { "owner_unit": "1615" },
  "property_type": "ResidentialLease",
  "fields": {
    "list_price":              { "state": "confirmed", "value": 15000000, "currency": "VND", "frequency": "Monthly" },
    "deposit_months":          { "state": "confirmed", "value": 1 },
    "advance_payment_months":  { "state": "confirmed", "value": 3 },
    "taxes_and_fees_included": { "state": "excluded",  "value": false },
    "living_area":             { "state": "confirmed", "value": 74.6, "units": "SquareMeters" },
    "bedrooms_total":          { "state": "confirmed", "value": 2 },
    "bathrooms_total_integer": { "state": "confirmed", "value": 2 }
  },
  "renovation_notes": "",
  "publication": { "unit_precision": "exact", "slug_hint": "zr3-1615" },
  "media": [ { "file": "media/photo-01-3fa9c2e1.jpg", "kind": "photo",
               "sha256": "…", "bytes": 0 } ],
  "lister": { "account_id": "…", "kind": "owner" },
  "attestation": { "rights_notice_digest": "…", "attested_at": "…" }
}
```

Compatibility with the pipeline, without changing it:

- `pipeline/intake.py` reads `listing["site"]` and `listing["trace"]` (`:16-17`) and ignores the rest. `fields` uses the same keys and states as the dossier (§3.4.5), limited to what the lister answered; provenance is added at publish. Never execute the pipeline-generated query blindly. It interpolates `building` and `address` verbatim. Build these from reviewed building/development-only labels, never a raw address containing unit, floor or contact. Hold unsafe values for correction before search. The four required fields (`:7`) are always present because `tour_job_submit` refuses a draft without them.
- `trace.owner_unit` is the unit as the lister typed it. `trace.video_unit`, `source` and `stack` are left for the operator, so a fresh bundle lands on step `lookup_plan` and a later mismatch surfaces as `resolve_identity` (`:28-41`).
- Media extensions are restricted to the pipeline's own sets (`:8-12`), so the inventory it builds is complete.
- Omit original names and personal display names, scrub free text. The bundle contains no phone number or email. Contact with the lister goes through the app.

**Contract test** (CI, offline): build `listing.json` from a fixture draft, then

```
python3 pipeline/intake.py contracts/fixtures/media --listing <generated listing.json>
```

and assert `step == "lookup_plan"`, `missing == []`, `conflicts == []`, and that the unit string does not appear in `plan_query`.

---

## 6. Security, anti-abuse and cost-control threat model

### 6.1 What is scarce

| Resource | Why it is scarce | Hard cap |
|---|---|---|
| The owner's reconstruction time | Each tour is hours of manual Astra work | One active job per account; operator accepts before starting; referral credits beyond five per referrer need review |
| Model spend | Paid per token | No anonymous model calls; 10 messages per account; per-listing and global daily budgets taken before each call |
| Disk and uplink on one small box | 3.2 GiB RAM, home connection | 2 GB per draft; one open draft; free-space guard; edge caching; tap to load |
| Lister and owner attention | Spam destroys the product | Turnstile, de-duplication, digests, rate limits |
| Private media | Camera metadata and home interiors | Private by default; only sanitised derivatives are ever public |

### 6.2 Threats and controls

**Credits and referrals**

| # | Threat | Day 1 control | Residual and later |
|---|---|---|---|
| T1 | Self-referral with a second address | Same account refused by constraint; same canonical identity earns nothing (§3.3 step 4); same device or network held for review | Low |
| T2 | **Referral farming with throwaway addresses** | Disposable-domain blocklist; Turnstile before an OTP is sent; OTP limits per address and per network; automatic reward stops at 5 per referrer and 3 per day, then `held_review`; one active job per account; operator accepts every job; `entitlement_revoke` for clawback | **Material.** A patient person with real mailboxes can earn up to five credits unreviewed. The exposure is five reconstructions that the operator can still decline. Phase 2: switch the qualifier to Zalo-verified (§3.6). |
| T3 | Double grant by retry, replay or race | Idempotency keys; one transaction; account row lock | Covered by concurrency tests (B1) |
| T4 | Spending one credit twice with parallel submits | Balance row lock; unique reservation per draft; one-active-job index | Covered by tests |
| T5 | An app bug or injection mints credits | The public role has no DML on ledger tables and no `EXECUTE` on `entitlement_grant` | Full process compromise still wins; out of scope for Day 1 |
| T6 | A credit is stranded by a rejected job | Release on every terminal edge except publish; nightly drift check | Low |
| T7 | Forcing a referral code onto other people's browsers | First touch only; the reward still needs a new verified identity; caps | Low |
| T8 | Guessing referral codes | Codes are not secrets and unlock nothing | None |

**Chat and model**

| # | Threat | Day 1 control | Residual and later |
|---|---|---|---|
| T9 | **Unauthenticated token drain** | No public endpoint can cause a model call (§4.8). Tier 0 is a lookup. | No anonymous switch |
| T10 | Drain through many accounts | 10 messages each; per-listing and global daily budgets enforced before the call; signup friction from T2 | Bounded by the daily budget by construction |
| T11 | Prompt injection by a visitor | Six validated tools; no secrets or private data in context; the gate; effects validated against the manifest | The worst outcome is a fallback message |
| T12 | Prompt injection through owner-written content | Treated as data, rendered verbatim and escaped, same tool bounds | Same |
| T13 | **Invented price or terms** | Numbers exist only as tokens rendered from the dossier (G1, G2); Tier 0 has no generator | Low; fixture suite in B3 |
| T14 | Plausible qualitative invention | Closed semantic templates and typed claims (§5.3.1) | Test polarity, swapped labels, extra prose and bilingual paraphrases |
| T15 | An unverified draft reaches the screen | Completion-only execution (I1) | None |
| T16 | A hung model call holds a message | 20 s deadline; reservation expires after 2 minutes and is swept | Low |
| T17 | Personal data sent to a provider | Strict projection or no dispatch on all legs (§5.1) | Test actual serialized requests |
| T18 | A runaway loop burns the budget | The budget is taken per call; alert at 80 % (Nobitax watchdog pattern, `llm-spend-watchdog/route.ts:19-78`) | Low |

**Uploads and storage**

| # | Threat | Day 1 control | Residual and later |
|---|---|---|---|
| T19 | Disk exhaustion | Verified accounts only; per-part cap enforced while streaming; 2 GB per draft; one open draft; free-space guard; abandoned drafts deleted | Low |
| T20 | Hostile file content | Extension and magic-byte allow-list; private store; never served from the app origin; never parsed on the server | **The operator's tools parse untrusted media** (FFmpeg, Pillow, COLMAP) on the Mac. Keep them patched; treat a crash on a job's media as a reason to reject it. |
| T21 | Leaked upload token | Bound to one key, one part, a byte cap and a short expiry | Low |
| T22 | Key substitution or pull path traversal | Keys are server-generated UUIDs; omit original names; resolved paths must stay under the root | Low |
| T23 | **Private media or location leaks** | Originals stay private; publish validation fails on any EXIF, GPS or XMP; audio is stripped from the public video; `unit_precision` defaults to a floor band for brokers | A recognisable view or reflection can still identify a home; that is the lister's informed choice at step 5 |
| T24 | Media the lister has no right to share, or unlawful content | Rights attestation; **a human reviews every job before anything is public**; a report link on each listing; `mirasa-ops unpublish` | Depends on operator diligence |

**Web application**

| # | Threat | Day 1 control | Residual and later |
|---|---|---|---|
| T25 | Cross-site request forgery from a sibling subdomain | `Origin` check on every mutation; host-only `SameSite=Lax` cookies; better-auth `trustedOrigins` | Removed entirely by a dedicated domain (D-2) |
| T26 | Script injection through listing content | React escaping; no raw HTML rendering; a strict CSP; tours on a separate cookieless origin | Low |
| T27 | Hostile framing of the tour or the app | `frame-ancestors` on the tour shell; the app refuses to be framed | Low |
| T28 | Spoofed bridge messages | Origin, source window and nonce checks; commands are limited to navigation | Low |
| T29 | Lead and question spam aimed at owners | Turnstile; rate limits; one lead per contact per day; question de-duplication; digests; spam marking; the owner's contact is never shown | Low |
| T30 | Reading another account's leads or drafts | Every account query filters by the session's account in SQL; UUID identifiers; tests per route | Low |
| T31 | OTP abuse: mail bombing or guessing | Limits per address and network; Turnstile; attempt cap; 10-minute expiry | Low |
| T32 | Account takeover through provider linking | Verified Google and local email match, no trusted-provider bypass (§3.1) | Test unverified and conflicting identities |

**Operations**

| # | Threat | Day 1 control | Residual and later |
|---|---|---|---|
| T33 | Ops API reachable from the internet | Separate tailnet listener; `/api/ops/*` and `/api/cron/*` return 404 on the public host; hashed bearer tokens with capabilities; audit log | Low |
| T34 | The wrong export is published to a listing | Site id in the export must match the job; digests verified; idempotent publication key; rollback to the previous bundle | Low |
| T35 | Secret leakage | Env file with mode 600 on the box; `.env.example` only in the repo; the CLI token in the macOS Keychain | Low |
| T36 | Loss of the single host | Nightly database dump and object sync to a second machine; a restore drill before launch | Up to 24 hours of data; downtime until restored |
| T37 | Bypassing Cloudflare to reach the origin | The box has no inbound ports; ingress is the tunnel only | Low |
| T38 | Bandwidth exhaustion from tour downloads | Immutable assets cached at the edge; tap to load; Cloudflare rate rules | See the video terms note in §2.6 |

### 6.3 Rate limits (defaults)

All keys are HMACs of the identifier (§3.1). Limits are in code constants, tunable without a migration.

| Bucket | Key | Limit |
|---|---|---|
| `otp_send` | Address | 3 per 15 minutes, 10 per day |
| `otp_send_ip` | Network address | 10 per hour |
| `signup_ip` | Network address | 5 verified signups per day, then review |
| `mira_quick` | Visitor and address | 30 per minute |
| `mira_turn` | Account | 6 per minute |
| `lead` | Address | 5 per hour |
| `question` | Visitor and listing | 5 per day |
| `upload_init` | Account | 100 per hour |

---

## 7. Operator and Astra concierge fulfilment workflow

### 7.1 Principle

Reconstruction is done by the owner in an Astra session, by hand, following `AGENTS.md` and `aaa/README.md`. **The app never calls a reconstruction model and never automates Astra.** `mirasa-ops` is glue: it moves a job's files to the Mac, moves the finished export back, and makes each state change atomic and auditable.

### 7.2 The CLI

A Node program in `ops/mirasa-ops/`. It speaks HTTPS to the ops API over Tailscale and has no database credentials.

```
mirasa-ops login                                  store the ops token in the macOS Keychain
mirasa-ops queue [--state submitted]              list jobs
mirasa-ops show <jobId>
mirasa-ops accept <jobId>
mirasa-ops reject <jobId> --reason "…"            releases the credit
mirasa-ops pull <jobId> [--dir ~/mirasa-jobs]
mirasa-ops ask <jobId> --question "…"             job → needs_info, lister notified
mirasa-ops review <jobId>                           in_progress → review
mirasa-ops publish --pilot <buildDir>                designated ZR3 owner listing only
mirasa-ops publish <jobId> <buildDir> [--plan verified|estimated] [--facts f.json] [--dry-run]
mirasa-ops rollback <slug> --to <version>
mirasa-ops unpublish <slug> --reason "…"
mirasa-ops referrals --held ;  mirasa-ops referral approve|reject <refereeId>
mirasa-ops grant <accountId> tour_credit <n> --reason "…"
```

**`pull <jobId>`**

1. `POST /api/ops/jobs/<id>/pull` locks the accepted job, assigns the authenticated operator, moves to `in_progress` and returns the frozen manifest plus short-lived signed links. Same operator can resume, concurrent claimants are rejected. Explicit audited reassignment fences stale work by revision.
2. Download to an owner-only fresh job directory outside the repo with generated unique filenames, no symlinks or overwrites. Verify manifest job ID, revision and digest, compare actual sizes and SHA-256 against trusted stored values, write `SHA256SUMS`. Abort on any mismatch.
3. Probe in a restricted local process with file-size, decode and time limits, no network or secrets. Reject unexpected streams, malformed media and external references. Never auto-open documents.
4. **Sanitises a public set** into `<dir>/<jobId>/media-public/`:
   - JPEG with normal orientation: metadata segments removed without re-encoding; only a known safe colour profile retained.
   - JPEG with a rotation flag, HEIC, PNG, WebP, AVIF: re-encoded to JPEG with the rotation applied. The gallery requires JPEG (`aaa/photos.py:28`).
   - Video via AVFoundation, H.264 720p fast start. Keep only video, strip audio, subtitles, metadata tracks, rotation/location tags and attachments. Verify by independent decode and metadata inspection.
5. Runs `python3 pipeline/intake.py <dir>/<jobId>/media --listing <dir>/<jobId>/listing.json` and prints the step and what to request.
6. Prints, without running them, the next manual commands from `AGENTS.md:10` (`pipeline/extract.py --media … --listing … --out …`).

The operator's photo manifest must point at `media-public/`, not `media/`. The export stage names each photo by its own digest and refuses a mismatch (`aaa/export_web.py:94-105`), so sanitising **before** staging keeps that invariant without touching `aaa/`. The current ZR3-1615 export was staged from originals that retain camera metadata (`aaa/README.md:140`) and must be re-staged this way before it is public (slice A1).

**`publish <jobId> <buildDir>`**

1. Require the operator’s explicit `review` transition, approved revision and complete trace. For `--pilot` substitute the designated seeded listing, its owner approval and version for job/hold checks throughout (§8.1). Resolve the **build root**. `aaa/export_web.py` emits `godot/` and packs `MirasaAAA/unit_frame.json` inside the PCK. There is no loose frame under `godot/`. Verify matching `web/unit_frame.json` and native frame site ID against the private job before packaging. Export from a clean isolated scratch copy with approved public frame in both locations, fresh WebProject and godot directories, pinned scripts/template and sanitized originals staged by `aaa/photos.py`. Never upload an old directory wholesale. For non-exact listings replace sensitive site data, titles, IDs, labels and notes before export, preserve required geometry and use a matching opaque photo-manifest site ID. Inspect packed JSON, blueprint, embedded assets and rendered views for private data. Fail closed on any mismatch, unapproved file or ambiguous privacy. Treat shell, scripts and WASM as trusted build outputs only. Neither broker nor model supplies executable content.
2. Require real shell, JS, WASM, PCK, blueprint and every referenced asset. Verify every photo under `godot/photos/` matches its full digest, every view and photo mapping resolves and no metadata or audio survives. Inspect frames, mirrors, doors, documents, faces, identifying views and wordmarks. Add separately sanitized walkthrough video, poster and OG derivative. ZR3 requires all original gallery photos and video. Record both bathroom views, path tests, physical mobile check and actual bridge version. Only confirmed identity and checked plan source justify verified status. Resolve mismatches with owner. Otherwise mark estimated and request 2D review.
3. Build canonical `bundle.json` from the approved public files (exclude itself), sizes and hashes, engine/source revision, ordered view and photo IDs, safe labels, plan badge and measured initial bytes. Bind the private audit record to job/site, review revision, manifest hash, approved facts, privacy and attestation. Dry run stops here without mutations.
4. Upload only manifest-listed objects and manifest to private staging via short-lived scoped S3 signatures. Server checks hashes, counts, paths and expected approval before promoting immutable keys. Gate delivery by committed active publication. For beta Caddy forwards credential-free GET/HEAD to a loopback Next handler that verifies current publication and exact manifest membership then streams authenticated S3 reads with Range, Content-Length, Content-Range, MIME, ETag and backpressure. Disable shared cache for gated media. Restrict raw bucket access to the delivery path and scoped service identities. No anonymous origin bypass. Keep staging inaccessible and clean failed/abandoned prefixes.
5. Commit via `POST /api/ops/jobs/<id>/publish` (§3.5) or the scoped pilot endpoint. Use canonical hash of job and bundle as key and persist the approved input digest. Same key and payload returns existing result, changed payload conflicts. Recheck assignment, consent, review revision and expected listing version under lock. Consume exactly once on first publication. Verify delivered digests, Range, MIME, cache and actual framed `tour.ready`. Pause and alert on failed smoke. Repair through bundle revision without another charge.
6. Republish on published jobs and rollback to an approved same-listing bundle require expected current version, renewed privacy checks, active status review and atomic pointer, media and dossier update. Preserve newer owner facts. Never touch credits again. Unpublish immediately disables page, projection, chat and all bundle paths, purges caches and retries object removal until verified. No rollback to a withdrawn bundle.

Facts come from the lister's intake answers (provenance `owner_intake`) and from the operator's trace (`verified_plan`: area, counts, plan source, stack). `--facts` permits validated trace fields only, never overriding owner terms, privacy or provenance. Fill missing fields as `unknown` on initial publication only.

### 7.3 Manual jobs and SDK boundaries

Use `tour_jobs.operator` (derived from the scoped token ID), a monotonic revision and `tour_job_events`. No workflow tables or leases. SDK `runDurableArtifactWorkflow` calls the four executors within one run and releases its lease in finally. Busy means contention, not a durable human wait. Likewise `runCommerceOperation` cannot suspend between submit and publish (§3.2). Keep human transitions in PG, reserve these SDK runners for actual automated operations.

### 7.4 Ops API and console

| Endpoint | Capability | Effect |
|---|---|---|
| `POST /api/ops/pilot/publish` | `ops.pilot.publish` | Fixed seeded owner listing only, same media and fact validation |
| `GET /api/ops/jobs` | `ops.queue.read` | Queue |
| `GET /api/ops/jobs/:id`, `/api/ops/referrals` | `ops.queue.read` | Scoped detail and pending decisions |
| `POST /api/ops/jobs/:id/transition` | `ops.job.transition` | `tour_job_transition` |
| `POST /api/ops/jobs/:id/pull` | `ops.job.pull` | Assign or resume, signed links |
| `POST /api/ops/objects/multipart/*` | `ops.job.publish` | Sign uploads only to approved staging scope |
| `POST /api/ops/jobs/:id/publish` | `ops.job.publish` | `publish_listing_job` |
| `POST /api/ops/listings/:slug/rollback`, `/unpublish` | `ops.listing.manage` | Pointer or status change |
| `POST /api/ops/referrals/:referee/decide` | `ops.referral.decide` | `referral_decide` |
| `POST /api/ops/accounts/:id/grant` | `ops.credit.grant` | Audited bounded adjustment wrapper with `operator:` key |

Authentication is a bearer token whose SHA-256 is looked up in `ops_tokens`. Every call writes an `audit_events` row. The SDK's console capabilities are view-only (`packages/console/src/types.ts:3-10`), so these mutation capabilities are defined by the host and exist only on the tailnet listener.

For beta surface alerts in CLI queue and cron logs. Defer the full dashboard. When added, resolve staff from a verified server session (operator → operator, admin → owner, deny lister), call `authorizeConsoleRequest(staff,"attention:view",traceId)` before reads and use category `custom` for app-specific alerts. `/console` shows attention items (SDK `AttentionItem`, `types.ts:73-82`): jobs waiting more than 24 hours, held referrals, questions unanswered for 72 hours, dead outbox rows, budget above 80 %, any ledger drift, free disk below 20 GB.

### 7.5 Operator runbook for one job

1. `mirasa-ops queue`, then `show`. Check the account, its referral history and the media inventory.
2. `accept`, or `reject` with a reason the lister will read.
3. `pull`. Read the intake step. If the media is unusable or something is missing, `ask`.
4. Follow `AGENTS.md`: plan search using building and development only; check floor range, stack, orientation, service balcony, entry and bathroom plumbing against the media; resolve any mismatch with the lister through `ask`; record source and assumptions in the trace.
5. Reconstruct in the Astra session. Compile, inspect, test paths, export (`aaa/README.md`).
6. `review`, `publish --dry-run`, fix what it reports, then `publish`.
7. Open the listing on a phone. Done.

The lister is notified at accept, needs-info, publish and reject. The turnaround promised in the product copy is an owner decision (§9 D-7).

---

## 8. Phased, parallelisable implementation plan

### 8.1 Roles (T3 Playbook)

| Role | Model | Does |
|---|---|---|
| Engineering builder | Gemini 4 Neon | Backend, SQL, platform, CLI, protocol |
| Copy authority | Gemini 4 Neon | Every user-facing string, Vietnamese and English, authored and locked before a builder uses it |
| UI/UX authority and builder | Claude Opus | Pages, components, interaction, visual states |
| Foundational build | Claude Fable | Slice B1 only (the ledger: subtle concurrency) |
| Checkpoint reviewer | Codex Astra 6.3 | One adversarial review-and-fix pass per assembled pull request, returning `VERDICT: SHIP <HEAD_SHA>` |

Cadence: slices report to the coordinating session and are assembled there. One pull request per product outcome. Local checks during the work; one push when the outcome is assembled; CI on GitHub-hosted `ubuntu-latest`; merge only on green checks for the exact head commit.

**Dependency and ownership contract.** Migration numbers in §3 are logical labels only. Allocate append-only files in landing order with matching role grants in each transaction. PR1 core, auth, consent, listings, media, questions/outbox and ops tokens. PR2 ledger, signup, turns and budget, including usage FK. PR3 drafts, assets and jobs plus delayed draft/job FKs. Keep draft ID nullable without FK and intake disabled until PR3. Test both clean and previous-release upgrades. Never edit applied migration hashes. Only pilot owner authentication until PR2. Preserve pending bridge and first-touch data from A0, complete pending verified users once in B1.

**Pilot path.** A1 uses an ops-only seeded owner listing and shared approved-bundle writer, no synthetic job or credit. Seed with migration/ops credentials only, scope to this exact listing, no generic bypass. A4 must re-export and A1 revalidate before framed sign-off. A3 shows a broker/landlord “1st listing free” CTA to a working invitation/contact path from the start. C5 switches the target to self-service. The complete closed-beta release requires all three PRs, including in-tour LC2 and referral-to-submit. No public launch implicit.

Neon owns contracts, copy, dependency files, migrations except B1, server routes, ops, infra, bridge transport and `web/godot-controls.js`. Opus owns page/component views, styling and HUD HTML/CSS. Split server data adapters from view files. Fable owns B1 migration, SQL tests and ledger adapter. Freeze schemas, typed props, hooks, copy keys and success/error fixtures before splitting. Coordinate shared files through one assembler. No slice edits `aaa/` or `foundation/`. Astra alone handles actual reconstruction, media inspection and verification. Use external build directories. Keep HUD edits behind photorealism merge and rebase on the merged engine.

### 8.2 Pull request 1: the public property page

**Outcome:** `/p/zr3-1615` is playable in restricted beta with the tour, photos, video, confirmed facts, the plan badge, quick answers, lead capture and ask-the-owner. No model spend.

| Slice | Scope | Builder | Depends on | Verification gate |
|---|---|---|---|---|
| **A0** Scaffold | `app/` skeleton, vendored SDK, PR1 migrations and minimum grants, better-auth (email OTP, Google, Turnstile), `infra/asus/` scripts, Caddy and tunnel config, health route | Neon | — | Standalone build succeeds off-box; `migrate.mjs` twice is a no-op; health returns 200 through the tunnel; `/api/ops/health` returns 404 on the public host and 200 with valid private credentials on the tailnet; sign-in works by OTP |
| **A1** Publish path | AWS S3 client against MinIO, ops API (publish subset), `mirasa-ops publish --pilot`, sanitiser, `mirasa.tour-bundle/1`, re-staged ZR3-1615 export | Neon | A0 | `publish --dry-run` passes on the re-staged export and fails on the current one (metadata present); `.wasm` served as `application/wasm` with the configured revalidation policy; no image carries metadata; a second publish with the same key changes nothing |
| **A2** Copy and dossier | Field registry with detection phrases; all page, card, form, consent and email strings; the `listing_fields` seed with Vietnamese and English labels; ZR3-1615 facts (§3.4.7) | Neon | — | Strings locked in one table file; dossier validates against its schema; owner sign-off recorded |
| **A3** Listing page | Page layout, gallery, video, facts panel (confirmed, excluded, not listed), badge, lead form, drawer shell, boot sequence and fallbacks, JSON-LD and Open Graph head | Opus | A0, A2 | Page is complete with scripts disabled; Playwright at 390 px and 1440 px; keyboard-only pass; the tour never loads without a tap; JSON-LD and Open Graph tags equal the checked-in expectation for ZR3-1615; a fixture listing at `floor_band` precision shows its unit nowhere |
| **A4** HUD bridge | §4.7 changes; `TourBridge` host component | Neon (bridge), Opus (HUD visuals) | The photorealism lane merged; A3 | Framed test with a mock parent: wrong origin ignored; modal + chat focus + modal close stays paused; `cmd.jump` and `cmd.open_photo` acknowledged; unknown view refused; the standalone test passes unchanged; a physical iPhone check is recorded |
| **A5** Quick answers, leads, questions | Tier 0 matcher, `/api/mira/quick`, `/api/leads`, `/api/questions`, outbox worker, mail port, owner reply page, dossier rebuild | Neon; Opus for cards | A0, A2 | 40 Vietnamese and English fixture questions map to the expected fields; repeat equivalent open questions create one active question and one pending delivery; an owner answer supersedes the fact, raises the version and notifies the asker; missing Turnstile returns 403; duplicate lead returns a generic acknowledgement |

A0 and A2 start together. A1 starts after A0. A3 and A5 proceed on A0/A2 fixtures independently of A1. Build the mock bridge early, integrate A4 after photorealism. Test origin/source/nonce spoofing, handshake reorder, focus return, modal nesting, stuck keys, joystick release, actual 390 px swipe-to-look, WebView fallback and remount. Test direct ops/cron denial, PCK privacy, malicious JSON-LD, wrong-owner reply, stale concurrent promotion, new question after dismissal, worker crash and verified opt-in. No real data until access controls and notices are ready.

### 8.3 Pull request 2: accounts, credits, referral and LC2 Mira

**Outcome:** an invited visitor can sign in, gets one tour credit and 10 messages, has a referral link that earns, and can talk to Mira freely.

| Slice | Scope | Builder | Depends on | Verification gate |
|---|---|---|---|---|
| **B1** Ledger and signup | PR2 ledger migration, all `entitlement_*` functions, `account_complete_signup`, `referral_decide`, roles | **Fable** | A0 | Against real PostgreSQL: 50 parallel signups of one account → one grant; 50 parallel reserves on a balance of one → one success; every reserve and settle interleaving leaves `entitlement_drift` empty; alias identity earns nothing; the sixth referral is held; `mirasa_app` inserting into the ledger is denied |
| **B2** Account experience | Sign-in flow, account page (credits, messages left, referral link and summary), first-touch cookie | Opus; Neon for routes | B1, A2 | Referral end to end in two browsers; the cookie is never overwritten; summary equals `COUNT(*)` |
| **B3** LC2 executor | `executeVerifiedTurn`, the gate, renderer, public skill and six tools, completion-only route, PR2 conversation migration | Neon | B1, A5, B4 budget function | At least 60 gate fixtures with expected verdicts; with a stub writer: pass, repair and fallback paths; charge only on commit; a replay returns the same parts with no second charge; a failed English localisation returns the checked English fallback; a scan of all captured model requests finds no card payload and no unit number; an offline scripted run of 20 questions on ZR3-1615 with every number traced to a token |
| **B4** Budgets | Atomic `llm_budget_take`, usage reconciliation and alert cron, defer console | Neon | A0 | Zero budget sends nothing. Parallel last-budget race, unknown cost, deadline and retry remain bounded. |

B4 owns budget tables and usage functions, B3 adds the usage-to-turn FK after creating turns. B1 tests also race distinct referees at both caps, alias domains and code collisions, suspend versus signup, cancelled/expired holds versus commit, duplicate operator keys and direct execution via PUBLIC, app and ops roles. B3 tests stale replay and SDK retry chains, no drafts/effects on failure, malformed and polarity-swapped templates, PII in history and repair, consent withdrawal, unmatched and compound questions on every tier. Stub all providers by default.

### 8.4 Pull request 3: broker intake, uploads and fulfilment

**Outcome:** an invited broker signs up, submits a listing with media, the owner fulfils it with `mirasa-ops`, and the broker's page goes live. Activate self-service submission here. Keep the first-listing-free CTA from PR1.

| Slice | Scope | Builder | Depends on | Verification gate |
|---|---|---|---|---|
| **C1** Uploads | Uppy multipart hooks, MinIO presigning, limits, magic-byte check, disk guard and PR3 draft/media tables | Neon | A1, B1 | An 800 MB upload survives a dropped connection; an oversized part is cut at the cap; a wrong type is refused; a token for one draft cannot write to another; the driver contract suite passes on MinIO and CI S3Mock |
| **C2** Intake forms and bundle | PR3 job tables and deferred FKs, cards, draft state, `mirasa.intake/1`, `tour_job_submit` | Neon; Opus for cards | B1, C1, A2 | The contract test against `pipeline/intake.py` (§5.5); intake completes with the model disabled; submitting twice creates one job and one hold |
| **C3** Intake skill | `mira.intake` and its four tools on the B3 executor | Neon | B3, C2 | The unit string is absent from every captured model request; shared message cap is enforced |
| **C4** Fulfilment | Remaining ops endpoints, `pull`, `accept`, `reject`, `ask`, full `publish`, job notifications | Neon | C2, A1 | Fixture job end to end: submit → accept → pull (digests match, sanitised set clean, audio removed) → review → publish → live page → credit consumed once; reject releases; republish leaves the ledger unchanged |
| **C5** Supply prompts | Page CTA, HUD CTA and nudge, `/create` landing | Opus; Neon for copy | C4, A4 | The CTA is absent in standalone tours; the referral code survives the journey from CTA to signup |

### 8.5 Launch gates and later phases

**Closed-beta acceptance.** Test a real approved ASUS build after the relevant CI gates. Verify recovery, authorization, no cross-account data, signed multipart resume and cleanup under disk pressure, standard framed tour with drawer, real photos and video, exact fee caveat, ten free messages, eleventh refusal, unknown → owner email → explicit promotion, signup by referral through to published tour and concurrent reject/publish/rollback. No Zalo dependency. Use controlled inboxes and stubbed model transports until separately enabled.

Before public launch or AWS cutover:

- A restore drill from the nightly backup onto a clean database.
- The takedown path exercised: `unpublish` removes the page and the public files.
- Cloudflare's terms for video on the CDN checked (§2.6), and the public prefix moved to R2 if needed.
- The consent notice reviewed (§3.8).
- A physical iPhone and a mid-range Android phone complete the tour.

| Phase 3 slice | Scope |
|---|---|
| D1 | Cutover to AWS and R2 (§2.8) |
| D2 | Zalo verification provider and the qualifier switch (§3.6) |
| D3 | Atum: private turn route, bot notifications, resource identifiers (§8.6) |
| D4 | Paid message and tour top-ups through `expert-commerce` and PayOS |
| D5 | Reply-by-email and one-click owner replies |

Each pull request also updates `app/README.md`, `docs/APP_OPERATIONS.md` (the runbook), `.env.example` and the session log.

### 8.6 Atum and Wanderlust seams

**Atum.** Nothing in the turn path assumes the web.

| Seam | Today | Phase 3 |
|---|---|---|
| Turn | `executeVerifiedTurn` behind `/api/mira/turn`; scope shaped as `OrdinaryPrivateScope` (SDK `packages/runtime/src/types.ts:7-12`) | `createAtumPrivateTurnRoute` (SDK `packages/atum/src/route.ts:65`) calls the same function |
| Effects | Host parts carry URL-free identifiers: `view_id`, `photo_id`, listing slug | Mapped to Atum resource identifiers such as `walkthrough:<listing>`, as sketched in `docs/OSS_FOUNDATION_RESEARCH.md:146-149`. Where no panel exists they degrade to a deep link: `/p/<slug>?view=<id>` |
| Notifications | `NotifyPort` with the email channel | Add the `atum` channel first in the order |
| Identity | better-auth account | Add an Atum identity kind by migration. Require explicit link, isolated history and current authorization. Implement SDK `startExecution`, `persist`, `completeReceipt` and `fail` with replay-safe text only |

The listing page accepts `?view=<id>` and `?photo=<id>` from Day 1, so deep links work before Atum does.

**Wanderlust and the engine.** The tour engine shares its locomotion with Wanderlust through `foundation/habitat/` (`foundation/habitat/README.md:3`, `:19`). The app knows none of that. Its whole knowledge of a tour is `mirasa.tour-bundle/1` and the `mirasa.tour/1` bridge. Any Godot Web export that ships a `bundle.json` and implements the bridge can be published through `mirasa-ops publish` and gets the page, Mira, leads and the ledger unchanged. Replacing the renderer, or publishing a hand-authored Wanderlust space, is a change on the engine side of `contracts/` only.

---

## 9. Open decisions for the owner

Each has a default that the plan already uses. None blocks slice A0.

| # | Decision | Default in this plan | Why it needs you |
|---|---|---|---|
| D-1 | Storage | Existing ASUS MinIO for closed beta. | Review before public launch or AWS cutover. |
| D-2 | **Domain.** | `mirasa.atumplatform.com` and `mirasa-tours.atumplatform.com`. | A dedicated domain removes the same-site exposure to sibling apps (T25) and is better for a consumer brand. Recommended before broker launch. |
| D-3 | **Referral exposure under the Day 1 rule.** | Automatic reward for the first 5 referees per referrer and 3 per day; the rest held for your review. | These two numbers set how many reconstructions a determined abuser can earn unreviewed (T2). |
| D-4 | **Model spend.** | 3 USD per day in total, 1 USD per listing per day; Nobitax's model routes. | Your budget and your choice of routes. |
| D-5 | **Anonymous model taster.** | Off. Visitors get quick answers; free-form chat needs sign-in. | Turning it on trades spend and abuse surface for conversion. |
| D-6 | **How precisely broker listings show the unit.** | Floor band, with a random slug. Your own listing shows the exact unit. | Privacy against credibility; brokers may want exact units. |
| D-7 | **Turnaround promised to listers.** | Three working days. | It is your time. |
| D-8 | Delivery | Private beta via ASUS. | Check eligibility for public video/CDN delivery before enabling. |
| D-9 | **Consent wording and retention periods.** | 12 months for leads and chat; originals deleted 90 days after publish. | A legal check under Vietnam's personal data rules. |
| D-10 | **ZR3-1615 fields still `unknown`.** | Management fee, minimum lease, availability date, pets, parking, furnishing and included items, balcony and door directions, utilities and foreigner registration are published as "not listed" (§3.4.7). | Each one you confirm now is one fewer question Mira has to forward to you. |
| D-11 | **Phase 2 Zalo path.** | Web-first binding (M8). | An unofficial client is a terms-of-service risk to accept or replace with an official OA route. |
| D-12 | Geo filtering | Plain coordinates now, PostGIS allowed in closed beta if needed. | Review before public launch or AWS cutover. |
| D-13 | **RESO licence posture.** The RESO repositories are under the RESO end-user licence, not an open-source licence. | Mirror the public dictionary's field names and lookups; copy nothing from the repositories; no claim of RESO certification. | If Mirasa will publish a RESO feed or use the certification tools, someone should read the EULA and consider membership. |

---

## Handoff status

| | |
|---|---|
| Deliverable | `docs/APP_ARCHITECTURE_PLAN.md` (this file) |
| Branch | `t3/mirasa-app-architecture`, local only, not pushed |
| Verified | Single-pass architecture review against local sources, including Better Auth 1.7.31 and Nobitax reviews. Corrected manual job, SDK, privilege, grounding, publication and slice contracts. Owner clarification applied for ASUS closed beta. |
| Not verified | Plan only. No app, database, provider, physical device, ASUS deployment or restore exercised. Acceptance gates are future implementation checks. |
| Next step | A0 and A2 first, then §8 dependencies. |
