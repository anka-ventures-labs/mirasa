# Four unseen homes at once, and what they had in common

24 December 2026. On top of [the third home](2026-12-24-third-home-first-build.md). Homes 4 to 7 were built in parallel from 12 to 18 small listing
photos each, on the engine frozen at `80073c5`: at most three drafts, then one full build. They belong to other people, so nothing of them is in
the repository. **None counts as one shot.**

| Home | Pass | Fail | Why |
|---|---|---|---|
| 4, furnished, two bedrooms and a nook | 30 | 1: L4 | A dark patch at an 8 cm step of a wall. Its ensuite door was moved 28 cm, because the engine refused the true plan |
| 5, empty, one bedroom | 29 | 4: B4, W3, W4, L5 | The first three are one: the test asks for a seat. L5 by 3.8 % against 3 |
| 6, empty, two bedrooms | 31 | 0 | A stool left in the kitchen carried it past the same test |
| 7, furnished, two bedrooms | 30 | 1: L4 | Seven dark edges. Two are a slit in the data, the rest is open |

The other gates cannot be judged on a machine without a graphics card. C1 and W6 of an empty home are among them.

**The gates did not see the worst fault.** All five homes so far looked out on green hills, while the photos of homes 3 to 7 show towers close
by and a city. The owner saw it at once. The engine could draw buildings, the skill told nobody to, and asked for measured footprints.

## Fixed

| Seen in | Fault | Now |
|---|---|---|
| 3 to 7 | The view outside contradicts the photos | `foundation/exterior/nearby.py` measures a building from the height of its storeys. Its front takes the colours and rhythm of the real one, `land: city` puts roofs and towers below. B2 asks what the photos show at every opening, and refuses fields where they show a tower |
| 3, 4 | An open door before the next one: B3 and B4 refused the true plan | A visitor may shut one door on the way, in the gates and in the player's test |
| 4, 5, 6 | A walk that ended behind a small step failed on the last digit of a number | Compared with a tolerance |
| 5, 6 | An empty home could not pass | What is not there is not asked for |
| all under 2.8 m | The kitchen shrank with the ceiling: a counter at 0.83 m, under a soffit 0.76 m | Worktop and fridge keep their height, only the wall units fill what is left |
| 4, 6 | Outward corners of painted walls had a notch and no skirting | Closed, with skirting round them |
| 4, 5 | The visit began where the entrance door swings, and the test only said that it failed | B5 names the door, before any build |
| 7 | A door that folds right back stood in the middle of the room | `folds_back` |
| 4 to 7 | Heights that could not be set | `height` of a fridge, `top` of a wardrobe, `lift` and `mirror_bottom` of a washstand |

Home 4's tower comes out at 35.6 m from three marks that agree within half a metre. Its left end was read off another photo, its right end and its
height are guesses. That the distance is right cannot be proved without a map.

## Then the open items

| Fault | Cause | Now |
|---|---|---|
| L4, dark floor patches in homes 4 and 7 | The notch at outward corners, closed above | Gone in homes 4 and 7, baked again. Home 4 now fails none of the gates that can be judged here |
| L4 beside an air conditioner | A wedge of air behind its rounded back | A flat back with the outline of the case. A first try with square corners cleared home 7 and put a new mark into home 5 |
| L4 behind things that stand a few millimetres off a wall or under a ceiling, homes 5 and 7 | Slits in the data that no photo can show | Under 3 cm the engine closes them |
| Dark strips beside a window, and no skirting under it | The wall under every window was 19 cm thick in a wall of 12 | Flush and skirted. Both strips are gone in home 7, baked again. Its last two marks are a 5 mm slit in its own data |
| Bright band under the ceiling, desktop only | The sun's shadow was blurred so widely that it reached past the ceiling slab | Half the blur on the desktop. Measured on home 7's entrance, on a software driver and not on Metal |
| Lamps always on by day | Nothing to say otherwise | `start.lamps: off`: they come on at night, and the exposure opens by day. Baked for home 6: close to the photos in rooms with a window, **too dark and blotchy in its kitchen, which has none**. So it is off unless a home asks |
| Shapes | | `widths`, `upper_widths`, `open` and `drawers_2` in a kitchen, sofa `slim`, `bowl: vessel` and `lift` of a washstand, shower `open` and `head: hand` |

ZR3-1615 has two windows with a sill, so its bedrooms change by 3.5 cm there. It has not been baked again.

## Not fixed

- L5 behind louvres in home 5, 3.4 % against 3.
- Daylight alone in rooms without a window. The exposure is one for the whole home, and a camera adapts to each room.
- Tied-back curtains, beds on feet, star-shaped lamps.
- Sun that a close tower should block. Which way a home faces is unknown.
- All homes so far are flats of one developer, from small photos, without a plan to measure against.

From here on one unseen home at a time, on the newest engine.
