# Building a unit

The engine under `foundation/` knows no listing. A home is a folder of data in `units/<id>/`, and one command turns any of them into a Godot project and its public files.

| File | Schema | Holds |
| --- | --- | --- |
| `blueprint.json` | `mirasa.unit-blueprint/2` | Shell, rooms, openings, fixtures, props, views, walks and the evidence behind them |
| `palette.json` | `mirasa.palette/1` | The colour and material of each finish role. A role that is left out keeps the neutral default |
| `photos.json` | `mirasa.photos/2` | Which original photos to publish, their labels and their matching views |
| `exterior.json` | `mirasa.unit-exterior/1` | Optional. What is outside the windows, and its privacy review. See [../exterior/README.md](../exterior/README.md) |

A unit folder can hold those files and a `README.md`, nothing else. Photos and video stay outside the repository.

## Commands

Setup is in [../README.md](../README.md). Run from the repository root.

```sh
python foundation/tools/new_unit.py <id>                    # a valid one-room start, never overwrites
python foundation/verify.py --unit units/<id> --static      # about a second, no build
python foundation/compile.py --unit units/<id> --out <build> --draft
python foundation/compile.py --unit units/<id> --out <build> --bake --media <sanitised photo folder>
python foundation/tools/poster.py <build> --photo <sanitised photo>
python foundation/export_web.py <build> <web template zip> --profile both
python foundation/verify.py --unit units/<id> --build <build> [--previous <earlier build>]
```

`verify.py` also plays the build in Godot and Chrome, see [../acceptance/README.md](../acceptance/README.md). By hand:

```sh
godot --headless --path <build>/MirasaAAA --import
godot --headless --path <build>/MirasaAAA -- --test         # walk every room and route
godot --path <build>/MirasaAAA -- --interactions            # doors, taps, beds, props, paths, measuring
godot --path <build>/MirasaAAA -- --capture <folder> [view ...]
godot --path <build>/MirasaAAA -- --poses <file.json> --capture <folder> <name ...>
```

`--poses` adds standpoints that are not in the tour, as `[[name, [x, y, z], [x, y, z], fov], ...]` in the build's metres,
with the vertical angle in degrees. Use it to stand exactly where a photo or a video frame was taken.

`--draft` bakes small lightmaps with 16 rays per texel and `--bake` the finished ones with 128. With neither, the build has geometry and no light. `--vertex-bake` beside either flag puts the older light per vertex on the older cut geometry, only to compare the two. Such a build fails L1. On a small machine run the bake, Godot and Chrome one after the other. Pass `--cache <folder>` to share generated textures between builds. A build is repeatable: the same unit and engine give the same GLB bytes.

Working offline: copy `~/.cache/mirasa/assets` from another machine, or write a folder with `fetch.py --mirror <folder>` and set `MIRASA_ASSET_MIRROR` to it. `MIRASA_OFFLINE=1` or `--offline` forbids downloads. Every file is checked against `foundation/assets/manifest.json`, wherever it came from.

## What a build holds

`web/` is public: `unit.glb`, `unit_frame.json`, `blueprint.png` and the chosen photos. `MirasaAAA/` is the Godot project. The files beside them are for review and stay private: `solids.json`, `semantics.json`, `charts.json`, `compile.json`, the pages and Web scene in `light/`, and `plan-review.png`, the plan with every handed feature marked.

`unit_frame.json` (`mirasa.unit-frame/2`) is all that the player knows about a home. It carries bilingual room names and `view_labels`, the plan's `verified` or `estimated` status, floor sounds per room, and `loose` for props a hand can lift. Address, evidence and media names never enter it.

## Left and right

Mirrored fixtures are the mistake this format exists to prevent, so nothing is implied:

