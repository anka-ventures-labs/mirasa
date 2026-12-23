# Doors, curtains, seats and things to lift from the shared engine

23 December 2026. Branch `feat/shared-handling`.

**What.** The second part that moved to Atum World (pull request 15, merge `96786a2`). `foundation/atum/handling/` is the copy,
`foundation/habitat/habitat.gd` keeps what only a home has: the television, the Mac app's button and its words.

**What changes for visitors.** Faults that two reviews found in the old script:

- A carried thing stays on this side of walls and glass, also while it is picked up and set down.
- Doors and the balcony panel stop for someone who sits, and for the place they get up to.
- A seat is not offered while a door stands in it.
- The balcony panel's collider follows its real shape.

**Checked.**

- ZR3-1615 built with it: 43 of 43 gates, pictures the same as in the live version.
- `foundation/kit/test_consumer`: two homes in a host project, 23 checks.
- In Atum World: 38 guards broken one at a time, each noticed by the test.

The last round of fixes was checked by its author only.

**Next for Atum World.** Baked room light.
