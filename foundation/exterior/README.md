# The view outside

`units/<id>/exterior.json` (`mirasa.unit-exterior/1`) says what is behind the windows. Without it the unit gets the
generic view.

| Mode | Source | Caption in the player |
| --- | --- | --- |
| `pano` | The listing's own still and video, reviewed | none |
| `strips` | Video of each side, reviewed. For a home without a usable still from the rail | none |
| `massing` | Boxes from measured footprints or from the listing's photos, with haze | Khung cảnh minh hoạ / Illustrative view |
| `generic` | Open country or a city, from numbers alone | the same |

An illustrated view starts with its sheer curtains drawn. The frame carries `exterior.mode`, `exterior.illustrative`
and `exterior.caption` for the HUD.

## Neighbours from the listing's photos

Most listings have no footage from the rail, but their room photos show what stands outside. `nearby.py` turns that into a
`massing`. It needs the camera of each photo, from `foundation/tools/camera.py`:

    python -m foundation.exterior.nearby "$WORK/outside.json" --poses "$WORK/cameras/poses.json" --media "$MEDIA" \
        --elevation 60 --out units/<id>/exterior.json

```json
{"photos": {"living": "p04.jpg"}, "storey_m": 3.1, "buildings": [{
  "name": "tower opposite", "face": 0,
  "runs": [{"photo": "living", "from": [0.570, 0.423], "to": [0.570, 0.613], "storeys": 4},
           {"photo": "living", "from": [0.435, 0.419], "to": [0.435, 0.593], "storeys": 4}],
  "low": {"photo": "living", "at": [0.21, 0.4]}
}]}
```

- A run goes up one line of the building over a counted number of storeys, from slab to slab or from sill to sill. Its height in
  the picture gives the distance. Mark two or more runs far apart: they show how the front stands, and whether they agree.
- `low` and `high` are the building's ends toward smaller and larger x (or z), `top` its roof. What no photo shows is a guess, and the
  tool says so. Read the `LOOK` lines and correct them by hand where another photo tells more, such as sky beside the tower.
- `--elevation` is the height of the floor above the street. Count storeys down to the ground in a photo from the rail.
- Then add `faces` in the colours and rhythm of the real front, `land`, and `seen` for every opening. The rest of the file is kept
  when the tool runs again. Compare with the photos from their own cameras.

- `ground` measures what lies between the towers, from a photo that looks down over the rail:
  `{"ground": [{"kind": "court", "photo": "rail", "at": [[0.44, 0.68], [0.55, 0.72], [0.49, 0.90], [0.37, 0.89]]}]}`, corners once round.
  A tennis court is always about 36 by 18 m with its fence, so the tool tells from it whether `--elevation` is right.
- Beyond 110 m everything is drawn nearer in the same direction, so give true distances: windows keep their size and nothing is
  hidden. Atum World's `tools/outlook` (`foundation/atum/outlook`) draws the neighbours, houses, trees, courts and the land. It is the
  same town every time and no real place. `build.py` tells it this home's outline, height and openings, and prints as `LOOK` what may look odd, such
  as a tower that hangs above the ground. `outlook.gd` lights it.

It stays an illustration and says so in the player. No photograph gets into it, so it needs no review.

## A photographed view

`pano.py` makes one atlas, 2048 by 1024 for the front and 512 rows more for each other side, with NumPy and Pillow
only:

- **Skyline.** A still, a tilt and a pan are warped to one strip and combined. Alpha is the sky matte, so the sky of
  each period shows through. Where nothing was photographed, the strip is continued from what is beside it.
- **Ground.** The court and the field are straightened onto their own planes, so looking down from the rail has
  parallax.
- **Near wings.** Redrawn as an opaque facade on the grid measured from the photo. No neighbour's window is in the
  picture. The wings hide the skyline behind them, so nothing appears twice.

Everything is drawn unshaded, casts no shadow and stays out of the light bake. Boxes that only cast shadows keep the
sun honest. `tour.gd` grades one daylight picture to four periods in linear light, apart from the lamp switch. At night
the wings and towers light some windows.

## Measuring the photographs

Two numbers decide whether the view looks real: the camera's focal length and its tilt. Do not guess them.
`foundation/exterior/align.py` finds them and shows whether they are right. Everything it writes is private.

1. **The still.** Take one from the rail, looking out and down. Mark edges that are straight in the world, as pixel
   ends `[u0, v0, u1, v1]` of the upright picture, in a file outside the repository:

   ```json
   {"vertical": [[212, 95, 338, 640], [1105, 120, 962, 655]], "out": [[420, 930, 505, 560], [812, 940, 735, 566]],
    "across": [[430, 470, 760, 474]]}
   ```

   `vertical` are the corners of buildings, `out` runs straight away from the facade, `across` runs along it. Use long
   edges near the picture's sides as well as its middle, five or more in at least two groups.
   `python -m foundation.exterior.align solve --photo <still> --lines <lines.json>` prints the `camera`. An error of a few
   pixels per edge is good. A wide phone lens bends lines near the corners: mark shorter pieces there.
