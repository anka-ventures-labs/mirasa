extends RefCounted
## Ground height, surface normal and surface kind under a point from one or many meshes.
## Uses Godot's C++ BVH TriangleMesh (measured ~2.1-2.2 us/query on 20,000 triangles vs
## ~5.0 us for XZ-bucketed Geometry3D.ray_intersects_triangle and ~11.6 us for GDScript
## barycentric), with an XZ coarse grid over mesh AABBs when many meshes are registered.
##
## Joined into walking/ground.gd so callers ask one ground for both rectangle floors and
## arbitrary meshes (stairs, ramps, beaches, rocks, decks).
##
## When physics rays are the better choice:
## - Dynamic RigidBody3D / CharacterBody3D / moving platforms already in PhysicsServer3D.
## - Scenes where collision layers/masks must dynamically filter transient bodies, triggers,
##   or destructible debris that changes every physics tick without rebuilding TriangleMeshes.
## - Single-character queries where PhysicsDirectSpaceState3D is already populated and
##   running on the physics thread.
## Mesh footing is better when:
## - Querying two feet of dozens or hundreds of walkers per frame (no PhysicsServer3D body
##   setup, runs in _process or headless SceneTree without a physics world, reads the exact
##   drawn meshes so soles never sink into or hover above rendered slabs, kerbs, stairs or sand).

const CELL := 16.0
const DEFAULT_MIN_UP := 0.55 # ~56.6 deg max walkable slope
const DEFAULT_CLIMB := 0.45
const DEFAULT_DROP := 2.0
const SEAM_JITTER := 0.003

class _Entry:
	var id: int
	var tm: TriangleMesh
	var xform: Transform3D
	var inv: Transform3D
	var has_xform: bool
	var normal_basis: Basis
	var local_aabb: AABB
	var min_x: float
	var max_x: float
	var min_y: float
	var max_y: float
	var min_z: float
	var max_z: float
	var single_kind: String
	var kind_table: PackedStringArray
	var face_kinds: PackedInt32Array
	var cells: Array[Vector2i] = []

var _next_id := 1
var _entries := {} # id -> _Entry
var _list: Array[_Entry] = []
var _cells := {} # Vector2i -> Array[_Entry]


func empty() -> bool:
	return _list.is_empty()


func count() -> int:
	return _list.size()


func clear() -> void:
	_entries.clear()
	_list.clear()
	_cells.clear()


## Adds a Mesh (all triangle surfaces) at world/root transform `xform`.
## `kind` is the default surface kind string (e.g. "sand", "stone", "wood").
## `opts`:
##   - `min_up`: minimum world normal.y to treat as walkable (default 0.55).
##   - `double_sided`: accept faces wound either way (default false; ignores undersides/ceilings).
##   - `min_y` / `max_y`: world vertical clip range (default -INF / INF).
##   - `kind_of`: Callable(surface_idx, material) -> Variant (String kind, or null / "" with skip_kinds to skip).
##   - `skip_kinds`: Array of kind names to omit (e.g. ["glass", "canopy"]).
##   - `skip_transparent`: bool (default true) — skips materials with transparency enabled.
## Returns handle id (> 0), or -1 if no walkable triangles were found.
func add_mesh(mesh: Mesh, xform := Transform3D.IDENTITY, kind := "", opts := {}) -> int:
	if mesh == null: return -1
	var min_up := float(opts.get("min_up", DEFAULT_MIN_UP))
	var double_sided := bool(opts.get("double_sided", false))
	var min_y := float(opts.get("min_y", -INF))
	var max_y := float(opts.get("max_y", INF))
	var kind_of: Callable = opts.get("kind_of", Callable())
	var skip_kinds: Array = opts.get("skip_kinds", [])
	var skip_trans := bool(opts.get("skip_transparent", true))

	var has_xform := not xform.is_equal_approx(Transform3D.IDENTITY)
	var normal_basis := xform.basis.inverse().transposed() if has_xform else Basis.IDENTITY
	var kept_faces := PackedVector3Array()
	var face_kinds := PackedInt32Array()
	var kind_table := PackedStringArray()
	var kind_map := {}

	for s_idx in mesh.get_surface_count():
		if mesh is ArrayMesh and (mesh as ArrayMesh).surface_get_primitive_type(s_idx) != Mesh.PRIMITIVE_TRIANGLES:
			continue
		var mat := mesh.surface_get_material(s_idx)
		if skip_trans and _is_transparent(mat):
			continue
		var surf_kind := kind
		if kind_of.is_valid():
			var got = kind_of.call(s_idx, mat)
			if got == null:
				continue
			surf_kind = str(got)
		if not skip_kinds.is_empty() and surf_kind in skip_kinds:
			continue
		var arrays := mesh.surface_get_arrays(s_idx)
		if arrays.is_empty() or arrays[Mesh.ARRAY_VERTEX] == null:
			continue
		var verts: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
		var idx = arrays[Mesh.ARRAY_INDEX]
		var k_id := _intern_kind(surf_kind, kind_table, kind_map)
		_append_filtered(verts, idx, xform, has_xform, normal_basis, min_up, double_sided, min_y, max_y, k_id, kept_faces, face_kinds)

	return _register(kept_faces, xform, has_xform, normal_basis, kind_table, face_kinds, double_sided, min_up)


