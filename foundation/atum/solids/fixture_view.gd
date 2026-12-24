extends SceneTree
# Pictures of a fixture from four sides, or as its reference photographs saw it:
#   godot --path . --script tools/solids/fixture_view.gd -- FOLDER OUT.png [CAMERAS.json]
# CAMERAS holds [{"place": [x, y, z], "right": [..], "up": [..], "focal": pixels, "size": [w, h], "out": "a.png"}, ...], as photos.py finds them.
const Fixture := preload("res://addons/anka_world/props/fixture.gd")


func _initialize() -> void: run.call_deferred()


func run() -> void:
	var args := OS.get_cmdline_user_args()
	var view := SubViewport.new()
	view.size = Vector2i(720, 960)
	view.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	view.msaa_3d = Viewport.MSAA_4X
	root.add_child(view)
	var world := WorldEnvironment.new()
	world.environment = Environment.new()
	world.environment.background_mode = Environment.BG_SKY
	world.environment.sky = Sky.new()
	var sky := ProceduralSkyMaterial.new()
	sky.ground_bottom_color = Color(0.25, 0.24, 0.23)
	sky.ground_horizon_color = Color(0.45, 0.44, 0.42)
	world.environment.sky.sky_material = sky
	world.environment.tonemap_mode = Environment.TONE_MAPPER_AGX
	view.add_child(world)
	var sun := DirectionalLight3D.new()
	sun.rotation_degrees = Vector3(-42, 155, 0)
	sun.shadow_enabled = true
	view.add_child(sun)
	var floor_ := MeshInstance3D.new()
	floor_.mesh = PlaneMesh.new()
	floor_.mesh.size = Vector2(12, 12)
	floor_.position.y = -0.1
	floor_.material_override = StandardMaterial3D.new()
	floor_.material_override.albedo_color = Color(0.32, 0.32, 0.33)
	view.add_child(floor_)
	var thing := Fixture.new()
	view.add_child(thing)
	thing.open(args[0])
	var eye := Camera3D.new()
	view.add_child(eye)
	if args.size() > 2:
		for row in JSON.parse_string(FileAccess.get_file_as_string(args[2])):
			view.size = Vector2i(row.size[0], row.size[1]) / 2
			var right := Vector3(row.right[0], row.right[1], row.right[2])
			var up := Vector3(row.up[0], row.up[1], row.up[2])
			eye.global_transform = Transform3D(Basis(right, up, right.cross(up)), Vector3(row.place[0], row.place[1], row.place[2]))
			eye.fov = rad_to_deg(2.0 * atan(row.size[1] * 0.5 / row.focal))
			for k in 6: await RenderingServer.frame_post_draw
			view.get_texture().get_image().save_png(args[1].get_base_dir().path_join(row.out))
		quit()
		return
	var high: float = thing.sheet.size[1]
	eye.fov = 28
	var sheet := Image.create(2880, 960, false, Image.FORMAT_RGB8)
	var from := [Vector3(0, 0.1, -2.9), Vector3(-1.9, 0.45, -2.2), Vector3(2.9, 0.1, 0), Vector3(0.6, 0.35, -1.3)]
	for i in from.size():
		var middle := Vector3(0, high * (0.5 if i < 3 else 0.68), 0)
		eye.look_at_from_position(middle + from[i] * high / 1.4, middle)
		for k in 6: await RenderingServer.frame_post_draw
		var one := view.get_texture().get_image()
		one.convert(Image.FORMAT_RGB8)
		sheet.blit_rect(one, Rect2i(0, 0, 720, 960), Vector2i(720 * i, 0))
	sheet.save_png(args[1])
	quit()
