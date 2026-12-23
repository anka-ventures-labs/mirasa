# Baked room light from the shared engine, and version 9 of ZR3-1615

23 December 2026. Branch `feat/shared-light`.

**What.** The third part that moved to Atum World (pull request 16, merge `9c93601`). `foundation/atum/roomlight/` bakes,
`foundation/atum/roomlight_view/` reads the pages in a shader. `foundation/habitat/bake.py` keeps which groups are fixed and the
older light per vertex, `foundation/habitat/pack.py` the finishes of a room's shell.

**What changes.** Two independent reviews found nine faults in the old baker. For a home these matter:

- Coloured light lost energy: sky and lamps were stored as luminance beside a tint whose brightest channel is 1. They are now
  that channel. ZR3-1615 gets 6 % more daylight and 11 % more bounced lamplight on its median lit texel. Its pictures are up
  to 4 % brighter, and nothing burns out.
- Joints between unevenly divided pieces, very narrow lamps, and round lids of a few millimetres.

Two readers here followed: gate L4 compares the brightest channel (`kit/light.py`), and the room reflections no longer tint the
downlight pools, as the shader never did (`materials/probes.py`). The older light per vertex keeps its energy the same way.

**Checked.**

- ZR3-1615 baked in full and exported: 43 of 43 gates. Old and new pictures compared, all views, both renderers.
- Before the fixes the shared baker gave the same bytes as the old one, for drafts of two homes and a full bake.
- In Atum World: 48 lines broken one at a time, each noticed. The last round of fixes was checked by its author only.

**Release record: version 9.** ZR3-1615 is live since 23 December with the shared doors, curtains and carried things
([shared handling](2026-12-23-shared-handling.md)), built from `46fa382`. Bundle `b58ae571869a…`, all 24 served files compared with the build.

**Not covered.** Sky and lamps share one tint where both arrive, so each shows a little of the other's colour.

**Next for Atum World.** Walking, tap to walk and measuring.