## Adds raw triangle vertices (every 3 consecutive Vector3s form one triangle) in `xform` space.
func add_faces(faces: PackedVector3Array, kind := "", xform := Transform3D.IDENTITY, opts := {}) -> int:
	if faces.size() < 3: return -1
	var min_up := float(opts.get("min_up", DEFAULT_MIN_UP))
	var double_sided := bool(opts.get("double_sided", false))
	var min_y := float(opts.get("min_y", -INF))
	var max_y := float(opts.get("max_y", INF))
	var has_xform := not xform.is_equal_approx(Transform3D.IDENTITY)
	var normal_basis := xform.basis.inverse().transposed() if has_xform else Basis.IDENTITY
	var kept_faces := PackedVector3Array()
	var face_kinds := PackedInt32Array()
	var kind_table := PackedStringArray([kind])
	_append_filtered(faces, null, xform, has_xform, normal_basis, min_up, double_sided, min_y, max_y, 0, kept_faces, face_kinds)
	return _register(kept_faces, xform, has_xform, normal_basis, kind_table, face_kinds, double_sided, min_up)


## Walks a Node3D subtree and adds every visible MeshInstance3D.
## `kind_of` is optional: Callable(mesh_instance, surface_idx, material) -> String or null (to skip).
## Returns PackedInt32Array of registered handle ids.
func add_node(node: Node3D, kind_of := Callable(), opts := {}) -> PackedInt32Array:
	var ids := PackedInt32Array()
	if node == null: return ids
	var root_node: Node3D = opts.get("root", null)
	var default_kind := str(opts.get("default_kind", opts.get("kind", "")))
	var targets: Array = []
	if node is MeshInstance3D:
		targets.append(node)
	targets.append_array(node.find_children("*", "MeshInstance3D", true, false))
	for child in targets:
		var mi := child as MeshInstance3D
		if mi == null or mi.mesh == null or not mi.visible:
			continue
		var xf := _node_transform(mi, root_node, node)
		var sub_opts := opts.duplicate()
		if kind_of.is_valid():
			var argc := kind_of.get_argument_count()
			sub_opts["kind_of"] = func(s_idx: int, mat: Material):
				var eff_mat := mi.get_active_material(s_idx) if mi.get_surface_override_material_count() > s_idx or mi.material_override != null else mat
				if argc == 1: return kind_of.call(mi)
				if argc == 2: return kind_of.call(mi, eff_mat)
				return kind_of.call(mi, s_idx, eff_mat)
		var id := add_mesh(mi.mesh, xf, default_kind, sub_opts)
		if id >= 0:
			ids.append(id)
	return ids


