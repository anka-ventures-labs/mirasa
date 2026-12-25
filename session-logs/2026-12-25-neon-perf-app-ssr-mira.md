# 2026-12-25 — App SSR, Mira & Bundle Performance Lean-Down (`neon-perf-app-ssr-mira`)

Performance, reliability, and codebase lean-down pass across `app/src/` and `app/tests/` (Worker 2 of the 4-worker pass on `main` @ `dcf5cde`).

## Summary of Changes

### 1. Fixed Remaining Signed-In Free-Text Mira Duplicate Fee-Note Bug (PR #12 Follow-Up)
- Extracted shared browser-safe `isRedundantCaveatBadge` and `joinCaveats` into `app/src/lib/listings/caveats.ts` (re-exported by `app/src/lib/listings/client-api.ts`).
- Updated `app/src/lib/turn/renderer.ts` (`resolveFactCaveats`, `formatCalcDisplay`, `renderMiraTokens`) so signed-in LC2 answers:
  - omit a short unpunctuated fee badge (`"Chưa bao gồm thuế và phí"` / `"Taxes and fees not included"`) only when the immediately following sentence already states the same in >=60% of the same words,
  - keep the fee warning intact whenever the owner's note does not restate tax/fee exclusion or when no owner note exists,
  - stop traversing `note_ref` chains past a fact key already rendered explicitly in the same reply, preventing repeated `fee_responsibility_note` blocks across `{{fact:list_price}}` and `{{fact:taxes_and_fees_included}}`.
- Applied the same caveat deduplication to Tier-0 `answer_text` in `app/src/lib/mira/quick-match.ts` (while preserving raw `card.caveats` arrays) and matched the PR #12 `rent_price_label`/`sale_price_label` label in `app/src/lib/mira/skills/public-property.ts`.
- Added focused VI/EN regression tests in `app/tests/after-release.test.ts` covering single `{{fact:list_price}}`, `{{calc:move_in_total}}`, compound `list_price` + `taxes_and_fees_included`, distinct owner notes that need the badge kept, and missing owner notes.

### 2. Eliminated Serial DB/Async Waterfalls & O(N) Per-Request Scans
- **`app/src/lib/mira/quick-match.ts`**: Replaced O(P * L) full-registry phrase scans with a module-level first-token phrase index (`Map<string, CompiledPhrase[]>`), indexed `MOVE_IN_TOTAL_PHRASES` and `TOUR_JUMP_PREFIXES`, cached normalized per-dossier view/photo/FAQ lookups in a `WeakMap`, and removed duplicate `formatFactDisplay`/`resolveCaveats` implementations by reusing `@/lib/turn/renderer`.
- **`app/src/lib/listings/{format,copy,media,view-model,page-model}.ts`**: Hoisted `Intl.NumberFormat` / `Intl.DateTimeFormat` singletons and regexes, pre-indexed lease/sale field applicability sets, unified `dossier.media` traversal into a single pass, and converted `groupRooms` to O(N) map lookups.
- **`app/src/lib/listings/loader.ts`**: Added single-query `findFeaturedRecords()` on `postgresListingSource` (eliminating the `listFeatured` -> `findPublishedBySlug` 2-query waterfall on `/`, `/create`, and `/account`).
- **SSR & API Parallelization**:
  - `app/src/app/create/page.tsx`: parallelized `resolveAuthUserFromHeaders` + `loadSample` (3 sequential DB roundtrips -> 1).
  - `app/src/app/account/page.tsx` and `app/src/app/intake/[draftId]/page.tsx`: parallelized `searchParams`/`headers()` and memoized `buildIntakeUiCopy`, `buildCreateLandingCopy`, and `rightsNoticeDigest` by locale in `app/src/components/intake/copy-slices.ts`.
  - `app/src/lib/intake/{store,service}.ts` & `app/src/lib/uploads/{store,service}.ts`: parallelized `getDraftWithAssets` / `listDraftWithAssets` (`draft_access_v` + `media_assets`) and account verification + draft reads.
  - `app/src/lib/turn/executor.ts` & `app/src/lib/mira/skills/intake.ts`: parallelized listing/draft loads with `checkAccountConsent`, and parallelized `getDraftDetail` with `listJobsByAccount` + `getTourCreditBalance` in `check_submit_readiness`.

