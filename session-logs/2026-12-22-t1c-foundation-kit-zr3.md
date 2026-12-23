# 2026-12-22: Slice T1c, the engine without a listing, and ZR3-1615 as data

Branch `t3/mirasa-foundation-kit-zr3`, on `c3d13bc`. Source: `docs/TURNKEY_ENGINE_PLAN.md` §1 and §5 (T1c). Nothing
in `app/**`, `contracts/**`, `docs/**`, `ops/**`, `tests/**`, `data/**`, `foundation/mesh/**` or
`foundation/habitat/**` changed. Not pushed, not deployed. The guide is `foundation/kit/README.md`.

## What changed

- `foundation/kit/`: 56 archetypes (20 fixtures, 10 props, 6 openings, 11 parts, 9 shell), each with typed
  parameters, finish roles and named left/right features. `kit-catalog.md` is generated from them.
- `foundation/compile.py --unit units/<id> --out <build> [--draft|--bake]` builds any unit. Without an exterior it
  draws open ground, and claims no buildings or view.
- `foundation/materials/`: palettes of finish roles, and the recipes that make their textures.
- `foundation/assets/fetch.py` and `manifest.json`: 11 CC0 files pinned by digest, with a cache, a mirror and an
  offline switch. `foundation/godot/stride.gd` is a byte copy with a lock file. Nothing reads `~/wanderlust`.
- `foundation/godot/tour.gd` (was `aaa/main.gd`) knows a home only from `unit_frame.json`. `host_web.gd` is the only
  script that touches the browser.
- `foundation/verify.py --unit` adds gates B1 to B6 and H1 to H4 to S1 to S5. `--static` runs in about a second.
- `foundation/tools/new_unit.py <id>` starts a unit and refuses to overwrite one.
- `units/zr3-1615/` and `units/_smoke/` hold JSON only. `pipeline/trace_plan.py --v2 --keep` emits the first of them
  byte for byte from its trace.
- `web/godot-controls.js` takes room names from the frame, says when a plan is only estimated, and numbers the first
  nine views 1 to 9.
- `aaa/` is a parity harness: the first courtyard, handed to the compiler as a GLB, until T2.

## Checks

Builds: `/Volumes/AtumRelease57/mirasa-work/aaa-t1c-zr3` and `aaa-t1c-smoke`, both `--bake --offline`.

| Check | ZR3-1615 | `_smoke` |
| --- | --- | --- |
| GLB SHA-256 | `a673fe7d168c…`, 43,201,932 bytes | `61592654e1b5…`, 17,478,256 bytes |
| `--test` | 9 of 9 rooms, no failures | 2 of 2, no failures |
| `--interactions` | `HABITAT_PASS`, 81 door positions, the same counts as `aaa-t1` | `HABITAT_PASS`, 33 door positions |
| Held vessels (`held_check.gd`) | `HELD_PASS` | `HELD_PASS` |
| S1–S5, B1–B6, H1–H4 | pass | pass, see S5 below |
| Captures, Forward+ and Compatibility | 20 views and 4 mirrors each, all inspected | 4 views and 1 mirror each, all inspected |
| Web export | passes `godot-web-test.mjs` (touch and desktop Chrome) | exports, not tested in a browser |

Against v9 the mean difference per view is at most 0.73 of 255 levels in Forward+ and 0.62 in Compatibility. Against
a build of the old code with the same courtyard, all 561 primitives match: 497 are identical and no vertex moved more
than 0.53 mm.

- Clean build: with an empty cache, no network and `~/wanderlust` unreadable (`sandbox-exec`), both units compile
  from a local mirror.
- Consumer test: two units in a host project without the player, on different storeys and turned 90 degrees. Doors,
  floors, collision, a carried prop and independence pass, 23 checks.
- Tests: kit 29, consumer 1, materials 6, `foundation/mesh` 15, `tests` 86, `pipeline/test_trace.py` 6, `mirasa-ops`
  5. All pass.
- Flipping a mirror, a hinge or one shower feature fails H1, H2 or H3. A listing name or private path planted in the
  engine fails B6.

## Differences from v9 that were chosen

- The fridge no longer shows a maker's name.
- A hidden edge in the kitchen recess moved by 0.53 mm.
- Vases and cups are solid and dark inside, from T1a.

## What to know before relying on it

- **S5 gives false failures for some honest scenes.** It compares a vessel's floor with its outside under the unit's
  own lamps, where the plan asks for a diffuse reference. A wide bowl, or any open vessel straight under a lamp, really
  is brighter inside. `_smoke` first failed for that reason: fruit bowl 145 %, vase 131 %. The gate and its limits are
  unchanged. The lamps were moved off the table and the bowl made deeper. A real listing with a pendant over a
  vase will meet this, so the reference should be replaced.
- **17 left/right features of ZR3 are `assumed`**, because no source for them was on record: mostly door hinges,
  sliding panels and shower doors. The geometry is what v9 had. `verify.py` lists them.
- `godot-web-test.mjs --bridge` passes its seven protocol sections, then times out waiting for `tour-enter` in the app
  fixture. Unmodified `c3d13bc` does the same.
- `aaa/web-test.mjs`, for the retired Three.js viewer, was not run. No physical phone was tested.
- `foundation/habitat/README.md` and a comment in `bake.py` still name `aaa/` and ZR3-1615. They were out of scope.
- Older documents still show `aaa/export_web.py` and `aaa/build.py --blueprint`, which are gone.
- Habitat casts rays in world space but keeps positions in unit space. A host that moves a unit must give it a camera
  in unit space, as `consumer_check.gd` does.

Next: T2 replaces the courtyard with real footprints, then `aaa/` can go.
