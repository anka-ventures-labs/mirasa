# Mirasa turnkey engine plan

- **Status:** design only. No application, engine or migration code changes ship with this document.
- **Author:** Claude Fable 5.2, graphics and engine architecture. Review pass: Astra.
- **Date:** 2026-12-22. **Base commit:** `630e3c0` on branch `t3/3737329f`.
- **Scope:** two goals built as one programme.
  1. Five visual, delivery and feel upgrades, plus the fix for the see-through vase the owner photographed.
  2. A listing-agnostic `foundation/` engine and a one-shot agent skill, so a new apartment is reconstructed from a media pack with no per-unit Python.

Every `file:line` below was read on disk at the base commit. Numbers marked **measured** were taken on 2026-12-22 from the v10 build in `/Volumes/AtumRelease57/mirasa-work/aaa-v10` or by a throwaway Godot 4.7.2 project. Numbers marked **estimate** are projections and are gated by §3 before they count.

---

## 0. Baseline, root cause and corrections to the brief

### 0.1 Measured baseline (ZR3-1615, v10 export)

| Quantity | Value | How it was measured |
|---|---|---|
| `index.pck` | 43,828,052 bytes | `ls -l aaa-v10/godot` |
| `index.wasm` | 39,514,754 bytes | same |
| `index.pck` brotli q9 | 19,559,331 bytes (2.24×) | `brotli -q 9` |
| `index.wasm` gzip-6 / brotli q5 / brotli q11 | 10,114,302 / 8,326,654 / 6,902,599 bytes | `gzip -6`, `brotli` |
| Wire size today (estimate) | ≈ 54.2 MB = raw pck 43.83 + edge-gzipped wasm 10.11 + shell | the two rows above. The `.pck` is `application/octet-stream` (`ops/mirasa-ops/src/bundle.mjs:55`), without assuming edge compression |
| GLB | 43,442,384 bytes: 31.69 MB geometry + 11.62 MB in 43 embedded images | GLB parse |
| Triangles | 687,412 unique, 951,796 drawn | GLB parse with node instances |
| Exterior share | 393,760 drawn triangles = **41.4 %**; 6.08 MB geometry + 3.30 MB exterior-only textures = **9.38 MB** | meshes `East`, `West`, `District`, `Courts`; `lot`, `pave`, `lawn` map sets |
| Vertex attributes | indices 8.25, `POSITION` 5.92, `NORMAL` 5.92, `TEXCOORD_0` 3.95, `COLOR_0` 5.11, `TEXCOORD_1` 2.55 MB | GLB accessors |
| Plaster | 127,992 triangles and 5.84 MB baked. Unsubdivided: 492 patches, 984 triangles | baked GLB versus an unbaked compile of the same blueprint |
| Lit geometry, unsubdivided | 6,185 patches, 167,796 vertices, 249,876 triangles, 1,298 m² (924 m² plaster, floor and tile) | unbaked compile |
| Texture GPU memory today | 42 maps at 1024² + one 960×540 = **237.6 MB** RGBA8 with mips, plus three sky panoramas ≈ 31 MB | image headers. All are decoded at run time (`aaa/main.gd:201`, `aaa/main.gd:301-305`) |
| Photos in the web export | 8.6 MB, two files of 3.96 MB and 3.41 MB | `aaa-v10/godot/photos` |
| Bake time | about 50 s CPU on the 8 GiB M2 | `docs/REALISM6.md:119` |

### 0.2 Root cause of the see-through vase

The owner's screenshot shows the red vessel from the foyer console held in the hand, with the floor and a few brass specks visible through its mouth.

1. `lathe()` revolves exactly the polyline it is given into **one single-sided grid patch** (`aaa/mesh.py:213-220`). It adds no inner wall, no floor and no base.
2. The console vessel's profile is an **open polyline**: it starts at `(0.059, 0)` with no base cap, rises to the rim, turns over a 7 mm lip and stops at `(0.059, 0.235)`, only 35 mm below the rim on the inside (`aaa/interior.py:816-830`).
3. `patch()` derives one normal per vertex from the grid and one winding per patch (`aaa/mesh.py:84-89`, `aaa/mesh.py:92-106`). The export marks a material `doubleSided` only for the canopy cut-out and for alpha below 1 (`aaa/mesh.py:317-320`).
4. At run time only `glass` is switched to `CULL_DISABLED` (`aaa/main.gd:242`). Baked builds then replace every opaque material with the `SURFACE` shader, which keeps the default back-face culling (`aaa/main.gd:56-92`, `aaa/main.gd:265-297`).
5. Pick-up parks the prop 0.54 m ahead of and 0.17 m below the eye (`foundation/habitat/habitat.gd:269-272`), so the camera looks straight down the mouth.

A ray below the 35 mm lip can hit only a culled back face or miss the open base entirely. The gold specks are the brass petals modelled on the outside of the front face (`aaa/interior.py:831-833`), seen through that culled wall. This is a modelling defect, not a renderer fault: making the material double-sided would only paint the outside finish on the inside with inverted lighting and zero wall thickness.

**Review reproduction.** In the v10 GLB, a vertical downward ray from each grip + (0.00021, 0.5, 0.00031) m, tested against that node's transformed triangles **without** culling, had zero hits for both dining (`Part18_0`) and foyer (`Part19_0`). The lidded teapot (`Part12_0`) had six intersections but also 24 degenerate triangles. Keep these negative controls in the legacy fixture. Bind new tests by semantic IDs.

The same defect class exists elsewhere:

| Call site | Pickable | Defect |
|---|---|---|
| `aaa/interior.py:586-602` `vase()`; used at `aaa/interior.py:671` (dining, movable) and `aaa/interior.py:1081` (six shelf vases) | dining vase yes | inner neck stops 65 mm below the rim, base open, body split into two patches |
| `aaa/interior.py:816-830` console vessel | yes | **the screenshot**: lip stops 35 mm in, base open |
| `aaa/interior.py:931-937` kitchen bottles | no | top and base open |
| `aaa/interior.py:753-759` tea cups | no | 1 mm radius hole at inner floor and open base, hidden by tea and saucer |
| `aaa/interior.py:1169-1187` toilet bowl | no | 1 mm radius hole at inner floor and open base |
| `aaa/interior.py:761-766` lidded teapot | yes | solid body, lid, knob, handle and spout require closed components |
| `disc()` and `ball()` (`aaa/mesh.py:223-251`) | used on movable props | tiny open rings at 0.1 mm or ±1.57 radians. Tube end grids also emit collapsed triangles, and a closed ring needs periodic endpoint tangents |

### 0.3 Corrections to the brief that shaped the design

1. **`foundation/stride.gd` and `foundation/unit_frame.gd` do not exist.** `unit_frame.gd` lives in `aaa/unit_frame.gd`. `stride.gd` is copied at build time from a checkout outside this repository, `~/wanderlust/godot/malibu/stride.gd` (`aaa/build.py:101`, `aaa/build.py:125`, pinned by `aaa/assets.sha256:1`). PBR scans and skies come from the same checkout (`aaa/surface.py:10`, `aaa/build.py:128-133`). A build that needs a private sibling checkout is the first thing that stops a turnkey run; §1.2 vendors and pins these.
2. **`stride.gd` has no camera bob.** It exposes a 0..1 `stride` amplitude eased from pace (`~/wanderlust/godot/malibu/stride.gd:10`, `~/wanderlust/godot/malibu/stride.gd:64`). `main.gd` calls only `move()` and `moved()` (`aaa/main.gd:622-627`). The bob is new code driven by that amplitude.
3. **The black chrome tap is not a WebGL2 limit.** `main.gd` skips probe creation on Web and in `lite` mode (`aaa/main.gd:398`), and the shader removes baked diffuse light from metals (`aaa/main.gd:84`) while dimming the only remaining reflection, the sky (`aaa/main.gd:91`). A throwaway project on Godot 4.7.2 with `--rendering-method gl_compatibility` rendered a 0.93-metal sphere as RGB (0, 0, 0) without a `ReflectionProbe` and (0.82, 0.04, 0.04) with one inside a red emissive box. Probes work in Compatibility. §1.8.6 still prefers baked cubemaps on Web, for cost reasons stated there.
4. **Basis Universal is the wrong texture path on 4.7.2.** Importing the 1024² oak albedo: source JPEG 298 KB; VRAM-compressed `.ctex` 699 KB per family (406 KB after brotli); Basis `.ctex` 4,194 KB (1,316 KB after brotli). §1.8.7 uses per-family VRAM compression at budgeted resolution.
5. **Immutable public caching cannot be applied to listing assets today.** `docs/DOMAIN_AND_ATUM_ARCHITECTURE.md:848-854` requires gated tours to bypass CDN caching, and the gate's lookup cannot yet tell public from unlisted because the visibility axis arrives in E4 (`docs/DOMAIN_AND_ATUM_ARCHITECTURE.md:1496`). Only independently verified, listing-free engine bytes qualify for immutable caching. §2 keeps every listing asset revocable even after visibility lands.
6. **The 9.4 MB exterior figure is geometry plus textures**, not geometry alone (§0.1).
7. **Handedness checks exist only for the wardrobe and the shower drain** (`pipeline/blueprint.py:73-110`). §3 generalises them to every asymmetric archetype.

---

## 1. Shared foundation architecture

### 1.1 Layers

```mermaid
flowchart TD
  M[Media pack: photos, walkthrough, plan] --> P[pipeline: intake, extract, trace]
  P --> U[units/ID: blueprint.json, palette.json, exterior.json, photos]
  U --> C[foundation/compile.py]
  K[foundation/kit archetypes] --> C
  G[foundation/mesh primitives] --> K
  C --> B[foundation/habitat lightmap baker]
  C --> X[foundation/exterior pano projector]
  C --> T[foundation/materials palette, PBR, cubemaps]
  B --> O[build: unit.glb, unit_frame.json, atlases]
  X --> O
  T --> O
  O --> R[foundation/godot runtime]
  R --> N[Native Metal app]
  R --> W[WebGL2 export]
  O --> V[foundation/verify.py]
  W --> V
  V --> S[mirasa-ops verify-export and publish]
```

Rules that keep the layers honest:

- `foundation/` never contains a listing ID, a room coordinate, a brand name or a path outside the repository. A lint in §3 enforces this.
- `units/<unit-id>/` contains data only. Commit approved JSON and opaque media references. Keep raw private identifiers and evidence in a separate restricted input overlay, never in Git or in export staging. A lint rejects code, symlinks and unexpected files.
- `aaa/` becomes a thin compatibility shim in T1 (`aaa/build.py` calls `foundation/compile.py`) and is deleted in T5 after the parity and migration gates in §1.9 and §5.
- `pipeline/` stays the evidence stage. It gains the v2 emitter and adapters for validation and plan rendering. Shared geometric rules have one implementation.

### 1.2 Directory layout

```
foundation/
  PACKAGE.json            version, engine pin (Godot 4.7.2), schema versions
  compile.py              units/<id> → build/<id>/…   (replaces aaa/build.py)
  verify.py               §3 gate                     (replaces aaa/verify.py)
  mesh/                   frame, patch, box, tube, lathe, hollow_lathe, beam, cushion, glTF writer
  kit/                    archetype registry, one module per family, JSON Schema per archetype
  materials/              palette.py (photo sampling), surface.py (PBR synthesis), probes.py (cubemaps)
  habitat/                bake.py (texel baker), pack.py (UV2 atlas), habitat.gd, drape.gdshader, check.gd
  exterior/               pano.py (stitch, mask, grade), project.py (dome, wings, ground), library/
  audio/                  synth.py (deterministic WAV), manifest.json
  godot/                  tour.gd, host_web.gd, unit_frame.gd, audio.gd, measure.gd, pathfind.gd,
                          surface.gdshader, vendor/stride.gd, vendor/LOCK.json, project templates
  assets/                 manifest.json (CC0 sources with URL, licence, SHA-256), fetch.py
  tools/                  migrate_blueprint.py (v1 → v2), sync_wanderlust.py
units/
  zr3-1615/               blueprint.json, palette.json, exterior.json, photos.json
  demo-studio-a/          synthetic second-apartment proof (§4.6)
skills/
  mirasa-apartment-reconstruction/SKILL.md (+ references/, templates/)
```

**Wanderlust unification.** `aaa/unit_frame.gd:3-6` already states that the frame generalises Wanderlust's `home.gd` and shares its collision and action contract. `foundation/habitat/README.md:3` says the Stride module keeps owning locomotion, and `foundation/habitat/README.md:23` says there is no installed consumer yet and a shared package should keep a single source and pin a revision. The plan makes that concrete:

- **Ownership.** Mirasa `foundation/` is the single source for interior geometry, baking, Habitat mechanics and the interior runtime. Wanderlust remains the single source for `stride.gd`.
- **Vendoring, not sibling paths.** `foundation/godot/vendor/stride.gd` is a byte copy pinned in `vendor/LOCK.json` (the digest already recorded at `aaa/assets.sha256:1`). The compile step verifies the digest and never reads `~/wanderlust`. CC0 scans and skies move to `foundation/assets/manifest.json` with their Poly Haven URLs and the digests from `aaa/assets.sha256:2-12`; `fetch.py` fills a cache and works offline once filled.
- **Reproducible inputs.** Verify redistribution rights before copying Stride. Record the upstream revision, licence, file hash and relative import path. Mirror the exact pinned WebP derivatives or pin the original inputs **and** a reproducible conversion recipe with verified output digests. A raw upstream download need not match the local WebP. Remove the implicit Three.js copy and GDGS discovery in `aaa/build.py:134-154` from the required path. Keep these optional tools separately pinned and omit plug-in declarations and preloads when absent. Pin the Godot binary and matching native and single-thread Web templates by digest, Python dependencies, Node and media tools. Run offline in a clean checkout with only the verified cache.
- **Consumer contract for Wanderlust.** Metres, Y up, `-Z` toward the primary view (`aaa/unit_frame.gd:4`). A unit is placed in a building through the existing `world_frame` transform (`aaa/unit_frame.gd:28-36`). The runtime core `tour.gd` has no browser dependency; `host_web.gd` is the only file that calls `JavaScriptBridge` (today mixed into `aaa/main.gd:140-144`). Wanderlust stages `foundation/godot/` and `foundation/habitat/` by relative path, exactly as `foundation/habitat/README.md:7` describes.
- **Sync.** `tools/sync_wanderlust.py --to <checkout>` stages versioned relative paths, preserving the consumer's Stride source. Resolve preloads, class names and shader includes from that layout and bind exactly one Stride. Check the upstream hash and reject drift before writing the consumer lock. Test in a separate minimal consumer with two units, no browser, translation and 90° yaw. Parent model, camera and Habitat under one unit root, run simulation in local metres, convert once at the world-facing API (including floor elevation), and transform view rays and mirror planes consistently. Test doors, held pivots and independent state. No absolute `res://main.gd` dependency, shared mutable materials or cross-unit compiler globals. No submodule until this repository has a stable origin for it.

### 1.3 `foundation/mesh/`: primitives and the hollow-vessel generator

`foundation/mesh/` is `aaa/mesh.py` split into modules with three changes: no module-level default paths (`aaa/mesh.py:13-16`), no fixed output name (`aaa/mesh.py:404`), and no subdivision for lighting (`aaa/mesh.py:148-178`, removed in T3).

#### `hollow_lathe()`

```python
hollow_lathe(m, x, y, z, outer, *, wall=None, rim=None, floor=None,
             liner=None, inner=None, foot=0.0, k=28, ratio=1.0)
```

