# Mirasa — Domain, Access-Control & Atum Integration Architecture

| | |
|---|---|
| Status | **Reviewed design proposal (Astra pass on 599cbe7).** No application code or migration ships with this document. |
| Date | 2026-12-22 |
| Author | Claude Fable 5.2, reviewed and amended by Codex Astra 6.3 |
| Baseline | Mirasa code at `b5507ea`, proposal at `599cbe7`; migrations `001`–`011` |
| Sibling repos inspected (read-only) | `expert-app-sdk` @ `3412116`, `andy` @ `303825f`, `atum-platform` @ `06ed82f4cb` |
| Supersedes | Nothing. Extends `docs/APP_ARCHITECTURE_PLAN.md` §3, §8.5, §8.6 and `docs/UI_UX_REDESIGN_AUDIT.md` §6.6. |

**Citation legend.** `002:15` means `app/database/migrations/002_listings_media_questions_outbox.sql` line 15
(likewise `001`, `003`–`011` for the file with that numeric prefix). `PLAN` is `docs/APP_ARCHITECTURE_PLAN.md`,
`AUDIT` is `docs/UI_UX_REDESIGN_AUDIT.md`. Paths starting `sdk/`, `andy/`, `atum/` are in the sibling repos
`expert-app-sdk`, `andy`, `atum-platform` at the commits above. Line numbers are navigation aids. Names refer to
the baseline unless explicitly marked proposed.

---

## 0. What this document decides

Mirasa today is one table (`listings`) doing two jobs, one hand-written slug that leaks a unit number, one
ownership column, one notification channel, and a privacy page whose retention promises no code enforces. This
document fixes those five things in an order that never breaks the live pilot.

1. **Split the home from the offer.** A `properties` row is the physical digital twin (plan, tour bundle, photos,
   physical facts). A `listings` row is one commercial offer on it (lease or sale, price, terms, lifecycle, leads,
   Q&A). The 80 MB tour bundle is owned by the property, so re-listing, lease-then-sale and co-listing never copy it.
2. **Replace `zr3-1615`** with `/p/<readable-slug>-<shortId>`, resolved by the short ID, with a redirect table for
   retired slugs.
3. **Replace `owner_account_id`-only authorization** with membership tables and session-bound `SECURITY DEFINER`
   RPCs, and remove the `ops` pool from every owner-facing request path.
4. **Add a visibility axis** (`public | unlisted | private`) independent of the commercial lifecycle.
5. **Integrate Atum on the contracts that exist**, which are narrower than the brief assumed (§0.2).
6. **Enforce the `/privacy` retention promises** with a dry-run-first sweep.

### 0.1 Brief versus repository: corrections that shaped the design

The brief was written from memory of the code. These points differ from what is on disk, and the design follows the
disk.

| # | Brief said | Repository says | Consequence |
|---|---|---|---|
| C1 | Table `owner_questions` | The table is `listing_questions` (`002:336-358`) | All references below use the real name. |
| C2 | Retention: 14 d after publish, 90 d rejected | `/privacy` promises **90 days after publication, 14 days after rejection or cancellation, 30 days for abandoned drafts, 12 months for leads, questions and chat** (`contracts/copy.json:143`, `:1046`; `PLAN:1435-1447`) | §6 implements the published copy. The brief's numbers are inverted. |
| C3 | SDK at `packages/expert-atum/` | Package directory is `sdk/packages/atum/`; name `@anka-ventures/expert-atum` **0.4.0** (`sdk/packages/atum/package.json`). Mirasa vendors **0.1.0** (`app/package.json:16`) | Upgrade is a prerequisite for §5 (§5.2). |
| C4 | Buttons `Có` / `Không bao gồm` / `Cụ thể…` implied callbacks | Atum has **no callback buttons**. `callback_data` returns `400 unsupported_button_type` (`atum/spec/bot-api/v1/README.md` §3, §11). Base v1.1 supports URLs. The newer SDK also types URL + `atum_route` and text-sending `atum_reply` (`sdk/packages/atum/src/bot-api.ts:7-9`) | The reply loop is a per-chat prompt state machine over text messages (§5.6). |
| C5 | "Atum User ID + Atum Chat ID" | In a bot DM they are the same pairwise per-bot number. Andy enforces `CHECK (chat_id = pairwise_user_id)` (`andy/database/migration-043-atum-bot-channel.sql`). Atum never discloses a global user ID (`atum/spec/bot-api/v1/README.md` §1 for bots, `atum/docs/ATUM-SDK-PROGRAMME.md:620` for the separate specialist ruling) | One binding row per `(bot_id, pairwise_user_id)`. No global Atum identity exists to store. |
| C6 | `mirasa_app` never reads private tables | True for `listing_private` and `listings`. **False for `leads`**: `003:133-139` grants `mirasa_app` `SELECT, INSERT` on `leads`, `listing_questions`, `question_askers`, and nothing in `004`–`011` revokes it, despite the header comment in `011` | Fixed in slice E0 (§6.4). |
| C7 | Owner dashboard goes through RPCs | Lists do (`011:15-88`). Owner mutations and PII reads do not: `submitOwnerReply` runs its whole transaction on the `ops` pool (`app/src/lib/questions/service.ts:458-797`), and `loadOwnerLead` reads lead PII on `ops` (`app/src/lib/leads/service.ts:510-522`) | §3.5 moves both behind session-bound RPCs. |
| C8 | Storage `public/tours/<property_id>/…` "stable" | Keys are derived from `listing_id` in code, at multiple sites (`app/src/lib/storage/keys.ts:144-148`, `008:979`, `app/src/lib/notify/outbox-worker.ts:519-549`) | §1.6 makes existing prefixes valid property prefixes without moving a byte. |

### 0.2 Atum reality in one paragraph

Atum offers an app three things. **(a) Bot API `atum.bot-api/1.1`**, a Telegram-shaped, DM-only, text-plus-one-image
contract, declared frozen (`atum/spec/bot-api/v1/README.md` §1). **(b) Panel Launch `atum.app-launch/2`**, an opaque
code with a signed redemption payload and a 60-second maximum lifetime that opens an app page for an already-bound
member; it is recorded as built-not-live
(`atum/docs/session-logs/2026-11-04-bot-panel-launch.md`). **(c) Claims and lifecycle** (`atum.claims/1|2`,
`atum.app-lifecycle/2`) for the older specialist-installation link. A new chat app is told to use (a) as its default
transport (`atum/docs/operations/app-registration.md` step 2). Registration, bot provisioning and activation are
operator tasks on the platform side: an app cannot approve its own manifest (`app-registration.md` intro;
`atum/docs/operations/app-bots.md`). Nothing in §5 can go live until the platform owner provisions a Mirasa bot.

---

## 1. Physical property versus commercial listing

### 1.1 Why split

`listings` (`002:12-97`) carries physical columns (area, rooms, `plan_status`, `current_bundle_id`), commercial
columns (price, deposit, lease terms) and publication state in one row. `tour_bundles`, `listing_media` and
`listing_private` hang off `listing_id` (`002:184-216`, `002:109-116`). Three ordinary events therefore force a
second copy of the tour:

- the lease ends and the owner lists the same home again;
- the owner offers the home for lease and for sale at once;
- an owner hands the home to a broker, or two brokers co-list it.

The split below makes a new offer reference an existing twin. Delegation on an existing offer requires only a membership change.

### 1.2 Target model

```mermaid
erDiagram
    sites ||--o{ buildings : contains
    sites ||--o{ properties : "located in"
    buildings |o--o{ properties : "located in"
    properties ||--|| property_private : "1:1 secrets"
    properties ||--o{ property_facts : "physical facts"
    properties ||--o{ tour_bundles : "owns bundles"
    properties ||--o{ listing_media : "owns media"
    properties ||--o{ property_members : "who may act"
    properties ||--o{ listings : "offered as"
    listings ||--o{ listing_facts : "commercial facts"
    listings ||--o{ listing_dossiers : "compiled versions"
    listings ||--o{ listing_members : "who may act"
    listings ||--o{ leads : receives
    listings ||--o{ listing_questions : receives
    listings ||--o{ listing_slug_redirects : "old slugs"
    accounts ||--o{ property_members : holds
    accounts ||--o{ listing_members : holds
    organizations |o--o{ properties : "optional org_id"
    organizations |o--o{ listings : "optional org_id"

    properties {
        uuid id PK
        text short_id UK
        uuid site_id FK
        uuid building_id FK "nullable"
        uuid org_id FK "nullable"
        text property_sub_type
        text unit_precision "privacy ceiling"
        uuid current_bundle_id FK
        int facts_version
        text status "active | archived"
    }
    listings {
        uuid id PK
        uuid property_id FK
        text slug UK
        text short_id UK
        text transaction_type "lease | sale"
        text lifecycle "8 states"
        text status "derived 5 states"
        text visibility "public | unlisted | private"
        uuid lister_account_id FK
        int dossier_version
    }
```

**New tables**

