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

## The view outside
- A side may be `wide`: one strip of 2048 by 1024 for a whole front filmed in a single pan. A side was 496 pixels across,
  made for a loggia. `like` lets openings in other walls share that picture from their own eye.
- `align side --focal low-high` finds a pan's focal length without a still.

## Surfaces
Stone figures `cloud`, `trowel` (mottled, with short drag marks), `breccia`, `sweep`; the straight-grained veneer `combed`; picture motifs `towers`, `mane`, `cables`, `houndstooth`.

## Checks
A curtain may hang from a `rail` below the ceiling. A washer's drum is dark whatever its door wears. A splashback may stop low
where the run backs onto a half wall. A clear table top shows by its edge. A fixed frosted window is frosted through: glass
and film 7 mm apart fought for the same pixels from across the room.

The measuring check allows a skin on one wall of a pair only, as rooms now have since paper joined the wall core.

## What the first full bake found
- **Browser light.** The stand-in for bounced sun was the same everywhere, so rooms without a window came out up to 26% too
  bright. It now follows the sky light that arrives. The middle of all views went from 1.13 to 1.05 times the native picture.
- **Reflections of a thin lit line** were a row of dots, bright enough to show on lacquer. Texels beside something lit now take
  64 rays.
- **Sun shadow.** Four cascades over 95 m drew every room up to four more times. Two over the size of the home are as sharp.
- **Self-lit finishes** other than `light` failed L1, though the lightmap has no place for any of them.
- **The tape check** (W4) wanted two bare walls. A home with cladding on every wall has none, so it now accepts the face of what is
  fixed to a wall, at the distance the compiler gives.
- **The fallback pack** gives up its large maps, least important first, before its textures pass the ceiling.
- **Hidden areas that overlap** spoiled each other's cover and only P2 noticed. `gallery.py` refuses them.
- **A pillow that can be lifted** was open along its seam and undeclared. It is one closed body now.
- Hidden lights are set per metre and stand clear of the wall. They were too weak to see. A display cabinet lights its shelves.
- `frosted` glass glows by day and goes dark at night. New: a `globe` table lamp, tiles that are not square (`rows`), hills with
  a `disc`, and `tour.start`, `shut` and `drapes` for what a visit finds.
- **Drawn sheers** were a flat grey film. They have a shader of their own now (`habitat/sheer.gdshader`): daylight comes through
  the cloth and its folds show white. It repeats the shape in Atum World's `drape.gdshader` and belongs there. A host that
  copies the engine's files has to copy this one too.

Kit, materials, trace and root suites pass. The builds are private and stay out of git.

## Where it stopped
The first full build passed 32 of 43 gates, so it was no one-shot. The changes above answer its failures, and the second full
build was stopped three minutes into its bake when the session was wrapped up. So none of them has been through the
full gates yet. Two tests in `tests/` still described the old bounced light and the old reflections; they follow the change now.
The finished home has not been rebuilt with them. See `session-logs/2026-12-23-handoff.md` on main.
