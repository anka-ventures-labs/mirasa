extends RefCounted
class_name UnitFrame
# One unit's rooms, colliders and viewpoints in local metres, Y up.
# It keeps the spatial, collision and action contract of Wanderlust's home.gd, so a studio,
# an apartment and a scanned interior can share one engine.

var spec: Dictionary = {}
var site: Dictionary = {}
var frame: Transform3D = Transform3D.IDENTITY
var angle: float = 0.0
var lit: bool = true
var shades: bool = false

# Collision solids: id -> { at: Vector3, size: Vector3, room: String, kind: String }
var blocks: Dictionary = {}
# Walkable floor rectangles: Array of { min_x, max_x, min_z, max_z, y, room, indoors }
var floors: Array = []
# Action anchors: id -> { point: Vector2, radius: float, label: String, kind: String, target: Dictionary }
var actions: Dictionary = {}
# Room presets/spawns: Array of { id, name, pos: Vector3, yaw: float, pitch: float }
var viewpoints: Array = []
var openings: Array = []
var bounds_min := Vector3(-12.0, -1.0, -12.0)
var bounds_max := Vector3(12.0, 4.0, 12.0)


func load_frame(path: String = "res://unit_frame.json", world_frame: Transform3D = Transform3D.IDENTITY):
	setup(JSON.parse_string(FileAccess.get_file_as_string(path)), world_frame)


func setup(unit_spec: Dictionary, world_frame: Transform3D = Transform3D.IDENTITY):
	spec = unit_spec
	openings = spec.get("openings", [])
	site = spec.get("site", {})
	frame = world_frame
	angle = frame.basis.get_euler().y
	lit = spec.get("defaults", {}).get("lit", true)
	shades = spec.get("defaults", {}).get("shades", false)
	blocks.clear()
	floors.clear()
	actions.clear()
	viewpoints.clear()

	var min_x := INF
	var max_x := -INF
	var min_z := INF
	var max_z := -INF

	for room in spec.get("rooms", []):
		var rmin: Array = room.min
		var rmax: Array = room.max
		var floor_y: float = float(room.get("floor_y", 0.0))
		floors.append({
			"id": room.id,
			"name": room.get("name", room.id),
			"min_x": float(rmin[0]),
			"max_x": float(rmax[0]),
			"min_z": float(rmin[1]),
			"max_z": float(rmax[1]),
			"y": floor_y,
			"indoors": bool(room.get("indoors", true)),
		})
		min_x = minf(min_x, float(rmin[0]))
		max_x = maxf(max_x, float(rmax[0]))
		min_z = minf(min_z, float(rmin[1]))
		max_z = maxf(max_z, float(rmax[1]))

	if min_x < INF:
		bounds_min = Vector3(min_x - 0.6, -0.5, min_z - 0.6)
		bounds_max = Vector3(max_x + 0.6, float(spec.get("ceiling_height", 2.85)) + 0.5, max_z + 0.6)

	# Structural wall segments with explicit opening cutouts become exact AABB colliders.
	var wall_idx := 0
	for w in spec.get("walls", []):
		wall_idx += 1
		var p0 := Vector2(float(w.from[0]), float(w.from[1]))
		var p1 := Vector2(float(w.to[0]), float(w.to[1]))
		var thick: float = float(w.get("thickness", 0.14))
		var h: float = float(w.get("height", spec.get("ceiling_height", 2.85)))
		var y0: float = float(w.get("y", 0.0))
		var segs := _wall_solid_intervals(p0, p1, w.get("openings", []))
		for i in segs.size():
			var seg: Array = segs[i]
			var a: Vector2 = p0.lerp(p1, seg[0])
			var b: Vector2 = p0.lerp(p1, seg[1])
			var mid := (a + b) * 0.5
			var dx := absf(b.x - a.x)
			var dz := absf(b.y - a.y)
			var sx := dx if dx >= dz else thick
			var sz := thick if dx >= dz else dz
			blocks["wall_%d_%d" % [wall_idx, i]] = {
				"at": Vector3(mid.x, y0 + h * 0.5, mid.y),
				"size": Vector3(sx, h, sz),
				"kind": "wall",
			}

	for col in spec.get("colliders", []):
		var at: Array = col.at
		var sz: Array = col.size
		blocks[col.id] = {
			"at": Vector3(float(at[0]), float(at[1]), float(at[2])),
			"size": Vector3(float(sz[0]), float(sz[1]), float(sz[2])),
			"kind": col.get("kind", "furniture"),
		}

	for act in spec.get("actions", []):
		var pt: Array = act.point
		actions[act.id] = {
			"point": Vector2(float(pt[0]), float(pt[1])),
			"radius": float(act.get("radius", 0.9)),
			"label": str(act.get("label", act.id)),
			"kind": str(act.get("kind", "notify")),
			"target": act.get("target", {}),
		}

	# Compiled views preserve exact look targets and photographic FOV.
	for view in spec.get("views", []):
		var p: Array = view[1]
		var target: Array = view[2]
		var pos := Vector3(p[0], p[1], p[2])
		var look_at := Vector3(target[0], target[1], target[2])
		var angles := Basis.looking_at(look_at - pos).get_euler()
		viewpoints.append({"id":view[0], "name":view[0], "pos":pos, "target":look_at,
			"yaw":angles.y, "pitch":angles.x, "fov":view[3]})

	for vp in spec.get("viewpoints", []):
		var p: Array = vp.pos
		viewpoints.append({
			"id": str(vp.id),
			"name": str(vp.get("name", vp.id)),
			"pos": Vector3(float(p[0]), float(p[1]), float(p[2])),
			"yaw": deg_to_rad(float(vp.get("yaw_deg", 0.0))),
			"pitch": deg_to_rad(float(vp.get("pitch_deg", 0.0))),
		})


