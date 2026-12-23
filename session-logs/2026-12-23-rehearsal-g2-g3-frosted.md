# Draw calls (G3), pack size (G2), obscured glass, and a rehearsal in the cloud

23 December 2026. On top of `wip/second-home-kit` and [L5 and W3](2026-12-23-l5-seam-and-w3-tap.md). The owner's Mac and both test homes were
out of reach, so **the two full builds that decide about the branch are still to be done**.

## G3: the sun's shadow

Two cascades instead of four, already on the branch, save 0 to 46 % of the draw calls, and 11 % in ZR3-1615's ensuite. A bathroom with 2,069
could have stayed above 1,500. The cost was that every finish of every room is drawn again for each cascade. In a browser the compact
triangles of `surfaces.bin` cast the shadow now, one mesh for the fixed rooms and one for each thing that moves or can be hidden.

| ZR3-1615, worst view | Draw calls |
|---|---|
| Version 11, in Chrome, on record | 1,298 |
| Branch before | 883 |
| Now, all 20 views, in Chromium | 356 |

The whole home is in every shadow now. The heaviest views draw about a tenth more triangles, 1.3 million at most, and light ones up to
two and a half times as many (skyline, 0.18 to 0.46 million). All 20 views were compared at three hours: only the television and the
swaying curtains differ. Merging takes 13 ms on this machine. Not measured on a phone.

Found on the way: a shadow pass drops back faces whatever the material says, so the list is there twice, once turned round.

## G2: a pack that keeps its budget

Relief maps compress worst, about 1.3 MB each. The export measures each pack as the wire carries it. One that passes its budget halves the
relief of the finishes that cover least, and names them. Tried with a budget set too low (13.4 of 14 MB) and with an impossible one, which
ends and leaves the failure to the gate. ZR3-1615 needs none of it: 21.9 of 24 MB.

## Obscured glass was black

No gate saw this. A window that only says `frosted` wore the cloth of the sheers, which gets no light there. The right material existed and
was not written down anywhere, and the bake took it for a wall, so such a room had no daylight. `frosted` is a finish of the kit now, the
window wears it by itself, and the bake lets daylight through.

## The rehearsal

ZR3-1615's plan with what the second home had asked for: moulding, lower ceilings, paper, a cased passage, obscured glass, drawn sheers, a
chandelier and a bar lamp. Not in the repository. It says nothing about reading a home from its media, which is the other half of one shot.

On its first full bake no gate that could run found an engine fault. The black window was found by eye. After the fixes a second full bake
passes the 22 gates that can be judged there, W3 by mouse and by touch, and draws at most 383 calls in 20 views. ZR3-1615, baked in full before the
last fix, passes 23 and fails none.

W3 had a third hole of the same kind: it looked 0.9 s after a tap on a seat, while the visitor was still sitting down in a slow browser. It
waits until they are at rest.

A full bake takes six to eight minutes on four cores without a graphics card. What cannot run there: the Mac renderer and what compares with
it (L7, W10), photos (P1 to P3), and browser steps with a time limit.

## For the owner to decide

Closed window panes stop the sun completely, in every version so far. Sunlight reaches a room only through what stands open. It was left as
it is. Letting it in would change the look of every home.

## Next, on the Mac

1. Build ZR3-1615 from this branch in full with its media, run `foundation/verify.py`, and compare its pictures with version 11 (`--previous`).
2. Build the second home in full. L5, W3, G2 and G3 are the gates to watch, and any window with `frosted`. If its data names a finish for
   the obscured glass, that keeps working.
3. If both hold, merge into `wip/second-home-kit` and that into `main`.
4. One shot is shown by a third home that the engine has not seen, not by these two.