- Every asymmetric fixture states `mirror_x` and one anchor for each of its features: `{"feature": "shelf", "near": "entry"}` or `{"feature": "drain", "side": "right"}`. Sides are seen from the fixture's front.
- `evidence.handedness` has one row for each of those features, and for each hinge and sliding panel, with its sources. `assumed` is the only confidence that needs no source. `high` needs two.
- `verify.py` measures the exported vertices, so a kit that ignored the data would fail as well.
- Features marked `assumed` are listed after each run. Check them against a photo before calling a unit confirmed.

## Gates

| | |
| --- | --- |
| B1–B6 | Valid data, one connected plan, passable doors, reachable rooms, clear routes, no listing named in the engine or the skill, and no other home named in anything that a build ships |
| H1–H4 | Handedness is explicit, true in the geometry, backed by evidence and marked on the review plan |
| S1–S5 | Vessels are closed, have thickness, are all accounted for and are dark inside |
| L1–L7 | Every lit face has texels of its own, dense enough, padded, without dark wedges or steps at seams. The switch and four periods work in Chrome, and both renderers show what was baked |
| G1–G4 | Texture memory per pack, transfers per pack and photo size, triangles and draw calls, bake time and memory |
| P1–P6 | Clean photos under their digests, a poster cut from a real picture, a reviewed view outside, no maker's mark, no engine splash in a pack, a page or the Mac project |
| W1–W10 | The player at work: every pack, sticks, tap to walk, measuring, sound, held props, reflections, the page's bridge, both languages, contact sheets |
| C1 | Publishing accepts the delivery export, and the app accepts its manifest |

S5 puts a grey copy of every vessel alone on a reference stage, once under an even sky and once under four oblique lamps, and compares its floor with its outside. A dish as wide as it is deep is held to an open plate and to what its mouth lets in. The light that was exported for the vessel has to agree, without the direct pools: a downlight straight above a vase says nothing about its shape. Of the pool that falls into an open cup, the walls may return their share to its floor.

B and H live in `gates.py`, L and G4 in `light.py`, the other G gates, W1, W7 and P4 in `budgets.py`, the other P gates in `privacy.py`. What needs a running player comes from `foundation/acceptance`. A gate without its input says `not run` and what it needs, and a full run then fails. A gate that this home gives nothing to look at says `not applicable` and why. Every budget is final and fails.

A fixture's `size` stretches its model to the traced footprint. Boxes and shelves may stretch. Pipes, rain heads, handles
and round mirrors may not: the shared `bath.py` draws them inside `stretch(s)`, a frame scaled by the inverse. Do the same in a new
archetype with round parts. Before this, a shower twice as deep as the nominal one had an oval rain head, and the bake
turned it into an oval shadow on the tiles.

## Baked light

`foundation/atum/roomlight/bake.py` lights texels, so a wall is two triangles again. Every lit piece becomes one rectangle on a page (`atlas.py` beside it), found through `TEXCOORD_1`:

| Image | Holds |
| --- | --- |
| `light0.png` | Linear RGBA8. RGB is the square root of sky, lamp and downlight pool light over one scale each. Sky and lamp are the brightest channel of their light, so tint times light is all of it. Alpha is how open the nearest 35 cm are, never 0 |
| `tint0.png` | Linear RGB8 at half the size: the colour of the bounced light, largest channel 1 |

`unit_frame.json` lists under `lightmap` which page each assembly uses, and size, gutter and scales per tier. The native player has 4096 texels a side, every Web pack 2048. Both come from one bake: the native chart has `2w - 1` samples where the Web has `w`, so they share their end points. The two scene files differ in UV2 only. Pages must stay lossless, linear, without mips and without repeat. `surface.gdshader` adds

    tint * ((sky + fill * open * smoothstep(0, .03, sky)) * sky_light + lamp * lamp_light) + pooled * pool * lamp_light

with `pooled` 0 where real spots shine (Forward+) and 1 elsewhere. `fill` stands in for the live bounce light (VoxelGI) of Forward+, which no Web renderer has. It fades out where the baked sky does, so a room without a window stays dark by day. L7 compares the pictures of both renderers, view by view. The 35 cm openness only dims reflections, because the baked light already has that shadow.

