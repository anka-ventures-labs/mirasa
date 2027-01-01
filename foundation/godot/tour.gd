extends Node3D
# The player for any unit. Everything it knows about one comes from unit_frame.json
# (mirasa.unit-frame/2) and unit.bin, the scene that foundation/compile.py wrote with it.
const SURFACE_SHADER := preload("res://surface.gdshader")
const PANO_SHADER := preload("res://pano.gdshader")
const FLANK_SHADER := preload("res://flank.gdshader")
const SKY_SHADER := preload("res://sky.gdshader")
const MIRROR_SHADER := preload("res://mirror.gdshader")
const GLAZING_SHADER := preload("res://glazing.gdshader")
const Outlook := preload("res://outlook.gd")
const LAMP := 3.
const DAYLIGHT := 2.8
# Fitted so that Compatibility shows a room as Forward+ does. L7 compares them. It was .16 while the
# voxels of Forward+ still took the lamps, whose bounces the bake holds.
const FILL := .08

var web := OS.has_feature("web")
var host = null
var show_map := false
var hud_paused := false
var view_index := 0
var last_period := -1
var last_lit := false
var last_closed := false
var last_view := -1
var motion := Vector2.ZERO
var stick := -1
var gaze := -1
var anchor := Vector2.ZERO
var spec: Dictionary
var unit = preload("res://unit_frame.gd").new()
var stride = preload("res://walking/stride.gd").new()
var camera := Camera3D.new()
var env := Environment.new()
var world := WorldEnvironment.new()
var sun := DirectionalLight3D.new()
var building: Node3D
var lamps := []
var probes := []
var sky_shown := -1
var outside := []
var outlook: Outlook
var rooms_seen := []
var lost := []
var bare := {}
var carried := []
var carried_at := 0
var curtains := []
var fixtures: StandardMaterial3D
var period := 1
var lit := true
var waiting := false # Lamps that are off by day until somebody touches the switch
var habitat = preload("res://habitat.gd").new()
var feel = preload("res://feel_hooks.gd").new()
var sharp = null
var press_at := Vector2.ZERO
var pointer := -2
var capture := false
var viewport := SubViewport.new()
var mirror := Camera3D.new()
var panels := []
var active_mirror := -1
var wall_aabbs: Array[AABB] = []
var rails_data := []
var last_room_pos := Vector3(INF, INF, INF)
var last_mirror_pos := Vector3(INF, INF, INF)
var last_mirror_rot := Vector3(INF, INF, INF)
var last_mirror_here := ""
var here := ""
var room_views := {}
var aim := Vector2.ZERO
var splat = preload("res://splat.gd").new()
var lean := Vector3.ZERO
var look := Vector2.ZERO
var screen: StandardMaterial3D
var glass_shader := ShaderMaterial.new()
var baked := false
var lite := false
var surfaces := []
var drape_fill := []
var frosted := {} # Obscured window glass, and how bright it is by day
var pages := []
var made := {}
var plan := Cutaway.new()
var lamp_color := Color("fff0dc") # Warm white, unless the unit names its own

func vec(a) -> Vector3:
	return Vector3(a[0],a[1],a[2])

func _ready():
	unit.load_frame()
	spec = unit.spec
	lamp_color = balanced(Color(spec.get("lamp_color","fff0dc")).srgb_to_linear()).linear_to_srgb()
	get_window().title = spec.title
	for i in unit.viewpoints.size():
		var id=unit.room_id_at(unit.viewpoints[i].pos)
		if id!="" and not room_views.has(id):room_views[id]=i
	for rail in spec.rails:
		rails_data.append({"outward":Vector3(rail.outward[0],0,rail.outward[1]),
			"at":Vector3(rail.at[0],0,rail.at[1]),"half_w":rail.width*.5})
	var args := OS.get_cmdline_user_args()
	if "--test" in args:
		test_walk()
		return
	capture = "--capture" in args
	add_child(camera)
	camera.near = 0.035
	camera.far = 810
	camera.current = true
	jump(0)
	build()
	add_child(habitat)
	habitat.setup(building,spec,unit.blocks,camera,screen)
	habitat.pose_changed.connect(func():
		look=Vector2(camera.rotation.y,camera.rotation.x)
		lean=Vector3.ZERO
		stride.reset())
	lighting()
	reflection()
	waiting=spec.get("start",{}).get("lamps","")=="off"
	set_time(1)
	if web:
		host=load("res://host_web.gd").new()
		if host.refused(lost): return
		host.attach(spec,web_action)
		habitat.prompt_changed.connect(host.prompt)
	if not capture:
		var dense=DisplayServer.screen_get_scale()
		if not web and dense>1. and get_window().mode==Window.MODE_WINDOWED:
			# The window's size is in the screen's own pixels now.
			get_window().size=Vector2i(get_window().size*dense)
			get_window().move_to_center()
		sharp=preload("res://sharp.gd").new()
		add_child(sharp)
	add_child(plan)
	plan.setup(self)
	add_child(feel)
	feel.setup(self)
	if "--interactions" in args:
		habitat.closed=false
		if not habitat.playing: habitat.act({"kind":"tv"})
		for a in habitat.items:
			if a.get("rests","")!="shut": continue
			a.on=false
			habitat.animate_leaf(a,0.)
		load("res://check.gd").run(self)
		await finish()
	elif capture:
		if "--poses" in args:
			for v in JSON.parse_string(FileAccess.get_file_as_string(args[args.find("--poses")+1])):
				spec.views.append(v)
				unit.viewpoints.append({"id":v[0],"pos":vec(v[1]),"target":vec(v[2]),"fov":v[3]})
		await shoot(args[args.find("--capture")+1],args.slice(args.find("--capture")+2))
	elif "--splat" in args:
		toggle_splat()
		for i in 12: await get_tree().process_frame
		toggle_splat()
		await finish()

func web_action(args):
	if feel.command(args):return
	match args[0]:
		"pause":
			hud_paused=args[1]
			if hud_paused:
				plan.cancel_gesture()
				for key in [KEY_W,KEY_A,KEY_S,KEY_D,KEY_LEFT,KEY_RIGHT,KEY_UP,KEY_DOWN]:
					if Input.is_key_pressed(key) or Input.is_physical_key_pressed(key):
						var release=InputEventKey.new()
						release.keycode=key
						release.physical_keycode=key
						release.pressed=false
						Input.parse_input_event(release)
			motion=Vector2.ZERO; aim=Vector2.ZERO; stick=-1; gaze=-1; pointer=-2
			stride.reset()
		"stats": host.stats(self)
		"use": habitat.use(habitat.selected)
		"map":
			# The flat sheet needs the visitor's place all the time, the cutaway only their way back.
			var solid: bool=args[1] and args.size()>2 and args[2]
			show_map=args[1] and not solid
			if host: host.reset_place()
			if solid:
				plan.lift()
				# Once, so the sheet's dot is right the moment somebody asks for the sheet.
				if host: host.place(feel.body.x,feel.body.z,look.x)
			else: plan.lower()
		"jump": jump(int(args[1]))
		"move": motion=Vector2(args[1],args[2]).limit_length()
		"look":
			look.x-=float(args[1])
			look.y=clamp(look.y-float(args[2]),-1.48,1.43)
		"aim": aim=Vector2(args[1],args[2]).limit_length()
		"period": set_time(int(args[1]))
		"curtains": habitat.closed=not habitat.closed
		"lights":
			waiting=false
			lit=not lit
			set_time(period)

func finish():
	building.queue_free()
	building=null
	for n in get_children():
		if not n.is_queued_for_deletion():n.queue_free()
	for i in 5: await get_tree().process_frame
	get_tree().quit()

func build():
	var gltf := GLTFDocument.new()
	var state := GLTFState.new()
	var err := gltf.append_from_buffer(FileAccess.get_file_as_bytes("res://%s.bin" % spec.scene.get_basename()),"res://",state,8)
	if err != OK:
		push_error(error_string(err))
		get_tree().quit(1)
		return
	building = gltf.generate_scene(state)
	dress()
	add_child(building)
	splat.structured_root = building
	add_child(splat)
	glass_shader.shader = GLAZING_SHADER
	wall_aabbs.clear()
	for w in unit.blocks.values():
		if w.kind=="wall": wall_aabbs.append(AABB(w.at-w.size*.5,w.size))
	var clear={}
	for n in building.find_children("*","MeshInstance3D",true,false):
		for c in spec.curtains:
			if n.name == c.name: curtains.append([n,c])
		n.gi_mode = GeometryInstance3D.GI_MODE_STATIC if role(n)=="interior" else GeometryInstance3D.GI_MODE_DISABLED
		for i in n.mesh.get_surface_count():
			var m = n.mesh.surface_get_material(i)
			if m.resource_name == "light": fixtures=m
			if m.resource_name == "film":
				screen=m
				screen.uv1_scale=Vector3(.85,.85,1)
			if kind(m,"class")=="frosted": frosted[m]=m.emission_energy_multiplier
			if kind(m,"class")=="glazing": n.set_surface_override_material(i,glass_shader)
			if m.resource_name == "glass" and not clear.has(m):
				clear[m]=true
				m.cull_mode=BaseMaterial3D.CULL_DISABLED
				# As imported it would write depth first, and then a pane stops the sun like a wall.
				m.transparency=BaseMaterial3D.TRANSPARENCY_ALPHA
				m.albedo_color=Color(m.albedo_color*.03,m.albedo_color.a)
				# The Compatibility renderer blends display colours, where the same share takes twice the light.
				if compat(): m.albedo_color.a=1.-pow(1.-m.albedo_color.a,1./2.2)
	dress_curtains()
	look_out()
	print("Imported ",building.get_child_count()," assemblies, curtains ",curtains.size())
	baked=spec.get("baked_daylight",false)
	lite=baked and (web or compat())
	if web:
		shade()
		return
	var gi := VoxelGI.new()
	gi.size = unit.bounds_max - unit.bounds_min
	gi.position = (unit.bounds_max + unit.bounds_min) * .5
	gi.subdiv = VoxelGI.SUBDIV_128
	add_child(gi)
	gi.bake(building)
	if gi.data:
		gi.data.energy=0.5 if baked else 0.65
		gi.data.interior=baked
		print("VoxelGI baked ",gi.data.get_data_cells().size())
	shade()

func role(n):
	return spec.groups.get(String(n.name).rstrip("0123456789"),{}).get("role","exterior")

