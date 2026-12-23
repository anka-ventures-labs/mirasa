# Walking and measuring from the shared engine, and version 10 of ZR3-1615

23 December 2026. Branch `feat/shared-walking`.

**What.** The fourth and fifth part that moved to Atum World (pull requests 17 and 18, merge `60ee9d5`). `foundation/atum/walking/` moves the body
and finds its way, `foundation/atum/walkgrid/` makes the grid, `foundation/atum/measuring/` points, measures and judges furniture,
`foundation/atum/pointing/` makes the compact surfaces. Here stay `godot/feel_hooks.gd` (keys, taps, words, sounds),
`godot/measure.gd` (furniture on offer, languages, the page), `nav/lattice.py` and `nav/surfaces.py` (what of a home goes in).
`godot/stride.gd`, `godot/pathfind.gd` and their pin are gone: Stride comes with the shared walker.

**What changes for a home.**

- A way no longer cuts the tip of a door that stands ajar and then stops as blocked.
- Someone on the threshold cannot pass through a door that shuts on them, and gets out on their own side.
- While a door moves, nobody is told that the way is blocked. The door that is named is one that would help.
- Slanted walls and what stands at an angle keep their place under the tape. They were up to 14 mm off.
- Thin rails and trim can be tapped and measured. They used to vanish from the surfaces, which grow by 15 %.
- The tape finds walls at any angle within 3 cm, and never leaves a table for a wall that does not touch it.
- Furniture whose open side is narrower than about 40 cm is judged from where somebody would stand.

**Checked.** The grid of ZR3-1615 is the same cell for cell (12,241). 14,904 furniture verdicts in two homes are the same as
before. Every door, seat and way of both homes passes the player's own checks. In Atum World each guard was broken once, and every
break was noticed. Two independent reviews of each part found 40 faults in all. The last round of fixes was checked by its author only.

ZR3-1615 baked in full and exported: 43 of 43 gates. All 35 views in both renderers differ from version 10 by at most 0.35 of 255 on
average. In a fresh worktree the browser gates need `npm ci --prefix foundation` and `npm ci` in `app/`.

**Release record: version 10.** ZR3-1615 is live since 23 December with the shared room light
([shared room light](2026-12-23-shared-room-light.md)), built from `dbeb465`. Bundle `652ad34feb1e…`, all 24 served files compared with the build.

**Release record: version 11.** ZR3-1615 is live since 23 December with the shared walking and measuring, built from `6c15e98`.
Bundle `410d817b68ad…`, all 24 served files compared with the build. The Mac app is the same build.

**Not moved: the made sounds.** Atum World now has an engine for recordings and holds that synthesised sounds are heard as fake.
A home should take that engine and cleared recordings instead.

**Next for Atum World.** Colours measured in photos, and the seamless maps.