| Parameter | Meaning | Default |
|---|---|---|
| `outer` | outside profile as `(radius, height)` from the base edge to the rim | required |
| `wall` | wall thickness in metres, measured along the profile normal | 4 mm ceramic, 2.5 mm glass, 2 mm metal |
| `rim` | rim radius of curvature; `None` gives a rolled half-round of `wall / 2` | rolled |
| `floor` | inner floor thickness | `max(1.5 * wall, 0.003)` |
| `liner` | finish token for the inside | same as `m` |
| `inner` | optional explicit inner profile, validated against the same minima | generated offset |
| `foot` | recessed foot-ring depth under the base | 0 |

Algorithm, all in profile space before revolution:

1. Use only the ascending **exterior** up to the lip. Strip legacy inner rows and keep material breaks as ring indices. Intersect adjacent offset segments with bounded joins and trim at the floor plane. Check positive bore, non-intersection, minimum clearance and floor thickness above the recessed foot in final metres after ratio and fixture scaling. Reject a collapsed or self-intersecting cavity. Only an explicitly sealed preset may use a solid cap.
2. Fit the rolled lip **within** the declared height. Revolve underside centre → outer profile → rim → descending liner → floor centre with decreasing angle (`aaa/mesh.py:213-220`). The returned path reverses the inside winding. Apply the existing negative-determinant correction once, preserve distinct crease normals and liner UVs, and copy periodic seam positions and smooth normals exactly across material and chart splits.
3. Use true axis centres with indexed triangle fans and explicit ±Y cap normals. Fix poles of solids, discs and balls too. Close tube ends with fans and make loop frames periodic. Replace the baker's implicit `i[2]` grid-width assumption (`foundation/habitat/bake.py:65-72`) **in T1a** with explicit grid or fan topology, adjacency and per-vertex output ordering. Fans need adjacency-based repair or planar sampling. Never reshape them as rectangular grids. Preserve primitive and vessel IDs across finish batching in a private triangle map for verification.
4. Convert the foyer and dining bodies, all shelf copies, six cups and both bottles. Keep tea, pumps, petals and saucers separate. Route bowls, pots and any open teapot through the same primitive. Preserve the WC's elliptical section and deep liner via an explicit checked inner profile. Verify the rectangular sinks and basins as assembled watertight receptacles with covered drains (`aaa/interior.py:861-867`). Keep the existing **lidded** teapot sealed including its spout. Require declared closed solids or vessels for props including assemblies. Reserve open sheets for designated non-vessel surfaces such as curtains.

**Cavity shading.** Static vessels already shadow themselves. For moving parts trace the nearest of the static scene and the part's own triangles for sky, lamps, strips and pool visibility at rest. Keep the part out of other objects’ bake. Resolve a movable self-hit against its own local geometry, with no lookup into the static proxy by a foreign triangle ID. Retain indirect cavity fill and never multiply static occlusion twice. Use geometry-scaled origin bias and self-face rejection for thin walls, since a 4 mm lift or 3 mm hit cutoff can skip real opposite faces. In previews emit and consume a dedicated liner factor (for example `max(0.06, 1 − d / sqrt(d² + r²))` for depth d and mouth radius r). The existing unbaked branch only writes floor AO. Preserve the liner mask through the T3 atlas transition.

The v10 console node including petals has 1,632 triangles. Measure the converted node and target under 20 k additional triangles across all pickable props.

### 1.4 `foundation/kit/`: parametric architectural and furniture kit

`aaa/interior.py` is 1,286 lines in which the generic shell (`aaa/interior.py:319-486`), a fixed palette (`aaa/interior.py:43-85`) and fourteen hand-modelled ZR3 fixtures (`aaa/interior.py:1218-1239`) are interleaved. The kit separates them.

**Archetype contract.** Each archetype is a registered module with:

- `id`, `styles`, and a JSON Schema for its parameters (metric, with defaults);
- `nominal`: footprint and local origin, front on local +Z (the existing convention at `aaa/interior.py:1209-1210`);
- `slots`: named finish slots, each defaulting to a palette *role* such as `joinery.dark`, never to a colour;
- `handed`: a list of independently asymmetric features with local axes, supported sides and reference anchors, empty for symmetric styles,
- `build(ctx, p)`: calls mesh primitives and emits colliders, interactions, mirrors, lights and landing surfaces through `ctx`. It receives no blueprint and no unit ID.

Placement, footprint scaling, `mirror_x` reflection and quarter-turn yaw stay in one generic function, lifted from `aaa/interior.py:1250-1258`, so every archetype inherits winding-correct mirroring (`aaa/mesh.py:87-89`) and mirrored colliders and interaction points.

**Catalogue.**

| Family | Archetype (`styles`) | Key parameters | Handed feature | Bindings emitted | Replaces |
|---|---|---|---|---|---|
| Shell | `wall`, `slab`, `ceiling` | thickness, height, finish roles per face | – | wall colliders | `aaa/interior.py:319-449` |
| Shell | `baseboard`, `pelmet`, `tile_wainscot`, `corner_return` | height, depth, finish | – | – | `aaa/interior.py:320-350`, `aaa/interior.py:389-411`, pelmet at `aaa/interior.py:167` |
| Openings | `door` (`flush`, `glazed`, `entry_smart`) | width, height, `hinge`, `swing_dir`, lever | hinge side | `door` + leaf collider | `aaa/interior.py:171-219`, `aaa/interior.py:88-104` |
| Openings | `slider` (`balcony_2panel`), `window` (`slide_sill`, `fixed`), `louver`, `balcony_rail`, `arch` | width, sill, panels, baluster pitch | active panel side | `slider`, `window`, rail lean | `aaa/interior.py:107-168`, `aaa/interior.py:296-316` |
| Openings | `landing` | depth, width, neighbour doors | – | light strip | `aaa/interior.py:284-295` |
| Soft | `curtain` (`pleat_sheer`, `blackout`, `roller`) | rail span, drop, stack side | stack side | `curtain` panels | `aaa/interior.py:222-258` |
| Lighting | `downlight`, `pendant`, `led_strip`, `ac_cassette` | grid or explicit points, colour temperature | – | `spots`, `strips` | `aaa/interior.py:437-449`, `aaa/interior.py:30-40` |
| Sleeping | `bed` (`platform_dimple`, `upholstered_channel`) | mattress W×L, headboard height, throw | – | `lie` | `aaa/interior.py:972-1046` |
| Storage | `wardrobe` (`hinged`, `sliding`) | width, doors, `shelf_return` (none, quarter_round, square), shelf anchor migrated from `shelf_door` | shelf end | shelf collider, decor slots | `aaa/interior.py:1049-1082`, `aaa/interior.py:1259-1260` |
| Storage | `console`, `shoe_cabinet`, `bookshelf` | width, legs, doors | – | landing surfaces | `aaa/interior.py:777-837` |
| Seating | `sofa` (`daybed_timber`, `box_3seat`, `l_chaise`) | seats, arm style, chaise side | chaise side | `sit` per seat | `aaa/interior.py:675-727` |
| Tables | `coffee_table` (`box_hairpin`, `slab`), `dining_set` (`rect_4`, `rect_6`, `round_4`), `desk`, `chair` | top size, chairs, leg style | – | `sit`, landing surfaces | `aaa/interior.py:617-672`, `aaa/interior.py:730-766` |
| Kitchen | `kitchen_run` composed of `base_unit`, `upper_unit`, `counter`, `sink` (`single`, `double`), `tap`, `cooktop` (`induction_2`, `gas_2`), `hood`, `oven`, `splashback` | module list left to right, counter height, sink and hob positions | module order | `tap` | `aaa/interior.py:897-953`, `aaa/interior.py:840-867` |
| Kitchen | `fridge` (`side_by_side`, `top_freezer`), `washer` | size, handle side, `badge: null` | handle side | – | `aaa/interior.py:956-969`, `aaa/interior.py:1194-1205` |
| Bath | `vanity` (`desk_round_led`, `wall_hung`), `basin_mirror` (`framed`, `led_round`, `slab`) | width, mirror size, basin offset | basin offset | `tap`, planar mirror | `aaa/interior.py:1085-1093`, `aaa/interior.py:1156-1161`, `aaa/interior.py:1263-1286` |
| Bath | `toilet` (`close_coupled`, `wall_hung`), `shower` (`glass_corner`, `recessed`, `walk_in`) | enclosure W×D, `drain_side`, `handset_side`, `door_side` | drain, handset, door | `shower` | `aaa/interior.py:1164-1191`, `aaa/interior.py:1096-1153` |
| Media | `tv` (`wall`, `stand`) | diagonal, height | – | `tv`, film material | `aaa/interior.py:769-774` |
| Props | `vase`, `bowl`, `bottle`, `tea_set`, `teapot`, `cup`, `remote`, `book_stack`, `plant_pot` | preset or explicit profile, `wall`, finish, `movable` | – | `move` when movable | `aaa/interior.py:586-614`, `aaa/interior.py:753-766`, `aaa/interior.py:816-833`, `aaa/interior.py:931-937` |
| Escape hatch | `assembly` | bounded typed primitives (`box`, `rod`, `tube`, `lathe`, `hollow_lathe`, `beam`, `cushion`) with transforms, slots, feature IDs and standard bindings, no scripts, expressions, file paths or recursive includes | optional | optional | any one-off object, still with no per-unit code |

Three rules keep the kit reusable:

- **A new look is a new `style` in the kit**, reviewed and available to every unit. ZR3's teak daybed becomes `sofa.daybed_timber`; it is not ZR3 code.
- **Decor is data.** The three shelf vases (`aaa/interior.py:1080-1081`) and the fridge wordmark (`aaa/interior.py:964`, already flagged for removal at `docs/REALISM6.md:142`) become `props` entries and `badge: null`.
- **Landing surfaces come from the archetype**, not from a table of three kinds and three heights repeated in the compiler and the verifier (`aaa/interior.py:1242-1249`, `aaa/verify.py:143-156`).

### 1.5 `foundation/materials/`: palette, PBR synthesis, reflection cubemaps

**Palette from photos (`palette.py`).** Today the sampled tones are constants in code: floor `[116, 92, 73]` (`aaa/surface.py:70`), tile bases (`aaa/surface.py:96-99`) and thirty hex finishes (`aaa/interior.py:44-85`). The sampler replaces them with `units/<id>/palette.json`:

1. The agent marks one or more **regions** per role on owner photos (photo ID plus polygon), choosing evenly lit areas away from windows and highlights.
2. The sampler takes the median in linear light, then removes the illuminant using a marked neutral (white ceiling or door) from the same photo. Without a neutral it applies grey-world on the photo and marks the role `low_confidence`.
3. It clamps to plausible albedo: linear luminance 0.03–0.85, and saturation capped per material class. Roughness and metalness come from the class (`satin_laminate`, `emulsion`, `honed_tile`, `brushed_metal`, …), never from the photo.
4. For directional finishes it estimates **vein or plank direction** from the structure tensor of the region and stores it as `grain_deg` relative to the room axes, which generalises the hand fix recorded at `aaa/README.md:131`.

**PBR synthesis (`surface.py`).** The recipes at `aaa/surface.py:53-177` become parameterised generators keyed by class, taking `{base_rgb, grain_deg, scale_m, variation}` from the palette. Output resolution follows the tier in §1.8.7. The random streams stay separate per recipe so one unit's edit cannot perturb another's maps (the reason for the second stream at `aaa/surface.py:18-19`).

**Room reflections (`probes.py`).** After the diffuse bake, render each room from a verified free interior point. Capture two **linear unit responses**, sky only and lamps only (including direct pools once), into a readable HDR target before exposure or tonemapping, with black baseline removed. Disable feedback from probes, SSR, mirrors and custom reflections. Exclude independent sun, fog and self-lit fixtures or separate their baseline. Verify additivity on a test scene. A noon screenshot plus a night screenshot would bake illumination and grading twice. Generate seam-aware roughness levels by filtering across cube faces in linear space. Author six 128² faces per response offline. Store as the two-layer atlas in §1.8.6, with tier resolution chosen from measured memory. Rebuild after lightmap, scene, palette or redacted exterior changes.

### 1.6 `foundation/habitat/`: texel-space lightmap baker and de-subdivision

**What exists.** `bake.py` traces 96 cosine rays per *vertex*, runs six bounces and returns bounce chroma, sky luminance, lamp luminance and the direct downlight pool (`foundation/habitat/bake.py:12-13`, `foundation/habitat/bake.py:53-55`, `foundation/habitat/bake.py:246-254`). To give gradients somewhere to live, `box()` subdivides plaster to 10.5 cm and everything else to 15 cm (`aaa/mesh.py:148-150`). The values travel in `TEXCOORD_1` and float `COLOR_0` (`aaa/mesh.py:365-379`) and the shader recombines them as `tone * (sky * sky_light + (lamp + pooled * pool) * lamp_light)` (`aaa/main.gd:82`). Known limits are soft 10–15 cm contact shadows and leaks on thin parts (`docs/REALISM6.md:135-137`) and the seam work-arounds of revision 8 (`docs/REALISM6.md:174-183`).

**Design constraint.** Morning, midday, sunset, night and the light switch must stay dynamic. The baker therefore keeps the same three scalar sources and the same shader equation. Only the carrier changes from vertices to texels. `set_time()` keeps driving two uniforms (`aaa/main.gd:437-441`) and nothing is re-baked at run time.

#### Pipeline

```mermaid
flowchart LR
  A[Patches from kit] --> B[Hidden-patch cull]
  B --> C[Chart per patch, metric size]
  C --> D[Shelf packer, UV2]
  D --> E[Coarse radiosity proxy, 5 bounces]
  E --> F[Texel final gather, direct sky and lamps]
  F --> G[Fill untrusted texels]
  G --> H[Edge-aware denoise]
  H --> I[Stitch coplanar seams]
  I --> J[Dilate gutters]
  J --> K[Filter each chart for each tier in linear space]
  K --> L[Stitch, pad and encode per tier]
```

1. **Charts.** Preserve grid topology and split at creases, folds, wrapping seams and severe metric distortion. Use cumulative metric coordinates, planar cap charts and per-triangle barycentric interpolation matching the **exported** diagonal, including mirrored winding. Bilinear interpolation over a curved quad gives different hit positions. Track valid coverage, geometric and shading normals, chart IDs and static/movable roles explicitly.
2. **Hidden surfaces.** Eliminate only statically proven buried faces, retaining their occluder and bounce representation. A sampled camera grid cannot prove invisibility. Keep every possible exposure through windows, moving leaves, lifted props, hidden loose furniture, rail lean, probes and reflected views. Preserve complete vessel bodies. If uncertain keep the face and account for it.
3. **De-subdivision.** Remove the lighting-only subdivisions in `box()` and simplify the separate planar floor grid in `slab()` (`aaa/interior.py:414-434`) only where UV0, normals and material are affine. Keep rounded edges, curvature, cloth deformation grids and rail-local coordinates, cull margins, interaction nodes, leaf pivots, independent collision and measurement geometry, and mirror anchors and frusta. Check identical extents and winding, including negative scales. Compare plaster with the measured 984-triangle unsubdivided reference before room splits.
4. **Packing.** Sort deterministically, pack non-overlapping padded rectangles and count actual fill including packing losses. Use high precision UV2 and sample interior centres at `(x0 + 0.5 + s × (w − 1)) / W` on each axis. Disable automatic unwrap, mesh quantisation and LOD simplification that move chart boundaries. Check actual post-import UV error <0.25 texel, including at atlas extremes. Preserve full precision with explicit ArrayMesh arrays if necessary.
5. **Texel density.**

   | Tier | Atlas | Structural (walls, floors, ceilings, tile) | Furniture and joinery | Minimum chart | Gutter |
   |---|---|---|---|---|---|
   | Metal | 4096² | 128 texels/m (0.8 cm) | 64 texels/m | 2×2 texels | 4 texels |
   | Web | 2048² | 64 texels/m (1.6 cm) | 32 texels/m | 1×1 texel | 2 texels |

   The preliminary 17.2 M / 4.4 M estimates already exceed 16.8 M / 4.2 M capacity. Spike the real padded layout before retiring the vertex path. Lower density within L2 limits first. If needed split by room/material into independently bound pages within G1 and G2, otherwise fail with the offending charts. Do not assume a cull percentage.
