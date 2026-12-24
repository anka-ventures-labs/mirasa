extends Node3D
## What one sees out of the windows of a room that is high up: shows what tools/outlook made and lights it by the hour.
##
##   var view := Outlook.new()
##   add_child(view)
##   view.open("res://data/outlook/flat")      # flat.glb.bin, flat.webp.bin and flat.json
##   view.set_time("evening")                  # or a Dictionary of your own, see TIMES
##   view.follow(rig)                          # or, each time the light moves, with lighting/light_rig.gd
##
## Stand this node where the room stands: the numbers of the plan are metres in its axes. The eye may walk some 10 m from the anchor.

const Near := preload("outlook_near.gdshader")
const Far := preload("outlook_far.gdshader")
const Haze := preload("outlook_haze.gdshader")
const Ground := preload("outlook_ground.gdshader")

## The light of four hours, linear. `grade` is on the pictures, `haze` the colour that far things fade to and meet the sky in,
## `veil` how much of it lies before the skyline, and `night` how brightly windows glow.
const TIMES := {
	"morning": {"grade": Vector3(1.75, 1.9, 2.1), "haze": Vector3(0.62, 0.72, 0.86), "veil": 0.2, "night": 0.0},
	"noon": {"grade": Vector3(2.35, 2.35, 2.3), "haze": Vector3(0.86, 0.93, 1.0), "veil": 0.08, "night": 0.0},
	"evening": {"grade": Vector3(1.9, 1.36, 1.02), "haze": Vector3(1.0, 0.64, 0.44), "veil": 0.2, "night": 0.0},
	"night": {"grade": Vector3(0.018, 0.026, 0.05), "haze": Vector3(0.006, 0.01, 0.022), "veil": 0.2, "night": 1.0},
}
const SHARES := {"around": Vector3.ONE * 0.66, "above": Vector3.ONE * 0.2, "direct": Vector3.ONE * 0.34}
## Pictures hold colours at this share, see NOON in tools/outlook/pictures.py.
const HELD := 0.45

## What the tool says about the view: anchor, invented and more. Empty until something is shown.
var about := {}
## Why open() or set_time() returned false.
var why := ""
var materials: Array[ShaderMaterial] = []


## Reads the three files `path` names without an ending. False, and `why`, when one is missing or broken.
func open(path: String) -> bool:
	for ending in [".json", ".webp.bin", ".glb.bin"]:
		if not FileAccess.file_exists(path + ending): return _no("There is no " + path + ending)
	var read = JSON.parse_string(FileAccess.get_file_as_string(path + ".json"))
	if not read is Dictionary or read.get("schema") != "anka.outlook/1": return _no(path + ".json is not of a view this script knows")
	var image := Image.new()
	if image.load_webp_from_buffer(FileAccess.get_file_as_bytes(path + ".webp.bin")) != OK: return _no(path + ".webp.bin is no picture")
	image.generate_mipmaps()
	var document := GLTFDocument.new()
	var state := GLTFState.new()
	if document.append_from_buffer(FileAccess.get_file_as_bytes(path + ".glb.bin"), "", state) != OK: return _no(path + ".glb.bin cannot be read")
	var scene := document.generate_scene(state)
	for old in get_children():
		remove_child(old)
		old.queue_free()
	materials.clear()
	for node in scene.find_children("*", "MeshInstance3D", true, false):
		# One surface for each group, and each needs settings of its own.
		for i in node.mesh.get_surface_count():
			var mesh := ArrayMesh.new()
			mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, node.mesh.surface_get_arrays(i))
			mesh.surface_set_material(0, node.mesh.surface_get_material(i))
			var part := MeshInstance3D.new()
			part.mesh = mesh
			part.name = String(node.mesh.surface_get_material(i).resource_name).get_extension()
			add_child(part)
	scene.free()
	var parts: Array[MeshInstance3D] = []
	for child in get_children():
		if child is MeshInstance3D: parts.append(child)
	dress(parts, ImageTexture.create_from_image(image), read)
	return true


