# The four files of a unit

`foundation/kit/schema.py` is the authority. It refuses unknown fields, so a misspelt name fails at once:
`python foundation/verify.py --unit units/<id> --static`. A test keeps every field below in step with it.

A unit folder holds these files and an optional `README.md`, nothing else: no code, no pictures.

**Axes.** Metres. `x` grows to the right of the plan, `z` grows downward on it, `y` is up. A `pos` is `[x, z]`, an `eye`
is `[x, y, z]`. A fixture is modelled facing +Z and turned by `yaw_deg` (-90, 0, 90, 180, 270): 0 faces +z, 90 faces
+x, 180 faces -z, -90 or 270 faces -x. The origin can be anywhere.

**Names.** Ids are lower case with underscores. Every visible name has `vi` and `en`.

## blueprint.json

`schema` is `mirasa.unit-blueprint/2`. Required: `schema`, `unit`, `evidence`, `shell`, `rooms`, `openings`, `fixtures`.
Optional: `props`, `tour`.

### unit

| Field | Meaning |
|---|---|
| `id` | Same as the public site id: lower case, digits, hyphens |
| `title` | Public title, `vi` and `en` |
| `building`, `address`, `unit`, `floor` | Private. They never enter the player's frame |
| `region` | Private grouping id, for example a city |
| `elevation_m` | Height of the floor above the street. Lowers the ground in the view outside |

### evidence

| Field | Meaning |
|---|---|
| `plan` | `status` (`verified` or `estimated`). Verification requires `source` (https), `sheet`, `crop_xywh` and `identity_confirmed` set to true. Record `stack` and `checked_at` when known |
| `scale` | `method` (`area_fit`, `measured`, `sheet`, `assumed`), `dimensions` (`measured` or `estimated`), `area_m2`, `metres_per_pixel` |
| `handedness` | One row for each handed feature of each fixture, hinge and sliding panel |
| `assumptions` | Sentences. What was not seen |
| `measured` | What `foundation/tools/camera.py` or your own fit read out of the photos since the plan was traced: `items` (ids of rooms, openings and fixtures), their `sources`, `doubt_m` in metres and a `note`. A new run of the trace then leaves their places and sizes alone |

A handedness row names one `fixture` or one `opening`, the `feature`, the `side`, an optional `anchor` (landmark id),
its `sources` and a `confidence` (`high`, `medium`, `assumed`). A source is a `photo`, a `video` with `t` in seconds, a
`plan`, or a `note` alone. The first three can carry a `note` too.

```json evidence.handedness
[
  {
    "fixture": "wardrobe",
    "feature": "shelf",
    "side": "left",
    "anchor": "bedroom_door",
    "sources": [
      {"photo": "Bedroom.jpg", "note": "Open shelves beside the door frame"},
      {"video": "walkthrough.mp4", "t": [98, 100]}
    ],
    "confidence": "high"
  },
  {
    "opening": "bath_door",
    "feature": "hinge",
    "side": "low",
    "sources": [{"note": "The door stands open in every picture and hides its hinges."}],
    "confidence": "assumed"
  }
]
```

### shell

`ceiling_height`, `wall_thickness`, `baseboard` with `height` and `finish`. `ceiling_finish` is the ceiling's role in every
room, `wall.paint` when it is left out: set it wherever the walls are not white, because ceilings mostly are.
`cornice` with `height`, `depth` and `finish` is a crown moulding round every painted indoor room, under its own ceiling
height. A room with `"cornice": false` has none. `lamp_color` is the colour of every lamp as six hex digits, `fff0dc` (warm white) when
left out. Photos of a home with neutral lamps want about `fff8f0`: set it before you match any finish. `downlight` is `deep`, a small
lamp behind a dark baffle, or `flush`, a white panel that glows from rim to rim, as most new flats have. Ceiling heights mostly differ between rooms: see `soffits`.

### rooms