### 3. Codebase Lean-Down (Strong Net Negative LOC)
- **`app/src/lib/turn/{store,executor}.ts` & `app/src/lib/mira/skills/intake.ts`**: Consolidated duplicated Postgres turn store transactions (`admitTurnTx`, `commitTurnTx`, `failOrFallbackTurnTx`, `checkConsentWithClient`, `getOrCreateScopedConversation`, `getRecentVerifiedHistoryRows`), shared LC2 budget tracking/dispatch (`createTurnBudgetTracker`), error/timeout helpers, `recordFailedTurn`, and `intakeToolError` — cutting **~720 lines** from `intake.ts` alone while preserving every E0-E5 RBAC, lock-order, and egress-redaction invariant.
- **`app/src/app/api/{mira,intake/mira}/turn/handler.ts`**: Shared `prepareAuthenticatedTurnRequest` and `turnNoStoreJson` across both turn routes.
- **`app/src/lib/questions/{service,dossier-builder}.ts`, `app/src/lib/leads/service.ts`, `app/src/lib/uploads/service.ts`, `app/src/lib/listings/client-api.ts`**: Hoisted enum label maps/regexes/schemas, collapsed repeated `NextResponse.json(..., no-store)` and object-rejection cleanup blocks, and removed dead exports (`COPY_SCHEMA`, `getFieldEntry`, `PropertySubType`, `KnownListingFieldKey`, `ConfirmedFact`, `ExcludedFact`, `TourSummary`, `isAccountStoreConfigured`, `RateLimitRuleName`).

### 4. Client Bundle & RSC Payload Slimming
- Extracted `containsExactUnitToken` into zero-dependency `app/src/lib/intake/unit-token.ts` so `IntakeWorkspace.tsx` no longer pulls `zod` into `/intake/[draftId]`'s client bundle.
- Lazy-loaded `app/src/components/tour/mock-tour.ts` inside `TourStage.tsx` only when `tourMode === "mock"`.
- Trimmed unused RSC props in `app/src/app/p/[slug]/page.tsx` (`L.media` keys, `bundleSha`, and unused `PhotoView` fields on `PhotoLightbox`).

## Measurements (Before vs After)

### Next.js Production Build (`npm run build`)
| Route | Before (Size / First Load JS) | After (Size / First Load JS) | Delta |
| --- | --- | --- | --- |
| `/intake/[draftId]` | `27.9 kB` / `144 kB` | `14.3 kB` / `130 kB` | `-13.6 kB` (`-48.7%` route JS, `-14 kB` First Load) |
| `/p/[slug]` | `14.8 kB` / `131 kB` | `13.4 kB` / `130 kB` | `-1.4 kB` (`-9.5%` route JS, `-1 kB` First Load) |
| `/` | `853 B` / `117 kB` | `853 B` / `117 kB` | `0 B` |
| `/account` | `4.27 kB` / `128 kB` | `4.27 kB` / `128 kB` | `0 B` |
| `/account/listings/[shortId]` | `6.41 kB` / `123 kB` | `6.41 kB` / `123 kB` | `0 B` |
| `/create` | `1.8 kB` / `118 kB` | `1.8 kB` / `118 kB` | `0 B` |
| Shared chunks | `103 kB` | `103 kB` | `0 B` |

### Hot-Path Microbenchmarks (ZR3 Fixture, Node 24, Locked Run)
| Benchmark | Before | After | Speedup |
| --- | --- | --- | --- |
| `detectFieldKeys` (10-query batch) | `249.58 µs/op` | `29.13 µs/op` | `8.6x` |
| `matchQuickQuestion` (10-query batch) | `778.72 µs/op` | `51.78 µs/op` | `15.0x` |
| `renderMiraTokens` (4-draft batch) | `28.31 µs/op` | `22.13 µs/op` | `1.28x` |
| `buildListingView + buildPageModel` (`vi`) | `317.17 µs/op` | `38.50 µs/op` | `8.2x` |
| `buildQuickChips` (`vi`) | `26.26 µs/op` | `4.23 µs/op` | `6.2x` |
| `copy lookup` (`fieldLabel + fieldApplies`) | `0.09 µs/op` | `0.05 µs/op` | `1.8x` |

## Verification
All checks executed inside `app/` under `/tmp/mirasa-heavy-test.lock`:
- `npm run typecheck`: pass (0 errors)
- `npm run lint` (`eslint src tests --max-warnings=0`): pass (0 errors, 0 warnings)
- `npx vitest run --fileParallelism=false`: **30/30 test files passed (630 passed, 1 skipped, 0 failed)**
- `npm run build`: pass