| Table | Purpose | Key columns |
|---|---|---|
| `sites` | A development or street-address compound. Public, coarse. | `id uuid`, `slug`, `name_vi`, `name_en`, `city`, `district`, `legacy_site_key text UNIQUE` (holds today's `listings.site_id`, `002:18`) |
| `buildings` | A tower or block inside a site. Public. Nullable on a property, because landed houses have none. | `id`, `site_id`, `slug`, `name`, `floors_total`, `year_built` |
| `properties` | The digital twin. | as in the diagram, plus `plan_status`, `plan_source`, `created_by_account_id`. The physical hot columns (`002:38-40`, `002:53-55`, `002:71-72`) **stay on `listings` as a mirror**, because `public_listings_view` reads them; `property_facts` is the source of truth and the fan-out in §1.5 refreshes the mirror through the existing `HOT_COLUMN_ALLOWLIST` (`app/src/lib/questions/dossier-builder.ts:247-279`) |
| `property_private` | Unit number, raw address, stack, ownership-evidence references. | `property_id PK`, `unit_number`, `unparsed_address`, `stack`, `owner_notes`, `intake_job_id` |
| `property_facts` | Append-only physical facts. Same shape and states as `listing_facts` (`002:142-179`). | `property_id`, `field_key`, `state`, `value`, `provenance`, `superseded_at`, unique partial index on current row |

**Changed tables**

| Table | Change | Why |
|---|---|---|
| `listings` | add `property_id`, `transaction_type`, `lifecycle`, `visibility`, `lister_account_id`, `short_id`, `expires_at`, `org_id` | commercial identity; see §1.4, §2, §4 |
| `tour_bundles`, `listing_media` | add `property_id` (backfilled, then `NOT NULL`); keep required `listing_id` as immutable publication origin, never as access authority | bundles and media belong to the home |
| `listing_fields` (`002:121-140`) | add `scope text CHECK (scope IN ('property','listing'))` | declares which table owns each field (§1.3) |
| `listing_dossiers` (`002:226-233`) | add `property_facts_version int` | records which physical state a compiled dossier reflects |
| `listing_private` (`002:109-116`) | retain restricted through cutover, then drop the physical columns including `unit_number NOT NULL` and move the intake job FK to `property_private`. Add separate nullable commercial notes only when needed | the unit number is a property secret, not a listing secret |

`site_id` versus `building_id`: the **site** is what a visitor searches for. A building page groups by building
(`/toa-nha/[slug]`, §4.2). The **building** determines the floor-plan stack and orientation. A property always
has a site and may have a building. Neither identifies a unit.

### 1.3 Fact ownership: one home per field, no override chain

Each field key in the registry gets exactly one `scope`. There is no inheritance or override between scopes: a
physical fact lives in `property_facts`, a commercial fact lives in `listing_facts`, and the dossier is their union.
An override chain was considered and rejected: it would let two listings of one home disagree about its bedroom
count, and every reader would need resolution rules.

| Scope | Examples | Changes when |
|---|---|---|
| `property` | bedrooms, bathrooms, living area, direction, floor level, balcony, plan-derived room graph, built-in fixtures, building amenities, legal title status (`legal_status`, `002:73-74`) | the home is renovated, re-measured or re-titled |
| `listing` | price, deposit, management fee inclusion, minimum term, availability date, pets, parking terms, furnishing **included in this offer** | the offer changes |

Two rules keep this honest.

- **Furnishing is listing-scoped.** The same sofa may be included in one lease and removed for a sale. What is
  physically bolted in (kitchen cabinets, air conditioners) is a property fact.
- **Re-listing** may copy only applicable confirmed/excluded offer facts from a source the actor may manage, with
  explicit consent and within the same ownership epoch. Never copy another broker's terms, notes, contacts, FAQs,
  or provenance references. Keep suggestions in a private draft table with `carried_forward` origin until
  confirmed afresh or discarded. Activation rejects pending suggestions. This avoids invalid provenance on
  unknown/withheld rows (`002:142-179`) and in closed public enums.
- `property_type` is the commercial RESO encoding (`lease → ResidentialLease`, `sale → Residential`). Derive it
  from immutable transaction type and forbid generic edits. Physical subtype belongs to the property. Enforce
  registry scope on writes to both fact tables and reject changes to in-use scope without a migration. Filter by
  `applies_to` at compile time. Validate sale price as `OneTime`, lease as `Monthly` across facts, hot columns and
  UI. Fix the unconditional monthly formatting in `dossier-builder.ts:470-481` and omit lease calculations on
  sale.

The existing privacy checks remain necessary: `PRIVACY_SENSITIVE_FIELDS = {unit_number, floor_level}`
(`app/src/lib/questions/dossier-builder.ts:281`) and `toPublicDossier` (`app/src/lib/listings/privacy.ts:52-116`)
are defense in depth. Publication requires the complete redaction check in §2.5.

`unit_precision` becomes a **ceiling on the property** and an optional stricter value on the listing. The effective
precision is `stricterPrecision(property, listing)`, which already exists (`privacy.ts:15-19`). A broker can list more
privately than the owner allowed, never less.

### 1.4 Lifecycle

The brief's eight states are adopted as `listings.lifecycle`. The existing five-state `status` column (`002:19-20`)
is **kept** as a coarse projection, because it feeds the generated `standard_status` column (`002:21-29`),
`public_listings_view` (`002:237-302`), `lock_question_listing` (`010:5-12`) and the notification trigger
(`010:14-28`). Use a one-way projection from lifecycle after cutover. During expansion translate legacy
status-only writes only if status actually changes. Preserve finer states on no-op updates, map closed by
transaction type, archived to archived and published to active. Reject inconsistent simultaneous changes. Drain
legacy writers before enabling new states. A trigger over status alone cannot distinguish resume from accidental
republish.

| `lifecycle` | legacy `status` | `standard_status` (`mirasa.listing/1`) | Publicly reachable |
|---|---|---|---|
| `draft` | `draft` | `Incomplete` | no |
| `active` | `published` | `Active` | per visibility |
| `under_offer` | `published` | `Active` | per visibility, with a badge |
| `paused` | `paused` | `Hold` | no (404) |
| `rented` | `closed` | `Closed` | no (404), slug kept for redirects |
| `sold` | `closed` | `Closed` | no (404) |
| `expired` | `archived` | `Withdrawn` | no (404) |
| `archived` | `archived` | `Withdrawn` | no (404) |

`under_offer` maps to `Active` because the v1 schema enum has no pending value
(`contracts/mirasa.listing-1.schema.json:43-47`) and the loader only serves `Active` (`app/src/lib/listings/loader.ts:124`).
The badge travels as an additive optional dossier field (§1.5).

```mermaid
stateDiagram-v2
    [*] --> draft
    draft --> active: activate (facts confirmed, bundle present)
    active --> paused: owner pauses
    paused --> active: owner resumes
    active --> under_offer: deposit taken
    under_offer --> active: offer falls through
    under_offer --> rented: lease signed
    under_offer --> sold: sale closed
    active --> rented
    active --> sold
    active --> expired: expires_at passed (cron)
    paused --> expired
    under_offer --> expired
    under_offer --> paused
    active --> archived
    under_offer --> archived
    draft --> archived
    expired --> active: owner renews
    rented --> archived
    sold --> archived
    expired --> archived
    paused --> archived
    archived --> [*]
```

Constraints enforced in the transition RPC, not in the client:

- `rented` requires `transaction_type = 'lease'`; `sold` requires `'sale'`.
- When a `sale` listing becomes `sold`, every other non-terminal listing on the same property moves to `archived` in
  the same transaction and its members are notified. Freeze creation and reactivation on the property until
  operator handover. Renting closes all competing lease offers in the same way and blocks reactivation until
  availability is reconfirmed. These bulk archives include drafts and override normal transitions. Require
  property owner confirmation for property-wide closure. Agents cannot close another offer by declaring a sale.
- At most one `active | under_offer | paused` listing per `(property_id, transaction_type, lister_account_id)`,
  enforced by a unique partial index. Co-listing by two brokers is therefore two rows with two listers, which is what
  gives each broker their own leads.
- `expires_at` defaults to 60 days after activation and is renewed only by explicit renewal. Expiry stops stale
  offers staying live when an owner forgets them. The default is an owner decision (§7, OD-E7).

### 1.5 Compiling the dossier without breaking readers

`mirasa.listing/1` is closed: `additionalProperties: false` (`contracts/mirasa.listing-1.schema.json:7`). Three
readers depend on it: Mira, `/p/[slug]` and JSON-LD (`app/src/lib/listings/projection.ts:72`, `:312`). The compile
rule:

1. **E1 leaves the stored pilot snapshot untouched.** Compare its ID, version, JSONB and stored digest before and
   after. A rebuild changes version and timestamp. SQL `008:1093-1101` hashes PostgreSQL JSONB text,
   `rebuildListingDossier` hashes serialized validated JS and pilot publish hashes canonical JSON. Never silently
   rewrite historical digests. For new versions use one canonical byte convention (pilot canonical JSON,
   cross-language vectors) and store the digest scheme.
2. **One trusted compiler for new versions.** Refactor `app/src/lib/questions/dossier-builder.ts:677-739` to
   reconstruct the complete field map from both current scopes and the approved plan metadata. Preserve typed
   attributes such as frequency, currency, units, evidence, display and notes with lossless fact metadata. A
   previous-dossier spread leaves deleted fields and FAQs behind. Recompute applicability, derived totals, mirrors
   (including clearing removed values), FAQ set, media, version, publication state, privacy, timestamp and slug.
   Reject invalid output. See §3.5 for the write boundary.
3. **One transaction per change.** Property edits bump `facts_version` and recompile every live or resumable
   offer including paused ones under the property lock. Invalidate unpublished drafts for rebuild before
   activation. Bound synchronous work with an explicit cap on live/resumable offers per property checked under
   that lock (initially 16, preflight before rollout). The unique index alone puts no bound on broker count.
   Rebuild on renewal and check current property version, bundle, rights and precision on every activation. Public
   view returns only matching versions. Preserve historical snapshots as private records subject to retention.
4. **E2 reader-first revision.** Update `contracts/mirasa.listing-1.schema.json`, both strict Zod readers
   (`app/src/lib/listings/schema.ts` and `dossier-builder.ts`), Mira types, projections and fixtures before
   emitting optional `transaction`, `availability` and an opaque random UUID `tour.asset_key` for the gated asset
   route. Older closed readers reject new fields. Keep v1 only for coordinated readers, version the external
   contract before independent consumers. Keep verification live in the authorized projection and omit a
   cross-listing property handle. Use a unique random listing UUID alias as dossier `listing_key` on privacy
   rotation (§2.5). Server lookups use internal IDs.
5. **Precision.** `building_only` exists in JSON Schema and Q&A but is missing from `002:87-88`, `008:899-902`,
   the page Zod enum and `stricterPrecision`. Update every validator, intake/publish writer and projection before
   allowing it. Rank `exact < floor_band < building_only < hidden`, withholding floor and band at building-only
   and also site, building, precise location and identifying media at hidden. Unknown input fails validation.
   Unknown stored values fail closed.

### 1.6 Storage: property prefixes with zero object moves

The storage key layout is `public/tours/<listingId>/<bundleSha>/…` (`PLAN:293-300`), and the current gate checks stored
`tour_bundles.storage_prefix` against a listing-derived path (`keys.ts:144-148`).

**Decision: for every listing that exists at backfill time, create its property with `properties.id = listings.id`.**
In the fixture the pilot property is therefore `0194b8e0-1615-7000-8000-000000000001`, and its existing prefix
`public/tours/0194b8e0-…/<sha>/` already *is* `public/tours/<property_id>/<bundle_sha>/`. Preflight the live IDs and prefixes against the dump. No object is copied and no CDN
path changes in E1. New properties get fresh UUIDv7 IDs, distinct from their listings' IDs.

**Three distinct identifiers.** Keep the v1 manifest immutable. Its required `listing_key` is publication
provenance (`contracts/mirasa.tour-bundle-1.schema.json`), never the co-lister's key.
`ops/mirasa-ops/src/publish.mjs` and `app/src/app/api/ops/jobs/[id]/publish/handler.ts` currently require job ID
on first publish and origin listing ID on republish. Pilot publish checks listing ID and site. Preserve validation
of legacy inputs. For new privacy-safe exports pass a server-issued opaque origin alias and site key to the CLI
and validate against the same reservation in both handlers. Do not patch a hashed manifest in place.

- Storage prefix is validated against property ID and SHA. Change SQL, `keys.ts`, promotion, media inserts,
  replay responses and purge together. Public path is separately resolved. E1 resolves the legacy listing-ID URL
  to its stored property prefix through the DB even when newly allocated IDs differ. Keep the parsed public path
  separate from the validated object key. Before sharing, `app/src/lib/listings/media.ts` and all photo, video, OG
  and Godot consumers use `tour.asset_key` plus SHA, never infer storage ownership from dossier `listing_key`.
  Allocate one opaque route key per listing/publication epoch. Legacy fallback is allowed only for explicitly
  grandfathered routings. Never expose storage keys to clients.
- `app/src/app/tours/[...path]/route.ts` delegates to `app/src/lib/storage/media-handler.ts`. Replace
  `b.listing_id = v.id` and the parsed-ID storage check with a scoped lookup of route key → reachable offer →
  same-property current approved bundle with exact SHA. Verify stored prefix, sanitized path and exact manifest
  membership, then build the S3 key from that prefix. Keep checks before HEAD, Range and conditional responses. No
  direct bucket access. Retire old routes independently of object deletion (§4.3).
- Allocate version under the property lock, retain global publication-key uniqueness, require matching origin,
  job, property, content and approved input on replay. Record promotion intent before copying, validate immutable
  objects before pointer commit, recheck revisions under lock and reconcile orphaned staging/promotions. Reserve
  IDs before promotion for initial jobs, replacing the current in-transaction copy. Bind the reservation to job,
  operator capability, expected revision and exact manifest. Preserve first-only credit settlement, audit, job
  revision and outbox. Replay returns the original receipt without reactivation.
- Update pilot `buildUpdatedDossierBody`, job `buildPublishDossier`, `publish_listing_job`, rollback and
  unpublish (`app/src/app/api/ops/listings/[slug]/`) together. Publish/rollback a property bundle only with
  property authority, matching privacy approval and §1.5 fan-out. Preserve newer offer facts, privacy and paused
  states. Unpublishing one listing only drops its access. Replace `ops_listing_object_purge`
  (`outbox-worker.ts:519-549`) before sharing. Explicit property withdrawal fences new references and rollback
  under lock, detaches all affected pointers, revokes routes, then queues durable deletion by validated prefix.
  Check all references including same-SHA bundles and pending promotions. Never purge a shared or reusable twin on
  listing archive. Keep withdrawn prefixes tombstoned through retries and prevent reattachment.

### 1.7 Re-listing, handover, co-listing

| Scenario | Rows written | Bundle bytes copied |
|---|---|---|
| Lease ends, owner re-lists | new `listings` row (`draft`), private draft suggestions, new slug and short ID | 0 |
| Lease and sale together | second `listings` row with `transaction_type = 'sale'` | 0 |
| Owner authorizes a broker | one `property_members` row (`authorized_agent`); the broker creates their own listing | 0 |
| Two brokers co-list | two `listings` rows, two listers, separate leads and Q&A | 0 |
| Owner sells; buyer joins Mirasa | `property_members`: old owner revoked, new owner added by operator after evidence; all listings archived | 0 |
| Renovation, new tour | new `tour_bundles` version under the same property; `current_bundle_id` moves; dossiers fan out | new bundle only |

Leads and questions stay with the listing that received them. They are never visible to another listing's lister on
the same property (§3.4).

### 1.8 Migration from `001`–`011` and the live pilot row

Append-only migrations, with a reader-compatible expansion. Keep reads live throughout.

1. **013 expand.** Create §1.2 structures with nullable new references, version columns, lifecycle compatibility
   and registry scope. Defer short IDs to E2 and organizations to E3. No new runtime table grants. Deploy
   compatible readers and all new writer paths dark. Do not enable multiple offers yet.
2. **014 reconcile.** For the pilot, drain in-flight writes and gate all affected mutations (including bot/cron,
   question, publish, rollback and ops) for a bounded transaction. Use lock timeout and retry, keep GETs
   available. Lock source tables against writers, backfill and atomically activate the compatible write path
   before reopening. A larger rollout needs online dual writes or change capture and a final locked delta. Never
   leave a write gap between backfill and cutover.
   - Preserve text site keys through `sites.legacy_site_key`, enforce building/site agreement, property ID =
     original listing ID and origin FKs. Initialize lister from owner, transaction from RESO type, lifecycle per
     §1.4, visibility per §4.1, precision, plan, current bundle and property version. Copy `listing_private`
     physical fields, including the original intake job reference, into `property_private` before deleting any
     source column. Preserve the private scope of notes. Populate the matching current
     `listing_dossiers.property_facts_version` without touching body or digest, leave unknown historical versions
     nullable. Set expiry at activation under the new policy, avoid expiring existing homes during migration.
   - Map every registry key explicitly. Reconcile current facts against the actual current dossier, hot fields
     and private columns. Pilot publication need not populate `listing_facts`. Preserve dossier-only fields and
     `system_default` provenance where valid, extend storage checks before import, retain private-only values
     privately and stop on conflicts. Copy physical rows with source IDs and history links. Supersede legacy
     physical current rows at cutover without deleting `listing_questions.answer_fact_id` targets. Add a separate
     FK for property answers and enforce at most one fact reference with correct scope, listing/property and
     field. Re-run by stable source IDs, assert equality, counts, missing/extra rows, versions and full joins.
     Never treat ignored conflicts as success.
3. **015 contract, after one compatible release.** Validate and require property FKs and populated
   lifecycle/registry fields. Leave optional fields nullable. Add `UNIQUE(property_id,id)` and
   `UNIQUE(property_id,version)` on bundles, and `UNIQUE(property_id,id)` on listings. Add same-property composite
   FKs from bundle origin to listing, media to bundle, and both current pointers to bundle. Use
   `(property_id,bundle_id)` for media, `(id,current_bundle_id)` for properties and
   `(property_id,current_bundle_id)` for listings, all referencing `tour_bundles(property_id,id)`. Insert property
   and listing with null pointers before inserting bundle and moving pointers. Retain media's origin FK and bundle
   uniqueness from `002:184-224`. Replace `listings_current_bundle_fkey` (currently
   `(id,current_bundle_id) → (listing_id,id)`) only after validating its replacement. Ensure no mismatched
   pointers at commit. Install the partial index, enforce scope, finish private-column cutover and replace the
   view preserving column names/order/types. Disable obsolete RPC signatures and direct ops writes superseded by
   controlled functions (`009`, `010`). Activate sharing only after E2–E4.

Until cutover abort safely on discrepancies. Afterwards keep the compatible writer or roll forward, never drop
authoritative data or restore a stale dump over live writes. E1 changes no pilot slug, ID, snapshot or prefix.

---

## 2. URLs, slugs and identity

### 2.1 What is wrong with `zr3-1615`

It encodes tower, floor 16 and unit 15. The contract already forbids that unless precision is `exact`: "Must be
opaque when unit_precision is not exact" (`contracts/mirasa.listing-1.schema.json:33-37`), and the plan requires an
"opaque site ID and random slug" (`PLAN:869-886`). The pilot is currently `exact` in its fixture
(`contracts/fixtures/zr3-1615.listing.json:9`), and the UI audit recommends showing floor and building only
(`AUDIT:675-687`). The slug is also hard-wired into `app_config.pilot_listing_slug` (`001:67`), the fixture loader
(`loader.ts:14-15`) and media keys built as `${slug}-photo-NN` (`app/src/app/api/ops/pilot/publish/handler.ts:138`).

### 2.2 Slug format

```
/p/<readable>-<shortId>
/p/can-ho-2pn-<site-slug>-k7m4x9p2qd
```

- **`shortId`**: 10 characters of lowercase Crockford base32 (no `i l o u`), 50 random bits from a CSPRNG, stored in
  `listings.short_id` with a unique index. It is **not** derived from the UUID: a UUIDv7 prefix is a timestamp and
  would leak creation order.
- **`readable`**: `<type>-<bedrooms>pn-<site-slug>` using an approved coarse site slug only where permitted. At
  hidden precision omit the site. Truncate ASCII decoration to fit 63 characters including separator and ID. It
  never contains tower, floor, unit, stack, street number, price or the lister's name. A generator test asserts this
  against `property_private` for every fixture.
- The whole string still satisfies the existing check `^[a-z0-9][a-z0-9-]{2,62}$` (`002:15`, `loader.ts:20`), so
  `listings.slug` keeps holding the canonical slug and no reader changes type.
- **The short ID is the identity; the readable part is decoration.** Site renames and bedroom corrections change the
  canonical slug without breaking any link.

A slug is not an access control (`PLAN:48`). Fifty bits stop casual enumeration of unlisted listings when combined
with a rate limit on all slug lookups (added in E2); they do not make a listing confidential. Confidential means `private` (§4).

### 2.3 Resolution order

```mermaid
flowchart TD
    A["GET /p/:slug"] --> B{"Exact canonical slug?"}
    B -- yes --> V{"Reachable?"}
    V -- yes --> R200["200 render"]
    V -- no --> R404["404"]
    B -- no --> D{"Exact reserved or historical slug?"}
    D -- gone --> R410["410 Gone"]
    D -- redirect --> E{"Target reachable and redirect safe?"}
    E -- yes --> R301["301 to current canonical"]
    E -- no --> R404
    D -- reserved --> R404
    D -- none --> C{"Current short ID and safe alias?"}
    C -- yes --> R301
    C -- no --> R404
```

"Reachable" always means anonymous reachability (§4). Unreachable exact matches stop at 404. Resolve tombstones
before suffix fallback. A gone row is a permanent historical public URL tombstone, independent of current listing
state. No Location, target or metadata. Never create one for a never-public URL.

### 2.4 `listing_slug_redirects`

| Column | Notes |
|---|---|
| `old_slug text PRIMARY KEY` | same regex as `listings.slug` |
| `listing_id uuid NOT NULL REFERENCES listings(id)` | the target is an ID, never another slug |
| `disposition text NOT NULL CHECK (disposition IN ('redirect','gone'))` | `gone` retires a revealing URL without confirming where it went |
| `reason text`, `created_at`, `created_by` | audit |

Use a single claim registry keyed by normalized slug for canonical, reserved and historic names. Reserve it
transactionally with a unique constraint, including during backfill. Cross-table check triggers alone race. A
definer RPC locks the listing, claims the new slug, retires the old one and updates the dossier and routing
together. No reuse by another listing, no cycles back to redirected names. Require a non-null disposition. Serve
301 only to a different reachable canonical name on the configured origin. Strip arbitrary query data, allow only
validated locale and media selectors. Short-ID fallback is for safe generator-shaped aliases of the same active
ID, never a retired ID or arbitrary user prefix. Rotate short ID and disable all old aliases on privacy tightening
or link revocation. Keep retired short IDs permanently reserved in the generator. On public → unlisted transition
revoke old rediscoverable links and issue a fresh share URL. Emit explicit HTTP statuses before streaming. No
framework default 308.

**Reserved slugs.** A `reserved_slugs` table, also enforced in the generator: `_fixture` (already special,
`app/src/app/p/[slug]/media/[...path]/route.ts`), `new`, `edit`, `admin`, `api`, `media`, `thue`, `ban`, `toa-nha`,
`account`, `signin`, `create`, `privacy`, `terms`, `reply`, `tours`, `atum`, `sitemap`, `robots`. Generated slugs end
in a 10-character short ID, so they cannot collide with these; the table exists to protect operator-entered slugs.

### 2.5 Migrating `/p/zr3-1615`

One migration (`016_slugs_redirects.sql`) plus one ops step, in this order:

1. Add `listings.short_id` and `properties.short_id`, backfill with generated values, set `NOT NULL UNIQUE`.
2. Create the slug claim registry, `listing_slug_redirects` and `reserved_slugs`. Route all writers including job
   `deriveSlugFromBundle`, supplied slugs and frozen `slug_hint` through the generator. No arbitrary overrides.
3. After preparing and verifying any necessary sanitized replacement, in one transaction for each listing
   (including the pilot): compute the new canonical slug; compile and insert the next dossier version with
   the new `slug` in its body (the loader requires `dossier.slug === slug`, `loader.ts:123`); update `listings.slug`
   and `dossier_version`, effective precision, hot columns and route keys. Retire the previous slug per policy.
   For the pilot retire `zr3-1615` and update `app_config.pilot_listing_slug` (`001:67`).
4. Purge the CDN and HTML cache for `/p/zr3-1615`, then resubmit the sitemap (`app/src/app/sitemap.ts`).

The redirect's `disposition` depends on OD-E1 (§7):

- **Pilot stays `exact`:** `redirect` only with explicit approval to keep publishing the mapping to a reachable
  offer. This can permanently associate the new ID with the unit.
- **Pilot drops to `floor_band` (recommended, matching `AUDIT:675-687`):** `gone`. A 301 from a URL containing
  `1615` to the new page would publish exactly the mapping the change is meant to retire. The plan's rule applies in
  full. Never first emit a 301 while the decision is pending. A cached permanent redirect or downloaded copy cannot be recalled.

**Privacy rotation gate, including later precision changes.** The pilot UUID itself contains `1615`. Keep internal
PKs, but replace public listing, media, site and asset identifiers, disallow legacy route fallback and revoke old
keys. Rebuild all projections from allowed fields against private ground truth, including title, floor, stack,
coordinates, plan source, FAQs, captions, OG, JSON-LD, client state, Mira responses/history and outgoing links.
Inspect manifest, paths, images, audio/video, Godot data and exported text. Withhold uncertain content. A shared
exact export can identify a stricter offer even via identical hashes. Require a safe common precision across
linked offers, or suppress incompatible assets and block activation until independently safe. Reuse storage only
when safe. Re-export and retire revealing bundles if necessary. E1 zero-copy is independent of this privacy
operation.

Before E2 closure, redirect old public aliases only where permitted and keep closed-beta ingress on both hosts
(`PLAN:48`). Replace hard-coded featured/sample links in `app/src/app/page.tsx`, `app/src/app/create/page.tsx` and
`app/src/app/account/page.tsx` with catalog lookups in E2. Remove production fixture fallbacks, update fixtures,
pilot tooling and tests. Serve metadata, alternates, canonical URLs, sitemap, JSON-LD and all links from the new
canonical row. No stale slug in logs, referrers or public bundles. Drain old renders, invalidate all variants
before reopening and test old media URLs directly.

### 2.6 Internal identifiers

| Thing | Identifier | Notes |
|---|---|---|
| Property, listing, account, organization | UUID primary key (existing `gen_random_uuid()`, generate new v7 IDs in trusted code) | Legacy pilot keys are grandfathered only until rotation. |
| Public handles | `short_id` (10-char base32) on listings and properties | Listing short ID in the slug; property short ID only in authorized tools. |
| Site, building | UUID primary key plus human `slug` | `sites.legacy_site_key` preserves today's text `site_id`, including the `'site-' \|\| left(replace(job_id::text, '-', ''), 12)` fallback (`008:909-913`). |
| Public storage | `public/tours/<property_id>/<bundle_sha256>/…` | Content-addressed and immutable. Stable across re-listing, slug changes and handover (§1.6). |
| Private storage | `private/drafts/<draft_id>/…` (`007:36-57`) | Unchanged. Subject to the retention sweep (§6). |

---

## 3. Accounts, ownership, delegation and RBAC

### 3.1 One account per person, several linked identities

`accounts` (`001:13-36`) stays the single person record. It already carries the self-declared lister kind
(`lister_kind IN ('owner','broker','agency')`) and bridges to Better Auth through `auth_user_id`.

| Identity | Where it lives | Can sign in to the web | Can receive notifications |
|---|---|---|---|
| Google | Better Auth `ba_account` (`001:207` onward) | yes | via email |
| Email OTP | Better Auth, same table | yes | yes |
| Atum bot DM | new `atum_bot_bindings` (§5.3) | no; opens a scoped panel session only (§5.9) | yes |
| Zalo (future) | new `zalo_bindings`, same shape; `identity_claims.kind` already allows `zalo_uid` (`001:42-48`) | no | yes |

There is **no generic `account_identities` table**. Each external channel has revision counters and platform
receipts that do not generalize, and Better Auth already owns the sign-in identities. A read-only view
`account_identities_v` unions the three sources for the `/account` screen and is reachable only through
`account_list_identities(p_session)`.

Rules:

- **No automatic merge.** `identity_claims` already makes an email "claimed once, forever" (`001:42-48`). Binding an
  external identity that is bound to another account is refused with a generic conflict that reveals no other account. Merging two
  accounts is an operator action with an audit event.
- **No shadow accounts.** A person who messages the Mirasa bot without a Mirasa account gets a sign-in link, not an
  account. This matches the platform rule for panel launch: return `not_linked` and "never create a shadow account"
  (`atum/spec/app-launch/v2/README.md`).
- **An Atum or Zalo binding is not a recovery factor.** It can be removed at any time without affecting sign-in, and
  it cannot be used to add or change an email.

### 3.2 Organizations: a seam, not a feature

Create `organizations (id, slug, name, kind IN ('agency','developer'), status)` and
`organization_members (org_id, account_id, role IN ('agency_admin','agent'), status)` in E3, empty, with nullable
`org_id` on `properties` and `listings`. No UI ships with them. They exist now because adding a tenant column to
populated tables later means a second ownership backfill. When an agency onboards, its listings get `org_id`, and
`agency_admin` gains the powers in §3.4 over rows with that `org_id` only.

### 3.3 Membership and verification

```
property_members (property_id, account_id,
                  role         IN ('property_owner','authorized_agent','viewer'),
                  status       IN ('invited','active','revoked'),
                  verification IN ('self_declared','verified_owner'),
                  granted_by, granted_at, expires_at, revoked_at)

listing_members  (listing_id, account_id,
                  role   IN ('authorized_agent','viewer'),
                  status IN ('invited','active','revoked'),
                  granted_by, granted_at, expires_at, revoked_at)
```

- Key memberships by resource and account, retain grant history with immutable grant IDs. Only verified,
  unsuspended accounts with accepted, active, unexpired grants in the current property epoch qualify. Invitations
  bind a scoped role, intended verified recipient, issuer, epoch and expiring single-use secret. Recheck issuer
  authority on acceptance. No self-elevation, ownership or verification via invitation. Lock the property on every
  change. Owner grants do not expire automatically. A deferred trigger checks at least one owner on property
  insertion and all relevant membership changes. Freeze affected property if no eligible owner remains.
- Migrate legacy `owner_account_id` to lister. Establish a self-declared owner for known owner submissions only.
  Reconcile broker, agency and ambiguous legacy rows with ops before enforcing the owner constraint. Never elevate
  a broker to owner through migration. Keep required legacy column equal to originating lister for compatibility
  only. Switch `011`, `010`, outbox and every owner check before enabling delegation.
- Lister rights require both the listing assignment and a current owner or property-agent grant. Bind delegated
  rights to the specific parent grant. Property agents can create their own offers, without access to other
  brokers' offers. Listing agents can only run the named offer. A property viewer receives preview/counts across
  that property. No agency powers until explicitly enabled with same-organization checks on each resource.
- Revocation, expiry, suspension and transfer fence all derived grants, previews, pending invites, prompts and
  deliveries immediately (including on reads before cleanup). Pause delegated listings on loss of authority,
  require fresh authorization for resume. Owner-imposed pause, visibility and precision limits cannot be relaxed
  by delegates. Transfer increments ownership epoch, archives previous offers, invalidates prior access and
  verification and requires explicit renewed media rights. Never grant a new owner old listing data by joining
  through the property alone.

**Verification tiers.** Two different facts are being verified, so they are stored in two places.

| Tier | Meaning | Stored on | Evidence (operator-reviewed) |
|---|---|---|---|
| `self_declared` | The person said so at sign-up | default everywhere | none |
| `verified_owner` (Chính chủ) | This account owns **this property** | `property_members.verification` | title document or sale contract matching the unit in `property_private` |
| `verified_broker` (Môi giới) | This account is a licensed broker | `accounts.broker_verification` (new column) | practising certificate, plus the owner's authorization for each property |

A `verification_requests` table holds the request, the private object keys of the evidence
(`private/verification/<request_id>/…`), the reviewer and the decision. Evidence objects are deleted 30 days after the
decision by the §6 sweep; that period must be added to `/privacy` before the feature is enabled. The audit is explicit
that the evidence standard must be defined first (`AUDIT:657-671`), and what counts as sufficient is a legal question
for the owner (§7, OD-E4). Until then every badge reads as self-declared.

The public badge is derived, never stored:

| Lister is | Shown on the listing |
|---|---|
| active `property_owner` with `verified_owner` | "Chính chủ · đã xác minh" |
| `authorized_agent` with `verified_broker` and a current grant from a `verified_owner` of this property | "Môi giới · đã xác minh" |
| anything else | "Chủ nhà" or "Môi giới" with no verification mark |

### 3.4 Authorization matrix

"Lister" means the account in `lister_account_id` for that listing. "Owner" means an active `property_owner` of the
listing's property. Operator actions run from the tailnet under `mirasa_ops` and are always audit-logged.

| Action | Anonymous | Signed-in visitor | Viewer | Agent (listing) | Lister | Owner | Agency admin (own org) | Operator |
|---|---|---|---|---|---|---|---|---|
| View public or unlisted page | yes | yes | yes | yes | yes | yes | yes | yes |
| View private listing preview | 404 | 404 | yes | yes | yes | yes | yes | yes |
| Send a viewing request or question | yes | yes | yes | yes | yes | yes | yes | n/a |
| See lead and question **counts** | no | no | yes | yes | yes | yes | yes | yes |
| Read lead contact details | no | no | no | yes | yes | **no**, unless also the lister | yes | yes |
| Answer questions, edit listing facts | no | no | no | yes | yes | no, unless also the lister | yes | yes |
| Change lifecycle of a listing | no | no | no | pause and resume only | yes | pause or archive any listing on their property | yes | yes |
| Change listing visibility | no | no | no | no | yes | yes | yes | yes |
| Lower `unit_precision` on a listing (more private) | no | no | no | no | yes | yes | yes | yes |
| Raise the property's precision ceiling | no | no | no | no | no | yes | no | yes |
| Read private address | no | no | no | explicit grant | explicit grant | yes | explicit grant | yes |
| Edit property facts, request a new tour | no | no | no | no | no, unless also an owner | yes | no | yes |
| Create a listing on the property | no | no | no | no | property-level agents only | yes | for org properties | yes |
| Invite or revoke members | no | no | no | no | on own listing | on property, revoke derived grants | on org rows | yes |
| Transfer ownership, set a verification tier | no | no | no | no | no | no | no | yes |
| Link or unlink own Atum binding | n/a | self | self | self | self | self | self | no |

Matrix limits apply to every path. Only reachable offers accept public forms. Viewer counts reveal no individual
rows. Listing access never includes ownership evidence or notes. Only the lister can grant listing-agent PII
rights. An owner cannot invite themselves into another broker's listing. For property questions send the owner
just a canonical field request: they may confirm that property fact, without seeing the asker or raw broker
question. Only authorized listing actors handle private replies. Property-scoped promotion requires owner
authority even when the caller is also a listing agent. Never expose another lister’s private preview or
commercial secrets via property membership alone. Property-level preview is restricted to the offer’s sanitized
rendering.

Two deliberate choices:

- **An owner cannot read the contact details of leads that came to a broker's listing.** The visitor contacted that
  lister, and the lead is the broker's working data. The owner sees counts and can pause or archive the listing. This
  is what makes co-listing acceptable to brokers. It is listed for confirmation (§7, OD-E5).
- **An owner can always pause or archive any listing on their property.** Delegation never removes the owner's
  ability to take their home off the market.

### 3.5 The RPC invariant

> `mirasa_app` never holds `SELECT` on `property_private`, `listing_private`, or lead and asker contact columns.
> Every owner or member read and mutation is a `SECURITY DEFINER` function that derives the acting account from the
> session inside the database.

**Session binding.** The `011` functions take `p_account_id` from the application (`011:15`, `011:60`), so any query
bug or injection in the `app` role can read any account's dashboard by choosing an ID. The replacement takes the
session token:

```
auth_session_account(p_session_token text) RETURNS uuid
  -- Private SECURITY DEFINER helper. Recheck under lock for mutations.
  -- ba_session.token (001:197, UNIQUE) with expires_at > clock_timestamp()
  --   -> ba_user via user_id = id, email_verified IS TRUE -> accounts.auth_user_id, status = 'verified'
  -- Raises 28000 when absent, expired, or the account is not verified.
```

Better Auth **1.7.31** (`app/package-lock.json`, `app/src/lib/auth/better-auth.ts`) signs the browser cookie. The
PostgreSQL adapter stores the raw random token. `dist/cookies/index.mjs` signs `session.session.token`,
`dist/api/routes/session.mjs` checks the signature before `findSession`, and `dist/db/internal-adapter.mjs`
queries `token` directly. OTP hashing is unrelated. `app/src/app/api/account/_lib/session.ts` currently drops the
token. Add a server-only resolver calling `getBetterAuth().api.getSession({ headers })` and bind the verified
result's `session.token` as a SQL parameter. Never accept the signed cookie string, client-supplied token or
account ID as an RPC argument from HTTP. Never serialize or log credentials, including SQL bind/error logs.
Require PostgreSQL in production, same-origin CSRF protection on mutations and a real cookie-to-RPC integration
test covering logout, expiry, suspension and spoofing. The auth role and server process remain trusted.

**Function catalog for E3.** Use dedicated NOLOGIN owners with minimal base privileges or tightly audited
`mirasa_owner` functions, schema-qualified objects, `SET search_path = pg_catalog, public, pg_temp` and fixed SQL.
Verify untrusted roles lack CREATE in public (003 can skip this). In the creation transaction revoke EXECUTE from
PUBLIC and prior runtime grantees on every signature, then grant only entry points to the indicated caller.
Default ACLs in `004:39` apply to the creating role. No grants on helpers. App handles session reads and narrow
commands. Only trusted publisher code may submit compiled snapshots, only webhook admission may record
authenticated updates and only the worker can process them.

| Function | Replaces |
|---|---|
| `account_get_self`, `account_list_identities` | `mirasa_app`'s table-level `SELECT` on `accounts` (`003:122-130`), which today exposes every account's email to the `app` role |
| `account_list_properties`, `account_list_listings` | `account_list_owned_listings(p_account_id)` (`011:15-55`) |
| `account_list_leads`, `account_get_lead` | `account_list_recent_leads` (`011:60-88`) and `loadOwnerLead` on the `ops` pool (`leads/service.ts:510-522`); `account_get_lead` writes a `lead.viewed` audit event |
| `account_list_questions`, `owner_answer_question` | `submitOwnerReply` on the `ops` pool (`questions/service.ts:458-797`) |
| `question_create_or_join` | the `app`-role `SELECT` on `listing_questions` for deduplication (`questions/service.ts:296`) and `lock_question_listing` (`010:5-12`) |
| `listing_transition`, `listing_set_visibility`, `listing_create_from_property` | operator-only status edits (`009:1-13`) |
| `property_get_private`, `property_member_invite`, `property_member_revoke` | nothing; new |

**Function rules.**

Web answers default to private. Bind a unique idempotency key to actor, question and canonical payload digest,
returning an existing result only to the still-authorized actor on an identical retry. Public promotion requires
an explicit preview and confirmation, a matching question field and expected current fact ID. Apply the same
checks on every channel (`PLAN:1842-1844`).

1. Discover IDs without locks. At READ COMMITTED, serialize per-chat or idempotency work with distinct
   transaction advisory keys first, ordered if multiple. Lock involved accounts ascending UUID `FOR NO KEY UPDATE`
   first among rows, then session, binding/intent, draft, job, property, affected listings ascending UUID,
   membership, questions, prompts and inbox in fixed order. Omit unused locks. Recheck identity, expiry, grants,
   relationships, property epoch, question status and expected versions after locking. Revocation and handover use
   the same parent mutexes. No network calls under these locks. Keep B1/C2 ordering (`004:8-18`, `008:10-15`) for
   domain → balances → holds → audit. Keep B4 turn settlement's separate account → balance → hold → turn sequence.
   Never acquire property locks after settlement. For Mira acquire the publication read fence before settlement,
   revalidate reachability and dossier version at completion/replay, suppress stale results and release via
   existing accounting paths.
2. Missing and unauthorized resources have indistinguishable responses. Counts-only actors get no lead rows,
   including names or IDs. Audit permitted contact access. Check expected monotonic listing revision (including
   visibility and lifecycle), property version, dossier version and where applicable job revision. Reject stale
   precomputed candidates and reload. A state string alone misses pause/resume cycles.
3. **No arbitrary dossier write by `mirasa_app`.** A matching SHA and slug do not authorize unrelated body edits.
   Expose session-bound, typed fact and answer commands to a dedicated server publisher role with EXECUTE only,
   separate from app and ops. Compile from a restricted authoritative snapshot, never from browser-provided JSON.
   Keep the validated TypeScript compiler in this trust boundary. Definer commit rechecks session or verified
   inbox authority, versions, allowed field scope, applicability, state/value, private-token and PII rules,
   expected identity, permitted delta and digest. Use the same procedure for web edits, Q&A and authorized
   publication. Give ops only its scoped publication entry points.
4. Write supersession, new fact, hot columns, FAQ, affected dossiers and pointers, answer, audit and
   notifications together. Do not expose private answers as public copy. Retire stale field-specific FAQs on
   change and fence competing open field prompts. A property answer fans out the fact only. Mira, SSR, media,
   catalog and notification reads must observe one committed version. Check `app/src/lib/turn/store.ts` admission,
   finalization and cached replays by ID as well as slug, including exclusions after a privacy change.

**`/reply/[token]` becomes a deep link, not a credential.** Today the emailed link alone authorizes publishing an
answer (`app/src/app/reply/[token]/page.tsx`; token built in `outbox-worker.ts:437-448`). That contradicts the plan's
own rule, "Email contains an app link only. GET is inert. Require normal sign-in… Never treat a URL or message token as
authority" (`PLAN:1842`), and emails get forwarded. After E3 the
token only identifies the question; the page requires a session and the RPC checks membership. The cost is one email
OTP for an owner who is signed out. Listed for confirmation (§7, OD-E6).

Replace the reply GET context loader (`questions/service.ts:392`), token lookup/consume defaults
(`app/src/lib/questions/reply-token.ts`), reply POST (`app/src/app/api/questions/reply/route.ts`), account detail
and owner services together. Do not mint new bearer URLs. Split shared stores so public imports cannot fall back
to ops. Keep cron token handling for legacy links until expiry.

**After E3 the `ops` pool has two caller families:** `/api/ops/*` (tailnet only) and `/api/cron/*` (cron secret). A test
fails the build if any module reachable from a public route calls `getPool("ops")` (`app/src/lib/db/pool.ts`).

---

## 4. Visibility: public, unlisted, private

### 4.1 Two independent axes

Lifecycle says whether the offer is live. Visibility says who can find it. A listing is reachable at `/p/<slug>` only
when lifecycle is `active` or `under_offer` **and** visibility is `public` or `unlisted`.

| | `public` | `unlisted` | `private` |
|---|---|---|---|
| `/p/<slug>` | 200 | 200 | 404 |
| Robots | `index, follow` | `noindex, nofollow` meta and `X-Robots-Tag` header | n/a |
| Sitemap, catalogs, building pages, home page | yes | no | no |
| JSON-LD, Open Graph | yes | Open Graph only | no |
| Mira may recommend it from another listing | yes | no | no |
| Lead and question forms | yes | yes | no |
| Member preview at `/account/listings/<shortId>/preview` | yes | yes | yes |

Migrate to `unlisted` if either `noindex` (`002:94`) or current dossier `noindex` is true. Preserve the stricter
setting on disagreement. Explicitly indexable published offers become `public`. New and ambiguous drafts start
`private`. Keep `noindex` as a one-way projection (`visibility <> 'public'`), synchronized with the dossier on
new versions and enforced by the robots and JSON-LD logic
(`app/src/lib/listings/projection.ts:76`, `:327`, `:376`; `loader.ts:95-107`).

Views:

- `public_listings_view` keeps its name and column list (`002:237-302`) and gains
  `AND l.visibility IN ('public','unlisted')` plus active/under-offer, non-expired, authorized lister, current
  epoch, eligible property and matching safe dossier/bundle checks. Mask all columns at effective precision,
  including `entry_level` (the `floor_level` mirror), `plan_source`, title, location, site and coordinates. Serve
  only validated redacted dossiers. Revoke direct app reads of raw media, FAQ, bundles and unfiltered dossier
  bodies. Use scoped projections for public reads. It answers "may this slug be served".
- New `catalog_listings_v` joins by ID to the listing for `transaction_type` and `visibility = 'public'` and the
  precision rule of §4.2. It is the only source for
  `/`, `/thue`, `/ban`, `/toa-nha/[slug]` and the sitemap. A catalog query can therefore never return an unlisted
  row, whatever filter a page forgets.

**Unlisted is discovery control, not confidentiality.** Anyone with the link can open it and forward it. The plan
says the same about slugs and `noindex` (`PLAN:48`). The copy on the visibility control must say this plainly.

### 4.2 Surfaces

| Surface | Source | Launch rule |
|---|---|---|
| `/` | `catalog_listings_v` | featured public listings |
| `/thue`, `/ban` | `catalog_listings_v` filtered by `transaction_type` | route returns 404 and is absent from the sitemap until there are 12 homes across 2 sites (`AUDIT:657-671`) |
| `/toa-nha/[slug]` | `catalog_listings_v` grouped by building | 404 until 3 public homes in that building (`AUDIT:657-671`) |
| `/sitemap.xml` | `catalog_listings_v` plus static paths (`app/src/app/sitemap.ts:7`) | add catalog and building URLs only once they return 200 |
| `/p/[slug]` | `public_listings_view` | public and unlisted |

Count distinct properties, excluding hidden rows from building counts. The thresholds are a privacy control as
well as a quality one. A building page that shows one two-bedroom, high-floor,
east-facing home in a tower with few such units identifies the unit. Therefore a listing whose effective precision is
`hidden` never appears on a building page and never contributes building-level filters; it appears in `/thue` or
`/ban` with district only.

### 4.3 Private means 404, and `/p/` never reads the session

- A private, paused, closed, expired or archived listing returns the same 404 as a slug that never existed: same
  status, same body, no `Set-Cookie`. Never 403, which would confirm existence.
- **The server render of `/p/[slug]` does not depend on who is asking.** Members preview through
  `/account/listings/<shortId>/preview`, which is always `private, no-store`. Owner controls on a public page ("edit",
  "3 new leads") are fetched client-side from `/api/account/*`, which is already `no-store`
  (`app/src/middleware.ts:73-74`). A test asserts that the `/p/[slug]` server tree imports no session helper.

**Cache policy for revocable content.** Start with dynamic rendering, no Next persistent data/route cache and
explicit Cloudflare bypass on these paths. The same policy covers alternate locales, RSC, prefetch, HEAD, 304,
Range, image optimization, OG, error and redirect responses. Invalidate old variants at cutover. Do not use
stale-while-revalidate or cache an authorization result. Route before streaming to guarantee real 404/410/301
status, using one authoritative result for headers and render. Strip spoofable request headers, never trust Host
for redirects. Confirm effective headers at the edge.

| Response | Cache-Control | X-Robots-Tag |
|---|---|---|
| Public page, catalog, sitemap | `no-store` | indexable |
| Unlisted page and gated assets | `private, no-store` | `noindex, nofollow` |
| 301, 404, 410 | `no-store` | `noindex, nofollow` on errors and unlisted aliases |
| Account, API, reply and launch | `private, no-store` | `noindex, nofollow` |

Use `Referrer-Policy: no-referrer` on sensitive pages and no third-party embeds or analytics carrying private
URLs. Match robots meta and omit unlisted JSON-LD. Check discovery rules in featured links, direct ID queries,
Mira, question and lead writes, `lock_question_listing`, `notify_listing_owner` and media before enabling
visibility changes. Recheck under the same lock as visibility changes. Never allow consent/notification side
effects on inaccessible slugs.

**Tours are gated today.** `media-handler.ts` defaults to `private, no-cache`, checks the current published bundle
and denies unknown paths. Preserve the cookieless origin and §1.6 gate, enforce no-store regardless of environment
overrides and bypass CDN caching. A private listing gets no public asset route, even if another listing has a
distinct route to the same approved bytes. Explain shared media to owners. A property-wide takedown must revoke
every route. For private previews serve session-checked safe stills only until an isolated authenticated tour
delivery path exists. Never proxy executable exports onto the account origin. Previously downloaded bytes cannot
be revoked.

### 4.4 Route map after E4

| Route | Audience | Notes |
|---|---|---|
| `/`, `/thue`, `/ban`, `/toa-nha/[slug]` | everyone | catalogs; threshold-gated |
| `/p/[slug]` | everyone | public and unlisted only |
| `/account` | signed in | properties, listings, leads, questions, identities, notification settings (`AUDIT:478-503`) |
| `/account/properties/[shortId]` | members | physical facts, tour versions, members, precision ceiling |
| `/account/listings/[shortId]` | members | commercial facts, lifecycle, visibility, members |
| `/account/listings/[shortId]/preview` | members | the listing page for any lifecycle and visibility |
| `/account/leads/[id]` | lister, agent, agency admin | exists today; moves to `account_get_lead` |
| `/account/questions/[id]` | lister, agent, agency admin | replaces the bearer form at `/reply/[token]` |
| `/reply/[token]` | signed in | resolves the token, then redirects to `/account/questions/[id]` |
| `/api/atum-bot/webhook`, `/api/atum-bot/link`, `/atum/launch/panel` | Atum / signed-in browser | E6 binding and E8 launch (§5) |
| `/api/cron/retention` | cron secret | §6 |

### 4.5 Anonymous versus signed-in

The plan's split stands (`PLAN:1618-1653`): browsing, the tour, Mira quick answers and the lead form need no account.
Signing in adds exactly three things: managing one's own homes, seeing one's own sent requests, and (later) saved
homes. Signing in never changes what a listing page shows, per §4.3.

Self-serve lifecycle from `/account/listings/[shortId]`: pause, resume, mark under offer, mark rented or sold, renew,
archive, re-list. Activation of a new listing checks, inside `listing_transition`: a current bundle on the property,
no unconfirmed carried-forward fact (§1.3), a price, and a completed sign-up.

---

## 5. Atum integration

### 5.1 What exists, verified

| Capability | Contract | Verified in | State |
|---|---|---|---|
| Send text or one photo to a member's DM | `atum.bot-api/1.1` `sendMessage`, `sendPhoto` | `atum/spec/bot-api/v1/README.md`; `sdk/packages/atum/src/bot-api.ts:335-655` | frozen contract, Andy implementation on disk |
| Receive a member's DM text | webhook, secret header `X-Telegram-Bot-Api-Secret-Token` | `sdk/packages/atum/src/text-webhook.ts`; `andy/app/api/atum-bot/webhook/route.ts` | as above |
| Idempotent send | header `X-Atum-Idempotency-Key`, kept 24 h, reuse with different fields returns 409 | v1 spec §3; `bot-api.ts:400-414` | as above |
| Buttons | URL on v1.1, URL + `atum_route` or `atum_reply` on newer rich transport | `bot-api.ts:7-9`; `sdk/release/app-protocol/package/dist/esm/bot-api-rich.js:56-80` (1.2 additive) | **no callbacks** (spec §11) |
| Reply threading | best-effort earlier inbound from the same member only, **never the bot prompt** | v1 spec §9 | on the wire; **not surfaced** by the SDK decoder or by Andy (`andy/lib/atum-bot.ts:198-262`) |
| Bind a DM to an app account | app-owned signed link, then `getLinkAttempt` and `completeLink` | `andy/lib/atum-bot-login.ts`; `andy/lib/atum-bot-binding.ts`; `andy/app/api/atum-bot/link/route.ts` | Andy calls the two control methods by raw fetch because "The SDK currently has no getFile or app-link completion method" (`andy/lib/atum-bot.ts:91-102`) |
| Report binding state | `reportBinding` | `bot-api.ts:512-539`; `sdk/packages/atum/README.md:159-179` | in SDK 0.4.0 |
| Open an app page from Atum | Panel Launch `atum.app-launch/2`, `redeemLaunch`, `authorizeLaunch` | `sdk/packages/atum/src/launch.ts:623`, `:866`; `atum/spec/app-launch/v2/README.md` | built-not-live |
| Panel menu | `atum.app-panel/1`, 1–12 pages | `atum/spec/app-panel/v1/README.md` | built-not-live |
| Groups, callbacks, native keyboards, web-app buttons | none | spec §11 cut list | not available |

Limits that shape the design: 30 messages per second per bot, a burst of 3 then 1 per second per chat, 20 per minute
per chat; webhook redelivery at 1 s, 5 s, 30 s, 2 min, 10 min and terminal at two hours; a webhook that answers 401,
403, 404, 405, 410 or a redirect pauses the endpoint (v1 spec §§3, 6).

### 5.2 Prerequisites

**Platform side (owner and platform operator; nothing Mirasa can do alone).**

1. Provision a Mirasa bot account. The pinned bot runbook covers three fixed accounts, `app-moon`, `app-andy`,
   `app-skinexa`, each moving `paused → acceptance → active` under owner control (`atum/docs/operations/app-bots.md`).
2. Register the app declaration and activate a version (`atum/docs/operations/app-registration.md` steps 1–5).
3. Declare `runtime_base_url`. The webhook host must equal it (`atum/spec/bot-api/v1.1/README.md`). If Mirasa moves
   to a dedicated domain (`PLAN:2222-2240`, D-2), the registration and webhook move with it, so settle D-2 first.

**Mirasa side.**

1. **Upgrade the vendored SDK from 0.1.0 to 0.4.0.** The vendored tarball
   (`app/vendor/sdk/anka-ventures-expert-atum-0.1.0.tgz`, `app/package.json:16`) exports only `.` and `./bot-api` and
   its client has `getCapabilities`, `sendMessage`, `sendPhoto`, `setChatChips`, `startTyping`. It lacks `apiBase`,
   `setWebhook`, `reportBinding`, `redeemLaunch`, `authorizeLaunch` and the `./bot-webhook`, `./launch`,
   `./lifecycle`, `./claims`, `./panel-html` entry points, all present in 0.4.0
   (`sdk/packages/atum/package.json`). 0.4.0 adds a peer on `@atum-platform/specialist-protocol`, which is not in
   `app/vendor/sdk/` today and must be vendored with it. The vendored runtime 0.1.2 satisfies the runtime peer.
2. **Verify the deployed protocol.** The pinned platform `atum/apps/shell/src/lib/bot-api/handlers.ts` and
   `atum/packages/protocol/src/bot-api.ts` support panel methods but do not establish `reportBinding` or
   `atum_reply` support. SDK types alone are insufficient. Pin reviewed tarballs and peer hashes, use the
   Andy-style bounded HTTPS control adapter for `getLinkAttempt` and `completeLink` (fixed credential-free origin,
   no redirects or token logging). Require a staging round trip for each enabled feature. Use plain text and
   approved account URLs on v1.1. Enable reply buttons only after positive capability negotiation and a verified
   rich reply round trip. Typed coded answers work without buttons.
3. **Configuration.** Add `ATUM_BOT_TOKEN`, `ATUM_BOT_ID`, `ATUM_BOT_REGISTRATION_ID` (platform UUID, distinct
   from numeric getMe ID), `ATUM_APP_VERSION_ID`, `ATUM_WEBHOOK_SECRET`, `ATUM_LOGIN_LINK_SECRET` (independent,
   ≥32 random bytes), `ATUM_BOT_API_BASE_URL`. Pin registration and version before enabling linking. Use
   `.env.example` for shapes only. Register `allowed_updates=["message"]`. No chip hints.

### 5.3 Identity and account linking

`atum_bot_bindings`, modelled on Andy's proven tables (`andy/database/migration-043-atum-bot-channel.sql`,
`andy/database/migration-044-atum-bot-owner.sql`):

