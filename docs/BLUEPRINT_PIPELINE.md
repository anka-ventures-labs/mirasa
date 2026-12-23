# Blueprint pipeline: Stage 1 spatial evidence extraction

Stage 1 turns an apartment media pack (a walkthrough video, still photos,
optionally a COLMAP sparse reconstruction and a map coordinate) into measured
evidence that a vision model, or a person, uses to write a
`mirasa.blueprint/1` floorplan.

It exists because the first blueprint (ZR3-1613) was drawn from strips sampled
at one frame every four seconds. At that rate a 90° turn through a doorway
falls between two frames, so the model guessed which way the camera turned.
The reconstruction that had already recovered the camera path was thrown away,
and the neighbouring towers were guessed because no real footprints were used.

This page covers the evidence stage only. Everything after it, from the unit's
data files to the checked export, is in
[the reconstruction skill](../skills/mirasa-apartment-reconstruction/SKILL.md).

Stage 1 does not write the blueprint. It produces the evidence and a prompt
that says exactly what is measured and what is not. `pipeline/blueprint.py`
validates whatever blueprint comes back.

## Integrated workflow for ZR3-1615

The owner confirmed 1615. The earlier 1613 run below is historical. Pass
the listing or annotated trace with `--listing` to include the intake,
the floor-plan source and stack in both the evidence and generation prompt.
The session compares the applicable sheet with transitions and the owner’s
corrections. A turn can be a pan in one room. A cluster can span several
rooms, so never use its bounding box as a rigid room shape.

The 1615 replay under `pipeline-test/zr3-1615` used the confirmed CH15
trace and no GIS arguments. It yielded 250 registered frames in six
clusters, two usable for approximate ratios, 29 events, 30 strips and
12 hero frames. The old coordinate fails the building check, so the trace
omits it and the heading. Exterior distances are visual estimates.
Pass verified coordinates and heading explicitly for a new GIS run.
When heading is omitted, north is only a diagnostic reference.
The unit tests now target the 74.6 m² plan, strict fixture containment
and walkable connections. SVG swings follow the same hinge as the PNG.

## Checking asymmetric fixtures

Face the fixture in a direct photo. Follow a continuous approach and the
reverse route to identify which end is beside the door, window or return wall.
Check the opposite sightline before using reflections. Record uncertainty if
the footage hides the feature. A floor plan establishes a footprint and
front direction but rarely identifies the open end of bespoke joinery.

In `mirasa.blueprint/1`, fixtures face local +Z. Looking at that front, local
+X is on the right. Set boolean `mirror_x` explicitly for asymmetric models
in the trace. It negates X about the model centre before
`yaw_deg` rotates the front in quarter turns. Omission retains the authored
model. Style (`premium`) and facing are independent of reflection.

* A wardrobe starts with the shelf on +X. When the photos support it, add
  `shelf_door` with the ID of a door touching the room and set `mirror_x`.
  Validation rejects a tied or farther end. The shelves are an open bay inside
  the cabinet's own width and depth, and nothing projects past its front. This
  tests which end is nearer,
  without assuming a universal maximum gap. An unanchored legacy wardrobe
  still needs a visual side check.
* For a rain shower, `drain_side` selects `left` or `right` (default) before
  any whole-fixture reflection. Check the drain, handset and glass separately.
* Regenerate the blueprint from the trace. Inspect the brown returns on the
  detailed SVG or compiled map. Compare both renderer captures to the same
  approach and reverse views. In a unit's own data (`mirasa.unit-blueprint/2`)
  every handed feature has an anchor and an evidence row, and gate H2 of
  `foundation/verify.py` compares them with the exported vertices.

### ZR3-1615 investigation, 2026-12-22

This settled which end the shelves are on, not their shape. Until 2026-12-23
the kit still built them as a shelf standing out past the cabinet. The video
shows a bay flush with the doors, and that is what the kit builds now.
"Return" below means that end. See
[the session log](../session-logs/2026-12-23-shelf-loggia-sides.md).

The earlier hard-coded bedroom in `532cab3` used
`side = 1 if master else -1` for the fronts, handles, rectangular shelves,
vases and collision box. Both wardrobes already turned 180°. The blueprint
compiler in `ab2a8de` introduced quarter-round shelves and removed that
multiplier, fixing the return at local +X for both styles. At 180° this maps
to world −X. The error was present before the CH15 trace in merge `d6182cc`
and persisted through the 1615 rename in `cc04c12`. The old footprint check
accepted either end because the cabinet centre and dimensions never changed.

