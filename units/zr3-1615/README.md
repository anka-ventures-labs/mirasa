# Unit notes

What the data files cannot say. Private names, sizes and sources stay in `blueprint.json`.

Use the reviewed v2 data for replays. The legacy trace still contains private names. Its public replacement uses
an opaque site ID and scan basename, with just the building in both titles. Only the pilot publish command maps
that ID to the existing database key. Rebuild older exports before sharing them.

## Sides

Each hinge, drain, shelf and panel has its evidence row in `blueprint.json`. On 2026-12-23 the 17 rows that were still
model defaults were checked against the listing's 12 photos and its walkthrough video, frame by frame. None is assumed
any more: 18 rows are high (two independent views) and 6 are medium (one view).

| Feature | Result |
|---|---|
| Ensuite toilet, washlet panel | Was on the right. It is on the **left** |
| Shared toilet, washlet panel | There is none. The lid is a plain one, so the row is gone |
| Shared shower | Was a full glass door with the riser on the long wall. It is a **fixed pane with an open end, a white kerb, and the riser on the end wall** beside the cistern |
| Main bedroom window, moving sash | Was at the high end. It is at the **low** end |
| The other 13 | Right as they were, now with their sources |

Medium, seen once: the main bedroom desk's panel, the main bedroom window's sash, the shared shower's drain, riser
and open end, and the hand spray beside the shared toilet. A photo of that bathroom would settle four of the six.

## Measured again

On 2026-12-24 the cameras of eleven photos were solved together, with the lengths they share, and most furniture moved: `evidence.measured`
lists what, from which photo, and how sure. The largest corrections:

| Thing | Was | Is |
|---|---|---|
| Fridge | 1.95 m high | 1.78 m, and 0.47 m nearer to the loggia |
| Kitchen | 3.39 m long, worktop at 0.88 m, units up to the ceiling | 2.99 m, 0.83 m, and a lowered ceiling at 2.30 m over them |
| Balcony door | 2.66 m wide | 2.05 m, with the curtains beside the glass |
| Desk in bedroom 2 | | 0.33 m nearer to the bed, 0.75 m high |
| Rooms | ceiling 2.78 m | 2.73 m |
| Ensuite | ceiling 2.78 m, washstand 0.84 m | 2.34 m and 0.74 m, tiles of 60 x 30 cm |
| Air conditioners | two in the ceiling | one on the wall over the door of bedroom 2. The ceilings in the photos have none |

The trace in `data/` keeps the plan. A new run of it leaves the measured things where they are.

## Known differences

- Both zebra blinds are drawn raised, as in the walkthrough and `Ngủ 2.jpg`. The two mattress photos show them down, and the bare mattress.
- The top-hung sashes stay shut. The model opened them sideways before, which they cannot do.
- Left out: the towel, the cap, light switches and sockets, the door closer, and the outdoor unit over the loggia's louvres.
- Room sizes come from the published floor area, not from a tape.

## Photos

The mirror in `Master WC_.jpg` reflects people. `photos.json` hides that area. Whether the photo may be public even so
is the owner's decision, as is the view down between the towers in `View phòng khách.jpg`.
