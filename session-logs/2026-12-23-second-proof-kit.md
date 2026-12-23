# 2026-12-23: what a second home asked of the kit

A new home was rebuilt from listing media alone, to see whether a first pass holds without its owner. This log covers the
generic changes. Nothing here names or special-cases a home.

## Shell and light
- Rooms carry `soffits` (lower ceilings over a rectangle) and a crown moulding. Tall fixtures, curtains and lamps follow the local height.
- `shell.lamp_color` sets the colour of all lamps. It was a constant in the player, so every home came out warm.
- Wall tile and paper now continue over doors and under windows, and round a wall end when both sides wear the same.
- The grain of a standing veneered board ran sideways on its two narrow faces. Fixed in `Scene.box`.
- `Scene.cap` refuses an open rim at once. Before, only a draft compile found it.

## Archetypes
Bar pendant, chandelier, soffit, cornice, wall moulding, half wall, wash counter, bathtub, wall mirror, air grille, storage rack.
New styles and options: quilted `duvet`, headboard `channels` and `rows`, tub chair, pouf, slab table with a frame, oval glass and
drum tables, four-door refrigerator, hinged wardrobe pairs, ribbed panel, side leaf beside a door, four-panel balcony slider.

## Surfaces
Stone figures `cloud`, `trowel`, `breccia`, `sweep`; the straight-grained veneer `combed`; picture motifs `towers`, `mane`, `cables`, `houndstooth`.

## Checks
Kit, materials, trace and root suites pass. The builds are private and stay out of git.