| Direct evidence and walkthrough time | Result facing the fixture |
| --- | --- |
| Bedroom 2 wardrobe, room and bed photos, 98–100, 139–146 and 156–161 s | Left end at the living room door (world +X), away from the desk. Set `mirror_x: true` and `shelf_door: living_bed2`. The return centre moves from X −4.227 to −2.869 m. |
| Master bedroom, bed and living room photos, 35–42 and 60–67 s | Right end (world −X) at the entry alcove beside the ensuite jamb, visible from the living room. Keep `mirror_x: false` and `shelf_door: living_master`. X stays 3.336 m. The alcove view shows this same return. |
| Both bedroom pairs | Headboards are on opposite outer walls with the desks between them and the wardrobes. The three modelled vases are illustrative. The footage also shows hats and different ornaments. |
| Both kitchen directions, 0–16 s, entry console and living room photos | Fridge with controls on the right door, then sink, hob and loggia from the entry. Console beside the shared WC, sofa opposite TV and dining beside the Master entrance. |
| Ensuite photos and 67–92 s, shared WC at 169–175 s | Ensuite basin ahead, WC to its right, shower in the return. The handset stays right while the drain moves to the photographed left. The shared WC has shower, toilet and basin from left to right. The video provides the shared WC evidence. |

These checks establish relative placement. Exact distances, concealed hardware
and decoration remain estimates.

## Quick start

```bash
PY=python   # the environment of foundation/README.md

$PY pipeline/extract.py \
  --media  "<folder with the video and photos>" \
  --out    "$WORK" \
  --colmap "$SPARSE" \
  --listing data/zr3.trace.json --offline
```

Set `WORK` to a private output directory and `SPARSE` to the COLMAP model folder.
Every input except `--media` and `--out` is optional. Without `--colmap` the
transitions come from the video alone. Without `--lat/--lng` the
exterior block is marked `unavailable`. With `--offline` the network is never
touched.

Outputs in the work directory:

| File | Content |
| --- | --- |
| `spatial_evidence.json` | Everything below in one document (`mirasa.spatial_evidence/1`) |
| `colmap_evidence.png` | One top-down panel per cluster, plus a timeline of events |
| `doorway_strips/strip_NN_tSSS.Ss_<kind>_e<ids>.jpg` | Six frames at 2 fps around each transition |
| `hero_frames/hero_NN_tSSS.Ss.jpg` | The sharpest frame of each segment between transitions |
| `vlm_blueprint_prompt.md` | The evidence, the rules and the schema contract, ready for a vision model |

Requirements: Python 3 with numpy and Pillow, and `ffmpeg`/`ffprobe` on the
path. Nothing else. There is no dependency on OpenCV, SciPy, pycolmap or
requests.

## Modules

| Module | Role | Runs alone as |
| --- | --- | --- |
| `pipeline/colmap_plan.py` | Parse COLMAP binaries, level each sub-model, project top-down, detect turns | `colmap_plan.py <sparse_dir> --out <dir> [--frame-fps F] [--video-duration S]` |
| `pipeline/doorway_clips.py` | Cut dense strips at transitions, visual fallback, hero frames, photo catalogue | `doorway_clips.py --video V --out <dir> [--events colmap_evidence.json] [--max-strips N]` |
| `pipeline/gis_exterior.py` | Fetch OSM footprints, compute the view corridor | `gis_exterior.py --lat --lng --floor [--heading --radius --cache --offline --out]` |
| `pipeline/blueprint.py` | Validate a blueprint, render PNG and SVG | `blueprint.py <bp.json> <out.png> [out.svg]` or `blueprint.py <bp.json> <out.svg>` |
| `pipeline/extract.py` | Orchestrate the above and write the prompt | see Quick start; also `--radius --frame-fps --max-strips --cache --offline` |

## What is measured, and how

### COLMAP evidence (`colmap_plan.py`)

**Parsing.** `cameras.bin`, `images.bin` and `points3D.bin` are read with
`struct`, following the public COLMAP binary layout. A directory holding
`0..N` is treated as several sub-models. The `rigs.bin` and `frames.bin` files
that COLMAP 4.x adds are ignored. `write_model` writes the same format and is
used only to build test fixtures.

**Clusters.** Each sub-model becomes one cluster. Clusters are numbered
`c1..cN` in the order they occur in the video, not in COLMAP's order.

**Gravity.** A phone held by a walking person keeps its horizontal image axis
level even when it is pitched down. So the up direction is taken as the
direction most nearly perpendicular to every camera's right vector (the
smallest eigenvector of their scatter matrix), with rolled frames
down-weighted over a few rounds. The median camera up vector supplies the sign
and is the fallback when the cameras barely rotate. This was checked against
door and window edges on real frames: the simpler mean-up estimate was 9 to
34° off on this video, because the camera is pitched down 11 to 34° for most of it.

