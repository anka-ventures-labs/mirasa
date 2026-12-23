# 2026-12-22: Isolated delivery integration, stored Brotli and the shared engine

Branch `t3/isolated-delivery-integration`, on `547c766`. Source: `docs/TURNKEY_ENGINE_PLAN.md` §2, §5.1-5.2, §6.3
(D1, D2). Only `app/**`, `infra/asus/**` and this file changed. No migration. Not pushed, not deployed.

## Do this when deploying

The order is in `infra/asus/README.md`, "Tours and the shared engine": app and Caddyfile together, purge the tours
host once, release the engine, run the checks, and only then publish tours that use it.

## What changed

- **Tours and the engine are now served by Pages API routes** (`app/src/pages/api/{media,engine}`), reached through
  rewrites in `next.config.ts`. Next 15.5.31 removes `Content-Encoding` and `Content-Length` from everything an App
  Router route returns, so stored Brotli reached the browser as unlabelled bytes. Handler tests passed; only a run
  of the built server showed it. The App routes `/tours` and `/api/media` were thin wrappers and are gone. A test
  fails if an App route uses these handlers again. Public URLs are the same.
- **Manifest** (`lib/storage/bundle.ts`): accepts `unit.mobile.pck` with `unit.desktop.pck`, and `.br` siblings of
  `index.html`, `index.pck` and those two packs. Every other `.br` name, orphan, duplicate or wrong type is
  refused. Old manifests parse to the same object and the same hash.
- **Publication** (`lib/storage/publish-bundle.ts`, used by the pilot and the job handler): checks length and
  SHA-256 of every file, decodes each sibling against its original with limits (64 MiB encoded, 128 MiB decoded,
  512 MiB per bundle), copies only the object version it verified and reads every copy back before the database is
  touched. A failure leaves the live tour as it was.
- **Shared engine**: `/engine/<id>/<file>` on the tours host only, four exact names, and only for an engine with an
  `inventory.json` written by `app/scripts/release-engine.mjs`. Publishing never writes there.
- **Negotiation**: full `Accept-Encoding` parsing, one ETag per encoding, ranges always from the original, 406 when
  nothing fits. The database decides before any of it. Gated answers are always `private, no-store`.
- **Compression**: off in Next, absent from the tours host in Caddy, and now done by Caddy for the app host.

## Decisions

- **The engine is read from the shell**, because `mirasa.tour-bundle/1` has no field for it. `engine_id` in the
  publish request is optional and only cross-checked.
- **Both unit packs or neither.** One alone would leave a phone or a desktop without a scene.
- **The engine ignores `TRUSTED_CLIENT_ACCEPT_ENCODING_HEADER`.** One edge copy serves everybody, so one visitor
  refusing Brotli must not put 39 MB of original wasm into the cache for the rest.
- **Trailing bytes after a Brotli stream are refused.** Node's decoder ignores them silently.

## Verification

- `npm run typecheck`, `npm run lint`, `npm run build`: clean.
- `npx vitest run --fileParallelism=false`: 591 passed, 1 skipped (it only runs when PostgreSQL is missing). 89 of them
  are new, in `app/tests/delivery-integration.test.ts`; the job publication and revocation part uses PostgreSQL 17.
- The built standalone server, alone and behind Caddy 2.11.9 with the tours and app blocks of `Caddyfile.example`,
  serving the real T1b export (39 MB wasm, 44 MB pack): 116 checks of status, length, encoding, ETag, ranges, bytes
  and refusals, and 59 with the trusted edge header on. The release script and the publication code ran against
  the same export. Storage was an S3 stand-in, and the active-tour lookup was a one-row function.
- `caddy validate` could not finish on this Mac: the example logs to a Linux path. The ops block was only parsed.

## Not done, and risks

1. **`mirasa-ops` cannot publish a delivery export yet.** `buildTourBundle({ includeSidecars: true })` also lists the
   `.br` files of the four engine files, which the app refuses by design, and the CLI stops at a shared-engine
   shell. It must list only the four approved siblings. `ops/**` was outside this slice.
2. **Nothing was tried on Cloudflare.** Its documentation does not settle how it treats `Vary`, ETags and ranges of
   an encoded origin response, or whether a Transform Rule sees the visitor's own header.
3. `//` in a path sent straight to Next gets Next's 308 before any of our code. Caddy answers 404 first.
4. A failed publication can leave unreferenced files under its own content hash. A retry checks and reuses them.
5. `S3` behaviour was checked against a small stand-in, not MinIO. Before the first release, confirm that this MinIO
   honours `If-None-Match: *` on PUT and `x-amz-copy-source-if-match`.

Next step: fix item 1 in `ops/**`, then run the README checks on the real host.
