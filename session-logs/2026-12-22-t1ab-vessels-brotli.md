# 2026-12-22: Slices T1a and T1b, solid vessels and Brotli delivery exports

Branch `t3/vessel-solidity-brotli-export`, on `1eeeca5`. Source: `docs/TURNKEY_ENGINE_PLAN.md` §0.2, §2.2, §3
and §5 (T1a, T1b). Nothing in `app/**` or `contracts/**` changed. Not pushed, not deployed.

## What was wrong

The foyer and dining vases were a single outward-facing skin with no floor and no inside. Picked up, their back
faces were culled and the room showed through the mouth. The gate now finds the same fault in the v10 export at
both vases, two kitchen bottles, six shelf vases, six cups and both toilet bowls, plus 24 flat triangles where
the teapot spout and handle closed.

## T1a: solid vessels

- `foundation/mesh/`: `hollow_lathe()` builds a closed base, outer wall, rolled lip, reversed inner wall and
  inner floor. `tube`, `disc` and `ball` close with real fans. Every open vessel in `aaa/interior.py` uses them.
- `aaa/mesh.py` writes `solids.json` in the build root, next to `web/` and never inside it. It maps each body to
  its triangles and is tied to the GLB by digest.
- `foundation/verify.py` checks the exported GLB: S1 nothing shows through, S2 closed and no flat triangles,
  S3 wall, lip and floor, S4 every vessel and movable triangle accounted for, S5 dark inside. It exits 1 on any
  failure, and `aaa/verify.py` now runs it too.
- `foundation/habitat/bake.py` traces each movable prop against itself, so a cavity shades itself. Props still do
  not leave a shadow behind on the furniture they are lifted from.
- `foundation/habitat/habitat.gd` eases a prop up and down over 0.25 s. Dragging in the lower third of the screen
  tips it up to 60 degrees toward the eye. Letting go returns it upright. Put back restores the exact transform.
  On a portrait phone the prop is held nearer the middle, because the old offset put it off the screen.

Looking at the first close-up found a fault the gate had missed: a brass petal poked through the wall into the
vase. The petals now follow the body, S1 looks for such intruders, and a test holds it.

Shallow bowls are compared to their own lit lip in S5, not to their shaded underside. Deep vessels keep the plan's
60 % rule.

## T1b: export profiles

    python -B aaa/export_web.py BUILD TEMPLATE [--profile standalone|delivery|both]

- `standalone` is the default and writes `BUILD/godot`. Against the old exporter on the same input, every file
  was identical except `index.pck`, where four bytes differed: a random id Godot gave the scene's only node. That
  id is now fixed, so two exports of one build match byte for byte.
- `delivery` writes `BUILD/delivery`: `.br` siblings (quality 11, window 24, each decoded and compared), the
  engine under `engine/<id>/`, `engine_manifest.json`, and a shell that loads `/engine/<id>/index` and its own
  `index.pck`. The id is the SHA-256 of the four engine files' digests, as in §2.2.
- Each run starts from an empty Godot project. It checks the engine against the template archive and the names
  inside the pack against a fixed list. **It now stops if an export folder holds a file it did not write**, where
  the old script silently kept it.
- `mirasa-ops verify-export` checks every `.br` (approved name, regular file, identity present, decodes to the
  same bytes within a size limit) and the shared engine record. `buildTourBundle` lists sidecars only with
  `includeSidecars: true`. No command passes that, and publishing a delivery build is refused, because the app's
  manifest reader rejects `.br` entries today. `initial_bytes` still counts identity files only.
- `ops/mirasa-ops/test/delivery-server.mjs` models the §2.2 HTTP rules on localhost for tests and measurement.

### Cold transfer, `aaa-t1`, Chrome at 390 x 844 on localhost

| File | Original bytes | Brotli bytes |
|---|---:|---:|
| `index.pck` | 44,051,396 | 18,510,259 |
| `index.wasm` | 39,514,754 | 6,902,599 |
| `index.js` | 279,815 | 59,854 |
| `index.html` | 82,372 | 20,366 |
| Opening photo (JPEG) | 146,933 | sent as is |
| `blueprint.png` | 37,360 | sent as is |
| **First visit, body bytes** | | **25,677,371** |
| **With response headers** | | **25,679,442** |
| **Return visit, engine cached** | | **18,714,918** |

Target 27,000,000. The two audio worklets (1,820 and 895 bytes as Brotli) are not requested at startup. This is
localhost: it says nothing about what Cloudflare, Caddy or the app would send.

## Checks

| Check | Result |
|---|---|
| `foundation/verify.py` on `aaa-t1` | S1 to S5 pass |
| The same on v10 | fails: S1 x4, S2 x24, S4 x1 |
| Tests: `foundation/mesh`, `tests`, `pipeline`, `ops/mirasa-ops/test` | 15, 86, 8 and 5 pass |
| Native `--test` | 9 rooms, no failures |
| Native `--interactions` | `HABITAT_PASS`, 81 door positions |
| `held_check.gd` (native) | all four props lift, tip, return exactly. 0 holes in 7,680 samples at 0, 20, 40 and 60 degrees for both vases |
| The same against v10 | up to 6,362 holes (foyer vase) and 3,093 (dining vase) |
| `aaa/verify.py` with 20 captures, splat and `web-test.mjs` | pass |
| `mirasa-ops verify-export`, both profiles | pass |
| `godot-web-test.mjs` with W6, both profiles | pass, touch and mouse |
| `godot-web-test.mjs --bridge` | T1 to T7 pass. **The last step fails**, waiting for `tour-enter` in the React stage. The unmodified test fails at the same step |

Build and logs: `/Volumes/AtumRelease57/mirasa-work/aaa-t1`. The inspected close-up is `held-vase-fixed.png`.

    PY=/Volumes/AtumRelease57/mirasa-work/light-env/bin/python; A=/Volumes/AtumRelease57/mirasa-work/aaa-t1
    $PY -B -m unittest discover -s foundation/mesh -t .
    $PY -B foundation/verify.py --build $A --blueprint data/blueprints/zr3-1615.blueprint.json
    godot --path $A/MirasaAAA --script $PWD/foundation/mesh/held_check.gd -- --held $A/held $A/solids.json
    node --test ops/mirasa-ops/test/*.test.mjs
    node ops/mirasa-ops/test/delivery-server.mjs $A 8080    # then: node aaa/godot-web-test.mjs $A <printed URL>
    node aaa/godot-web-test.mjs --wire $A/delivery

## Known limits

- Run `held_check.gd` with nothing else heavy running. Alongside a build one frame stalled for seconds, the drag
  was read as a turn of the head and the check failed. Both later runs, with the machine idle, passed.
- The photo caption check in the web test assumed a fixed Vietnamese label, and failed on the pilot's gallery.
  It now reads the label from the build.
- The browser W6 covers the foyer vase. The native check covers all four movable props.
- Physical iPhone and Android phones were not tested.
- `aaa/README.md` does not describe `--profile` yet. It was outside this slice's file list.

## Next

1. Someone who owns the app stage should look at the failing last step of the bridge suite.
2. T1c moves the compiler and exporter into `foundation/`.
3. The app-side delivery work in §5 comes after E3 and E4. Until then publish the standalone profile only.