func kind(m,key):
	return spec.materials.get(m.resource_name,{}).get(key,"")

func finish_map(name):
	for ext in [".png",".jpg"]:
		var path="res://tex/"+name+ext
		if ResourceLoader.exists(path):
			var map=load(path)
			if map==null: lost.append(name)
			return map
	return null

func dress():
	var done={}
	for n in building.find_children("*","MeshInstance3D",true,false):
		for i in n.mesh.get_surface_count():
			var m=n.mesh.surface_get_material(i)
			var name=kind(m,"map")
			if m in done or name=="": continue
			done[m]=true
			var known=spec.maps[name]
			m.albedo_texture=finish_map(name)
			if m.emission_enabled:
				m.emission_texture=m.albedo_texture
				m.emission_operator=BaseMaterial3D.EMISSION_OP_MULTIPLY
			if known.normal:
				m.normal_enabled=true
				m.normal_texture=finish_map(name+"N")
			var packed=finish_map(name+"ORM") if known.has("rough") else null
			if packed:
				m.roughness_texture=packed
				m.roughness_texture_channel=BaseMaterial3D.TEXTURE_CHANNEL_GREEN
				m.metallic_texture=packed
				m.metallic_texture_channel=BaseMaterial3D.TEXTURE_CHANNEL_BLUE
				m.ao_enabled=true
				m.ao_texture=packed
				m.ao_texture_channel=BaseMaterial3D.TEXTURE_CHANNEL_RED
			elif known.has("rough"): m.roughness*=known.rough

func dress_curtains():
	for pair in curtains:
		var name=spec.materials.get(pair[1].get("weave",""),{}).get("map","")
		if name=="": continue
		for i in pair[0].mesh.get_surface_count():
			var m=pair[0].mesh.surface_get_material(i)
			if m is BaseMaterial3D and m.albedo_texture==null: m.albedo_texture=finish_map(name)

func look_out():
	var view=spec.get("exterior",{})
	var atlas=finish_map("exterior")
	if not view.has("anchor") or atlas==null: return
	if view.illustrative:
		# A drawn view is Atum World's. Its meshes came with the home, and the picture in this pack's own size.
		var parts: Array[MeshInstance3D]=[]
		for n in building.find_children("Exterior*","MeshInstance3D",true,false): parts.append(n)
		outlook=Outlook.new()
		add_child(outlook)
		outlook.dress(parts,atlas,view)
		outlook.set_time({"air":1000. if spec.get("sun",{}).get("sky","") in ["hazy","overcast"] else 1700.})
		outside.append_array(outlook.materials)
		if view.get("drawn",false): habitat.closed=true
		return
	var sides={}
	var portals=[]
	for one in view.get("sides",[]):
		sides[one.mark]=one
		var d=one.portal
		portals.append(Vector4(d[0],d[1],d[2],d[3]))
	var none=Vector4(0,0,1,-1)
	var enc=1. if compat() else 0.
	for n in building.find_children("Exterior*","MeshInstance3D",true,false):
		var name=n.mesh.surface_get_material(0).resource_name
		var other=sides.get(name.right(1),{})
		if name.begins_with("exterior.shade"):
			n.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_SHADOWS_ONLY
			continue
		n.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		var s=ShaderMaterial.new()
		s.resource_name=name
		if name.begins_with("exterior.far"):
			s.shader=PANO_SHADER
			s.render_priority=-100
			n.extra_cull_margin=60
			s.set_shader_parameter("anchor",vec(other.get("anchor",view.anchor)))
			s.set_shader_parameter("follow",1.-view.radius/other.get("distance",view.distance))
			var towers=[]
			for t in (view.towers if other.is_empty() else other.get("towers",[])): towers.append(Vector4(t[0],t[1],t[2],t[3]))
			while towers.size()<6: towers.append(Vector4(999,999,999,999))
			s.set_shader_parameter("towers",towers)
			s.set_shader_parameter("heading",float(other.get("heading",0)))
		else:
			s.shader=FLANK_SHADER
			s.set_shader_parameter("plain",1. if name=="exterior.plain" else 0.)
		var seen=portals.duplicate() if other.is_empty() else [Vector4(other.portal[0],other.portal[1],other.portal[2],other.portal[3])]
		while seen.size()<4: seen.append(none)
		s.set_shader_parameter("portals",seen)
		s.set_shader_parameter("side",0. if other.is_empty() else 1.)
		s.set_shader_parameter("atlas",atlas)
		s.set_shader_parameter("encoded",enc)
		n.set_surface_override_material(0,s)
		outside.append(s)
	if view.get("drawn",false): habitat.closed=true

func compat() -> bool:
	return RenderingServer.get_current_rendering_method()=="gl_compatibility"

func room_probe(at: Vector3) -> int:
	var best=-1
	var away=INF
	for i in rooms_seen.size():
		var r=rooms_seen[i]
		var d=((at-r.pos_v).abs()-r.half_v).max(Vector3.ZERO).length_squared()
		if d<away:
			away=d
			best=i
	return best

func open_pages():
	var known=spec.get("lightmap",{})
	if known.is_empty(): return
	var light=finish_map("light0")
	if light==null: return
	for tier in known.tiers.values():
		if int(tier.size)!=light.get_width(): continue
		for k in tier.scales.size():
			var page={"light":finish_map("light%d" % k),"tint":finish_map("tint%d" % k),"scale":vec(tier.scales[k])}
			if page.light==null or page.tint==null: return
			pages.append(page)

func shade():
	if not baked: return
	open_pages()
	if lite:
		for r in spec.probes:
			if not r.has("atlas"): break
			var map=finish_map(r.atlas)
			if map==null: break
			rooms_seen.append(r.merged({"map":map,"n":64 if map.get_width()<600 else 128,
				"pos_v":vec(r.pos),"half_v":vec(r.size)*.5}))
	var loose={}
	for a in spec.interactions:
		if a.kind=="move": loose[a.node]=true
	for n in building.find_children("*","MeshInstance3D",true,false):
		var r=role(n)
		if r=="exterior" and String(n.name).begins_with("Exterior"): continue
		if r=="curtain":
			n.layers=1|4
			continue
		var inside=r in ["interior","part","landing"]
		for i in n.mesh.get_surface_count():
			var m=n.mesh.surface_get_material(i)
			if not m is BaseMaterial3D or m.transparency==BaseMaterial3D.TRANSPARENCY_ALPHA or m.emission_enabled: continue
			if inside and not n.mesh.surface_get_format(i)&Mesh.ARRAY_FORMAT_TEX_UV2: continue
			if m.resource_name=="mirror" or kind(m,"class")=="glazing": continue
			n.set_surface_override_material(i,shaded(m,inside,home(n),loose.has(String(n.name)),page_of(n) if inside else -1))
	for node_name in loose:
		var n=building.find_child(node_name,true,false)
		if n: carried.append([n,home(n),n.position])
	if lite: outline()
	print("Radiosity surfaces ",surfaces.size()," reflection boxes ",rooms_seen.size()," light pages ",pages.size())

func outline():
	# The sun's shadow needs shapes, not finishes. Cast as drawn, every finish of every room costs a call
	# in each cascade. What a finger points at has the same shape, so the fixed rooms cast it as one mesh,
	# and whatever moves or can be hidden as one each. The sun comes through glass.
	var known=spec.get("measure",{}).get("surfaces",{})
	if known.is_empty(): return
	var file=FileAccess.open("res://"+known.file,FileAccess.READ)
	var apart=spec.get("loose",[]).map(func(item): return item.node)
	var shapes={}
	for c in known.chunks:
		var n=building.find_child(c.node,false,false)
		if n==null: continue
		n.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		if c.glass: continue
		var carrier=building if role(n)=="interior" and not c.node in apart else n
		file.seek(int(c.first)*12)
		var corners=shapes.get(carrier,PackedVector3Array())
		corners.append_array(file.get_buffer(int(c.count)*12).to_vector3_array())
		shapes[carrier]=corners
	var plain=StandardMaterial3D.new()
	plain.resource_name="shadow"
	for carrier in shapes:
		# These triangles face either way, and a shadow drops the backs whatever the material says. Read
		# from its end, the list holds the same triangles turned round.
		var turned=shapes[carrier].duplicate()
		turned.reverse()
		shapes[carrier].append_array(turned)
		var arrays=[]
		arrays.resize(Mesh.ARRAY_MAX)
		arrays[Mesh.ARRAY_VERTEX]=shapes[carrier]
		var shape=MeshInstance3D.new()
		shape.name="Shadow"
		shape.mesh=ArrayMesh.new()
		shape.mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES,arrays)
		shape.mesh.surface_set_material(0,plain)
		shape.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_SHADOWS_ONLY
		shape.gi_mode=GeometryInstance3D.GI_MODE_DISABLED
		carrier.add_child(shape)

func page_of(n):
	if pages.is_empty(): return -1
	return int(spec.lightmap.pages.get(String(n.name).rstrip("0123456789"),0))

func home(n):
	if rooms_seen.is_empty(): return -1
	var group=String(n.name).rstrip("0123456789")
	group=spec.groups.get(group,{}).get("batch",group)
	for i in rooms_seen.size():
		if rooms_seen[i].get("group","")==group: return i
	if role(n)=="interior":
		bare[group]=true
		return -1
	return room_probe(n.transform*n.get_aabb().get_center())

func reflections() -> Dictionary:
	var used={}
	for s in surfaces:
		if s.get_shader_parameter("probed")==1.:
			var name=s.get_shader_parameter("probe_map").resource_path.get_file().get_basename()
			used[name]=used.get(name,0)+1
	return {boxes=used,without=bare.keys(),mirrors=panels.size(),live=active_mirror,lost=lost.size()}