func _wall_solid_intervals(p0: Vector2, p1: Vector2, openings: Array) -> Array:
	var length := p0.distance_to(p1)
	if length <= 0.001:
		return []
	var cuts: Array = []
	for op in openings:
		# Only pass-through doors/portals create walkable gaps; windows still block walking.
		if op.get("passable", false):
			var c: float = float(op.center)
			var half_w: float = float(op.width) * 0.5
			cuts.append([clampf((c - half_w) / length, 0.0, 1.0), clampf((c + half_w) / length, 0.0, 1.0)])
	cuts.sort_custom(func(a, b): return a[0] < b[0])
	var solids: Array = []
	var cursor := 0.0
	for cut in cuts:
		if cut[0] > cursor + 0.002:
			solids.append([cursor, cut[0]])
		cursor = maxf(cursor, cut[1])
	if cursor < 1.0 - 0.002:
		solids.append([cursor, 1.0])
	return solids


func to_local(world_p: Vector3) -> Vector3:
	return frame.affine_inverse() * world_p


func to_world(local_p: Vector3) -> Vector3:
	return frame * local_p


func floor_height_at(world_p: Vector3) -> float:
	var q := to_local(world_p)
	for f in floors:
		if q.x >= f.min_x and q.x <= f.max_x and q.z >= f.min_z and q.z <= f.max_z:
			# In world height, so a unit can stand on any floor of a building.
			return to_world(Vector3(q.x, f.y, q.z)).y
	return NAN


func floor_at(world_p: Vector3) -> bool:
	return not is_nan(floor_height_at(world_p))


func room_id_at(world_p: Vector3) -> String:
	var q := to_local(world_p)
	for f in floors:
		if q.x >= f.min_x and q.x <= f.max_x and q.z >= f.min_z and q.z <= f.max_z:
			return f.id
	return ""


func room_name_at(world_p: Vector3) -> String:
	var q := to_local(world_p)
	for f in floors:
		if q.x >= f.min_x and q.x <= f.max_x and q.z >= f.min_z and q.z <= f.max_z:
			return f.name
	return "Apartment"


func indoors(world_p: Vector3) -> bool:
	var q := to_local(world_p)
	for f in floors:
		if q.x >= f.min_x and q.x <= f.max_x and q.z >= f.min_z and q.z <= f.max_z:
			return f.indoors
	return false


func close_camera(world_p: Vector3) -> bool:
	var q := to_local(world_p)
	return (
		q.x >= bounds_min.x and q.x <= bounds_max.x
		and q.z >= bounds_min.z and q.z <= bounds_max.z
	)


func blocked(world_p: Vector3, radius: float) -> bool:
	var q := to_local(world_p)
	if not floor_at(world_p):
		return true
	for b in blocks.values():
		var at: Vector3 = b.at
		var sz: Vector3 = b.size
		var offset=q-at
		if b.has("rotation"): offset=offset.rotated(Vector3.UP,-b.rotation)
		if absf(offset.x) < sz.x * 0.5 + radius and absf(offset.z) < sz.z * 0.5 + radius:
			return true
	return false


func action(world_p: Vector3) -> String:
	if not floor_at(world_p):
		return ""
	var q := to_local(world_p)
	var best := INF
	var selected := ""
	for key in actions:
		var item: Dictionary = actions[key]
		var dist := Vector2(q.x, q.z).distance_to(item.point)
		if dist < item.radius and dist < best:
			best = dist
			selected = key
	return selected


func use(key: String) -> String:
	if not actions.has(key):
		return ""
	var item: Dictionary = actions[key]
	match item.kind:
		"toggle_lights":
			lit = not lit
			return "Lights ON" if lit else "Lights OFF"
		"toggle_shades":
			shades = not shades
			return "Curtains closed" if shades else "Curtains open"
		_:
			return item.label