## Moves an already-added mesh to a new transform without rebuilding its TriangleMesh.
func move_mesh(id: int, xform: Transform3D) -> bool:
	if not _entries.has(id): return false
	var e: _Entry = _entries[id]
	_unindex(e)
	var has_xform := not xform.is_equal_approx(Transform3D.IDENTITY)
	e.xform = xform
	e.inv = xform.affine_inverse() if has_xform else Transform3D.IDENTITY
	e.has_xform = has_xform
	e.normal_basis = xform.basis.inverse().transposed() if has_xform else Basis.IDENTITY
	var wb: AABB = (xform * e.local_aabb) if has_xform else e.local_aabb
	e.min_x = wb.position.x
	e.max_x = wb.end.x
	e.min_y = wb.position.y
	e.max_y = wb.end.y
	e.min_z = wb.position.z
	e.max_z = wb.end.z
	_index(e)
	return true


func remove_mesh(id: int) -> void:
	if not _entries.has(id): return
	var e: _Entry = _entries[id]
	_unindex(e)
	_entries.erase(id)
	for i in _list.size():
		if _list[i].id == id:
			_list.remove_at(i)
			break


## Queries height, outward normal and kind of ground under `p`.
## Searches downward from `p.y + climb` to `p.y - drop` (or across the full mesh height when
## `is_inf(p.y)` or `is_inf(climb)`). Returns {ok, y, normal, kind, id}.
func sample(p: Vector3, climb := DEFAULT_CLIMB, drop := DEFAULT_DROP) -> Dictionary:
	if _list.is_empty():
		return {"ok": false, "y": NAN, "normal": Vector3.UP, "kind": "", "id": -1}
	var px := p.x
	var pz := p.z
	var open_y := is_inf(p.y) or is_nan(p.y) or is_inf(climb)
	var y_top := INF if open_y else p.y + climb
	var y_bot := -INF if (open_y or is_inf(drop)) else p.y - drop

	var candidates: Array = _list if _list.size() <= 4 else _cells.get(Vector2i(floori(px / CELL), floori(pz / CELL)), [])
	if candidates.is_empty():
		return {"ok": false, "y": NAN, "normal": Vector3.UP, "kind": "", "id": -1}

	var best_y := -INF
	var best_n := Vector3.UP
	var best_kind := ""
	var best_id := -1

	for e: _Entry in candidates:
		if px < e.min_x or px > e.max_x or pz < e.min_z or pz > e.max_z: continue
		if e.max_y < y_bot or e.min_y > y_top or e.max_y <= best_y: continue

		var seg_top := minf(y_top, e.max_y + 0.05) if not open_y else e.max_y + 0.5
		var seg_bot := maxf(y_bot, e.min_y - 0.05) if is_finite(y_bot) else e.min_y - 0.5
		if seg_top < seg_bot: continue

		var from := Vector3(px, seg_top, pz)
		var to := Vector3(px, seg_bot, pz)
		var hit: Dictionary
		var wy: float
		var wn: Vector3
		if e.has_xform:
			hit = e.tm.intersect_segment(e.inv * from, e.inv * to)
			if hit.is_empty(): continue
			wy = (e.xform * (hit.position as Vector3)).y
			if wy > y_top + 1e-4 or wy < y_bot - 1e-4 or wy <= best_y: continue
			wn = (e.normal_basis * (hit.normal as Vector3)).normalized()
		else:
			hit = e.tm.intersect_segment(from, to)
			if hit.is_empty(): continue
			wy = (hit.position as Vector3).y
			if wy > y_top + 1e-4 or wy < y_bot - 1e-4 or wy <= best_y: continue
			wn = hit.normal
		if wn.y < 0.0: wn = -wn
		best_y = wy
		best_n = wn
		best_kind = e.single_kind if e.face_kinds.is_empty() else e.kind_table[e.face_kinds[int(hit.face_index)]]
		best_id = e.id

	# Only if nothing hit at (px, pz), retry with tiny 1 mm offset for hairline triangle-edge seams.
	if best_id < 0:
		for e: _Entry in candidates:
			if px < e.min_x or px > e.max_x or pz < e.min_z or pz > e.max_z: continue
			if e.max_y < y_bot or e.min_y > y_top or e.max_y <= best_y: continue
			var seg_top := minf(y_top, e.max_y + 0.05) if not open_y else e.max_y + 0.5
			var seg_bot := maxf(y_bot, e.min_y - 0.05) if is_finite(y_bot) else e.min_y - 0.5
			if seg_top < seg_bot: continue
			for off_x in [0.001, -0.001]:
				var from := Vector3(px + off_x, seg_top, pz + off_x * 0.7)
				var to := Vector3(px + off_x, seg_bot, pz + off_x * 0.7)
				var hit := e.tm.intersect_segment(e.inv * from, e.inv * to) if e.has_xform else e.tm.intersect_segment(from, to)
				if hit.is_empty(): continue
				var wy: float = (e.xform * (hit.position as Vector3)).y if e.has_xform else (hit.position as Vector3).y
				if wy > y_top + 1e-4 or wy < y_bot - 1e-4 or wy <= best_y: continue
				var wn: Vector3 = (e.normal_basis * (hit.normal as Vector3)).normalized() if e.has_xform else (hit.normal as Vector3)
				if wn.y < 0.0: wn = -wn
				best_y = wy
				best_n = wn
				best_kind = e.single_kind if e.face_kinds.is_empty() else e.kind_table[e.face_kinds[int(hit.face_index)]]
				best_id = e.id
				break

	if best_id < 0:
		return {"ok": false, "y": NAN, "normal": Vector3.UP, "kind": "", "id": -1}
	return {"ok": true, "y": best_y, "normal": best_n, "kind": best_kind, "id": best_id}