**Top-down projection.** After leveling, points between 15% and 90% of the
cluster's height range (the mid-wall band, away from floor and ceiling
clutter) are projected to XZ and rotated to the dominant wall direction.
Heading is `atan2(fx, -fz)`: 0 looks along −Z and positive is a turn to the
right. The panels draw +X right and +Z down, which is not mirrored.

**Quality label.** Registration rate says little about geometry. Each cluster
is labelled from its own conditioning:

| Label | Meaning | What may be used |
| --- | --- | --- |
| `measured` | Enough parallax, walls seen on most sides, few failed poses | Footprint ratio, wall axes, turns, timestamps |
| `weak` | Poses exist but geometry is one-sided, collapsed or jumpy | Turns and timestamps only |
| `rotation_only` | The camera pivoted without moving | Turns and timestamps only |

`estimated_footprint_ratio` is null unless the label is `measured`, and
`geometry_note` gives the reason in words. The inputs to the label are in the
JSON: `median_triangulation_deg`, `parallax_ratio`, `pose_inlier_share`,
`wall_coverage_share` (share of 12 compass sectors with wall points) and
`path_jump_share`.

**Units.** COLMAP units are arbitrary and differ between clusters. Only
ratios, angles and times are measured. Nothing here is in metres.

**Events.** Three kinds, sharing one numbering across the JSON, the PNG, the
strips and the prompt:

- `yaw_turn`: the heading swings at least 45° within 4 s. The series is split
  into swings at reversals and pauses (under 4°/s), so two turns separated by
  a pause stay two events, and a long slow pan is reported once, as its
  sharpest window, with the whole swing in `swing_deg`.
- `submodel_boundary` and `tracking_gap`: COLMAP lost track between two
  clusters, or inside one. These carry the unregistered frame range.
- `bottleneck`: the wall points narrow to 8 to 30% of the cluster width where
  the path passes. These are always `confidence: "low"`.

**Frame times.** `t = (frame − 0.5) / fps`. The extraction rate is read from
`--frame-fps`, or inferred as frame count over video duration when the frames
directory named in COLMAP's `project.ini` still exists. On ZR3-1615 that gives
274 frames / 182.70 s = 1.4997 fps, and the formula was checked against the
video at seven frames across its length.

### Doorway strips (`doorway_clips.py`)

Each strip is six frames at 2 fps (2.5 s) in one horizontal image, with the
timestamp on every frame and a coloured outline on the frames inside the
event. Frames are cut with one `ffmpeg` seek each.

When events exceed the budget (32 by default), tracking breaks are kept first,
then bottlenecks, then turns by size. Only tracking breaks longer than one
strip get several strips. Strips that overlap by 60% or more are merged, and
the events a strip covers are listed in its file name and in the JSON.
`events_without_strip` lists anything dropped.

**Fallback without COLMAP.** The video is scanned at 8 fps. Phase correlation
between consecutive frames gives the horizontal pan, which is summed and fed
to the same swing detector (0.9 frame widths is treated as 45°). A second
detector flags moments where the scene before and after differs sharply. On
ZR3-1615 the fallback agreed with COLMAP on the direction of 15 of 16 turns
and covered every tracking break, but it under-reads turn size by about a
third. Its angles are estimates, and the JSON says so.

**Hero frames.** Between consecutive transitions, the frame with the highest
Laplacian variance is saved. **Photo catalogue.** Each still is listed with
its size, orientation, sharpness and, where present, EXIF time and camera.

### Exterior (`gis_exterior.py`)

Building footprints within the radius are fetched from the OpenStreetMap
Overpass API and converted to local metres with the unit at the origin and
−Z along `--heading` (the direction the balcony faces, as a compass bearing).

Rays are cast every 0.5° across the front 180°. A building blocks a ray when
its roof is above the eye line dipped 10°. Eye height is
`floor × 3.0 + 1.5` m. Building height comes from `height`, then
`building:levels × 3.0`, then a low-rise default for building types that are
low wherever they appear (house, garage, shed and similar). A building with
none of these is treated as blocking and flagged in `warnings`.

`exterior.view_corridor` has the fields the blueprint schema expects
(`clear_center_half_angle_deg`, `flanking_wing_offset_x_m`,
`nearest_center_blocker_m`, `courtyard_drop_m`, `nearby_buildings[]`) plus the
per-side flank offsets, the ray profile, the home building if the coordinate
falls inside one, and a `heading_scan` that repeats the summary for eight
compass bearings. The scan is there to catch a wrong heading.

