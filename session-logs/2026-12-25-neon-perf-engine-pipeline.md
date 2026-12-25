# Performance, reliability and lean-down pass: engine, export, verify and pipeline

Worker 3 (`neon-perf-engine-pipeline`) pass on `main` @ `dcf5cde`. Every build and web export output was verified 100% byte-identical (216/216 files SHA-256 identical on `units/_smoke` compile + `--profile both` export) with all 43 gates and zero `ResourceWarning`s.

## Key changes

- **Web export & PCK inspection (`foundation/export_web.py`, `foundation/kit/pack.py`)**:
  - Parallelized Brotli quality-11 compression across `min(4, os.cpu_count())` workers.
  - Added content-addressed Brotli disk cache under `$XDG_CACHE_HOME/mirasa/brotli` (default `~/.cache/mirasa/brotli`) keyed by `(content_sha256, brotli_version, quality, lgwin)` with atomic temp-file writes and `brotli -dc` SHA-256 verification on read.
  - Read Godot template engine files once per export, cached resized sky WebPs across tiers sharing the same sky size (`portable`/`mobile`), and reused raw SHA-256 digests across compression and manifest generation.
  - Added single-pass `mmap`-backed `pack.Pack` context manager in `foundation/kit/pack.py` so `.pck` entries and MD5 checks are read once per pack instead of 5–6 times across `names`, `textures`, `read`, and `memory`.
- **Compile, probes, nav surfaces, audio & exterior (`foundation/compile.py`, `foundation/materials/probes.py`, `foundation/materials/surface.py`, `foundation/nav/surfaces.py`, `foundation/audio/synth.py`, `foundation/exterior/{project,pano,align}.py`, `foundation/kit/scene.py`, `foundation/tools/camera.py`)**:
  - `probes.py`: eliminated duplicate primary Embree `world.hit()` calls in `_level0`, batched all 98 grid positions of `world.free()` into one raycast call, batched `lobes()` across all rooms simultaneously per `(size, level, face)`, and skipped zero/negligible-weight `powf` entries (`cos <= cutoff` and `power == 1`).
  - `nav/surfaces.py`: added fast single-triangle bypass in `_reduce` (reusing `foundation.atum.pointing.surfaces.{flatten,cluster,areas,LARGE,STEP,SCHEMA}` directly, 100% byte-identical `surfaces.bin`) and O(N log N) owner grouping; avoided redundant `unit_frame.json` reads/writes in `compile.py`.
  - `materials/surface.py`: parallelized per-tier texture shrinking in `stage()`, cached `surface.py` digest once in `render()`, and closed `Image.open()` handles in `Canvas.image()`.
  - `audio/synth.py`: parallelized `ffmpeg` Vorbis clip encoding in `render()` and added verified atomic disk cache in `stage()` under `~/.cache/mirasa/audio/`.
  - `exterior/{project,pano,align}.py`: replaced `np.take(..., range(...))` in `blur()` with zero-copy slicing, combined `inpaint()` colour + weight blur into one 4-channel pass, avoided double `camera.pixels()`/`sample()` in `side_view()`, passed precomputed `dirs` and padded bounding box in `register()`, accelerated `align.pairs()` with 2D integral images and FFT cross-correlation, and vectorized `align.agree()` batched SVDs.
  - `kit/scene.py` & `tools/camera.py`: single-pass `feature_centres()` for handed marks and closed `Image.open()` handle in `camera.picture()`.
- **Verification & acceptance (`foundation/verify.py`, `foundation/kit/{budgets,gates,light,privacy}.py`, `foundation/acceptance/*.mjs`)**:
  - Parsed `web/unit.glb`, `web/unit_frame.json`, and lightmap `Pages` once in `verify.py` and shared read-only across `verify()`, `gates.built()`, `budgets.built()`, `light.built()`, and `privacy.built()`.
  - Parallelized vessel checks in `verify()`, `brotli -dc` verification in `budgets.g2()`, and `staged()` lamp rays; sped up `gates.foreign()` with `pack.Pack` + fast C bytes substring prefilter before regex and `gates.lint()` with whole-file pre-check.
  - Consolidated shared Playwright helpers (`watchErrors`, `touchSession`, `floorAt`, `waitReady`, `listen`, `settleFrames`) into `foundation/acceptance/chrome.mjs` and leaned down duplicated server/ack/assertion boilerplate in `bridge.mjs`, `live.mjs`, `feel.mjs`, and `wire.mjs` with every test and assertion preserved.
- **Pipeline & tests (`pipeline/{colmap_plan,blueprint,doorway_clips}.py`, `tests/`)**:
  - Vectorized `colmap_plan.py` `_heatmap()` 5-tap separable stencil, `manhattan_angle()` `bincount` histograms, and O(1) event-ID mapping; deduplicated `blueprint.py` room palette/opening span helpers; added `Popen` context manager, `cumsum`-vectorized `detect_change_points()`, and parallel hero-frame extraction in `doorway_clips.py`.
  - Fixed unclosed `Image.open()` `ResourceWarning` in `tests/test_photo_camera.py:123` and parallelized/batched repeated decode/Node subprocesses in `tests/test_t4_feel_utility.py`, `tests/test_t2_exterior_probes_vram.py`, and `tests/test_t3_lightmap_desubdiv.py`.

## Before vs after timings (Mac mini, Apple Silicon, 8 GiB RAM)

| Benchmark | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| `python -m unittest discover -s tests` (220 tests) | 55.77 s | 35.13 s | 1.59x (0 warnings) |
| `compile.py --unit units/zr3-1615 --draft` (non-light) | 63.66 s (44.1 s) | 39.34 s (18.6 s) | 1.62x (2.37x non-light) |
| `compile.py --unit units/_smoke --bake` (non-light) | 83.64 s (21.4 s) | 68.42 s (8.5 s) | 1.22x (2.52x non-light) |
| `export_web.py --profile both` (`_smoke`, cold cache) | 144.94 s | 128.41 s | 1.13x |
| `export_web.py --profile both` (`_smoke`, warm cache) | 144.94 s | 43.83 s | 3.31x (-101.1 s) |
| `verify.py --unit units/_smoke --build ... --no-run` | 48.51 s | 18.91 s | 2.57x |
| `verify.py --unit units/zr3-1615 --static` | 2.67 s | 0.76 s | 3.53x |
| `nav/surfaces.py` `build()` on `zr3-1615` | 13.37 s | 3.19 s | 4.19x |

## Verification

- `tests/` (220 tests, `-W error::ResourceWarning`): pass (35.13 s)
- `foundation/kit` (41 tests): pass (12.99 s)
- `foundation/materials` (10 tests): pass (1.70 s)
- `foundation/mesh` (20 tests): pass (47.96 s)
- `pipeline` (8 tests): pass (0.56 s)
- `verify.py --static` on `units/_smoke`, `units/zr3-1615`, `units/demo-studio-a`: all pass
- End-to-end compile + `export_web.py --profile both` + `verify.py --no-run` on `units/_smoke`: 216/216 output files byte-identical SHA-256 vs baseline, 0 failures.
- `node --check` on all `foundation/acceptance/*.mjs`: pass.