| Column | Notes |
|---|---|
| `bot_id uuid` (registration), `pairwise_user_id bigint` | `UNIQUE (bot_id, pairwise_user_id)`; range check `1..4503599627370495` as in Andy |
| `chat_id bigint` | `CHECK (chat_id = pairwise_user_id)`; DM only |
| `account_id uuid` | partial unique index on `(bot_id, account_id) WHERE status IN ('active','undeliverable')`: one Atum chat per account per bot |
| `status` | `active`, `revoked`, `undeliverable` |
| `binding_revision bigint`, `platform_revision bigint` (nullable) | local counter and the platform's receipt, as in Andy 044 |
| `last_binding_id uuid`, `linked_at`, `revoked_at` | one-use redemption ledger key and audit |

Require non-null keys, chat, status and account. Retain a stable binding UUID and monotonically increasing local
revision per bot/person across revocations. Treat undeliverable as still assigned for uniqueness. No browser or
`mirasa_app` table access. A pairwise number is an identifier, never proof. Only the authenticated webhook admits
DM events.

**One ceremony for both starting points.** A forwarded signed chat URL plus a confirmation POST is insufficient. A
malicious sender controls both the chat and its displayed name. Start on the web by default. A first DM can send
an inert URL to the same account screen (rate-limit welcomes). Never put chat claims in this URL. Ignore
unsolicited start payloads.

