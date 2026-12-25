# Tools

| | |
| --- | --- |
| `new_unit.py` | Starts a valid one-room unit |
| `gallery.py` | Brings gallery photos within the size budget |
| `poster.py` | Cuts the poster and the share image from a real photo or frame |
| `still.py` | Takes the picture that invites into the tour, from inside the tour |
| `camera.py` | Works out where a photo was taken from, and measures in it |
| `look.py` | Measures the exposure and white balance of the photos against the tour |
| `headless.py` | Builds a home on a machine without a screen, such as a cloud session, and says which gates stand, fail, or cannot be judged there |
| `shape.py` | Draws single pieces of the kit in seconds, without a build |

## Where a photo was taken from

A photo and a render can only be compared from the same place. `camera.py` finds that place from things that both show. It
needs a build, and a draft is enough:

    python -m foundation.tools.camera "$WORK/marks.json" --build "$BUILD" --media "$MEDIA" --out "$WORK/cameras"
    godot --path "$BUILD/MirasaAAA" -- --poses "$WORK/cameras/poses.json" --capture "$WORK/same-place" living

```json
{"photos": [{
  "name": "living", "file": "living.jpg", "room": "living",
  "unknown": {"shelf": [1.2, 0.3]},
  "points": [
    {"what": "window, top right", "at": ["window.max", "window.max", "window.mid"], "mark": [0.612, 0.148]},
    {"what": "sofa, front left foot", "at": ["sofa.min", 0, "sofa.max"], "mark": [0.233, 0.871]},
    {"what": "shelf end", "at": ["shelf_unit.max", "shelf", "shelf_unit.min"], "mark": [0.804, null]}
  ],
  "measure": [{"what": "vase on the floor", "mark": [0.44, 0.79], "on": {"y": 0}}]
}]}
```

- `mark` is a share of the upright picture's width and height. Zoom in to mark: 0.3% is assumed. `null` leaves one side out,
  for an edge whose end is hidden.
- `at` is x, y and z in the build's metres. Each is a number, a name with `.min`, `.mid` or `.max` for that side of a room,
  opening, fixture or `fixture/feature`, or the name of an unknown length with its guess and how far it may be off. An
  opening's sides are those of its frame. Its top and bottom are the drawn ones, a curtain included.
- Eight marks at different distances are good, near ones above all. Four that lie on one wall are not enough.
- For a video frame give the video as `file` and `"at": <seconds>` beside it. `eye` and `fov` take a known place or angle.
- `measure` follows the line of sight through a mark to a plane, such as the floor or the front of a cupboard.

Everything comes with its doubt. Read the `LOOK` lines, then open the marked copy of each picture: a blue ring is the mark, a
red cross the same thing in the build. **When most marks agree and one piece of furniture does not, the furniture is wrong**,
and its size or place in `blueprint.json` needs correcting. Correct it, compile a draft and run again. Take the lengths that
the photo gave, not the guess.

The camera is a plain one: a picture that was cropped off centre or shot with a fisheye does not fit. The pictures written to
`--out` show the home and stay private.

## How bright and how white the photos are

A photographer opens the camera for a dark interior and lets its lamps look white. With one setting for every home, a flat of dark
timber comes out dim and brown beside its photos. Take pictures of a draft from the photos' own cameras (above), give them the names
of the photos, and compare:

    python foundation/tools/look.py "$CLEAN" "$WORK/same-place" --unit units/<id>

It prints `tour.look` for the blueprint. It uses the middle of all pairs, goes 70% of the way because listing photos are lifted
beyond what a room looks like, and stays within what the schema allows. Do it once the finishes and lamps are right, then look: it
cannot tell a dark wall from a dark picture.
