# Browser light, solid basins, and checks on GitHub

The proof run on a second home passed all 43 gates, but looking at it found two faults the gates had missed. The first
one was in the live ZR3-1615 as well.

## Browser rooms were 20 to 45% darker and browner than the Mac's

The Compatibility renderer has no VoxelGI, so the live bounce was missing. The room shader also tinted the lamps' direct
light with the colour meant for bounced light. `surface.gdshader` now tints only the bounce, and a small constant
`fill` (0.16, set by `tour.gd` for the browser only) stands in for the missing bounce. The value was fitted on 14 views of
ZR3. Metal pictures do not change.

**Gate L7** now compares the two renderers view by view: middle and worst ratio of brightness and of warmth
(`ALIKE` in `kit/light.py`). Both earlier builds fail it.

## Round basins were full

A whole ball stood in for the bowl, and the fixture had switched off the check that would have seen it. The basin is now
one closed vessel with an inside. `verify.py` looks into every basin whatever the fixture says about itself, and the
solidity test builds every style.

## Checks on GitHub

`.github/workflows/checks.yml` runs on standard Linux runners: the app's lint, types and tests on PostgreSQL 17, the
engine's Python suites with the pinned Godot, the static gates of every committed unit, and the operator tool. Require
the check **All checks**. The gates that need a finished build, a graphics card or private photographs stay local.

`data/blueprints/zr3-1615.blueprint.json` was stale since the loggia change; it is derived from the trace and was
written again. `test_reproducible` passes.

The first run on Linux found three things a Mac hides:

- `embreex` was missing from the install line.
- The reference plan picture is lettered in a macOS font. Its bytes are compared on a Mac only, its size everywhere.
- One database test took over 15 s, against 0.5 s here. The Linux package of PostgreSQL compiles queries it expects to be
  large (`jit`), the Homebrew one cannot. The tests and `bootstrap-pg17.sh` now set `jit = off`. **The live server still
  has it on**, and its log shows `account_list_listings` at 1.5 to 2.7 s. To apply: add `jit = off` to
  `pgdata/conf.d/99-mirasa.conf` and reload.

## Licence

`LICENSE` reserves all rights. A scan of every commit on GitHub found no credentials and no raw media.
§1.3 of `docs/APP_ARCHITECTURE_PLAN.md` is now a list of rules without references to other code.

## Verified

ZR3-1615 rebuilt from this engine: 43 of 43 gates; browser pictures compared with the photographs by eye. App: 593 tests
passed, 1 skipped. Operator tool: 10 of 10.