```mermaid
sequenceDiagram
    autonumber
    participant B as Signed-in browser
    participant W as Mirasa
    participant DB as Postgres
    participant M as Member in Atum
    B->>W: POST start link with fresh session and CSRF
    W->>DB: Reserve expiring intent bound to this session
    W-->>B: Show random challenge to send to the bot
    M->>W: Authenticated DM webhook carrying challenge
    W->>DB: Claim intent once for this chat and queue fresh proof
    W-->>M: Send second secret only in this DM
    B->>W: POST secret and explicit confirmation
    W->>DB: Consume intent, bind, enqueue platform sync atomically
    W-->>B: Show binding and sync status
```

- For web start (Flow B), generate ≥128 random bits as base64url. Type `/start <challenge>` in the bot or use a
  confirmed platform start URL (v1 §4, 1–64 URL-safe characters). DM start (Flow A) leads to that same step. No
  query parameter can set the challenge on the browser side. No binding, login or unlink on GET.
- Store hashed proofs with bot, session fingerprint, account, intended action, expected previous
  binding/revision, 10-minute absolute expiry and attempt cap. Accept the first matching DM once. Generate a fresh
  high-entropy proof for that chat, never in a URL, enter it manually in the initiating session. Protect transient
  delivery secrets, never log them and destroy on consumption/expiry. Display the signed-in account and
  notification consequences, warn against sharing codes. Rate-limit both sides. Require recent reauthentication,
  exact Origin, CSRF and no-store/no-referrer. Session switch, expiry, competing attempts, revision change or
  wrong proof invalidates the operation.
