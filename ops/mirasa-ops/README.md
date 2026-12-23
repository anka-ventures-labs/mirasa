# mirasa-ops CLI

Pure Node 22+ ESM operator CLI for Mirasa fulfilment, media sanitization, Godot Web export verification, publishing, rollback/unpublish, referrals, and bounded operator grants (`docs/APP_ARCHITECTURE_PLAN.md` §7.2).

## Commands

```bash
# Store ops bearer token in macOS Keychain (or set MIRASA_OPS_TOKEN in CI)
node ops/mirasa-ops/bin/mirasa-ops.mjs login

# Queue & job lifecycle (speaks HTTPS over Tailscale; no database credentials)
node ops/mirasa-ops/bin/mirasa-ops.mjs queue [--state submitted]
node ops/mirasa-ops/bin/mirasa-ops.mjs show <jobId>
node ops/mirasa-ops/bin/mirasa-ops.mjs accept <jobId>
node ops/mirasa-ops/bin/mirasa-ops.mjs reject <jobId> --reason "..."
node ops/mirasa-ops/bin/mirasa-ops.mjs pull <jobId> [--dir ~/mirasa-jobs]
node ops/mirasa-ops/bin/mirasa-ops.mjs ask <jobId> --question "..."
node ops/mirasa-ops/bin/mirasa-ops.mjs review <jobId>

# Local media sanitization & export verification
node ops/mirasa-ops/bin/mirasa-ops.mjs sanitize <mediaDir> <outDir>
node ops/mirasa-ops/bin/mirasa-ops.mjs verify-export <buildDir>

# Publish (designated pilot OR full fulfilment job)
node ops/mirasa-ops/bin/mirasa-ops.mjs publish --pilot <buildDir> [--dry-run]
node ops/mirasa-ops/bin/mirasa-ops.mjs publish <jobId> <buildDir> [--plan verified|estimated] [--facts f.json] [--dry-run]

# A delivery-profile export (<build>/delivery) loads the shared engine at /engine/<id>/. Name the one that is installed.
node ops/mirasa-ops/bin/mirasa-ops.mjs publish <jobId> <buildDir>/delivery --engine-installed <engine id> [--dry-run]

# Listing lifecycle, held referrals, and bounded operator credit grants
node ops/mirasa-ops/bin/mirasa-ops.mjs rollback <slug> --to <version>
node ops/mirasa-ops/bin/mirasa-ops.mjs unpublish <slug> --reason "..."
node ops/mirasa-ops/bin/mirasa-ops.mjs referrals --held
node ops/mirasa-ops/bin/mirasa-ops.mjs referral approve|reject <refereeId> [--note "..."]
node ops/mirasa-ops/bin/mirasa-ops.mjs grant <accountId> tour_credit <n> --reason "..."
```

`publish` sends a file again after 1, 4 and 12 s if the connection drops or the server answers 5xx, 408 or 429. Any other
refusal ends it. Nothing is public until the last step, so a publish that failed can simply be run again.

## What a bundle holds

- `sanitize` strips EXIF, GPS, XMP, IPTC, comments and every APP2 block except the colour profile, and cuts bytes that
  a phone appended after the end of the picture. It only writes to `outDir`.
- `verify-export` accepts both exports: the standalone one with its own engine, and `delivery/`, which has none.
- With sidecars on, a bundle carries at most four `.br` files: the page, `index.pck` and the two texture packs. Engine
  files never travel with a listing, and neither do their `.br` files.

`node ops/mirasa-ops/tools/check-delivery.mjs <buildDir>` runs `verify-export`, builds the bundle and passes its
manifest through the application's own schema, `app/src/lib/storage/bundle.ts`. `foundation/verify.py` calls it as C1.
`node --test` in `ops/mirasa-ops` runs the tests in `test/`. The files in `tools/` are helpers, not tests.
