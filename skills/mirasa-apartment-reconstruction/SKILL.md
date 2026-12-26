---
name: mirasa-apartment-reconstruction
description: Rebuild a real apartment as a walkable 3D tour from its photos, walkthrough video and floor plan, or rebuild an existing unit under units/. Use when somebody hands over apartment media, names a listing to reconstruct, asks to correct a layout, a mirrored fixture or a finish in a tour, or asks to compile, bake, export or verify a unit.
---

# Rebuild an apartment

You turn evidence about one home into **four data files** in `units/<id>/`. The engine in `foundation/` turns them
into a tour and checks the result. What describes this home is data, never code.

Run every command from the repository root. Paths below are relative to it. References are relative to this file. If
your tool has no skill support, read this file by its path, `skills/mirasa-apartment-reconstruction/SKILL.md`, and
follow it as it stands. First-time setup is in `foundation/README.md`.

## Hard rules

1. **Never upload private media, and never send the exact unit number to a search engine.** Search for the building
   and the development only.
2. **Never infer a stack from the unit's digits.** Match the sheet to the footage.
3. **Never write Python, GDScript or shader code for one unit.** For one odd object use `assembly`. When the kit lacks a
   shape that other homes have too, extend the archetype in Atum World's `tools/interior` for all of them, with a test,
   and take it over with `foundation/atum/sync.py` (see "Shared with other projects" in `foundation/README.md`).
4. **Never label a plan `verified`** without a recorded source, sheet, crop and the checks of Phase 1.
5. **Never use a render as a photo or as a video poster.**
6. **A failed gate is fixed in the data or reported. It is never bypassed.** Do not loosen a limit, edit evidence to
   fit, or leave the gate out of the report.

## Choose a mode

| Mode | When | What you do |
|---|---|---|
| New unit | There is no `units/<id>/` | All five phases |
| Replay | `units/<id>/` exists and nothing in it is in question | Validate, then Phases 4 and 5. Leave the data unchanged. Never run `new_unit.py` or sample the palette again |
| Correction | Somebody reports a wrong side, size or finish | Phase 2 for that feature, change its data and its evidence row, then Phases 4 and 5 |

A synthetic unit (no real home) is always a replay. It has no photos, no poster and is never published.

## What to read

| File | Read it |
|---|---|
| [references/evidence-rules.md](references/evidence-rules.md) | before Phase 2, and whenever you doubt a side |
| [references/trace.md](references/trace.md) | before you trace the plan in Phase 2 |
| [references/schema.md](references/schema.md) | before writing any of the four files |
| [references/kit-catalog.md](references/kit-catalog.md) | to choose archetypes, styles, parameters and anchors |
| [references/pitfalls.md](references/pitfalls.md) | when something looks wrong, and once before Phase 4 |
| [references/owner-request.vi.md](references/owner-request.vi.md) | to ask the owner for what is missing |
| [templates/report.md](templates/report.md) | for the hand-off |

In the commands, `$MEDIA` is the owner's private folder. Keep `$CLEAN`, `$WORK`, `$REVIEW` and `$BUILD` outside the
repository. Set `$TEMPLATE` to the pinned Godot Web template.

## Phase 1: intake and plan research

1. `python pipeline/intake.py "$MEDIA" --listing listing.json` lists the files and says which fields are missing.
   Omit `--listing listing.json` here and in Phase 2 if you have no listing file.
2. Ask the owner **once** for everything that is missing, with `owner-request.vi.md`. Go on with what exists.
3. Look for a floor plan by building and development. Remove the unit, the floor, names and the exact address from the
   query that `intake.py` proposes. Prefer the developer's own sheet.
4. Test the sheet against the media: floor range, stack, orientation, service balcony, entrance, bathroom plumbing.
   Settle any mismatch with the owner before you write `identity_confirmed: true`.
5. Record source, sheet, crop, scale reference and assumptions under `evidence`. Without a credible plan, write
   `plan.status: "estimated"` and plan the owner's review of the 2D layout in Phase 4.
6. If owner, video and sheet contradict each other, stop confirmation and publication. Go on inspecting locally.
   Missing evidence is not a contradiction.

## Phase 2: walkthrough and trace

1. `python pipeline/extract.py --media "$MEDIA" --listing listing.json --out "$WORK"`. Add `--colmap <sparse>` when a
   reconstruction exists and `--offline` to repeat a run. Pass coordinates and a heading only after the building is
   confirmed. It uses the longest clip, so look at the other clips yourself.
2. `python pipeline/doorway_clips.py --video "$MEDIA/<video>" --out "$WORK/walk" --every 1` lays the whole walk out,
   one frame a second. Read every sheet in order. A turn of the camera is not a doorway, and one tracking cluster can
   span rooms. Confirm each transition in its strip. The detected strips miss slow doorways: cut your own with
   `--range 12-15`.
