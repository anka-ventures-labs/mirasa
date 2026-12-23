extends Node3D
# Draws tapes and a piece of furniture that is not there. Add it to the node whose space the numbers
# are in. Its marks are on a visual layer of their own, so mirrors can leave them out.

const AMBER := Color("ffb747")
const STATES := {"fits": Color("46d07f"), "tight": Color("ffb020"), "no": Color("ff5a4f")}

var layer := 8


func paint(colour: Color, over := true) -> StandardMaterial3D:
	var mat := StandardMaterial3D.new()
	mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	mat.albedo_color = colour
	mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	mat.no_depth_test = over
	mat.disable_fog = true
	mat.render_priority = 5
	mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	return mat


func show_mesh(mesh: Mesh, mat: Material, parent: Node) -> MeshInstance3D:
	var n := MeshInstance3D.new()
	n.mesh = mesh
	n.material_override = mat
	n.layers = layer
	n.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	n.gi_mode = GeometryInstance3D.GI_MODE_DISABLED
	parent.add_child(n)
	return n


func box(size: Vector3, mat: Material, parent: Node, at := Transform3D.IDENTITY) -> void:
	var mesh := BoxMesh.new()
	mesh.size = size
	show_mesh(mesh, mat, parent).transform = at


func pin(at: Vector3) -> Node3D:
	# The first end of a tape.
	var ball := SphereMesh.new()
	ball.radius = 0.022
	ball.height = 0.044
	ball.radial_segments = 16
	ball.rings = 8
	var n := show_mesh(ball, paint(AMBER), self)
	n.position = at
	return n


func tape(a: Vector3, b: Vector3, words: String) -> Node3D:
	var n := Node3D.new()
	add_child(n)
	var d := b - a
	if d.length() > 0.001:
		var along := d.normalized()
		var side := along.cross(Vector3.UP if absf(along.y) < 0.95 else Vector3.RIGHT).normalized()
		var turn := Basis(side, along.cross(side).normalized(), along)
		box(Vector3(0.007, 0.007, d.length()), paint(AMBER), n, Transform3D(turn, (a + b) * 0.5))
		for p in [a, b]: box(Vector3(0.09, 0.09, 0.005), paint(Color(AMBER, 0.85)), n, Transform3D(turn, p))
	var text := Label3D.new()
	text.text = words
	text.billboard = BaseMaterial3D.BILLBOARD_ENABLED
	text.no_depth_test = true
	text.fixed_size = true
	text.pixel_size = 0.0011
	text.font_size = 40
	text.outline_size = 16
	text.outline_modulate = Color(0.05, 0.06, 0.08, 0.92)
	text.modulate = Color("fff3dc")
	text.render_priority = 7
	text.outline_render_priority = 6
	text.layers = layer
	text.position = (a + b) * 0.5 + Vector3.UP * 0.05
	n.add_child(text)
	return n


func piece(at: Vector3, half: Vector2, height: float, verdict: Dictionary) -> Node3D:
	# A clear box in the colour of the verdict of fit.gd, and the floor that stays open before it.
	var n := Node3D.new()
	add_child(n)
	n.position = at
	var colour: Color = STATES[verdict.state]
	var size := Vector3(half.x * 2.0, height, half.y * 2.0)
	var middle := Vector3.UP * height * 0.5
	box(size - Vector3.ONE * 0.004, paint(Color(colour, 0.36), false), n, Transform3D(Basis.IDENTITY, middle + Vector3.UP * 0.002))
	# Edges read through other furniture, so a blocked box can still be found.
	for axis in 3:
		for i in 4:
			var line := Vector3.ONE * 0.012
			line[axis] = size[axis]
			var p := middle
			p[(axis + 1) % 3] += size[(axis + 1) % 3] * (0.5 if i % 2 else -0.5)
			p[(axis + 2) % 3] += size[(axis + 2) % 3] * (0.5 if i > 1 else -0.5)
			box(line, paint(Color(colour, 0.95)), n, Transform3D(Basis.IDENTITY, p))
	if verdict.has("strip"):
		var pad := PlaneMesh.new()
		pad.size = verdict.strip.size
		var c: Vector2 = verdict.strip.get_center()
		show_mesh(pad, paint(Color(colour, 0.22), false), n).position = Vector3(c.x - at.x, 0.004, c.y - at.z)
	return n