**Fetching.** Four public mirrors are tried in order, each up to twice, with a
25 s timeout per request and a 75 s budget overall. HTTP 429/502/503/504 and
timeouts are retried. A reply that is not Overpass JSON is rejected, since
two mirrors returned HTML error pages with status 200 during development.
Results are cached as
`osm_buildings_<lat>_<lng>_r<radius>.json` under `MIRASA_PIPELINE_CACHE`,
else `/Volumes/AtumRelease57/mirasa-work/pipeline-cache/`, else
`~/.cache/mirasa-pipeline`. When nothing can be fetched and nothing is cached,
the block comes back as `status: "unavailable"` with the errors listed, and
the rest of the pipeline carries on.

The request carries only the coordinate, the radius and a generic user agent.

### Blueprint (`blueprint.py`)

`validate_blueprint` and `render_blueprint_png` are unchanged, and the
two-argument command still writes a PNG byte-identical to the committed
`docs/zr3_1615_blueprint.png`. The addition is
`render_blueprint_svg(bp, out_svg=None, compact=False)`: 100 units per metre,
`data-room-id` and `data-opening-id` on every element, the origin in
`data-origin-x/z`, and a `compact` variant without labels for a minimap.

## Verification

Run on 2026-12-21, on branch `t3/build-spatial-evidence-pipeline`.

### Unit tests

```bash
python -B \
  -W error::ResourceWarning -m unittest discover -s tests
```

74 tests pass in about 3 s. They need no network and no sample media: COLMAP
models are written in binary by the tests, OSM replies are served by a fake
opener, and the ffmpeg tests generate their own clip (and skip when ffmpeg is
missing). They cover the parser round trip, gravity under tilt and roll,
turn detection including the ±180° wraparound, the quality labels, mirror
failover and caching, blueprint validation failures, PNG and SVG rendering,
the confirmed ZR3-1615 blueprint, and the orchestrator end to end offline.

### Real run: ZR3-1615 walkthrough

Inputs: `Video ZR3-1615.mp4` (182.7 s, 480×848, 30 fps), 12 stills, the
existing sparse models in `/Volumes/AtumRelease57/mirasa-work/track-a/sparse`,
and `--lat 20.9949 --lng 105.9445 --floor 16 --heading 0`. The run takes
about 20 s. Output is in
`/Volumes/AtumRelease57/mirasa-work/pipeline-test/zr3-1613/`.

| Check | Result |
| --- | --- |
| Frames registered | 250 of 274 (91.2%), 6 clusters |
| Clusters by quality | 2 measured, 4 weak, 0 rotation-only |
| Events | 29: 16 yaw turns, 5 sub-model boundaries, 2 tracking gaps, 6 bottlenecks |
| Doorway strips | 30, every event covered |
| Hero frames | 12 |
| Exterior | 38 buildings, fetched live from the fourth mirror after the first three failed |

| Cluster | Sub-model | Frames | Time (s) | Quality | Footprint ratio | Gravity tilt |
| --- | --- | --- | --- | --- | --- | --- |
| c1 | 4 | 1–43 | 0.3–28.3 | weak | withheld | 35.7° |
| c2 | 1 | 53–94 | 35.0–62.4 | weak | withheld | 14.1° |
| c3 | 2 | 95–140 | 63.0–93.0 | measured | 1.39 | 18.3° |
| c4 | 0 | 143–231 | 95.0–153.7 | measured | 1.32 | 15.1° |
| c5 | 5 | 233–249 | 155.0–165.7 | weak | withheld | 12.1° |
| c6 | 3 | 250–270 | 166.4–179.7 | weak | withheld | 11.1° |

Unregistered frames: 44–52, 124–126, 141–142, 197–201, 232, 271–274.

`colmap_evidence.png` and five strips were opened and checked by eye:

| Strip | What it shows |
| --- | --- |
| `strip_17_t092.3s_submodel_boundary_e16.jpg` | Walking out of the WC through its door into the dining area |
| `strip_05_t030.4s_submodel_boundary_e4.jpg` | Leaving the louvered loggia |
| `strip_29_t164.8s_submodel_boundary_e28.jpg` | A fast swing from the kitchen and fridge to the entry door |
| `strip_21_t129.6s_tracking_gap_e20.jpg` | A pan on the balcony from open ground to the flanking tower |
| `strip_08_t061.4s_submodel_boundary_e6.jpg` | A pan inside a bedroom, from bed to wardrobe to door |