func shaded(m,inside,room,loose=false,page=-1):
	var key=[m,inside,room,loose,page]
	if key in made: return made[key]
	var s=ShaderMaterial.new()
	s.shader=SURFACE_SHADER
	s.resource_name=m.resource_name
	s.set_shader_parameter("tint",m.albedo_color)
	if m.albedo_texture: s.set_shader_parameter("albedo_map",m.albedo_texture)
	if m.normal_enabled: s.set_shader_parameter("normal_map",m.normal_texture)
	if m.roughness_texture: s.set_shader_parameter("orm_map",m.roughness_texture)
	s.set_shader_parameter("rough",m.roughness)
	s.set_shader_parameter("metal",m.metallic)
	s.set_shader_parameter("fuzz",.9 if kind(m,"family")=="fabric" else 0.)
	s.set_shader_parameter("outdoor",0. if inside else 1.)
	s.set_shader_parameter("sheltered",1. if lite else 0.)
	s.set_shader_parameter("skylit",1. if lite and inside and room<0 and not rooms_seen.is_empty() else 0.)
	s.set_shader_parameter("pooled",1. if lite else 0.)
	s.set_shader_parameter("fill",FILL if lite else 0.)
	if page>=0:
		s.set_shader_parameter("atlas",1.)
		s.set_shader_parameter("light_map",pages[page].light)
		s.set_shader_parameter("tint_map",pages[page].tint)
		s.set_shader_parameter("light_scale",pages[page].scale)
	if room>=0:
		var r=rooms_seen[room]
		s.set_shader_parameter("probed",1.)
		s.set_shader_parameter("probe_n",float(r.n))
		var boxes=[r]
		for i in r.get("beside",[]): boxes.append(rooms_seen[int(i)])
		var low=PackedVector3Array()
		var high=PackedVector3Array()
		var eye=PackedVector3Array()
		var scales=PackedVector2Array()
		for k in 4:
			var b=boxes[mini(k,boxes.size()-1)]
			low.append(b.pos_v-b.half_v)
			high.append(b.pos_v+b.half_v)
			eye.append(vec(b.capture))
			var scale=b["scale%d" % b.n]
			scales.append(Vector2(scale[0],scale[1]))
			if k<boxes.size(): s.set_shader_parameter("probe_map%s" % (str(k) if k else ""),b.map)
		s.set_shader_parameter("probe_count",boxes.size())
		s.set_shader_parameter("probe_min",low)
		s.set_shader_parameter("probe_max",high)
		s.set_shader_parameter("probe_at",eye)
		s.set_shader_parameter("probe_scale",scales)
		s.set_shader_parameter("loose",1. if loose else 0.)
	made[key]=s
	surfaces.append(s)
	light_surface(s)
	return s

func track_carried():
	if carried.is_empty() or rooms_seen.is_empty(): return
	carried_at=(carried_at+1)%carried.size()
	var item=carried[carried_at]
	if item[0].position.is_equal_approx(item[2]): return
	item[2]=item[0].position
	var room=home(item[0])
	if room==item[1]: return
	item[1]=room
	for i in item[0].mesh.get_surface_count():
		var was=item[0].get_surface_override_material(i)
		if was is ShaderMaterial and was.shader==SURFACE_SHADER:
			item[0].set_surface_override_material(i,shaded(item[0].mesh.surface_get_material(i),true,room,true,page_of(item[0])))

func light_surface(s):
	var sky=sky_strength(period)
	var lamp=lamp_strength()
	s.set_shader_parameter("sky_light",Vector3(sky.r,sky.g,sky.b))
	s.set_shader_parameter("lamp_light",Vector3(lamp.r,lamp.g,lamp.b))

# The white balance and exposure of the listing's own photos (foundation/tools/look.py).
func balanced(c: Color) -> Color:
	var w=sqrt(float(spec.get("look",{}).get("warmth",1.)))
	return Color(c.r*w,c.g,c.b/w)

func expose():
	# A home photographed by daylight alone. The camera opens up for it, as the photographer's did.
	var alone=spec.get("start",{}).get("lamps","")=="off" and period!=3 and not lit
	env.tonemap_exposure=(1.12 if baked else .857)*(DAYLIGHT if alone else 1.)*float(spec.get("look",{}).get("exposure",1.))

func sky_strength(t):
	return balanced(Color(["dfe9f7","e6eef8","ffd9b8","5d74ad"][t]).srgb_to_linear()*[1.5,1.8,1.3,.04][t])

func lamp_strength():
	return lamp_color.srgb_to_linear()*(LAMP if lit else 0.)

func lighting():
	env.background_mode=Environment.BG_SKY
	env.sky=Sky.new()
	env.sky.sky_material=ShaderMaterial.new()
	env.sky.sky_material.shader=SKY_SHADER
	env.ambient_light_source=Environment.AMBIENT_SOURCE_COLOR
	env.ambient_light_sky_contribution=.26
	env.tonemap_mode=Environment.TONE_MAPPER_ACES
	env.tonemap_exposure=.857
	env.tonemap_white=5.0
	# Compatibility draws it as a dotted line round every edge, and no visitor sees that: the web has none.
	env.ssao_enabled=not web and not compat()
	env.ssao_radius=.61
	env.ssao_intensity=2.92
	env.ssil_enabled=not web and not compat()
	env.ssil_intensity=.89
	env.ssr_enabled=not web and not compat()
	env.glow_enabled=true
	env.glow_intensity=.099
	env.fog_enabled=true
	env.fog_density=.0013 if web else .00239
	env.fog_sky_affect=.23
	if baked:
		env.tonemap_mode=Environment.TONE_MAPPER_AGX
		env.tonemap_exposure=1.12
		env.tonemap_white=6.
		env.ssao_intensity=1.8
		env.ssil_intensity=.45
		env.glow_intensity=.22
		env.glow_bloom=.035
		env.glow_hdr_threshold=1.15
		env.fog_aerial_perspective=.5
		env.fog_sky_affect=.36
		env.adjustment_enabled=true
		env.adjustment_contrast=1.06
		env.adjustment_saturation=1.04
		if not web:
			get_viewport().msaa_3d=Viewport.MSAA_4X
			get_viewport().use_debanding=true
			get_viewport().positional_shadow_atlas_size=4096
			RenderingServer.positional_soft_shadow_filter_set_quality(RenderingServer.SHADOW_QUALITY_SOFT_HIGH)
	world.environment=env
	add_child(world)
	sun.shadow_enabled=true
	# Only the home itself takes this shadow. Cascades beyond it would draw every room again.
	var across=(unit.bounds_max-unit.bounds_min).length()+2.
	sun.directional_shadow_mode=DirectionalLight3D.SHADOW_PARALLEL_2_SPLITS
	sun.directional_shadow_max_distance=across
	sun.directional_shadow_split_1=clampf(9.5/across,.2,.7)
	sun.directional_shadow_fade_start=1.
	# On the desktop a wider edge reaches past the ceiling slab and draws a bright band along the wall.
	sun.shadow_blur=2. if compat() else 1.
	sun.directional_shadow_blend_splits=true
	add_child(sun)
	for p in spec.spots:
		if lite: break
		var l=SpotLight3D.new()
		l.position=vec(p)
		l.rotation.x=-PI/2
		l.light_color=Color("ffe4c8")
		l.spot_range=4.25
		l.spot_angle=65
		l.spot_angle_attenuation=.83
		l.shadow_enabled=not web
		l.light_specular=.235
		l.light_size=.063
		if baked:
			l.position.y-=.03
			l.spot_range=6.
			l.spot_angle=62
			l.spot_angle_attenuation=1.
			l.spot_attenuation=2.
			l.light_bake_mode=Light3D.BAKE_DISABLED
			# The bake mode alone does not keep it out of the voxels, and the bake holds its bounces already.
			l.light_indirect_energy=0.
			l.light_specular=.5
			l.light_color=lamp_color
		add_child(l)
		lamps.append([l,LAMP if baked else 1.19,false])
	if baked:
		for c in spec.curtains:
			var facing=Vector3(0,0,c.inward) if c.axis=="x" else Vector3(-c.inward,0,0)
			if drape_fill.any(func(d): return d[1]==facing): continue
			for side in [1.,-1.]:
				var l=DirectionalLight3D.new()
				l.light_cull_mask=4
				l.light_specular=0.
				l.light_bake_mode=Light3D.BAKE_DISABLED
				# Neither the mask nor the bake mode keeps it out of the voxels, where it shone through every wall.
				l.light_indirect_energy=0.
				add_child(l)
				l.look_at(l.position-facing*side-Vector3(0,.35,0))
				drape_fill.append([l,facing,side])
	else:
		for p in spec.daylight: fill(vec(p),Color("d8edff"),.46,4.85,true)
	for r in spec.probes:
		var p=vec(r.pos)
		if not baked: fill(Vector3(p.x,spec.ceiling_height-.55,p.z),Color("ffe8d0"),.40,3.08)
		if web or lite: continue
		var probe=ReflectionProbe.new()
		probe.position=p
		probe.size=vec(r.size)
		probe.box_projection=true
		probe.enable_shadows=true
		probe.intensity=.79
		if baked: probe.ambient_mode=ReflectionProbe.AMBIENT_DISABLED
		add_child(probe)
		probes.append(probe)

func fill(at,c,e,r,day=false):
	var l=OmniLight3D.new()
	l.position=at
	l.light_color=c
	l.omni_range=r
	l.omni_attenuation=1.14
	l.light_specular=0.0
	l.light_size=.157
	add_child(l)
	lamps.append([l,e,day])

