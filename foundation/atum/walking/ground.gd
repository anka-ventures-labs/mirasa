extends RefCounted
# What a walker can stand on and what stops them: level floors as rectangles, and boxes. One
# storey, in metres, Y up, within 1000 m of the origin: numbers there have no finer steps than HAIR.

# Rounding neither makes a step too high nor puts someone on the very edge beside the floor.
const HAIR := 1e-4
const Surface := preload("surface.gd")

## A house with rooms over rooms: a floor or a box that has `low` and `high` counts only for somebody whose feet are between them, in
## metres. Give a floor its own height less half a storey and plus half a storey, a wall the floor it stands on and its top. Whatever
## has neither counts at every height, as it always did. `STOREYS` tells a game that this copy of the engine knows them.
const STOREYS := true

# { min_x, max_x, min_z, max_z, y, rotation: radians about Y round its own middle, or none, low, high: or none, kind: String or none, indoor: bool or none, ceiling: float or none }. Where two
# overlap the first one counts, of those on whose storey the point is.
var floors: Array = []
## Whether floors without an explicit `ceiling` lie indoors (camera/sight.gd applies its default ceiling only indoors).
var indoor := false
# name -> { at: Vector3, the middle, size: Vector3, rotation: radians about Y, or none }. Whatever
# is in here stops the walker at any height, so leave out what hangs above a head.
var blocks: Dictionary = {}
## The same for what does hang above a head: the wall over a door, a beam, a low roof. It stops nobody who walks, and the eye behind them stays out of it.
var overheads: Dictionary = {}
## Optional triangle-mesh footing joined to the same ground definition. Lazily created on first
## add_mesh() / add_node() / add_faces() so rectangle-only callers pay zero cost.
var meshes: Surface = null
## Vertical search window above and below p.y when sampling meshes through floor_height_at() / surface_at().
var mesh_climb := Surface.DEFAULT_CLIMB
var mesh_drop := Surface.DEFAULT_DROP
## Horizontal sampling spacing along a step when meshes are present in level().
var mesh_step_sample := 0.12


func _footing() -> Surface:
	if meshes == null:
		meshes = Surface.new()
	return meshes


## Registers a Mesh (one or several surfaces) as part of this ground. Returns handle id or -1.
func add_mesh(mesh: Mesh, xform := Transform3D.IDENTITY, kind := "", opts := {}) -> int:
	return _footing().add_mesh(mesh, xform, kind, opts)


## Registers raw triangle faces (every 3 Vector3s form one triangle) as part of this ground.
func add_faces(faces: PackedVector3Array, kind := "", xform := Transform3D.IDENTITY, opts := {}) -> int:
	return _footing().add_faces(faces, kind, xform, opts)


## Walks a Node3D subtree and registers its MeshInstance3D surfaces as part of this ground.
func add_node(node: Node3D, kind_of := Callable(), opts := {}) -> PackedInt32Array:
	return _footing().add_node(node, kind_of, opts)


## Updates the transform of a registered mesh without rebuilding its TriangleMesh.
func move_mesh(id: int, xform: Transform3D) -> bool:
	return meshes != null and meshes.move_mesh(id, xform)


func remove_mesh(id: int) -> void:
	if meshes != null:
		meshes.remove_mesh(id)


func clear_meshes() -> void:
	if meshes != null:
		meshes.clear()


## Unified query returning {ok, y, normal, kind, id} from both rectangle `floors` and any added meshes.
func surface_at(p: Vector3, climb := NAN, drop := NAN) -> Dictionary:
	if floors.is_empty() and meshes != null and not meshes.empty():
		return meshes.sample(p, mesh_climb if is_nan(climb) else climb, mesh_drop if is_nan(drop) else drop)
	var best := {"ok": false, "y": NAN, "normal": Vector3.UP, "kind": "", "id": -1}
	for f in floors:
		if f.has("low") and (p.y < f.low or p.y > f.high): continue
		var q := _along(f, p) if f.has("rotation") else p
		if (q.x >= f.min_x - HAIR and q.x <= f.max_x + HAIR and q.z >= f.min_z - HAIR
				and q.z <= f.max_z + HAIR):
			best = {"ok": true, "y": float(f.y), "normal": Vector3.UP, "kind": str(f.get("kind", "")), "id": -1}
			break
	if meshes != null and not meshes.empty():
		var c := mesh_climb if is_nan(climb) else climb
		var d := mesh_drop if is_nan(drop) else drop
		var hit := meshes.sample(p, c, d)
		if hit.ok and (not best.ok or float(hit.y) > float(best.y)):
			best = hit
	return best


