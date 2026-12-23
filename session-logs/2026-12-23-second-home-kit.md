# Kit and view additions from a home rebuilt from raw media

A second home was rebuilt from its listing media alone, to test whether one pass reaches the first home's quality. It
needed shapes that the kit did not have. All of them are generic archetypes, styles or parameters.

## Engine

- `foundation/kit/joinery.py`: wall panels, cupboard wall with a stone band and mirror niche, low, wall and display
  cabinets, soffit panel. `foundation/kit/decor.py`: pictures, split and outdoor AC, fans, lamps, pillows, flowers, tree.
- New styles: three beds, rocking chair, stools, shell chair, slab dining table, nesting tables, slatted console,
  peninsula, semi-recessed basin, cage pendant. Windows can have a top-hung sash over a fixed pane, glazed doors a film,
  showers a curtain, wardrobes an open bay to the floor, rails a second top bar and safety wires.
- Palette classes `herringbone` and `print`, recipe `picture` for generic artwork and printed cloth.
- An arch takes `passage: false` where a counter or a sofa stands across it. B3 and the walk test then skip it. B4 still
  asks that every room can be reached.
- A side view's source takes `mask` (a stamp fixed in every frame) and the side takes `cover` (signs, painted flat).

- A side view can keep a tower's roof above the haze (`skyline`). A window can be one single column (`active: 0`).
- Curtains on walls of constant x were drawn on the outer side of the wall, and the tape measured them there. Fixed in
  `habitat.gd` and `measure.gd`. The player check now accepts a window when one of its two curtains can be reached, and
  a room's own paint as a skin of 11 mm. `curtain.detail` thins the folds for homes with many windows.
- The plan leaves out what hangs on a wall or the ceiling. Beds have a place for pillows.
- `intake.py` named the previous model. The skill now says that a missing shape goes into the kit, as AGENTS.md does.

## Verification

`python -m unittest` on the suites in `tests/`, `foundation.kit.test_kit`, `foundation.materials.test_palette` and the
mesh suite: all passed. The kit catalog was regenerated.

The pitfalls test had the number of entries written into it. It now asks for numbers without gaps, so that a new entry
does not need a change of the test.

## After the first full bake

The first bake of the second home showed faults that no gate had caught. Each was fixed for every home:

- **Curtains** (`drape.gdshader`): the cloth's normal always faced +z. Curtains on windows toward +z were white by day and
  black at night. The normal now follows the wall.
- **Shell chair**: its back was wound inside out and drew black in the web renderer. A test holds its outside.
- **Posts**: two openings a pixel apart left a pillar from floor to ceiling. B1 refuses a piece of wall under 5 cm between
  openings, and an arch that ends just short of its corner. Pieces under a millimetre, from rounding, are not drawn:
  they had put specks of skirting without area into the scene, which stopped the compiler.
- **Ceiling**: it always had the walls' colour. `shell.ceiling_finish` gives it one of its own.
- **Prints**: each of nine pictures carried a normal map and a roughness map that nobody can see, about 9 MB in the
  desktop pack. The `picture` recipe is colour only.
- **P4** looked for private footage only under `sources`. The footage of side views was not on its list, so a video copied
  into the public folder would have passed. It now reads both forms.
- **Side views**: a mask may hold for some frames only, so the window's own frame can be cut out of a pan and one side can
  join several pans. The lowest degrees can be softened, because the scene runs that row on to the visitor's feet.
- **Maps** in a palette are checked against their recipe at once. A wrong setting was found only by the compile.
- **Acceptance** names a missing browser driver before the long steps, not after them.
- New: `--poses` for pictures from any standpoint, wall panels with padded rolls, doors without cross lines,
  `strength` of a stone's figure, a denser `branch_tree`. The cupboard wall's niche has one mirror behind its shelf,
  because only one mirror is live at a time.

## After the second bake

40 of 43 gates. Left were the pack sizes and the draw calls, and the web renderer showed more than Metal had:

- **Curtains in the web renderer** were black at night and striped by day. It has no lamps and no bounce light for the
  cloth. The drape shader takes some light from all round there (`around`), and the lamps' share is larger.
- **A mirror behind walls** stayed live, because only distance and frustum were asked. It cost some 400 draw calls in the
  living room for a bathroom nobody saw. `hidden()` in `tour.gd` tests five points of the glass against the walls.
- **Stone without relief**: `"relief": false` makes a polished stone one map in place of three. Honed tiles can share one
  pale map that each role tints (pitfall 36).
- **Side views at night** had no lit windows, and a balcony looked into a black hole. A side takes `towers` as `far` does.
- **The foot of a strip** is softened only where the side says so with `foot_deg`. It had applied to every strip, which
  would have changed the approved pixels of the first home and voided its review.

## A correction in a gate (G1)

G1 compares what each pack uses in the browser beyond its own textures, to notice a format that the engine had to
unpack. It counted three-channel pictures at four bytes, as drivers do, but the engine's own number counts them at three.
The portable pack holds most of them, so it looked cheaper than it is, and the desktop pack failed with 6.02 MB of difference
against a limit of 6. The proof: counted at three bytes, the portable and the mobile pack come to the same 28.39 MB. The
desktop pack then lies 2.8 MB above them. The limit of 6 MB and the texture ceilings, which still count four bytes, are
unchanged. The fewer finishes a home had, the more likely the old count was to fail it.

Considered and left: sampling colours against warm evening lamps automatically. `palette match` already does it from a
bake, and a person has to look at the result.