3. Follow the **reverse route** and check each room from the opposite doorway.
4. **Mark every mirror before you count doors.** A mirror shows the way you came, not another opening.
5. Fill the handedness table: for each handed fixture, which end is beside which door, window or wall. Find two
   independent sources where you can. Write down doubt instead of a guess.
6. For each bathroom, note the order of fixtures from the door, and the drain, handset and glass door separately.
   For each fixture, also note its **shape** from the closest photo or frame: what stands proud of what, open and closed
   parts, the number of doors, drawers and upper doors, round or square corners, where the handles sit. A right hand on
   a wrong shape is still wrong.
7. Mark a palette region and a neutral reference on a photo for each main finish.
8. Choose sources for the view outside, **one row for every exterior opening**, loggia and bathroom windows included:
   a still from the rail, the seconds of a pan, or the seconds in which the phone moved past louvres. List what must be
   hidden. An opening that nobody filmed is listed as such. **Any photo that shows a window shows a view**, even a
   small one behind a sofa: write down whether buildings stand close, a city lies below or the land is open. A photo
   over a rail also shows the ground: note each court, pitch, garden, road, pool, wood and row of houses, and where it lies,
   and which neighbours show a pitched or folded roof.
9. Trace rooms, openings and fixtures on the straightened plan, in pixels, into a copy of `templates/trace.json` as
   `trace.md` explains. Without a plan, build an estimated trace from measured references. Never invent a source or a
   route.

## Phase 3: write the data

1. `python foundation/tools/new_unit.py <unit-id>` makes a valid one-room draft from `templates/unit/` and refuses to
   touch an existing unit. Use an opaque public ID. Keep the apartment number and local paths out of that ID,
   both titles, the scan name and all labels. Check those fields again after converting a private trace.
2. `python pipeline/unit_trace.py "$WORK/trace.json" units/<id>/blueprint.json` converts the trace, checks it, and
   lists each side that still has no proof. Choose archetypes and styles from the catalog. Set `mirror_x`, `anchors`
   and the hands of openings one by one. Add the visible decor and the listed views: every room, every mirror, one
   from the place of each owner photo, one within 1.5 m of something that can be picked up, and first the one a
   visitor should meet, with free floor and an open door ahead.
3. The draft palette starts empty. Add the roles and sample marks from Phase 2 to `palette.json` using the example in
   `references/schema.md`. Define any custom roles before converting a trace that uses them.
   `python -m foundation.materials.palette sample --palette units/<id>/palette.json --photos "$MEDIA" --sheet "$WORK/palette.jpg"`
   measures the marked regions. Open the sheet: is each red outline on the finish, each blue one on a white in the same
   light? Correct a wrong colour by hand and set `sample.reviewed`. Expect glossy floors and dark wood to come out too
   pale. Phase 4 settles them.
4. Write `photos.json` and `exterior.json`. Look at every public picture in full for people, plates, screens and
   documents. Then clean copies into a separate folder:
   `node ops/mirasa-ops/bin/mirasa-ops.mjs sanitize "$MEDIA" "$CLEAN"`. It reads one flat folder. Use the resulting
   `.jpg` filenames for `photos.json`. Keep the original filenames for palette samples and exterior sources. Then
   `python foundation/tools/gallery.py units/<id> "$CLEAN"` brings each gallery photo within the size budget. For a
   view without good footage, measure the neighbours, and what lies on the ground between them, with
   `python -m foundation.exterior.nearby`. Give each tower its true distance, also one far away. For a
   photographed view, find the cameras with `foundation/exterior/align.py` and follow the review, both explained in
   `foundation/exterior/README.md`.
5. `python foundation/verify.py --unit units/<id> --static` checks the data, the plan and the hands in seconds. Run it
   again after every change to the data. A bake refuses to start while it fails.

Do all of this **before** compiling. Files are named by their content, so a changed byte means a new build.

## Phase 4: build, look, correct

1. `python foundation/compile.py --unit units/<id> --out "$BUILD" --media "$CLEAN" --draft`, then
   `python foundation/acceptance/run.py "$BUILD" --only import,walk,actions`. Correct the data until both pass.
   Then `python foundation/verify.py --unit units/<id> --build "$BUILD" --no-run`: every S gate and the size of the
   scene in G3 already count on a draft. Its L2 and G4 do not, and L5 waits for the bake.
   Omit `--media "$CLEAN"` for synthetic units. For a reviewed panorama add `--exterior-pixels "$REVIEW/exterior.png"`
   to both compiles. Sanitising the gallery changes source digests and can otherwise trigger an illustrated fallback.
2. Open `$BUILD/plan-review.png`. Compare each bathroom and every marked hand with the footage, from the way in and
   from the way back.
3. Compile again with `--bake` instead of `--draft`. This takes minutes and more than a gigabyte of memory: run
   nothing beside it.
