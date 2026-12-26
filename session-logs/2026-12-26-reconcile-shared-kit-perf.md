# The shared kit meets the performance pass, 26 December 2026

`claude/affectionate-goldberg-kvphh2` (`4d73a98`, draft pull request 9, 43 commits) merged into `main` (`ba84946`, with pull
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