6. **One bake, two tiers.** Plan the Web interiors first, double the intervals for Metal (`2w−1` samples when w > 1, at least two for tiny charts, raising Web density to ≥45 structural texels/m on this shared bake to meet both L2 floors), and pack each tier separately. Generate Web interiors by chart-local low-pass filtering of linear sources with matched endpoints. Recompute seams, edge dilation and UV2 per tier. No whole-atlas box reduction. Use a separate native and Web geometry build with the same logical bindings.
7. **Radiosity proxy plus final gather.** Storing every texel's ray hits, as the vertex baker does (`foundation/habitat/bake.py:117-118`), would need over 4 GB at 4096². Instead:
   - build a **proxy** at about 12 cm with the same material boundaries, static occluders and geometry. Keep the pre-pack RGB solution for both sources **including** direct downlights at proxy hits. Use five proxy bounces plus the final gather for six total. Map hit triangle and barycentrics to proxy samples. The current packed return has already subtracted the direct pool and cannot serve as the proxy input.
   - each texel then runs a streaming **final gather**: direct sky visibility, shadowed direct lamps and strips (`foundation/habitat/bake.py:160-189`), and one bounce that looks up proxy radiosity at the hit point. Batch rays in bounded tiles, releasing hit data per tile. Separate the receiving texel’s direct pool from lamp bounce and strip light exactly once.
   Contact shadows under legs, toe-kicks, skirting and pillows come from the final gather at texel resolution. A separate short-range occlusion term (rays limited to 0.35 m) goes to the fourth channel and feeds the shader's `AO`, for indirect occlusion. Godot direct-light AO needs an explicit `AO_LIGHT_AFFECT` setting, which stays zero unless calibrated. Avoid reapplying AO to the baked diffuse.
8. **Seams.** The ray-origin rules that fixed the dark wedges carry over for structural junctions only. Lift up to 4 mm, pull up to 2 cm toward the chart interior, reject spurious back-face and sub-3 mm seam hits, renormalise, and distrust texels with under 70 % usable rays (`foundation/habitat/bake.py:14-23`). Scale offsets down for thin geometry (§1.3). Retain the existing 0.72 neighbouring-row floor on structural rims for indirect channels, excluding real occlusion and pool cutoffs. Fill only from trusted samples on the same surface. Retry an all-invalid chart with corrected origins or fail. Coplanar charts that share a world-space edge, which is how `boundaries()` splits a wall at every jamb (`aaa/interior.py:364-388`), are reconciled in world distance across unequal sample counts and T-junctions after denoising, including common corners. Stitch smooth periodic seams too. Never stitch across a physical break, opening or distinct lighting domain.
9. **Denoise.** Edge-aware à-trous filter per chart, three passes, guided by normal for curved charts. The downlight pool channel is filtered with half the radius so its cone edge stays crisp, matching the intent of the rim rule at `foundation/habitat/bake.py:229-236`.
10. **Gutters.** Fill unused texels of nonrectangular charts from valid neighbours before extending each edge and corner across the full gutter. Use linear filtering with no mips, anisotropy or repeat on both tiers. Enforce this on import and sampler. Ordinary generated mips eventually merge unrelated charts.
11. **Movable parts and doors** retain rest lighting and their own self-shadow (§1.3). Curtains keep their separate shader and fills. Recheck drapes, door sweeps, mirrors, hidden furniture and carried items in both exports.

#### Encoding

