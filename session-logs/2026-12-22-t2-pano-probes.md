# 2026-12-22: Slice T2, the real view, room reflections and three texture packs

Branch `t3/t2-exterior-probes-vram`, on `420d411`. Source: `docs/TURNKEY_ENGINE_PLAN.md` §1.7, §1.8.6, §1.8.7, §2 and
§3. Not pushed, not deployed. Guides: `foundation/exterior/README.md` and `foundation/kit/README.md`.

## What changed

- **View outside.** `foundation/exterior/` turns `units/<id>/exterior.json` into geometry and one atlas: a real
  panorama, plain massing, or a generic CC0 strip. ZR3 shows its own skyline and court from the owner's still and
  walkthrough. `aaa/city.py` is gone.
- **Reflections on the Web.** `foundation/kit/batch.py` splits the interior by room. `foundation/materials/probes.py`
  bakes ten reflection boxes offline, each with a sky and a lamp part. `surface.gdshader` adds them with the live light.
  Chrome taps, handles and showers are no longer black. Forward+ keeps its live probes, and every mirror stays live.
- **Textures.** `unit.glb` is geometry only. `export_web.py` builds three isolated packs, and `web/pack-select.js` loads
  one, after sampling a block of each format. A pack that fails to start is replaced once by the portable one.
- **Publishing.** `mirasa-ops` accepts exactly these packs and their `.br` files. The two GPU packs must come as a pair.
  `initial_bytes` counts the largest single pack, both worklets and the loading picture.
- **Gates.** `foundation/verify.py` runs G1 to G3, W1, W7 and P4 (`foundation/kit/budgets.py`), and
  `foundation/exterior/web_check.mjs` supplies the browser part.
- Glossy furniture mirrors only what lies beyond it, and items that can be picked up barely mirror the room, so a held
  vase stays dark inside (W6).
- A generic view opens with its curtains drawn. `--interactions` opens them first, because `check.gd` draws them itself.
- The curtains lost four of 37 rows of folds each, to get under 560,000 triangles.

Edited outside the slice's file list, because removing the city required it: `aaa/exterior.py` (deleted, the only
importer of `city.py`), `aaa/build.py`, `aaa/verify.py`, `aaa/README.md` and `aaa/DATA.md`.

## Numbers for ZR3-1615

Builds: `/Volumes/AtumRelease57/mirasa-work/aaa-t2` and `aaa-t2-smoke`, both `--bake`. Megabytes are decimal.

| | T1c | T2 |
| --- | --- | --- |
| `unit.glb` | 43,201,932 bytes, with textures | 26,367,200 bytes, geometry only |
| Triangles | not compared | 555,574 (milestone 560,000) |
| Draw calls, worst view, Compatibility | 1,910 (native) | 1,396 (Chrome) |

| Pack | Raw bytes | Brotli bytes | Texture memory | First visit | Engine cached |
| --- | --- | --- | --- | --- | --- |
| `index.pck` | 30,254,940 | 10,566,411 | 21.8 MB, ceiling 64 | 17.80 MB | 10.83 MB |
| `unit.mobile.pck` | 44,203,456 | 14,055,982 | 21.7 MB, ceiling 64 | 21.29 MB | 14.32 MB |
| `unit.desktop.pck` | 62,807,216 | 24,490,654 | 52.3 MB, ceiling 128 | 31.72 MB | 24.76 MB |

The engine transfers 6.97 MB. Texture memory is counted from the exported formats and mips, with one sky. Chrome
reported 39.8, 43.2 and 75.8 MB for the whole page at 1280 by 800. The rest, 18 to 24 MB, is render targets, shadows
and the sky's own maps, so no format was expanded. `initial_bytes` rises from 83.7 to 102.9 MB, because it counts the
desktop pack without compression.

## Checks

On one Mac mini, on the final exports. The ZR3 captures and held check came just before the last edit, which only changes
`--interactions`.

| Check | ZR3-1615 | `_smoke` |
| --- | --- | --- |
| `foundation/verify.py`: S1-S5, B1-B6, H1-H4, G1-G3, W1, W7, P4 | pass, 3 pending, 1 notice | pass |
| `web_check.mjs`, seven cases: desktop, phone size, each pack forced, no extensions, no RGTC, missing pack | pass | pass |
| Native `--test` | 9 of 9 rooms | 2 of 2 rooms |
| Native `--interactions` | pass | pass |
| Held vessel check, Compatibility | pass | not run |
| `aaa/godot-web-test.mjs`, touch and desktop, with W6 | pass | not run |
| Captures looked at, Compatibility | 26, no errors | 4, no errors |
| Captures looked at, Metal | 26, no errors | 4, no errors |
| `mirasa-ops` `verifyExport`, standalone and delivery | refused: EXIF in two gallery photos | pass |

Suites: `tests` 109, kit 30 with the consumer check, materials 6, mesh 15, pipeline 8, `mirasa-ops` `delivery.test.mjs` 5.
Bare `node --test` in `mirasa-ops` also starts the helper `delivery-server.mjs` and reports it as a failure.
`probe_check.gd` proves the box faces and the box projection against labelled axes. The live suite's `--bridge` mode was
not run: it already times out on the T1c build.

## What to know before relying on it

- **The privacy review was made by the implementation agent**, on the exact pixels in the build. The owner should look
  at the `review-*.png` sheets and stamp their own name before publishing.
- **The gallery publishes the same balcony photo without masking.** `photos.json` chose it before this slice. P4 prints
  a notice. The owner has to decide whether that photo stays.
- **Two gallery photos still carry EXIF**, so `mirasa-ops` refuses this export, as it did T1c. They need its sanitise
  step first.
- **Part of the view is not photographed.** The skyline is real from azimuth -27.2 to 6.1 degrees and its foot to 15.1.
  The towers right of that continue the group beside them. The near wings are redrawn on the measured grid, and their
  distances are estimates. The loggia faces a side nobody photographed, and shows haze.
- **No physical phone was tested.** The phone case is Chrome on a Mac at 390 by 844 with touch. Still to do by hand:
  iPhone Safari, Android Chrome and Windows Chrome, each for the chosen pack, colours, memory and reloads.
- **Final budgets that wait for T3's lightmaps:** the desktop pack transfers 24.49 MB against 24, triangles 555,574
  against 450,000, and the scene 26.4 MB against 14. `verify.py` prints them as `PENDING`.
- Pack choice follows the browser's extensions. A Mac offers both families, so it gets the desktop pack unless its main
  pointer is coarse. `#pack=mobile` forces the other one.
- `foundation/habitat/bake.py` still bakes light per vertex. T3 replaces that.
- The app's own reader already allows any `.pck` name, and still rejects `.br` files until its delivery work lands.

Next: owner review of the view, a run on real phones, then T3.
