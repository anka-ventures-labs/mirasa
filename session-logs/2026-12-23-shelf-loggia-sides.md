# 2026-12-23: shelves inside the wardrobe, and the view the loggia really has

Branch `fix/bed2-shelf-loggia-view`, on `d2c5e6e`. The owner looked at the released ZR3-1615 (v13) and reported two faults:
the second bedroom's shelves stick out and should not, and the view from the loggia is not the one in the video.

## Why the checks had passed both

- **Shelves.** Every check so far asked which end they are on. Nobody had compared the shape. The kit built a shelf
  standing out past the cabinet. In the video it is a bay in the cabinet's own depth, level with the doors.
- **Loggia.** The exterior had one photographed direction, the living side. An opening facing another way showed blank
  sky and haze, and no gate said so.

## What changed in the engine

- `kit/furniture.py`: the wardrobe has a flush shelf bay, framed or sliding doors, a cupboard above and a choice of pulls.
  The bed takes a number of drawers and a dimpled headboard. `mesh/prism.py` is the closed board with rounded edges.
- `kit/bath.py`, `kit/props.py`, `kit/openings.py`: vanity corners and drawers, two vase shapes, a louvre with flat bars
  in a frame on a kerb.
- `exterior/`: up to four **sides**, other photographed directions, each drawn only through its own openings (portals).
  `align side` follows the camera past louvre bars in a video, and the composite takes the bars out. A home with only a
  video can use `strips`.
- Gate P4 fails for an exterior opening with no view, unless the blueprint lists it as `illustrated`.
- Skill: pitfalls 31 (right hand, wrong shape) and 32 (a window onto nothing), and one source of view per opening.

## What changed in ZR3-1615

Both wardrobes, both beds, the desk, the vases, the louvre and the loggia's side view come from the video. The neighbour
tower facing the loggia is redrawn, not photographed, so nobody's windows are published. The front view is byte for byte
the one reviewed before.

Still different from the home: no outdoor unit on the loggia bracket, no cap on the master shelf, no painted flower on the
pots, and the wood grain is bolder than the real one.

## Who does the 3D work

The owner chose Claude Opus for the whole reconstruction workflow (`AGENTS.md`). It replaces Astra.

## Checks

- 43 of 43 gates pass on the fixed build. All test suites pass (T2 to T6, kit, mesh, palette, pipeline, handedness, gallery,
  privacy).
- The first full run failed B4: a new viewpoint stood inside the sofa. The static check says so in a second, but the bake had
  not asked it. Now a bake refuses data that fails it.
- The second run failed B6. The export had refused to start, because the walkthrough video of the last export was still in
  `delivery/`, and a private script hid the message. Take the video out before exporting again.
- The headboards looked pink against the owner's photos. Measured against the wall in two photos, the fabric is a neutral
  grey-beige (`textile.light`).

## Release

On the owner's go, 2026-12-23. Live as version 6, bundle `a51d7aae4529…`, from `8acd936`. The app and the shared engine
`3595b913…` did not change.

- The page and the 24 served files, fetched from outside, are identical to the checked build. In Chrome the live tour opens
  without an error and shows the new shelves and the loggia's view.
- Mac app: `~/Applications/MirasaAAA` on the MacBook, imported and walked there (9 of 9 rooms). The build before it is
  beside it as `MirasaAAA.v13`.
- Going back: `mirasa-ops rollback zr3-1615 --to 5`, and swap the two folders.

## Next

- A fresh Opus session is reconstructing a different home from raw media, to test the engine and the skill.
- Small: on a desktop the first hint and the "Original photos" note overlap when a photo spot is opened within seconds.
