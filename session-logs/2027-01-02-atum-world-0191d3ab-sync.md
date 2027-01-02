# Atum World 0191d3ab, 2 January 2027

The shared foundation moved from Atum World `5766681` to `0191d3ab3a55a061974969cc4311e0cb8c37be21`. That commit holds the parts that Atum
World took over from Mirasa (`docs/plans/mirasa-parts.md` there). Measured on `units/zr3-1615` against Mirasa `8e823bd`.
Not pushed, not deployed, and nothing live was touched. Branch `t3/sync-mirasa-to-atum-world-0191d3ab`.

**Result.** The plan from above and the scale ladder now come from Atum World, and Mirasa's own two copies are gone: 656 lines fewer of our own code.
The home looks the same. Chrome runs as fast as before. Three things are not equal, and none is hidden below: a first visit on a phone is 27 KB heavier (0.13%), the open plan on the Mac
takes 0.9 ms more a frame (4%), and the way up into the plan opens the roof and fades the outside sooner. Two shared faults needed small workarounds here (the television and cancelled touches, faults 1 and 2).

## Before and after

Mac mini, Apple M2, Chrome `159.0.8154.113`, Godot `4.7.2.stable.official.ed1daf0bf` for every build. Three runs each, in turn.

| | Before, `5766681` | After, `0191d3ab` | Change |
|---|---:|---:|---:|
| **Download, Brotli 11, bytes** | | | |
| `unit.mobile.pck` | 13,044,937 | 13,071,910 | +26,973 |
| `unit.desktop.pck` (limit 24,000,000) | 23,658,297 | 23,674,961 | +16,664 |
| `index.pck` (not fetched on a first visit) | 9,284,444 | 9,314,242 | +29,798 |
| `index.html` | 29,295 | 29,300 | +5 |
| `index.wasm` / `index.js` | 6,902,599 / 59,854 | 6,902,599 / 59,854 | 0 |
| First visit, phone | 20,282,063 | 20,309,041 | **+26,978 (0.13%)** |
| First visit, phone, engine already in the cache | 13,318,878 | 13,345,856 | +26,978 |
| **Raw, bytes**: mobile / desktop pack | 37,578,092 / 56,289,308 | 37,746,436 / 56,457,652 | +168,344 each |
| Mac project, files / MB | 102 / 41.98 | 104 / 42.04 | +2 / +0.07 |
| **Chrome**, page ready / first picture, s | 1.77 / 3.60 | 1.71 / 3.57 | noise |
| Frame with the display's sync, every view, ms | 16.7 | 16.7 | 0 |
| Frame without it, median / p95, living room, ms | 5.0 / 5.3 | 5.0 / 5.4 | noise |
| the same, main bedroom | 6.3 / 7.0 | 6.4 / 7.6 | noise |
| the same, plan from above | 6.3 / 7.4 | 6.4 / 7.3 | noise |
| Textures / buffers, MB | 103.4 / 21.2 | 103.4 / 21.2 | 0 |
| Draw calls, living room / plan | 127 / 239 | 127 / 239 | 0 |
| Samplers of 16 / programs / clashes | 12 / 92 / 0 | 12 / 92 / 0 | 0 |
| **Mac, Metal**, first frame, s | 4.48 | 4.56 | +0.08 |
| Frame, median / p95, living room, ms | 35.5 / 36.4 | 35.4 / 36.2 | noise |
| the same, main bedroom | 32.0 / 32.6 | 32.0 / 32.6 | 0 |
| the same, plan from above | 21.4 / 22.6 | 22.3 / 23.9 | **+0.9 / +1.4** |
| Textures / buffers, MB | 1,288.8 / 52.3 | 1,290.8 / 52.3 | +2.0 / 0 |
| Draw calls, living room / bedroom / plan | 2,746 / 9,965 / 4,895 | 2,746 / 9,965 / 4,895 | 0 |