4. Do steps 1 to 3 of Phase 5: poster, export, and the full gate, which makes the pictures. Then open **every** sheet in
   `$BUILD/compare/`. For each owner photo, list what differs in layout, hand, finish and light. Then take the
   fixtures one at a time against your notes from Phase 2, and the exterior openings one at a time against the footage.
   When the kit has no style or parameter for a shape, extend the archetype in Atum World's `tools/interior`, as hard rule 3 says.
   For a fair comparison stand where the camera stood. Mark some eight known corners in each owner photo and let
   `python -m foundation.tools.camera` find its place, explained in `foundation/tools/README.md`. It writes the file for
   the player's `--poses`, names furniture that does not fit the photo, and measures heights and depths. Do this on the
   draft, **before the first bake**. Most faults of place, shape and print show there. Then
   `python foundation/tools/look.py` reads the photos' exposure and white balance off the same pairs into `tour.look`.
   Set `tour.sun.north_deg` when the outlook or the plan tells where north is, or sun falls on beds it never reaches.
5. **Match the finishes.** For each main finish that a photo and a view both show, mark the same places in
   `$BUILD/web-shots/desktop-<view>.png`, in a file like `{"floor.main": {"picture": "web-shots/desktop-living.png",
   "polygon": [...], "neutral": [...]}}`. `python -m foundation.materials.palette match --palette
   units/<id>/palette.json --photos "$MEDIA" --build "$BUILD" --marks <marks.json> --sheet "$WORK/match.jpg"` proposes
   the colours that close the gap. Use fractions of each upright picture for both polygons. Look at the sheet, then
   add `--write` once for the roles you accept. It replaces even reviewed colours listed in the marks file. Rebuild
   before matching again. For hand edits, set `sample.reviewed` to true.
6. Correct everything in one go, then repeat steps 3 and 4 in the same `$BUILD`. Two rounds are normal: one for the
   layout, one for colours and views. Put what remains into the report.
7. If the plan is estimated, send the owner the compiled 2D plan in the conversation they authorised. Hold publication
   until they answer. Their answer alone does not make the plan `verified`.

## Phase 5: export, verify, hand off

1. For a real listing, cut the poster and the share image from a gallery photo or a real frame:
   `python foundation/tools/poster.py "$BUILD" --photo "$CLEAN/<photo>.jpg"` or
   `python foundation/tools/poster.py "$BUILD" --video "$CLEAN/video/walkthrough-720p.mp4" --at 12` (seconds).
2. `python foundation/export_web.py "$BUILD" "$TEMPLATE" --profile both` writes the standalone player and the delivery
   export.
   If the listing shows the walkthrough, add the cleaned copy by hand, because the export does not know it:
   `mkdir -p "$BUILD/delivery/video" && cp "$CLEAN/video/walkthrough-720p.mp4" "$BUILD/delivery/video/"`. Watch it once
   in full first, as with the photos. Export again and it is gone.
3. `python foundation/verify.py --unit units/<id> --build "$BUILD"` runs the complete gate on those bytes: data,
   geometry, light, budgets, media, and the player itself in Godot and Chrome. Add `--previous <earlier build>` for the
   comparison. It succeeds only when every gate passed or gave a reason why it cannot apply. An interrupted run goes
   on where it stopped. The browser gates need `npm ci --prefix foundation` once, see `foundation/README.md`.
4. `python foundation/tools/still.py "$BUILD"` adds `delivery/tour-still.jpg`, the picture from inside the tour that the
   listing page opens with, labelled as 3D. Look at it. `--view` picks another view. Do this after the gate: the gate does
   not know the file, and exporting again removes it.
5. With Xcode and an iOS runtime, run `python foundation/acceptance/iphone.py "$BUILD"` separately to check the audio
   category and decoded clips. On a real iPhone, turn the silent switch on, tap inside the framed tour, listen to the
   room and walk. Mute, unmute and return from the background. Test on a real Android phone too if you can.
   What nobody tested stays "pending" in the report.
6. Fill in `templates/report.md` outside the repository, and hand it over with the sheets.
7. **Do not publish.** Publishing needs the owner's explicit instruction after they have seen the report.

## How long it takes

On a Mac mini with 8 GB, one heavy step at a time: static check 5 s, draft 30 s, bake 5 min, export 2 min, full gate
8 to 10 min. A build takes 0.5 to 0.7 GB of disk, the setup of `foundation/README.md` about as much again. A new home with two bedrooms
is roughly two rounds of the last three, plus the reading and tracing.

## Stop and ask

Go on with useful local work when something is missing: record the gap, mark the plan
estimated, and draw the view outside from what the photos show (`massing`, `land`). The generic one is only for a home whose
photos show nothing outside. **Pause the release and ask** when:

- owner, video and plan disagree about which home this is
- a handed feature that people will notice has no evidence and the footage contradicts itself
- the kit cannot express something important, and neither `assembly` nor a generic archetype or style can
- the same gate fails again after you corrected its cause: report it with the command that shows it
- a public picture shows a person, a plate, a document or a screen that you cannot remove
- there is no real picture for the poster: the tour can be previewed locally, not published
