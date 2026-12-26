# The seam over a passage (L5) and the walk that stopped short (W3)

23 December 2026. On top of `wip/second-home-kit`. Both gates failed on the second home's first full build and had no cause on
record. That home was not at hand: both were reproduced on small made-up homes, so **its next full build still has to confirm them**.

## L5: a crown moulding was open at its ends

`crown` cuts the moulding where a lower ceiling or a passage ends, and `cornice` drew a hollow sheet without end faces. One could look
into it at the cut and see wall that no light was ever measured on. The baker joins one texel beyond the last measured one. After that
each side of a seam keeps its own guess, and the two differ.

| Two rooms with a passage between them | Worst seam before | After |
|---|---|---|
| Lower ceiling that ends over the passage, moulding | 12.8 %, over the passage | 0 |
| Lower ceiling along the passage wall, moulding | 23.5 %, over the window | 0 |
| The same two without a moulding | 0 | |

The moulding has end faces now and starts inside the wall, which also closes a 4 mm slit behind it. Baked with 24 rays instead of 128:
which texels count as measured depends on the shape. The second home's 82 to 86 % was not reproduced as a number.

## W3: the walker was right, the gate was not

771 taps in the three homes of this repository, every view and floor point the gate may try, went through the player's own code. All 138
walks ended within 7.2 cm of the tap. The gate had two holes:

- **A chair in the next room.** The tap meets the chair and the visitor sits down, as they should. The gate knew this only when they ended
  *outside* the room it wanted. Inside it, it reported a walk that stopped short: 0.66 m on a made-up home, on the same export that passes
  now. Such a tap is passed over and named in the report.
- **A picture that hangs.** "Stopped" meant less than 1 cm in 300 ms. When drawing paused for 1.2 s, the old gate failed a good walk. It
  now waits for three newer poses too. This also makes "did not walk on" checks stricter.

A walk that is really cut short still fails. Which of the two the second home met is not known. The message with the place, already on the
branch, will tell.

## Also learned

A cloud session can compile, bake, export and run the browser gates on `_smoke`, `demo-studio-a` and, with a drawn view instead of the
private one, `zr3-1615`. Chrome has no graphics card there, so checks with a time limit, such as the sound of steps, fail for slowness.

**Not done:** G2 and G3, and the two full builds that decide about the branch.