| Field | Meaning |
|---|---|
| `id`, `name`, `kind`, `indoors` | `kind`: living, dining, kitchen, bedroom, bathroom, hall, study, storage, balcony, loggia, other |
| `min`, `max` | One rectangle, or |
| `rects` | several that touch, for an L or a T |
| `floor_y` | Step of the floor, for example -0.015 in a bathroom |
| `soffits` | Parts of the ceiling that hang lower: `min`, `max`, `height` above the floor, optional `finish`. Bulkheads over wardrobes, lowered corridors, bathrooms and kitchens. Downlights, ceiling fixtures and full-height joinery under one follow it |
| `accents` | Walls, or parts of them, in another colour: `axis` and `at` name the wall as in an opening, `finish` its role. `from` and `to` limit it along the wall, `bottom` and `top` in height, as for a wall painted in two colours. Openings are left free, and the piece over a door is coloured too |
| `cornice` | `false` for a room without the crown moulding |
| `baseboard` | `height` and `finish` of this room's skirting where it differs from the home's: timber in the bedrooms, tile in the living room |
| `label_pos` | Where the plan writes the name |
| `finishes` | `floor`, `walls`, `wall_tile` (or `null`): roles of the palette |
| `lighting` | `downlights`: `auto`, `none` or points. `strips`: `from`, `to`, `reach`, `power`, `aim` (`down`, or `up` for a cove that washes the ceiling) and `color` when its light is not that of the lamps: an amber cove is about `#ffc060` |
| `audio` | `floor`: `wood`, `tile`, `balcony` or `carpet`. Usually follows from the finish |

```json rooms
[
  {
    "id": "main",
    "name": {"vi": "Phòng chính", "en": "Main room"},
    "kind": "living",
    "indoors": true,
    "rects": [{"min": [0, 0], "max": [5, 4]}, {"min": [0, 4], "max": [2.4, 6]}],
    "finishes": {"floor": "floor.main", "walls": "wall.paint"},
    "lighting": {"downlights": [[1.2, 1.2], [3.6, 1.2]]}
  }
]
```

### openings

Shared fields: `id`, `kind`, `style`, `wall_axis`, `wall_coord`, `center`, `width`, `from_room`, `to_room`, `finishes`.
`wall_axis: "x"` is a wall of constant x, so `wall_coord` is its x and `center` a z. `"z"` is the other way round.
`to_room` is another room or `exterior`. `swing_dir: 1` opens a door toward larger x or z, `-1` toward smaller. The catalog lists each kind's own parameters: `hinge` and `swing_dir` for
doors, `active` for the sliding panel, `sill` for windows. A window or slider can have a `curtain` with `style`,
`params` and `finishes` of its own (`curtain`: the role of its cloth), an entrance a `landing`. The style `zebra` is the roller blind of
cloth and sheer stripes under a slim `cassette`: `drop` says how far it is down, `overlap` how far the stripes close, `panels` how many hang side by side.

`hinge` and `active` are -1 for the low end of the wall and 1 for the high end. The evidence row says `low` or `high`.

```json openings
[
  {
    "id": "bath_door",
    "kind": "door",
    "style": "flush",
    "wall_axis": "z",
    "wall_coord": 4,
    "center": 3.4,
    "width": 0.8,
    "from_room": "main",
    "to_room": "bath",
    "hinge": -1,
    "swing_dir": 1
  },
  {
    "id": "window",
    "kind": "window",
    "wall_axis": "x",
    "wall_coord": 0,
    "center": 2,
    "width": 2.4,
    "from_room": "main",
    "to_room": "exterior",
    "sill": 0.8,
    "active": -1,
    "curtain": {"style": "pleat_sheer"}
  }
]
```

### fixtures

| Field | Meaning |
|---|---|
| `id`, `type`, `style`, `room` | `type` and `style` from the catalog |
| `label` | What the plan writes |
| `pos`, `yaw_deg` | Centre, and where the front faces |
| `size` | What it covers on the plan **after** turning: `[extent along x, extent along z]`. A bed 1.90 wide and 2.17 long at `yaw_deg: 90` is `[2.17, 1.90]`. Left out, it is the catalog's footprint |
| `mirror_x` | Required for every asymmetric type. Build it as its reflection |
| `anchors` | One for each handed feature: `feature` with `near` or `far` (a landmark id) or `side` |
| `params`, `finishes` | From the catalog |
| `loose` | Furniture that a visitor may hide or walk through while planning |