func set_time(t):
	period=t
	if waiting: lit=t==3
	expose()
	var sky_file=[0,1,2,0][t]
	if sky_file!=sky_shown:
		sky_shown=sky_file
		var img=Image.new()
		img.load_webp_from_buffer(FileAccess.get_file_as_bytes("res://"+spec.skies[sky_file]))
		img.generate_mipmaps()
		env.sky.sky_material.set_shader_parameter("panorama",ImageTexture.create_from_image(img))
	var grade=[Vector3(1.75,1.9,2.1),Vector3(2.35,2.35,2.3),Vector3(1.9,1.36,1.02),Vector3(.018,.026,.05)][t]
	var haze=[Vector3(.62,.72,.86),Vector3(.86,.93,1.),Vector3(1.,.64,.44),Vector3(.006,.01,.022)][t]
	var veil=[.2,.08,.2,.2][t]
	var is_night=float(t==3)
	for s in outside:
		s.set_shader_parameter("grade",grade)
		s.set_shader_parameter("haze",haze)
		s.set_shader_parameter("veil",veil)
		s.set_shader_parameter("night",is_night)
	env.background_energy_multiplier=[1.25,1.82,1.18,.042][t]
	env.sky.sky_material.set_shader_parameter("again",pow(env.background_energy_multiplier,1./2.4-1.) if compat() and t==3 else 1.)
	if not outside.is_empty():
		env.sky.sky_material.set_shader_parameter("air",(haze/env.background_energy_multiplier)*2.)
		env.sky.sky_material.set_shader_parameter("thick",[.8,.92,.4,.3][t])
	env.ambient_light_color=Color(["f4f6ff","fff8f1","ffdfcc","7f91be"][t])
	env.ambient_light_energy=[.38,.402,.326,.288][t]
	env.fog_light_color=Color(["d0dbea","ccdcee","f8c194","233453"][t])
	sun.rotation_degrees=Vector3([-24,-42,-18,-39][t],[156,196,168,180][t],0)
	var known=spec.get("sun",{})
	if known.has("north_deg"):
		# Where the sun stands over Vietnam, clockwise from north, on a plan whose top is -Z.
		sun.rotation_degrees.y=180.-([105.,160.,255.,140.][t]+float(known.north_deg))
	for s in outside: s.set_shader_parameter("sunward",sun.global_basis.z)
	sun.light_color=Color(["fff7eb","fff5e0","ffad5c","7398d4"][t])
	# In hazy air the light is as strong but comes from everywhere, and the patches are faint. Under
	# a closed sky there are none by day, and the moon stays as faint.
	sun.light_energy=[1.19,1.45,1.78,.166][t]*{"hazy":.22,"overcast":.22 if t==3 else .0}.get(known.get("sky",""),1.)
	sun.light_specular=.49 if t==2 else .71
	glass_shader.set_shader_parameter("night",is_night)
	for m in frosted: m.emission_energy_multiplier=frosted[m]*[.85,1.,.7,.02][t]
	for l in lamps:l[0].light_energy=l[1]*([.89,1,.57,.023][t] if l[2] else float(lit))
	if baked:
		env.ambient_light_energy=0.
		var sky=sky_strength(t)
		var lamp=lamp_strength()
		var sky_v=Vector3(sky.r,sky.g,sky.b)
		var lamp_v=Vector3(lamp.r,lamp.g,lamp.b)
		for s in surfaces:
			s.set_shader_parameter("sky_light",sky_v)
			s.set_shader_parameter("lamp_light",lamp_v)
		glass_shader.set_shader_parameter("sky_light",sky_v)
		# So strong that a drape in the room's light shows about the colour that its finish states.
		# On the side of the room daylight has met walls and floor first, and lost some of its blue.
		var inside=Color(sky.r*1.06,sky.g,sky.b*.92)
		for d in drape_fill:
			d[0].light_color=sky*(.7 if lite else 1.) if d[2]<0 else inside*.44+lamp*.3 if lite else inside*.78+lamp*.08
			d[0].light_energy=.55
		if lite:
			var soft=inside*.14+lamp*.11
			var soft_v=Vector3(soft.r,soft.g,soft.b)
			for cloth in habitat.panels: cloth.set_shader_parameter("around",soft_v)
		var behind=sky*.75+lamp*(.07 if lite else .02)
		var behind_v=Vector3(behind.r,behind.g,behind.b)
		for cloth in habitat.thin: cloth.set_shader_parameter("around",behind_v)
	if fixtures: fixtures.emission_energy_multiplier=1.45 if lit else 0
	# A live probe looks again when it has moved, and into an open home it would see the paper.
	if plan.up: plan.relight()
	else: aim_probes()

func aim_probes():
	for p in probes: p.position.y=spec.ceiling_height*.5+.001*period

func reflection():
	if spec.mirrors.is_empty():
		viewport.free()
		mirror.free()
		return
	add_child(viewport)
	viewport.add_child(mirror)
	mirror.cull_mask=1
	viewport.render_target_update_mode=SubViewport.UPDATE_DISABLED
	var tex=viewport.get_texture()
	for info in spec.mirrors:
		var h: float=info.get("height",.917)
		var p:=vec(info.pos)
		var yaw:=deg_to_rad(info.yaw)
		var panel=MeshInstance3D.new()
		panel.layers=2
		panel.mesh=QuadMesh.new()
		panel.mesh.size=Vector2(info.width,h)
		panel.rotation.y=yaw
		panel.position=p
		panel.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		panel.gi_mode=GeometryInstance3D.GI_MODE_DISABLED
		var mat=ShaderMaterial.new()
		mat.shader=MIRROR_SHADER
		mat.set_shader_parameter("reflection",tex)
		mat.set_shader_parameter("oval",1. if info.get("oval",false) else 0.)
		panel.material_override=mat
		building.add_child(panel)
		var span=info.width*.5*.98
		var sight_pts: Array[Vector3]=[]
		for along in [-1.,-.5,0.,.5,1.]: sight_pts.append(p+Vector3(along*span,0,.03).rotated(Vector3.UP,yaw))
		var half=Vector3(info.width*.5,0,0).rotated(Vector3.UP,yaw)
		var tall=Vector3(0,h*.5,0)
		var frustum_pts: Array[Vector3]=[p,p+half+tall,p-half+tall,p+half-tall,p-half-tall]
		var k=min(1000.,(640. if web else 1024.)/max(info.width,h))
		panels.append({"info":info,"mat":mat,"pos":p,"yaw":yaw,"height":h,"room":info.get("room",""),
			"sight_pts":sight_pts,"frustum_pts":frustum_pts,
			"vp_size":Vector2i(maxi(16,roundi(info.width*k)),maxi(16,roundi(h*k)))})

func walled(from: Vector3, to: Vector3) -> bool:
	var a=Vector3(from.x,1.,from.z)
	var b=Vector3(to.x,1.,to.z)
	for box in wall_aabbs:
		if box.intersects_segment(a,b)!=null: return true
	return false

func facing_mirror() -> int:
	var best=-1
	var score=INF
	var cp:=camera.position
	for i in panels.size():
		var m=panels[i]
		var q=(cp-m.pos).rotated(Vector3.UP,-m.yaw)
		if q.z<=.08 or q.z>=9. or absf(q.x)>=4.: continue
		var visible=false
		for c in m.frustum_pts:
			if camera.is_position_in_frustum(c): visible=true; break
		if not visible: continue
		var clear=false
		for pt in m.sight_pts:
			if not walled(cp,pt): clear=true; break
		if not clear: continue
		var s=q.length()+(0. if m.room==here else 2.5)
		if s<score: score=s; best=i
	return best

func reflect_view():
	if panels.is_empty(): return
	var cp:=camera.position
	var cr:=camera.rotation
	if cp.is_equal_approx(last_mirror_pos) and cr.is_equal_approx(last_mirror_rot) and here==last_mirror_here:
		viewport.render_target_update_mode=SubViewport.UPDATE_ONCE if active_mirror>=0 else SubViewport.UPDATE_DISABLED
		return
	last_mirror_pos=cp; last_mirror_rot=cr; last_mirror_here=here
	var best=facing_mirror()
	if best!=active_mirror:
		if active_mirror>=0: panels[active_mirror].mat.set_shader_parameter("live",0.)
		active_mirror=best
		if best>=0:
			viewport.size=panels[best].vp_size
			panels[best].mat.set_shader_parameter("live",1.)
	if best<0:
		viewport.render_target_update_mode=SubViewport.UPDATE_DISABLED
		return
	var m=panels[best]
	var q=(cp-m.pos).rotated(Vector3.UP,-m.yaw)
	mirror.rotation.y=m.yaw+PI
	mirror.position=m.pos+Vector3(q.x,q.y,-q.z).rotated(Vector3.UP,m.yaw)
	mirror.set_frustum(m.height,Vector2(q.x,-q.y),q.z+.006,camera.far)
	viewport.render_target_update_mode=SubViewport.UPDATE_ONCE

func track_room():
	var cp:=camera.position
	if cp.distance_squared_to(last_room_pos)<1e-6: return
	last_room_pos=cp
	var id=unit.room_id_at(cp)
	if id==here or id=="": return
	here=id
	if room_views.has(id) and unit.room_id_at(unit.viewpoints[view_index].pos)!=id:
		view_index=room_views[id]

func rail_lean() -> Vector3:
	if rails_data.is_empty() or look.y>=-.18: return Vector3.ZERO
	var cp:=camera.position
	for rail in rails_data:
		var outwards: Vector3=rail.outward
		var offset=rail.at-cp
		var dist=offset.dot(outwards)
		if dist>0 and dist<.65 and absf(offset.cross(outwards).y)<rail.half_w:
			return outwards*.21*(1-smoothstep(.27,.65,dist))*smoothstep(.18,.68,-look.y)
	return Vector3.ZERO

func jump(i):
	plan.stand()
	habitat.leave()
	if i<0 or i>=unit.viewpoints.size(): return
	view_index=i
	var v=unit.viewpoints[i]
	here=unit.room_id_at(v.pos)
	last_room_pos=Vector3(INF,INF,INF)
	lean=Vector3.ZERO
	camera.position=v.pos
	if not capture: camera.position.y=unit.floor_height_at(v.pos)+1.57
	camera.look_at(v.target)
	camera.fov=v.fov if capture else (80 if web else 69)
	look=Vector2(camera.rotation.y,camera.rotation.x)
	if capture: camera.position+=rail_lean()
	stride.reset()
	plan.land()

func shoot(path,only):
	DirAccess.make_dir_recursive_absolute(path)
	for i in spec.views.size():
		for t in 4:
			var id=spec.views[i][0]+["_morning","","_sunset","_night"][t]
			if not id in only and (only.size()>0 or t==0 or (t>1 and i>0)): continue
			jump(i); set_time(t)
			for j in (26 if i==0 or i==1 else 6): await RenderingServer.frame_post_draw
			var img=get_viewport().get_texture().get_image()
			if img.save_png(path+"/"+id+".png")!=OK: get_tree().quit(2); return
			print("CAPTURE ",id," ",img.get_size())
	for id in only:
		# cutaway, cutaway_top or cutaway_at35, a share of the way up in per cent, each with a time of day.
		var words=String(id).split("_")
		if words[0]!="cutaway": continue
		jump(0); set_time(maxi(0,["morning","","sunset","night"].find(words[-1])) if words[-1] in ["morning","sunset","night"] else 1)
		var part=words[1] if words.size()>1 else ""
		plan.show_still(int(part.trim_prefix("at"))*.01 if part.begins_with("at") else 1.,part=="top")
		for j in 26: await RenderingServer.frame_post_draw
		var img=get_viewport().get_texture().get_image()
		if img.save_png(path+"/"+id+".png")!=OK: get_tree().quit(2); return
		print("CAPTURE ",id," ",img.get_size())
		plan.show_still(0.)
	for i in panels.size():
		var id="mirror_%d" % i
		if not id in only: continue
		var m=panels[i]
		var out=Vector3(0,0,1).rotated(Vector3.UP,m.yaw)
		var eye=m.pos+out*.6
		for d in [1.4,1.2,1.,.8,.6]:
			eye=m.pos+out*d+out.cross(Vector3.UP)*.25*d
			if unit.room_id_at(eye)==m.info.get("room",unit.room_id_at(eye)): break
		jump(0); set_time(1)
		camera.position=Vector3(eye.x,unit.floor_height_at(eye)+1.5,eye.z)
		camera.look_at(m.pos)
		camera.fov=70
		here=unit.room_id_at(camera.position)
		for j in 6: await RenderingServer.frame_post_draw
		var img=get_viewport().get_texture().get_image()
		if img.save_png(path+"/"+id+".png")!=OK: get_tree().quit(2); return
		print("MIRROR ",id," ",m.room," live ",active_mirror)
	await finish()

