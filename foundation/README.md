# The tour engine

Turns a home described by four data files into a walkable 3D tour for a browser and a Mac, and proves that the result
is right. The engine knows no listing.

- **To rebuild a home from photos and video**, follow the skill:
  [skills/mirasa-apartment-reconstruction/SKILL.md](../skills/mirasa-apartment-reconstruction/SKILL.md).
- **To work on the engine**, read this page, then [kit/README.md](kit/README.md).

## Fresh machine

Needs macOS, Python 3.12, Node 22, ffmpeg, the `brotli` command, Google Chrome, and
[Godot 4.7.2 stable](https://godotengine.org/download/archive/4.7.2-stable/) as `godot` on `PATH`. The version is a
pin: another one changes the pack format, and the checks refuse it.

```sh
python3.12 -m venv ~/.venvs/mirasa && . ~/.venvs/mirasa/bin/activate
pip install numpy==2.5.5 pillow==13.0.0 embreex==4.4.0.post1
python foundation/assets/fetch.py          # pinned CC0 textures and skies, checked by digest
npm ci --prefix foundation                 # Playwright 1.66.0. It drives the installed Chrome
npm ci --prefix app                        # only for bridge test T8 and gate C1
```

The Web template is `web_nothreads_release.zip` from the official 4.7.2 export templates. Unpack the `.tpz` file and
keep that one file. The exporter compares the engine files it writes with the template.

Without a network, copy `~/.cache/mirasa/assets`, or see `fetch.py --mirror`.

## One home, end to end

Run from the repository root. `BUILD` is a folder outside the repository.

```sh
python foundation/verify.py --unit units/_smoke --static                      # a second
python foundation/compile.py --unit units/_smoke --out "$BUILD" --bake
python foundation/export_web.py "$BUILD" "$TEMPLATE" --profile both           # some minutes: Brotli 11
python foundation/verify.py --unit units/_smoke --build "$BUILD"              # every gate, some minutes
```

A draft fails L2 and what follows from its coarse light. `--bake` is what gets released. For a listing with photos add
`--media <sanitised folder>` to the compiler, and cut the poster with `foundation/tools/poster.py` before the export.
For a reviewed panorama also pass `--exterior-pixels "$REVIEW/exterior.png"`. A video poster keeps a private
`poster-video.mp4` in the build root so P3 can decode the recorded frame again. Never publish the build root.

To look at it, run `dev-server run --name mirasa-tour -- python -m http.server --bind 127.0.0.1 -d "$BUILD/godot"`,
or `godot --path "$BUILD/MirasaAAA"` after one
`godot --headless --path "$BUILD/MirasaAAA" --import`.

## How it fits together

| Folder | Does |
|---|---|
| `kit/` | Reads and validates a unit, hands it to the shared kit, bakes and writes the scene, and holds the gates |
| `atum/` | Rooms, openings and furniture (the kit), the drawn view outside, shapes with their check, baked room light, walking, measuring, the plan from above, how many pixels the rooms get, and doors, curtains, seats and things to lift, from [Atum World](https://github.com/anka-ventures-labs/atum-world), the engine that several projects share. Copied from one commit, never edited here |
| `mesh/` | The way to those shapes for this engine, and the tests that they hold in every fixture |
| `materials/` | Palette from photos, its match against a render, texture sizes and formats, room reflections |
| `habitat/` | What a home adds to the baked light, doors, seats and props |
| `exterior/` | The view outside: a reviewed photograph or an illustration. `align.py` finds the cameras |
| `nav/` | Which of a home's colliders the walking grid takes, measurable surfaces, loose furniture |
| `audio/` | Every sound, made from numbers |
| `godot/` | The player |
| `acceptance/` | What a finished build does in Godot and Chrome |
| `tools/` | New unit, gallery size, poster |
| `assets/` | Pins of the downloaded inputs |
| `compile.py`, `export_web.py`, `verify.py` | The three commands |

Before the four files there is evidence: `pipeline/intake.py`, `extract.py` and `doorway_clips.py` read the owner's media,
and `pipeline/unit_trace.py` turns a plan traced in pixels into `blueprint.json`. The page around the player is in `web/` ([docs/HUD.md](../docs/HUD.md)). Publishing is in `ops/mirasa-ops/`.

`compile.py` writes `BUILD/MirasaAAA` (the Godot project), `web/` (public files) and private review files.
`export_web.py` writes `godot/`, a folder that runs anywhere, and `delivery/`, the same bytes with the engine on a
shared path and Brotli files beside the large ones. Of three scene packs a visitor loads one: `unit.mobile.pck`,
`unit.desktop.pck`, or the portable `index.pck`.

## Shared with other projects

Rooms, openings, joinery, furniture, props and texture recipes live in Atum World under `tools/interior`, all 123 archetypes, some of them for cafés and hotels.
The drawn view out of a window is `tools/outlook`, and `addons/anka_world/outlook` lights it by the hour.
Closed bars, boards, tubes and hollow vessels, and the check for S1 to S3, live in Atum World under `tools/solids`.
Doors, panels, curtains, taps, seats and carried things live there under `addons/anka_world/handling`.
The baker of room light is `tools/roomlight`, and `addons/anka_world/roomlight` reads its pages in a shader.
Walking by keys or to a tapped point is `addons/anka_world/walking` with `underfoot.gd` beside it, and `tools/walking` makes its grid. In the
Godot project these scripts keep their folder, `res://walking/`, because they name each other by it. All others lie at the top.
The plan from above is `addons/anka_world/camera/cutaway.gd`. Its picture of a storey is ours to describe, at the end of `godot/tour.gd`.
How many pixels the rooms get is decided by `addons/anka_world/display/ladder.gd` alone, with the budgets of `panel.gd` beside it. Nothing
else may set `scaling_3d_scale`. It gives pixels back when the picture runs slowly, and the plan asks it for a finer picture.
The tape and furniture that fits are `addons/anka_world/measuring`, and `tools/measuring` makes their surfaces.
Which texture pack a browser loads is decided by `tools/play/web/pack-select.js`. `export_web.py` puts our file names before it in the page.
`tools/play/web/renderer.js` is used by `kit/light_check.mjs` alone, to count texture units. It never goes to a visitor.
`TAKES` in `atum/sync.py` names each file that is used, and only those are copied, staged and exported. `sync.py` lets Atum World check
that none of them needs a file that is not on the list: what Atum World adds to a folder does not
reach a visitor's download by itself. When a shared script begins to need another one, `foundation/mesh/test_shared.py` fails and says which.
New finish roles of the shared kit go into `materials/default_palette.json` by hand, and `foundation/kit/test_kit.py` fails until they are there.
`atum/revision.json` names the commit and the digest of each file. To mend or extend them: change Atum World, get it reviewed
and merged there, then

    python foundation/atum/sync.py <clone of atum-world> <commit>
    python -m unittest discover -s foundation/mesh -t .

While a change waits for its review, try it on a home by copying the file into `foundation/atum/` by hand. Never commit that:
`sync.py` alone says whether the copy is still the recorded one, and the tests refuse an edited file. How a photo becomes a
home stays here. What other worlds need too goes there first.

## Checks

`verify.py` lists its gates at the top of the file. It runs the suites in `acceptance/run.py` one after the other,
because Godot and Chrome each want most of a small computer, and keeps their answers in `BUILD/evidence/`. A suite
runs again when the files it looked at change. `python foundation/acceptance/run.py "$BUILD" --only live` runs one
by hand. `python foundation/acceptance/run.py --list` names them.

```sh
python -m unittest discover -s tests
python -m unittest discover -s foundation/kit -t .
python -m unittest discover -s foundation/materials -t .
python -m unittest discover -s foundation/mesh -t .
python -m unittest discover -s pipeline -p "test_*.py"
(cd ops/mirasa-ops && node --test)
```

Not proven by any of this: memory, sound and heat on a real phone.

Sources and licences of everything bundled are in [assets/README.md](assets/README.md).
