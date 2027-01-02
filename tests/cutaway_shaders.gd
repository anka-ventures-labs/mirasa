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
	await shaders()
	print("SHADERS_PASS" if wrong==0 else "SHADERS_FAIL %d" % wrong)
	quit(1 if wrong else 0)

# A box of two metres, cut at one: from above its inside shows in ink, and uncut its lid is there.
func shaders():
	for name in ["anka_cut_plane","anka_cut_ink"]: RenderingServer.global_shader_parameter_add(name,RenderingServer.GLOBAL_VAR_TYPE_VEC4,Vector4.ZERO)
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
	for i in 3: await process_frame
	# macOS draws nothing in a window that another one covers.
	RenderingServer.force_draw(false)
	var picture=root.get_texture().get_image()
	return picture.get_pixelv(picture.get_size()/2)
