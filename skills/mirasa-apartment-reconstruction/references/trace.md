# The plan trace

A trace is `blueprint.json` before it has metres. You read positions off the straightened floor sheet in pixels, and
`pipeline/unit_trace.py` turns them into a blueprint. It adds nothing that you did not write, except an `assumed`
evidence row for each side that has none, and it prints those rows so that you can look for proof.

```sh
cp skills/mirasa-apartment-reconstruction/templates/trace.json "$WORK/trace.json"    # a complete example to edit
python pipeline/unit_trace.py "$WORK/trace.json" units/<id>/blueprint.json
```

Set `unit.id` to the id you gave `new_unit.py`: `photos.json` carries it too. The trace is private working data: keep it in `$WORK`. It is not one of the four files of a unit.

## Before you trace

1. Straighten the crop first, so that walls run along the picture's edges. Note the crop as `[x, y, width, height]` in
   the original sheet for `evidence.plan.crop_xywh`.
2. Keep the sheet's own orientation, x to the right and z downward. Never flip or rotate it to look nicer.
3. Trace the **middle line of each wall**. Neighbouring rooms then share one coordinate, and a shared wall is one
   number that appears in both. A gap or an overlap of a pixel is refused.

## What differs from blueprint.json

Everything not in this table is written as in [schema.md](schema.md), with the same names.

| Where | In the trace | Becomes |
|---|---|---|
| top | `schema`: `mirasa.unit-trace/1` | `mirasa.unit-blueprint/2` |
| top | `trace`: `origin`, `scale`, `note` | `evidence.scale` |
| room | `boxes`: one or more `[left, top, right, bottom]` | `min` and `max`, or `rects` |
| room | `label_pos`, `lighting.downlights`, `min` and `max` of a soffit: pixels. Its `height` is in metres | metres |
| opening | `span`: `[low, high]` along the wall, and `wall_coord` across it | `center`, `width`, `wall_coord` |
| fixture | `box`: `[left, top, right, bottom]` as drawn on the plan, already turned | `pos`, `size` |
| fixture | or `at`: its centre in pixels, with an optional `size` in metres | `pos`, `size` |
| prop on a floor | `at`: pixels | `pos` |
| view, light strip | `[x, height, z]`: x and z in pixels, **height in metres** | metres |
| walk | points in pixels | metres |

`origin` is the pixel that becomes `[0, 0]`. Use `at` with a size in metres for things of a known size, such as a
65-inch TV or a washing machine. A `box` read from a small sheet can be 5 cm off.

## Scale

Give exactly one, the best you have:

| `trace.scale` | Use it when |
|---|---|
| `{"line": [[0, 360], [350, 360]], "metres": 7.0}` | The sheet prints a dimension, or somebody measured a wall. Best |
| `{"area_m2": 74.6}` | Only the usable area is known. It is fitted to **all** rooms, balconies included, so use the area that counts the same rooms |
| `{"metres_per_pixel": 0.02}` | Nothing else exists. Say in `assumptions` what it rests on, for example a 0.8 m bathroom door |

For a line measured in this home add `"dimensions": "measured"` inside `trace.scale`. Otherwise dimensions are estimated.
Then check it against something else: an entrance is 0.9 to 1.0 m wide, a bathroom door 0.7 to 0.8, a double bed 1.6 to
1.8 by 2.0, a kitchen counter 0.6 deep. If two of them are off by a tenth in the same direction, the scale is wrong.

## Reading directions

`yaw_deg` says where the **front** faces on the plan: 0 down, 90 right, 180 up, -90 left. A bed's front is its foot, a
sofa's is where people look, a basin's is where you stand.

`hinge: -1` puts the hinge at the low end of the wall: the left end of a horizontal wall (`wall_axis: "z"`), the upper
end of a vertical one (`"x"`). `swing_dir: 1` opens the leaf toward larger numbers across the wall: down, or right.

## After a correction

Change the trace and run the command again with `--keep`. It refreshes walls, openings and the places of fixtures.
An `at` without `size` keeps the reviewed footprint. A box or explicit size replaces it. Names, styles, sides, props,
views and existing handedness rows stay as reviewed. New rooms, fixtures and openings come from the trace with their
handedness rows. To remove one, take it out of both files. Edit props and views in the blueprint.
