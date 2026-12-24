# Habitat shared room mechanics

The compiler writes metre-space anchors alongside the GLB. Godot loads a single copy of this directory's runtime for the native and Web exports. Neither the runtime nor the offline bake contains listing IDs. A studio and a nine-space flat exercise different door orientations, dimensions, room origins and furniture. The existing Wanderlust Stride module continues to own locomotion. No separate fork of its code is required.

## Consumer contract

Doors, panels, curtains, taps, seats and carried things come from Atum World: `foundation/atum/handling/` is a copy of its
`addons/anka_world/handling` at the commit in `foundation/atum/revision.json`. `habitat.gd` extends that script by what only a
home has: the television, the button of the Mac app, balcony words, and doors that are drawn standing open. Mend shared
behaviour in Atum World, then run `foundation/atum/sync.py`.

Stage habitat.gd, handling.gd, cloth.gdshaderinc, drape.gdshader and sheer.gdshader together. Instantiate the script as a Node3D in the player's scene. Call setup(model, data, blocks, camera, film) once after glTF import. The camera, model and collision dictionary use one coordinate system, Y up. Mesh batches are named as specified below with their geometry already in scene coordinates. Pass a StandardMaterial3D for the screen when the content has a TV. Call tick(delta, enabled) once per frame, pick(viewport_position) for pointer activation, use(selected) for the camera action and leave() before teleporting. Listen for pose_changed to reset locomotion and synchronize yaw and pitch. Suspend translation while seated. The prompt_changed signal bridges action text to HTML. Mutating the supplied collision dictionary keeps movement and object state in sync. For rotated leaves transform the player offset by the inverse Y rotation before testing the local box.

The interaction array is generated from the same transforms as the geometry. Every entry has kind and at in XYZ. Door entries reference a node, collider block, pivot, handle, signed angle in radians and entry flag. The entry starts closed. Other doors start open. Sliding panels specify node and delta. Balcony sliders also supply width. Window barriers remain solid for fall protection. Changing doors stop and reverse at the player. Tap and shower entries have an outlet and end height. A shower also has a separate start above its selectable point. Sit and lie specify eye and target. Move entries provide the mesh node and original base height. Candidate surfaces are XYZ landing spots. Reach, line of sight and occupancy limit placement. The hand preview snaps to a usable spot or returns the item to its previous position. Movable props are deliberately small and do not block walking.

Drapes use paired rail-local mesh panels, side, inward sign, height, axis and target span. A spring-damped hem trails the rail. The shader varies fold depth and period across the fabric. This is procedural deformation without cloth self-collision. Water is an animated gravitational spray, with no flooding or persistent wetness. TV power controls a panning travel image. Poses are first-person camera positions. State lasts for one session.

## Poses

Sitting, lying down and standing up take 0.4 s, eased. The camera cuts instead when a wall is in the way, or when
reduced motion is on (`pose_time` is 0). While a pose travels, picking and prompts rest.

Three members exist for `foundation/godot/feel_hooks.gd`. `body` is where the visitor stands, without the bob that is
added to the camera, so doors guard the body. Without it the camera counts. `quiet` stops picking while another tool
owns the pointer. The `left` signal says that the visitor jumped away.

## Lighting

The baker comes from Atum World: `foundation/atum/roomlight/` makes the pages, `foundation/atum/roomlight_view/` reads them in a
shader. `bake.py` and `pack.py` here only name what belongs to a home: fixed groups, structure, and rooms.

It lights texels, not vertices. Every lit piece has its own rectangle on a page and finds it through
`TEXCOORD_1`. `light0.png` holds the root of sky, lamp and downlight light and how open the place is, `tint0.png` the
colour of the bounce. The meshes carry no `COLOR_0`, and L7 checks that. The player scales sky and lamps
independently, so the four periods and the switch need no second bake. Compatibility, and so every browser, adds the
downlight pools from the page. Forward+ has real spots for them and VoxelGI for the sun's bounce. The numbers and the
format are in [../kit/README.md](../kit/README.md#baked-light).

Only fixed, opaque geometry casts baked shadows. Doors, props and curtains get their light where they start and never
change the bake. Hidden furniture leaves its baked shadow behind.

`compile.py --vertex-bake` still makes the older light per vertex, only to compare. It fails the L gates.

## Integration

`foundation/kit` writes the anchors, `foundation/godot/tour.gd` handles input and `unit_frame.gd` tests collisions. The
page's HUD is an adapter, not a second simulation. `foundation/godot/consumer_check.gd` is a working host for another
game: two homes at different places, turns and storeys, each with its own Habitat.

## Collision and visibility regression checks

The swinging door guard uses the same inverse yaw and XZ half-extents as
UnitFrame.blocked with a 0.184 m walking radius. During a seat transition
it protects the seat and the stored standing position, and a seat with a leaf in it is not offered. Fully parked sliders release the
temporary blocker, leaving the fixed glass collider. While seated or carrying
a prop, use the explicit action or F. A short background tap is ignored.

Shader movement extends beyond the static geometry. The runtime expands
each panel's culling bounds by its rail span plus 5 cm. A close-up test in
Godot with 35° vertical FOV at 0.56 m from the balcony wall exposed the
skyline through drawn curtains before the fix and showed fabric afterward.

In a home with five interior doors, the old guard trapped the player at 22 of
25 free positions on their centre lines. The revised guard trapped none.
`check.gd` (the player's `--interactions`) samples either side of each leaf's
destination, including the entry, checks every accepted animation step against
the walking collider, and tests eased poses, paths and measuring.