func _process(dt):
	if not building: return
	if not capture:
		plan.stand()
		track_room()
	if web:
		if period!=last_period or lit!=last_lit or habitat.closed!=last_closed or view_index!=last_view:
			last_period=period; last_lit=lit; last_closed=habitat.closed; last_view=view_index
			host.sync(period,lit,habitat.closed,view_index)
		if hud_paused:
			plan.frame(0.)
			return
	if not plan.up:
		reflect_view()
		# A prop put back on lift may need its old room's reflection again. Only
		# record its new position when the original shaders can be reassigned.
		track_carried()
	if screen and habitat.playing:
		screen.uv1_offset=Vector3(.075+.072*sin(Time.get_ticks_msec()*.00019),.072,0)
	if capture: return
	sharp.frame(dt)
	if feel.step(dt):
		plan.frame(dt)
		return
	habitat.tick(dt,not splat.showing_splat)
	var yaw_input = int(Input.is_physical_key_pressed(KEY_LEFT)) - int(Input.is_physical_key_pressed(KEY_RIGHT))
	var pitch_input = int(Input.is_physical_key_pressed(KEY_UP)) - int(Input.is_physical_key_pressed(KEY_DOWN))
	look.x += (yaw_input - aim.x) * 1.85 * dt
	look.y = clamp(look.y + (pitch_input - aim.y) * 1.25 * dt, -1.48, 1.43)
	var f=int(Input.is_key_pressed(KEY_W))-int(Input.is_key_pressed(KEY_S))
	var r=int(Input.is_key_pressed(KEY_D))-int(Input.is_key_pressed(KEY_A))
	if habitat.seated!=null:
		camera.rotation=Vector3(look.y,look.x,0)
		if host and show_map: host.place(camera.position.x,camera.position.z,look.x)
		return
	var change=stride.move(look.x,f-motion.y,r+motion.x,1.78,min(dt,.066))
	camera.position-=lean
	var prev=camera.position
	for delta in [Vector3(change.x,0,0),Vector3(0,0,change.z)]:
		if splat.showing_splat or not unit.blocked(camera.position+delta,.184): camera.position+=delta
	stride.moved(camera.position-prev,max(.001,dt))
	if not splat.showing_splat: camera.position.y=unit.floor_height_at(camera.position)+1.57
	lean=Vector3.ZERO if splat.showing_splat else rail_lean()
	camera.position+=lean
	camera.rotation=Vector3(look.y,look.x,0)
	if host and show_map: host.place(camera.position.x,camera.position.z,look.x)

func _notification(what):
	if what == NOTIFICATION_APPLICATION_FOCUS_OUT:
		motion=Vector2.ZERO; aim=Vector2.ZERO; gaze=-1; stick=-1
		if is_instance_valid(plan): plan.cancel_gesture()

func _unhandled_input(e):
	if hud_paused or capture or not building or splat.showing_splat or feel.pointer(e): return
	if e is InputEventMouseButton and e.button_index!=MOUSE_BUTTON_LEFT: return
	if e is InputEventMouseButton or e is InputEventScreenTouch:
		var id=e.index if e is InputEventScreenTouch else -1
		if e.pressed: press_at=e.position; pointer=id
		elif pointer==id:
			pointer=-2
			if press_at.distance_to(e.position)<10:
				var target=habitat.pick(e.position)
				if target!=null and habitat.seated==null and habitat.held==null: habitat.use(target)

func _input(e):
	if hud_paused or capture or not building or feel.input(e) or plan.input(e): return
	if e is InputEventScreenTouch:
		if e.pressed:
			if e.position.x < get_viewport().get_visible_rect().size.x * .42 and stick == -1:
				stick=e.index; anchor=e.position
			elif gaze == -1: gaze=e.index
		else:
			if e.index == stick: motion=Vector2.ZERO; stick=-1
			if e.index == gaze: gaze=-1
	if e is InputEventScreenDrag:
		if e.index == stick: motion=((e.position-anchor)/85.).limit_length()
		elif e.index == gaze:
			var w=get_viewport().get_visible_rect().size.x
			look.x-=e.relative.x*1.85/w
			look.y=clamp(look.y-e.relative.y*1.85/w,-1.48,1.43)
	if e is InputEventMouseMotion and e.button_mask&MOUSE_BUTTON_MASK_LEFT and stick==-1 and gaze==-1:
		look.x-=e.relative.x*.004
		look.y=clamp(look.y-e.relative.y*.004,-1.48,1.43)
	if e is InputEventKey and e.pressed and not e.echo:
		match e.keycode:
			KEY_F:
				if not splat.showing_splat: habitat.use(habitat.selected)
			KEY_E: waiting=false; lit=not lit; set_time(period)
			KEY_L: set_time((period+1)%4)
			KEY_C: habitat.closed=not habitat.closed
			KEY_M:
				# On the web the page has this key, because it shows the sheet as well.
				if not web: plan.toggle()
			KEY_TAB:
				if not web: toggle_splat()
			_:
				if e.keycode>=KEY_1 and e.keycode<=KEY_9: jump(e.keycode-KEY_1)

func toggle_splat():
	plan.cut_short()
	habitat.leave()
	var base=OS.get_environment("MIRASA_SPLAT_DIR")
	if not spec.get("splat") or base=="": return
	base=base.path_join("")
	if not splat.splat_loaded:
		if not FileAccess.file_exists(base+"splat_viewpoints.json"): return
		if not splat.load_splat(base+"out/"+spec.splat+".compressed.ply"): return
		var compositor=Compositor.new()
		compositor.compositor_effects=[load("res://addons/gdgs/runtime/compositor/gaussian_compositor_effect.gd").new()]
		world.compositor=compositor
	splat.set_mode_splat(not splat.showing_splat)
	for l in lamps: l[0].visible=not splat.showing_splat
	if splat.showing_splat:
		lean=Vector3.ZERO
		var v=JSON.parse_string(FileAccess.get_file_as_string(base+"splat_viewpoints.json")).viewpoints[0]
		camera.position=vec(v.pos)
		camera.look_at(vec(v.look_at))
		look=Vector2(camera.rotation.y,camera.rotation.x)
	else: jump(0)

func test_walk():
	var step=stride.move(0,1,0,1.78,.016)
	assert(step.z<0 and step.z>-.029)
	stride.moved(Vector3.ZERO,.016)
	assert(stride.velocity==Vector3.ZERO)
	var start=unit.viewpoints[0].pos
	var queue=[Vector2i(roundi(start.x*20),roundi(start.z*20))]
	var seen={}
	var visited={}
	var errors=[]
	while queue.size():
		var q=queue.pop_back()
		if q in seen: continue
		var p=Vector3(q.x*.05,1.57,q.y*.05)
		seen[q]=not unit.blocked(p,.184)
		if not seen[q]: continue
		visited[unit.room_id_at(p)]=true
		for d in [Vector2i.LEFT,Vector2i.RIGHT,Vector2i.UP,Vector2i.DOWN]: queue.append(q+d)
	for r in spec.rooms:
		if not r.id in visited: errors.append(r.id)
	for v in unit.viewpoints:
		if unit.blocked(v.pos,.184): errors.append(v.id)
	for b in spec.colliders:
		if not unit.blocked(vec(b.at),.184): errors.append(b.id)
	for op in unit.openings:
		if op.kind not in ["arch","door"] or op.get("to_room","exterior")=="exterior" or not op.get("passage",true): continue
		var p=Vector3(op.center,0,op.wall_coord) if op.wall_axis=="z" else Vector3(op.wall_coord,0,op.center)
		if unit.blocked(p,.184): errors.append(op.id)
	for path in spec.walks:
		var route=[]
		for i in range(1,path.size()):
			var a=Vector3(path[i-1][0],0,path[i-1][1])
			var b=Vector3(path[i][0],0,path[i][1])
			var steps=ceili(a.distance_to(b)*40)
			for j in range(steps+1):
				var p=a.lerp(b,float(j)/steps)
				var id=unit.room_id_at(p)
				if route.is_empty() or route.back()!=id: route.append(id)
				if unit.blocked(p,.184): errors.append(p); break
				camera.position=p
				track_room()
				if room_views.has(id) and unit.room_id_at(unit.viewpoints[view_index].pos)!=id:
					errors.append("track "+id)
		print("WALK ",route)
	print("Room views ",room_views)
	print("Rooms ",visited," failures ",errors)
	for n in [viewport,mirror,camera,world,sun,splat,habitat,feel.audio,feel.measure,feel,plan]: n.free()
	get_tree().quit(0 if errors.is_empty() else 1)

