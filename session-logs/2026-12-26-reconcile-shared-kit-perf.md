# The shared kit meets the performance pass, 26 December 2026

`claude/affectionate-goldberg-kvphh2` (`4d73a98`, draft pull request 9, 44 commits with two merges) merged into `main` (`ba84946`, with pull
request 13) as one merge commit, so the history of both sides stays. Not pushed and not deployed.

## The nine conflicts

| File | From the shared kit (9) | From the performance pass (13) |
|---|---|---|
| `foundation/export_web.py` | `sharp.gd`, `outlook*`, sheers and boxes in the project, `aspect` under `[display]`, `tour-still.jpg`, `softer` and the heroes a portable pack gives up | Template read once, skies scaled once, `mmap` pack, Brotli cache, parallel compression |
| `foundation/godot/audio.gd` | 5 % of the street through shut windows | Rooms and items indexed once, `soundTick` only on change |
| `foundation/godot/surface.gdshader` | Four joined boxes, `textureLod`, sky fill that fades where no sky was baked | `inv_rot`, `ndv`, the size of the atlas read once a pixel, no `pow` |
| `foundation/godot/tour.gd` | `sharp.gd`, `FILL` .08, outline shadow, drawn view, frosted glass, sheers, sun by compass, lamps that start off, no lamps in the voxels | Shaders as constants, cached walls, mirrors and rails, scalar HUD state, nothing recomputed while the visitor stands still |
| `foundation/habitat/habitat.gd` | Start state, doors that rest shut, `thin` | No `focus` button in a browser. The return comes after the start state |
| `foundation/kit/scene.py` | The adapter over `atum/interior/` | `feature_centres()`, in the adapter alone. `centre()` stays Atum World's |
| `foundation/materials/probes.py` | Finer rays around lit lines | One primary cast, all rooms filtered at once. The fine rays go into `_level0`, so the rough levels see them |
| `foundation/materials/surface.py` | The adapter over `atum/interior/surface.py`, `softer`, `plain_mb` | Texture sizes made in parallel |
| `tests/test_t2_exterior_probes_vram.py` | Imports from `atum/interior` | `align` import and its tests |

Two decisions are more than a choice of lines:

- **Export.** The shared kit compressed each pack right after its export, to see whether it keeps its budget. That made Brotli serial
  again. `fitted()` now exports all packs first, compresses them side by side, and exports again only those that are too large.
  What a pack gives up is decided as before. A file proven in this run is not decoded a second time.
- **Shader.** All maps of a pack share one layout (`probe_n`), so the size of the first serves all four.

Two small savings of pull request 13 have no place any more: the recipe code's digest read once in `render()`, and the closed file in
`Canvas.image()`. Both functions are Atum World's now, and nobody edits them here. The files do close: all suites run with
`ResourceWarning` as an error. The digest costs a read of 25 KB for each map. If it matters, change it there.

## Files that merged by themselves

Read against both parents: `acceptance/{chrome,feel,live}.mjs`, `kit/{budgets,gates,light}.py`, `compile.py`, `verify.py`,
`exterior/{align,pano}.py`, `audio/synth.py`, `pipeline/blueprint.py`, `kit/test_kit.py` and tests T3 and T4. Nothing was lost on
either side. Every file that only one side had touched is identical to that side. `app/`, `web/`, `ops/` and `contracts/` equal `main`,
and `web/index.html` stays deleted. No test is missing: 302 methods on `main`, 403 on the branch, 406 now.

- **Cached sound.** The cache key in `audio/synth.py` hashes the file itself, and the levels stand in it. Key `961cbd97` on `main`, with
  room, bathroom and street at -41, -38 and -28, is `25b36bad` now, with -56, -50 and -32. A loud clip cannot come back from the cache.
- **`foundation/atum/`** is byte for byte Atum World `63238a2`: `sync.py` says `SYNC_OK`.
- **`tour-still.jpg`** passes `verify-export.mjs` and `bundle.mjs`. The tests of `ops/mirasa-ops` cover it.

## Three checks that were behind

The first full verifier run on `_smoke` failed in `live` and in three `feel` steps. The merge is not the cause: a build of pure
`4d73a98`, checked with its own scripts, fails `live` at the same line and `feel` with the same level. The branch had
only been through the full verifier with ZR3-1615. The follow-up commit changes the checks and no part of the tour.

- **W5, the still room.** The room bed went from -41 to -56 because the owner heard a hum, but `feel.mjs` still wanted -52 to -34 on a
  phone. `_smoke` measures -57 and ZR3-1615 -50. **The range is -62 to -46 now: the floor is 10 dB lower, the ceiling 12 dB lower.**
  So the old loud bed fails. New: a step must stand more than 12 dB above the room.
- **W5, a step.** The meter holds the last 0.68 s of a walk of 1.5 s. The takes differ by 7 dB (-31 and -38), so chance decided
  about the limit of -38. Pure `4d73a98` gives -37.2 to -38.0 here, this merge -37.3 to -38.8. The check listens to the whole
  walk now, with the same limits, and reads -31.4 in every run.
- **W6, the room behind a held vase.** Only the left third of the picture was compared. On `_smoke` that is a plain curtain in both
  views (8.1, needs 10). The check looks on both sides of the vase now, with the same limit: 30.7 and 15.4.

## Results

Mac mini M2, one heavy step at a time. Python with `-W default -W error::ResourceWarning`.

| Check | Result |
|---|---|
| `node contracts/validate.mjs` | 73 passed, 0 failed |
| `ops/mirasa-ops`, `node --test` | 15 of 15 |
| `tests`, `foundation/kit`, `foundation/materials`, `foundation/mesh`, `pipeline` | 263, 102, 13, 20 and 8 pass, no `ResourceWarning` |
| `foundation/kit/test_consumer.py` | `CONSUMER_PASS 23 checks` |
| App: typecheck, lint with no warning allowed | pass |
| App: `delivery-integration`, `ops-publish`, `after-release` | 107 of 107. No file of `app/` changed, so no build |
| `verify.py --static` on `_smoke`, `zr3-1615`, `demo-studio-a` | pass |
| `_smoke`: compile with `--bake --offline`, export of both profiles, full verifier | `VERIFY_OK every gate`: 40 of 43 pass, P1 to P3 do not apply because the unit has no owner photos |
| Compile against pure `4d73a98` | 189 files the same to the byte, apart from 10 scripts and shaders that pull request 13 rewrote and the timings in `compile.json` |
| Shader | `decode_error` .00195 (limit .5/255), 12 samplers in the fragment stage, highest unit 14 of 16 |
| Calls from the player to the page, visitor standing still, per second | Map open: 71.8 on `4d73a98`, 2.3 now. Map shut: 12.0 and 2.3 |
| Canvas with 2 and 3 device pixels | 2560 x 1600 for a page of 1280 x 800, 1170 x 2532 for 390 x 844 |

Not done: ZR3-1615 was not built again on the merged code, only checked with `--static`. Do that before its next release.

Next: review the branch, then push it and update draft pull request 9 or open one for this branch.
