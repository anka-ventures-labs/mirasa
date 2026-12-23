# Realism pass 6 · ZR3-1615 Godot walkthrough

Scope: `aaa/interior.py`, `aaa/mesh.py`, `aaa/surface.py`, `aaa/city.py`,
`foundation/habitat/bake.py` and the lighting and rendering half of
`aaa/main.gd`. Layout, colliders, interaction anchors, camera presets, input,
HUD, build and export scripts are unchanged. Base commit d121692.

The references were the twelve owner photos in
`samples/nt-cho-thue-2026/NT cho thuê_2026` and the revision 5 captures in
`$W/aaa-v5/shots`. Colours were sampled from the photos, not guessed.

## What changed and why

### Lighting: radiosity bake instead of ambient light

Revision 5 lit rooms with a flat environment ambient, omni fill lights and a
per-vertex occlusion tint. Walls read as evenly lit card. The bake in
`foundation/habitat/bake.py` is now a small radiosity solver.

* 96 cosine rays per vertex are traced once with Embree and their hits kept.
  Six Jacobi bounces then reuse those hits, with the mean albedo of each finish
  (read from the texture cache) colouring the bounce.
* Two sources are solved separately so the player can still switch them: sky
  through the openings, and lamps (the 22 downlights plus two linear strips
  under the kitchen wall units and on the landing).
* Each vertex stores sky radiosity and lamp bounce in `TEXCOORD_1`, the bounce
  tint in `COLOR_0.rgb` and the direct downlight pool in `COLOR_0.a`.
* `mesh.py` subdivides baked boxes to 10.5 cm on plaster and 15 cm elsewhere so
  the gradients have somewhere to live.

`main.gd` replaces every baked opaque material with one shader that adds the
stored light as emission, scaled by time of day and the light switch. In a
baked build the environment ambient is zero, the omni fills are not created
and reflection probes contribute reflections only. Downlights are real
inverse-square spot lights whose cone matches `SPOT` in `bake.py`, so the
stored bounce belongs to the visible pool. Tonemapping moved to AgX with
gentler glow and SSAO. A build without `--bake` still takes the revision 5
path unchanged; the synthetic two-room check in `verify.py` exercises it.

### Web and mobile (Compatibility renderer)

The Compatibility renderer caps lights per mesh well below 22, so `lite` mode
(Web, or any `gl_compatibility` run) creates no spot lights or probes and adds
the baked direct pools from `COLOR_0.a` instead. That renderer also linearises
shader colour outputs after the fragment function, which made the stored light
about 2.2 stops of gamma too dark; the shader now display-encodes the light
factor there (`encoded`). The encode is a branch, not a `mix`: an undefined
`pow` on the desktop path put NaNs into the reflection probes and blacked out
the kitchen after any balcony view. That regression was caught by the full
19-view capture and is covered by it.

### Surfaces

All new textures draw from a separate random stream, so the eleven existing
maps stay byte-identical to `$W/aaa-v3/pbr-cache`. No new source scans.

* Floor: the wide honey oak became the grey-brown laminate of the photos
  (sampled near `#746356`), satin rather than glossy.
* Walls: flat colour became a fine emulsion stipple (`paint`).
* Sofa cloth: slubbed olive `canvas`. Fabrics get a grazing-angle sheen.
* `teak` for the sofa frame, `lot` for the vacant ground outside.
* Kitchen: lower units are greige, the fridge a dark blue-grey steel, matching
  the photos instead of white and black.

### Sofa

Rebuilt from the photo: raked teak legs, paddle arms, rails and platform from
squircle-section sweeps, with a boxed mattress, seat pad and back cushion that
have crowned faces, puckered seams and welt. The two seats and the movable
remote keep their order and positions.

### Exterior

Billboard tree crowns are gone. Trees are a shaded core with clumps, planted
as courtyard rows, hedgerows around the lot and scattered far trees. The
vacant lot has its own ground texture, a road and low school blocks beyond it,
with aerial haze toward the skyline. All new geometry sits outside the checked
view corridor or below it.