```json fixtures
[
  {
    "id": "wardrobe",
    "type": "wardrobe",
    "style": "sliding",
    "room": "main",
    "pos": [1.1, 5.7],
    "size": [1.95, 0.58],
    "yaw_deg": 180,
    "mirror_x": true,
    "anchors": [{"feature": "shelf", "near": "bath_door"}],
    "params": {"shelf_return": "square"}
  }
]
```

### props

Visible decor. `id`, `type`, `style`, `label` (lower-case English, for screen readers and reports), then either `on`
(`<fixture>.<support>` from the catalog) with an `offset`, or `room` and `pos`. Also `yaw_deg`, `fit` (`metric` keeps
the real size, `support` shrinks to fit), `finishes` and `params`. `movable: true` lets a visitor pick it up, held at
`grip` metres above its foot.

An `assembly` is the escape for one odd object: solid boxes, cylinders and the like as data in `params.parts`.

```json props
[
  {"id": "table_vase", "type": "vase", "style": "cylinder", "label": "table vase", "on": "table.top", "movable": true},
  {"id": "books", "type": "book_stack", "on": "wardrobe.shelf_1"}
]
```

### tour

`views` with `id`, `eye`, `target`, `fov` and `label`. List at least one per room, and let every mirror be seen from
one: W7 fails for a mirror that no view shows. Start with a view that has a metre of free floor ahead. Without any the
compiler finds one per room, which is enough for a first look and not for the final gate. `walks`:
lists of points that must stay free, one from the entrance to every room. `splat`: the name of an optional scan.
`start` is what a visit finds: `"curtains": "drawn"` and `"television": "off"`, as most listings are photographed,
and `"lamps": "off"` when the photos show plain daylight: they come on at night, or when somebody presses the switch.
Only for a home where daylight reaches every room: a kitchen or a hall without a window turns dark and blotchy. A door with
`"shut": true` is drawn open, so its rooms are checked and lit, and a visit starts with it shut. With `"drapes": false` a curtain
draws its sheers only, and `"parted": 0.3` leaves that share of the opening free between them.

`look` holds the `exposure` (0.7 to 1.8) and the `warmth` (0.6 to 1.4) of the photos beside the ones the player starts from, both 1.
Do not guess them: `python foundation/tools/look.py` measures both. `sun` says how daylight falls: `north_deg` is where north lies
on the plan, clockwise from its top (-Z), and then the sun enters only the windows it really reaches. `"sky": "hazy"` keeps its patches
faint, and `"overcast"` draws none by day, for photos of a grey or rainy day.

```json tour
{
  "views": [
    {
      "id": "main",
      "eye": [2.2, 1.5, 5.5],
      "target": [2.6, 1.1, 0.5],
      "fov": 70,
      "label": {"vi": "Phòng chính", "en": "Main room"}
    }
  ],
  "walks": [[[2, 5.4], [2, 3], [3.4, 3.4], [3.4, 4.6]]]
}
```

## palette.json

`schema` is `mirasa.palette/1`. `roles` maps a finish role to a material. A role that is left out keeps the neutral
default, and the build record lists it. Optional: `note`, and `maps`: a texture of your own from a named `recipe`.

| Field of a role | Meaning |
|---|---|
| `class` | Material class, for example `plank`, `honed_tile`, `lacquer`, `ceramic`. A wrong name lists the valid ones |
| `base_rgb` | sRGB, 0 to 255 |
| `grain_deg`, `scale_m` | Direction and size of the pattern. On a floor, boards run along z at 0 and along x at 90 |
| `map`, `roughness`, `metallic`, `opacity`, `emission` | Only where the class is not enough |
| `sample` | `photo`, `polygon` and `neutral`, as fractions of the picture. With `t` in seconds, `photo` names a video instead. `reviewed` set to true protects a colour that was corrected since: sampling again reports and leaves it. `null` when authored by hand |
| `confidence` | `high`, `medium`, `low`. `migrated` only for files from an older format |
| `same_as` | Alone: copy another role |