So tracking breaks do coincide with fast camera swings, and the strips do
show them frame by frame. Some are real doorway crossings (17, 5) and some
are pans inside one room (8, 21). The prompt therefore presents every event
as a candidate that the model must confirm from the strip.

## Findings on ZR3-1615 that the next engineer should know

1. **Registration rate overstates geometry quality.** 91% of frames
   registered, but only two of six sub-models are conditioned well enough to
   measure a footprint ratio. Sub-models 4 and 1 are largely one-sided or
   collapsed, and several contain failed poses far from the rest. Rotations,
   timestamps and turn events are still usable in all six. Even in the two
   measured clusters the camera path shows some jumps, and the two ratios have
   not been checked against a ground-truth plan, because none exists for this
   unit.

2. **The supplied coordinate and heading do not match the locked blueprint.**
   20.9949, 105.9445 is not inside any mapped building. The nearest is
   "Masteri Waterfront H1", 18 m away, and nothing named Zurich is mapped
   within 250 m. At heading 0 the view axis is blocked at 19 m. The heading
   scan finds an open view only towards the south: 65° clear at 180°, with
   the first building 169 m away. That is close to the locked blueprint's
   "more than 165 m" but with a different heading and a wider corridor than
   its ±32°. Either the coordinate, the heading, or both are wrong, or the
   tower is not yet mapped. Until that is settled, the exterior numbers for
   this unit are a check on the method, not facts about the apartment.

3. **Public Overpass mirrors are unreliable.** Two of the three originally
   listed returned errors or HTML throughout the session. The cache is what
   makes repeat runs dependable.

## Limitations and deferred work

- No metric scale. A known dimension (a door width, a tile size) or a
  blueprint room with a trusted size is needed to turn ratios into metres.
- Clusters are not registered to each other. Each panel has its own
  orientation, so the relative placement of rooms still comes from the strips.
- A turn inside a room and a turn through a doorway look the same in the pose
  data. Bottleneck detection is too weak to separate them and is marked low
  confidence.
- The quality thresholds were tuned on one video.
- The visual fallback under-reads turn size and has been compared with COLMAP
  on one video only.
- OSM heights are often missing. Unknown heights are assumed to block, which
  errs towards a narrower corridor.
- Not built, because nothing needs it yet: running COLMAP itself, dense
  reconstruction, automatic scale recovery, cross-cluster alignment, and
  calling a vision model. Stage 1 stops at the prompt.

## Licences

All code here is original. numpy is BSD-3-Clause and Pillow is MIT-CMU.
`ffmpeg` is called as an external program and is not linked or redistributed.
COLMAP is not a dependency: only its documented file format is read.
OpenStreetMap data is ODbL 1.0, and the attribution string
"Building footprints (c) OpenStreetMap contributors, ODbL 1.0" is written into
every exterior block and must stay with any product that shows the footprints.
No AGPL, GPL or non-commercial component is used.

## Session log

### 2026-12-21: Stage 1 pipeline built

- Branch `t3/build-spatial-evidence-pipeline`, based on `6a13674`. Committed
  locally only. Not pushed, no pull request.
- Added `pipeline/colmap_plan.py`, `pipeline/doorway_clips.py`,
  `pipeline/gis_exterior.py`, `pipeline/extract.py`,
  `tests/test_blueprint_pipeline.py`, `pipeline/.gitignore` and this document.
  Extended `pipeline/blueprint.py` with SVG export and an optional third
  command-line argument. The player, `web/` and `data/` were not touched.
- Decisions: gravity from camera right vectors instead of mean up (checked by
  eye on real frames); footprint ratio withheld unless a cluster passes
  conditioning checks; events numbered once and shared by every output;
  unknown building heights treated as blocking; a fourth Overpass mirror
  (`overpass.openstreetmap.fr`) added after two of the first three failed.
- Checks: 74 unit tests pass. The locked blueprint validates and its PNG is
  byte-identical to the committed one. The real run above completed with live
  GIS data, and the evidence image and five strips were inspected.
- Outside the repository: the run output in
  `/Volumes/AtumRelease57/mirasa-work/pipeline-test/zr3-1613/` and one cached
  OSM reply in `/Volumes/AtumRelease57/mirasa-work/pipeline-cache/`. Both can
  be regenerated with the command in Quick start.
- Next step: confirm the unit's true coordinate and balcony heading (finding
  2), then feed `vlm_blueprint_prompt.md` with the strips to a vision model
  and validate the result with `blueprint.py`.
