# Shapes from the shared engine

23 December 2026. Branch `feat/shared-solids`, on top of `feat/photo-camera`.

**Why.** The owner wants general engine parts in Atum World, where other projects use and mend them too. Closed solids are the
first: they need no home, no photo and no browser.

**What.** Atum World pull request 14 (merge `b718424`) holds the shapes and the check. `foundation/atum/` is a copy of that
commit with a digest per file. `foundation/mesh/` only passes the shapes on, and `verify.py` lost its own copy of the check.
S5, the darkness inside a vessel, stays here because it depends on this engine's light.

**The review on the way found faults that this engine had as well**: a basin without walls, a wall that thins at a corner, a rod
or a lid across the mouth and a second body turned inside out all passed S1 to S3. They no longer do.

**Checked.**

- Three homes drawn by the old and the new code: the same bytes (`824ed2ff…`, `0bc5fda9…`, `2e902e94…`).
- The finished build of the measured home: 55 of 55 bodies pass the stricter check.
- `foundation/mesh`: 20 tests, one of which fails when a copied file is edited.

**Next for Atum World.** Baked room light for browsers, doors and curtains that work, and the picture checks.
