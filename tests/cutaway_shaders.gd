extends SceneTree
# Mirasa's own shaders, cut by Atum World's camera/cutaway.gd. tests/test_cutaway.py stages and runs it.
# Atum World tests the sums, the framing and the way of the camera itself (tests/anka_cutaway.gd there).
const Tour := preload("res://tour.gd")
const Cut := preload("res://cutaway.gd")
var wrong := 0

func _initialize(): run.call_deferred()

func check(good: bool, text: String):
	if good: return
	wrong+=1
	printerr("SHADERS_FAIL ",text)

func run():
	await plan_controls()
	if DisplayServer.get_name()!="headless": await shaders()
	print("SHADERS_PASS" if wrong==0 else "SHADERS_FAIL %d" % wrong)
	quit(1 if wrong else 0)

# Exercise the real lift and input paths without loading a listing. The two surfaces
# share a mesh, so the tall one makes Atum World replace both materials on lift.
func plan_controls():
	var tour=Tour.new()
	tour.web=true
	tour.spec={"groups":{},"ceiling_height":2.7,"rooms":[{"id":"a","name":"A","min":[-3,-3],"max":[3,3]}]}
	tour.unit.setup(tour.spec)
	tour.feel.audio.habitat=tour.habitat
	tour.feel.reduced=true
	tour.building=Node3D.new()
	tour.ladder=Tour.Ladder.new()
	tour.ladder.pixel_budget=Tour.Display.budget_for(true,false)
	tour.ladder.test_viewport_size=Vector2i(1280,800)
	tour.ladder.test_density=1.
	for node in [tour.camera,tour.building,tour.plan]: root.add_child(node)
	tour.camera.position=Vector3(.25,.25,2.)
	var tv=MeshInstance3D.new()
	tour.building.add_child(tv)
	tv.mesh=ArrayMesh.new()
	var screen=StandardMaterial3D.new()
	screen.emission_enabled=true
	screen.emission=Color.WHITE
	screen.cull_mode=BaseMaterial3D.CULL_DISABLED
	screen.emission_operator=BaseMaterial3D.EMISSION_OP_MULTIPLY
	# Green on black, so a plate that lost its picture shows up white and the room's light adds nothing.
	screen.albedo_color=Color.BLACK
	var shown=Image.create(4,4,false,Image.FORMAT_RGB8)
	shown.fill(Color.GREEN)
	screen.emission_texture=ImageTexture.create_from_image(shown)
	for height in [1.,2.7]:
		var arrays=[]
		arrays.resize(Mesh.ARRAY_MAX)
		var origin=Vector3.ZERO if height==1. else Vector3.RIGHT
		arrays[Mesh.ARRAY_VERTEX]=PackedVector3Array([origin,origin+Vector3.UP*height,origin+Vector3.RIGHT])
		tv.mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES,arrays)
		tv.mesh.surface_set_material(tv.mesh.get_surface_count()-1,screen)
	tour.plan_setup()
	var before
	if DisplayServer.get_name()!="headless":
		before=await picture()
		check(before.get_pixelv(before.get_size()/2)!=before.get_pixel(0,0),"empty first-person view")
	tour.lift_plan()
	for i in 2:
		var cut=tv.get_active_material(i)
		check(cut is ShaderMaterial,"an emissive surface escaped the cut")
		check(cut is ShaderMaterial and cut.get_shader_parameter("anka_glow_map")==screen.emission_texture and cut.get_shader_parameter("anka_glow_times")==1.,"the television lost its picture")
	check(is_equal_approx(tour.ladder.effective_viewport_scale(),sqrt(2.6e6/(1280*800))),"plan pixel budget")
	if before:
		var above=await picture()
		var share=tour.camera.unproject_position(Vector3(.25,.25,0))/root.get_visible_rect().size
		var lit=above.get_pixelv(Vector2i(share*Vector2(above.get_size())))
		check(lit.g>.5 and lit.r<.3 and lit.b<.3,"the television shows %s from above" % lit)
	tour.lower_plan()
	if before: check((await picture()).get_data()==before.get_data(),"static first-person pixels changed after return")
	tour.lift_plan()
	for cancel in [true,false]:
		for down in [true,false]:
			var e=InputEventScreenTouch.new()
			e.position=tour.camera.unproject_position(Vector3.ZERO)
			e.pressed=down
			e.canceled=cancel and not down
			tour.plan_input(e)
		check(tour.plan.fingers.is_empty(),"stale finger")
		check(tour.plan.up==cancel,"cancel selected a room or the next tap failed")
	check(tour.ladder.finest==1. and tour.ladder.effective_viewport_scale()==1.,"walking scale not restored")
	check(tv.get_active_material(1)==screen,"material not restored")
	for node in [tour.plan,tour.building,tour.camera,tour.ladder,tour.viewport,tour.mirror,tour.world,tour.sun,
			tour.splat,tour.habitat,tour.feel.audio,tour.feel.measure.marks,tour.feel.measure,tour.feel,tour]: node.free()

# A box of two metres, cut at one: from above its inside shows in ink, and uncut its lid is there.
func shaders():
	RenderingServer.global_shader_parameter_set("anka_cut_ink",Vector4(1,0,0,1))
	var camera=Camera3D.new()
	camera.position=Vector3(0,6,0)
	camera.rotation.x=-PI*.5
	camera.fov=30.
	root.add_child(camera)
	camera.current=true
	var nothing=await middle()
	var box=MeshInstance3D.new()
	box.mesh=BoxMesh.new()
	box.mesh.size=Vector3(2,2,2)
	box.position.y=1.
	root.add_child(box)
	for file in ["surface","glazing","mirror"]:
		# As the player does it: a material in use gets a finished shader, and its own one back.
		var solid=file=="surface"
		var own=load("res://%s.gdshader" % file)
		var sliced=Shader.new()
		sliced.code=Cut.sliced_code(own.code,"if (p.x<-900.) return true;",solid,Tour.CUT_FURNITURE if solid else "")
		var m=ShaderMaterial.new()
		m.shader=own
		box.material_override=m
		var lid=await middle()
		check(not lid.is_equal_approx(nothing),file+" is not drawn at all")
		m.shader=sliced
		m.set_shader_parameter("anka_cut_wall",1.)
		RenderingServer.global_shader_parameter_set("anka_cut_plane",Vector4(0,0,0,1))
		check((await middle()).is_equal_approx(lid),file+" looks different before the cut")
		RenderingServer.global_shader_parameter_set("anka_cut_plane",Vector4(0,0,20,1))
		var inside=await middle()
		if solid: check(inside.r>.5 and inside.g<.2 and inside.b<.2,"no ink in the cut but %s" % inside)
		else: check(inside.is_equal_approx(nothing),"%s is left over the cut, %s" % [file,inside])
		m.shader=own
		check((await middle()).is_equal_approx(lid),file+" does not come back")

func middle() -> Color:
	var image=await picture()
	return image.get_pixelv(image.get_size()/2)

func picture() -> Image:
	for i in 3: await process_frame
	# macOS draws nothing in a window that another one covers.
	RenderingServer.force_draw(false)
	return root.get_texture().get_image()
