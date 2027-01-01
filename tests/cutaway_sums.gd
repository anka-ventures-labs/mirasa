extends SceneTree
# The sums and the shaders of the cutaway in tour.gd, without a home. tests/test_cutaway.py stages and runs it.
const Cut := preload("res://tour.gd").Cutaway
var wrong := 0

func _initialize(): run.call_deferred()

func check(good: bool, text: String):
	if good: return
	wrong+=1
	printerr("SUMS_FAIL ",text)

func run():
	# The cut is under every door head and soffit that people have, over their heads, and never in the ceiling.
	check(is_equal_approx(Cut.cut_height(2.73,[2.15,2.3]),2.12),"under the doors")
	check(is_equal_approx(Cut.cut_height(3.05,[]),2.45),"without a door")
	check(is_equal_approx(Cut.cut_height(3.05,[],1.95),1.92),"below a low soffit")
	check(is_equal_approx(Cut.cut_height(2.73,[2.2],1.9),1.87),"lowest allowed soffit")
	check(is_equal_approx(Cut.cut_height(2.7,[1.2]),1.9),"a hatch is no door")
	check(Cut.cut_height(2.,[])>=1.9,"a low ceiling")
	check(Cut.eased(0.)==0. and Cut.eased(1.)==1. and is_equal_approx(Cut.eased(.5),.5),"ease")
	# From every side and on every screen the whole home is in the picture, and touches the margin somewhere.
	for box in [Vector2(3,3),Vector2(5.2,4.1),Vector2(9,2.4)]:
		for aspect in [16./9.,1.6,1.,9./16.,390./844.]:
			for yaw in [0.,.42,1.2,2.9,-1.1]:
				for pitch in [Cut.LOW,Cut.REST,Cut.HIGH]:
					var far: float=Cut.fit(box,2.1,.7,yaw,pitch,Cut.FOV,aspect)
					var camera=Transform3D(Basis.from_euler(Vector3(-pitch,yaw,0)),Vector3.ZERO)
					camera.origin=Vector3(0,.7,0)+camera.basis.z*far
					var most=Vector2.ZERO
					for k in 8:
						var p=camera.affine_inverse()*Vector3(box.x*(1 if k&1 else -1),2.1 if k&2 else 0.,box.y*(1 if k&4 else -1))
						var t=tan(deg_to_rad(Cut.FOV)*.5)
						most=most.max(Vector2(absf(p.x)/(-p.z*t*aspect),absf(p.y)/(-p.z*t)))
					check(most.x<=Cut.ROOM.x+.001 and most.y<=Cut.ROOM.y+.001,"outside the margin %s %s" % [most,[box,aspect,yaw,pitch]])
					check(most.x>=Cut.ROOM.x-.001 or most.y>=Cut.ROOM.y-.001,"too far away %s" % most)
	# The way begins in the eyes, ends at the model, and is one movement without a leap.
	var eye=Vector3(2,1.57,-3)
	var last=eye
	for k in 241:
		var now: Dictionary=Cut.way(k/240.,eye,Vector2(3.,-.1),80.,Vector3(0,.7,0),.42,Cut.REST,24.)
		if k==0: check(now.position.is_equal_approx(eye) and is_equal_approx(now.fov,80.) and is_equal_approx(now.rotation.x,-.1),"start")
		if k==240:
			check(is_equal_approx(now.fov,Cut.FOV) and is_equal_approx(now.rotation.x,-Cut.REST),"end")
			check(is_equal_approx(now.position.distance_to(Vector3(0,.7,0)),24.),"distance at the end")
		check(now.position.distance_to(last)<.5,"a leap at %d" % k)
		check(now.position.y>=last.y-.001,"down on the way up at %d" % k)
		last=now.position
	if DisplayServer.get_name()!="headless": await shaders()
	print("SUMS_PASS" if wrong==0 else "SUMS_FAIL %d" % wrong)
	quit(1 if wrong else 0)

# A box of two metres, cut at one: from above its inside shows in ink, and uncut its lid is there.
func shaders():
	for name in ["plan_cut","plan_ink"]: RenderingServer.global_shader_parameter_add(name,RenderingServer.GLOBAL_VAR_TYPE_VEC4,Vector4.ZERO)
	RenderingServer.global_shader_parameter_set("plan_ink",Vector4(1,0,0,1))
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
		sliced.code=Cut.sliced_code(own.code,"if (p.x<-900.) return true;",solid,Cut.OWN if solid else "")
		var m=ShaderMaterial.new()
		m.shader=own
		box.material_override=m
		var lid=await middle()
		check(not lid.is_equal_approx(nothing),file+" is not drawn at all")
		m.shader=sliced
		m.set_shader_parameter("plan_wall",1.)
		RenderingServer.global_shader_parameter_set("plan_cut",Vector4(0,0,0,1))
		check((await middle()).is_equal_approx(lid),file+" looks different before the cut")
		RenderingServer.global_shader_parameter_set("plan_cut",Vector4(0,0,20,1))
		var inside=await middle()
		if solid: check(inside.r>.5 and inside.g<.2 and inside.b<.2,"no ink in the cut but %s" % inside)
		else: check(inside.is_equal_approx(nothing),"%s is left over the cut, %s" % [file,inside])
		m.shader=own
		check((await middle()).is_equal_approx(lid),file+" does not come back")
	var lamp=ShaderMaterial.new()
	lamp.shader=Shader.new()
	lamp.shader.code=Cut.sliced_code(Cut.PLAIN,"",false,"",true)
	box.material_override=lamp
	await middle()

func middle() -> Color:
	for i in 3: await process_frame
	# macOS draws nothing in a window that another one covers.
	RenderingServer.force_draw(false)
	var picture=root.get_texture().get_image()
	return picture.get_pixelv(picture.get_size()/2)
