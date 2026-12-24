# A third home, first full build with the engine frozen

24 December 2026. On top of [the sun through glass](2026-12-23-sun-through-glass.md), engine at `cfde0ae`.

A home the engine had never seen, from 30 small listing photos. No plan with dimensions, no video. It is somebody else's listing, so its
media, data and pictures stay out of the repository. **It did not pass on its first full build.**

## The score

It ran in a cloud session, without a graphics card, on Linux. 43 gates:

| | Gates |
|---|---|
| Pass | 28 |
| Fail | 6: B4, W3, W4, S3, G3, L7, from four causes |
| No verdict here | 9: L6, W1, W2, W5, W6, W8, W9, W10, C1 |

"No verdict" is a step that ran out of time, lacked something, or fails for ZR3-1615 on the same machine too: loudness and first steps, the dock
in a tiny window, a held cushion (it is let go when a frame takes longer than 250 ms). The light shader's own test scene fails there for both
homes as well. **None of these nine is known to be good.** They need the Mac.

It was not blind either: two drafts were compared with the photos and corrected before the full build, as the skill says.

## The four causes, all fixed in the engine

| Gate | What happened | Now |
|---|---|---|
| B4, W3, W4 | The check stood in 16 directions at three distances, and in a narrow bathroom none of the 48 spots was free. The shower can be used from 155 places | Six distances |
| S3 | A pendant 20 cm wide got a shade that thins to 3.9 mm. The kit allowed the size and drew it wrong | The crown keeps its width |
| G3 | Four curtained openings weigh 6.3 MB, and the scene came to 14.6 of 14 MB. The kit's manual said to take coarser folds, and I had missed it | All curtains together weigh what two would, unless the home says otherwise |
| L7 | The night sky was black in the browser. The Compatibility renderer multiplies the sky by its energy before it makes the colour linear | Made up for at night. By day the same fault makes the browser's sky somewhat too bright. That is left alone, because it is the look in use |

Two rules that only stood in the text are checked or applied now: the curtains above, and free floor ahead of the first view (B5, under 0.9 m).
S3 and G3 show on a draft. The skill now runs the gate there, before the long build.

