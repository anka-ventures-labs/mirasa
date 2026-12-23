# 2026-12-22: Slice T4, walking feel, sound, tap-to-walk and measuring

Branch `t3/spatial-feel-utility-pack`, on `420d411`. Source: `docs/TURNKEY_ENGINE_PLAN.md` §1.8, §3.7, D5 to D8. Not
pushed, not deployed. `tour.gd`, `compile.py`, `export_web.py`, `verify.py`, `app/**` and `contracts/**` did not change:
the features are wired into a scratch copy, and **T5 has to integrate them** (below).

## What changed

- **Sound.** `foundation/audio/synth.py` makes 24 clips from code, so there is nothing to license. In a page the HUD
  owns one Web Audio graph and Godot only says what plays and where. Natively, private players do it. On by default
  after the first gesture, `N` or the dock mutes, and any pause reason silences it in the same task.
- **Walking.** 1.25 m/s, 1.78 with Shift. Bob is added to the camera only: collision, doors and paths use the plain
  body. The body slides along a leaf that stands at an angle. Sitting, lying and standing take 0.4 s, and cut if a wall is in the way.
- **Tap to walk.** `pathfind.gd` over a 5 cm lattice, with live doors. The HUD owns taps in a page (10 CSS px).
- **Measuring.** Tape and furniture fit, `T` or the dock. Panel, verdicts and accuracy badges in Vietnamese and English.
- **City caption.** Shown for `frame.exterior.illustrative`, or mode `massing` or `generic`.
- `mirasa.tour/1` is unchanged. An older player never calls `attachFeel`, and then sees the old HUD.

## Checks

Scratch build: `/Volumes/AtumRelease57/mirasa-work/aaa-t4`, from `aaa-t1c-zr3`. Real Godot 4.7.2 and real Chrome (WebGL2).

    B=/Volumes/AtumRelease57/mirasa-work
    python foundation/verify_feel.py $B/aaa-t4 --base $B/aaa-t1c-zr3 --template $B/godot-web/web_nothreads_release.zip
    PLAYWRIGHT_DIR=<package> node tests/t4-web-feel.mjs $B/aaa-t4
    python -m unittest tests.test_t4_feel_utility

| Check | Result |
| --- | --- |
| Native `check.gd` | `HABITAT_PASS`, `POSE_PASS`, `PATH_PASS`, `MEASURE_PASS` on ZR3-1615 and on `_smoke` |
| Paths | all 9 rooms in turn, slowest leg 6.0 s, at most 5,198 cells, 5 shut doors reported |
| Tape | 13 pairs of walls within 0.1 mm of the model. In bathrooms it stops at the tile, 11 mm in front of the wall |
| W2, W3, W4, W5, W8, W9 | pass at 390 x 844 (touch) and 1280 x 800, Vietnamese and English, framed and standalone. W2 is touch only |
| Old live suite `aaa/godot-web-test.mjs` | passes unchanged |
| Its `--bridge` mode | T1 to T7 pass. T8 did not run: `app/` has no installed packages here |
| `foundation/verify.py` | S1 to S5, B1 to B6, H1 to H4 pass after the split |
| `held_check.gd` | `HELD_PASS`, all four props tip 60 degrees |
| Python | new 15, kit 30 with the consumer test, materials 6, mesh 15, all of `tests` pass |

Screenshots were inspected in both sizes and languages: dock, guide, tape, green and red ghosts, framed.

### Not checked

- **No physical iPhone or Android phone.** Still to do by hand: sound after the first tap, the mute switch, a phone
  call in the middle, thumbs on both sticks, frame rate, heat. An interruption was only simulated in Chrome.
- Safari and Firefox. The WAV fallback was tested in Chrome with Vorbis switched off.
- How it sounds. Levels, loop seams and triggers were measured, but nobody has listened.

## Choices to know about

- **Taps on visible floor walk, even close to a bed, chair or door.** The old pick radius (up to 1 m for a bed) would
  have made the visitor lie down. Small things keep their generous radius.
- **An overlap of up to 15 cm counts as "against the wall"** in the fit tool, because a finger is not that precise.
- "Fits" needs one open side of 60 cm that connects to the entrance.
- Hidden furniture leaves its baked shadow on the floor.
- Carpet has no clip and uses a quieter wooden step.

## For T5

1. `tour.gd`: apply `PATCHES` in `foundation/verify_feel.py`, 8 added or changed lines.
2. `compile.py`: run the four steps in `foundation/nav/README.md` before staging, and add `SCRIPTS` and `DATA` from
   `verify_feel.py` to what it stages.
3. `export_web.py`: the same names in its `SCRIPTS` and `DATA` lists. `export()` in `verify_feel.py` shows both edits.
4. `docs/HUD.md`: the calls listed at the top of `web/godot-controls.js`. `foundation/habitat/README.md`: eased poses,
   `body`, `quiet`, `left`.
5. **Download size is nearly used up.** At delivery settings (Brotli 11) the scene pack grows from 18,485,739 to
   19,644,132 bytes and the page by 5,284. On the first visit measured in T1b that comes to about 26.82 of 27.00 million
   bytes, worked out and not measured on the delivery profile. T2's city has to fit in the remaining 0.18. The cheapest
   saving is `audio_wav.bin`, about 0.5 million bytes that only older Safari needs: serve it beside the pack instead.
