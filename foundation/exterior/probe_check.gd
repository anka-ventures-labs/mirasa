extends SceneTree
# Aim a chrome tile at every labelled axis and read what surface.gdshader shows.
#   godot --path <project> --rendering-method gl_compatibility --script <this file> -- <atlas.png>
# The atlas comes from foundation/materials/probes.py with one colour per direction, so
# face order, handedness, both light responses and the box projection are checked together.
const AXES := [Vector3.RIGHT,Vector3.LEFT,Vector3.UP,Vector3.DOWN,Vector3.BACK,Vector3.FORWARD]
const SKY := [Color(1,0,0),Color(0,1,0),Color(0,0,1),Color(1,1,0),Color(1,0,1),Color(0,1,1)]
var wrong := 0
var tile := MeshInstance3D.new()
var parent := Node3D.new()
var eye := Camera3D.new()
var chrome := ShaderMaterial.new()

func _initialize(): run.call_deferred()

func look(axis: Vector3, tilt: float, turned: bool):
	# The tile's normal halves the angle between the way back to the eye and the axis.
	var side=axis.cross(Vector3.UP if absf(axis.y)<.5 else Vector3.RIGHT).normalized()
	var back=axis.rotated(side,tilt)
	var n=(axis+back).normalized()
	parent.transform=Transform3D(Basis(Vector3(1,2,3).normalized(),1.1).scaled(Vector3.ONE*.7),Vector3(3,-1,2)) if turned else Transform3D()
	var up=n.cross(side).normalized()
	tile.global_transform=Transform3D(Basis(up.cross(n),up,n),Vector3.ZERO)
	eye.global_position=back*2.
	eye.look_at(Vector3.ZERO,side)

func seen() -> Color:
	for i in 3: await process_frame
	await RenderingServer.frame_post_draw
	var image=root.get_texture().get_image()
	return image.get_pixel(image.get_width()/2,image.get_height()/2)

func expect(want: Color, text: String):
	var got=await seen()
	for c in 3:
		if absf(got[c]-want[c])>.35:
			wrong+=1
			printerr("PROBE_FAIL ",text," wants ",want," shows ",got)
			return

func run():
	root.size=Vector2i(64,64)
	var env=Environment.new()
	env.background_mode=Environment.BG_COLOR
	env.background_color=Color.BLACK
	eye.environment=env
	eye.fov=20
	root.add_child(eye)
	eye.current=true
	tile.mesh=QuadMesh.new()
	root.add_child(parent)
	parent.add_child(tile)
	var atlas=Image.load_from_file(OS.get_cmdline_user_args()[0])
	chrome.shader=load("res://surface.gdshader")
	tile.material_override=chrome
	var settings={"probe_map":ImageTexture.create_from_image(atlas),"probed":1.,"encoded":1.,"metal":1.,
		"probe_n":64. if atlas.get_width()<600 else 128.,"probe_scale":PackedVector2Array([Vector2.ONE,Vector2.ONE,Vector2.ONE,Vector2.ONE]),
		"probe_min":four(Vector3.ONE*-50),"probe_max":four(Vector3.ONE*50),"probe_at":four(Vector3.ZERO)}
	for name in settings: chrome.set_shader_parameter(name,settings[name])
	for lamps in [false,true]:
		chrome.set_shader_parameter("sky_light",Vector3.ZERO if lamps else Vector3.ONE)
		chrome.set_shader_parameter("lamp_light",Vector3.ONE if lamps else Vector3.ZERO)
		for i in 6:
			for rough in [.04,.28]:
				chrome.set_shader_parameter("rough",rough)
				for tilt in [.4,1.3]:
					look(AXES[i],tilt,tilt>1.)
					# The lamp response carries the same colours, one direction further on.
					await expect(SKY[(i+1)%6] if lamps else SKY[i],"axis %d lamps %s rough %s tilt %s" % [i,lamps,rough,tilt])
	# Parallax: a ray along +X meets the wall beside the capture point, which sees it at +Z.
	chrome.set_shader_parameter("rough",.04)
	chrome.set_shader_parameter("sky_light",Vector3.ONE)
	chrome.set_shader_parameter("lamp_light",Vector3.ZERO)
	chrome.set_shader_parameter("probe_min",four(Vector3.ONE*-2))
	chrome.set_shader_parameter("probe_max",four(Vector3.ONE*2))
	chrome.set_shader_parameter("probe_at",four(Vector3(1.6,0,-1.9)))
	look(Vector3.RIGHT,.4,false)
	await expect(SKY[4],"box projection")
	print("PROBE_CHECK ","OK" if wrong==0 else "%d wrong" % wrong)
	quit(1 if wrong else 0)

# The shader holds a room's own box and three beside it. Here all four are the same.
func four(v: Vector3) -> PackedVector3Array:
	return PackedVector3Array([v,v,v,v])