## Shoe-length unified query along `forward`, bridging narrow expansion joints and stair nosings.
func sole_at(p: Vector3, forward: Vector3, half_length := 0.10, climb := NAN, drop := NAN) -> Dictionary:
	var fwd := Vector3(forward.x, 0.0, forward.z)
	if fwd.length_squared() < 1e-6:
		return surface_at(p, climb, drop)
	fwd = fwd.normalized()
	var best := {"ok": false, "y": -INF, "normal": Vector3.UP, "kind": "", "id": -1}
	for off: float in [0.0, half_length, -half_length]:
		var s := surface_at(p + fwd * off, climb, drop)
		if s.ok and float(s.y) > float(best.y):
			best = s
	if not best.ok:
		best.y = NAN
	return best


func floor_height_at(p: Vector3) -> float:
	var fy := height(floors, p)
	if meshes == null or meshes.empty():
		return fy
	var hit := meshes.sample(p, mesh_climb, mesh_drop)
	if not hit.ok:
		return fy
	if is_nan(fy) or float(hit.y) > fy:
		return float(hit.y)
	return fy


func normal_at(p: Vector3) -> Vector3:
	return surface_at(p).normal


func kind_at(p: Vector3) -> String:
	return str(surface_at(p).kind)


static func height(of: Array, p: Vector3) -> float:
	for f in of:
		if f.has("low") and (p.y < f.low or p.y > f.high): continue
		var q := _along(f, p) if f.has("rotation") else p
		if (q.x >= f.min_x - HAIR and q.x <= f.max_x + HAIR and q.z >= f.min_z - HAIR
				and q.z <= f.max_z + HAIR): return f.y
	return NAN


## Whether a point lies over a floor or under it.
static func over(f: Dictionary, p: Vector3) -> bool:
	var q := _along(f, p) if f.has("rotation") else p
	return q.x >= f.min_x and q.x <= f.max_x and q.z >= f.min_z and q.z <= f.max_z


## Tells camera/sight.gd what stands within `far` metres of a place.
func sight(into, at: Vector3, far: float) -> void:
	for some: Dictionary in [blocks, overheads]:
		for b: Dictionary in some.values():
			if Vector2(b.at.x - at.x, b.at.z - at.z).length() < far + (b.size.x + b.size.z) * 0.5: into.add(b.at, b.size, b.get("rotation", 0.0))
	for f in floors:
		var half := Vector2(f.max_x - f.min_x, f.max_z - f.min_z) * 0.5
		if Vector2(f.min_x + half.x - at.x, f.min_z + half.y - at.z).length() < far + half.length(): into.add_floor(f)


static func _along(f: Dictionary, p: Vector3) -> Vector3:
	# Where a point lies for a floor that is turned, as if the floor were not.
	var middle := Vector3((f.min_x + f.max_x) * 0.5, 0, (f.min_z + f.max_z) * 0.5)
	return middle + (p - middle).rotated(Vector3.UP, -f.rotation)


static func inside(b: Dictionary, p: Vector3, radius: float) -> float:
	# How deep a body stands in a box, or 0.
	var q: Vector3 = (p - b.at).rotated(Vector3.UP, -b.get("rotation", 0.0))
	return maxf(0.0, minf(b.size.x * 0.5 + radius - absf(q.x), b.size.z * 0.5 + radius - absf(q.z)))


