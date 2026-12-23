# Acceptance

Suites that use a finished build as a visitor would. `foundation/verify.py` runs them all through `run.py`.

```sh
python foundation/acceptance/run.py --list
python foundation/acceptance/run.py "$BUILD" --only live,wire
node foundation/acceptance/bridge.mjs                          # needs no build
```

| File | Looks at |
|---|---|
| `live.mjs` | The export as one visitor: loading, HUD, rooms, gallery, map, keys, lights, a held vessel |
| `feel.mjs` | Sticks, tap to walk, sound, measuring, words in both languages, framed and alone |
| `bridge.mjs` | The page against `contracts/mirasa.tour-bridge-1.md` with a mock engine, T1 to T8 |
| `wire.mjs` | Bytes of a first and a second visit to the delivery export |
| `iphone.py` | By hand, needs Xcode: sound in an iPhone web view, framed from another origin as on the live site |
| `compare.py` | Contact sheets. They hold private photos and stay in the build folder |
| `../exterior/web_check.mjs`, `../kit/light_check.mjs` | Every pack and every failure of a pack. Light, periods, texture units |

Everything a suite expects comes from the build's own `unit_frame.json`, never from one listing. What a home gives no
occasion for is printed as `n/a` with the reason.

A step passes when its command succeeds **and** prints every line it promises. Evidence is bound to the digests of the
files it looked at. On a busy computer a step can fail for lack of time: quit other programs and run it again. A
failed step is always repeated, a passed one only with `--again`.