- In a restricted RPC lock chats deterministically then accounts and binding rows (§3.5), check both proofs and
  commit consumption with a unique redemption ID. Reject a chat assigned to another account. An explicit
  replacement revokes the prior chat first in the same transaction, closes prompts, invalidates sessions and bumps
  both revisions. Concurrent inserts must satisfy both unique constraints. Never create a shadow account or
  auto-merge. Unlink from the web uses the same security and fencing, cancels queued sends and immediately
  invalidates local authority. A send already in flight cannot be recalled.

**Platform synchronization follows local commit.** Write durable, ordered operations for both new and replaced
persons. Fence each network step and receipt write by exact bot, person, binding ID, operation and local revision.
No network calls inside DB locks.

- Panel attempts are optional and owner-issued via the platform desktop. `getLinkAttempt({user_id})` can return
  null. Only for a matching current pending operation, validate attempt UUID, person, approved `app_version_id`
  and nonnegative safe `expected_revision`. Send `completeLink` with those four fields plus
  `profile: "atum.bot-link-completion/1"` and `state: "linked"` or `"unlinked"`. Require exact echo, registration
  `bot_id` and resulting `binding_revision` equal to expected + 1
  (`atum/supabase/migrations/0400_bot_panel_launch.sql:86-108`). Completion is one-use. On uncertain, expired or
  reused attempts reconcile or require a fresh owner attempt. Do not replay against a different attempt or infer
  success. Clear platform authority on every local change. No verified receipt means panel disabled. DM binding
  stands independently.
- If supported, report **every** link/unlink via `reportBinding({userId,state,reportId,reportSeq})` per
  `sdk/packages/atum/README.md:159-179`. Allocate immutable ID and increasing safe sequence in the local
  transaction. Retry unknown with the same pair, settle duplicate/applied, discard stale without overwriting local
  state and alert on conflict. Keep report state separate from panel authority. Do not mix revision protocols
  until their interaction is verified. Disable panels on disagreement.
- Andy `andy/database/migration-033-atum-app-launch.sql` and
  `andy/database/migration-042-atum-relink-account.sql` use installation subjects and signed claim epochs. They do
  not authorize bot linking. Use the owner capture and panel fences in 044/045. App launch never substitutes for
  either local proof.

### 5.4 Outbound notifications: Atum, then email, then Zalo

The seam exists: `DEFAULT_CHANNEL_PRIORITY = ["atum","email"]` (`app/src/lib/notify/types.ts:7-10`), and the outbox
table already allows `atum`, `email`, `zalo` (`002:397-419`). Four things stop it working and one makes it unsafe.

| # | Today | Change |
|---|---|---|
| N1 | The resolver hard-codes `recipientAtumChatId: null` (`outbox-worker.ts:460`) | Resolve from `atum_bot_bindings` where `status = 'active'`, through a definer function, at dispatch time |
| N2 | The trigger writes `'email'` (`010:14-28`) and enqueue defaults to `"email"` (`outbox-worker.ts:40`) | Treat the row's `channel` as a hint only; the dispatcher selects the first eligible channel once, then follows the durable state below. Add `delivered_channel` |
| N3 | The Atum channel renders the **email** template as text with one "Open Mirasa" button (`app/src/lib/notify/atum-channel.ts:52-68`) | Give each template its own Atum renderer (short text, reply buttons, a session-gated URL) |
| N4 | That button carries the bearer `/reply/<token>` URL (`outbox-worker.ts:437-448`) | Atum buttons point at `/account/questions/<id>` or `/account/leads/<id>`, which need a session (§3.5) |
| N5 | **Unsafe:** on `failed` the dispatcher falls through to the next channel (`outbox-worker.ts:280-305`), and the Atum channel reports an `unknown` send as a retryable failure (`atum-channel.ts:96-101`). In 0.4.0 every 5xx, timeout and network error is `unknown` (`bot-api.ts:380-389`). A slow Atum send therefore produces an Atum message **and** an email | See the rule below |

