# Sun through the windows, and two lights that shone through every wall

23 December 2026. On top of [the rehearsal](2026-12-23-rehearsal-g2-g3-frosted.md).

## The sun comes in

The owner decided it. Closed panes used to stop the sun like a wall, and nobody had meant them to: glass was imported with a transparency that
writes depth first, and such a surface casts a full shadow. It has the plain kind now, in both renderers, and the browser's shadow meshes
leave panes out. Obscured glass and curtains still stop the sun. Shower glass no longer throws a hard shadow from the lamps on the Mac.

Drawn sheers hardly soften the sun. `habitat/check.gd` refuses glass that casts a shadow.

## Desktop and browser compared, without a Mac

Forward+, the Mac's mode, runs in a cloud session on a software Vulkan driver (`apt-get install mesa-vulkan-drivers`, then
`xvfb-run godot --rendering-method forward_plus --rendering-driver vulkan`). The 31 pictures of L7 take about five minutes at 320 by 180. It is not
Metal, so the gate on the Mac still counts.

ZR3-1615 failed L7 there, before the sun as well: in the browser the shower had 0.57 times the light, the shared bathroom 0.70 and the kitchen
0.71. **The first full build on the Mac would have stopped at this.** The branch's bounced light, made for the second home, is dark where
there is no window, and the desktop was not.

The desktop was wrong. Two lights that are only for curtain cloth (`drape_fill`) follow the sky and cast no shadow. Neither their mask nor
their bake mode keeps them out of VoxelGI, so they lit every room through the walls. They give it nothing now.

| L7 on ZR3-1615, browser to desktop | Middle | Least | Most | |
|---|---|---|---|---|
| Branch before | 0.95 | 0.57 | 1.13 | fails in three views |
| Now | 1.00 | 0.73 (shower) | 1.34 (loggia) | passes, limits 0.71 and 1.40 |
| Now, with the bounced light of `main` | 1.10 | 0.87 | 1.37 | rooms without a window mostly 17 to 22 % too bright, as in the second home |

So the second home had shown a real fault, and ZR3-1615 had only hidden it.

Tried and dropped: leaving the glow of lamps out of the voxels changed nothing.

## What the owner will see

- Sun in rooms with a window, in the browser and on the Mac.
- On the Mac, daylight pictures are up to 26 % darker, most in rooms without a window.
- In the browser, rooms without a window are up to 26 % darker than in version 11. That is the branch's bounced light, not the sun. Look
  at the shower, the kitchen and the shared bathroom beside the photos.
- The shower and the loggia are near the limits of L7.
