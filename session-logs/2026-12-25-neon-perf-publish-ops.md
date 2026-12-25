# 2026-12-25 — Neon Perf Pass: Publish Pipeline, Ops CLI & Hot-Path Storage Delivery

Worker 1 (`neon-perf-publish-ops`) performance, reliability, memory, and codebase lean-down pass on Mirasa (`main` @ `dcf5cde`).

## Summary of Changes

1. **Parallelized & Single-Pass `ops/mirasa-ops` Verification, Bundling & Upload**
   - `ops/mirasa-ops/src/verify-export.mjs`, `bundle.mjs`, `jpeg-metadata.mjs`, `cli.mjs`, `tools/check-delivery.mjs`:
     - Eliminated duplicate disk reads, duplicate SHA-256 passes, duplicate JPEG metadata inspections, and duplicate `ffprobe` invocations across `verifyExport` and `buildTourBundle` via a non-enumerable `WeakMap` file/metadata cache.
     - Added bounded-concurrency `verifyExportAsync` / `buildTourBundleAsync` (concurrency 6) running file hashing, multi-threaded libuv `zlib.brotliDecompress`, JPEG inspection, and async `ffprobe` concurrently while sharing the exact same validation rules and keeping sync `verifyExport` / `buildTourBundle` 100% backwards-compatible.
   - `ops/mirasa-ops/src/publish.mjs`:
     - Replaced the sequential staging upload loop with bounded concurrency (`mapLimit`, concurrency 5) and async `readFile` while preserving `putStaged` retry/backoff on transient network/408/429/5xx faults.
     - Deduplicated dry-run summaries and connection resolution between `publishPilot` and `publishJob`.

2. **Streaming & Bounded-Concurrency Server Publish (`app/src/lib/storage/publish-bundle.ts`)**
   - Replaced serial `for (const file of manifest.files)` loops in `verifyStagedBundle` and `promoteVerifiedBundle` with bounded concurrency (`PUBLISH_CONCURRENCY = 5`, fail-fast).
   - Replaced whole-file `readStreamToBuffer` on large objects (`.pck`, `.wasm`, `.mp4`, `.br` sidecars) with single-pass streaming SHA-256 (`streamMatches`) and single-pass streaming SHA-256 + Brotli decompression (`verifySidecarStream`), keeping per-stream RAM ~128 KiB under the 350M ASUS `MemoryMax` while preserving exact byte/SHA-256 digests, Brotli limits (64/128/512 MiB), expansion-bomb abort, trailing-byte check (`decoder.bytesWritten`), `staged_digest_mismatch` precedence, conditional copy (`CopySourceIfMatch`), and read-back verification.

3. **Deduplicated Pilot & Job Publish Handlers**
   - Factored shared JSON/Zod/`staging_prefix` parsing (`parsePublishRequest`), staging verification (`verifyPublishStaging`), reservation/promotion handling (`promoteReservedStaging`), and shared schema fields (`SHARED_PUBLISH_FIELDS`) into `app/src/app/api/ops/jobs/shared.ts`.
   - Slimmed `app/src/app/api/ops/pilot/publish/handler.ts` (-170 LOC) and `app/src/app/api/ops/jobs/[id]/publish/handler.ts` (-139 LOC) with zero behavioral changes.

4. **Hot-Path Media & Engine Delivery**
   - `app/src/lib/storage/engine-inventory.ts`: Added a small bounded positive-only LRU cache (max 32 entries, scoped per `StoragePort` via `WeakMap`) for validated write-once `public/engine/<id>/inventory.json` approvals. Missing/unapproved engines are never cached; gated `/tours/*` DB authorization remains uncached for instant E4 revocation. Parallelized `isEngineServable` across all 8 engine objects.
   - `app/src/lib/storage/node-response.ts`: Added immediate upstream body cancellation when a client disconnects before response streaming and explicit `res.once("close")` teardown to destroy upstream S3 streams on aborted client sockets.
   - `app/src/lib/storage/content-encoding.ts`, `representation.ts`, `engine-handler.ts`, `media-handler.ts`: Replaced per-request `Map`/array allocations in `chooseEncoding` and `matchesEtag` with in-place scanners, cached parsed origin hosts and static immutable headers in `engine-handler.ts`, and collapsed manifest + sidecar lookup into a single pass in `media-handler.ts`.

## Before vs After Benchmarks

- **`ops/mirasa-ops` on `/Volumes/AtumRelease57/mirasa-work/aaa-v11-final/delivery` (read-only, 28 files, 12 photos):**
  - `verifyExport` (before): median **1725.9 ms** → `verifyExportAsync` (after): median **406.7 ms** (**4.24× faster**)
  - `buildTourBundle` (before): median **1011.3 ms** → `buildTourBundleAsync` (after): median **406.8 ms** (**2.49× faster**, 0.1 ms manifest overhead on top of verify; identical manifest SHA-256)
- **`publish-bundle.ts` verify + promote (27 files, 5 ms S3 RTT + ~7.5 MiB packs):**
  - Before: verify **229.0 ms** + promote **550.0 ms** = **779.0 ms**
  - After: verify **50.3 ms** + promote **111.1 ms** = **161.5 ms** (**4.82× faster**)
- **`engine-handler` latency (5 ms S3 RTT, 1 cold + 20× 200 + 20× 304):**
  - Before: cold **18.25 ms**, avg 200 **14.11 ms**, avg 304 **6.56 ms**, total S3 GETs **62**
  - After: cold **15.51 ms**, avg 200 **6.34 ms** (**2.23× faster**), avg 304 **0.03 ms** (**219× faster**), total S3 GETs **22** (**-64.5%**)

## Verification

- `(cd ops/mirasa-ops && node --test)`: 14/14 passed
- `npm run typecheck`: passed
- `npm run lint` (`--max-warnings=0`): passed
- `npx vitest run --fileParallelism=false tests/storage.test.ts tests/ops-publish.test.ts tests/delivery-integration.test.ts tests/ops-fulfilment.test.ts tests/e1-property-split.test.ts`: 5/5 files, 141/141 tests passed (including real PG17 and E4 revocation matrix)