**Delivery rule.** One durable outbox item per event and authorized recipient. Preserve `dedupe_key` as the unique
business key, adding the recipient dimension on fan-out. Use a separate bounded provider key such as
`notice:<outbox UUID>:0` matching `[A-Za-z0-9:_-]{1,128}`. Do not expose asker identifiers in keys. Migrate
pending rows without changing already attempted provider keys or sending old email attempts through Atum.

| Atum result | Action |
|---|---|
| `accepted` | Persist `value.messageId` and finalize. This proves reservation only. |
| Unconfigured, offline circuit open or no eligible binding before dispatch | Select email if consented. |
| Definitive SDK `rejected` with no prior uncertainty | Honor `retryAfterSeconds` for 429 or choose email. Mark undeliverable only for confirmed chat refusal against that exact revision. Alert on credential errors. |
| `unknown`, malformed response, 408/409/425, network loss, 5xx, expired sending lease | Same frozen operation only. No automatic email, even for leads, unlink, later rejection, circuit opening or timeout. |

Persist `notification_deliveries` uniquely by outbox and channel with state, frozen request, recipient and binding
revision, consent, provider key, first attempt time, lease/fence and receipt. Claim transactionally, revalidate
eligibility and record possible dispatch **before** network I/O. Reclaim expired leases with new claim IDs.
Conditional completion, prompt activation and final outbox state commit together. A stale worker cannot select
another channel. Freeze channel choice once email starts and reuse its idempotency key and payload on retries
within verified provider guarantees. Never fail over from a possibly sent channel. Check binding, roles, address,
subject state, privacy and consent before every dispatch. Cancel obsolete work and never retarget a frozen send.
Use generic session-gated pointers to minimize in-flight exposure.

Retry unknown Atum requests with identical chat, bot, key and fields for at most 23 hours from first possible send
(24-hour retention), bounded by prompt validity and retry budget. Enforce deadline at network dispatch. On
exhaustion quarantine for reconciliation and show dashboard status. This trades possible missed alerts for
duplicate prevention. Never claim exactly-once receipt. Honor bot and rolling chat limits (§5.1) across workers,
including replies. Serialize per chat without holding DB transactions across sends. No automatic digest
substitution for attempted rows.

### 5.5 Notification catalog

Snapshot eligible recipients at enqueue in E3, recheck at dispatch. Replace `010` and its single-owner resolver
together. Keys below are event bases. Use an opaque per-recipient suffix, a transition ID for repeatable events
and separate non-personal keys for asker deliveries. Preserve storage tasks, ops alerts and address-only email
flows outside bot routing. Add templates and localized copy in `app/src/lib/mail/templates.ts` and
`contracts/copy.json` before enqueueing.

| Template | Trigger | To | Atum message | Dedupe key |
|---|---|---|---|---|
| `owner_new_lead` | lead insert (exists) | lister, agents | "Có yêu cầu xem nhà mới cho ‹title›" + URL button to the lead | `owner_new_lead:<lead>` |
| `owner_first_question` | first asker of a question (exists) | lister, agents; owner for property-scoped fields | canonical question + reply buttons if authorized (§5.6), otherwise account link | `owner_question:<question>` |
| `asker_answer` | answer published (exists) | each asker | generic link to an authorized answer, no private text | existing key |
| `job_needs_info` | tour job enters `needs_info` (`008:22-54`) | job's account | generic request + URL button to the intake | `job_needs_info:<job>:<event>` |
| `job_published` | publish (exists, `008:1178-1205`) | job's account | "Tour đã sẵn sàng" + URL button | existing key |
| `job_status` | accepted, in progress, review, rejected | job's account | digest only, except `rejected` | `job_status:<job>:<status>` |
| `listing_expiring` | 7 days before `expires_at` | lister | URL button to lifecycle controls | `listing_expiring:<listing>:<date>` |
| `owner_digest` | daily or weekly cron; skipped when empty | per preference | counts of views, leads, open questions | `owner_digest:<account>:<period>:<date>` |

Preferences live in `notification_prefs (account_id, topic, channels, digest, quiet_start, quiet_end)`. Defaults:
Atum then email; digest weekly for opted-in summaries. Preserve first-question delivery and six-hour grouping for
later questions (`PLAN:1841`) using locked per-listing batches with immutable membership, distinct batch keys and
one interactive prompt at a time. Use quiet hours 21:00–08:00 Asia/Ho_Chi_Minh for everything except leads.

### 5.6 The two-way reply loop

There are no callbacks, so a button press arrives as an ordinary text message from the member. The design is a small
per-chat state machine plus two tables.

- `atum_bot_inbox (bot_id, update_id, chat_id, received_at, payload, binding_id, account_id, binding_revision_at_receipt, state)` with
  `UNIQUE (bot_id, update_id)`. The webhook inserts before answering 2xx, as Andy does
  (`andy/docs/atum-bot-api-channel.md:42-45`); only a matching bot/update and payload is a harmless duplicate.
- `atum_prompts (id, bot_id, chat_id, bot_message_id, account_id, binding_id, binding_revision, kind, subject_id, expected_versions, step_nonce, state, draft_value, expires_at)`
  with `UNIQUE (bot_id, chat_id, bot_message_id)`.

```mermaid
sequenceDiagram
    autonumber
    participant V as Visitor
    participant App as Mirasa app
    participant DB as Postgres
    participant O as Outbox worker
    participant P as Atum bot host
    participant L as Lister in Atum

    V->>App: asks a question on /p/<slug>
    App->>DB: question_create_or_join, outbox row owner_first_question
    O->>DB: reserve single sending prompt and freeze step code
    O->>P: send coded question with frozen key
    P-->>O: message_id
    O->>DB: record receipt and activate awaiting_choice
    L->>P: sends coded choice as member text
    P->>App: authenticated webhook with coded text
    App->>DB: inbox insert, then 200
    App->>DB: match prompt, check binding_revision
    App->>DB: owner_answer_question_via_atum(...) in one transaction
    Note over DB: fact, FAQ row, dossier v+1, question status, asker outbox rows
    O->>P: send queued confirmation with stable update key
    O->>V: asker_answer by Atum if bound, else email
```

**Prompt states.**

```mermaid
stateDiagram-v2
    [*] --> queued: another prompt is active in this chat
    [*] --> sending: chat free
    queued --> sending: previous prompt closed
    sending --> awaiting_choice: accepted
    sending --> expired: failed or unresolved
    awaiting_choice --> committed: confirmed coded publication
    awaiting_choice --> awaiting_detail: "Cụ thể…"
    awaiting_detail --> awaiting_confirm: text validates
    awaiting_detail --> awaiting_detail: text does not validate (ask again, max 3)
    awaiting_confirm --> committed: "Đăng"
    awaiting_confirm --> awaiting_detail: "Sửa"
    awaiting_choice --> dismissed: "Bỏ qua"
    awaiting_confirm --> dismissed: "Bỏ qua"
    awaiting_choice --> expired: 24 h
    awaiting_detail --> expired: 24 h
    awaiting_confirm --> expired: 24 h
    committed --> [*]
    dismissed --> [*]
    expired --> [*]
```

**Admission and correlation.** E6 owns the inbox and a restricted admission role. Derive bot identity from
endpoint configuration, validate the secret in constant time before bounded parsing, require positive safe IDs and
`chat.type = private`, `from.is_bot = false`, `from.id = chat.id` in range. Preserve authenticated `message.date`
for freshness (the SDK text callback drops it). Deduplicate by bot/update, compare payload digest on collision and
capture nullable owner, identity and revision under the same chat lock as unlink. An unbound event can never
become an answer later.

- Enforce a partial unique index on `(bot_id,chat_id)` covering sending and every awaiting state. Reserve FIFO
  before sending any question. Queued prompts have no actionable message. Recheck authority, subject and versions
  before promotion. A competing web or co-agent answer closes all prompts for that question, including queued
  ones. Treat stale queue entries as inert. Enforce a hard 24-hour maximum and close on revocation or exhaustion.
- v1.1 §9 never returns the replied-to bot message. Never match by last message, bare “Có” or “Đăng”, or by
  `reply_to_message`. Each action carries a fresh random single-use step nonce bound to prompt, subject, revision
  and state. Example rich button `{text:"Đăng: Có",atum_reply:{text:"Q <nonce> YES"}}` in
  `reply_markup.inline_keyboard`. Keep the reply single-line ≤256 and label ≤64 UTF-16 units. Show a typed
  equivalent on plain clients. Require the current code prefix on detail text too. Wrong, late, reused or missing
  codes never select another question.
- Persist a new code and a fenced outbound operation before every new step. Accept input only on the
  corresponding accepted send. Park early replies pending receipt recovery. Expire unresolved sends without
  promotion. A durable reply queue uses §5.4 keys and pacing. Never publish on an ambiguous delivery or failed
  validation.

**Interpreting it.** Compare the ASCII nonce and action token exactly. Normalize only the detail value for validation.

- `Có` maps to fact state `confirmed`, `Không bao gồm` to `excluded`. Both are offered only for fields the registry
  marks as `value_kind = 'boolean'` (`listing_fields`, `002:121-140`). Only for unambiguous positive predicates,
  send `true` for confirmed and `false` for excluded. Show the exact public result and scope before a coded
  choice, label it as publication, and offer a private web reply. Only an explicit publish choice commits. The
  confirmation message carries a "Sửa"
  button to the web form, and the dossier is versioned, so a mistake is corrected by one more version.
- `Cụ thể…` moves to `awaiting_detail`. The next correctly coded detail goes through the existing validator
  `validateAndFormatPromotedFact` (`dossier-builder.ts:374`). The bot echoes the formatted answer exactly as it will
  appear and publishes only on `Đăng`. **Free text is never published without that echo and confirmation.**
- A failed PII or unit-number check ends the prompt with an explanation and a button to the web form. The check is the
  one in `owner_answer_question` (§3.5), so the web and Atum paths cannot disagree.

**Atomic promotion.** Grant `owner_answer_question_via_atum` only to the authenticated inbox processor. It accepts
an inbox ID, derives the actor, prompt, allowed operation and value from persisted validated input, then uses §3.5
with the same trusted compiler. Under lock require unused inbox, matching bot/chat, captured
identity/account/revision equal to both live binding and prompt, valid step and time, open subject, grant and
matching versions. Consume update, transition prompt, invalidate sibling prompts and enqueue responses atomically
with any promotion. For unrecognized fields, ambiguous values or private questions, provide only the web route. No
generic sign-in or authority to edit other fields.

**Ordering and recovery.** Process the first unfinished update per bot/chat by update ID under the transaction
advisory lock (§3.5), with durable retry, bounded poison-message quarantine and cron recovery. Do not assume
contiguous IDs or use a global watermark. No synchronous work after returning 2xx is relied on. Retry bot replies
using `<update_id>:<n>` and frozen presentation.

**Webhook status codes.** 200 after a durable insert; 503 with `Retry-After` when the database is unavailable, which
the SDK handler already does (`text-webhook.ts`). Never 401, 403, 404, 405, 410 or a redirect for a transient
condition, because those pause the endpoint. A deploy must not leave the route missing.

### 5.7 Privacy and what "end-to-end encrypted" means here

Atum DMs are encrypted between the member's device and the bot. The bot is a device the platform runs: "The existing
bot host owns Matrix `/sync`, decryption, publication, webhook delivery and media"
(`atum/spec/bot-api/v1/README.md:25`). Mirasa sends and receives plaintext over HTTPS to that host. Therefore:

1. **Mirasa must not tell anyone that its Atum messages are end-to-end encrypted to Mirasa.** The honest statement is
   that they are encrypted in transit and on the member's device, and readable by Mirasa and by the Atum bot host.
2. **Atum becomes a processor of whatever Mirasa puts in a message.** `/privacy` must name it before E6 is enabled.
3. **Visitor contact details do not go into Atum messages by default.** A lead alert says that a request arrived and
   for which home; name and phone stay behind the session-gated page. This costs the lister one tap. Whether to allow
   contact details in the DM as an opt-in is an owner decision (§7, OD-A2).
4. **Question prompts use the registry's canonical wording for the field** when the question was matched to a field
   key, not the visitor's raw text, which may contain personal details (`questions/service.ts:1299-1491` detects the
   field key).
5. **DM only.** There are no group chats on this contract (spec §1, §11), so a message cannot reach a room with other
   people in it.
6. Text from unbound members is stored only as inbox rows and pruned at 30 days, including failed work. Andy prunes completed work only
   (`andy/docs/atum-bot-api-channel.md:56-59`).

### 5.8 Degradation

| Failure | Behaviour |
|---|---|
| `ATUM_BOT_TOKEN` unset, or the bot not yet provisioned | new eligible notifications use email (`atum-channel.ts:41-43`) |
| Recipient not bound before first attempt | email if consented |
| Confirmed stopped bot | fence the binding, revoke interactive access, use §5.4 and show status on `/account` |
| Atum slow or returning 5xx | same-key recovery then quarantine (§5.4) |
| Ten consecutive `unknown` results across recipients | circuit opens for five minutes: new rows skip Atum and go to email; rows already attempted keep their window |
| Continuous retryable failures for two hours | the failing lane head reaches terminal status. Endpoint pauses instead preserve backlog. Unanswered prompts expire by 24 h. The question remains available on the dashboard |
| Email (Resend) failing | retry only as permitted by §5.4, up to `MAX_OUTBOX_ATTEMPTS = 8` (`app/src/lib/notify/types.ts:12`); the item stays visible on `/account` regardless |

Keep each underlying event in Mirasa independently of delivery. Uncertain dispatch is visible to operators.
Unbound askers can use consented email for private answers, subject to recipient verification. Never publish a
private answer just to make it linkable.

### 5.9 Panel and DLC seam (design now, build later)

Panel Launch v2 is gated on platform readiness in E8. The seam is fixed now so that nothing else has
to change later.

