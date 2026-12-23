# 2026-12-23: sound on a phone, a measuring panel that folds

Branch `fix/phone-sound-compact-measure`, on `abd8c78`. From the owner's first try of v11 on an iPhone: no sound with the
button on and the volume at maximum, and the furniture panel covered the room it was meant to show.

## Why it was silent

1. **The silent switch.** iOS files a page with only Web Audio as `AmbientSound`, which that switch mutes. WebKit's
   `MediaSessionManagerCocoa::updateSessionState` says so. `navigator.audioSession.type` would change it, but
   `DOMAudioSession::setType` does nothing in a frame of another origin without the microphone policy, and that is how the
   listing shows the tour. A looping silent `<audio>` element makes the page `MediaPlayback` in any frame.
2. **Levels.** At the ear, through a phone's speaker, wooden steps came to -43 to -47 dBFS and the still room to -52.
   Speech in a video is near -20. Nobody had listened, and W5 took a peak of 0.0005 for audible.

## What changed

- `foundation/audio/synth.py`: levels are given at the ear (A-weighted, through a model of a phone's speaker) and the gain
  follows. A clip that cannot get there is refused. Wooden steps have a knock that a phone can play. Steps -28, room -41.
- `foundation/godot/audio.gd`: slow walking costs 4 dB, not 10. A shut window leaves a little more of the street.
- `web/godot-controls.js`: the silent clip, only on Apple's touch devices. It stops with every pause and mute.
- `#ruler` folds to one line with `#ruler-fold`, and by itself when a finger touches the room or a stick. The old tape no
  longer shows while furniture is tried (`measure.gd`).
- Checks: W5 measures the still room and a step through a phone's speaker, W4 folds the panel, a unit test holds every clip
  to a floor, `foundation/acceptance/iphone.py` listens in an iPhone web view. Pitfall 27.

The home's data did not change: `web/unit.glb` of the new bake is the same file as in v11.

On an iPhone 17 simulator (iOS 27), `iphone.py` ran minutes apart on both builds: v11 fails with "the silent switch would
mute this page" (`AmbientSound`), the new one passes with `MediaPlayback`, 24 clips and about -32 dBFS in the graph. A run
on a busy computer never opened the page at all, and the check now says NOT TESTED for that. A real phone has the last word.

## A second home from raw media only

To see whether the engine is turnkey, a fresh agent got the owner's photos and video, the skill, and a copy of the
repository without the first home's answers. It found the floor sheet, and all six door hinges, every sliding panel and
every handed fixture came out as in the reviewed home, with rooms within a few centimetres. **It was not one shot.** It
needed two rounds, had to read engine source, guessed what no document said, and several checks failed a home that was
right. What it met, and what the engine does now:

| Met | Now |
|---|---|
| No format for the plan trace. The old converter added furniture nobody saw | `mirasa.unit-trace/1`, `pipeline/unit_trace.py`, `references/trace.md`, `templates/trace.json`. Nothing is implied |
| `schema.md` gave `size` before turning, the code wants it after | Corrected, with an example |
| The strips missed a doorway | `pipeline/doorway_clips.py --every 1` and `--range` |
| No way to find camera poses for the view. It guessed a focal length of 622 px | `foundation/exterior/align.py`. On the first home's pan it finds 824 px (836 by hand) and the 13 poses within 1 degree |
| Exterior fields unexplained, reversed lists accepted | A field table, and `blueprint.exterior` refuses them |
| Finishes sampled too pale, tuning lost on re-sampling | `palette sample --sheet`, `sample.reviewed`, frames of a video, and `palette match` against the render |
| The lamp check measured a lit television | The middle one of 48 tiles. The same pictures give 338 instead of 13.5 |
| The tap-to-walk, held-vessel and tape checks gave up on the first unlucky place | They try the next one, and name what they tried |
| One failed step was held against gates that had passed | Only the gates it did not pass |
| L4 said "without a cause" | It names the nearest things and the usual remedy |
| `riser: "back"`, the shower's own default, was refused | Accepted. A test holds every default to its choices |
| The review plan said "Floor ?" and covered its marks | It says what is known. Labels keep clear |
| In the Mac app, shower glass was a pale blue sheet. The first home had it too | `tour.gd`: a clear pane tints and mirrors but scatters nothing. Pitfall 30 |
| The scaffold's README named the old converter | It names `pipeline/unit_trace.py` |
| The skill compared sheets before anything had made them | Export and the gate come first, then one round of colours |

`palette match` is advice: where the two neutrals stand in different light its number is wrong, and the sheet shows it.

## Checkpoint review of abd8c78 through 6002542

The next trusted gesture now restarts the iPhone carrier even if Web Audio stayed running. Page hide and restore use
the visibility pause. Folding keeps keyboard focus, and short, narrow frames leave room for the buttons above the
sticks. No changes to a unit, glass, colour, gain or numerical acceptance limit.

The trace keeps reviewed sizes on position-only edits, takes proof for new items and distinguishes measured lines
from scale estimates. The catalog uses low/high for openings. Photo samples and exterior poses now use the same
upright image as intake. Match refuses empty marks and out-of-range polygons. Grid refuses an unplaced frame.
The exterior reader rejects duplicate or fractional frame indices and reversed angular and wing spans. Review the
atlas again if source orientation changes. The skill documents these inputs, clean gallery names and device checks.

W3 needs a crossing in a multi-room home. Only a seat or a new closed-door notice can explain an interrupted walk.
W4 checks each reported distance against both 3D endpoints in `measureState.points` before retrying an obstructed
ray. Live prints W2 and W6 passes only after both input modes. It checks for holes before retrying a changing
background. A black night image now produces a finite L6 failure. The iPhone probe counts the final decode batch
separately from a failed Vorbis attempt.

Local verification passed 53 tests across test_t6_turnkey, test_t5_skill and test_t4_feel_utility, plus B1–B6 and
H1–H3 on the reference home. Node checked the edited scripts and the probe script. Synthetic checks rejected a
stalled walk and a missing crossing, retained fold focus, and skipped the carrier on desktop and non-Apple touch.

After assembly, rebuild and export both profiles. Rerun actions, live, light, all feel steps and the full build gate.
Inspect Metal, compatibility and web shots of glass and both panel states. Run the iPhone probe separately, then
listen on hardware with the silent switch on, including interruption, mute and background recovery. Those steps and
private-media replay were outside this review.

## Final build

`units/zr3-1615` was rebuilt from `5bdfff6`: `web/unit.glb` and the poster are the same files as in v11, and
`foundation/verify.py --previous <v11>` gave VERIFY_OK on all 43 gates in 9 minutes. The sheets show the shared shower
clear on Metal and nothing else changed. The folded panel was looked at in Vietnamese on a phone-sized screen.

The skill's example trace was then taken through the flow. Its bathroom view stood inside the open door, and an id other
than the folder's was only refused later. Both fixed, and a test takes the example through every static gate.

- **Example trace home:** compiles, and passes `import`, `walk` and `actions`.
- **iPhone, final build:** `IPHONE_PASS`, `MediaPlayback`, 24 of 24 clips in the final batch, about -32 dBFS.
- **Second home, final engine:** the cold agent's data, unchanged, gives VERIFY_OK on all 43 gates in one pass, 16 minutes
  from compile to verdict. With the engine it was written on, six of those gates had failed. One shower door side stays
  `assumed`, because no photo shows it.

## Still open

- A real iPhone: sound with the silent switch on, the levels by ear, mute, and a return from the background. While the tour
  has sound on, music from another app stops. That is the price of `MediaPlayback`.
- **One shot is not proven.** The gaps the cold start found are closed and its data passes, but nobody has started again
  from raw media with the new skill. The next real apartment is that test.
- The second home still looks a little less like its photos than the first: a paler floor and walnut, and missing small
  things (towel, cables, bedside table). `palette match` and the finishing round in the skill are meant for that, and are
  untested by a fresh agent.

## Release

On the owner's yes, 2026-12-23. Only the tour bundle changes: the app, the Caddyfile and the shared engine `3595b913…` stay
as they were. The operator token was the one in the Keychain (`--account mirasa-asus`).

- `mirasa-ops publish --pilot <aaa-v13>/delivery --engine-installed 3595b913… --slug zr3-1615 --source-commit 512c510`
- The walkthrough video had been copied into v11's `delivery/video` by hand and was missing from the new export. The file
  count against v11 showed it. It is back, and the skill now names the step.
- Mac app: `~/Applications/MirasaAAA` on the MacBook, imported and tested there on Metal (9 of 9 rooms, clear shower
  glass). The old project is beside it as `MirasaAAA.v11`.
- Live as version 5, bundle `b65b8fcb22f3…`. Checked from outside through Cloudflare, see the PR.
- Going back: `mirasa-ops rollback zr3-1615 --to 4`, and swap the two folders.