- **One lossless linear RGBA8 light atlas** per page, with RGB storing square-root encoded sky, lamp and pool and A storing short-range visibility (1 clear). Derive a positive scale per channel per page from the actual finite maximum after filtering, including values above 1 and pools above 4. Handle all-zero channels without division by zero. Decode with `rgb * rgb * scales`. Reject clipping and non-finite values. Compare against floating-point references in the darkest rooms and gradients. Use deterministic ≤½-code dither with matched edge values only if needed and recheck transfer size. Split outliers into another budgeted page if error or banding fails.
- **Tint** stays max-normalised linear RGB. Store as constant-per-chart vertex RGB8 via a dedicated attribute where variation is negligible, otherwise use a lossless **linear** RGB8 atlas with the **same chart UV2**. For the quarter-size option align padded chart boundaries to four light texels and reserve at least one full tint texel of replicated border per side plus a distinct interior. Verify every bilinear footprint in both atlases. If padding or sampling fails use full-resolution tint within G1 or a separately packed chart transform. Never blindly shrink small charts. No sRGB decode, alpha processing, compression or normal-map detection on numerical maps.
- **Shader contract.** Compute `room = tone * (sky * sky_light + (lamp + pooled * pool) * lamp_light)` with `pooled=1` for baked lite/Compatibility and 0 with real spots (`aaa/main.gd:290-295`). Retain material AO, metallic rejection, fuzz and outdoor lighting. In linear space form `baseLinear * max(glow, 0) + specLinear`, then convert **once** for EMISSION when [OUTPUT_IS_SRGB](https://docs.godotengine.org/en/stable/tutorials/shaders/shader_reference/spatial_shader.html) is true. Decode display-space colour inputs there before multiplying, leave ALBEDO in the renderer's expected space and branch around invalid powers. Never tint specular by diffuse base again. Use decoded sky for sheltered AO. Keep the Forward+ VoxelGI sun pass separate.
- Drop lit `COLOR_0` only when replacing its preview and lighting uses. Replace the old `TEXCOORD_1` pair in place with atlas coordinates. Count UV2, tint, tangents and chart duplicates in the actual exported size. Validate vertex carrier precision through T2, with no interim lossy compaction.

#### Budgets

| Item | Budget |
|---|---|
| Full bake, Metal tier, quiet 8 GiB M2 | ≤ 15 min wall, ≤ 3 GB resident |
| Draft bake (`--draft`: 1024², 16 rays) for agent iteration | ≤ 60 s |
| Adaptive sampling | start flat charts at half density, refine boundaries, thin features, high variance and high gradients against full-rate reference patches |
| GPU memory, Web | `light` 2048² RGBA8 = 16.8 MB without mips, `tint` 512² ≈ 1 MB |
| GPU memory, Metal | `light` 4096² RGBA8 ≈ 67.1 MB without mips, `tint` 1024² up to 4.2 MB |

28.5 M rays in ~50 s implies **0.57 M/s** end to end. At that rate 0.7 G rays alone take ~20.5 min before proxy work, denoise and packing. Benchmark a representative bright and dark room, then a full unit. Budget total direct shadow and gather rays from measured throughput. Use tiled buffers, bounded workers, adaptive variance and edge refinement with a minimum per chart, and reuse hemisphere hits for contact. Serialize heavy passes on the mini and measure aggregate peak RSS and swap. If the gate fails retain the verified vertex build until the spike fits. Do not claim T3 complete on fallback.

**Optional stretch, not in the default scope:** a second RGBA atlas holding sun *bounce* for the three fixed sun positions (`aaa/main.gd:428`), which would give Web the sun bounce it lacks today (`docs/REALISM6.md:138-139`). It costs another 16.8 MB of GPU memory on Web, so it ships only if the §3 memory, link and transfer gates still pass.

### 1.7 `foundation/exterior/`: balcony and window photo panorama projector

**What it replaces.** `aaa/city.py` builds two 28-storey wings as instanced floors (`aaa/city.py:8-10`), a district of 38 box towers (`aaa/city.py:221-243`), courts and 430 trees (`aaa/city.py:283-308`): 41.4 % of drawn triangles and 9.38 MB, and still the least convincing part of the image (`docs/REALISM6.md:124-126`).

**Inputs** (`units/<id>/exterior.json`):

```json
{
  "schema": "mirasa.unit-exterior/1",
  "mode": "pano",
  "anchor": { "opening": "balcony_rail", "eye_height_m": 1.5 },
  "sources": [
    { "photo": "view-01.jpg", "role": "core" },
    { "video": "walkthrough.mp4", "t": [128.0, 134.5], "role": "surround" }
  ],
  "align": { "yaw_deg": null, "pitch_deg": null },
  "privacy": { "auto_blur_near": true, "masks": [], "reviewed_by": null, "reviewed_at": null },
  "near": { "wings": [{ "side": "left", "offset_m": 16.5, "depth_m": 36, "storeys": 28 }], "ground_drop_m": 48 },
  "periods": { "sunset": "grade", "night": "grade" }
}
```

**Build.**

1. **Frames.** Stills are the sharp core. The balcony pan from the walkthrough fills the surround; the trace already locates such pans (`docs/BLUEPRINT_PIPELINE.md:312`). The ZR3 video is 480×848 (`docs/BLUEPRINT_PIPELINE.md:279`), about 8 pixels per degree, against roughly 57 for a 4000-pixel still, so intake asks for three to five landscape stills from the rail (§4.1).
2. **Stitch.** Warp to a cylinder using EXIF focal length (26 mm equivalent when absent), register neighbours by phase correlation, which the pipeline already implements for its visual fallback (`docs/BLUEPRINT_PIPELINE.md:204-210`), and feather-blend. No OpenCV, consistent with `docs/BLUEPRINT_PIPELINE.md:114-116`. A pure-rotation model is valid because the far field has no parallax. When registration confidence is low try a manually checked alignment or use the safe fallback for that opening.
3. **Sky matte.** Flood-fill bright, low-gradient pixels connected to the top edge and feather the skyline. The pano keeps only what is below the skyline; the existing period skies show through (`aaa/main.gd:300-308`, `aaa/main.gd:423`).
4. **Privacy.** Work locally. Mask neighbours' windows conservatively, plus people, plates, reflections, screens, signage and identifying details on **every** source including night. Use opaque replacement for sensitive regions that remain identifiable after smoothing. Inspect at full zoom and after reprojection. Strip metadata and bind review to source, masks and sanitised output digests before generating any mip, crop, reflection or export. No hidden raw RGB under alpha. Changed inputs invalidate review. Use an illustrative fallback when clearance fails.
5. **Calibration and parallax.** Record each opening's local XYZ capture pose, yaw, pitch, roll, intrinsics, horizon, azimuth and elevation validity mask. Fit verticals and shared landmarks against rail and skyline views. Use distant features for rotation registration. Keep estimated wing distances labelled estimated. Test the balcony ends, lean, `skyline`, both bedrooms, kitchen loggia and mirrors. A lateral loggia needs its own coverage or fallback.
   - Split the sanitised image into disjoint sky, distant, near-wing and ground layers. Remove near objects **and** foreground rail from the distant layer, fill newly exposed holes with neutral haze or reviewed adjacent imagery and check for double silhouettes. Keep the real rail mesh. Project near faces and ground from the calibrated anchor with depth and validity tests. Fade uncovered sides and gaps rather than stretching pixels across them.
   - Sample the distant field by direction with periodic horizontal wrapping only for complete 360° imagery. Keep depth-tested foreground occlusion and sky matte. Use a sky pass or extend the reflected camera range appropriately, since the mirror frustum ends at 28 m (`aaa/main.gd:517-522`). Keep photo surfaces out of GI and shadow casting. Retain separate measured shadow proxies where wing shading is evidenced.
6. **Time of day.** Decode daytime sRGB to linear, calibrate radiance against window trim, horizon and sky, then apply period gains and tints once. Night lowers brightness as well as saturation, with sparse masked warm lights or a registered, reviewed night image. Avoid double fog, baked-in sun discs and bloom clipping. Feed the same final renderer conversion as §1.6, with the existing AgX exposure and white point (`aaa/main.gd:320-337`) applied once downstream where supported. Verify four periods on actual Compatibility and Metal captures, including sunset shadow leaks, sky seams and highlight clipping. Exterior brightness must stay independent of the lamp switch.

**Fallbacks, in order:**

| Situation | Mode | Result | HUD caption |
|---|---|---|---|
| Stills or pan from the opening | `pano` | as above | none |
| No usable view media, verified coordinate and heading | `massing` | plain boxes from `pipeline/gis_exterior.py` footprints with haze | "Khung cảnh minh hoạ" |
| Nothing | `generic` | a CC0 far-field strip from `foundation/exterior/library/`, sheer curtains drawn by default | "Khung cảnh minh hoạ" |

Select fallback per opening, including poor registration and failed privacy clearance. Localise illustrative captions in VI and EN. Bind initial curtain progress, hem and HUD state together when drawn. A 4096×1024 pano at 8 bits/pixel with mips costs about 5.6 MB before masks, alternate periods and sky maps. Budget measured imported bytes per tier. The removed 9.38 MB is **raw**, so it cannot be subtracted directly from the compressed transfer.

### 1.8 `foundation/godot/`: data-driven runtime

`aaa/main.gd` splits into modules, none of which names a unit:

| Module | Responsibility | Origin |
|---|---|---|
| `tour.gd` | scene assembly, materials, lighting, time of day, input, camera | `aaa/main.gd` |
| `host_web.gd` | `attachTour`, `syncTour`, `showAction`, `placePlayer`, `command()` verbs | `aaa/main.gd:140-188` |
| `unit_frame.gd` | rooms, colliders, views | `aaa/unit_frame.gd` |
| `habitat.gd` | interactions, pick-up, eased poses | `foundation/habitat/habitat.gd` |
| `vendor/stride.gd` | momentum | Wanderlust, pinned |
| `audio.gd`, `measure.gd`, `pathfind.gd` | new, §1.8.2–§1.8.5 | – |

Hard-coded items removed, each replaced by a field of `unit_frame.json`:

| Hard-code | Location | Replacement |
|---|---|---|
| scene file `zurich.bin` | `aaa/main.gd:201`, `aaa/export_web.py:29`, `aaa/build.py:126` | `unit.glb`, named in the frame |
| fabric finish names for sheen | `aaa/main.gd:290` | `materials[*].class == "fabric"` |
| `towerGlass` shader override | `aaa/main.gd:241` | removed with the procedural city |
| keys 7, 8, 9 mapped to views 9, 7, 8 | `aaa/main.gd:690-692` | keys 1–9 select the first nine views |
| splat directory on one volume | `aaa/main.gd:699` | a validated local asset ID resolved by the optional native host |
| group-name prefixes `Apartment`, `Part`, `Landing` | `aaa/main.gd:233`, `aaa/main.gd:270` | `frame.groups[*].role` |
| three sky file names | `aaa/build.py:129-131`, `aaa/main.gd:303` | `frame.skies[]` from the asset manifest |

`unit_frame.json` keeps its **file name and location** so `mirasa-ops` continues to find it (`ops/mirasa-ops/src/bundle.mjs:112-113`, `ops/mirasa-ops/src/verify-export.mjs:133-134`). Its content gains `schema: "mirasa.unit-frame/2"` and the blocks `materials`, `lightmap`, `probes[*].cubemap`, `exterior`, `nav`, `audio`, `feel`, `measure` and `plan`.

#### 1.8.1 Hollow-vessel pick-up and inspection

Geometry is fixed in §1.3. At run time:

- **Smooth lift and put-back.** Today the mesh jumps to the hand and back (`foundation/habitat/habitat.gd:201-204`, `foundation/habitat/habitat.gd:187-191`). The held offset is eased over 0.25 s along a short arc, and placement eases down onto the landing spot.
- **Inspection.** While held, a vertical drag in the lower third of the screen tilts the prop up to ±60° about the camera's right axis, so a buyer can look into it. Release returns it upright.
- **No clipping.** Start at 0.54 m and sweep the tilted bounds against walls, moving leaves and the 3.5 cm near plane. Shorten or limit tilt, or restore the last safe pose if no position fits. `clear_path` is a point test only. Save the full rest transform, rotate around the compiled grip (`origin = hand − basis × grip` for baked unit-space vertices), and use the upright base for placement. Suppress preview snapping during inspection, recheck occupancy at commit and restore basis and origin on cancel, jump and put-back. Props stay nonblocking.

#### 1.8.2 Spatial audio (`audio.gd`)

Design rules follow Wanderlust's sound modules: private players, a local gain, no shared-bus changes, an explicit muted flag.

| Sound | Source | Trigger and gain |
|---|---|---|
| Room tone | 8 s loop, two variants (room, bath) | by the room under the body (`aaa/unit_frame.gd:181-186`), −38 dBFS |
| Footsteps | 4 surfaces × 4 takes | one step per 0.62 m walked; volume from the stride amplitude; ±6 % pitch. Surface from `rooms[*].audio.floor` (`wood`, `tile`, `stone`, `balcony`), derived from the room's floor finish class |
| Door latch, slider roll, curtain swish | short clips | door progress leaving or reaching 0, slider and curtain travel changing (`foundation/habitat/habitat.gd:256`, `foundation/habitat/habitat.gd:264-268`) |
| Balcony city and breeze | 12 s stereo loop | gain = `max(outdoors, open fraction of the nearest slider or window × proximity)`; a low-pass opens with the same fraction. Derive openness from authored endpoints. For today’s parked-open slider it is `1 − progress`, for a closed-at-rest window it is `progress` |
| Tap and shower | loop, positional | while the item is on (`foundation/habitat/habitat.gd:209-211`) |

- **Assets:** `foundation/audio/synth.py` generates every clip deterministically (filtered noise for tone, breeze and water; damped resonators for steps and clicks). Licence-clean and reproducible. Budget ≤ 0.5 MB as Ogg Vorbis. No GPU cost.
- **Web audio.** Keep the single-thread export. [Godot's default Web sample playback](https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_web.html) lacks bus effects and has positional limitations. Use a HUD-owned Web Audio graph with a private gain, filtered beds and positional mono sources driven by local listener/emitter updates from `host_web.gd`. Load only sanitised local clips, with a tested Safari-decodable format such as short PCM WAV when Vorbis is unsupported. Include clip bytes in the pack and pass them through the local adapter, with no new public extensions. Budget transport, transient copies and decoded buffers. Native uses private Godot players. Keep audio clocks and positions synced on jumps, new rooms and toggles.
- **Activation and mute.** Keep a visible accessible mute control in the compact dock and key N. In a [trusted gesture](https://developer.mozilla.org/en-US/docs/Glossary/Sticky_activation) inside the iframe, create or resume the **actual** AudioContext synchronously before awaiting anything (touchend or pointerup for touch, click or eligible keydown). The parent enter button, synthetic input or a deferred game tick cannot guarantee activation. The existing `TourStage.tsx` iframe does not delegate autoplay. No autoplay dependency. Confirm running state, retry on subsequent gestures after denial or interruption and show muted until successful. Never override an explicit mute. No sound during load or pending pause.
- **Pause.** Silence immediately on the first pause reason, including modal, hidden, blur and host, cancel stale one-shots and resume current loops only after all reasons clear, respecting mute and context state. Release players and graph on teardown.
- **Bridge:** no change to `mirasa.tour/1` in this plan. `tour.state` rejects unknown keys (`contracts/mirasa.tour-bridge-1.md:36`, `contracts/mirasa.tour-bridge-1.md:65`), so host-driven mute would need a typed extension message later (§6, D6).

#### 1.8.3 Camera and movement feel

| Change | Today | Design |
|---|---|---|
| Walking pace | 1.78 m/s (`aaa/main.gd:622`) | `feel.walk_speed`, default **1.25 m/s**. Desktop Shift restores 1.78. The momentum model is unchanged |
| Stride bob | none | vertical `0.010 m × stride × sin(phase)`, lateral 0.004 m at half frequency, phase advanced by distance. Applied after collision, as the rail lean is (`aaa/main.gd:623-630`), so the collision point never bobs |
| Reduced motion | not consulted for the camera | bob and eased poses off when `prefers-reduced-motion` is set (the HUD already reads it at `web/godot-controls.js:1069`) or `--reduced-motion` natively |
| Sit and lie | camera snaps (`foundation/habitat/habitat.gd:196-200`) | 0.4 s ease-in-out of position and orientation; look input held during the ease; `pose_changed` fires at the end. `leave()` stays instant for view jumps (`foundation/habitat/habitat.gd:174-181`) |
| Wall slide | per-axis test (`aaa/main.gd:625-626`), which can stick against a rotated door leaf (`aaa/unit_frame.gd:221`) | keep the per-axis test; when both axes fail against a rotated blocker, project the step on the blocker's tangent. Radius stays 0.184 m |

Maintain a separate unbobbed, unleaned body pose for walking, door guards, stride distance and return position. Render offsets never accumulate. Give the pose transition exclusive camera ownership, including stand-up. Freeze elapsed time on pause, cancel on jumps even while paused, reset movement and validate the entire ease against geometry. Keep the existing guard on the return pose. A tangent slide must pass the same swept clearance test as a normal step.

#### 1.8.4 One-handed tap-to-walk (`pathfind.gd`)

- **Lattice.** The 5 cm reachability grid that `--test` floods with the real walk radius (`aaa/main.gd:721-735`) is computed **offline** by the compiler and shipped in `frame.nav` as a run-length bitmask with a clearance distance field, origin, cell size, dimensions and floor IDs. Include permanent blockers and floor boundaries only. Rasterise current dynamic blockers expanded by body radius separately, updating on motion, including parked and fully open states. Building it in GDScript at boot would cost about ten million box tests on a phone.
- **Search.** A* on the 8-connected grid, octile heuristic, no corner cutting, with a small cost for low clearance so paths centre themselves in doorways. Bounded to 40,000 expansions.
- **Smoothing and steering.** String-pull only with continuous radius clearance against static and live geometry, keeping as many safe waypoints as needed. Steering feeds `stride.move()` with the world direction converted into local forward/right components for the current yaw, so inertia matches the sticks. Yaw eases toward the path at up to 1.2 rad/s unless the user is dragging to look.
- **Dynamic blockers.** Each step is still tested with `unit.blocked()` against live door and slider colliders (`foundation/habitat/habitat.gd:228-229`, `foundation/habitat/habitat.gd:238-242`). A blocked step triggers one re-plan; on failure the ring turns amber and the HUD prompts "Mở cửa trước" only for a known closed door.
- **Input.** One owner per pointer. DOM buttons, modals and both captured sticks (`web/godot-controls.js:762-795`) consume their gestures including release. Track canvas candidates by pointer ID, viewport-adjusted coordinates, duration and **maximum** travel (10 CSS px threshold). Latch drag-to-look, left-region movement or held-prop tilt once claimed. Cancel tap candidates on second contact, pointer cancellation, pause or focus loss. Suppress duplicate emulated mouse events. Preserve simultaneous walk and look.
- **Tap priority.** While seated, holding, transitioning or paused ignore background taps. Preserve explicit F/action for stand and place. Otherwise measure mode exclusively consumes taps, then an unobstructed `habitat.pick(pixel, false)` takes priority, then only a first visible walkable floor hit may walk. Use the shared surface query in §1.8.5. A ray through furniture, glass, a closed door or a wall must never target the floor behind it. Snap within 0.4 m on the same connected surface with a clear segment.
- **Cancel.** Stop navigation and residual stride on manual movement, interaction, mode change, new destination, jump, focus loss or pause. Re-plan against refreshed dynamic occupancy on path invalidation. Bound search per frame and discard stale results. Distinguish unreachable or exhausted searches from a known closed door.
- **Destination ring.** A 0.18 m unshaded ring 2 mm above the floor that fades on arrival; static under reduced motion.
- **Bridge.** No new messages. Room changes continue to emit the existing optional `tour.room` event.

#### 1.8.5 Tape measure and furniture fit (`measure.gd`)

- **Mode.** Dock button and key T. Require a standing player with empty hands. Suspend object prompts, F/use and walking taps, preserve look, exit on Escape or jump, and restore all hidden geometry and interaction state on exit. Keep commands local and ignore text-entry, modal and repeated key events.
- **Hit testing.** Share a compact, tagged triangle BVH or equivalent physics ray query with navigation. Build per room offline or lazily with measured peak memory and first-use latency. Include actual finished floor heights, wall faces, cabinetry, worktops, staged furniture and transformed moving leaves. Query in the camera's current viewport and unit coordinates, refresh moved and hidden nodes, exclude markers, ghosts, exterior scenery and walk-only colliders. A nearer non-measurable visible obstruction blocks selection. Handle glass and animated curtains as blockers using current geometry or conservative proxies. Never measure through them. For physics queries queue input into the physics step and avoid stale camera or collider transforms.
- **Two-tap tape.** Tap A, tap B. A line with end caps and a label showing both units: `2,34 m · 234 cm` in Vietnamese, `2.34 m · 234 cm` in English. Report true 3D metric distance between finished-surface points. Offer visible, reversible edge or axis snapping only within 3 cm and 3°, retaining valid surface hits. Keep unsnapped values available. The last three measurements stay visible.
- **Fit ghosts.** Presets: Queen bed 1.6 × 2.0 m, King bed 1.8 × 2.0 m, three-seat sofa 2.2 × 0.95 m, desk 1.4 × 0.7 m, overridable in `frame.measure.presets`. Each preset also specifies height, clearance and access side. A translucent box follows the floor hit, rotates in quarter turns and uses fit-specific metric volumes and complete door and slider sweeps. Reject footprints outside the connected floor union, across steps or voids, below insufficient headroom or overlapping visible furniture. Check a continuous 0.6 m access strip connected to reachable space, not isolated empty samples. Loose furniture (`fixtures[*].loose`) can be hidden together with dependent decor and removed from fit queries while movement is locked. Never remove real collision barriers. Keep loose instances independently addressable despite room batching.

  | State | Rule | Label (vi / en) |
  |---|---|---|
  | green | valid footprint and reachable 0.6 m access strip | Vừa / Fits |
  | amber | valid footprint without that access | Chật / Tight |
  | red | invalid footprint, collision or insufficient headroom | Không vừa / Doesn't fit |

- **Accuracy badge, always visible in the mode.** Driven by the approved `frame.plan.status`, checked against the separately built manifest (`ops/mirasa-ops/src/bundle.mjs:326-341`). The tour cannot fetch `bundle.json`. Show "Mặt bằng đã đối chiếu" when verified, "Ước tính · chỉ để tham khảo" otherwise. Mark dimensions estimated independently of sheet verification, particularly for area-fit scaling. Measuring furniture always adds "Nội thất: ước tính". Localise mode guidance, errors, ring prompts, presets, units, accessibility names, captions and late locale changes in VI/EN on both platforms. This honours the standing statement that dimensions are not survey data (`aaa/README.md:3`).

#### 1.8.6 Reflections on WebGL2

Verified on 4.7.2: the Compatibility renderer honours `ReflectionProbe` (§0.3, item 3). Two strategies were weighed.

| | Native `ReflectionProbe` in Compatibility | Baked box-projected cubemaps in the surface shader |
|---|---|---|
| Start-up cost on a phone | six scene renders per room at load | none |
| Time of day and light switch | re-render on change (today the probes are nudged to refresh, `aaa/main.gd:447-448`) | two baked sets mixed by the same `sky_light` and `lamp_light` uniforms |
| Per-mesh probe limits | applies; the interior is one mesh instance (`aaa/mesh.py:395-400`) | none |
| Determinism for visual regression | depends on the device | identical everywhere |

**Decision:** baked cubemaps on Web and any Compatibility run; native probes stay on Forward+ (`aaa/main.gd:399-408`).

Implementation:

- Assign static primitives to a room or sub-box at compile time, splitting shared spans as needed for concave rooms. Preserve separate moving, loose and mirror nodes. Key material instances by finish, bake page, probe and lighting variant, replacing the current `[m,inside]` cache. Reassign carried and placed items by position. Provide a nearest valid probe fallback at boundaries. Never bind the entire apartment's probes to one draw.
- Reflect the incident view vector about the **normal-mapped** normal in a common unit coordinate frame. Reconstruct the tangent-space normal explicitly for this calculation. Intersect the ray with the box using guarded slab tests for parallel directions, then sample along `exitPoint − captureOrigin`. Use the unprojected direction for invalid or outside intersections. Check face conventions with six labelled axes, mirrored views and nonidentity world transforms.
- Pack each room's two filtered cube sets into **one** linear data texture with explicit face, response and roughness rectangles, cross-face padded borders and no automatic mips. Sample two adjacent roughness levels per response and interpolate decoded linear radiance. Use bounded RGBM with a verified range, or per-response scaled RGB, avoiding interpolation of packed multipliers as colour. The v10 frame has ten probe boxes for nine rooms. Ten boxes × two sets × six 128² RGBA8 faces × 4/3 already cost 10.49 MB **before** padding and atlas waste. Start at 64² on mobile. Count every resident page.
- Weight the sum of the two responses by the matching sky and lamp uniforms, roughness, Fresnel from dielectric/metal F0 and visibility. Add to linear EMISSION as in §1.6. Suppress duplicate indirect environment specular on this variant only (verify with a bright test sky, disable the environment reflection source on Compatibility if necessary). Preserve direct highlights, Forward+ probes and planar mirrors, including the separate layer and active viewport.
- **Link budget.** Three finish samplers + light + tint + one probe atlas = six custom fragment samplers. Pano and mirror use separate shaders. Query actual WebGL2 per-stage and combined limits and count Godot-reserved texture units and active linked samplers including shadows and environment. Test minimum 16-fragment-unit devices for compile/link, aliasing and draw errors. If a variant exceeds the remaining budget, fold ORM to scalars and/or use constant tint for qualified charts. Never silently lose reflections.

#### 1.8.7 Phone texture memory

**Cause.** The scene is shipped as a raw `.bin` and parsed at run time (`aaa/main.gd:201`), included through the export filter `*.bin,*.json` (`aaa/export_web.py:58`). No texture passes through Godot's importer, so `import_etc2_astc=true` (`aaa/export_web.py:50`) and the two `vram_texture_compression` options (`aaa/export_web.py:66-67`) do nothing. Every map is decoded to RGBA8 with mips: 237.6 MB plus about 31 MB of skies.

**Design.**

1. **Textures leave the GLB.** Import finish maps, skies and pano with explicit settings, mipmaps and tested normal/ORM channel conventions. Stage a geometry-only scene with preserved node and surface IDs. Rehydrate named materials **before** GI voxelisation, film, glass, drape and shader setup. Replace Habitat's scan for a `grey` texture with an explicit weave binding. Verify tangents, UV2, no importer-generated LOD/unwrap, seam accuracy and winding. Use a texture-free raw geometry fallback only if it passes the same tests.
2. **One selected pack per boot.** Build clean isolated projects/presets with the same pinned JS/Wasm template, different resource imports and verified export remaps. Keep `index.pck` as the required portable low-memory pack (§2), plus `unit.mobile.pck` (ETC2/EAC only) and `unit.desktop.pck` (S3TC family, with any additional formats declared explicitly). Start mobile finishes at 512² with limited 1024² hero maps and desktop at 1024². Disable high-quality variants that would silently select ASTC or BPTC. Inspect every exported format, including normal maps that may use RGTC, and require the corresponding extension or change the import. Use a native Metal preset proven on the pinned Mac, independent of browser selection.
3. **Capability selection.** WebGL2 alone [does not guarantee ETC2](https://developer.mozilla.org/en-US/docs/Web/API/WEBGL_compressed_texture_etc). Probe a disposable WebGL2 context before engine start. Check exact extensions, compressed format enums, size limits, representative upload/sample and engine feature/remap compatibility. An ASTC-only result cannot select ETC2, nor BPTC select S3TC. Check sRGB and RGTC separately where used. Prefer tested native S3TC on desktop Chrome/ANGLE and ETC2 on verified mobile paths. Safari, Apple GPUs and ANGLE can expose different or emulated subsets. Extension presence cannot prove native storage. Use the portable pack on unqualified, ambiguous or unsupported combinations. Release the probe context. Confirm actual Godot uploads, material colours and peak memory on each supported path, without assuming a missing format transparently decompresses.
4. **Portable fallback.** Use reduced-resolution ordinary lossless imports (start at 256², selected 512²), smaller skies and pano, and scalar finishes, budgeted as decoded RGBA8 with all mips. Keep the same geometry, lightmaps, controls and probe shading. Never load two packs into one live engine. On startup format failure allow one clean portable restart with the same route and bridge lifecycle. Persistent failure follows the existing boot-error flow.
5. **Constant maps.** Drop ORM only if **each** channel is effectively constant and preserve its separate scalar including AO. Use identical numerical-map settings across families. Basis remains excluded on the measured pin. Requalify all imports, presets, worklets, loader and device matrix before a Godot upgrade including 4.8.

**Budget (estimate, gated in §3):**

| Item | Mobile pack | Desktop pack |
|---|---|---|
| Finish maps (12 finishes) | ≈ 10 MB | ≈ 34 MB |
| `light` + `tint` atlases | ≈ 18 MB | ≈ 18 MB (2048² lossless) |
| Pano, cubemaps, skies | ≈ 12 MB | ≈ 20 MB |
| **Texture total** | **≤ 48 MB** (ceiling 64 MB) | ≤ 96 MB (ceiling 128 MB) |

The portable pack must pass the mobile ceiling too. These are targets for resident asset textures. Separately account for JS/Wasm heap, staging and upload copies, scene buffers, shadow maps, mirror and screen targets, DPR and gallery images. Bound render scale and release temporary data. Reject memory pressure reloads, context losses and silent expansion beyond budget in the actual browser.

### 1.9 `units/<unit-id>/`: declarative data and the ZR3-1615 migration

#### `mirasa.unit-blueprint/2`

Illustrative authoring fragment only. Zero bounds, placeholders and missing referenced objects are invalid in real data. Ship complete validated examples with T1.

```json
{
  "schema": "mirasa.unit-blueprint/2",
  "unit": { "id": "vn-hn-vop-zr3-1615", "title": { "vi": "…", "en": "…" },
            "building": "…", "address": "…", "floor": 16, "unit": "1615", "elevation_m": 48.0 },
  "evidence": {
    "plan": { "status": "verified", "source": "…", "sheet": "…", "stack": "CH15",
              "crop_xywh": [0, 0, 0, 0], "checked_at": "2026-12-22", "identity_confirmed": true },
    "scale": { "method": "area_fit", "area_m2": 74.6, "metres_per_pixel": 0.0115 },
    "handedness": [
      { "fixture": "bed2_wardrobe", "feature": "shelf", "side": "left", "anchor": "living_bed2",
        "sources": [{ "video": "walkthrough.mp4", "t": [98, 100] }, { "photo": "…" }],
        "confidence": "high" }
    ],
    "assumptions": ["…"]
  },
  "shell": { "ceiling_height": 2.78, "wall_thickness": 0.12, "baseboard": { "height": 0.084 } },
  "rooms": [
    { "id": "living", "name": { "vi": "Phòng khách", "en": "Living room" }, "kind": "living",
      "min": [0, 0], "max": [0, 0], "floor_y": 0, "indoors": true,
      "finishes": { "floor": "floor.main", "walls": "wall.paint", "wall_tile": null },
      "lighting": { "downlights": "auto", "strips": [] } }
  ],
  "openings": [
    { "id": "living_bed2", "kind": "door", "style": "flush", "wall_axis": "x", "wall_coord": 0,
      "center": 0, "width": 0.9, "from_room": "living", "to_room": "bed2", "hinge": -1, "swing_dir": 1 }
  ],
  "fixtures": [
    { "id": "bed2_wardrobe", "type": "wardrobe", "style": "hinged", "room": "bed2",
      "pos": [0, 0], "size": [1.73, 0.6], "yaw_deg": 180, "mirror_x": true,
      "anchors": [{ "feature": "shelf", "near": "living_bed2" }],
      "finishes": { "carcass": "joinery.dark", "doors": "joinery.light" },
      "params": { "doors": 3, "shelf_return": "quarter_round" }, "loose": false }
  ],
  "props": [
    { "id": "console_vase", "type": "vase", "preset": "ovoid_wide", "on": "foyer_console.top",
      "finish": "accent.wine", "movable": true, "wall": 0.004 }
  ],
  "tour": { "views": [], "walks": [] }
}
```

Differences from `mirasa.blueprint/1` (`pipeline/blueprint.py:150`):

- every fixture and opening has a stable `id`, so evidence, anchors and props can refer to it;
- `anchors[]` generalises `shelf_door` to any handed archetype;
- `finishes` reference palette **roles**; colours live in `palette.json`;
- `props` are first-class and declare `movable` and wall thickness;
- `evidence.handedness` is the machine-readable form of the table at `docs/BLUEPRINT_PIPELINE.md:76-82`;
- room names and view labels are bilingual in the data instead of being derived from IDs (`ops/mirasa-ops/src/bundle.mjs:89-94`);
- `exterior.view_corridor` moves to `exterior.json`.

`palette.json` maps each role to `{class, base_rgb, grain_deg, scale_m, sample: {photo, polygon, neutral}, confidence}`. `photos.json` is the gallery manifest (`aaa/photos.py:13-33`) with Vietnamese and English labels. `foundation/tools/migrate_blueprint.py` converts v1 files deterministically, and `pipeline/trace_plan.py` gains a v2 emitter beside `compile_trace()` (`pipeline/trace_plan.py:15-63`).

#### Required v2 contracts

- **Schema and migration.** Close each object schema, discriminate variants by kind/style and reject unknown fields, non-finite metrics, duplicate or dangling IDs, cyclic supports, unsafe file references and invalid dimensions. Resolve media IDs only beneath the authorised input root, rejecting traversal and links. Generate registry schemas, templates and validator fixtures in T1. Keep v1 validation and rendering available via adapters. Make the converter non-destructive, deterministic and fail with an unmapped-field report. V1 lacks palette samples, much handedness evidence and all implicit props. Supply those through a reviewed unit-specific **data** overlay, never guessed proof, per-unit code or silent defaults.
- **Geometry.** Each room uses either finite `min/max` bounds with positive extents or connected non-overlapping `rects[]`. Flatten rectangles with the same logical room ID for UnitFrame and preserve label positions, map bounds, heights and tile roles. Subtract internal edges. Check footprint containment against the union including returns. Preserve v1 world-axis `size`, floor-relative placement, centred local +Z front, quarter-turn yaw, reflected local X before yaw, and declared height scaling. Express independent local sides before reflection and compare transformed features to evidence in a declared reference view or axis. The demo L uses orthogonal pieces, with building rotation applied via the root transform.
- **Openings and handedness.** Record boundary axis/coordinate, centre, width, height, sill, rooms or exterior, passability, glazing, landing/rail and curtain parameters. Require signed hinge along increasing wall tangent and signed swing with the v1 axis correction (`aaa/interior.py:181-194`), or active panel, travel vector and fixed barrier for sliders/windows. Preserve initial states including closed entry and parked balcony slider. Translate `sliding_balcony`, glazed doors and implicit hinge defaults explicitly. Map `shelf_door` to a near-opening anchor with the same-room and nearer-end tests. Map `rain_shower.recessed` and `drain_side` independently from handset, hinge and glass. Support near/far or signed side relative to an explicit datum for features without a nearby opening. Require feature-level evidence for openings and fixtures alike.
- **Bindings.** Translate all 14 legacy kinds and both premium variants, including desk hand, `vanity_mirror` → basin/mirror and oval versus rectangular panels. Declare independent mirror plane centre, normal, size, shape and room, including free-standing panels. Emit transformed node IDs, colliders and sweeps, pivots, handles, signed angles, sliding deltas, water outlets/endpoints, seat/lie eyes and targets, film and lighting bindings. Preserve the complete Habitat contract. Give props a support slot plus local offset and yaw or a free placement, profile/style, grip, base, clearance and landing metadata. Include the remote, lidded teapot, shelf and table decor. Preserve nested finish assignments, including separate brass bands. Validate actual exported features, pivots and interaction node resolution after import.
- **Runtime projection.** Compile bilingual views to the existing ordered `[id, eye, target, fov]` tuples plus an ID-keyed label map consumed by HUD and ops (the current ops tuple path derives English). Compile room names to the string expected by UnitFrame plus localised labels, and gallery items to `{src, label, label_vi, view}` with final digests. Supply nonempty valid spawns, per-room view mapping, walks, defaults, bounds and map inset. Validate unique bridge IDs, references and the complete serialised `tour.ready` envelope ≤16 KiB in both locales before export. Replace fixed HUD room labels and unconditional verified loading text. Generate plan status and separate dimensional confidence once from evidence and compare shell, frame, both ops publish paths and final manifest. Fail on a false upgrade or mismatch.
- **Private versus published data.** Keep raw evidence, private identity, capture metadata, source paths, masks and contact sheets out of versioned public artifacts. Use opaque references to access-controlled media and a clean allowlisted export staging tree. Compile a minimal public frame for **all** packs and HTML. `aaa/main.gd:140-144` passes the entire runtime spec to JS. Never copy authoring JSON wholesale. Omit local paths, private unit number, site title/address and coordinates from masked output, including plan pixels, labels, node/resource names, screenshots and filenames. Audit extracted pack contents and embedded images, not just the outer file list. Use text-safe DOM bindings.
- **Identity.** Keep opaque per-publication route keys, property storage ownership, `site.id` and manifest origin `listing_key` distinct (§2 and domain §1.6). Remove the pilot default from new ops builds in T1. Preserve existing validated job/pilot provenance and immutable legacy manifests. New masked publication requires server-reserved alias/site validation in **both** handlers. If unavailable keep the result local and publication disabled. Never derive identifiers from a unit or rewrite a hashed manifest.

#### ZR3-1615 migration proof

| ZR3 knowledge in code today | Location | Where it lives after migration |
|---|---|---|
| Default blueprint and output volume | `aaa/mesh.py:13-16` | CLI arguments; no defaults |
| Thirty finish colours and scales | `aaa/interior.py:44-85` | `units/zr3-1615/palette.json` |
| Sampled floor and tile tones | `aaa/surface.py:70`, `aaa/surface.py:96-99` | `palette.json` samples |
| Fourteen hand-modelled fixtures | `aaa/interior.py:1218-1239` | kit styles, selected by `type` and `style` |
| Wardrobe shelf collider and decor vases | `aaa/interior.py:1080-1081`, `aaa/interior.py:1259-1260` | wardrobe archetype; `props` |
| Fridge wordmark | `aaa/interior.py:964` | `badge: null` |
| Landing outside the entry | `aaa/interior.py:284-295` | `landing` archetype with parameters |
| Auto downlights and ceiling cassette | `aaa/interior.py:437-449` | `rooms[*].lighting` and `ac_cassette` fixtures |
| Mirror placement per fixture kind | `aaa/interior.py:1263-1286` | emitted by `basin_mirror` and `vanity` |
| Procedural courtyard and skyline | `aaa/city.py:160-308` | `units/zr3-1615/exterior.json` |
| Scene file name | `aaa/mesh.py:404`, `aaa/build.py:126` | `unit.glb` |
| Verifier's shelf vases, surface heights, tower levels | `aaa/verify.py:214-225`, `aaa/verify.py:143-156`, `aaa/verify.py:229-254` | generic checks from archetype descriptors (§3) |
| Default listing key containing 1615 | `ops/mirasa-ops/src/bundle.mjs:134-135` | required resolved provenance (T1, ops-owned) |

**Fidelity gate for the migration.** Freeze a clean legacy compile from the same source, settings and input hashes as the measured v10, plus a post-T1a reference. Diff T1a separately, allowing only named closure, shading and trim fixes. Compare T1c against the corrected reference by stable semantic IDs, preserving colliders, interaction anchors, views, routes, material assignments and world geometry within 1 mm independent of vertex ordering. Record the explicit badge removal. No blanket geometry exception. Keep v9 as a historic visual comparator. After T2/T3 compare all reference views (including mirror probes) on Metal and Compatibility to the baseline and private owner photos. Rebuild v11 from versioned unit data plus pinned assets and authorised media alone. Never import legacy code in the migrated compiler.

---

## 2. Delivery and wire size

### 2.1 What is wrong today

1. **The scene pack has no guaranteed transport compression.** `.pck` is served as `application/octet-stream` (`ops/mirasa-ops/src/bundle.mjs:55`), with no guaranteed compression. Identity costs 43.8 MB versus 19.6 MB at measured q9.
2. **The engine is treated as listing content.** `index.wasm` is identical for every listing built with one template, yet it sits inside each bundle, is gated, and may require revalidation even on repeat visits under `private, no-cache` (`app/src/lib/storage/media-handler.ts:41`).
3. **Nothing is cacheable**, by design, for content that must be revocable (`docs/DOMAIN_AND_ATUM_ARCHITECTURE.md:828-840`).

### 2.2 Design

```mermaid
sequenceDiagram
  participant B as Browser
  participant E as Cloudflare edge
  participant A as App on tours origin
  participant S as Object store
  B->>E: GET /tours/key/sha/godot/index.html
  E->>A: forward, never cached
  A->>S: gate lookup, then index.html
  A-->>B: 200 no-store, or 404
  B->>E: GET /engine/id/index.wasm
  Note over E: public immutable, served from edge
  E-->>B: 200 br, immutable
  B->>E: GET /tours/key/sha/godot/unit.mobile.pck
  E->>A: forward
  A->>S: gate lookup, then .br sidecar
  A-->>B: 200 br, private no-store
```

**A. Engine runtime on a shared, ungated, immutable path.**

- Path: `https://<TOURS_ORIGIN>/engine/<engine-id>/index.{js,wasm,audio.worklet.js,audio.position.worklet.js}`.
- These files contain no listing data. They are the engine subset of what `mirasa-ops` counts as initial payload (`ops/mirasa-ops/src/bundle.mjs:23-31`).
- Define the ID as SHA-256 of canonical JSON mapping the four exact basenames to their identity SHA-256 digests. Keep `engine.template_sha256` for the actual pinned template archive digest. A separate trusted release task extracts the four files from a clean pinned export, creates and verifies Brotli variants, uploads write-once under `public/engine/<id>/` and records an approved inventory. Check hashes of existing objects, reject mismatches, retain prior versions for rollback. **Never promote an operator-supplied bundle into this ungated namespace.** The listing publisher has no write access to it.
- Keep identity engine files including both worklets in the v1 inventory. Compare them and the generated shell references against the trusted release inventory before publication. Only enable shared mode after all four approved URLs work. Keep executables out of the account origin.
- On the tours host only, middleware and the route independently require GET/HEAD, a canonical lowercase 64-hex approved ID and one exact filename, with ambiguous paths, alternate hosts, direct sidecars and unknown objects denied uncached. Strip cookies, authorization and spoofed forwarding headers. Use a dedicated key builder restricted to that inventory. Never broaden `buildPublicTourKey`. Successful engine responses alone get `public, max-age=31536000, immutable`, correct original JS or Wasm MIME, `nosniff` and negotiated encoding.
- Generate a same-origin script source `/engine/<id>/index.js` and `executable: "/engine/<id>/index"`. **Always set `mainPack` to the selected bare relative filename**, including `index.pck` in T1. The pinned loader's `startGame` otherwise fetches `<executable>.pck` from the ungated path. Its `locateFile` derives both worklets and Wasm from the executable. Key `fileSizes` by the exact Wasm and selected pack request strings with **decoded** lengths. Test progress to completion with encoded and identity responses. Keep blueprint, gallery and pack requests relative to the gated document. Reject unknown template shapes.
- Preserve the iframe sandbox with scripts and same-origin enabled, no-referrer, shell CSP `frame-ancestors <APP_ORIGIN>`, exact nonce/source/origin checks and framed-only `/hosts.json`. No cross-origin asset fetch, CORS relaxation, credentials or service worker. For standalone Tailscale `/tourN/` and local hosting generate a separate relative shell with `index.js`, executable `index` and relative packs. No bridge discovery when top-level. Freeze each shell **before** hashing.

**B. Listing sidecars and negotiation.**

- Preserve the five identity files required by both `ops/mirasa-ops/src/verify-export.mjs:16-22` and `app/src/lib/storage/bundle.ts:117-123`, especially a working `godot/index.pck`. T2 adds both named variants atomically. Generate Brotli siblings for the selected set of pack files and `index.html` only. Never reference a `.br` URL from the shell.
- The v1 schema permits a separate `files[]` entry per sidecar with its own path, encoded bytes, SHA-256 and `application/octet-stream`. **Both** the ops extension allowlist and the app Zod refinement (`app/src/lib/storage/bundle.ts:158-163`) currently reject them. Extend each with just the enumerated sibling pairs, never a blanket extension. Preserve old sidecar-free v1 manifests and immutable hashes. Reject duplicates, orphans, symlinks, unknown variants and nested encodings. `keys.ts` already accepts dots and falls back to octet-stream. Block direct sidecar access in all public media routes, including aliases.
- Validate locally in `verify-export` and at the server trust boundary in **both** pilot and job publication paths. Before activation verify compressed length and hash and stream-decode against the independently verified identity length and digest, with hard input, output and aggregate limits. Bind validation to the exact immutable promoted versions, recheck copied bytes before pointer commit and reject staging swaps. Test decoding mismatches and failed publication without disturbing the prior bundle. Keep stored objects raw without implicit transport encoding.
- Resolve the opaque listing route key and exact current SHA through the authoritative lookup. Validate the returned route, property-owned canonical prefix and identity membership **before** any HEAD, conditional, range or sidecar read (`app/src/lib/storage/media-handler.ts:166-205`). Only then select a verified sibling from that same inventory and prefix. Never infer a property ID from the URL or share an authorization decision across co-listings.
- Parse Accept-Encoding including weights, wildcard, explicit refusals and identity. Choose an acceptable representation, default identity when unspecified, and send uncached 406 if none qualifies. Force identity for Range, preserving existing 206/416 handling. Apply selection before HEAD and If-None-Match. Use the selected object's length and strong digest ETag, original MIME and security headers (including HTML CSP), `Content-Encoding: br` only for Brotli and `Vary: Accept-Encoding` on both variants including 304. Never return an identity 304 for a compressed validator. Apply the same representation rules to engine files.
- Exclude these routes from additional Next/Caddy compression (`infra/asus/Caddyfile.example:56-80`) and prevent proxy-injected encoding negotiation. [Cloudflare rewrites Accept-Encoding](https://developers.cloudflare.com/fundamentals/reference/http-headers/) on origin requests. Preserve the actual client preference through a trusted edge rule or Worker that overwrites any client-supplied internal header, with cache separation by negotiated representation and transformations disabled. If this cannot be verified, keep identity delivery on that route until safe. Test direct origin and real Tunnel responses for `br`, `br;q=0`, identity, ranges, validators, lengths, decoded digests, single encoding and correct cache behavior. Do not infer edge delivery from localhost.
- Preserve `initial_bytes` as a conservative cold-load disclosure for the largest selectable **identity** path, summing one pack, the runtime once, HTML, blueprint and startup imagery including the backdrop. Report compressed cold and engine-warm transfers separately in verification, never sum all packs and sidecars. Measure actual requests including worklets. Lazy-load the remaining gallery.

**C. Revocation and activation.**

1. T1 builds and verifies both profiles locally. Keep legacy production output until the isolated delivery integration in §5 has landed **after E3/E4**. No sidecar manifest or shared shell is published to an older app.
2. Follow `docs/DOMAIN_AND_ATUM_ARCHITECTURE.md:828-854` for **all** gated assets, even public ones. Enforce `private, no-store`, `noindex, nofollow`, dynamic lookup, CDN bypass and no persistent Next cache regardless of `GATED_MEDIA_CACHE_CONTROL`. Keep errors, redirects and discovery uncached and `bundle.json` inaccessible. Purge legacy variants at cutover. A browser's fresh immutable response bypasses revalidation even if the CDN is bypassed. D1 cannot relax this without a separate architecture decision.
3. Exercise public and unlisted links, private denial (session-checked safe stills only), pause, route rotation, SHA rollback, withdrawal and property-wide takedown across aliases, co-listings, variants, HEAD, conditional and Range. Recheck warmed clients and edge. Revocation blocks future reads, never recalls downloaded bytes. Retain old readers for rollback and disable new publication first if delivery fails.

### 2.3 Payload reductions by slice

| After | Pack on the wire | Engine on the wire | First visit | Repeat visit or another listing |
|---|---|---|---|---|
| Today | 43.8 MB raw | 10.1 MB (edge gzip) | **54.2 MB** | 54.2 MB |
| T1: brotli + shared engine | 19.6 MB (**measured** at q9) | 6.9 MB (**measured** at q11) | **26.5 MB** | 19.6 MB |
| T2: exterior deleted, pano and cubemaps added, textures budgeted (mobile pack) | ≈ 15 MB | 6.9 MB | ≈ 22 MB | ≈ 15 MB |
| T3: de-subdivision, `COLOR_0` removed, lightmap atlases added | ≈ 13 MB | 6.9 MB | ≈ 20 MB | ≈ 13 MB |
| T4: audio | ≈ 13.5 MB | 6.9 MB | **≈ 20.5 MB** | ≈ 13.5 MB |

These are **estimates** for a Brotli-capable delivery path after activation, excluding small shell assets. Only individual file sizes marked measured are observations. T1 alone cannot meet final T3 budgets. Include all startup requests for pass/fail. The actual edge may encode differently. Their basis: geometry compresses about 4× under brotli (31.7 MB of float geometry accounts for about 7.6 MB of today's 19.6 MB); removing the exterior drops 6.08 MB raw geometry and 3.30 MB of JPEG; de-subdivision and attribute removal take lit geometry from about 22 MB to about 10 MB raw.

### 2.4 Final budgets asserted by the gate (portable uses mobile limits)

| Budget | Mobile pack | Desktop pack |
|---|---|---|
| Scene pack, transfer size | ≤ 16 MB | ≤ 24 MB |
| Engine, transfer size | ≤ 7.5 MB | ≤ 7.5 MB |
| First visit, excluding gallery photos | **≤ 24 MB** | ≤ 32 MB |
| `unit.glb` raw | ≤ 14 MB | ≤ 14 MB |
| Drawn triangles | ≤ 450 k | ≤ 450 k |
| Each gallery photo | ≤ 600 KB, long edge ≤ 2560 px | same |

---

## 3. Quality gate: `foundation/verify.py`

One command, `foundation/verify.py --unit units/<id> --build <dir>`, exits non-zero on any failure and writes `verify.json` and `compare/`. It supersedes `aaa/verify.py`, whose checks are ZR3-shaped in places (`aaa/verify.py:214-225`, `aaa/verify.py:229-254`). Every check has an ID so the skill can refer to failures.

### 3.1 Structure and navigation

| ID | Check | Method |
|---|---|---|
| B1 | Blueprint, palette, exterior and photo manifests validate against their JSON Schemas | `jsonschema` |
| B2 | Rooms do not overlap; each room’s pieces are connected, interior openings fit shared boundaries, exterior openings fit exposed edges, openings do not overlap and passable edges connect the graph | existing logic (`pipeline/blueprint.py:113-146`, `pipeline/blueprint.py:158-222`) |
| B3 | Every interior door and arch leaves a clear passage for the 0.184 m walk radius | corridor of free cells through the opening, not just its centre point (`aaa/main.gd:742-745` tests the centre only) |
| B4 | Every room and walk spawn is reachable on the 5 cm lattice. Each interaction has a reachable eye with line of sight and successful picking | `--test` flood (`aaa/main.gd:721-739`) plus interaction targets |
| B5 | Declared walks are collision-free and room tracking follows them | `aaa/main.gd:746-763` |
| B6 | `foundation/` contains no unit IDs, brand strings or absolute paths; `units/` contains no code | grep lint against the set of unit IDs and a deny-list |

### 3.2 Handedness

| ID | Check |
|---|---|
| H1 | Every asymmetric fixture has explicit boolean `mirror_x`. Each handed feature of fixtures and openings has an explicit orientation and its own anchor or signed datum |
| H2 | The compiled feature (shelf return, drain, hinge, handset, chaise, sink) matches its own declared relation after all transforms. This generalises the wardrobe rule (`pipeline/blueprint.py:104-110`) and the exported-vertex check (`aaa/verify.py:191-228`) using the archetype's own feature descriptor |
| H3 | Every asymmetric feature has an `evidence.handedness` row with at least one source, and two independent sources for `confidence: high` |
| H4 | The compiled plan SVG marks each handed feature, with recorded visual confirmation. Negative fixtures flip shelf, drain alone, handset alone, hinge, slider and mirror across all four yaws |

### 3.3 Prop solidity (the vase class of bug)

| ID | Check | Method |
|---|---|---|
| S1 | No escape through a cavity | Against final transformed GLB indices with actual culling, fire axial, radial, oblique and grazing rays through a sampled inset aperture down into each empty vessel. A miss, wrong component or back-facing first hit fails. Add 2,000 deterministic exterior rays per prop, testing the facing of hits. Skip legitimate exterior misses |
| S2 | Closed oriented components | Weld matching seam vertices within each intended solid at sub-wall tolerance, never across decorations. Require two opposite uses per edge, manifold vertex fans, consistent outward signed volume, no zero-area faces, self-crossings or invalid normals. Check mirrored instances and imported winding conventions |
| S3 | Solid rim, walls and floor | Sample paired liner-to-outer intersections along thickness normals around every ring, lip and underside. Require ≥1.5 mm in final geometry and the specified minimum base. Verify clear bore against the declared profile so a flat lid cannot pass |
| S4 | Complete coverage | Match an independently enumerated inventory of every movable and static vessel to verified primitives regardless of distance, after export. Test sealed parts with S1 exterior rays and S2. Test assembled basins with component checks and leak rays through joints, corners and drains. Exclude tea, lid and trim from hollow-body tests |
| S5 | Dark cavity | Compare deep liner and exterior on a controlled diffuse reference under sky and lamp separately, with preview, vertex and atlas paths as applicable. Deep vase floor ≤60% of exterior with a nonblack reference. For shallow vessels compare to an occlusion reference appropriate to the aperture |

Retain a reproducible legacy fixture and negative mutations for missing floor, inverted liner, pinhole, reflected winding, decorative cover and sealed mouth. Require the legacy console and dining bodies to fail S1 and S2 before conversion. Recheck dimensions, rest/pick/placement transforms and W6 after engine import.

### 3.4 Lightmap

| ID | Check |
|---|---|
| L1 | Every lit, visible triangle has UV2 inside exactly one chart; no two charts overlap |
| L2 | Texel density ≥ 40 texels/m on structural surfaces (Web) and ≥ 90 (Metal); the worst chart is reported |
| L3 | Gutter ≥ 2 texels (Web) and ≥ 4 (Metal) around every chart, and filled |
| L4 | **Dark-seam test:** along every chart edge, a texel is flagged when its sky and lamp values are under 55 % of the median of chart-interior texels within 30 cm on the same plane, the criterion that quantified revision 8 (`docs/REALISM6.md:183`). Inspect all flagged areas and reject any visible wedge, including ceiling, corner and grazing captures after quantisation |
| L5 | On continuous surfaces compare matched edges after import with a black-level tolerance. Require <3% difference, no foreign reads in a sentinel-colour test and no visible tint seams |
| L6 | **Dynamic lighting intact:** in the running Web build, night with lights off against lights on changes a designated lamp-lit patch’s brightness (kitchen for ZR3) by at least 20×, and restores, as `docs/REALISM6.md:159-160` did; all four periods produce distinct histograms |
| L7 | No atlas-lit geometry carries `COLOR_0`. Compare decoded shader output with linear references on both renderers with and without real spots. Reject clipping, NaNs, double pools and visible bands |

### 3.5 Budgets

| ID | Check |
|---|---|
| G1 | Count actual formats, mips, block sizes and fallback expansion, then verify uploads and peaks per §1.8.7. Asset textures ≤64 MB mobile/portable, ≤128 MB desktop |
| G2 | Measure cold and engine-warm transfers per variant against §2.4 with bootstrap dependencies and decoded digests. Test identity separately |
| G3 | Check §2.4 triangles and worst-view draw calls against a pinned device baseline. No raw embedded GLB textures or unexpected software expansion |
| G4 | Bake time and peak memory recorded; fail T3 and final releases above the §1.6 budget |

### 3.6 Media hygiene

| ID | Check |
|---|---|
| P1 | Every gallery JPEG is free of EXIF, GPS, XMP, IPTC, COM and non-ICC APP2 segments, which covers MPF and gain-map payloads, using the same inspector as publishing (`ops/mirasa-ops/src/jpeg-metadata.mjs:77-78`, `ops/mirasa-ops/src/jpeg-metadata.mjs:201`, `ops/mirasa-ops/src/jpeg-metadata.mjs:206`). This runs before export so a failure costs seconds, not a publish attempt (`ops/mirasa-ops/src/verify-export.mjs:263-280`) |
| P2 | Photo file names equal their SHA-256 and match the manifest (`aaa/export_web.py:122-133`) |
| P3 | **Poster is a real video frame or a real photo.** Require source digest and frame timestamp or approved photo ID, plus a reproducible crop and encode matching the final bytes. Use perceptual matching against the sanitised walkthrough, gallery and render set as a supplemental check. `ops` only checks that a poster exists and is clean (`ops/mirasa-ops/src/bundle.mjs:235-244`) |
| P4 | Pano privacy: require digest-bound review under §1.7. Inspect projection, reflections, gallery, poster, OG and video. Automated checks only supplement review |
| P5 | No brand wordmark geometry unless `badge` is explicitly set with a recorded permission note |
| P6 | The Godot boot splash is disabled and the stock artwork is absent from the shell (`aaa/export_web.py:38`, `aaa/export_web.py:102-107`) |

### 3.7 Run-time acceptance (Chromium, WebGL2)

Built on the existing suites: the live suite (`aaa/godot-web-test.mjs:14`) and the bridge suite T1–T8 (`aaa/godot-web-test.mjs:514`, `aaa/godot-web-test.mjs:917-1326`).

| ID | Check |
|---|---|
| W1 | Boots with zero console errors, at 390×844 touch and 1280×800 desktop, on each pack and standalone subpath. Include extension-negative cases, identity and Brotli, progress, CSP, engine requests and exactly one gated pack per normal boot |
| W2 | Dual sticks: walk and look move the map marker and the frame, as today |
| W3 | Tap-to-walk: tapping a floor point in another room changes the room within 20 s; a stick cancels it, `cmd.pause` clears it, closed doors, drag-back, multi-touch and object taps never initiate walking |
| W4 | Measure: two taps on opposite finished faces report their modelled separation within 2 cm including finishes. Check moving leaves, glass and hidden objects; each fit preset shows the expected state in a known-free and a known-blocked spot |
| W5 | Audio: trusted iframe gesture unlocks where allowed, denial recovers on retry, mute and nested pauses silence all sources, interrupted Safari resumes safely |
| W6 | Hollow props: pick up, tilt, place and restore each movable. Check eroded projected apertures against magenta at multiple angles. Verify cavity depth, clipping and pivots |
| W7 | Reflections: test each tap and a chrome reference against labelled room features, oblique views and lamp toggles. Verify correct probe, no black fallback and every planar mirror live in turn |
| W8 | Preserve all `mirasa.tour/1` assertions, framed and standalone. Exercise late locale switch, pause, jump and remount during new modes, including units without curtains or photos |
| W9 | HUD in Vietnamese and English: every visible string has a translation; no clipped label at 390 px |
| W10 | Contact sheets: for each view, owner photo, previous revision and the new Forward+ and Compatibility captures side by side in `compare/`, the convention of `aaa/README.md:37-38` |

Parameterise the legacy live suite’s fixed room, gallery and dock expectations while preserving its ZR3 regression cases. Pin Playwright in-repo instead of the absolute Wanderlust import at `aaa/godot-web-test.mjs:1`. Test physical iOS Safari and Android Chrome plus desktop Chrome on macOS and Windows/ANGLE before qualifying a pack. SwiftShader and viewport emulation cannot establish device memory or audio behavior.

Native acceptance keeps `--test`, `--interactions` (`foundation/habitat/check.gd:3-70`) and the full capture, extended with eased poses and path-finding assertions.

---

## 4. Turnkey agent skill

### 4.1 Package

```
skills/mirasa-apartment-reconstruction/
  SKILL.md                 trigger description, hard rules, the five phases, stop conditions
  references/
    pitfalls.md            §4.5, one entry per lesson with symptom, cause, check ID
    schema.md              blueprint, palette, exterior, photos: field by field with examples
    kit-catalog.md         generated from the kit registry: archetypes, styles, parameters, handed features
    evidence-rules.md      what counts as evidence for handedness, scale and identity
    owner-request.vi.md    the single intake message to the owner, Vietnamese and English
  templates/
    unit/                  empty blueprint.json, palette.json, exterior.json, photos.json
    report.md              the hand-off report the agent fills in
```

`SKILL.md` is self-contained Markdown with YAML front matter (`name`, `description`), with relative references and explicit invocation instructions. Test discovery in the target environment and supply a direct read-by-path fallback. It names no model. Repository `AGENTS.md` continues to say which model runs listing generation in this studio (`AGENTS.md:3-4`); the skill is the procedure, `AGENTS.md` is the routing.

**Hard rules stated at the top of the skill:**

1. Never upload private media, and never send the exact unit number to a search engine (`AGENTS.md:8`).
2. Never infer a stack from the unit's digits (`AGENTS.md:8`).
3. Never write Python, GDScript or shader code for a unit. If the kit lacks something, use `assembly`, or stop and propose a kit style.
4. Never label a plan `verified` without a recorded source, sheet, crop and the checks of Phase 1.
5. Never use a render as a photo or as a video poster.
6. A failed gate is fixed in the data or reported. It is never bypassed.

### 4.2 Phases

```mermaid
flowchart LR
  P1[1 Intake and plan research] --> P2[2 Walkthrough inspection and trace]
  P2 --> P3[3 Author unit data]
  P3 --> P4[4 Build, bake, verify, visual diff]
  P4 -->|gate fails| P3
  P4 -->|handedness or identity doubt| P2
  P4 --> P5[5 Export, verify and hand off]
```

**Phase 1: intake and building plan research.**

1. Run `pipeline/intake.py <media> --listing <json>`. It inventories files locally and reports missing fields, conflicts and the next step (`pipeline/intake.py:15-56`).
2. Ask the owner **once** for everything missing, using `owner-request.vi.md`: address or development, city, tower, floor, unit with any letter suffix; an existing plan; usable area; renovation notes; room photos; a slow continuous walkthrough that pauses in each doorway; and three to five landscape photos from the balcony rail or the main window. Proceed with what exists.
3. Search for the plan with the building and development only, manually removing unit, floor, personal names and precise location details from the proposed query. The tool concatenates free-text fields (`pipeline/intake.py:48-50`). Prefer developer sheets.
4. Check the candidate sheet against the media: floor range, stack identifier, orientation, service balcony, entry position, bathroom plumbing. Resolve mismatches with the owner before recording `identity_confirmed`.
5. Record source, sheet, crop, reference dimension and assumptions in `evidence`. With no credible plan, set `plan.status: "estimated"` and schedule the 2D layout review of Phase 4.
6. **Identity conflict.** Pause confirmation and publication if owner, video and sheet disagree. Continue independent local inspection. Missing evidence alone is not a contradiction.

**Phase 2: sequential walkthrough inspection and spatial trace.**

1. Run `pipeline/extract.py --media … --listing … --out …`, with `--colmap` when available and `--offline` for a replay (`pipeline/extract.py:387-401`). Supply explicit coordinates and heading only after confirming the building and orientation. Read `spatial_evidence.json`, every doorway strip and every hero frame. Inspect additional clips separately because extraction selects the longest.
2. Watch the whole video in order. A camera turn is not a doorway; a tracking cluster can span rooms (`AGENTS.md:12`). Confirm every transition from its strip.
3. Walk the **reverse route** in the footage and check each room from the opposite doorway.
4. **Mirror traps:** a mirror shows the reverse sightline, not another opening (`aaa/README.md:141`). Mark every mirror before counting doors.
5. Fill the **handedness table**: for each handed fixture, which end is beside which door, window or return wall, with two independent sources where possible. Record uncertainty instead of guessing (`docs/BLUEPRINT_PIPELINE.md:39-43`).
6. Record bathroom fixture order as seen from the door, drain, handset and glass separately (`docs/BLUEPRINT_PIPELINE.md:57-58`).
7. Mark palette sample regions on photos, with a neutral reference each.
8. Extract balcony pano sources: stills, or the video time range of the pan. Mark privacy regions.
9. Trace rooms, openings and fixtures on the rectified plan and fit scale (`pipeline/trace_plan.py:19-27`). With no plan, construct an estimated multi-rectangle trace using measured references or explicitly recorded scale assumptions. Without a walkthrough document missing transitions and use available stills and plans. Never fabricate a reverse route or source.

**Phase 3: declarative authoring.**

On replay, validate the existing data and resolve approved assets without regenerating source files. For a synthetic fixture use its declared design and manual palette and skip real-media preparation. For new units follow the steps below.

1. `foundation/tools/new_unit.py <unit-id>` creates a new directory from templates and refuses overwrites. For replay, load the existing data unchanged. Resolve pinned tools and asset hashes before compiling.
2. Convert the trace to `blueprint.json` with the v2 emitter. Choose archetypes and styles from `kit-catalog.md`; set `mirror_x` and per-feature `anchors[]` and validate openings independently, add `props` for visible decor.
3. Run `foundation/materials/palette.py` on the marked regions to write `palette.json`. Review every `low_confidence` role against the photos.
4. Write `exterior.json` and `photos.json`. Review all public pixel content, redact and sanitise selected originals in a private, separate directory with `mirasa-ops sanitize <mediaDir> <outDir>`. Flatten and uniquify inputs first because the CLI skips nested folders. Resize and verify the final JPEGs before naming by SHA-256. Build a real-source poster, 1200×630 OG image and optional sanitised silent video from approved inputs. Stage only final approved bytes and update every reference **before** compiling, packing and hashing. Rebuild if any byte changes.
5. `foundation/verify.py --static` runs B1, B2, B6, H1 and H3 with a dry layout pass for B3 and H2. Repeat all geometry-sensitive checks on actual output.

**Phase 4: build, bake, verify, visual diff.**

1. `foundation/compile.py --unit units/<id> --out <build> --draft`, then the native `--test`, `--interactions` and a draft capture. Iterate on data until the layout is right.
2. Inspect the compiled plan, each bathroom (both ZR3 bathrooms) and every handed fixture from the approach and reverse views (`AGENTS.md:12`).
3. Full bake: `foundation/compile.py … --bake`. Capture Forward+ and Compatibility views.
4. Run pre-export checks against the unit and compiled build, including native paths, S and L geometry, media and capture checks. Hold the Web and final package checks for Phase 5.
5. **Visual diff:** open every contact sheet in `compare/`. For each owner photo, list what differs in layout, handedness, finish tone and light. Fix the data and repeat. Record residual differences in the report.
6. If `plan.status` is `estimated`, request owner review of the compiled 2D plan in the authorised conversation. Continue local verification and hold publication for review. Keep estimated status unless the evidence supports verification.

**Phase 5: export, verify and hand off.**

1. Build the native Metal app using the pinned macOS export preset and templates, launch the packaged executable and check its embedded resources, paths and interactions. Project captures alone do not qualify.
2. Run `foundation/export_web.py <build> <template>` in clean staging for standalone and delivery profiles. Generate the selected pack set, engine inventory and sidecars. Verify no stale or private files. Run `mirasa-ops verify-export <build>` and construct the canonical publish candidate with explicit provenance and evidence-backed plan flags. Check required poster and OG assets separately because verification alone treats them as optional.
3. Run the complete §3 gate against those exact bytes, including both shell paths, on-device evidence and contact sheets. For a new listing, compare with the available real evidence and record that no previous revision exists. Skip only asset- or feature-specific checks with a recorded reason. Enforce all checks against the corresponding regression fixtures. Bind the report to source, tool, input and artifact hashes. Keep missing device or edge evidence pending. Never claim an untested path passed.
4. Hand off a private report with evidence, uncertainties, differences, gate results, exact commands and remaining approvals. Publish only on explicit owner instruction after all applicable release checks and §2 activation. Verify the publisher will use the same approved files, identifiers and plan status. No automatic publication in the skill.

### 4.3 Stop conditions

Continue useful local work on incomplete packs. Record missing evidence, use documented illustrative exterior fallbacks and request review for unresolved geometry. Pause the affected release if identity conflicts, a required handed feature lacks support, the kit cannot express the space, a gate fails, or public media is unsafe. Report repeated failures with reproductions. A real tour missing a valid poster can be previewed locally but cannot be published. In nonpublishable replay, skip candidate construction explicitly and run the remaining checks. Existing unit replay validates the frozen data instead of writing templates or resampling missing originals.

### 4.4 Knowledge transfer

- `kit-catalog.md` is generated from the registry, so it cannot drift from the code.
- `AGENTS.md` shrinks to routing plus a pointer to the skill. `docs/BLUEPRINT_PIPELINE.md` keeps the evidence stage and links the skill for everything after it. `aaa/README.md` is archived as revision history under `docs/`.
- `foundation/README.md` documents the architecture in §1 with a quick start that works on a fresh machine: Python environment, `foundation/assets/fetch.py`, Godot pin, one compile command.

### 4.5 Hard-won pitfalls and failure modes

Each entry in `references/pitfalls.md` has a symptom, the cause and the check that now catches it.

| # | Lesson | Symptom | Cause | Guard |
|---|---|---|---|---|
| 1 | Hollow picked-up vase | Floor visible through the mouth of a held vase | open single-sided `lathe()` profile, back faces culled (§0.2) | `hollow_lathe()`; S1–S5, W6 |
| 2 | Bedroom 2 shelf flip | Wardrobe return at the wrong end, away from the door | a fixed local +X return replaced a room-dependent sign, and the footprint check accepts either end (`docs/BLUEPRINT_PIPELINE.md:67-74`) | explicit `mirror_x` + `anchors[]`; H1–H4 |
| 3 | Drain and fixture order | Shower drain or WC order mirrored | whole-fixture reflection assumed to settle every feature (`docs/BLUEPRINT_PIPELINE.md:57-58`) | per-feature sides; H2 |
| 4 | PCSS sunset leak | Hatched sunlight on shaded interior walls, read as shadow acne | soft-shadow blocker search over a 130 m depth range found no blocker indoors (`aaa/README.md:128`, `aaa/main.gd:349-351`) | filtered cascades in the runtime; never set `light_angular_distance` on the sun; a leak view in the capture set |
| 5 | Ceiling seam blotches | Dark wedges at ceiling corners and along skirting | vertex rays started on an adjoining solid's face (`docs/REALISM6.md:174`) | texel ray-origin rules, fill, stitching; L4, L5 |
| 6 | Compatibility brightness and NaN | Web 2.2 stops too dark, then kitchen black after a balcony view | renderer linearises shader output; a `mix` evaluated an undefined `pow` (`docs/REALISM6.md:42-50`) | branch, not `mix`; L6; full capture on both renderers |
| 7 | Dead mirrors | Black mirror on Web | only the first mirror was live; the rest relied on absent probes (`docs/REALISM6.md:185`) | every mirror a panel; W7 extended to mirrors |
| 8 | Black chrome tap | Taps and handles black on Web | probes skipped on Web; metals have no diffuse (§0.3, item 3) | baked cubemaps; W7 |
| 9 | Heavy iPhone photos | 2–4 MB gallery files with EXIF, depth and gain-map segments | originals copied byte for byte (`aaa/export_web.py:122-133`); originals retain camera metadata (`aaa/README.md:214`) | sanitise before staging; P1, size budget |
| 10 | Godot splash and stock artwork | Engine logo flashes before the tour | default boot splash and shell image | `aaa/export_web.py:38`, `aaa/export_web.py:102-107`; P6 |
| 11 | Render used as a poster | A 3D capture presented as the video poster or gallery fallback | convenience fallback; removed on purpose for the gallery (`aaa/README.md:210`) | P3 |
| 12 | Phone texture memory | Tab reloads or crashes on phones | run-time decoded textures bypass compression (§1.8.7) | G1, G3 |
| 13 | Uncompressed pack | 54 MB first load | `.pck` transfer has no guaranteed compression (§2.1) | sidecars; G2 |
| 14 | Stack from unit digits | Wrong plan chosen (CH13 instead of CH15) | assuming the last digits name the stack (`aaa/README.md:137`) | Phase 1 checks; identity stop condition |
| 15 | Sparse frame sampling | Turn direction through a doorway guessed | one frame per four seconds (`docs/BLUEPRINT_PIPELINE.md:8-12`) | dense doorway strips; Phase 2 step 2 |
| 16 | Cluster box as room shape | Rooms sized from a tracking cluster | a cluster spans several rooms (`docs/BLUEPRINT_PIPELINE.md:23-25`) | evidence rules |
| 17 | Mirror read as an opening | Extra door in the plan | reflection of the reverse sightline (`aaa/README.md:141`) | Phase 2 step 4 |
| 18 | Unverified coordinate | Exterior built from a pin outside any footprint | wrong pin or heading (`docs/BLUEPRINT_PIPELINE.md:331-340`) | pass coordinates only after confirming the building; pano preferred |
| 19 | Looping tile veins | Bathroom tile reads as crazing | veins drawn on contours of isotropic noise (`aaa/README.md:131`) | `grain_deg` and stretched fields in the tile class |
| 20 | Corrugated throw | Folded cloth reads as sheet metal | ripples shorter than the cloth is thick (`aaa/README.md:130`) | kit cloth primitives with minimum wavelength |
| 21 | Trapped by a door | Player cannot leave after a door swings | guard used the wrong footprint (`foundation/habitat/README.md:36-40`) | door sweep in `check.gd` (`foundation/habitat/check.gd:35-52`) |
| 22 | Curtain culled | Skyline visible through drawn curtains up close | shader moves vertices beyond mesh bounds (`foundation/habitat/README.md:31-34`) | cull margin assertion (`foundation/habitat/check.gd:32-34`) |
| 23 | Brand wordmark | A real trademark modelled on an appliance | copied from the photo (`docs/REALISM6.md:142`) | `badge: null`; P5 |
| 24 | HUD room stuck | HUD shows the wrong room while walking | room only updated on jumps (`docs/REALISM6.md:187`) | B5 |
| 25 | Build depends on a sibling checkout | Fresh machine cannot build | assets and `stride.gd` read from `~/wanderlust` (`aaa/build.py:101-106`) | vendored, pinned assets; B6 |
| 26 | Busy-host false failures | Metal fence timeouts, overlay waits exceeded | heavy swap on the 8 GiB host (`docs/REALISM6.md:164-168`) | run acceptance sequentially on a quiet host; never loosen a gate to pass |

### 4.6 Second-apartment proof

The second fixture exercises assumptions that a ZR3-only replay would miss.

- **`units/demo-studio-a/`**: a synthetic 38 m² studio with a different origin, a rotated L-shaped main room, ceiling 2.65 m, an east-facing window instead of a balcony (so the exterior runs in `generic` mode), a kitchenette on the opposite hand, a `wall_hung` vanity, a `walk_in` shower with the drain on the other side, an `l_chaise` sofa, one `assembly` object and three hollow props. Its palette is authored by hand because there are no photos.
- **Procedure.** A fresh session follows the same skill from Phase 3 in replay mode with the repository, locked cache and existing unit data only. Use deterministic synthetic design drawings and feature annotations as labelled ground truth. No private listing files or sibling checkout. Run the same commands against the migrated unit with its authorised media.
- **Pass criteria.**
  1. A clean run changes no tracked or untracked engine, HUD, pipeline, test or unit source. Run both units in both orders with isolated builds and check for stale caches, state or bindings.
  2. Run all applicable geometry, lighting, navigation, fit, interaction, import, dual-export and bridge checks. Use fixture-defined test locations, expected states and design references for the studio. Record photo-only, real-poster and pano-only checks as inapplicable **only** for this explicitly nonpublishable synthetic fixture. Verify no gallery crashes, false photo captions, verified badges or production manifest. Separately run bundle/publish validation with an approved real-media fixture.
  3. Inspect unpacked exports, frames, HUD, captured views and compiled bindings for foreign identifiers and assumptions. Match whole tokens, avoiding accidental numeric substrings in binary or digest data. Test a renamed and translated variant with changed dimensions, room order and mirrored features. A grep alone cannot prove portability.
  4. Build ZR3-1615 v11 through the same entry points and pass its full real-media comparison. Verify the Wanderlust fixture in §1.2.
- The existing two-room smoke test (`aaa/verify.py:21-107`) is the seed of this proof; it becomes a third, minimal unit in `units/_smoke/`.

Keep the synthetic regression when a second real media pack exercises the full five phases.

---

## 5. Implementation slices and ownership

### 5.1 Slices

```mermaid
flowchart LR
  T1[T1 vessels, kit, export profiles] --> T2[T2 pano, probes, texture variants]
  T2 --> T3[T3 texel lightmaps and final probe bake]
  T1 --> T4[T4 feel and utility modules]
  T3 --> T5[T5 assemble runtime, skill and two-unit proof]
  T4 --> T5
  T1 --> A[Isolated delivery integration]
  E[E3 and E4 landed] --> A
  A --> R[Production eligibility]
  T5 --> R
```

T1 freezes the schema, runtime bindings, output paths, material roles and test fixtures. T2 proves its renderer with vertex lighting, then T3 replaces the carrier and regenerates captures. T4 develops independently against T1's full meshes and APIs, without relying on T3 savings. Keep T4 changes to shared files as integration patches applied once over T3 in T5. The coordinator owns shared-file assembly, conflict resolution and final verification. Slice boundaries describe dependencies. Open a PR only for an independently mergeable outcome.

**T1: hollow vessels, export profiles and foundation extraction.**

| Step | Work | Done when |
|---|---|---|
| T1a | Reproduce the v10 failures, add the S tests, close all §0.2 sites, support fans and self-shadow, implement inspection and saved transforms | S1–S5 and W6 pass on the corrected reference with negative fixtures retained |
| T1b | Add §2 export profiles, pinned engine inventory, Brotli generation, ops allowlists and local negotiation harness. Keep new publication modes off | Local HTTP matrix passes, representative compressed cold transfer measured against 27 MB target. No production eligibility claim |
| T1c | Extract kit, compiler, runtime, HUD data adapter, media staging, verification and tests. Implement v2 schemas, emitter, migration overlay and ZR3 unit. Vendor Stride and pin dependencies. Keep the legacy city only in a temporary parity harness outside foundation | §1.9 parity passes, plus offline clean build and consumer test without the sibling checkout |

T1a may ship independently with its regression tests, including a minimal held-inspection gesture that T4 integrates into shared pointer handling. Sequence T1b and T1c so the exporter and tests move with their callers. Keep the v1 shim operational. Until T2, use the same explicit exterior fixture for the two parity builds and provide a generic fallback for the independent compiler. For T1 fixtures, keep legacy vertex lighting and unaffected preview controls until the later slices replace them.

**T2: real panorama exterior, room cubemaps, texture budget.** Implement §1.7, §1.8.6 and §1.8.7. Use cleared owner inputs where available, exercise the real projection with approved test imagery if needed and explicitly report any ZR3 fallback. Replace legacy city generation after parity. Update roles in **both** the vertex baker and runtime before switching room batches, including GI, film and curtain setup. *Done when:* measured geometry and all pack paths pass T2 budgets, including G1, W1, W7, a physical device matrix, privacy review and balcony/window comparisons. Use the 560 k triangle target as a measurement milestone, with final §2.4 ceilings after T3. An illustrative ZR3 exterior cannot count as real-photo completion.

**T3: texel-space lightmaps and de-subdivision.** Implement §1.6, regenerate probes from the new lighting and compare both carriers before retiring lighting-only subdivision and lit `COLOR_0`. *Done when:* L1–L7 pass; all four periods and the light switch behave as in v9 (L6); bake within budget; `unit.glb` ≤ 14 MB; side-by-side sheets show contact shadows under legs, toe-kicks and pillows and no seam regressions.

**T4: feel, physics and utility pack.** `audio.gd` and synthesised clips; pace, bob, eased poses, wall slide; `pathfind.gd` with the offline lattice; `measure.gd`; HUD buttons, VI/EN strings, new `command()` verbs. *Done when:* W2–W5, W8 and W9 pass; `check.gd` covers eased poses and path-finding; a physical iPhone and a mid-range Android phone are tested by hand and the result is recorded.

**T5: skill, gate, v11 and the proof.** Assemble T4 hooks over T3, then author the skill package; complete `foundation/verify.py`; update `AGENTS.md` and `docs/BLUEPRINT_PIPELINE.md`; rebuild ZR3-1615 as v11 from data alone with contact sheets against v9 and the owner photos; run the second-apartment proof. Migrate `tests/test_gallery.py:6`, native and Web test entry points, templates, legacy CLI consumers and archive history before deleting `aaa/`. Run full discovery from a fresh checkout and retain the shim if an active consumer remains. *Done when:* §4.6 passes and the owner accepts the v11 sheets.

**Isolated delivery integration (after E3/E4).** One integration owner rebases on the landed visibility gate and implements all app, proxy, release-storage, edge, alias and promotion changes from §2. Test legacy and new manifests in pilot and job flows, both co-listing routes and every revoke transition. Deploy readers and pinned runtime first, verify real edge behavior, then enable writers for approved builds. Keep old runtime versions and manifest readers while rollback is possible. Independent from local T2–T5 work. No production cutover before both branches of the graph pass.

### 5.2 File ownership matrix

| Path | T1 | T2 | T3 | T4 | T5 | App slices E3 / E4 |
|---|---|---|---|---|---|---|
| `foundation/mesh/` | create | – | edit (remove subdivision) | – | – | – |
| `foundation/kit/` | create with `loose` and audio metadata | edit (room groups) | – | consume | – | – |
| `foundation/materials/` | create (palette, surface) | create (`probes.py`) | – | – | – | – |
| `foundation/habitat/bake.py`, `pack.py` | edit (self-occlusion, topology and roles) | validate roles | **own** | – | – | – |
| `foundation/habitat/habitat.gd`, `check.gd` | edit (eased lift) | – | – | **own** | – | – |
| `foundation/exterior/` | – | **own** | – | – | – | – |
| `foundation/godot/tour.gd`, `surface.gdshader` | create | edit (reflections, materials) | edit (lightmap reads) | edit (input hooks) | – | – |
| `foundation/godot/{audio,measure,pathfind}.gd`, `foundation/audio/` | – | – | – | **own** | – | – |
| `foundation/compile.py`, `export_web.py` | create | edit (pack variants) | edit (atlases) | edit (nav, audio) | – | – |
| `foundation/verify.py` | create (S, B, H, W6) | add G, W7 | add L | add W2–W5 | **own**, complete | – |
| `units/zr3-1615/` | create | add `exterior.json` | – | add `loose`, audio | finalise | – |
| `units/demo-studio-a/`, `skills/` | – | – | – | – | **own** | – |
| `web/godot-hud.*`, `web/godot-controls.js` | frame labels and plan status | captions and pack selection | – | **own** (buttons, strings, verbs) | – | – |
| `contracts/mirasa.tour-bridge-1.md` | – | – | – | – | – | no change in this plan |
| `contracts/mirasa.tour-bundle-1.schema.json` | no change | – | – | – | – | – |
| `ops/mirasa-ops/src/bundle.mjs`, `verify-export.mjs` | edit (sidecars, plan, labels and provenance) | edit (pack sets) | – | – | verify | – |
| `app/src/lib/storage/`, both publish handlers, middleware and engine route | none | none | none | none | none | E3/E4 retain exclusive ownership until integration |
| `app/database/migrations/` | **none** | none | none | none | none | 017–020 reserved for E3 and E4 |
| `app/src/app/account/**`, session RPCs, visibility UI | none | none | none | none | none | E3, E4 |
| `aaa/` | shim | delete `city.py` | – | – | delete | – |

**Conflict rule.** T1–T5 have zero `app/` edits. No changes to SQL, bridge messages or v1 bundle schema. The separate integration owns `bundle.ts`, `media-handler.ts`, any restricted helpers in `keys.ts`, both publish handlers, `app/src/app/engine/[...path]/route.ts`, `app/src/middleware.ts`, tests and `infra/asus/` changes only after E3 and E4 land. Preserve E5 retention boundaries. A takedown denies access immediately regardless of object lifetime. No listing derivatives enter the shared namespace.

### 5.3 Verification cadence per slice

Run focused checks per slice, then one primary cross-family review at the assembled checkpoint and exact-head hosted CI per independently mergeable PR. Run heavy builds and device acceptance sequentially on the studio Mac. Keep private sheets, footage and sensitive logs in access-controlled storage. Attach only redacted summaries and artifact digests. This document authorises no deployment.

---

## 6. Trade-offs, risks and open decisions

### 6.1 Trade-offs taken

| Topic | Choice | Cost accepted | Alternative rejected and why |
|---|---|---|---|
| Lightmap content | dual scalar sources (sky, lamp, pool) + shared tint | one tint for both sources, so lamp-only light at night carries some daylight chroma, as today | static baked lighting per period: best looking, but four atlases and no light switch |
| Lightmap precision | 8-bit square-root with dither, lossless | 16.8 MB GPU on Web | block compression: smaller, but bands on plaster gradients |
| Web reflections | baked two-set cubemaps | reflections do not show moved props, open doors or the player | native probes: dynamic, but a start-up spike and device-dependent |
| Exterior | photo pano + projected near wings | one capture time; night is a grade unless a night photo exists; view is only valid near the capture point | procedural city: free to move in, never convincing, 41 % of triangles |
| Texture delivery | one family per pack, 512² on phones | two compressed packs plus a portable pack to build and test | single dual-family pack: about 2× texture bytes; Basis: larger still on 4.7.2 |
| Kit | named styles + `assembly` escape hatch | unusual furniture is approximated until a style is added | per-unit code: exact, and exactly what made ZR3 unrepeatable |
| Measure accuracy | always badged, furniture always "estimated" | less impressive than a bare number | unbadged numbers: a liability when plans are estimates |
| Shared engine path | ungated, immutable | one more route on the tours origin | keep the engine per bundle: 6.9 MB re-sent to every visitor, forever |

### 6.2 Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Texel bake exceeds time or memory on the 8 GiB M2 | medium | T3 slips | proxy + final gather; adaptive sampling; draft mode; the vertex path remains as a fallback flag until T3 is accepted |
| Atlas does not fit at target density | medium | blurrier light | hidden-patch cull first; uniform density scale; hard floor in L2 |
| Pano registration from a 480-pixel video is poor | high for video-only | soft exterior | stills requested at intake; manual `align`; `massing` and `generic` fallbacks |
| Privacy miss in the pano | low | high | conservative near-field blur by default; mandatory recorded review; P4 |
| Scene import renames nodes or reorders surfaces | medium | interactions break | node existence check as in `aaa/verify.py:136-138`; fall back to run-time parse of a texture-free GLB |
| Compatibility shader path differs between desktop GL and WebGL2 | medium | Web-only artefacts | every visual gate runs in Chromium WebGL2, not only natively |
| iOS Safari memory or audio behaviour differs from Chromium | medium | phone regressions | manual device pass in T4 acceptance; Safari remains untested today (`aaa/README.md:34`) |
| Edge does not pass origin `br` through unchanged | low | no gain on the pack | verify effective headers during isolated integration, as the architecture asks (`docs/DOMAIN_AND_ATUM_ARCHITECTURE.md:833`) |
| Geometry parity in T1c is laborious | medium | T1c slips | ship T1a independently and retain legacy delivery |
| Path-finding cost on low-end phones | low | tap lag | offline lattice; bounded search; spread over two frames |

### 6.3 Decisions for the owner

| ID | Decision | Recommendation | Why it is the owner's |
|---|---|---|---|
| D1 | Edge caching of listing packs (§2.2 C) | **No.** Only approved engine files are immutable | caching revocable bytes would require a separate domain policy change |
| D2 | Gated-asset policy | **Private, no-store** for all gated assets | required by domain §4.3 even after E4 |
| D3 | Night exterior: stylised grade, or require a night photo | **Grade**, caption nothing; use a night photo when supplied | honesty of the night view |
| D4 | CC0 source assets: fetched by pinned URL and hash, or committed to the repository | **Fetch with a local mirror** | repository size versus offline reproducibility |
| D5 | Sound default: on after the first gesture, or off until the buyer enables it | **On, quiet, after the first gesture**, with a visible mute | buyer experience on a listing page |
| D6 | Host-controlled mute and measure telemetry need a `mirasa.tour/1` extension | **Defer**; keep both HUD-local | contract change touching the app |
| D7 | Fit tool wording: two states as briefed, or add "Không vừa" for a hard overlap | **Three states** | product wording |
| D8 | Walking pace 1.25 m/s by default with Shift for 1.78 | **Yes** | feel |
| D9 | Sun-bounce atlas on Web (§1.6 stretch) | **Only if** the mobile memory gate still passes | quality versus phone stability |
| D10 | Archive `aaa/README.md` history under `docs/` when `aaa/` is deleted in T5 | **Yes** | repository layout |

---

## 7. Status and handoff

- **Scope.** Original design reviewed at `7695528`. The review changes this plan only. No implementation, deployment or publication.
- **Review evidence.** Reproduced the v10 mesh failures in §0.2. Checked geometry, lighting, interaction and HUD code, local Stride digest, exported v10 loader, blueprint, app validators, storage gates, proxy configuration and bridge contract. Retain the measurements above as author-reported baseline evidence. The new acceptance gates describe future implementation work.
- **Experiments run, outside the repository, nothing retained in it:** GLB statistics of the v10 build; brotli and gzip sizes of the v10 export; an unbaked compile of the ZR3 blueprint for chart and area counts; a Godot 4.7.2 Compatibility `ReflectionProbe` test; a Godot 4.7.2 texture import comparison.
- **Not verified:** all rows marked estimate; behaviour on physical phones; edge header pass-through; per-mesh probe limits in Compatibility (the design does not depend on them).
- **Next concrete step:** start T1a with failing v10 solidity fixtures using the §6 defaults. Keep delivery activation separate from local work.
