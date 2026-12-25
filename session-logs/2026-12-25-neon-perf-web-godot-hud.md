# 2026-12-25 — Web HUD, Godot Player & Shader Performance / Lean-Down Pass (Worker 4)

Scope: `web/**`, `foundation/godot/**`, `foundation/habitat/habitat.gd`. Base commit `dcf5cde`.

## Changes
1. **Deleted dead legacy viewer (`web/index.html`)** — confirmed zero active code/test references (`-264 LOC`, `-12,697 bytes`).
2. **`web/godot-controls.js` & `web/godot-hud.css`** (`-307 LOC`, `-4,738 bytes` in JS):
   - Cached DOM element lookups (`el()`), button value/icon child references, and room lookup map (`roomById`).
   - Added change-gated DOM writers (`setText`, `setAttr`, `setHidden`, `setVal`) and cached last-rendered strings across `render()`, `placePlayer()`, `renderRuler()`, `showAction()`, and `sound.show()`.
   - Eliminated forced synchronous reflows (`getBoundingClientRect()`) inside hot `pointermove` stick-drag loops by caching pad center coordinates on `pointerdown` (and refreshing on `resize`) and caching fallback canvas scale on `look()` start.
   - Added listener/bed parameter change-gating in `soundTick()` to skip redundant WebAudio `AudioParam` scheduling when stationary.
   - Cleared active pointer set (`down.clear()`) inside `release()` to prevent stuck touch-tap state across iOS Safari visibility/focus transitions.
   - Deduplicated `mirasa.tour/1` bridge command validation/ack paths, state commit/contextual updates, modal helpers, and ruler tool bindings.
   - Added `will-change: transform` to `#stick`, `#look-stick`, and `#player` in `web/godot-hud.css`.
3. **`web/pack-select.js`** (`-16 LOC`, `-616 bytes`):
   - Short-circuited WebGL2 probe to test only candidate packs in preference order and stop at the first working pack (cutting boot `readPixels` probes in half on desktop/mobile).
   - Reused a single texture + `Uint8Array(4)` buffer, deleted compiled shaders after linking, and immediately released the probe context via `WEBGL_lose_context`.
4. **`foundation/godot/{tour,host_web,feel_hooks,audio,measure,unit_frame}.gd`, `foundation/habitat/habitat.gd`, and shaders** (`-153 LOC`, `-9,241 bytes`):
   - `host_web.gd`: epsilon-gated `place()` with `reset_place()` on map open, dropping stationary map `placePlayer` JS-bridge calls from `59.91/s` to `0.00/s`.
   - `audio.gd`: pre-indexed rooms and pre-filtered door/water/curtain items in `setup()`; change-gated `soundTick()` at 12.5 Hz when moving/changing (with 2-tick settle) and throttled stationary heartbeat to 2.5 Hz (`IDLE_PERIOD = 0.40s`), cutting stationary `soundTick` bridge traffic by ~80% while preserving `feel.mjs` `fresh()` latency.
   - `tour.gd`: replaced per-frame `last_hud` Array allocation with 4 scalar fields; preloaded shaders as constants; cached `wall_aabbs`, static mirror sight/frustum/viewport geometry, and `rails_data`; checked mirror frustum before wall raycasts and skipped mirror/room/carried-prop/rail-lean/TV-UV recomputation when stationary or off.
   - `unit_frame.gd`: cached `frame_inv` and `is_identity` fast-path; deduplicated floor lookups (`_floor()`) and eliminated double `to_local()` inside `blocked()`.
   - `measure.gd` & `feel_hooks.gd`: cached curtain node references, `has_entry_door`, and per-frame `body` lookup.
   - `habitat.gd`: skipped creating desktop-only `focus` button / `CanvasLayer` on Web and change-gated native `focus.visible` / `focus.text`.
   - Shaders (`surface.gdshader`, `pano.gdshader`, `mirror.gdshader`): reused `INV_VIEW_MATRIX` world normal, replaced `pow(1-ndv, 3)` with multiplies, hoisted `1/textureSize(probe_map, 0)` out of `reflected()`, skipped empty portals / daytime `atan` / non-tower night window math in `pano.gdshader`, and branched live vs fallback mirror shading + `dot(p, p)` in `mirror.gdshader`.

## Before vs After Metrics
- **`web/`**: `2,446 LOC (120,430 B)` -> `1,859 LOC (102,423 B)` (`-587 LOC`, `-18,007 B`)
  - `web/godot-controls.js`: `1,535 LOC (67,438 B)` -> `1,228 LOC (62,700 B)` (`-307 LOC`, `-4,738 B`)
  - `web/pack-select.js`: `127 LOC (5,161 B)` -> `111 LOC (4,545 B)` (`-16 LOC`, `-616 B`)
  - `web/index.html`: `264 LOC (12,697 B)` -> deleted
- **`foundation/godot/` + `foundation/habitat/{habitat,check}.gd`**: `3,081 LOC (111,854 B)` -> `2,928 LOC (102,613 B)` (`-153 LOC`, `-9,241 B`)
- **JS-bridge calls/sec & Chromium WebGL2 timing (`units/_smoke`)**:
  - Stationary (map closed): `11.81 calls/s` (56.1 FPS, 17.82 ms avg) -> `2.40 calls/s` (`-79.7%`, 60.0 FPS, 16.67 ms avg, 16.7 ms p95)
  - Stationary (map open): `71.89 calls/s` (`placePlayer 59.91/s`, `soundTick 11.98/s`) -> `2.40 calls/s` (`placePlayer 0.00/s`, `soundTick 2.40/s`, `-96.7%`, 60.0 FPS, 16.67 ms avg, 16.7 ms p95)
  - Moving + turning (map open): `45.94 calls/s` -> `38.28 calls/s` (`p95 16.7 ms`)

## Verification
All checks passed on a freshly compiled `--bake --offline` + exported `units/_smoke` build (with `/tmp/mirasa-heavy-test.lock` serialization) and scratch build cleaned up afterwards:
- Offline unit tests: `tests.test_t4_feel_utility`, `tests.test_t2_exterior_probes_vram`, `tests.test_t3_lightmap_desubdiv` — **73/73 OK**.
- Native Godot checks: `import`, `walk`, `actions` (`HABITAT_PASS`, `POSE_PASS`, `PATH_PASS`, `MEASURE_PASS`), `shader-metal` & `shader-compat` (`decode_error 0.00195 = 0.50/255`), `foundation.kit.test_consumer` (`CONSUMER_PASS 23 checks`).
- Chromium WebGL2 acceptance suites: `bridge` (T1–T9), `packs` (7 cases), `light` (L6, 9 fragment samplers / highest unit 14 <= 16), `live` (W1, W2, W6, W9, L6), `feel-mobile-feel`, `feel-desktop-feel`, `feel-mobile-vi`, `feel-mobile-en`, `feel-desktop-vi`, `feel-desktop-en`, `feel-framed`, `feel-bare` — **100% PASS**.