2. **The distances.** Set `drop_m` from the floor: storeys below times storey height, plus the eye. Put `anchor` where
   the photographer stood. Write a first draft of the spec, then
   `python -m foundation.exterior.align grid --unit units/<id> --media <folder> --out <png> --at 640,300`. It draws the
   horizon, the ground in metres and the wings over the still, and says for each `--at` pixel its angles, the ground
   point and the point on each wing. Read the feet of the walls, the storeys and the bays off it, correct, repeat. It is
   right when the blue and pink lines lie on the real corners and slabs.
3. **The pan or tilt.** Give `file`, `sha256` (of the original), `size`, `start_s`, `rate`, an initial `focal_px` and
   one frame with a rough pose. Use the middle of the search range for the initial focal length with `--focal`. Then
   `python -m foundation.exterior.align track --unit units/<id> --media <folder> --source pan --frames 5-25 --focal 500-1100`
   finds the video's focal length and the other frames. Phones crop video, so its focal length is not the still's.
   A clear peak and scores above 20 are good. If it stops early, check for blur or a lost view. Copy the resulting
   `focal_px` and `frames` into that source. Check a listed frame by adding `--source pan --frame 12` to the grid command.

## Every side a home looks out to

The front view belongs to the openings that face -z. A corner home, a utility loggia or a bathroom window looks
another way, and each of those openings needs its own footage in `sides`. **Go through every exterior opening and ask
what the video shows through it.** Gate P4 fails when an opening of a photographed home has neither a side nor an entry
in `illustrated` with the reason, because it would show blank sky.

A side needs no still and no clear pane. The phone moved past louvres or a rail, so every part of the view was free in
some frame. The composer keeps the clear samples and drops the bars:

1. Add the side with its `openings`, `heading_deg` (90 looks along +x, -90 along -x, 180 along +z), an `anchor` near
   the opening, and its `source` with `focal_px` from the pan and `frames` empty but for one line `[index, 0, 0, 0]`.
   Six to ten frames a second. `bars_below` is the brightness, 0 to 255, that the bars stay under.
2. Pick a sharp frame that shows several bars and the horizon, and read the row where the horizon crosses the middle
   column. In haze, take the row where land fades out. Check it on a neighbouring building: its storeys must come out
   equally high.
3. `python -m foundation.exterior.align side --unit units/<id> --media <folder> --side 0 --frames 14-88 --frame 76 --horizon 254 --out <png>`
   squares that frame to the bars, follows the others and draws the strip with its degrees marked. Below 2 pixels of
   error is good. Without bars, give that frame its pose by hand and leave `--horizon` out.
4. Copy the frames. Narrow `azimuth` and `elevation` to what is clean, and keep every near neighbour **outside** the
   strip: redraw it as `facade`, a wall straight ahead at `distance_m`, on the grid you read from the picture. Storeys
   are equally high in `tan(elevation)`, which gives the distance: storey height over the step.
   A watermark or a reflection that stays put in the frame goes in the source's `mask`: `[left, top, right, bottom]` as
   fractions of the frame. It then counts as a bar, and other frames show what it hid. Two more numbers, the first and the
   last frame index, limit a mask to those frames: with them the home's own window frame or sill can be cut out of a pan.
   Several pans of one side may share a source, if `start_s` and `rate` place both on whole frames. Leave out frames in which a wall,
   a curtain or a sill of the home itself fills part of the picture, because only dark things are taken for bars. A sign
   that names the place goes in the side's `cover`: `[azimuth, elevation, azimuth, elevation]` from low to high, painted
   flat.
5. `haze` is the band of elevation in which land gives way to sky. `exposure` matches the side to the front.
   A tower that stands up into the sky would fade with the haze: draw its roof as `skyline`, `[azimuth, elevation]` points
   from left to right. Below that line the picture stays solid, and beyond its two ends `haze` decides alone.
   `towers` marks where windows light up at night, as in `far` but in the side's own azimuths. A strip without it is a black
   hole at night. When a visitor can look down over a rail, below the strip, give `foot_deg` (about 5): the scene runs the last
   row on down to the ground, so those lowest degrees are blurred into plain ground. Without it they turn into stripes,
   and the unit is refused.

The player shows a side only through its own openings, and the front through none of them, so two views never meet
round a corner. With `mode: "strips"` a home has sides only. Then every facade is a side with its own `heading_deg`: 0 for a front that
faces -z, 180 for one that faces +z. Use this mode, not a turned plan, when the plan puts the front at its foot.

### A whole front from a pan alone

A side's strip is 496 pixels across, enough for 30 degrees and mush for 120. When the front has no usable still, use
`mode: "strips"` and give its side `wide: true`: the strip then fills a band of 2048 by 1024, about 17 pixels a degree,
and has no `facade`. Rooms whose openings lie in another wall but look the same way need no second picture:
`{"openings": [...], "heading_deg": 0, "anchor": [...], "like": 0}` shows side 0 from their own eye.