## Verification before HUD integration

See [revision 7](../aaa/README.md) for the integrated workflow. The commands below include the current photo staging and automatic nested GDGS lookup.

Studio Mac, Godot 4.7.2, output `$W/fable6/final`, texture cache
`$W/fable6/pbr-cache`.

```sh
W=/Volumes/AtumRelease57/mirasa-work
A="$W/fable6/final"; P="$A/MirasaAAA"; BP=data/blueprints/zr3-1615.blueprint.json
"$W/light-env/bin/python" -B aaa/surface.py --out "$W/fable6"
"$W/light-env/bin/python" -B aaa/build.py --bake --out "$A" --cache "$W/fable6/pbr-cache"
godot --headless --path "$P" --import >"$A/import.log" 2>&1
godot --headless --path "$P" -- --test >"$A/walk.log" 2>&1
godot --path "$P" -- --interactions >"$A/actions.log" 2>&1
godot --path "$P" -- --capture "$A/shots" >"$A/capture.log" 2>&1
godot --path "$P" -- --splat >"$A/splat.log" 2>&1
mkdir -p "$A/web/splat"; cp "$W/track-a/out/zr3_1615_browser.html" "$A/web/splat/"; "$W/light-env/bin/python" -B aaa/photos.py "$A" --manifest data/zr3-1615.photos.json --media samples/nt-cho-thue-2026/*
TMPDIR="$A" node aaa/web-test.mjs "$A" >"$A/web.log" 2>&1
"$W/light-env/bin/python" -B aaa/verify.py --out "$A" --blueprint "$BP" --cache "$W/fable6/pbr-cache"
godot --rendering-method gl_compatibility --path "$P" -- --capture "$A/compat-shots" balcony kitchen living master ensuite skyline
```

Results:

* Walk: nine rooms, five routes, `failures []`.
* Interactions: `HABITAT_PASS`, 81 door sweep positions, same counts as
  revision 5 (6 doors, 6 seats, 4 movable props, 2 beds, 2 curtains, 3 taps,
  2 showers, 2 windows, slider, TV).
* 19 Forward+ captures at 1280 × 720, no script or shader errors, none with
  black regions. Each was inspected against revision 5 and the photos.
* `verify.py` passed, including the non-baked two-room build.
* GDGS scan loaded 433,411 splats. Three.js mobile smoke test passed.
* Pipeline unit tests: 8 passed.
* Compatibility renderer run natively on six views: no errors, brightness in
  line with Forward+.
* GLB: 43,442,388 bytes, 43 embedded images, SHA-256
  `acc5649b2da49ca4bddac4cf04736128ef20ea7746370c4f47be6f6114e143b4`.
  Rebuilding from the formatted sources reproduced the same bytes.
* Bake time about 50 s of CPU on the 8 GiB M2 (several minutes of wall time
  when the machine is busy).

## Known limits

* Not photographic. It is a clear step up in light and materials, but far
  towers are still plain boxes, trees are stylised from close range and cloth
  is static geometry.
* The Web export itself was not rebuilt or run here (export is outside this
  change). The Web path was tested by running the Compatibility renderer
  natively. A physical iPhone remains untested.
* Compatibility has no realtime downlights, probes, SSAO or SSIL. Pools of
  light are baked, metals reflect only the sky and look darker, and the
  outdoor ground reads paler than on desktop.
* The GLB grew from 31.8 MB to 43.4 MB (denser baked meshes, two extra vertex
  attributes, four textures, solid trees). This lengthens the Web download.
* Baked light is per vertex. Contact shadows are soft at 10–15 cm and thin
  parts can show slight light leaks. Moving doors, props and drawn curtains do
  not change the baked light; the curtains only block the realtime sun.
* Sun bounce is not baked. On desktop VoxelGI supplies it; on Web it is
  absent.
* Curtains use the shared drape shader, which has no radiosity input. They
  are lit by two dedicated directional fills and look darker on Web.
