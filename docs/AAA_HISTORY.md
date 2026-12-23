# History of the first player (`aaa/`)

`aaa/` held the first player, written for one home. It was removed on 2026-12-23, when `foundation/`, `units/` and the
reconstruction skill had taken over everything it did. This page keeps its revision notes, because they explain why
the engine does some things the way it does. **Its commands and file names no longer exist.** The last commit that has
them is `01ad73e`.

| Then | Now |
| --- | --- |
| `aaa/build.py`, `interior.py`, `mesh.py`, `surface.py` | `foundation/compile.py`, `foundation/kit/`, `foundation/mesh/`, `foundation/materials/` |
| `aaa/main.gd`, `unit_frame.gd` | `foundation/godot/tour.gd`, `foundation/godot/unit_frame.gd` |
| `aaa/city.py`, `exterior.py` | `foundation/exterior/` |
| `aaa/photos.py` | `--media` of `foundation/compile.py`, after `mirasa-ops sanitize` |
| `aaa/export_web.py` | `foundation/export_web.py` |
| `aaa/verify.py` | `foundation/verify.py` |
| `aaa/godot-web-test.mjs` | `foundation/acceptance/live.mjs`, `bridge.mjs` and `wire.mjs` |
| `aaa/web-test.mjs` | Nothing. It tested the Three.js viewer `web/index.html`, which nothing builds any more |
| `aaa/DATA.md` | `foundation/assets/README.md` for sources and licences, `units/<id>/README.md` for one home's evidence |

Plans and session logs from before that date keep the old paths on purpose.

The model is a visual interpretation of 12 listing photos and a 48-frame video timeline. Use the photos for furnishing and finish decisions. Neither the dimensions nor the building spacing are survey data. The owner confirmed 1615, matching the video and the CH15 floor plan. See [the asset register](../foundation/assets/README.md) for sources and licences.

## Revision 9 · checking fixture handedness