```json palette
{
  "schema": "mirasa.palette/1",
  "note": "Measured from two photos in the same light.",
  "roles": {
    "floor.main": {
      "class": "honed_tile",
      "base_rgb": [176, 172, 164],
      "grain_deg": 0,
      "sample": {
        "photo": "Living.jpg",
        "polygon": [[0.2, 0.8], [0.4, 0.8], [0.3, 0.95]],
        "neutral": [[0.7, 0.2], [0.75, 0.2], [0.72, 0.25]]
      },
      "confidence": "high"
    },
    "joinery.dark": {"class": "lacquer", "base_rgb": [92, 108, 100], "confidence": "low"},
    "joinery.white": {"same_as": "wall.paint"}
  }
}
```

The class `herringbone` lays boards of six widths. `scale_m` is two board lengths, and `grain_deg: 45` points the zigzag
along the room.

Pictures, printed covers and curtains are generic: a map from the recipe `picture`, named by a role of class `print`,
`fabric` or `canvas` with a white `base_rgb`. Motifs: `flowers`, `leaves`, `strokes`, `hills`, `dashes`. `ground` and
`colours` come from the photo. `count` and `size` set how dense it is, `cloth: true` gives it a weave. Never copy the
photographed artwork itself. One role is one picture: put it in the `image` slot of a `picture` fixture.

```json palette
{
  "schema": "mirasa.palette/1",
  "maps": {
    "hall_art": {"recipe": "picture", "motif": "flowers", "ground": [160, 184, 190], "colours": [[240, 232, 214], [150, 84, 46]], "count": 6}
  },
  "roles": {"accent.hall_art": {"class": "print", "base_rgb": [255, 255, 255], "map": "hall_art"}}
}
```

Straight-grained veneer without arches comes from the recipe `combed` (`base`, `strength`): most doors and wardrobes in new flats.
In a class map a figured veneer is easily too bold.
Walnut laminate floors with long pale and dark bands take `stripe` (0.2, bold at 0.3) on the recipe `plank`. `picture` also knows the motif `houndstooth` for a checked cloth.

Stone and tile come from the recipe `stone`: `base`, `figure` (`band`, `vein`, `sweep` for white marble with long veins, `breccia` for broken brown or beige marble, `pietra` for the grey or brown bathroom tile with torn pale layers and hair cracks, `cloud` for plaster, `trowel` for concrete paper with hairlines), `tiles` across the map (0 for a slab),
`strength` of the figure, `rows` of tiles above each other when they are not square, and `relief`. A class draws one such map for every colour, three pictures each. In a home with
several honed tiles, name one pale map for all of them and let `base_rgb` tint it. Its mean is about the `base`, so divide
the wanted colour by it in linear light. A role that names a map already in its final colour has a white `base_rgb`: the two
multiply, and oak tinted with the colour of oak comes out dark red. `"relief": false` keeps a polished slab to its colour map.

## exterior.json

`schema` is `mirasa.unit-exterior/1`. `mode` decides the rest. `anchor` is the eye that everything is measured from,
`note` is free text.

- **`generic`**: a neutral illustration that says so. Use it when no photo shows anything outside.
- **`massing`**: `boxes` with `x`, `z` and `y` spans around `anchor`, and their `source`: measured footprints, or an estimate from
  the photos by `foundation/exterior/nearby.py`. Also an illustration. `faces` holds up to four facades, and `face` of a box
  chooses. A face has `storey_m`, `width_m` before it repeats, `bays` (`window`, `balcony`, `recess` or `panel`, with the span `x` in
  metres), `fins` and `paint` (`wall`, `slab`, `glass`, `rail`, `frame`, `panel`, `cream`) in the colours of the photo.
  A box below the eye shows its roof: flat, or `roof` with its `rise` in metres above the `y` span, the number of `ridges` (one runs
  along the building, several across it) and a `tone` (`red`, `blue`, `grey`).
