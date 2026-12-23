extends RefCounted
# What a finger points at: the drawn surfaces of a model as compact triangles from tools/measuring.
# Rays and answers are in the space of `root`, the node that holds the drawn nodes.

const FAR := 40.0

var root: Node3D
# Set it to know the floor: a function from a point to its height, NAN beside the floor.
var floor_height := Callable()
# Things that a ray does not see, such as the one in the visitor's hand.
var unseen := []
# A function that gives what a shader moves, such as cloth, as { name, box: AABB in the root }.
var soft := Callable()

var chunks := []
var file := ""
# How long the triangles took to read, all in all.
var read_ms := 0.0


# `model` must be in the tree. `index` is what tools/measuring returned, `path` the file with its bytes.
func setup(model: Node3D, index: Dictionary, path: String) -> void:
	root = model
	file = path
	chunks = []
	for c in index.chunks:
		var node: Node3D = root.find_child(c.node, true, false)
		if node == null: continue
		var low := Vector3(c.min[0], c.min[1], c.min[2])
		var box := AABB(low, Vector3(c.max[0], c.max[1], c.max[2]) - low).grow(0.001)
		chunks.append({"node": node, "owner": c.owner, "glass": c.glass, "first": int(c.first), "count": int(c.count), "box": box, "mesh": null})


func ready() -> bool:
	return not chunks.is_empty()


func triangles(c: Dictionary) -> TriangleMesh:
	# Read and sorted when a ray first enters its box, so nothing is paid at the start.
	if c.mesh == null:
		var began := Time.get_ticks_usec()
		var f := FileAccess.open(file, FileAccess.READ)
		f.seek(c.first * 12)
		c.mesh = TriangleMesh.new()
		c.mesh.create_from_faces(f.get_buffer(c.count * 12).to_vector3_array())
		read_ms += (Time.get_ticks_usec() - began) * 0.001
	return c.mesh


func hides(node: Node3D) -> bool:
	if not node.is_visible_in_tree(): return true
	return unseen.any(func(other): return is_instance_valid(other) and (other == node or other.is_ancestor_of(node)))


func place_of(node):
	# Where a node stands in the root, or null while nobody sees it.
	if not is_instance_valid(node) or hides(node): return null
	return root.global_transform.affine_inverse() * node.global_transform


# The first surface on the way, or nothing: { position, normal towards the eye, distance, owner, node,
# glass, soft, floor }. Glass and cloth stop a ray, though nobody can hold a tape to them.
func ray(from: Vector3, along: Vector3, reach := FAR) -> Dictionary:
	if hides(root): return {}
	along = along.normalized()
	var best := {}
	var distance := reach
	for c in chunks:
		var at = place_of(c.node)
		if at == null: continue
		var back: Transform3D = at.affine_inverse()
		var o := back * from
		var d := back.basis * along
		var enter = c.box.intersects_ray(o, d)
		if enter == null or (not c.box.has_point(o) and from.distance_to(at * enter) > distance): continue
		var hit := triangles(c).intersect_ray(o, d)
		if hit.is_empty(): continue
		var there: Vector3 = at * hit.position
		var span := from.distance_to(there)
		if span >= distance: continue
		distance = span
		# The engine turns it towards the eye.
		best = {"position": there, "normal": (back.basis.transposed() * hit.normal).normalized(), "distance": span,
			"glass": c.glass, "soft": false, "owner": c.owner, "node": c.node.name}
	for s in soft.call() if soft.is_valid() else []:
		var at = s.box.intersects_ray(from, along)
		if at == null or from.distance_to(at) >= distance: continue
		distance = from.distance_to(at)
		best = {"position": at, "normal": -along, "distance": distance, "glass": false, "soft": true, "owner": "", "node": s.name}
	if best.is_empty(): return best
	var y: float = floor_height.call(best.position) if floor_height.is_valid() else NAN
	best.floor = not best.glass and not best.soft and best.normal.y > 0.9 and absf(best.position.y - y) < 0.03
	return best


func at_pixel(camera: Camera3D, pixel: Vector2, reach := FAR) -> Dictionary:
	var into := root.global_transform.affine_inverse()
	return ray(into * camera.project_ray_origin(pixel), into.basis * camera.project_ray_normal(pixel), reach)