## Shoe-length query bridging narrow expansion joints and stair nosings along `forward`.
func sample_sole(p: Vector3, forward: Vector3, half_length := 0.10, climb := DEFAULT_CLIMB, drop := DEFAULT_DROP) -> Dictionary:
	var fwd := Vector3(forward.x, 0.0, forward.z)
	if fwd.length_squared() < 1e-6:
		return sample(p, climb, drop)
	fwd = fwd.normalized()
	var best := {"ok": false, "y": -INF, "normal": Vector3.UP, "kind": "", "id": -1}
	for off: float in [0.0, half_length, -half_length]:
		var s := sample(p + fwd * off, climb, drop)
		if s.ok and float(s.y) > float(best.y):
			best = s
	if not best.ok:
		best.y = NAN
	return best


func _register(faces: PackedVector3Array, xform: Transform3D, has_xform: bool, normal_basis: Basis,
		kind_table: PackedStringArray, face_kinds: PackedInt32Array, _double_sided: bool, _min_up: float) -> int:
	if faces.is_empty(): return -1
	var tm := TriangleMesh.new()
	if not tm.create_from_faces(faces):
		return -1
	var local_aabb := AABB(faces[0], Vector3.ZERO)
	for v in faces:
		local_aabb = local_aabb.expand(v)
	var wb: AABB = (xform * local_aabb) if has_xform else local_aabb
	var e := _Entry.new()
	e.id = _next_id
	_next_id += 1
	e.tm = tm
	e.xform = xform
	e.inv = xform.affine_inverse() if has_xform else Transform3D.IDENTITY
	e.has_xform = has_xform
	e.normal_basis = normal_basis
	e.local_aabb = local_aabb
	e.min_x = wb.position.x
	e.max_x = wb.end.x
	e.min_y = wb.position.y
	e.max_y = wb.end.y
	e.min_z = wb.position.z
	e.max_z = wb.end.z
	e.single_kind = kind_table[0] if kind_table.size() == 1 else ""
	e.kind_table = kind_table
	e.face_kinds = PackedInt32Array() if kind_table.size() <= 1 else face_kinds
	_entries[e.id] = e
	_list.append(e)
	_index(e)
	return e.id