* The fridge still carries the wordmark seen in the photo. Remove it before
  public marketing use.
* The engine's seven-texture RID warning at shutdown persists, as before.

## Revision 7 integration review

The HUD branch and the rendering branch merged without changing either
`main.gd` patch. The baked GLB matched the digest above. The two light
strips are the only change to the staged v6 frame data. All 12 exported
JPEGs matched their original files, and the native and Web projects used
identical scene bytes. The import, nine-room walk, five routes, 81 sweep
positions, interaction suite, 433,411-splat load, synthetic two-room walk,
Three.js mobile smoke and 85 Python tests passed.

The single-thread release ran in Chromium WebGL2 on loopback. Desktop and
touch tests covered the HUD, camera, modal key releases, actions, photos,
viewpoint jumps and map. The kitchen and master stayed lit after balcony
jumps. The kitchen's central mean channel value at night went from 66.1 to
1.9 and back to 66.1 when switching the lamps off and on. The ensuite
mirror showed the reverse view. The common bathroom's probe-only mirror
looked black on Web, which has no probes. Physical Safari remains untested.

On a heavily swapping 8 GiB Mac, Metal reported fence timeouts even on runs
that produced all 20 views. Chromium also exceeded the 30 s overlay wait.
A diagnostic run with longer waits completed both contexts. Keep those
diagnostics separate from acceptance runs. Use the normal verifier and
browser test in [the build instructions](../aaa/README.md) on a quiet host.

## Revision 8: seams, mirrors and room tracking

A physical iPhone (Safari, `tour7`) showed three faults.

**Dark wedges at seams.** In bedroom 2, dark triangles sat at the ceiling corners above the pelmet, with a smear along the baseboard. Walls run through the ceiling slab, so the wall vertex at 2.78 m starts its rays on the slab's underside. In the baseline bake every probed ray hit at t≈0: about half hit back faces and half hit front faces. With `inside.mean()` at 0.47–0.50 the vertex still passed `trust`, baked to zero sky, and the per-vertex interpolation spread the black about 10 cm across the white wall. The kitchen, living-room and ensuite ceiling lines had the same fault.

The fix in `bake.py` has four parts, and the solver is otherwise unchanged:

* `PULL` moves each ray origin up to 2 cm toward the centroid of the vertex's own triangles. The shift cancels inside a patch and leads away from the junction on a rim. The spot and strip shadow rays use the same origin.
* Back-face hits and front hits within `SEAM` (3 mm) are excluded, and the direct sky and gathered bounce are renormalised over the usable rays.
* A vertex is trusted only with 70 % usable rays (`TRUSTED`). Otherwise the patch fill replaces its light.
* Each patch rim keeps at least `RIM` (72 %) of its inner neighbour in the sky and lamp channels. The rim still shades toward the corner without becoming a blotch. The direct downlight pools keep their real cut-off.

On the same captured bake input, flagged plaster vertices (below 55 % of the median of coplanar neighbours within 30 cm) fell from 2,346 to 635. Their 1st-percentile ratio rose from 0.009 to 0.28, and the median stayed 1.0. Mean plaster sky radiosity changed from 0.168 to 0.165, so the room gradients hold. The remaining flags are hidden faces such as wall tops inside the slab, wall bottoms and wall ends buried in other walls. Real crevices, such as the pelmet's back edge against the window head, stay dark. Bake time is unchanged at 52–66 s.

**Dead mirrors.** Only `spec.mirrors[0]` had a live viewport. On WebGL2 the common WC and both vanity mirrors fell back to absent reflection probes and rendered black. Every mirror is now a panel. One viewport follows the nearest mirror on screen that faces the eye, and the others show a silver sheen. The bedroom 2 and master vanities now reflect the room, under Compatibility as well.

**HUD room stuck on Living.** `syncTour` changed only when the player jumped to a view. The player now tracks the room under the body, as described in the README's revision 8 section.