Scale of the 3D picture in Chrome, before and after alike: 1 on a plain screen, 0.708 on Retina 2x, 0.735 on a phone at 3x. The plan goes to 1.593 on the plain screen and comes back.
On the Mac at an emulated density of 2 both choose 0.747 with MetalFX.

The cause of the 0.9 ms on the Mac was not found. Draw calls are the same; the processor's share rose by 0.2 ms. It was not seen in Chrome.

- The compiled home is the same to the byte: `unit.glb`, baked light, textures, `solids.json`, `semantics.json` and `unit_frame.json`.
  None of the 76 files that were here before changed between the two commits.
- The packs are heavier because `cutaway.gd` and `ladder.gd` can do more than Mirasa asks of them: several storeys, a gamepad, other worlds'
  shaders, and a ladder for shadows and crowds. Mirasa's own class and `sharp.gd` did only its part.
- The desktop pack gives up half the relief size of the same five finishes as before, and keeps its 24 MB.

## What was retired, and what was kept

| Here | Now | Why |
|---|---|---|
| `tour.gd`, `class Cutaway` | **deleted** for `camera/cutaway.gd` | Same picture, see below. What is left in `tour.gd` tells it about this home and the page |
| `godot/sharp.gd` | **deleted** for `display/ladder.gd`, `panel.gd` | Same scale on every screen tried, one owner of `scaling_3d_scale`. Settles sooner on a slow device |
| `tests/cutaway_sums.gd` | **deleted** | Framing and the way up are tested in Atum World. `tests/cutaway_shaders.gd` keeps what only Mirasa can test: its own shaders, cut, in both renderers |
| `kit/light_check.mjs`, its WebGL counter | **deleted** for `checkUnits` in `tools/play/web/renderer.js` | Same count in Chrome: 92 programs, 12 samplers, highest unit 14, no clash. The night ratio stays and is measured on a page without `renderer.js` |
| `atum/sync.py` | asks Atum World's `files.py --check-set` before it copies | A missing companion file stops the copy |
| `kit/pack.py` | **kept** | `inspectPack` gives the same numbers for all 147 textures of the three packs. The lower-level `parsePck` exposes names and bytes, including `project.binary` (lighten.mjs:189–228). We still need normalized names, decoded sky memory and rejection of unknown formats |
| `export_web.py`, `spared()` and `fitted()` | **kept** | `fitPackBudget` runs Brotli after each texture, 108 s a time for the desktop pack. Ours judges how many maps are needed and repeats once or twice. `plainScripts` changes nothing: the packs already have plain scripts |
| `kit/budgets.py` | **kept** | Its limits and W7, G3 and P4 are Mirasa's |
| `acceptance/run.py` | **kept** | `check.py --resume` skips well. It also takes a command that printed `SCRIPT ERROR` for passed and keeps that answer, and it does not record which gates passed before a step stopped. Tried with three rows |

**Temporary fixes.** `lift_plan()` in `tour.gd` gives a surface that glows with a picture its own material back, if it lies below the cut.
Without that the television goes white as soon as the plan opens (fault 1 below). Delete it when Atum World has the repair. `tests/cutaway_check.gd`
fails if a screen loses its picture. In `plan_input()` a cancelled touch clears the gesture before the shared handler can pick a room (fault 2).

**Lines, our own code at 69f2045** (without documents, `revision.json` and the vendored files): +334, -990, net **-656**. `tour.gd` alone +164, -691.
Vendored from Atum World: four files, +3,396 lines.

## No engine logo at the start

`godot/project.godot` switches Godot's picture off and sets the ground to `#1c1310`, the colour of the page's own loader. It counts for the Mac app
and the Web alike, so `export_web.py` no longer adds the line. Gate P6 reads it in every pack, in the page, and now in the Mac project.
This Mac does not let a script photograph its screen. So the same lines were started with the same engine version on a virtual screen: stock settings
show Godot's logo in six pictures of six, these settings show one flat colour, 28 19 16, in sixteen of sixteen (`splash/`).
The licence text is untouched.

