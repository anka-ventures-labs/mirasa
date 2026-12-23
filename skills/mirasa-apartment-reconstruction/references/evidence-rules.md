# What counts as evidence

A tour is believed. A mirrored wardrobe or a door on the wrong side is worse than a plain wall, because a visitor
plans furniture around it. So every handed feature carries its proof, and doubt is written down.

## Left and right

- **Fixture sides** (`left`, `right`) are seen by somebody who stands in front of the fixture and looks at it.
- **Opening ends** (`low`, `high`) follow the plan's axis along the wall: `low` is the end with the smaller x or z.
- `anchors` name the truth in the room: `{"feature": "shelf", "near": "bedroom_door"}`. Prefer `near` or `far` with a
  door, window or fixture over a bare `side`. A landmark survives a turned plan, "left" does not.
- `mirror_x` says how to build it. The gates compare the built vertices with the anchor, so a wrong pair fails (H2).

## Handedness

| Confidence | Needs |
|---|---|
| `high` | Two independent sources that show the feature itself, and no contradiction |
| `medium` | One direct view |
| `assumed` | Nothing shows it. Say so in a `note`. It is listed in every report until somebody finds proof |

Independent means a different photo, or a different moment from a different place. Two neighbouring video frames are
one source.

**Count as sources:** a photo that shows the feature, a video time range that shows it, a plan sheet for what the sheet
really draws (door swings, sanitary order).

**Do not count:**
- a reflection, unless the direct view agrees. A mirror swaps the sides
- another unit of the same type. Neighbouring stacks are often mirrored
- symmetry, habit or what is usual
- this engine's own render, or an earlier reconstruction
- a photo that may have been flipped. Check it against lettering, a clock or a tap's hot side

Judge each feature by itself. A shower's drain, handset and glass door are three features. Turning the whole fixture
round does not settle all three.

## Plan and identity

- `plan.status: "verified"` needs a source, a sheet, a crop and `identity_confirmed`. Anything less is `estimated`.
- The stack comes from matching the sheet with the footage: entrance, plumbing walls, service balcony, orientation.
  Never from the last digits of the unit number.
- A sheet for other floors is not this home's sheet. Note the floor range.
- A sheet gives walls and doors. It rarely tells which end of made-to-measure joinery is open.
- A confirmed identity is the owner's word plus footage that agrees.

## Scale

| `scale.method` | Meaning |
|---|---|
| `measured` | Somebody measured this home |
| `sheet` | Dimensions printed on the sheet |
| `area_fit` | The traced outline was scaled to the stated usable area |
| `assumed` | Typical sizes of doors, tiles or appliances. Say which in `assumptions` |

Only `measured` allows `dimensions: "measured"`. Everything else is an estimate, and the player says so when a visitor
measures.

A tracking cluster has no scale of its own and may span rooms. Never use its bounding box as the shape of a room.

## Finishes

Mark the region on an evenly lit photo, away from reflections, shadows and edges, with a neutral reference (white
paint, a white switch) in the same light, touching it if you can. Never sample the bright reflection on a floor or a
cupboard door. Without a still of a room, use the video: `"photo": "walk.mp4", "t": 173`. A role without a region is `low` until it was compared with a photo.

## Privacy review

Look at every picture that will be public, in full size: gallery, poster, share image, video, the view outside. A
script only helps.

- no people, faces or reflections of the photographer
- no number plates, documents, screens, family photos, parcels or keys
- no neighbour's window that shows a room
- no unit number on a door unless the owner agreed to publish it
- no metadata: place, time, device, or a second hidden picture (P1)

Blur a small area with `hide` in `photos.json` instead of dropping a useful photo. Say in the report what was hidden:
the owner decides whether that photo may be public at all.

A photographed view outside also needs a recorded review whose digests match the exact pixels (P4). If one pixel
changes, review again.

Originals stay in the owner's private folder. They never enter the repository, a build's public folders or a search
engine. Contact sheets hold private photos too: share them only where the owner agreed.