static func leaves(b: Dictionary, from: Vector3, to: Vector3, radius: float) -> bool:
	# Whether someone who stands in a box is on the way out, on the side where they are. Nobody
	# changes sides of the thin way through, or else a door that shuts on someone lets them pass.
	if inside(b, to, radius) >= inside(b, from, radius): return false
	var turn: float = -b.get("rotation", 0.0)
	var p: Vector3 = (from - b.at).rotated(Vector3.UP, turn)
	var q: Vector3 = (to - b.at).rotated(Vector3.UP, turn)
	var thin := 0 if b.size.x <= b.size.z else 2
	var near := 0 if b.size.x * 0.5 - absf(q.x) < b.size.z * 0.5 - absf(q.z) else 2
	return p[thin] * q[thin] >= 0.0 and p[near] * q[near] >= 0.0


static func crosses(b: Dictionary, from: Vector3, to: Vector3, radius: float) -> bool:
	# The whole way against the grown box, not samples along it.
	var turn: float = -b.get("rotation", 0.0)
	var p: Vector3 = (from - b.at).rotated(Vector3.UP, turn)
	var d := (to - from).rotated(Vector3.UP, turn)
	var low := 0.0
	var high := 1.0
	for axis in [0, 2]:
		var half: float = b.size[axis] * 0.5 + radius
		if absf(d[axis]) < 1e-9:
			if absf(p[axis]) >= half: return false
			continue
		var t0 := (-half - p[axis]) / d[axis]
		var t1 := (half - p[axis]) / d[axis]
		low = maxf(low, minf(t0, t1))
		high = minf(high, maxf(t0, t1))
		if low >= high: return false
	return true


func level(from: Vector3, to: Vector3, step: float) -> bool:
	if meshes != null and not meshes.empty():
		return _level_unified(from, to, step)
	# Floor all the way, and no edge higher than a step. Looks once between every two edges, so
	# neither a crack nor a kerb is too thin to count.
	var cuts := [0.0, 1.0]
	var under := []
	for f in floors:
		var a := _along(f, from) if f.has("rotation") else from
		var b := _along(f, to) if f.has("rotation") else to
		if (maxf(a.x, b.x) < f.min_x - HAIR or minf(a.x, b.x) > f.max_x + HAIR or maxf(a.z, b.z) < f.min_z - HAIR
				or minf(a.z, b.z) > f.max_z + HAIR): continue
		under.append(f)
		for edge in [[0, f.min_x - HAIR], [0, f.max_x + HAIR], [2, f.min_z - HAIR], [2, f.max_z + HAIR]]:
			var d := b[edge[0]] - a[edge[0]]
			var t: float = (edge[1] - a[edge[0]]) / d if absf(d) > 1e-9 else -1.0
			if t > 0.0 and t < 1.0: cuts.append(t)
	cuts.sort()
	var last := height(under, from)
	for i in cuts.size():
		# The last look is at the end itself, which may lie on an edge.
		var y := height(under, from.lerp(to, (cuts[i] + cuts[i + 1]) * 0.5) if i + 1 < cuts.size() else to)
		if is_nan(y) or is_nan(last) or absf(y - last) > step + HAIR: return false
		last = y
	return true


func _level_unified(from: Vector3, to: Vector3, step: float) -> bool:
	var last := floor_height_at(from)
	if is_nan(last): return false
	var span := Vector2(to.x - from.x, to.z - from.z).length()
	var samples := maxi(1, ceili(span / maxf(0.03, mesh_step_sample)))
	var prev_y := last
	for i in range(1, samples + 1):
		var pt := from.lerp(to, float(i) / float(samples))
		pt.y = prev_y
		var y := floor_height_at(pt)
		if is_nan(y) or absf(y - last) > step + HAIR:
			return false
		last = y
		prev_y = y
	return true


func opens(from: Vector3, to: Vector3, radius: float, step: float, without := []) -> bool:
	# Whether a body can go straight from one point to another. Someone who already stands in a
	# block may leave it.
	return level(from, to, step) and passes(blocks, from, to, radius, without)


static func passes(boxes: Dictionary, from: Vector3, to: Vector3, radius: float, without := []) -> bool:
	for id in boxes:
		var b: Dictionary = boxes[id]
		if b.has("low") and (from.y < b.low or from.y > b.high): continue
		if id in without or not crosses(boxes[id], from, to, radius): continue
		if inside(boxes[id], from, radius) <= 0.0 or not leaves(boxes[id], from, to, radius): return false
	return true