## The same for meshes that a consumer has written into a model of its own. The first material of each is named by its group after a
## point: "anything.far", ".ground", ".near", ".plain" or ".shade". The ground must keep the order of its triangles.
func dress(parts: Array[MeshInstance3D], atlas: Texture2D, told: Dictionary) -> void:
	about = told
	for part in parts:
		var group := String(part.mesh.surface_get_material(0).resource_name).get_extension()
		part.gi_mode = GeometryInstance3D.GI_MODE_DISABLED
		if group == "shade":
			# Neighbours keep the sun from the room. The boxes that do are never seen themselves.
			part.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_SHADOWS_ONLY
			continue
		part.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		# What is far follows the eye, further than the box it was made in.
		part.extra_cull_margin = 60.0
		var look := ShaderMaterial.new()
		look.resource_name = group
		look.shader = {"far": Far, "plain": Haze, "ground": Ground}.get(group, Near)
		look.set_shader_parameter("atlas", atlas)
		look.set_shader_parameter("encoded", 1.0 if RenderingServer.get_current_rendering_method() == "gl_compatibility" else 0.0)
		# All these are drawn before every pane of glass, which sorts with them: haze, skyline, ground.
		if group != "near": look.render_priority = {"plain": -101, "far": -100, "ground": -99}[group]
		if group == "far":
			look.set_shader_parameter("follow", 1.0 - float(told.radius) / float(told.skyline))
		elif group != "plain":
			for key in ["close", "room", "drop"]: look.set_shader_parameter(key, float(told[key]))
		part.set_surface_override_material(0, look)
		materials.append(look)
	stand()
	set_time("noon")


## Call it after the node has been moved or turned.
func stand() -> void:
	if about.is_empty(): return
	var at := Vector3(about.anchor[0], about.anchor[1], about.anchor[2])
	for look in materials: look.set_shader_parameter("anchor", (global_transform if is_inside_tree() else transform) * at)


func _enter_tree() -> void:
	stand()


## `light` is a name of TIMES or a Dictionary with any of its keys and `sunward`, the way to the sun in the world, `around`, `above` and
## `direct`, the shares of the grade, and `air`, the metres at which haze hides two thirds: 1700 on a fair day, 1000 on a dull one.
## Whatever a named hour does not say goes back to what it was made with. A Dictionary changes only what it names.
func set_time(light) -> bool:
	if light is String or light is StringName:
		if not TIMES.has(light): return _no("There is no time called %s. There are %s" % [light, ", ".join(TIMES.keys())])
		light = SHARES.merged(TIMES[light])
	for look in materials:
		for key in light: look.set_shader_parameter(key, light[key])
	return true


## Takes sun, sky and air from lighting/light_rig.gd after its update_light(). Call it when the light has moved.
func follow(rig: Node3D) -> void:
	var sun: Vector3 = rig.sun_light()
	var sky: Vector3 = rig.sky_light()
	var way: Vector3 = rig.sun_direction.normalized()
	# A wall sees half of the sky and half of a ground that returns a fifth of what falls on it.
	var ground := (sky + sun * maxf(way.y, 0.0)) * 0.2
	# The land fades into the sky just over the horizon. One colour serves all round, without the glow right under the sun.
	var air := Vector3.ZERO
	var toward := atan2(way.z, way.x)
	for turn in [0.9, 1.6, 2.3, PI]:
		air += rig.model.radiance(Vector3(cos(toward + turn) * 0.9986, 0.0523, sin(toward + turn) * 0.9986), way) * 0.25
	air = (air * float(rig.profile.sun_gain) * rig.gain).lerp(rig.overcast_light, rig.cover) + rig.moon_fill
	set_time({"grade": Vector3.ONE / HELD, "around": (sky + ground) * 0.5, "above": (sky - ground) * 0.5, "direct": sun, "sunward": way,
			"haze": air, "veil": 0.15, "night": 1.0 - rig.day})
	# The skyline is mostly air, painted at the brightness of the haze at noon.
	for look in materials:
		if look.shader == Far: look.set_shader_parameter("grade", air / Vector3(0.42, 0.45, 0.48))


func _no(reason: String) -> bool:
	why = reason
	return false
