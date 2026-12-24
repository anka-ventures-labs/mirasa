# The ninth home: dark timber, joinery and hidden light

24 December 2026. An unseen corner flat with three bedrooms, fitted out by a design firm, from twenty listing photos without a plan or a video. Three
drafts, then one full build on the engine frozen at `cefd5c0`. It belongs to other people, so nothing of it is in the repository.

**It does not count as one shot.** 28 gates pass, 3 fail: L4, L5 and W7. The rest needs the Mac. L4 and W7 were slips in the data, L5 was the engine.

Against 19 photos from their own cameras: walls, doors, joinery and windows fall on the photo, mostly within a few pixels. **The light did not hold
up.** Ceilings were grey with hard-edged patches, a rectangle of floor had its own shine, amber coves were white, and sun lay on beds in rooms that
face north. The chairs, the armchair and the low table were other models. Outside, the towers were right and the ground between them was flat.

## What it showed, and what changed

| Fault | Cause | Now |
|---|---|---|
| Ceilings in patches, 25% from one tone to the next | One scale serves a whole light page. A few texels beside an LED strip were 51 where a wall is 0.03, so a ceiling had six of the 255 codes. **Homes 4, 7 and 8 lost range the same way**, 7 to 15% a step in the downlights' pools, and nobody had seen it | Glare is bent under a limit that is white on any screen, and between two codes the page mixes both. L5 now fails when one code is more than 8% on an ordinary wall |
| A hard edge across the kitchen floor | An L-shaped room has a reflection box for each rectangle, and each surface knew only its own | The boxes of one room mix over 0.6 m at their joint. That costs 5 to 12% of a frame in the L-shaped room and nothing in the others, on a software renderer |
| L5 on 1 mm | Two windows meet at a corner, and the gate compared sides that touch over a millimetre | Seams shorter than a texel are left out. The tint's step is now measured less one code of 255, as the brightness always was. The limit stays 3%. Home 9 baked again reads 2.7%, and 3.05% without that |
| Dim and brown beside the photos | One exposure and one white for every home. The photos were 1.7 times as bright in the middle, by a camera opened for dark timber | `tour.look`, and `tools/look.py` measures it from pictures at the photos' cameras |
| Sun on beds in rooms facing north | The sun stood in the same place of every plan | `tour.sun.north_deg`, and `sky: hazy` for photos without hard light |
| White coves | A strip had reach and power only, and shone down | `color` and `aim: up` |
| W7 after 40 minutes: a mirror in no listed view | Only the browser asked | `--static` asks in seconds, by the player's own rule. It agrees with the browser on all eleven builds at hand |
| B6 read 2.1615 as another home's number | Digits after a decimal point | Not after a decimal point |
| Shapes built by hand from up to 26 pieces | | `kitchen_island`, chairs `wing` and `lounge`, `rounded` corners on panels and cabinets, height, thickness and legs of a slab table, `parted` sheers |
| Flat patches outside | | Lanes and cars on roads, `height` for a road on piers, `yard` with buses and cars, `earth` for a building site |

Drafts still cannot see L4 at a thing sunk 3 cm into a wall, which cost this build. The three drafts showed it, and it was taken for light.

## Baked again

With these changes 30 of the 31 gates that can be judged on this machine pass, L5 and W7 among them. **L4 still fails, in the data.** The niche had moved
out of the wall by 7 mm too little. Moved again and baked, it is clean, and L4 names 17 cm2 behind a 2 mm gap between a column and a lowered ceiling
in the main bedroom instead. That is left as it is. A second bake proves the fixes and is no one shot.

All desktop pictures came, in 14 minutes, on the machine where home 8's never did. Both renderers look alike, except that the white table is nearly
blown out on the desktop.

L4 judged a long shadow by 32 places, so one doubtful place could count for 30 cm2. It now looks at 512 when one of the 32 is doubtful. What it asks
of each place is the same: the niche still fails, and homes 4 and 8 are still clean.

## Still open

- Dark timber stays a little paler than in the photos: the deepest tones are lifted. Two homes are too few to change the tone curve of all.
- `look` was measured on home 9 alone.
- A coloured cove tints its surroundings by day too, when its lamp is off, and its colour does not travel on by reflection.
- Zebra blind, a four-way ceiling cassette, track lights and a looped lamp are still assemblies. Stems and fruit in a vessel of their own trip S1.
- Decoration, paintings and rugs are generic.
- Facades of glass towers are flat blue, and the sky is ours, not the photo's.
- Nothing here was seen on a Mac, in Metal or on a phone. ZR3-1615 has not been baked again. Its light pages change with the new range.