## What was looked at

- **Every room, day and night**: 33 pairs in Chrome and 39 on the Mac in Metal. 24 and 27 of them are equal to rounding (mean below 0.01 of 255). The largest mean is 0.46 and 0.60, the
  living room at night: the curtain sways and the television's picture moves. No change in shape, light or colour (`pairs/web`, `pairs/mac-metal`).
- **The open plan**: angled and from the top, day and night, both renderers: 0.01 to 0.04 of 255. Sixteen close views from eight sides in each renderer: at most 0.24% of the pixels moved (`pairs/around-*`).
- **Retina and phone density** in Chrome: the same (`pairs/dense*.jpg`). On the Mac at an emulated density of 2, railings are finer, because `ladder.gd` adds SMAA below full size (`pairs/mac-dense-*.png`).
- **The way up** differs (`pairs/lift.jpg`). The roof is open at 8% of the way, where the ceiling still stood before, and the outside is gone at 32% instead of 40%.
  From 40% on the pictures agree. This is Atum World's timing and was left as it is. The television first went white here. That is fault 1, and with the workaround it keeps its picture at every step.

## For Atum World

To `9544fc4a-4444-46fc-b67c-c5f6c98f34d2`. First results on real hardware: M2 with Metal, and Chrome with WebGL2 on the same Mac.
One patch for faults 1 to 6 is `upstream/atum-world-0191d3ab.patch` below the evidence folder. It applies to `0191d3ab`. Each repair was run against its reproducer.

1. **A screen goes white in the plan.** `addons/anka_world/camera/cutaway.gd:1122`. `_sync_stand_in` copies `emission` and its energy, and leaves out
   `emission_texture` and `emission_operator`. A television whose material multiplies white by a picture becomes a white plate. To see it: a
   `StandardMaterial3D` with an emission texture on a node that reaches above the cut, then `lift()`. Patch: `anka_glow_map` with both operators. With it
   and without Mirasa's workaround, the television is back (1.72% of the pixels off, then 0.32%, which is the picture's own drift).
   Related: line 1030 tests the height of the node and swaps all its surfaces. Mirasa left alone each surface that ends below the cut.
2. **A cancelled touch picks a room.** `cutaway.gd:1281`. Android and iOS send a release with `canceled` when the system takes the finger. `handle_input` treats it
   as a tap. Reproduced with one press and one cancelled release. Mirasa calls `cancel_gesture()` itself for now.
3. **The ladder takes pixels that do not help.** `addons/anka_world/display/ladder.gd:575, 801, 816`. Simulated phone bound by draw calls, 41 to 55 ms a frame: scale falls from
   0.735 to 0.33 or 0.40 and the time stays. `sharp.gd` noticed and gave them back. Both the emergency branch and the 30 Hz steps forget that the pixel probe failed.
   The patch remembers it, and leaves the other eight simulated devices as they were.
4. **`refine()` loses part of the walking state.** `ladder.gd:287`. `_rise`, `_rise_next`, `_raised`, `_hold_next`, `_retry_60`, `_retry_60_next`, `_trying_60` and `_floor_slow` are neither saved nor restored.
   After 30 s in a slow plan `_rise` came back as 20 instead of 77.