A bake first solves the bounces on 12 cm cells, then every texel looks around once with 128 rays and reads the cells its rays meet, with its own shadowed look at every lamp: eight fixed places on the lens, and 32 where those disagree. Then it is filtered inside its own rectangle, matched across seams and padded. Only surfaces that run on count as a seam. The front of a door and its side do not. A face that another fixed solid covers completely leaves the scene file, but keeps blocking and returning light. Something loose never hides anything.

L4 and the numbers behind it do not trust the baker. `light.py` sends fresh rays from the exported triangles and adds up what the exported pages show there. A slot, where over 70 % of the view ends within 25 cm, is counted apart and not judged. L6 compares the periods with the lamps out, because a deep room by lamplight hardly changes with the hour.

Godot's Compatibility renderer turns `EMISSION` into linear light with a rough cubic, up to 3.5 of 255 codes too dark. `to_emission` in the shader is its exact inverse. L7 watches it.

## Textures and packs

`unit.glb` holds geometry only. The compiler gathers every map once in `<build>/tex`, and the player binds them by
finish name before anything else reads a material. `export_web.py` builds one clean project per tier (`TIERS` in
`foundation/materials/surface.py`):

| Pack | Textures | Loaded by |
| --- | --- | --- |
| `index.pck` | Lossless images, 256 or 512 pixels, no packed roughness map | Any WebGL2 browser, and as the fallback |
| `unit.mobile.pck` | ETC2 and EAC, 512 or 1024 pixels | Phones, and desktops without S3TC |
| `unit.desktop.pck` | S3TC and RGTC, 1024 pixels | Desktops |

Atum World's `pack-select.js` (`foundation/atum/web`, with our names for the packs in `window.atumWeb`) runs before the engine. It uploads one block of every format to a throwaway WebGL2 context, reads
the colour back and picks a pack. If the chosen pack fails to start, the page reloads once with `index.pck`. Add
`#pack=portable`, `#pack=mobile` or `#pack=desktop` to the address to choose by hand. A pack the browser cannot sample
is still refused.

## Reflections

The shared `batch.py` splits the interior by room. `foundation/materials/probes.py` renders each room once, offline, into one
atlas: the sky's part and the lamps' part, six faces, four roughness levels, and the distance to what is seen.
`surface.gdshader` mixes the two with the live light, corrects for the room's box, and ignores furniture that hid the
true spot. Web and Compatibility use these. Forward+ keeps its live probes. Mirrors are always live. Balconies and
loggias have no box and reflect the sky. Forward+ takes that from its sky; the Compatibility renderer draws no sky
reflection here, so `heaven()` in the shader stands in for it.

## The kit

[The catalog](../../skills/mirasa-apartment-reconstruction/references/kit-catalog.md) lists every archetype with its parameters, features and finish roles. It is generated: run `python -m foundation.kit.catalog` after a sync, or a test fails.

The builders are Atum World's `tools/interior`, copied to `foundation/atum/interior` and never edited here. `scene.py` adds what only this engine needs: proofs of what never shows, the light page and the private maps. To add an archetype, work in a clone of Atum World: write a builder with `@archetype` in the module of its family. Model it facing +Z with its right side toward +X, draw with finish roles and never with a colour, and wrap each handed part in `s.feature(name)`. For a single odd object use the `assembly` prop, which needs no code.

## Using a unit in another game

`foundation/godot/consumer_check.gd` is a working host for two units at different places, turns and storeys, and `test_consumer.py` runs it. Load `unit_frame.gd` with the unit's transform and put the model and Habitat under one node with that transform. Give Habitat a camera in unit space and draw from that camera times the transform. `host_web.gd` is the only script that touches a browser.

## Tests

The suites are listed in [../README.md](../README.md#checks). `units/_smoke` is a made-up two-room home and
`units/demo-studio-a` a made-up studio. Neither shares anything with a real listing. Build them whenever the engine
changes.
