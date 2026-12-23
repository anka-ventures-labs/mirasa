# Walking, pointing and measuring data

What `foundation/godot/feel_hooks.gd` needs in a build. `foundation/compile.py` makes it.

| When | Call | Adds |
| --- | --- | --- |
| Before the bake | `loose.split(scene, fixtures, props)` | A batch `…_LooseN_` for each loose fixture with the fixed decor on it, so it can be hidden. `frame.loose`, and `batch` in `frame.groups`: the room it came from, whose light and reflections it keeps |
| After the scene is saved | `surfaces.build(build)` | `web/surfaces.bin` and `frame.measure`: triangles for pointing, made by `foundation/atum/pointing`, and volumes for furniture fit |
| Then | `lattice.lattice(frame)` as `frame.nav` | The 5 cm walking grid as run lengths, made by `foundation/atum/walkgrid` |
| With the project | `audio.synth.stage(project)` | `audio.json`, `audio_ogg.bin`, `audio_wav.bin` (see `foundation/audio/synth.py`) |

## What the player assumes

- **`frame.nav`** holds permanent blockers only. `wayfinder.gd` draws doors and sliding panels over it as they move,
  searches at most 40,000 cells and tests every step against the live colliders without sampling. It and `walker.gd` come from
  Atum World and are explained [there](https://github.com/anka-ventures-labs/atum-world/tree/main/addons/anka_world/walking).
  `feel_hooks.gd` reads keys, sticks and taps and moves the camera.
- **`frame.measure.surfaces`** is in each node's own space, so a door is measured where it stands now. Glass is
  flagged. Curtains are not in it: the shader moves them, so `measure.gd` gives the box that they can fill. Pointing, the tape,
  the verdict on furniture and the marks come from Atum World and are explained
  [there](https://github.com/anka-ventures-labs/atum-world/tree/main/addons/anka_world/measuring). `measure.gd` keeps the
  furniture on offer, the languages and the page.
  In a browser the same triangles cast the sun's shadow, one mesh for the fixed rooms (`outline` in `tour.gd`). Glass casts none, and whatever
  is left out of this file lets the sun through too.
- **`frame.measure.volumes`** carries true heights. Walls and openings count as full height. Door leaves are left out
  because the fit tool tests every position of their swing.
- **`frame.measure.presets`** may replace the four standard sizes. Each has `id`, `name` (`vi`, `en`), `size`
  (width, depth), `height`, `clearance`, and `access`: the sides, any one of which must stay open.
- **`frame.feel.walk_speed`** replaces 1.25 m/s.

A missing `nav`, `measure` or `audio.json` turns that feature off and nothing else.