- **Route:** `GET /atum/launch/panel?code=…`, handled by `redeemAndAuthorizePanelLaunch`
  (`sdk/packages/atum/src/launch.ts:866`) with Mirasa's four callbacks: `resolveBinding` reads `atum_bot_bindings`;
  `reserveSession`, `activateSession`, `revokeSession` write a launch ledger shaped like Andy's
  (`andy/database/migration-045-atum-panel-launch.sql`). The envelope is verified before its JSON is parsed and lives
  60 seconds at most (`launch.ts:50`).
- **Never a relink, never a new account.** A launch for an unbound or stale subject returns the typed `not_linked` or
  `unlinked` failure (`sdk/packages/atum/src/launch.ts:739-750`). Map Andy's internal `stale_link` to `unlinked`.
- **Authority.** Validate signing keys, audience, registration, version, lifetime, bot subject and declared
  signed route. Use one idempotency key per server redemption with identical bounded retries, reject a second
  browser use. Compare the signed revision to confirmed **platform** revision in `resolveBinding`. Reject zero
  explicitly inside the callback because the SDK allows zero compatibility by default (`launch.ts:289-305`).
  Return confirmed platform revision as `bindingRevision`. Store local revision separately. Atomically reserve
  launch ID and code digest, create an unusable provisional session, authorize with Atum then recheck both
  revisions and account eligibility before activation. Revoke on denial, races, timeout or error and reap
  abandoned reservations.
- **Session scope.** Use a distinct short-lived server-side session and host-only Secure HttpOnly cookie limited
  to `/atum/panel/`. No Better Auth session or ambient web-session fallback. Clean URL via 303,
  no-store/no-referrer, redact codes. Recheck route and binding on each request, revoke on status or revision
  change. Use dedicated panel RPCs sharing policy internals. Test embedded cookie support and CSRF before enabling
  writes.
- **Framing.** Middleware sends `X-Frame-Options: DENY` on ordinary app responses (`app/src/middleware.ts:70`).
  Only successful panel surfaces may remove DENY and set CSP `frame-ancestors` to approved exact host origins.
  Narrow the wildcard SDK default (`sdk/packages/atum/src/panel-html.ts:68-72`). Launch failure pages stay
  unframeable, as Andy's do
  (`andy/lib/atum/launch-handler.ts:80-85`). "Embed messaging is cosmetic… It cannot authenticate" (launch v2 spec),
  so no authorization decision may read a `postMessage`.
- **Pages** (`atum.app-panel/1` allows 1–12): Tin đăng, Khách, Câu hỏi. They are the `/account` views in panel
  chrome, using the scoped panel RPCs. Register declared menu routes and glyphs on a conformant never-activated
  version before activation, negotiate `Atum-App-Panel-Profile` (`atum/spec/app-panel/v1/README.md`). Existing
  active versions need a new version.
- **The 3D tour in a panel.** The SDK's `panel-html` helper builds zero-JavaScript documents
  (`panel-html.ts:95-109`), which cannot host a Godot Web export. A tour panel would be an ordinary app page reached
  after launch, as Andy's panel routes are. Whether the export's runtime requirements allow it inside the host's frame
  is untested. Until it is, tours open top-level through a URL button, and the deep links `?view=` and `?photo=`
  already work (`PLAN:2205-2218`).
- **DLC and Wanderlust.** The plan's position holds: the app knows a tour only as `mirasa.tour-bundle/1` plus the
  `mirasa.tour/1` bridge (`PLAN:2205-2218`). §1 makes that seam cleaner, because the exportable asset is now
  `(property_id, bundle content_sha256)`, independent of any listing, price or lister. A property twin can be offered
  to another engine only after rights review and the full privacy gate in §2.5.

---

## 6. Retention, operational safety and rollout

### 6.1 What `/privacy` promises, and what enforces it today

The published promise (`contracts/copy.json:1046`, Vietnamese at `:143`; same schedule in `PLAN:1435-1447`):

> Raw intake photos, videos, and floor plans … deleted automatically 90 days after publication, or 14 days after a
> submission is rejected or cancelled. Abandoned unsubmitted drafts are deleted after 30 days. Visitor viewing
> requests, owner questions, and Mira chat history: retained for up to 12 months … then deleted or anonymized.

The copy catalog also defines a date placeholder: "Data auto-deleted after {date}" (`contracts/copy.json:1578`).

**There is no server sweep for these records.** The only cron routes are `cron/outbox` and `cron/budget-alert`. Two existing guards
also block a naive sweep: `tour_jobs` rows cannot be deleted even by the table owner (`008:107-133`), and terminal
`conversation_turns` rows cannot be updated (`006:124-151`).

| Class | Data | Clock starts | Period | Action |
|---|---|---|---|---|
| R1 | Raw intake objects under `private/drafts/…` and their `media_assets` rows (`007:36-57`) for a published job | `tour_jobs.published_at` (`008:22-54`) | 90 days | delete objects; set `media_assets.status = 'deleted'` |
| R2 | The same for a rejected or cancelled job | `tour_jobs.closed_at` | 14 days | as R1 |
| R3 | Unsubmitted open or abandoned drafts with no activity (`listing_drafts`, `007:12-22`) | `updated_at` | 30 days | status `abandoned`; delete media as R1; clear `payload_json` |
| R4 | Lead contact fields (`leads`, `002:307-332`) | `created_at` | 12 months | delete lead rows and contact-bearing derivatives |
| R5 | Askers (`002:380-395`) and raw questions/replies (`002:336-358`) | `asked_at` and `first_asked_at` respectively | 12 months | delete askers and raw questions, retain only separately sanitized public content |
| R6 | Mira chat text (`conversation_turns`, `006:48-91`) | turn `created_at` | 12 months | redact text and parts columns |
| R7 | Reply tokens (`question_reply_tokens`, `010:35-43`; 14-day lifetime, `app/src/lib/questions/reply-token.ts:6`) | `expires_at` | 30 days | delete |
| R8 | Atum inbox rows and prompts (§5.6) | `received_at` or prompt creation | 30 days | delete |
| R9 | Verification evidence (§3.3) | decision time | 30 days | delete objects |
| Kept | Ledger, audit events, identity claims, consent receipts | | | not swept (`PLAN:1435-1447`) |

R8 and R9 are new processing and must be added to `/privacy` before their features are enabled. R1–R6 implement
existing promises. R7 is an internal cleanup deadline. Handle the separate 90-day referral attribution cookie in
the browser.

**The date shown to a visitor and the date the sweep acts on must be the same stored value.** Add
`leads.retain_until timestamptz`, set at insert using 12 calendar months in Asia/Ho_Chi_Minh (including month-end
clamping). Backfill from original creation, never migration time. Format that deadline in the receipt, preserve
duplicate-submission privacy and deny all reads, replay and delivery at expiry even if cleanup is delayed. Use the
same timezone for calendar-day rules. Index deadlines and alert on overdue work.

### 6.2 Sweep design

```mermaid
flowchart LR
    T["systemd timer<br/>frequent bounded ticks"] -->|"POST + CRON_SECRET"| C["/api/cron/retention<br/>(ops pool, 1 connection)"]
    C -->|"1. retention_plan(class, limit)"| DB[("Postgres")]
    DB -->|"due tasks"| C
    C -->|"2. fence, abort uploads, delete and verify"| S3[("MinIO")]
    C -->|"3. retention_commit(task)"| DB
    DB --> A["audit_events<br/>retention_runs"]
    O["/api/ops/retention/runs<br/>(tailnet)"] --> DB
```

**Schema (one migration).**

- `retention_runs (id, mode, started_at, finished_at, counts jsonb, error)`.
- `retention_tasks (id, run_id, class, subject_table, subject_id, object_prefix, due_at, state, attempts,
  last_error, generation, claim_id, lease_until)` with opaque stable subject keys (surrogates for tokens/composites), `UNIQUE (class, subject_table, subject_id, generation)` and
  `state IN ('planned','deleting','objects_deleted','done','failed','held','cancelled')`.
- `retention_holds (subject_table, subject_id, reason, until, created_by)` for disputes and legal holds.
- Functions `retention_plan`, `retention_objects_done`, `retention_commit`: `SECURITY DEFINER`, executable by
  `mirasa_ops` only. `mirasa_app` gets nothing.

**Claim, fence and verify.**

1. Planning is read-only apart from aggregate run telemetry in dry run. Enforce reselects due subjects. In a
   short transaction take §3.5 locks and serialize holds on the same subject. Recheck class enablement, due time,
   withdrawal, job/draft linkage, terminal status and active uploads. Reject stale candidates. Set a durable
   deletion fence and unique claim. For R3 mark abandoned only if still idle, unsubmitted and unlinked to any job
   or listing. Track true last activity including edits and uploads. Mark fenced rows inaccessible and forbid
   reopening, signing, completing uploads or submitting. Enforce in the database as well as services. Hold
   placement must report already-started work, never pretend to reverse deletion.
2. Compute bucket and exact slash-terminated `private/drafts/<draft UUID>/` from locked authority, never from
   payload or arbitrary `s3_key`. Verify key ownership and quarantine inconsistencies. Do not touch published or
   shared prefixes. Drain outstanding writers, wait out signed capabilities, abort all incomplete multipart
   uploads including unrecorded ones. Page through keys, versions and delete markers. Check per-key errors even on
   HTTP 200. Repeat listing and multipart checks until empty. Reconcile late writes and inventory against
   tombstones periodically, including keys without asset rows. Never load object bodies. A crash after deletion
   repeats this step safely.
3. Persist `objects_deleted` only after verification. Commit DB cleanup, audit and `done` atomically with
   matching generation/claim. Reclaim expired leases without undoing fences. Failures retry from the last verified
   stage. DB-only tasks use one transaction. Recheck references when retiring tasks. No runtime wipe by raw prefix
   or table name.

**FK-safe operations (`001`–`011`).**

- **R1–R3.** Keep `listing_drafts` skeletons because listings, conversations, media and jobs reference them. Wipe
  abandoned payload to `'{}'::jsonb`, zero bytes and remove dependent intake history content at the earlier
  deadline. Tombstone assets with status `deleted`, new `deleted_at`, null filename, upload ID and optional
  fingerprints. Prune matching draft payload copies. Never delete jobs or mutate `tour_job_events`. Preserve job
  IDs, credits, original digest and event history. For approved R2 scrubbing, replace closed rejected/cancelled
  `frozen_bundle_json` with an explicit object tombstone and `scrubbed_at`, including removal of duplicate `site`,
  `trace`, notes and media metadata (`app/src/lib/intake/bundle.ts`). Label `frozen_bundle_sha256` as original
  evidence only. Update job detail, pull, download and replay paths to recognize tombstones before validation.
  Published-job refresh must use approved live facts and media, never depend on deleted originals.
- **R4.** Delete due leads after fencing and scrubbing derivatives. No incoming FK in this baseline. Keep only
  non-identifying aggregates if needed. Nulling contact fields violates the phone/email and identity CHECKs even
  if `name` is relaxed. No synthetic hash.
- **R5/R7.** Lock question, stop joining due questions, purge tokens (also cascade on question deletion), delete
  due asker rows by composite key, clear `listing_faq.source_question_id`, then delete question. At question
  deadline remove all remaining associated askers even if younger. Individual asker expiry need not remove the
  question. The outgoing answer FKs disappear with the question. Never copy raw question or private answer into a
  public FAQ. Review existing FAQs, fact references and dossier snapshots for copied personal data and redact
  affected derivatives, recompile live content and prevent rollback to unsafe versions. Standalone token expiry
  uses its own task.
- **R6.** `llm_usage_events.turn_id` references turns, turns and askers reference conversations, and holds and
  usage records support accounting. Keep minimal integrity rows and redact history in place. Add `anonymized_at`.
  Change `conversation_turns_committed_payload` to require normal payload unless redacted, and require all content
  null on redaction. Replace `conversation_turns__guard_update` with a narrowly checked exception for a dedicated
  NOLOGIN retention definer owner only, first transition to redacted, same immutable columns, terminal status,
  accounting, IDs and timestamps. Clear `user_text_redacted`, `canonical_text`, `assistant_text`, `parts_json`,
  `effects_json` and `failure_reason`. Deny marker writes by normal callers on INSERT and UPDATE. Exclude
  redactions from history and replay. Resolve stale admitted work via normal fenced failure and hold/usage
  recovery first. Keep `005` budget locks and reconciliation separate. Do not delete conversations, usage events,
  holds, balances, `entitlement_ledger`, referrals, consent receipts or audit records. Assert unchanged
  `entitlement_drift` and budget totals.
- **Derivative cleanup.** Add indexed subject references for notices, backfill from existing payloads and
  reconcile exceptions before enforce. At source expiry or withdrawal fence claims, cancel pending/dead retries,
  clear recipient, payload, links, errors, delivery snapshots and identifying dedupe strings, preserving only
  opaque idempotency evidence. Use shorter deadlines for transient secrets. Handle provider and operator copies,
  logs, exports, private snapshots and restore replay under documented schedules (`PLAN:1447`). Keep audit details
  content-free. Remove closed prompts and dependent outbound work before inbox rows or detach through nullable
  FKs. Preserve only non-content replay protection and reject stale updates using original date. Sweep R8 with
  E6/E7 and R9 with verification using the same isolated object procedure. Include abandoned verification requests
  with a defined expiry before launch.

**Dry run first.** `app_config` (`001:55-68`) gets `retention_mode` per class: `off`, `dry_run`, `enforce`. In
`dry_run` the endpoint computes candidate counts, writes a `retention_runs` row with counts, and deletes nothing. Each class runs
dry for seven days; an operator reads `/api/ops/retention/runs`, samples the current candidates without durable
deletion claims, and switches that class
to `enforce`. Order: R3, R7, R2, R1, R5, R6, R4. Leads go last because they are the least reversible and the most
valuable.

**Limits for the 3.2 GiB box** (`app/src/lib/db/pool.ts`: pool of 8, "Tuned for ASUS 3.2 GiB RAM host").

- One run at a time with a session advisory lock on one pinned connection. Release in finally or destroy the
  connection. No long transaction across object I/O.
- At most 200 tasks and 60 seconds per tick; yield between pages with durable cursors and schedule another tick
  if work remains. Run frequently enough to enforce deadlines, with daily reporting.
- Objects are listed by prefix a page at a time and deleted in batches of up to 1,000 keys. No object body is read.
- A missing object counts as deleted. A failed delete leaves the task `failed` with the error, retried next tick, and
  raised on `/api/ops/health` after three attempts.