The [photo and history audit](BLUEPRINT_PIPELINE.md#checking-asymmetric-fixtures)
traces the Bedroom 2 regression to `ab2a8de`. The curved wardrobe replaced
the earlier room-dependent sign with a fixed local +X return. Both wardrobes
face 180°. The Bedroom 2 return belongs on the left facing the cabinet,
beside the entry. The Master return belongs on the right by the alcove.

1. Compare a direct front photo to doorway and reverse-route footage. Record
   the observed side separately from the finish and yaw. For a model facing
   +Z, `mirror_x: true` swaps left and right before yaw. Omission means false.
   For a wardrobe, add `shelf_door` to name the door nearest the open end.
   Keep an explicit boolean with this constraint. For a shower, check
   `drain_side` independently of glass and controls.
2. Regenerate from the trace. Check the brown shelf projections in the
   compiled map and detailed SVG. The legacy CLI PNG stays unchanged.
   The compiler reflects the complete assembly, including local solids and
   interaction points. It preserves positive mirror dimensions and reverses
   triangle winding while retaining the grid width used by the bake.
3. Build with `--bake` and the shared cache. Run the checks below, including
   `verify.py` with the same cache. Compare `wardrobe`, `bedroom`, `master`
   and `alcove_shelf` against the photos in both renderers. The bedroom
   preset looks at the bed. Use the wardrobe preset for the doorway sightline.

The local v9 replay in `$W/aaa-v9` passed the nine-room walk, five routes,
81 door sweep positions, 20 views per renderer, the two-room smoke build,
GDGS and both Chrome smoke suites. The verifier rejects v8 against the new
trace at the Bedroom 2 collider. The first Forward+ capture logged Metal
fence timeouts. The full repeat passed with the existing seven-texture
shutdown warning. Compatibility omits SSIL and SSR. Physical Safari remains
untested. The baked GLB has 43 images, 43,442,384 bytes and SHA-256
`a2bda4f3be75a602a0fec7aa7c80ef4fdd3d6beacb563fdcd832a18136c0ae0a`.
The private comparison sheets in `$W/aaa-v9/compare` show the source photo
and v8 above the new Forward+ and Compatibility views.

## Revision 7 · baked lighting and the original gallery

The [radiosity and materials upgrade](REALISM6.md) runs with the contextual HUD and the 12 original photographs. The baked GLB has 43 embedded images and 43,442,388 bytes. Its SHA-256 is `acc5649b2da49ca4bddac4cf04736128ef20ea7746370c4f47be6f6114e143b4`. The 18 camera presets include `living_dining`. Sunset and night bring the native capture count to 20.

With Godot 4.7.2's single-thread release template the scene package is 43,824,244 bytes and the WebAssembly runtime is 39,514,754 bytes before transfer compression. The gallery JPEGs are separate. The local browser test opens fresh touch and desktop contexts, logs navigation through six rendered frames, exercises held-key pause and resume, and checks the central brightness of rooms after balcony jumps and night lighting changes.

Generate textures with the current `surface.py` or pass `--cache "$W/fable6/pbr-cache"` to both the build and verifier. Older caches lack paint, canvas, lot and teak. The native build checks for GDGS beside the output directory first, then under the studio workspace's `tools/gdgs/addons` for nested builds. Web exports omit the plugin.

## Revision 8 · seam-safe bake, every mirror live, room tracking

These fixes live in the shared engine, so every blueprint inherits them. See [REALISM6](REALISM6.md#revision-8-seams-mirrors-and-room-tracking) for the causes.

* Bake seams. `foundation/habitat/bake.py` starts each vertex's rays up to 2 cm toward its own triangles, so rim vertices no longer start on the plane of an adjoining slab, pelmet, frame or baseboard. Rays that start inside a solid, or graze a face within 3 mm, are dropped and the average is renormalised instead of counting them as dark. A vertex with fewer than 70 % usable rays borrows light from its patch. Each patch rim keeps at least 72 % of the row beside it. Dark plaster seam vertices fell from 2,346 to 635, and the rest are hidden faces inside walls and slabs.
* Mirrors. The compiler emits a planar mirror for every `vanity_mirror` (wall slab) and `vanity` (round LED mirror, `oval: true`, made elliptical by the footprint scale). `main.gd` builds a layer-2 panel for each one, binds the single reflection `SubViewport` to the nearest on-screen mirror facing the eye (other rooms pay a 2.5 m penalty) and shows the others as a soft silver sheen. That is one extra render per frame at most, on Web too. Render targets are capped at 1024 px natively and 640 px on Web.
* Room tracking. The player maps each room to the first view whose eye lies inside it. When the body walks into another room, `view_index` changes and `syncTour` updates the HUD room. `--test` replays every walk route and checks this.
* HUD look input. `attachTour(command, spec, true)` advertises native look. `command("look", dx, dy)` applies a radian delta, using the same signs as a drag. `command("aim", x, y)` holds a stick at the arrow-key turn rates. Pause and focus loss clear it.
* QA views. `--capture DIR mirror_0 mirror_1 ...` adds an off-axis shot of each mirror from inside its room. These shots run only when named, so the 20-view manifest is unchanged.

Verification on 2026-12-22 used the studio Mac, Godot 4.7.2 and the build in `$W/aaa-v8`, with texture cache `$W/fable6/pbr-cache`. Before-and-after stills are in `$W/aaa-v8/compare` and the unchanged baseline in `$W/aaa-v8/before`.

| Check | Result |
| --- | --- |
| `--test` | 9 rooms, 5 walks, `failures []`, room tracking on every route |
| `--interactions` | `HABITAT_PASS`, 81 door sweep positions |
| Forward+ capture | 20 views, no errors |
| Mirror QA (Forward+ and Compatibility) | All four mirrors live: master vanity, ensuite, bedroom 2 vanity, common WC |
| Compatibility capture | 10 views + 4 mirror views, no errors |
| `--splat` | 433,411 splats |
| `web-test.mjs` | Mobile smoke passed |
| `verify.py` | Passed, including the synthetic two-room build without a bake |
| Python tests | 77 (`tests`) + 8 (`pipeline`) passed |
| GLB | 43,442,388 bytes, 43 images, SHA-256 `360b3d496570dc1a2db7b84e2e9b213858328349aa12b612a627a92a872ca805` |

The new Web export and physical iPhone Safari were not tested here. The HUD side of `look` is in Astra's parallel change. The known shutdown warning about seven leaked texture RIDs remains.

## Reproduce on the studio Mac

From the repository root, use the existing venv, local Wanderlust assets and Godot 4.7.2 on PATH. The previous build stays in `aaa`. Use a separate output directory per apartment. On a fresh machine the baked build uses Python 3.12, Pillow 13.0.0, NumPy 2.5.5 and embreex 4.4.0.post1. See DATA.md for the remaining local dependencies.

```sh
set -e
W=/Volumes/AtumRelease57/mirasa-work
A="$W/aaa-v7"
P="$A/MirasaAAA"
PY="$W/light-env/bin/python"
BP=data/blueprints/zr3-1615.blueprint.json
"$PY" -B aaa/surface.py --out "$A"
"$PY" -B aaa/build.py --bake --blueprint "$BP" --out "$A"
godot --headless --path "$P" --import >"$A/import.log" 2>&1
godot --headless --path "$P" -- --test >"$A/walk.log" 2>&1
godot --path "$P" -- --interactions >"$A/actions.log" 2>&1
godot --path "$P" -- --capture "$A/shots" >"$A/capture.log" 2>&1
godot --path "$P" -- --splat >"$A/splat.log" 2>&1
mkdir -p "$A/web/splat"
cp "$W/track-a/out/zr3_1615_browser.html" "$A/web/splat/"
"$PY" -B aaa/photos.py "$A" --manifest data/zr3-1615.photos.json --media samples/nt-cho-thue-2026/*
TMPDIR="$A" node aaa/web-test.mjs "$A" >"$A/web.log" 2>&1
"$PY" -B aaa/verify.py --out "$A" --blueprint "$BP"
```

For partial rendering, append space-separated camera IDs after the capture directory. Use another output directory and log for partial runs. The complete verification expects the full manifest and optional Track A inputs mounted at the paths in DATA.md. Run the tests sequentially on the 8 GiB M2.

WASD moves with Stride inertia. Drag to look. Keys 1–6 select the living room, balcony, kitchen, master bedroom, ensuite and bedroom 2. E toggles lights, C draws the curtains, L cycles daylight and Tab mounts or dismisses the local GDGS reconstruction. Look down near the rail to lean the camera while collision keeps the body on the balcony. Keys 1–6 and E/C/L also work in the web preview. Mobile uses the left thumb pad, scene drag and the room menu.

## Architecture and handoff

* `mesh.py` batches indexed metre-space patches by material and assembly. It writes glTF 2.0 with embedded images, UVs, normals, surface occlusion and repeated floor meshes. `surface.py` synthesizes 1024 px base colour, normal and packed occlusion/roughness/metalness maps from pinned scans and procedural relief.
* `build.py` uses the existing pipeline validator and plan renderer. Pass a fresh output directory explicitly. The default output is a legacy build path. Supply `--cache <existing pbr-cache>` to reuse generated textures in another directory. `web/blueprint.png` crops the padded drawing to the apartment plus a border. If the pipeline drawing projection changes, update `plan()` and check the marker against the grid.
* `interior.py` flattens each room's non-overlapping rectangles, preserving its ID and floor elevation. It partitions collinear edges at rectangle endpoints and opening jambs. Spans shared by two rectangles of the same room disappear. Remaining spans generate a single wall collider and the visible wall with separate finishes per face. Door leaves, jambs, louvres, fixed glass and rails have their own solids. The exterior entry is closed. Interior doors stand open. Arches are full-height.
* The optional presentation fields are additive. A room can specify `tile` (stone or slate). A door can specify `hinge` (−1 or 1 along the wall) and `glazed`. Fixtures use the blueprint's world X/Z `pos` and `size`. `yaw_deg` turns the +Z-facing model in quarter turns. `premium` selects the upholstered bed, sliding wardrobe or matching vanity. Every `vanity_mirror` and `vanity` emits a planar mirror (`pos`, `width`, `height`, `yaw`, `room`, optional `oval`); the legacy `live_mirror` flag is no longer needed. The current catalog is in `fixture()`. New model types need a catalog entry.
* `tour.views` contains ordered [ID, eye XYZ, target XYZ, vertical FOV degrees] records. The first receives sunset and night variations. Without views, the compiler picks free room positions. `tour.walks` contains polylines of X/Z points for the direct-path tests. Optional `tour.splat` selects the Track A basename, and `tour.title` labels the viewers.
* The view outside is no longer modelled from the four `exterior.view_corridor` parameters. See `units/<id>/exterior.json` and `foundation/exterior/README.md`.
* Both players use the same `unit_frame.json` with bounds, rectangles, cut openings, colliders, views, probes and lights. Both load identical GLB bytes under the existing names `MirasaAAA/zurich.bin` and `web/zurich.glb`. Godot bakes VoxelGI and uses the compiled probe boxes. Three.js uses simpler lighting and environment reflections. Serve the staged web directory with JavaScript module MIME types over HTTP. Map, stills and the scan link use optional local files. The map tracks body position and yaw independently of the rail lean.

## 2026-12-21 blueprint rebuild

All original fields at 4145f2f were retained. The entry, kitchen, loggia and L-shaped bedroom follow the approved plan. Photo-based adjustments included the curved walnut shelves, louvred utility area, dark common bathroom, open sightline through both master doors and a clearer distant horizon. The extra camera presets show the galley looking west, the shelf from inside the bedroom and the balcony view at eye level.

The headless walk covered all nine rooms at 5 cm resolution with an 18.4 cm radius. Direct walks at 2.5 cm or finer crossed both master doors, the foyer to common WC door and the internal master rectangle join. A separate temporary two-room build with a rotated L join, different origin and ceiling, one fixture and no tour or district passed a second Godot walk. Verification checks GLB structure, normals, embedded images, room and fixture agreement, tower elevations, corridor clearance, logs and 19 inspected 1280 × 720 Metal Forward+ captures. The final GLB contains 21,475,552 bytes and 32 embedded images. SHA-256 is `fcaa153a60b63d32ebee3a86444b8781f677b60026b59b79a39e108c713bf546`.

The 390 × 844 Chrome test uses Playwright request routing over plain HTTP against staged files, rejects external requests and checks the map marker, changing direction, controls, gallery and presence of the scan link. The native GDGS test loaded 433,411 splats. Physical iPhone Safari performance and owner acceptance remain unverified. No deployment was performed.

The native capture logs a seven-texture RID warning at shutdown. It also reproduces on an idle exit with probes and persists when disabling VoxelGI, SSIL, SSR or probe shadows individually. Review narrowed it further: the warning disappears with no reflection probes, stays at seven textures with one probe or six, and survives freeing the probes, clearing the sky, releasing the cameras or quitting without teardown. It is the engine's reflection atlas rather than a resource this project holds, so the renderer keeps its probes and the warning stays. GDGS reports an eight-light relighting limit. The result still reads as rendered, especially distant buildings, foliage and cloth. Physical iPhone performance, site geometry, photographic equivalence and the owner's acceptance remain unverified.

### Earlier rendering work before the blueprint rebuild

An earlier second-model review compared the previous 21 stills with the listing photos and changed four things, then reran every step above.

* Sun shadows. `light_angular_distance = 1.6` enabled PCSS, which found no blocker indoors across the 130 m tower depth range and lit shaded interior walls with hatched sunlight. It looked like shadow acne at sunset, but bias did not fix it and 0.5° still leaked. The sun now uses filtered cascades (`shadow_blur = 2`, blended splits, high filter quality). Midday shows a real sun patch with baluster shadows by the balcony.
* Golden hour. The old warm wall was that leak. With correct shadows the 12° sun sat behind the skyline, so the period moved to 18° elevation on bearing 168°, which puts a real shaft across the living floor. The web viewer uses the same bearing.
* Master throw. Three stacked slabs with 4 cm ripples read as corrugated sheet. It is now one loosely rolled fleece with slow girth changes and spiral creases over the flat tail of the fold, in the taupe of the photo.
* Bathroom tile. Veins drawn on contours of isotropic noise closed into loops and read as crazing. Stone, slate and porcelain now use fields stretched along the slab, giving drifting bands and long fine veins, and X-facing box planes turn their UVs so the bands stay horizontal on every wall. The worktop marble is unchanged.

Still open, none blocking: the stills remain visibly rendered rather than photographic, most of all the flat-lit plaster, the wide oak boards and the box-built far skyline; the common WC mirror is a probe reflection, only the ensuite mirror is live; the fridge carries the wordmark seen in the photo, which should come off before any public marketing use; iOS Safari on a physical phone is still untested.

## ZR3 plan reconstruction, revision 3

The revision 2 layout above is superseded. The owner corrected the apartment number to 1615. The [published ZR3 sheet for floors 10–12 and 14–30](https://chungcuvinoceanpark.vn/toa/zr3/) shows CH13 with a different kitchen, facade and toilet arrangement. CH15 matches the video filename, the right-side kitchen leading to a separate utility loggia, both bedroom windows flanking a recessed balcony, and both WC entrances. The unit identity is confirmed. All traced lengths remain estimates.

The annotated source is data/zr3.trace.json. Its trace metadata records the source URL, crop in original pixels, reference width after proportional resizing, and the origin. Trace room boxes and fixture footprints as [left, top, right, bottom] in that same image, using common wall centerlines. An opening uses a constant wall coordinate and an increasing span along the other axis. Camera X/Z and path points are image coordinates. Heights remain metres. Fit an isotropic scale to the labeled usable area (74.6 m²). This approximates wall thickness and individual dimensions. It cannot establish exact clearances, bearings or exterior distances. The original plan image is not redistributed.

Review continuous motion before selecting a plan. In the supplied clip inspect 0–15 s for the kitchen, 35–42 and 64–92 s for the suite, 95–105 and 134–146 s for bedroom doors and the balcony, and 162–181 s for the entry. Looking into the shared WC, the shower is on the left, toilet in the middle and basin on the right. The ensuite basin faces the doorway, the toilet backs onto the inset section and the shower runs beneath the alcove. Only the frontage is glazed in each recess. The mirror shows the reverse sightline, not an extra opening. The WC door swings and precise furniture sizes are estimates.

Regenerate the blueprint before the build above, using a fresh output such as aaa-v3. The trace is hand annotated. Conversion and verification are deterministic. A video tracking cluster may span several rooms, and its bounding box does not measure any single room.

```sh
"$PY" -B pipeline/trace_plan.py data/zr3.trace.json "$BP"
"$PY" -B pipeline/blueprint.py "$BP" docs/zr3_1615_blueprint.png
"$PY" -B -m unittest discover -s pipeline -p test_trace.py
```

Verification on the studio Mac passed nine spaces, five walks, 19 native views, the mobile Chrome smoke test, GDGS loading and the synthetic two-room compile and walk. GLB SHA-256 is 482346c5ba5bce4c05280558c4e1b2ef46e1a1b31c64b71db6d86693a6ac5d8d. If building against a separate texture cache, pass the same --cache argument to verify.py. No physical phone test. Existing Godot texture shutdown warning persists.

## Revision 4 · ZR3-1615 and Godot Web

Run intake in an Astra session per AGENTS.md. Supply a JSON object with address, building, floor and unit or the annotated trace. The command inventories files locally and reports missing fields, a plan search query and conflicts. The session performs the lookup and interpretation. No background model or paid endpoint runs from Python.

```sh
python3 -B pipeline/intake.py samples/nt-cho-thue-2026/* --listing data/zr3.trace.json
python3 -B -m unittest discover -s pipeline
```

Generate the blueprint from the trace before building a changed plan. Run the native workflow first. For Web, use the matching official single-thread export template from the checksum-verified 4.7.2 export templates archive.

```sh
python3 aaa/export_web.py "$A" "$W/godot-web/web_nothreads_release.zip"
# Run the test in another shell with A set to the same build root.
dev-server run --name mirasa-web-check -- python3 -m http.server 8875 --bind 127.0.0.1 --directory "$A/godot"
TMPDIR="$A" node aaa/godot-web-test.mjs "$A" http://127.0.0.1:8875/
```

Serve only the generated godot directory via HTTPS. The ASUS deployment uses Tailscale Serve on private port 8845 from ~/services/mirasa-1615. Stop this one listener with sudo tailscale serve --https=8845 off. Leave the separate Three.js preview and other listeners untouched. The native scene, GLB, collision data, Stride movement and mirror math are shared. WebGL2 skips VoxelGI, reflection probes, screen-space effects, spot shadows and the native scan plugin. Revision 4 used about 61 MB for the initial engine and scene and showed native renders. Current exports serve separately staged original JPEGs. Chrome touch emulation passed on the ASUS URL. Physical iPhone Safari remains untested.

The retained review exposed three issues fixed here. Blind heights no longer overwrite the tower elevation, the mirror refreshes from the bedroom entry and recessed tiled corners cover plaster ends. Door spans use the same rounded endpoints as room walls. Nine areas, five direct routes, 19 Forward+ captures, the scan load and the two-room secondary compile passed. Native shutdown still reports the known reflection atlas warning. The generated geometry remains a visual approximation.

## Desktop camera controls

Hold Left or Right to turn and Up or Down to tilt. The native and Web
players poll the physical arrow keys before evaluating WASD movement.
Angular speeds match Wanderlust's walking camera at 1.85 rad/s horizontally
and 1.25 rad/s vertically. Mirasa retains its existing vertical limits for
looking over the balcony. The web overlay returns focus to the game after
selecting a room or closing the gallery. Reload the page after updating the
export. The live test checks arrow rotation against the map marker,
stationary position during yaw, pitch frame changes and touch navigation.
No scene geometry or materials changed.

## Revision 5 · furnished interactions and offline lighting

Use the [shared Habitat module](../foundation/habitat/README.md). On desktop aim and press F, or click the item. Touch users can tap the object or action prompt. Use C for the curtain pair. Stand up before walking. To move a small item pick it up, look at an available spot on the coffee table, dining table or console and choose Place here. Put back cancels a move. The entry opens onto an illustrative landing. The floor stops at the threshold.

Use a separate output directory. For the optional offline bake, install the pinned tools in an isolated environment. Preserve the existing texture cache. Use the same cache argument with verify.py. Run the normal native import and tests above, then run the interaction test, captures and Web export. No Blender, paid GPU or online inference service is required.

```sh
A="$W/aaa-v5-replay"
uv venv --python 3.12 "$W/light-env"
uv pip install --python "$W/light-env/bin/python" embreex==4.4.0.post1 numpy==2.5.5 Pillow==13.0.0
"$W/light-env/bin/python" -B aaa/surface.py --out "$A"
"$W/light-env/bin/python" -B aaa/build.py --out "$A" --blueprint "$BP" --bake
P="$A/MirasaAAA"
godot --headless --path "$P" --import
godot --headless --path "$P" -- --test
godot --path "$P" -- --interactions
```

The interaction check must print HABITAT_PASS without script or shader errors. Check all generated surface heights in verify.py. The smoke suite exercises a second two-room build. On 1615 the check covered six hinged doors, two sliding windows, a balcony slider, four movable props, two beds, six seats, two curtain panels, three taps, two showers and the TV. Revision 5 captured 19 views. Its 31,791,112-byte GLB had SHA-256 220f3a73115135128b417135e25a86b366d8aac85c86fe564d39a8cc96d96cc0. Browser testing used Chrome touch emulation against private ASUS HTTPS. Physical Safari performance and camera-equivalent realism remain unverified. The app retains the existing engine shutdown warning for reflection textures.


## Revision 6 · original listing gallery

Use a fresh build directory per listing. After building and before Godot Web export, run the photos.py command above. Each manifest pairs a listing ID with selected JPEG basenames, labels and viewpoint IDs. Only explicitly selected sources are staged. Both players read the same array in unit_frame.json. Each URL carries the SHA-256 of the original JPEG. An export without selected images must never substitute rendered captures.

The ZR3-1615 manifest selects 12 images including two full-resolution 4000 × 3000 bedroom photographs. The living_dining camera approximates the original living-room composition from the kitchen entrance. The comparison views are estimates. No fixture placements, colliders or walking routes changed.

The originals retain embedded camera metadata. Keep these exports on the owner's private tailnet. Do not deploy this directory publicly. Never commit the media, scene package or source archive. Verify each delivered file against the source digest. The unmodified native captures remain local QA evidence.

### Godot HUD integration

The Web exporter reads web/godot-hud.html, web/godot-hud.css and web/godot-controls.js as a matched set. See [HUD controls](HUD.md) for the browser interaction model. The native bridge sends the current period, light and curtain settings and camera preset to syncTour. Modal controls call pause to clear motion, reset touch ownership and stop walking or hotkeys behind the overlay. Native testing verified that pausing prevents a room jump and that resuming restores it. The live test checks P and Escape, camera stability and JPEG digests. Run against the assembled Web export before promotion.
