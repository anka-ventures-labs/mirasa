# Rails, sky and basins as they are

Leftovers of the second-home run, fixed for every home, and the move to a public repository.

## The view outside

- **Sky.** The day sky was a clear blue that stood darker than the hazy towers before it, so they looked cut out.
  `sky.gdshader` lays the far view's own haze colour over the horizon, thinning out with height. The sky textures are
  unchanged. Only homes with a photographed view get it. Three strengths were compared with the photographs on a finished
  build. In them the sky is lighter than the towers, so the air is twice as bright as the haze on the land.
- **Rail.** One 47 mm beam over bars every 120 mm looked heavy. Measured in the photograph of ZR3: a handrail of 32 mm, an
  open band of 120 mm, a thin second bar, bars of 13 mm every 105 mm, a bottom bar 90 mm over the kerb. New parameters
  `handrail`, `baluster` and `foot_gap`.
- **Streaks.** A side seen over a rail shows what lies below its strip. Without `foot_deg` that was the last row drawn out
  into streaks. Such a unit is now refused.

## The second home on the corrected engine

41 of 43 gates; both failures were in checks tightened the day before.

- **Rooms:** every one within about 10% of the native brightness and warmth, on a home the fix was not tuned on.
- **S1:** on a shelf 0.5 m deep the tap stood on the rim of the round basin and reached into it. Basin and tap are now placed
  from the shelf's real depth. The solidity test builds every fixture at 86% of its size too. The old basin fails it.
- **L7:** compared two nearly black night pictures by ratio. Both now get 0.4% of screen glare first. The two builds from before
  the light fix still fail (0.78 over all views), the two after it pass (0.95 and 0.97).

- **Bridge:** W8 timed out once in a full run (the room menu stayed hidden after a tap) and passed alone in 11 s. Not explained.
  If it comes back, look at a tap that lands while the stage is still switching.

## Final builds

Both homes built from `1f47b89` pass all 43 gates, the first time on one engine. Looked at beside the photos:

- ZR3-1615: hazy white sky over the towers where the last release had dark blue, and a rail with two bars. Morning, evening and
  night keep their own sky.
- The second home: sky, rail and basins right. Its balcony view shows a strip of soft ground at the foot of the building that
  no photo covers. It stays private.
- W8 passed in both. The time-out of the first run did not come back.

## Repository

The public repository starts with one commit. Everything before 2026-12-23 is in the private archive
`mirasa-private-history`; commit ids and pull request numbers in older logs point there. A `pre-push` hook in the owner's
clone refuses to push a branch with the old history to the public repository. A fresh clone cannot make that mistake.

`main` takes changes by pull request with the check **All checks**. Secret scanning and push protection are on.

## Released

- ZR3-1615 with the browser light (source `9a282a1`): 24 of 24 served files identical to the checked build. Mac app
  updated, 9 of 9 rooms.
- `jit = off` on the live database, reloaded without a restart. The config from before is in
  `~/services/mirasa/backups/99-mirasa.conf.before-jit`.