class Cutaway extends Node3D:
	# The map as a model of the home: the camera leaves the visitor's eyes, the home opens above its doors, and
	# a tap on a room goes back down into it. The visitor stays where they stand. Every frame tour.gd moves them as
	# ever, and only then this puts the camera between their eyes and its own place. So nothing else knows of it.
	#
	# While it is down it costs nothing and changes nothing. Its shaders are the ones of the rooms with a few lines
	# more, made when it first goes up, and the rooms get their own back when it has come down.
	const FOV := 26.
	const LOW := .733 # 42 degrees, a model on a table
	const HIGH := 1.5 # 86 degrees, a plan
	const REST := .96
	const TURN := .42 # How far the model is turned away from the sheet
	const UP := 1.8
	const DOWN := 1.5
	const QUICK := .55 # Down, for somebody who already walks
	const NARROWEST := 3.4 # Metres of a room from the top of the picture to its bottom
	const ROOM := Vector2(.9,.84) # The share of the picture that the home may fill
	const BODY := .184
	const HEAD := """
global uniform vec4 plan_cut;
global uniform vec4 plan_ink;
uniform float plan_wall = 0.;
bool plan_gone(vec3 p){
	if (p.y>plan_cut.w && distance(p.xz,plan_cut.xy)<plan_cut.z) return true;
	%s
	return false;
}
"""
	const GONE := "\n\tif (!IN_SHADOW_PASS && plan_gone((INV_VIEW_MATRIX*vec4(VERTEX,1.)).xyz)) discard;"
	# What is cut shows its inside, flat as on an architect's section: walls in one ink, furniture in its own colour.
	const INK := """
	if (!FRONT_FACING) {
		vec3 flat_ink = plan_ink.rgb;
		%s
		ALBEDO = vec3(0.); METALLIC = 0.; ROUGHNESS = 1.; SPECULAR = 0.; AO = 1.;
		EMISSION = OUTPUT_IS_SRGB ? to_emission(flat_ink) : flat_ink;
	}
"""
	const OWN := "if (plan_wall<.5) flat_ink = mix(plan_ink.rgb,(OUTPUT_IS_SRGB ? to_linear(base) : base)*(sky_light*.2+lamp_light*.09),.8);"
	# Lamps, panes and frosted glass have no shader of ours, only an imported material.
	const PLAIN := """shader_type spatial;
#include "roomlight.gdshaderinc"
uniform vec4 tint;
uniform vec3 glow;
uniform float rough = 1.;
uniform float metal = 0.;
void fragment(){
	ALBEDO=tint.rgb; ROUGHNESS=rough; METALLIC=metal; EMISSION=glow;
}
"""
	# The table that the model stands on, without a horizon: paper, and the soft shade of the home.
	const TABLE := """shader_type spatial;
render_mode unshaded, cull_disabled, depth_draw_never, shadows_disabled, fog_disabled;
uniform vec3 paper;
uniform vec3 far_paper;
uniform float shade;
uniform float share;
uniform int count;
uniform vec4 rooms[32];
varying vec3 at;
void vertex(){ at=(MODEL_MATRIX*vec4(VERTEX,1.)).xyz; }
void fragment(){
	vec3 ray=normalize(at-CAMERA_POSITION_WORLD);
	vec3 c=paper;
	if (ray.y<-.02) {
		vec2 p=CAMERA_POSITION_WORLD.xz+ray.xz*(CAMERA_POSITION_WORLD.y+.3)/-ray.y;
		float away=1e3;
		for (int i=0;i<count;i++) away=min(away,length(max(max(rooms[i].xy-p,p-rooms[i].zw),vec2(0.))));
		c=mix(paper,far_paper,smoothstep(2.,16.,away));
		c*=1.-shade*(.62*exp(-away*2.6)+.38*exp(-away*.62));
	}
	// Half a step of noise, or eight bits draw rings on the paper.
	c*=1.+(fract(52.9829189*fract(dot(FRAGCOORD.xy,vec2(.06711056,.00583715))))-.5)*.014;
	ALBEDO=OUTPUT_IS_SRGB ? pow(c,vec3(1./2.2)) : c;
	ALPHA=share;
}
"""
	const PAPER := ["dfe3e6","e6e2da","e8d3bf","161b26"]
	const FAR_PAPER := ["c6ccd2","cfcac0","cfb19a","0b0e15"]
	const INKS := ["33363b","35332f","3a2e28","59616f"]

	var tour
	var up := false # It has the camera, or still has it
	var rising := false
	var share := 0. # Of the way, 0 at the visitor's eyes and 1 over the home
	var pace := UP
	var cut := 2.1
	var middle := Vector2.ZERO
	var half := Vector2.ONE
	var eye := Transform3D.IDENTITY
	var lens := 69.
	var near := .035
	# Where the camera is over the home, and where it is on its way to.
	var turn := TURN
	var tilt := REST
	var zoom := 1.
	var pan := Vector2.ZERO
	var to_turn := TURN
	var to_tilt := REST
	var to_zoom := 1.
	var to_pan := Vector2.ZERO
	var fingers := {}
	var pointed = null
	var room := ""
	var told := Vector3.INF # The room's label as the page knows it
	var opened: Array = [] # What gets its own look back: [node, surface, its override]
	var plain := [] # [material, the imported one it stands for]
	var sliced := {}
	var ready_made := false
	var table: MeshInstance3D
	var floor_mark: MeshInstance3D
	var pill: PanelContainer
	var pill_text: Label
	var before := {}

	func setup(player):
		tour=player
		name="Cutaway"
		var low=Vector2(INF,INF)
		var high=-low
		for r in tour.unit.floors:
			low=low.min(Vector2(r.min_x,r.min_z))
			high=high.max(Vector2(r.max_x,r.max_z))
		middle=(low+high)*.5
		half=(high-low)*.5
		var doors=[]
		for a in tour.habitat.items:
			if a.kind=="door" and a.mesh: doors.append(a.mesh.get_aabb().end.y)
		cut=cut_height(tour.spec.ceiling_height,doors,tour.spec.get("plan",{}).get("lowest_soffit",INF))

	# Just under the heads of the doors. So each doorway is a gap in its wall, and no lowered ceiling stays.
	static func cut_height(ceiling: float, doors: Array, soffit := INF) -> float:
		var h:=ceiling-.6
		for top in doors: h=minf(h,top-.03)
		return minf(maxf(h,1.9),soffit-.03)

	static func eased(t: float) -> float:
		t=clampf(t,0.,1.)
		return t*t*t*(t*(t*6.-15.)+10.)

	# How far away the camera sees all of a box that stands round `focus`, from any side.
	static func fit(box: Vector2, height: float, focus_y: float, yaw: float, pitch: float, fov: float, aspect: float) -> float:
		var b:=Basis.from_euler(Vector3(-pitch,yaw,0))
		var ty:=tan(deg_to_rad(fov)*.5)
		var d:=0.
		for i in 8:
			var p:=Vector3(box.x if i&1 else -box.x,(height if i&2 else 0.)-focus_y,box.y if i&4 else -box.y)
			var q:=b.transposed()*p
			d=maxf(d,q.z+maxf(absf(q.x)/(ty*aspect*ROOM.x),absf(q.y)/(ty*ROOM.y)))
		return d

	# The one continuous way between the visitor's eyes and the place over the home. It turns round a point that
	# starts in the eye itself, rises before it draws back, and never looks away from the home.
	static func way(t: float, from: Vector3, look: Vector2, fov: float, focus: Vector3,
			yaw: float, pitch: float, distance: float) -> Dictionary:
		var e:=eased(t)
		var rotation:=Vector3(lerpf(look.y,-pitch,smoothstep(0.,.62,e)),lerp_angle(look.x,yaw,e),0)
		var at:=from.lerp(focus,smoothstep(.02,1.,e))+Vector3.UP*1.9*sin(PI*pow(e,.42))*(1.-e)
		var lens_now:=lerpf(tan(deg_to_rad(fov)*.5),tan(deg_to_rad(FOV)*.5),e)
		return {"position":at+Basis.from_euler(rotation).z*distance*pow(e,2.2),"rotation":rotation,"fov":rad_to_deg(atan(lens_now))*2.}

	# A shader of the rooms that also leaves out what lies above the cut.
	static func sliced_code(code: String, gone := "", ink := true, own := "", clear := false) -> String:
		code=code.replace('#include "','#include "res://')
		code=code.replace("shader_type spatial;","shader_type spatial;"+("\nrender_mode cull_disabled;" if ink else "")+HEAD % gone)
		code=code.replace("void fragment(){","void fragment(){"+GONE)
		var tail:=(INK % own if ink else "")+("\n\tALPHA=tint.a;\n" if clear else "")
		var end:=code.rfind("}")
		return code.substr(0,end)+tail+code.substr(end)

	func slice(shader: Shader, ink := true) -> Shader:
		if not sliced.has(shader):
			sliced[shader]=Shader.new()
			sliced[shader].code=sliced_code(shader.code,hanging(),ink,OWN if shader==SURFACE_SHADER else "")
		return sliced[shader]

	# A lamp on a cord would float over its table. Everything that hangs from a ceiling goes as a whole.
	func hanging() -> String:
		var lines:=""
		for v in tour.spec.get("measure",{}).get("volumes",[]):
			if v.kind!="fixture" or v.max[1]<tour.spec.ceiling_height-.12 or v.min[1]<1. or v.min[1]>cut: continue
			# Drawn up into the ceiling in the first moments, before the camera comes by. The ceiling itself stays.
			var low=v.min[1]-.02
			lines+="if (p.y<mix(%f,%f,min(plan_cut.z/1.5,1.)) && p.y>%f" % [low,tour.spec.ceiling_height-.004,low]
			lines+=" && p.x>%f && p.x<%f && p.z>%f && p.z<%f) return true;\n\t" % [v.min[0]-.02,v.max[0]+.02,v.min[2]-.02,v.max[2]+.02]
		return lines

	func make():
		ready_made=true
		for name in ["plan_cut","plan_ink"]: RenderingServer.global_shader_parameter_add(name,RenderingServer.GLOBAL_VAR_TYPE_VEC4,Vector4.ZERO)
		table=MeshInstance3D.new()
		table.mesh=QuadMesh.new()
		table.mesh.size=Vector2.ONE
		table.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		table.gi_mode=GeometryInstance3D.GI_MODE_DISABLED
		table.ignore_occlusion_culling=true
		table.extra_cull_margin=1000.
		var paper=ShaderMaterial.new()
		paper.shader=Shader.new()
		paper.shader.code=TABLE
		# Over the view outside, which is drawn at -101 to -99, and under every pane.
		paper.render_priority=-90
		var rooms=PackedVector4Array()
		for r in tour.unit.floors.slice(0,32): rooms.append(Vector4(r.min_x-.06,r.min_z-.06,r.max_x+.06,r.max_z+.06))
		paper.set_shader_parameter("count",rooms.size())
		paper.set_shader_parameter("rooms",rooms)
		table.material_override=paper
		add_child(table)
		floor_mark=MeshInstance3D.new()
		floor_mark.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		floor_mark.gi_mode=GeometryInstance3D.GI_MODE_DISABLED
		var wash=StandardMaterial3D.new()
		wash.shading_mode=BaseMaterial3D.SHADING_MODE_UNSHADED
		wash.transparency=BaseMaterial3D.TRANSPARENCY_ALPHA
		wash.disable_fog=true
		wash.albedo_color=Color(1.,.72,.28,0.)
		floor_mark.material_override=wash
		add_child(floor_mark)
		if tour.host: return
		# The Mac app has no page around it.
		var layer=CanvasLayer.new()
		pill=PanelContainer.new()
		pill.mouse_filter=Control.MOUSE_FILTER_IGNORE
		var skin=StyleBoxFlat.new()
		skin.bg_color=Color("0d1014d9")
		skin.set_corner_radius_all(18)
		skin.content_margin_left=16
		skin.content_margin_right=16
		skin.content_margin_top=7
		skin.content_margin_bottom=7
		pill.add_theme_stylebox_override("panel",skin)
		pill_text=Label.new()
		pill_text.add_theme_font_size_override("font_size",16)
		pill_text.add_theme_color_override("font_color",Color("f3efe7"))
		pill.add_child(pill_text)
		pill.visible=false
		layer.add_child(pill)
		add_child(layer)

	func toggle():
		if rising: lower()
		else: lift()

	func cancel_gesture():
		fingers.clear()
		if tour!=null and is_instance_valid(tour.feel): tour.feel.touches.clear()
		point_at(null)

	func lift():
		if rising or tour.splat.showing_splat: return
		tour.feel.measure.stop()
		stand()
		tour.habitat.leave()
		# Whoever sat down is standing now.
		if not up: eye=tour.camera.transform
		tour.motion=Vector2.ZERO
		tour.aim=Vector2.ZERO
		tour.stick=-1
		tour.gaze=-1
		tour.feel.stop_walking()
		tour.habitat.quiet=true
		cancel_gesture()
		rising=true
		pace=UP
		if not up:
			to_turn=TURN
			# On an upright phone the long side of the home stands up too.
			var view=tour.get_viewport().get_visible_rect().size
			if view.y>view.x and half.x>half.y*1.25: to_turn-=PI*.5
			to_tilt=REST
			to_zoom=1.
			to_pan=Vector2.ZERO
			turn=to_turn; tilt=to_tilt; zoom=to_zoom; pan=to_pan
			open()
		if tour.feel.reduced: share=1.
		apply()

	func lower(seconds := DOWN):
		if not rising: return
		rising=false
		pace=seconds
		cancel_gesture()
		if tour.feel.reduced or tour.hud_paused: cut_short()

	# Down at once, without the way.
	func cut_short():
		if not up: return
		cancel_gesture()
		rising=false
		shut()

	# The visitor chose to go down by something in the picture or on the keyboard, so the page does not know yet.
	func tell(mode: String):
		if tour.host: tour.host.plan(mode)

	# Gives the camera back to the visitor for as long as tour.gd works with it.
	func stand():
		if not up: return
		tour.camera.transform=eye
		tour.camera.fov=lens

	# tour.gd has put the visitor somewhere else. They are seen going down there.
	func land():
		if not up: return
		eye=tour.camera.transform
		lens=tour.camera.fov
		if rising:
			lower()
			tell("")
		elif tour.hud_paused: cut_short()
		if up: apply()

	func frame(dt: float):
		if not up: return
		eye=tour.camera.transform
		lens=tour.camera.fov
		if rising and not tour.hud_paused and walks():
			# The keys and sticks belong to somebody in a room. The sheet stays, and shows them walking.
			tour.show_map=true
			lower(QUICK)
			tell("2d")
			if not up: return
		share=move_toward(share,1. if rising else 0.,minf(dt,.05)/pace)
		if share<=0. and not rising:
			shut()
			return
		var near_by=1. if tour.feel.reduced else 1.-exp(-minf(dt,.05)*11.)
		turn=lerpf(turn,to_turn,near_by)
		tilt=lerpf(tilt,to_tilt,near_by)
		zoom=lerpf(zoom,to_zoom,near_by)
		pan=pan.lerp(to_pan,near_by)
		apply()
		if rising and pointed!=null: point_at(pointed)
		var wash=floor_mark.material_override
		var goal=.0 if room=="" or not rising else .2
		if wash.albedo_color.a!=goal: wash.albedo_color.a=move_toward(wash.albedo_color.a,goal,dt*1.6)
		label()

	func walks() -> bool:
		if tour.feel.wanted()!=Vector2.ZERO or tour.aim!=Vector2.ZERO: return true
		return [KEY_LEFT,KEY_RIGHT,KEY_UP,KEY_DOWN].any(func(key): return Input.is_physical_key_pressed(key))

	func aspect() -> float:
		var view=tour.get_viewport().get_visible_rect().size
		return view.x/maxf(view.y,1.)

	func farthest(yaw := turn, pitch := tilt) -> float:
		return fit(half,cut,cut*.35,yaw,pitch,FOV,aspect())

	func apply():
		var camera=tour.camera
		var distance=farthest()*zoom
		var focus=Vector3(middle.x+pan.x,cut*.35,middle.y+pan.y)
		var angles=eye.basis.get_euler()
		var look=Vector2(angles.y,angles.x) if tour.capture else tour.look
		var now=way(share,eye.origin,look,lens,focus,turn,tilt,distance)
		camera.position=now.position
		camera.rotation=now.rotation
		camera.fov=now.fov
		var e=eased(share)
		# From far away a near plane in front of the eye leaves no depth to tell a rug from its floor.
		camera.near=lerpf(near,maxf(near,distance*.25),smoothstep(.45,1.,e))
		var reach=(half.length()*2.+4.)*smoothstep(.02,.5,share)
		RenderingServer.global_shader_parameter_set("plan_cut",Vector4(eye.origin.x,eye.origin.z,reach,cut))
		for c in tour.curtains:
			# The cloth is the shared one, and its rail is near the ceiling: it hangs from the cut instead.
			c[0].scale.y=lerpf(1.,minf(1.,cut/float(c[1].height)),smoothstep(.08,.3,share))
		var covered=smoothstep(.08,.4,share)
		table.material_override.set_shader_parameter("share",covered)
		var away=700.
		var high=2.2*away*tan(deg_to_rad(camera.fov)*.5)
		table.transform=camera.transform*Transform3D(Basis.from_scale(Vector3(high*maxf(aspect(),1.),high,1.)),Vector3(0,0,-away))
		for n in before.outside: n.visible=covered<1.
		var env=tour.env
		env.fog_density=before.fog*(1.-e)
		# The sun's shadow has to reach the home from up here.
		var span=half.length()*2.+4.
		var deep=camera.position.distance_to(focus)
		tour.sun.directional_shadow_max_distance=lerpf(before.far,deep+span*.5,smoothstep(0.,.3,e))
		tour.sun.directional_shadow_split_1=lerpf(before.split,clampf((deep-span*.5)/(deep+span*.5),.1,.8),smoothstep(0.,.3,e))

	# The rooms change to shaders that leave out what is above the cut.
	func open():
		if not ready_made: make()
		up=true
		share=0.
		lens=tour.camera.fov
		near=tour.camera.near
		before={"fog":tour.env.fog_density,"outside":[],"far":tour.sun.directional_shadow_max_distance,
			"split":tour.sun.directional_shadow_split_1}
		for s in tour.surfaces:
			s.shader=slice(SURFACE_SHADER)
			var wall: bool=s.resource_name.get_slice(".",0) in ["wall","tile"] or s.resource_name=="accent.ceiling"
			s.set_shader_parameter("plan_wall",1. if wall else 0.)
		tour.glass_shader.shader=slice(GLAZING_SHADER,false)
		if tour.active_mirror>=0: tour.panels[tour.active_mirror].mat.set_shader_parameter("live",0.)
		tour.active_mirror=-1
		tour.last_mirror_pos=Vector3.INF
		if not tour.panels.is_empty(): tour.viewport.render_target_update_mode=SubViewport.UPDATE_DISABLED
		for m in tour.panels: m.mat.shader=slice(MIRROR_SHADER,false)
		for n in tour.building.find_children("*","MeshInstance3D",true,false):
			if String(n.name).begins_with("Exterior") or tour.role(n)=="landing":
				if n.visible and n.cast_shadow!=GeometryInstance3D.SHADOW_CASTING_SETTING_SHADOWS_ONLY: before.outside.append(n)
				continue
			if n.cast_shadow==GeometryInstance3D.SHADOW_CASTING_SETTING_SHADOWS_ONLY or n.material_override!=null or n.get_aabb().end.y<cut: continue
			for i in n.mesh.get_surface_count():
				var m=n.get_active_material(i)
				if not m is BaseMaterial3D: continue
				var key=[n.mesh,i]
				if not sliced.has(key): sliced[key]=RenderingServer.mesh_get_surface(n.mesh.get_rid(),i).aabb.end.y
				if sliced[key]<cut: continue
				opened.append([n,i,n.get_surface_override_material(i)])
				n.set_surface_override_material(i,stand_in(m))
		table.visible=true
		floor_mark.visible=true
		# Not on the Mac, whose budget is the window itself.
		if tour.web and tour.sharp: tour.sharp.refine(1.6)
		relight()

	func stand_in(m: BaseMaterial3D) -> ShaderMaterial:
		for pair in plain:
			if pair[1]==m: return pair[0]
		var clear=m.transparency==BaseMaterial3D.TRANSPARENCY_ALPHA
		if not sliced.has(clear):
			sliced[clear]=Shader.new()
			sliced[clear].code=sliced_code(PLAIN,hanging(),not clear,"",clear)
		var s=ShaderMaterial.new()
		s.shader=sliced[clear]
		s.render_priority=m.render_priority
		plain.append([s,m])
		return s

	func shut():
		up=false
		share=0.
		stand_back()
		for s in tour.surfaces: s.shader=SURFACE_SHADER
		tour.glass_shader.shader=GLAZING_SHADER
		for m in tour.panels: m.mat.shader=MIRROR_SHADER
		for o in opened: o[0].set_surface_override_material(o[1],o[2])
		opened.clear()
		for c in tour.curtains: c[0].scale.y=1.
		for n in before.outside: n.visible=true
		table.visible=false
		floor_mark.visible=false
		room=""
		label()
		if tour.web and tour.sharp: tour.sharp.refine(1.)
		tour.env.fog_density=before.fog
		tour.sun.directional_shadow_max_distance=before.far
		tour.sun.directional_shadow_split_1=before.split
		tour.habitat.quiet=tour.feel.measure.active
		tour.aim_probes()

	func stand_back():
		tour.camera.transform=eye
		tour.camera.fov=lens
		tour.camera.near=near

	# The time of day or the lamps have changed, or the home has just opened.
	func relight():
		for pair in plain:
			var m=pair[1]
			pair[0].set_shader_parameter("tint",m.albedo_color)
			pair[0].set_shader_parameter("rough",m.roughness)
			pair[0].set_shader_parameter("metal",m.metallic)
			var light=(m.emission*m.emission_energy_multiplier if m.emission_enabled else Color.BLACK)
			pair[0].set_shader_parameter("glow",Vector3(light.r,light.g,light.b))
		var open_up=1.12/tour.env.tonemap_exposure
		var paper=Color(PAPER[tour.period]).srgb_to_linear()*open_up
		var rim=Color(FAR_PAPER[tour.period]).srgb_to_linear()*open_up
		var ink=Color(INKS[tour.period]).srgb_to_linear()*open_up
		var m=table.material_override
		m.set_shader_parameter("paper",Vector3(paper.r,paper.g,paper.b))
		m.set_shader_parameter("far_paper",Vector3(rim.r,rim.g,rim.b))
		m.set_shader_parameter("shade",.55 if tour.period==3 else .42)
		RenderingServer.global_shader_parameter_set("plan_ink",Vector4(ink.r,ink.g,ink.b,1.))

	# ---------- hands ----------

	func input(e) -> bool:
		if not rising: return false
		var size=tour.get_viewport().get_visible_rect().size
		if e is InputEventKey:
			if e.pressed and e.keycode==KEY_ESCAPE and not tour.web:
				lower()
				return true
			return false
		if e is InputEventMouseButton and e.pressed:
			if e.button_index==MOUSE_BUTTON_WHEEL_UP: zoom_by(pow(.9,maxf(e.factor,.2)),e.position)
			elif e.button_index==MOUSE_BUTTON_WHEEL_DOWN: zoom_by(pow(1./.9,maxf(e.factor,.2)),e.position)
		elif e is InputEventMagnifyGesture: zoom_by(1./maxf(e.factor,.2),e.position)
		elif e is InputEventPanGesture: zoom_by(exp(e.delta.y*.04),e.position)
		elif e is InputEventMouseMotion and fingers.is_empty():
			if e.button_mask&(MOUSE_BUTTON_MASK_LEFT|MOUSE_BUTTON_MASK_RIGHT): orbit(e.relative,size)
			else: pointed=e.position
		elif e is InputEventScreenTouch:
			if e.pressed:
				fingers[e.index]=e.position
				pointed=e.position if fingers.size()==1 else null
			else: fingers.erase(e.index)
			if fingers.size()!=1: point_at(null)
		elif e is InputEventScreenDrag and fingers.has(e.index):
			if fingers.size()==1: orbit(e.relative,size)
			elif fingers.size()==2:
				var other=fingers.values()[1-fingers.keys().find(e.index)]
				var was=fingers[e.index]
				var centre=(e.position+other)*.5
				zoom_by(clampf(was.distance_to(other)/maxf(e.position.distance_to(other),1.),.5,2.),centre)
				slide(ground((was+other)*.5),ground(centre))
			fingers[e.index]=e.position
		return true

	func orbit(by: Vector2, size: Vector2):
		var unit=3.1/maxf(1.,minf(size.x,size.y))
		to_turn-=by.x*unit
		to_tilt=clampf(to_tilt+by.y*unit,LOW,HIGH)
		if by.length()>1.: point_at(null)

	func closest() -> float:
		return minf(1.,NARROWEST/(2.*tan(deg_to_rad(FOV)*.5)*farthest(to_turn,to_tilt)))

	# The place under the pointer stays there, and with the whole home in view it is in the middle again.
	func zoom_by(by: float, pixel: Vector2):
		var was=to_zoom
		to_zoom=clampf(to_zoom*by,closest(),1.)
		var q=ground(pixel)
		if q!=null: to_pan+=(Vector2(q.x,q.z)-middle-to_pan)*(1.-to_zoom/was)
		hold()

	func slide(from, to):
		if from==null or to==null: return
		to_pan+=Vector2(from.x-to.x,from.z-to.z)
		hold()

	func hold():
		var loose=half*clampf((1.-to_zoom)*1.25,0.,1.)
		to_pan=to_pan.clamp(-loose,loose)

	# ---------- rooms ----------

	func ground(pixel: Vector2, y := 0.):
		var from=tour.camera.project_ray_origin(pixel)
		var along=tour.camera.project_ray_normal(pixel)
		return null if along.y>-.01 else from+along*((y-from.y)/along.y)

	# The point of the floor that somebody means: what they see of a wall belongs to the room before it.
	func meant(pixel: Vector2):
		var q=ground(pixel)
		var top=ground(pixel,cut)
		if q==null or top==null: return null
		# Test the floor at its own elevation, including recessed baths and balconies.
		var floor_hit=null
		for r in tour.unit.floors:
			var p=q if r.y==0. else q+(top-q)*(r.y/cut)
			if p.x<r.min_x or p.x>r.max_x or p.z<r.min_z or p.z>r.max_z: continue
			if floor_hit==null or p.y>floor_hit.y: floor_hit=p
		if floor_hit!=null: q=floor_hit
		var hit=null
		for box in tour.wall_aabbs:
			var low: AABB=box
			if low.position.y>=cut: continue
			low.size.y=minf(low.size.y,cut-low.position.y)
			var p=low.intersects_segment(top,q)
			if p!=null and (hit==null or p.distance_squared_to(top)<hit.distance_squared_to(top)): hit=p
		if hit==null: return floor_hit
		var back=(tour.camera.position-hit).slide(Vector3.UP).normalized()
		return Vector3(hit.x,0,hit.z)+back*.3

	func point_at(pixel):
		pointed=pixel
		var q=null if pixel==null else meant(pixel)
		var id="" if q==null or share<.9 else tour.unit.room_id_at(q)
		if id==room: return
		room=id
		if id=="": return
		var tool=SurfaceTool.new()
		tool.begin(Mesh.PRIMITIVE_TRIANGLES)
		for r in tour.unit.floors:
			if r.id!=id: continue
			for k in [[0,0],[1,0],[1,1],[0,0],[1,1],[0,1]]:
				tool.add_vertex(Vector3([r.min_x,r.max_x][k[0]],r.y+.014,[r.min_z,r.max_z][k[1]]))
		floor_mark.mesh=tool.commit()

	# Names the room under the pointer, in the middle of it. The page hears of it only when something has changed.
	func label():
		var at=Vector3.INF
		var id=room if up and rising else ""
		if id!="":
			var best=null
			for r in tour.unit.floors:
				if r.id==id and (best==null or (r.max_x-r.min_x)*(r.max_z-r.min_z)>(best.max_x-best.min_x)*(best.max_z-best.min_z)): best=r
			var spot=tour.camera.unproject_position(Vector3((best.min_x+best.max_x)*.5,best.y,(best.min_z+best.max_z)*.5))
			at=Vector3(spot.x,spot.y,hash(id))
		if at==told or (at!=Vector3.INF and told!=Vector3.INF and at.z==told.z and at.distance_to(told)<.4): return
		told=at
		var size=tour.get_viewport().get_visible_rect().size
		if tour.host: tour.host.plan_room(id,at.x/size.x if id!="" else 0.,at.y/size.y if id!="" else 0.)
		elif pill:
			pill.visible=id!=""
			if id=="": return
			for r in tour.spec.rooms:
				if r.id==id: pill_text.text=r.get("names",{}).get("vi" if OS.get_locale_language()=="vi" else "en",r.name)
			pill.reset_size()
			pill.position=Vector2(at.x,at.y)-pill.size*.5

	# Goes down to where somebody tapped, or to the room's own view when something stands there.
	func tap(pixel: Vector2):
		if not rising or share<.9: return
		var q=meant(pixel)
		if q==null: return
		var id=tour.unit.room_id_at(q)
		if id=="": return
		if tour.unit.blocked(q,BODY):
			# Doors and sliders can have moved since the views were compiled.
			if tour.room_views.has(id) and not tour.unit.blocked(tour.unit.viewpoints[tour.room_views[id]].pos,BODY):
				tour.jump(tour.room_views[id])
				return
			q=free_spot(id,q)
			if q==null: return
		stand()
		tour.camera.position=Vector3(q.x,tour.unit.floor_height_at(q)+1.57,q.z)
		tour.look=Vector2(outlook(q),-.06)
		tour.camera.rotation=Vector3(tour.look.y,tour.look.x,0)
		tour.lean=Vector3.ZERO
		tour.stride.reset()
		tour.feel.audio.jumped()
		land()

	# The nearest place in a room without a view of its own where somebody can stand.
	func free_spot(id: String, near_to: Vector3):
		var best=null
		for r in tour.unit.floors:
			if r.id!=id: continue
			for x in range(1,20):
				for z in range(1,20):
					var p=Vector3(lerpf(r.min_x,r.max_x,x*.05),0,lerpf(r.min_z,r.max_z,z*.05))
					if (best==null or p.distance_squared_to(near_to)<best.distance_squared_to(near_to)) and tour.unit.room_id_at(p)==id and not tour.unit.blocked(p,BODY): best=p
		return best

	# Which way to face there: into the length of the room, and of two such ways the one that the picture looked.
	func outlook(at: Vector3) -> float:
		var from=Vector3(at.x,1.,at.z)
		var id=tour.unit.room_id_at(at)
		var best=turn
		var score=-INF
		for i in 24:
			var yaw=turn+i*TAU/24.
			var ahead=-Vector3(sin(yaw),0,cos(yaw))
			# Glass is no wall, but past it the room is over all the same.
			var clear=0.
			while clear<4. and tour.unit.room_id_at(at+ahead*(clear+.25))==id: clear+=.25
			for box in tour.wall_aabbs:
				var p=box.intersects_segment(from,from+ahead*4.)
				if p!=null: clear=minf(clear,p.distance_to(from))
			var s=clear-absf(angle_difference(turn,yaw))*.5
			if s>score:
				score=s
				best=yaw
		return best

	# One picture for --capture, where no frame moves the visitor.
	func show_still(t: float, plan := false):
		if t<=0.:
			cut_short()
			return
		lift()
		share=t
		tilt=HIGH if plan else REST
		turn=0. if plan else to_turn
		apply()

	func _notification(what):
		if what==NOTIFICATION_WM_MOUSE_EXIT and tour!=null and rising: point_at(null)