- `ground` of both lists what the photos show on the ground, from far to near where they overlap: `kind` (`court` for tennis, `basketball`, `pitch` for football, `lawn`,
  `garden`, `trees`, `water`, `road`, `paving`, `earth` for a building site, `yard` for a bus station or a car park, or `houses`) and the
  `corners` once round, `[x, z]` from `anchor`. A long `road` with four corners gets lanes and cars, and with a `height` it stands on piers.
  `houses` take `roofs` (`mixed`, `red`, `blue`, `grey`) and `storeys`, a range. `nearby.py` finds the corners from marks in a photo.
  They may lie up to 900 m away: a photo from a high floor shows quarters of red roofs at 300 to 600 m. Beyond all this farmland runs to the horizon.
- `land` of both is `country` or `city`. A city is filled with houses, trees and streets wherever nothing else stands. `seen` says what the photos show, one row for every window, louvre and rail that looks
  outside: `opening`, `shows` (`buildings`, `city`, `open` or `unseen`) and the `photo`. For a balcony rail,
  `below` lists the kinds that the photo shows on the ground, or nothing: `[]`. B2 fails for a home with a gallery when a row is missing, or when a photo shows buildings or a city and the view does not.
- **`strips`**: real views from video alone, one entry in `sides` for each direction, with `drop_m`. A whole front is
  `wide: true`. Openings in another wall with the same outlook take `like: <index of that side>` and no source.
- **`pano`**: the real view, from `sources` (`still`, `pan`, `tilt` with digests and camera poses), assembled by `far`,
  `ground` and `wings`, with `covers` and `drop_m`. It appears only with a `review` that matches its exact pixels.
  `sides` adds the other directions that a corner home, a loggia or a side window looks to. An opening with no footage
  goes into `illustrated` with the reason. `foundation/exterior/README.md` explains the fields and the review.

```json exterior
{"schema": "mirasa.unit-exterior/1", "mode": "generic"}
```

```json exterior
{
  "schema": "mirasa.unit-exterior/1",
  "mode": "massing",
  "source": "Public footprints and storeys, checked against two photos",
  "anchor": [2, 1.5, 0],
  "boxes": [{"x": [-30, -12], "z": [-80, -60], "y": [-40, 25], "face": 0}],
  "faces": [{"storey_m": 3.1, "width_m": 12, "bays": [{"kind": "window", "x": [1, 2.8]}, {"kind": "recess", "x": [5, 9]}],
             "paint": {"wall": [176, 184, 196]}}],
  "land": "city",
  "ground": [{"kind": "court", "corners": [[-41, -71], [-23, -72], [-26, -109], [-44, -107]]},
             {"kind": "trees", "corners": [[-71, -95], [-61, -131], [-48, -113], [-37, -70], [-50, -65]]}],
  "seen": [{"opening": "balcony_rail", "shows": "buildings", "photo": "p11.jpg", "below": ["court", "trees", "houses"]}, {"opening": "bath_window", "shows": "unseen"}]
}
```

## photos.json

`schema` is `mirasa.photos/2`. `site` equals `unit.id`. Each photo has the `file` name in the clean folder, a `label` in
both languages, and the `view` that shows the same place. The first photo is the loading picture.

`hide` is optional: areas to blur before the photo is public, each `[left, top, right, bottom]` as fractions of the
picture. Use it for a person in a mirror, a screen or a document. Areas must not overlap: join them into one. `foundation/tools/gallery.py` applies it to the
sanitised copy, never to the original, and P2 looks at the published pixels to see that it was done.

```json photos
{
  "schema": "mirasa.photos/2",
  "site": "my-unit",
  "photos": [{"file": "Living.jpg", "label": {"vi": "Phòng khách", "en": "Living room"}, "view": "main"}]
}
```

A home without photos has an empty list. The player then shows no gallery, and the unit cannot be published.
