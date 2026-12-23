# 2026-12-22: Slice T5, one skill, two homes, one gate

Branch `t3/assemble-turnkey-reconstruction`, on `01ad73e`. Finished on 2026-12-23. Source:
`docs/TURNKEY_ENGINE_PLAN.md` §3, §4, §5.1, §5.2 and D10. Not pushed, not deployed. Start at
`skills/mirasa-apartment-reconstruction/SKILL.md`, or at `foundation/README.md` for the engine.

## What changed

- **T4 over T3.** Walking feel, sound, tap to walk and measuring run on the lightmapped build. `compile.py` and
  `export_web.py` make their data, `tour.gd` calls `feel_hooks.gd`.
- **One gate.** `foundation/verify.py --unit units/<id> --build <dir>` runs B, H, S, L, G, P and W, plus C1, the delivery
  contract against `mirasa-ops` and the app's own parser. `verify_feel.py` is gone. `--static` checks data in seconds.
  The browser and player steps live in `foundation/acceptance/`, with Playwright pinned in `foundation/package.json`.
- **Delivery.** `mirasa-ops` lists only the four approved `.br` files and never one of the engine. `verify-export` accepts
  a shared-engine export. `node --test` no longer runs the helper server. `app/` and `contracts/` are untouched.
- **Skill.** `SKILL.md`, five references, templates and `foundation/tools/new_unit.py`. The kit catalog is generated and a
  test fails when it is stale.
- **`aaa/` is deleted.** Its history is `docs/AAA_HISTORY.md`. Nothing active refers to it. The lint message in
  `app/eslint.config.mjs` and one sentence in `contracts/mirasa.tour-bridge-1.md` still name the folder, and `web/index.html`, the old Three.js viewer, has no user left.
- **Second home.** `units/demo-studio-a/`, a made-up studio of 38 m² that differs from ZR3 wherever the engine could
  have taken something for granted.

## What the second home and the pictures found

- **Loggia black in every Web build since T2.** Godot's Compatibility renderer draws no sky reflection here, so black
  paint outside every reflection box was a hole. The shader now mirrors its own sky model there.
- **A 3.2 % light step at the ensuite door head** (L5). Two guesses met behind a door frame. `pack.py` now joins one texel
  more. No seam steps by more than one 8-bit code now.
- **Showers were stretched** with their size. They are drawn in real metres now, with a riser on any wall and a kerb.
- **The HUD title stayed Vietnamese** in the English interface.
- **Checks that only fitted ZR3** were rewritten:
  - S5 blamed an open cup for a downlight that shines into it. The walls may now return that share, and nothing more.
  - W6 now compares the mouth of a held vase with the same view without the vase. Before, it compared averages.
  - W4 looks for opposite walls from every view. Furniture is tried in every part of an L-shaped room.
  - W7 names the mirrors that no listed view shows.
  - **L6 is looser:** the four times of day must differ by 0.05 in daylight, not 0.1. The studio's deep corner has
    0.094, ZR3 0.156. A player that ignores the hour has 0.

## ZR3 against its photos and video

All 17 assumed sides were checked. None is assumed now: 18 rows are high, 5 medium. Four things were wrong and are
fixed: the ensuite toilet's panel is on the left, the shared toilet has none, the shared shower is a fixed pane with a
kerb and its riser on the end wall, and the main bedroom's moving sash is at the low end. Details: `units/zr3-1615/README.md`.

The mirror in `Master WC_.jpg` reflects people. That area is hidden, and P2 checks that it stays so.

## Numbers

Builds: `/Volumes/AtumRelease57/mirasa-work/aaa-v11-zr3` and `aaa-v11-studio`, media in `aaa-v11-media`. All `--bake`.
Megabytes are decimal.

| | T3 | ZR3 v11 | Studio | Limit |
| --- | --- | --- | --- | --- |
| Triangles | 279,920 | 279,508 | 145,192 | 450,000 |
| `unit.glb` | 10,840,892 bytes | 10,824,200 bytes | 5,234,772 bytes | 14 MB |
| Bake: light, whole compile | 129 s, 158 s | 125 s, 152 s | 44 s, 57 s | 900 s |
| Bake: peak memory | 1,281 MB | 1,150 MB | 1,283 MB | 3,000 MB |
| Draw calls, worst view, Chrome | 1,276 | 1,298 | 391 | |

| Home and pack | Brotli bytes | Limit | Texture memory | Ceiling | First visit | Limit | Next home |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ZR3 `index.pck` | 8,316,417 | | 42.8 MB | 64 | 15.55 MB | 24 MB | 8.59 MB |
| ZR3 `unit.mobile.pck` | 11,850,652 | 16 MB | 42.7 MB | 64 | 19.09 MB | 24 MB | 12.12 MB |
| ZR3 `unit.desktop.pck` | 22,263,591 | 24 MB | 73.2 MB | 128 | 29.50 MB | 32 MB | 22.53 MB |
| Studio `index.pck` | 5,826,881 | | 39.5 MB | 64 | 12.84 MB | 24 MB | 5.87 MB |
| Studio `unit.mobile.pck` | 9,461,668 | 16 MB | 39.5 MB | 64 | 16.47 MB | 24 MB | 9.51 MB |
| Studio `unit.desktop.pck` | 16,981,547 | 24 MB | 61.2 MB | 128 | 23.99 MB | 32 MB | 17.02 MB |

"Next home" is a visit whose shared engine is already in the browser's cache. Walking, sound and measuring add about 1.2 MB to each pack.

## Gates

| | ZR3 v11 | `demo-studio-a` | `_smoke` |
| --- | --- | --- | --- |
| B1-B6, H1-H4, S1-S5, L1-L7, G1-G4 | pass | pass | pass |
| P1-P3 | pass | not applicable: no owner photos | not applicable: no owner photos |
| P4-P6 | pass, one notice | pass | pass |
| W1-W10, C1 | pass | pass | pass |

Both homes were built and verified twice: ZR3 first, then the studio first in an empty folder with an empty texture
cache. All 141 and 85 files of `web`, `tex`, `light`, `godot` and `delivery` came out byte for byte the same. A checksum
over every source file was the same before, between and after. B6 looks for names of the other homes in the sources and
in the unpacked exports, and found none. `tests/test_t5_portable.py` renames, mirrors, stretches and moves the studio,
and every static gate still passes.

Suites on the final code: `tests` 174, kit, mesh and materials 51, `mirasa-ops` 9, the app's storage, publishing and
delivery tests 129, `test_consumer` with 23 checks in another Godot project, and the framed bridge T1 to T8 as part of
W8. `mirasa-ops verify-export` passes on both delivery exports. The app's parser accepts the ZR3 bundle. The studio gets
no bundle, because it has no real picture for a poster.

The contact sheets in `compare/` were looked through for both homes, against v9 and the owner's photos. They hold
private photos and stay outside the repository.

## What to know before relying on it

- **For the owner:** P4 notes that the gallery shows `View phòng khách.jpg` without the masks that the built view has.
  Whether it, and the photo with the mirror, may be public is theirs to decide.
- **No physical phone was tested.** Open: iPhone Safari and an Android phone, for speed, heat, sound after the first
  touch, both sticks at once, and memory.
- The studio has 12 sides marked as assumed, because no photo of it can exist. It can never be published.
- Shower glass is bluish on Metal only, as in v9. The Web build is neutral.
- By day the loggia's walls are darker on the Web than on Metal, which adds sky light that the louvers would block.
- Bedroom windows open at the top in reality and slide in the model. The hand spray by the shared toilet is missing.
- Sizes come from the published floor area, not from a tape.

Next: the owner's review, then a run on real phones.