**Audit.** Each committed task writes one `audit_events` row (`001:128-142`) with `request_id = 'retention:<task>'`,
the class, the subject table and ID, and counts. No personal data is written to the audit row.

**Proof it worked.** A view `retention_overdue_v` counts rows past their date that are not yet anonymized.
`/api/ops/health` reports it, and it must be zero after draining enforce batches. Track held and failed tasks separately.

**Backup and object-version controls.**

1. **Backups.** A deleted row survives in database backups until they rotate. The backup window must be stated on
   `/privacy` and kept short (§7, OD-R2).
2. **Object versions.** If the MinIO bucket has versioning on, a delete only adds a marker. E5 must check, and verify
   all versions can be removed in the configured bucket. A prefix cannot disable bucket versioning. Treat object
   lock or permission failures as incomplete cleanup.

**Takedown and withdrawal.** The notice says "You may request takedown or withdraw consent at any time"
(`contracts/copy.json:1694`). A request becomes tasks of the matching class with `due_at = now()`, entered by an
operator. Immediately revoke access and delivery. Keep withdrawal requests durable even if a class is disabled,
with a monitored operator path for immediate enforcement and property withdrawal per §1.6.

### 6.3 Trust boundaries after E3

```mermaid
flowchart TB
    subgraph Internet
        V["Visitor / owner browser"]
        AT["Atum bot host"]
    end
    subgraph Box["ASUS box"]
        N["Next process"]
        subgraph PG["Postgres"]
            RPC["SECURITY DEFINER functions<br/>(session or binding resolved inside)"]
            PUB["public views, registry"]
            PRIV["property_private, listing_private,<br/>lead and asker contact, bindings"]
        end
        M[("MinIO")]
    end
    TN["Operator on tailnet"]
    CR["systemd timers"]

    V -->|"HTTPS via Cloudflare Tunnel"| N
    AT -->|"webhook + secret header"| N
    N -->|"role mirasa_app: SELECT"| PUB
    N -->|"app, publisher and worker entry points"| RPC
    N -->|"mirasa_auth: Better Auth and signup"| AUTH["ba_* and bootstrap"]
    RPC --> PRIV
    TN -->|"/api/ops/*, role mirasa_ops"| N
    CR -->|"/api/cron/*, CRON_SECRET, role mirasa_ops"| N
    N --> M
```

The diagram includes the later bot path. Membership, publication and binding authority are resolved independently
of caller-selected IDs. Pool separation limits SQL privileges within one trusted process.

**Migration discipline** (unchanged from the plan, restated because every slice depends on it):

- Append-only files; expand, then backfill, then contract, with the contract step one release behind.
- Each migration sets `lock_timeout` and ends with assertions that raise on a wrong row count.
- A `pg_dump` of the touched tables is taken before any backfill or contract step on the live box.
- New behaviour ships behind an `app_config` flag and is switched on after the build is verified.
- New functions follow the house style: owned by a trusted NOLOGIN role per §3.5, pinned `search_path`, explicit
  revokes. `app/scripts/migrate.mjs` wraps each file in a transaction and applies all pending files. Set the
  intended local owner role explicitly. Deliver delayed contract files in a later release, without nested commits.

### 6.4 Slices

File numbers are proposals in the recommended merge order. One pull request per slice.

| Slice | Outcome a person can observe | Migrations | Depends on | Rollback |
|---|---|---|---|---|
| **E0** Grant hygiene | none visible; `mirasa_app` loses direct lead, asker and account email reads | `012_app_grants_tighten.sql` | nothing | retain scoped adapters |
| **E1** Property split | none visible; the pilot dossier is byte-identical | `013`–`015` (§1.8) | E0 | abort before switch, then compatible writer or roll forward |
| **E2** Slugs | `/p/zr3-1615` redirects or is gone; new URL is opaque | `016_slugs_redirects.sql`, contract revision (§1.5) | E1 | keep tombstones and masked IDs, roll forward |
| **E3** Members and session RPCs | owners answer and read leads as before; `/reply` asks for sign-in | `017_members_orgs.sql`, `018_session_rpcs.sql`, `019_drop_legacy_rpcs.sql` (one release after revoking access) | E1 | keep scoped readers, disable mutations |
| **E4** Visibility and self-serve | owners pause, re-list, and choose public, unlisted or private from `/account` | `020_visibility_catalog.sql` | E2, E3 | disable controls, preserve stricter settings |
| **E5** Retention | ops sees daily reports and enforces reviewed deadlines | `021_retention.sql` | E0 only | set `retention_mode = off`; deletions are not reversible by design |
| **E6** Atum outbound and binding | a bound owner gets lead alerts in Atum | `022_atum_bindings_inbox_delivery.sql` | E2, E3, E5, SDK 0.4.0, platform provisioning | disable new bot sends, retain uncertainty fences |
| **E7** Atum reply loop | an owner answers a question from the Atum chat | `023_atum_prompts.sql` | E6 | flag off: prompts become plain links |
| **E8** Panel launch | Mirasa pages open inside Atum | `024_atum_panel_launch.sql` | E6, platform go-live | route returns the typed failure page |

**E0 is a coordinated adapter cutover.** The grant audit is against migrations, not a live ACL dump.

- `003:122-139` grants table reads, `010:46-47` adds asker column updates. `leads/service.ts:194-207` needs
  conflict-arbiter and RETURNING privileges. `questions/service.ts:340-353` reads existing `notify_email` in its
  conflict expression. A column revoke alone either leaks contacts or breaks retries. Install narrow `lead_create`
  and `question_create_or_join` in E0 with current listing lock, consent and trigger semantics. Derive account
  from session when present, validate conversation ownership, accept only anonymous visitor input otherwise, never
  let an opaque visitor UUID alone overwrite another subscription. Return no existing contacts. Move callers,
  drain old writers and revoke table and column SELECT/INSERT/UPDATE, including `010` and old
  `lock_question_listing` EXECUTE. Extend these RPCs for property locking in E1 and eligibility at E3/E4.
- Replace `accounts` table SELECT temporarily with column grants on
  `id, auth_user_id, status, role, lister_kind, grant_status` for account bootstrap, uploads, intake, turn and
  Mira stores. `011` accepts arbitrary account IDs and even returns lead names. Introduce the session helper and
  two session dashboard adapters now, switch callers and revoke both UUID entry points from app at cutover. E3
  extends them to memberships. Preserve signup via `mirasa_auth`, including pending users, independently of
  verified-only RPCs.
- **E3 completes the boundary.** `004:1695-1711` grants signup to auth and reserve/settle/release and
  balance/referral RPCs to app. `005:976-997` exposes take/reconcile/release separately from ops sweep/alerts,
  with search paths corrected by `010:110-115`. `006` and `007` grant direct app reads and writes to chat, drafts
  and media. `008:1298-1306` grants job/event reads and submission. These paths can expose other accounts' private
  submissions or accept forged account IDs. Move scoped account, consent, conversation, upload, intake, ledger and
  job operations behind verified session entry points or isolated trusted service roles with only the required
  functions. Bind account, hold, draft, turn and budget IDs to the same authorized operation. Preserve anonymous
  budgets, signup, withdrawal, scheduled reconciliation, referrals and job workers. Remove obsolete table, column,
  sequence and function privileges after switching callers. Verify inherited privileges and all overloaded
  signatures as actual runtime roles. Never leave a legacy bypass executable while enabling the protected feature.

**Sequencing.** File numbers follow actual merge order. E1 must introduce the trusted compiler and property
locking for existing writers before E3 adds membership. Keep the pilot’s original owner checks until that switch.
E1 and E2 must not query membership or organization tables that E3 has yet to create. E2 introduces the
public-only catalog subset, route keys, cache bypass and sanitized projections it needs, E4 extends them. E3
introduces recipient-aware email delivery and dashboard URLs before Atum. The E3 identities view adds channel
branches only when their tables exist. Apply each feature’s actual eligibility predicate to every reader and
writer in its introducing migration. E5 core can follow E0 independently, extending only baseline tables. Later
slices register their own cleanup, including E6 inbox, intent and delivery data, E7 prompts and E8 panel records.
E6 must be able to link and unlink before E7 exists. Disable feature writes before rollback and never weaken prior
privacy settings.

### 6.5 What must land when

| Before public launch | With the Atum launch | At marketplace scale |
|---|---|---|
| E0, E1, E2, E3, E4, E5 with every promised class in `enforce` | E6, E7; `/privacy` names Atum as a processor and the 30-day inbox; platform has provisioned the bot | organization onboarding and `agency_admin` UI; verification with a defined evidence standard; `/thue`, `/ban`, `/toa-nha` past their thresholds; saved homes; E8; signed URLs for private bundles; the AWS cutover (`PLAN:353-365`) |

E2 is on the pre-launch list because a slug that names the unit should not be indexed more widely than it already
is. E3 is on it because the alternative is launching with owner mutations running as `mirasa_ops` inside the public
process.

### 6.6 Verification gates

| Slice | Must be shown before merge |
|---|---|
| E0 | Public lead and question flows pass under `mirasa_app`; a direct `SELECT phone_e164 FROM leads` as `mirasa_app` fails |
| E1 | Golden test: pilot dossier SHA-256 unchanged; `tour_bundles.storage_prefix` equals the derived prefix for every row; backfill is idempotent when run twice; `/p/zr3-1615` and the tour load on a staging copy of production data |
| E2 | Generator test: no slug contains any value from `property_private`; resolver table test for every branch in §2.3; redirect chain length is one; sitemap lists only canonical slugs |
| E3 | Matrix test: every cell of §3.4 exercised with a real session per role; an expired or foreign session token gets the same error as a missing row; no public-route module imports the `ops` pool |
| E4 | Private, paused and unknown slugs return byte-identical 404s; `/p/` server tree imports no session helper; an unlisted row cannot be returned by `catalog_listings_v` |
| E5 | Seven dry runs reviewed; enforce on a staging copy leaves `retention_overdue_v` at zero and the listed objects absent from MinIO; a crash injected between object delete and commit recovers on the next tick |
| E6 | Forward either link or challenge, swap sessions and race two binds. No unauthorized assignment. Test missing attempt, lost receipt, unlink/rebind, 429, 409, timeout, process death and expired lease. No cross-channel duplicate even after 23 h. |
| E7 | Two concurrent questions, simultaneous web answer, early reply, replayed old button, unlink and manual detail. One winner only, no free text without coded confirmation and identical web/DM results. |
| E8 | Reject replay, wrong route, missing receipt and stale revisions. Revoke between reserve and activate. Panel session cannot authorize ordinary web requests. |

Additional integration gates:

- E0/E3 exercise duplicate lead/asker upserts, signup, consent, credits, uploads, Mira and cron under real
  grants. Verify that an app query cannot impersonate another account or stage an arbitrary dossier.
- E1/E4 test distinct listing/property IDs, concurrent owner edits, both publish routes, replay, rollback,
  unpublish of a co-listing, transfer, expired grants and shared asset survival. Reject cross-property pointers
  and stale Mira output.
- E2/E4 fetch warmed URLs after restriction through the edge, including RSC, OG, legacy IDs, suffix aliases,
  media HEAD/Range and conditional requests. Inspect actual status, headers, metadata and export bytes.
- E5 inject upload-completion races, multipart remnants, per-key errors, held subjects and versioned objects.
  Seed FK-linked usage, FAQ, job and credit records. Verify deletion deadlines, derivative cleanup, valid
  constraints, unchanged accounting and repeatability.

---

## 7. Owner decisions to confirm

E0, E1 expansion and E5 dry runs can start before these decisions.

| ID | Decision | Recommendation | Blocks |
|---|---|---|---|
| OD-E1 | Does the pilot keep `unit_precision = exact`, or drop to floor band? | Drop to floor band, as the UI audit proposes (`AUDIT:675-687`). Then `/p/zr3-1615` becomes 410 and its media keys are regenerated (§2.5) | E2 |
| OD-E2 | Dedicated domain (plan D-2, `PLAN:2222-2240`) | Decide before Atum registration; the webhook host is tied to the declared runtime URL | E6 |
| OD-E3 | Private interactive previews at launch (§4.3) | Use authenticated stills only until isolated access is proven | E4 |
| OD-E4 | Evidence standard for "Chính chủ" and "Môi giới", with a legal check | Ship no verified badge until defined | verification feature |
| OD-E5 | An owner cannot read contact details of leads sent to a broker's listing (§3.4) | Confirm | E3 |
| OD-E6 | `/reply/<token>` requires sign-in, restoring `PLAN:1842` | Confirm; one extra OTP for signed-out owners | E3 |
| OD-E7 | Listings expire after 60 days without owner action | Confirm the period | E4 |
| OD-A1 | Ask the platform to provision a Mirasa bot and register the app | Yes, once E3 is merged | E6 |
| OD-A2 | May a lead alert in Atum include the visitor's name and phone? | No by default; revisit as an opt-in | E6 |
| OD-A3 | Confirm with the platform the URL that opens a bot DM with a start payload (§5.3, Flow B) | Optional, use manual challenge entry without it | start shortcut only |
| OD-A4 | Add `getLinkAttempt` and `completeLink` to the SDK or retain the control adapter | Upstream them, never rely on reply threading | panel integration |
| OD-R1 | `/privacy` additions: Atum as processor, 30-day bot inbox, 30-day verification evidence, backup window; legal check (plan D-9) | Approve the copy before E6 | E6 |
| OD-R2 | Backup retention window | 35 days or less, stated on `/privacy` | E5 enforce |
| OD-R3 | Scrub unit and address from rejected or cancelled jobs at 14 days (§6.2) | Yes | E5 |

---

## 8. Status and handoff

Astra reviewed the `599cbe7` proposal against Mirasa migrations 001–011, auth and installed Better Auth 1.7.31,
listing, media, publication, question, notification and intake paths, and the sibling revisions above. The review
distinguishes the platform's frozen Bot API, later SDK types and owner-issued panel attempts. Only this design
changed.

This is a source review. No migration, production ACL inspection, live bot exchange, MinIO inventory or deployment
was performed. Confirm runtime roles, the pilot snapshot and storage prefixes, MinIO versioning, edge behavior and
provisioned bot capabilities at the gates in §6.6. Start with E0 and the retention inventory. Resolve §7 decisions
before enabling dependent behavior.