5. **`tools/play/check.py:210`** looks for `ERROR:` only in rows without `cmd`. A `cmd` row that starts Godot with its own switches can print `SCRIPT ERROR`, leave with 0 and be kept as passed.
6. **`tools/play/web/renderer.js:57–99, 122–134` counts only on a mended picture.** The five repairs cannot be switched off, and change this home's night by 0.28 of 255. The patch adds `mend: false`. `checkUnits` itself is right in real
   Chrome: it finds a 2D and a cube sampler on one unit (with the browser's error 1282) and a unit above the limit. It defaults to the context used last but accepts the player's context explicitly (lines 393–406). The patch also returns the names of the fullest program.
7. **`tools/play/web/lighten.mjs:93, 264–276, 372–414` (advice only).** `inspectPack` should stop at a texture format it does not know. `fitPackBudget` should judge how many maps are needed before it compresses again.

Smaller: a tap may move 10 or 12 units of the viewport, which is about 4 points on a phone with a stretched canvas. `room_view` returns a place without a direction. There is no call for a visitor who moves
while the plan is up, so Mirasa sets `eye`, `eye_look` and `lens`. `ladder.gd` turns SMAA on below full size: 0.4 ms of 35 at 1920×933, and finer railings.

## Checked

- `foundation/atum/sync.py`: SYNC_OK. Atum World's `tools/play/files.py --check-set` on the vendored tree: 80 files whole. Compared byte by byte with a fresh clone at `0191d3ab`.
- `foundation/verify.py` on the final build: 43 of 43 gates, VERIFY_OK. Notice P4 (the gallery publishes an unmasked source of the outside view) is the one from before.
- `tests/`, `foundation/kit`, `foundation/mesh`, `foundation/materials`, `pipeline/`: every module passes. `contracts/validate.mjs`: 73. The Node tests of `ops/`: 15 of 15.
- `tests/cutaway_check.gd` on the final build in Metal and in Compatibility, and with reduced motion on the development project. Texture memory is the same after four reversals.
- `cutaway_web.mjs` in Chrome: desktop, phone in Vietnamese, framed and calm. `verify-export`: 12 clean photos. `still.py` passes.

Two things cost time. A compiled `MirasaAAA` must be imported once (`--headless --import`) before pictures or timings, or it has no textures: the first Mac pictures and timings were thrown away and made again.
And `foundation/tools/gallery.py` must run on the media copy before the build, or G2 and P2 stop it. The build of "before" used photos that had not been through it. That changes the gallery, not the packs.

## Known, and next

- **Not tried on a real phone, or on a real Retina Mac.** Density was emulated, and the slow devices are simulated. This was the first use of `ladder.gd` on real hardware at all, and it was one M2 with a plain screen.
  Try an iPhone and a mid-range Android before this goes live. On a slow phone that is held back by draw calls the picture can become softer for nothing (fault 3).
- The ladder aims at 45 frames a second where `sharp.gd` aimed at 38. A borderline phone is therefore smoother and a little softer: 0.615 instead of 0.735 in the simulation.
- The 27 KB can only be won back in Atum World, by splitting what one home needs from several storeys, gamepad and crowds.
- When Atum World has the repairs: sync, delete the workaround in `lift_plan()` and the `cancel_gesture()` call, and look again at `pack.py` and `acceptance/run.py`.
- Evidence: `/Volumes/My Book/mirasa-atum-sync-0191d3ab/` (pictures, pairs, `comparison.json`, `logs/`, `scripts/`, `splash/`, `upstream/`). It is on one disk and not in git.

## Independent review of 69f2045

The size and timing table, 43 gates and listing pictures above describe the original build. The review used a clean checkout of
Atum World at the recorded commit. All 80 files matched, the companion check passed and the six-fault patch applied in a dry run.
Item 7 is advice only. None of those upstream changes went into the vendored tree.

- The cutaway test now lifts a two-surface mesh, cancels one touch and lands with the next. Removing either workaround in
  a temporary copy failed its own assertion. A static view returns byte for byte in Compatibility and Forward+.
  The earlier listing captures have moving curtains and use a tolerance. Godot runs serially. Only emissive screens need a surface bounds lookup.
- The ladder restores the visible walking scale. The upstream reproducer confirmed that adaptive timers can carry over
  (fault 4) and a slow draw-bound phone can reach the density floor (fault 3). Neither changes the pixel limits.
  The supplied patch covers the eight reported fields. A future sync should also test opening during a probe or retry
  because the saved state omits the probe and retry origins (`ladder.gd:113–115, 130–132, 294–300`).
- In Chrome 159 a real WebGL2 draw caught a sampler clash (1282) and the counter flagged unit 16. L6 now supplies
  the player context explicitly and rejects a different pack on the second page. A two-context fixture verified both paths.
  The renderer repairs change the counter page's shading. They add no samplers and run on neither the lighting page nor the visitor page.
- P6 now reads the effective setting under `[application]`. A regression test puts a misleading setting under `[display]`
  and checks the page and all three pack reads. No credits, licences or listing files changed.
- The isolated ops run skips two app-dependent cases. All 15 ran in the existing checkout with dependencies after
  confirming identical clean app and ops trees. No packages were installed in those directories.

## Round 8 pin bump (`b35a4242`, 2 January 2027)

- Advanced `foundation/atum/revision.json` from `34d9923d4fd6683813b33c97c72ba6a2bf8c4a84` to
  `b35a4242ea70a4c7ea116dd98a8a2b9bc4cb3e9f` (Atum World PR #158).
- All 80 vendored files in `TAKES` are byte-identical (`FILES OK: 80 file(s) self-contained`,
  `SYNC_OK b35a4242ea70a4c7ea116dd98a8a2b9bc4cb3e9f`); no rebuild or republish needed.

## Round 9 pin bump (`eff9bf2f`, 2 January 2027)

- Advanced `foundation/atum/revision.json` from `b35a4242ea70a4c7ea116dd98a8a2b9bc4cb3e9f` to
  `eff9bf2fbe385c3dc46f716c16b2a8613db5ba6e` (Atum World PR #159).
- All 80 vendored files in `TAKES` are byte-identical (`FILES OK: 80 file(s) self-contained`,
  `SYNC_OK eff9bf2fbe385c3dc46f716c16b2a8613db5ba6e`); no rebuild or republish needed.

## Round 5: Atum World 34d9923d

Pinned to `34d9923d4fd6683813b33c97c72ba6a2bf8c4a84` (Atum World PR #153), which has the repairs for faults 1 to 6 above.
The vendored tree changed in `cutaway.gd`, `ladder.gd`, `panel.gd`, `ground.gd` and `renderer.js`. Not pushed, not deployed.

- **Both temporary guards are gone from `tour.gd`.** `lift_plan()` no longer gives a screen its own material back: `cutaway.gd` draws the picture
  itself (`anka_glow_map`). `plan_input()` hands every touch on: `cutaway.gd` refuses a cancelled one (`not st.canceled`).
- `tests/cutaway_shaders.gd` and `cutaway_check.gd` asked for the screen's own material, which was the workaround. They now ask for its picture in the
  cut material, and the first one also reads the pixel from above. With the old `cutaway.gd` both the screen and the touch check fail, in both renderers.
  With only one of the two repairs taken out, the check for that one fails.
- **`kit/light_check.mjs` passes `mend: false`**, so texture units are counted on the shading that visitors get. `light-check.json` now also names the
  samplers of the fullest program (`units.program`).
- One small difference: the television's slow drift stands still while the plan is open, because `cutaway.gd` copies a material when the plan
  opens and when the light changes, not every frame. It goes on after the return.

Checked on the Mac mini, one Godot at a time: `sync.py` SYNC_OK. `tests/` 271, `foundation/kit` 102, `materials` 13, `mesh` 22, `pipeline` 8, all pass.
`contracts/validate.mjs` 73. `ops/` 13 pass and 2 skip, because the app's packages are not in this worktree. `units/_smoke` as a draft:
`cutaway_check.gd` passes in Forward+ and Compatibility. That home has no television, so the same was done with a temporary copy that has one: its screen
keeps its picture in both. A Web export of `_smoke` in Chrome: `light_check.mjs` without a problem, 77 programs, 12 samplers, highest unit 14, no clash.

Next: after review and merge, bake `zr3-1615` and run all 43 gates. The numbers in the table at the top are of `0191d3ab` and were not measured again.
The phone test is still open.
