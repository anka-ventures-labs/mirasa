# The plan from above, 1 January 2027

Map now lifts the camera out of the room until the home lies there as an open model, and a tap on a room goes back down into it.
Branch `t3/implement-gaveta-style-3d-cutaway-plan`, from `975dac1`. Not pushed and not deployed. What it does and how the page and the
player talk about it stands in `docs/HUD.md`, "The plan from above".

## Where it is

| File | What |
|---|---|
| `foundation/godot/tour.gd` | The class `Cutaway` at the end, and about thirty lines that call it. `--capture` knows `cutaway…` |
| `foundation/godot/{feel_hooks,host_web}.gd` | `cutaway: true`, a tap goes to the model, Measure closes it. `planState`, `planRoom` |
| `foundation/godot/sharp.gd` | `refine()`: finer than the canvas while the model is up |
| `web/godot-{hud.html,hud.css,controls.js}` | 3D and 2D, the tip, the name of a room, both languages |
| `tests/` | `test_cutaway.py` with `cutaway_sums.gd`, and for a finished build `cutaway_check.gd` and `cutaway_web.mjs` |

## Decisions

- **No new runtime file.** `compile.py` lists what goes into a build, and it was not part of this task. `surface.gdshader` is untouched:
  the cut is a few lines put into its text at the first lift, and the rooms get the original back. It adds no sampler.
- **The visitor never moves.** The camera is theirs at the start of each frame and the model's at the end. Walking, sitting, measuring and
  the bridge work as before, which is why `live.mjs`, `feel.mjs` and `bridge.mjs` pass without a change.
- **The cut follows the doors, not the ceiling.** At 18 cm under the ceiling, soffits and lintels stayed as loose bars over the rooms.
- **Walking ends the model.** Somebody who presses `W` up there wants to walk, and there is nobody to see walking.
- **Hanging lamps go as a whole**, drawn up into the ceiling in the first tenth of the way. Cut in half they float.
- **The landing and the view outside go.** Under a model they are only debris.

## Checked

On `units/zr3-1615` (the build `aaa-v24-combined`, with these player files) and `units/_smoke`, M2, Godot 4.7.2, Chrome.

- `tests/cutaway_check.gd`, Metal and Compatibility, with and without reduced motion: down into all nine rooms of zr3 and both of
  `_smoke`, at the point that was clicked. No shader error.
- **The rooms look the same.** Against the player of `975dac1`, kitchen, master, ensuite and the mirror are equal to the last bit or to
  rounding, in both renderers. The living room differs only where the curtains sway and the television's picture drifts, as it does
  between any two frames of the old player.
- `tests/cutaway_web.mjs` at 1280×800 and 390×844, framed and with reduced motion. No call between page and player while the model
  stands still.
- `live.mjs`, all eight parts of `feel.mjs`, `bridge.mjs` T1 to T9, `--test`, `--interactions`, `light_check.gd`, `contracts/validate.mjs`
  (73) and the unit tests (270).
- **Weight.** Against an export of `975dac1` from the same inputs: the same 13 files, `index.wasm` and `blueprint.png` identical, 19 KB more
  script in each pack and 4.5 KB in the page. That is 11 KB of gzip for all sources together.

## For the next one

- **Older than this change: reflections after a change of time, Mac only.** On an untouched `975dac1` every second change of the time
  of day leaves the living room's reflections a little darker (0.0053 of full scale on average) until the next one. Live probes and the
  sky's own reflections are both rebuilt over several frames, and one of them stops early. Found by `cutaway_check.gd`, not fixed here.
- T2 and T8 of `bridge.mjs` race on a busy machine, on an untouched `975dac1` as well. T8 with a real engine (`MIRASA_HUD_EXPORT`) never
  got its `tour-iframe` here, with either version. `cutaway_web.mjs framed` does check the real engine in a frame.
- Two tests that read pixels call `RenderingServer.force_draw()`. macOS draws nothing in a covered window, and waiting for
  `frame_post_draw` then never ends.
- A cut edge is as sharp as the pixels, because a `discard` has no smoothed rim. On the Mac the budget in `sharp.gd` leaves no room for more.
- A home with a room above another is cut at one height only. No unit has that yet.
- The physical iPhone and Android checks are still to do.