func _index(e: _Entry) -> void:
	var c_list: Array[Vector2i] = []
	var x0 := floori((e.min_x - SEAM_JITTER) / CELL)
	var x1 := floori((e.max_x + SEAM_JITTER) / CELL)
	var z0 := floori((e.min_z - SEAM_JITTER) / CELL)
	var z1 := floori((e.max_z + SEAM_JITTER) / CELL)
	for gx in range(x0, x1 + 1):
		for gz in range(z0, z1 + 1):
			var key := Vector2i(gx, gz)
			c_list.append(key)
			if not _cells.has(key): _cells[key] = []
			_cells[key].append(e)
	e.cells = c_list


func _unindex(e: _Entry) -> void:
	for key: Vector2i in e.cells:
		if not _cells.has(key): continue
		var bucket: Array = _cells[key]
		for i in range(bucket.size() - 1, -1, -1):
			if (bucket[i] as _Entry).id == e.id:
				bucket.remove_at(i)
		if bucket.is_empty():
			_cells.erase(key)
	e.cells = [] as Array[Vector2i]


static func _intern_kind(k: String, table: PackedStringArray, map: Dictionary) -> int:
	if map.has(k): return int(map[k])
	var idx := table.size()
	table.append(k)
	map[k] = idx
	return idx


static func _append_filtered(verts: PackedVector3Array, idx, xform: Transform3D, has_xform: bool,
		normal_basis: Basis, min_up: float, double_sided: bool, min_y: float, max_y: float,
		k_id: int, out_faces: PackedVector3Array, out_kinds: PackedInt32Array) -> void:
	var has_idx: bool = idx != null and idx.size() > 0
	var n: int = idx.size() if has_idx else verts.size()
	for i in range(0, n - 2, 3):
		var a := verts[idx[i]] if has_idx else verts[i]
		var b := verts[idx[i + 1]] if has_idx else verts[i + 1]
		var c := verts[idx[i + 2]] if has_idx else verts[i + 2]
		# Godot front-face winding is clockwise, so outward normal is (c - a) x (b - a).
		var ln := (c - a).cross(b - a)
		if ln.length_squared() < 1e-12:
			continue
		var wn := (normal_basis * ln).normalized() if has_xform else ln.normalized()
		var up_dot := absf(wn.y) if double_sided else wn.y
		if up_dot < min_up:
			continue
		if is_finite(min_y) or is_finite(max_y):
			var wa := (xform * a).y if has_xform else a.y
			var wb := (xform * b).y if has_xform else b.y
			var wc := (xform * c).y if has_xform else c.y
			if maxf(wa, maxf(wb, wc)) < min_y or minf(wa, minf(wb, wc)) > max_y:
				continue
		out_faces.append(a)
		out_faces.append(b)
		out_faces.append(c)
		out_kinds.append(k_id)


static func _is_transparent(mat: Material) -> bool:
	if mat is BaseMaterial3D:
		var bm := mat as BaseMaterial3D
		return bm.transparency != BaseMaterial3D.TRANSPARENCY_DISABLED and bm.transparency != BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR
	return false


static func _node_transform(mi: Node3D, root_node: Node3D, top_node: Node3D) -> Transform3D:
	if mi.is_inside_tree():
		if root_node != null and root_node.is_inside_tree():
			return root_node.global_transform.affine_inverse() * mi.global_transform
		return mi.global_transform
	var xf := mi.transform
	var p := mi.get_parent()
	while p is Node3D and p != root_node:
		xf = (p as Node3D).transform * xf
		if p == top_node and root_node == null:
			break
		p = p.get_parent()
	return xf