1. **Focal length.** `align side ... --frames 0-20 --focal 550-1500` turns the pan through seven lengths and prints
   `FOCAL_PX`. Phones film indoors with the wide lens, so expect 0.45 to 0.8 of the frame's long side, not the still's.
   Check it: one far landmark must have the same bearing from every room.
2. **Bearing.** A rail, a sill or a ceiling edge runs along the facade, so it meets the horizon 90 degrees off straight
   out. With the crossing `d` pixels from the middle column, the frame looks `90 - atan(d / focal_px)` degrees to
   that side. Give this frame its pose by hand, and leave `--horizon` out.
3. **The rail.** Rails and jambs are bright, so `bars_below` does not see them. Set it to 10 and cut them out of each
   frame with a staircase of `mask` boxes, each limited to its frame.
4. **Near trees** move against the far view and blur in the median. Eight or nine frames that overlap two or three deep
   are sharper than twenty. A car that drives along is still gone.

## The fields of `pano`

Metres and degrees from `anchor`: x right, y up, **-z out of the window**. Azimuth grows to the right of straight out,
elevation upward. Every list runs from low to high: left to right, and **from far to near**, because z is negative.

| Field | Meaning |
| --- | --- |
| `anchor` | The eye that took the still, `[x, y, z]` in the unit's own axes. The only absolute position here |
| `drop_m` | Height of that eye above the ground outside |
| `covers` | `azimuth` that is real, and a sentence on what was `photographed` and what was carried on |
| `sources.still` | `file`, `sha256`, `camera`: `size` after rotation, `focal_px`, `yaw_deg`, `pitch_deg` (down is negative), `roll_deg`, optional radial `k` |
| `sources.pan`, `tilt` | `file`, `sha256`, `size`, `start_s`, `rate`, `focal_px`, `frames`: `[index, yaw, pitch, roll]`, index 0 at `start_s` |
| `far` | The skyline strip: its `azimuth` and `elevation` span, `distance_m`, and `layers` in the order they are laid |
| `far.layers` | `source`, one with `tone: true` that sets the exposure. `azimuth` and `above` limit it, `quantile` and `least` choose among many frames |
| `far.skyline` | `[azimuth, elevation]` points along the roofs. Above it is sky, and transparent |
| `far.towers` | `[left, bottom, right, top]` in degrees: windows light up here at night |
| `far.behind_wings` | Azimuth spans hidden by the wings. Each is filled by reflection, so it has to be narrower than the open part beside it |
| `far.continue`, `clone`, `haze` | Carry the strip on past the footage, cover a drop on the lens, thin out a gap between towers |
| `ground.near`, `field` | Two flat pictures of the ground, `x` and `z` spans. Make `near` the court and let `field` begin where it ends |
| `ground.*.walls` | The foot of a building that leans over the ground: `side` -1 when it stands on the left, 1 on the right, `line` of `[x, z]` points, **z rising** |
| `ground.*.cover` | `[x min, x max, z min, z max]`: lettering or anything that names the place, painted flat |
| `wings` | A neighbouring facade as a plane at `x`, `side`, `z` span, heights from `base_y` through `podium_y` to `top_y`, `storey_m`, `paint` |
| `sides` | Other directions, as above. A `facade` has the fields of a wing, but its spans are `x`, left to right as seen from the opening |
| `illustrated` | `opening` and `why`: an opening whose view nobody filmed |
| `wings.bays` | `window`, `balcony`, `recess` or `panel` with its `z` span. `bands`, `fins`, `boxes`: spans with slab lines, upright fins and projecting frames |

`units/zr3-1615/exterior.json` is a complete, reviewed example. Copy its structure, never its numbers.

If there is no usable still, or two attempts do not line up, use `generic`. A wrong view is worse than an honest one.

## Privacy

Original photos and video stay out of the repository, the project and every export. A picture reaches a build only when
`exterior.json` has a `review` whose two digests match this exact description and these exact pixels. Anything else
falls back to the illustration and says why.

```sh
python -m foundation.exterior.review --unit "$UNIT" --media "$MEDIA" --out "$REVIEW"
# look at every review-*.png it wrote, at full size, then
python -m foundation.exterior.review --unit "$UNIT" --media "$MEDIA" --out "$REVIEW" --reviewer "<who>" --note "<what was checked>"
```

Use the same private review directory for both commands. The second checks the prepared spec and atlas before
recording approval. Changing a number in the file or a pixel of the result voids the review. Gate P4 repeats the
check on the build. Pass `--exterior-pixels "$REVIEW/exterior.png"` when compiling with a separate clean gallery.

## Checks

- `probe_check.gd` aims a chrome tile at six labelled directions. `tests/test_t2_exterior_probes_vram.py` runs it.
- `web_check.mjs` starts an export in Chrome with each pack, without the extensions, and with a pack missing. It visits
  every view, counts draw calls, waits for each mirror, and flips the lamps at night. It says nothing about real phones.
