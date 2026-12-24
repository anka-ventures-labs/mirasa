# The eighth home, one at a time again

24 December 2026. An unseen, lived-in flat with two bedrooms and two bathrooms, from ten small listing photos, without a plan or a video. Three
drafts, then one full build on the engine frozen at `0388d5a`. It belongs to other people, so nothing of it is in the repository.

**It does not count as one shot.** 30 gates pass. L2 fails: 89.8 texels per metre against 90. W6 is `not applicable`, because nothing was made
that can be picked up. The rest needs the Mac.

Against the photos: every room and every left and right that a photo shows came out right, most things within 20 pixels of 672. **The view from the
balcony was half right.** The four near and far towers stood where the photo has them. The tennis court, the garden, the road and the red roofs
below were a mosaic of grey and green. Colours are paler and the light whiter than in the photos.

## What it showed, and what changed

| Fault | Cause | Now |
|---|---|---|
| L2 | The cut end of a crown moulding was stretched over a grid, so its slanting triangles got too few texels once a page was full | One flat face, true to scale. A test holds it at the packer's lowest density |
| A balcony walled up from its rail to the ceiling. **No gate saw it** | The height of a rail was read as the head of a door, and a coloured wall carried on above it | Air. P4 now sends rays through every window and over every rail. It found the same fault in home 4's utility balcony, where neither gates nor eyes had |
| Towers beyond 140 m cut off below the horizon | They stood behind the painted distance | Drawn nearer in the same direction. Windows keep their size |
| Nothing but a mosaic on the ground | The engine knew boxes and one flat picture | `town.py`: houses with roofs, trees, streets and a garden round the tower. `ground` in `exterior.json` places courts, gardens, roads and water, and `nearby.py` measures them in a photo. B2 asks what a photo shows below a balcony and refuses a view without it |
| Curtains about a third as bright as the wall beside them, home 6 too | They take no baked light, and what stands in for it was too weak | A drape shows about the colour that its finish states, in both renderers |
| Eleven thin panels for a few yellow walls | One colour per room | `accents`: a wall, a part of it, or its lower half |
| One curtain colour for all windows | | `finishes` of each curtain |
| B4 in a bathroom with a low ceiling | The test's tape hit the crown moulding | It measures lower down too |
| L5 on every draft, and gone after the bake, homes 7 and 8 | A draft's light is too coarse | A draft does not judge L5 |
| Shapes built by hand | | Shower `cut_corner`, slider `balcony_3panel`, `across` for the bar and wires of a window, `wall_fan`, flush `ac_cassette`, bed `on_floor` |

## Baked again, and a stall in the desktop renderer

With these changes home 8 fails none of the gates that can be judged on this machine, L2 and the new questions of B2 and P4 included. That proves
the fixes and is no one shot.

Its desktop pictures never came. **Forward+ waited for ever**, with the processor idle, for any shader that was not in the cache: a changed blank
line in `flank.gdshader` was enough. All four of Godot's workers waited for a shader, and that shader waited for a free worker. The project now asks
for 16 workers. The browser's build has no threads and never had this. A Mac has more cores, so it was less likely there, but not impossible.

ZR3-1615 has not been baked again. Its curtains will be brighter.

## Still open

- Colours: the yellow walls are paler than in the photos, which are strongly filtered.
- The real sky was overcast, ours is blue.
- What lies under the towers' feet between the marked patches is plain asphalt. No street lights at night.
- Wave tile, a one-piece sofa, a round chandelier.
