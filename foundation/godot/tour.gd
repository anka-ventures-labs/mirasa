extends Node3D
# The player for any unit. Everything it knows about one comes from unit_frame.json
# (mirasa.unit-frame/2) and unit.bin, the scene that foundation/compile.py wrote with it.
var web := OS.has_feature("web")
# The page around a Web export, or null.
var host = null
var show_map := false
var hud_paused := false
var view_index := 0
var last_hud := []
var motion := Vector2.ZERO
var stick := -1
var gaze := -1
var anchor := Vector2.ZERO
var spec: Dictionary
var unit = preload("res://unit_frame.gd").new()
var stride = preload("res://stride.gd").new()
var camera := Camera3D.new()
var env := Environment.new()
var world := WorldEnvironment.new()
var sun := DirectionalLight3D.new()
var building: Node3D
var lamps := []
var probes := []
# Only the sky on show is in memory: each costs megabytes on a phone.
var sky_shown := -1
# The view outside: its materials, and one entry per room box of baked reflections.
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
const Outlook := preload("res://outlook.gd")
const DAYLIGHT := 2.8
var waiting := false # Lamps that are off by day until somebody touches the switch
var habitat = preload("res://habitat.gd").new()
var feel = preload("res://feel_hooks.gd").new()
var sharp = preload("res://sharp.gd").new()
var press_at := Vector2.ZERO
var pointer := -2
var capture := false
var viewport := SubViewport.new()
var mirror := Camera3D.new()
# Every mirror gets a panel; the single viewport follows the one nearest the camera.
var panels := []
var active_mirror := -1
# Room the body stands in, and for each room the first view whose eye lies inside it.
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
# Baked builds carry sky and lamp light in lightmap pages (foundation/habitat/bake.py). The
# environment then supplies reflections only, and each surface adds its own indirect light.
# One entry per page: its light and tint, and the scale of each light.
var pages := []
const LAMP := 3.
# Fitted so that Compatibility shows a room as Forward+ does. L7 compares them. It was .16 while the
# voxels of Forward+ still took the lamps, whose bounces the bake holds.
const FILL := .08
var lamp_color := Color("fff0dc") # Warm white, unless the unit names its own
func vec(a):
	return Vector3(a[0],a[1],a[2])

func _ready():
	unit.load_frame()
	spec = unit.spec
	lamp_color = balanced(Color(spec.get("lamp_color","fff0dc")).srgb_to_linear()).linear_to_srgb()
	get_window().title = spec.title
	for i in unit.viewpoints.size():
		var id=unit.room_id_at(unit.viewpoints[i].pos)
		if id!="" and not room_views.has(id):room_views[id]=i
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
		add_child(sharp)
	add_child(feel)
	feel.setup(self)
	if "--interactions" in args:
		# The check draws the curtains itself, and a stand-in view opens with them drawn.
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
			# Extra standpoints from a file, to stand where a photo was taken: [[name, eye, target, fov], ...]
			for v in JSON.parse_string(FileAccess.get_file_as_string(args[args.find("--poses")+1])):
				spec.views.append(v)
				unit.viewpoints.append({"id":v[0],"pos":Vector3(v[1][0],v[1][1],v[1][2]),"target":Vector3(v[2][0],v[2][1],v[2][2]),"fov":v[3]})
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
				# A modal can receive key-up after the canvas loses focus.
				for key in [KEY_W,KEY_A,KEY_S,KEY_D,KEY_LEFT,KEY_RIGHT,KEY_UP,KEY_DOWN]:
					if Input.is_key_pressed(key) or Input.is_physical_key_pressed(key):
						var release=InputEventKey.new()
						release.keycode=key
						release.physical_keycode=key
						release.pressed=false
						Input.parse_input_event(release)
			motion=Vector2.ZERO
			aim=Vector2.ZERO
			stick=-1
			gaze=-1
			pointer=-2
			stride.reset()
		"stats": host.stats(self)
		"use": habitat.use(habitat.selected)
		"map": show_map=args[1]
		"jump": jump(int(args[1]))
		"move": motion=Vector2(args[1],args[2]).limit_length()
		# A look delta in radians, or a held look stick as a turn rate (-1..1 per axis).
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
	# The scene is geometry only, so ask for the tangents that its normal maps need (flag 8).
	var err := gltf.append_from_buffer(FileAccess.get_file_as_bytes("res://%s.bin" % spec.scene.get_basename()),"res://",state,8)
	if err != OK:
		push_error(error_string(err))
		get_tree().quit(1)
		return
	building = gltf.generate_scene(state)
	# Finishes come first: voxels, film, glass, curtains and shaders all read them.
	dress()
	add_child(building)
	splat.structured_root = building
	add_child(splat)
	glass_shader.shader = preload("res://glazing.gdshader")
	var clear={}
	for n in building.find_children("*","MeshInstance3D",true,false):
		for c in spec.curtains:
			if n.name == c.name: curtains.append([n,c])
		var inside = role(n)=="interior"
		n.gi_mode = GeometryInstance3D.GI_MODE_STATIC if inside else GeometryInstance3D.GI_MODE_DISABLED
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
				# A clear pane tints and mirrors but scatters nothing. With its full colour, every
				# lamp in the room would paint it milky blue.
				m.albedo_color=Color(m.albedo_color*.03,m.albedo_color.a)
				# The Compatibility renderer blends display colours, where the same share takes twice the light.
				if compat(): m.albedo_color.a=1.-pow(1.-m.albedo_color.a,1./2.2)
	dress_curtains()
	look_out()
	print("Imported ",building.get_child_count()," assemblies, curtains ",curtains.size())
	baked=spec.get("baked_daylight",false)
	# WebGL-class renderers light each mesh with a handful of lamps, far fewer than the
	# downlights in one flat, so there the baked pools stand in for realtime spots.
	lite=baked and (web or RenderingServer.get_current_rendering_method()=="gl_compatibility")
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
		# With baked radiosity the voxels only carry the bounce of direct sun.
		gi.data.energy=0.5 if baked else 0.65
		gi.data.interior=baked
		print("VoxelGI baked ",gi.data.get_data_cells().size())
	# Voxelisation reads the imported finishes, so the shader takes over afterwards.
	shade()

func role(n):
	# Assemblies are numbered copies of a named group: Part3_0, Tower0, Tower1.
	return spec.groups.get(String(n.name).rstrip("0123456789"),{}).get("role","exterior")

func kind(m,key):
	return spec.materials.get(m.resource_name,{}).get(key,"")

func finish_map(name):
	for kind in [".png",".jpg"]:
		var path="res://tex/"+name+kind
		if ResourceLoader.exists(path):
			var map=load(path)
			# A texture in a format this GPU cannot take. The page restarts with plain images.
			if map==null: lost.append(name)
			return map
	return null

func dress():
	# Bind each finish's maps by name. A pack may leave out the packed map: then its mean
	# roughness and occlusion, measured by the compiler, stand in.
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
	# A sheer panel has no map of its own, so it borrows the weave of its opaque pair.
	for pair in curtains:
		var name=spec.materials.get(pair[1].get("weave",""),{}).get("map","")
		if name=="": continue
		for i in pair[0].mesh.get_surface_count():
			var m=pair[0].mesh.surface_get_material(i)
			if m is BaseMaterial3D and m.albedo_texture==null: m.albedo_texture=finish_map(name)

func look_out():
	# The view outside is light from far away: it takes no light, casts none and fills no
	# voxel. Only its plain boxes throw shadows, and those are never drawn.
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
	# Another photographed side brings its own planes, named by a letter after the finish.
	var sides={}
	var portals=[]
	for one in view.get("sides",[]):
		sides[one.mark]=one
		var d=one.portal
		portals.append(Vector4(d[0],d[1],d[2],d[3]))
	var none=Vector4(0,0,1,-1)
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
			s.shader=preload("res://pano.gdshader")
			# Behind every pane of glass, which sorts with it.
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
			s.shader=preload("res://flank.gdshader")
			s.set_shader_parameter("plain",1. if name=="exterior.plain" else 0.)
		var seen=portals.duplicate()
		if not other.is_empty(): seen=[Vector4(other.portal[0],other.portal[1],other.portal[2],other.portal[3])]
		while seen.size()<4: seen.append(none)
		s.set_shader_parameter("portals",seen)
		s.set_shader_parameter("side",0. if other.is_empty() else 1.)
		s.set_shader_parameter("atlas",atlas)
		s.set_shader_parameter("encoded",1. if compat() else 0.)
		n.set_surface_override_material(0,s)
		outside.append(s)
	if view.get("drawn",false): habitat.closed=true

func compat():
	return RenderingServer.get_current_rendering_method()=="gl_compatibility"

func room_probe(at):
	# The reflection box that holds a point, or the nearest one.
	var best=-1
	var away=INF
	for i in rooms_seen.size():
		var d=((at-vec(rooms_seen[i].pos)).abs()-vec(rooms_seen[i].size)*.5).max(Vector3.ZERO).length()
		if d<away:
			away=d
			best=i
	return best

func open_pages():
	# A project holds one tier, and its pages say which by their size.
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
		# Baked reflections. Where live probes run, these stay unloaded.
		for r in spec.probes:
			if not r.has("atlas"): break
			var map=finish_map(r.atlas)
			if map==null: break
			rooms_seen.append(r.merged({"map":map,"n":64 if map.get_width()<600 else 128}))
	var loose=spec.interactions.filter(func(a): return a.kind=="move").map(func(a): return a.node)
	for n in building.find_children("*","MeshInstance3D",true,false):
		var inside=role(n) in ["interior","part","landing"]
		if role(n)=="exterior" and String(n.name).begins_with("Exterior"): continue
		if role(n)=="curtain":
			n.layers=1|4
			continue
		for i in n.mesh.get_surface_count():
			var m=n.mesh.surface_get_material(i)
			if not m is BaseMaterial3D or m.transparency==BaseMaterial3D.TRANSPARENCY_ALPHA or m.emission_enabled: continue
			if inside and not n.mesh.surface_get_format(i)&Mesh.ARRAY_FORMAT_TEX_UV2: continue
			if m.resource_name=="mirror" or kind(m,"class")=="glazing": continue
			n.set_surface_override_material(i,shaded(m,inside,home(n),String(n.name) in loose,page_of(n) if inside else -1))
	for item in spec.interactions:
		if item.kind!="move": continue
		var n=building.find_child(item.node,true,false)
		if n: carried.append([n,home(n)])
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
	# Static batches name their room. Doors, drawers and loose things go by where they are.
	if rooms_seen.is_empty(): return -1
	var group=String(n.name).rstrip("0123456789")
	# A loose fixture has a batch of its own and still mirrors the room it stands in.
	group=spec.groups.get(group,{}).get("batch",group)
	for i in rooms_seen.size():
		if rooms_seen[i].get("group","")==group: return i
	if role(n)=="interior":
		bare[group]=true
		return -1
	return room_probe(n.transform*n.get_aabb().get_center())

# Which reflection box each surface was given, and how its mirrors stand.
func reflections() -> Dictionary:
	var used={}
	for s in surfaces:
		if s.get_shader_parameter("probed")==1.:
			var name=s.get_shader_parameter("probe_map").resource_path.get_file().get_basename()
			used[name]=used.get(name,0)+1
	return {boxes=used,without=bare.keys(),mirrors=panels.size(),live=active_mirror,lost=lost.size()}

var made := {}
func shaded(m,inside,room,loose=false,page=-1):
	var key=[m,inside,room,loose,page]
	if key in made: return made[key]
	var s=ShaderMaterial.new()
	s.shader=preload("res://surface.gdshader")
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
	# Once the rooms have their boxes, only what stands in open air is without one.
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
			low.append(vec(b.pos)-vec(b.size)*.5)
			high.append(vec(b.pos)+vec(b.size)*.5)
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
	# One carried thing per frame: a cup taken to another room mirrors that room.
	if carried.is_empty() or rooms_seen.is_empty(): return
	carried_at=(carried_at+1)%carried.size()
	var item=carried[carried_at]
	var room=home(item[0])
	if room==item[1]: return
	item[1]=room
	for i in item[0].mesh.get_surface_count():
		var was=item[0].get_surface_override_material(i)
		if was is ShaderMaterial and was.shader==preload("res://surface.gdshader"):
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
	env.sky.sky_material.shader=preload("res://sky.gdshader")
	env.ambient_light_source=Environment.AMBIENT_SOURCE_COLOR
	env.ambient_light_sky_contribution=.26
	env.tonemap_mode=Environment.TONE_MAPPER_ACES
	env.tonemap_exposure=.857
	env.tonemap_white=5.0
	# Compatibility draws it as a dotted line round every edge, and no visitor sees that: the web has none.
	env.ssao_enabled=not web and not compat()
	env.ssao_radius=.61
	env.ssao_intensity=2.92
	env.ssil_enabled=not web
	env.ssil_intensity=.89
	env.ssr_enabled=not web
	env.glow_enabled=true
	env.glow_intensity=.099
	env.fog_enabled=true
	env.fog_density=.0013 if web else .00239
	env.fog_sky_affect=.23
	if baked:
		# Filmic response for a bright window beside a dim room, with a little lens bloom.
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
	# No angular distance: PCSS over the 130 m tower depth range finds no blocker indoors and
	# floods shaded walls with hatched sunlight. Filtered cascades stay closed.
	# On the desktop a wider edge reaches past the ceiling slab and draws a bright band along the wall.
	sun.shadow_blur=2. if RenderingServer.get_current_rendering_method()=="gl_compatibility" else 1.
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
			# Inverse-square cone shared with the bake (SPOT in foundation/habitat/bake.py),
			# so the stored bounce belongs to this exact pool of light.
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
		# Drapes keep their own shader and no radiosity: light both faces on a private layer.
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
		for p in spec.daylight:
			fill(vec(p),Color("d8edff"),.46,4.85,true)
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
		# The bake already holds every diffuse bounce, so probes mirror the room and no more.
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
	# One daylight photo graded in linear light. It follows the sun and never the lamps.
	for s in outside:
		s.set_shader_parameter("grade",[Vector3(1.75,1.9,2.1),Vector3(2.35,2.35,2.3),Vector3(1.9,1.36,1.02),Vector3(.018,.026,.05)][t])
		s.set_shader_parameter("haze",[Vector3(.62,.72,.86),Vector3(.86,.93,1.),Vector3(1.,.64,.44),Vector3(.006,.01,.022)][t])
		s.set_shader_parameter("veil",[.2,.08,.2,.2][t])
		s.set_shader_parameter("night",float(t==3))
	env.background_energy_multiplier=[1.25,1.82,1.18,.042][t]
	var compat=RenderingServer.get_current_rendering_method()=="gl_compatibility"
	env.sky.sky_material.set_shader_parameter("again",pow(env.background_energy_multiplier,1./2.4-1.) if compat and t==3 else 1.)
	# The colour the far view fades to, so land and sky meet in the same air. Lit from above, it is
	# brighter than the towers in it.
	if not outside.is_empty():
		var air=outside[0].get_shader_parameter("haze")/env.background_energy_multiplier
		env.sky.sky_material.set_shader_parameter("air",air*2.)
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
	glass_shader.set_shader_parameter("night",float(t==3))
	for m in frosted: m.emission_energy_multiplier=frosted[m]*[.85,1.,.7,.02][t]
	for l in lamps:l[0].light_energy=l[1]*([.89,1,.57,.023][t] if l[2] else float(lit))
	if baked:
		# Every diffuse bounce is explicit, so the environment keeps only its reflections.
		env.ambient_light_energy=0.
		var sky=sky_strength(t)
		var lamp=lamp_strength()
		for s in surfaces: light_surface(s)
		glass_shader.set_shader_parameter("sky_light",Vector3(sky.r,sky.g,sky.b))
		# So strong that a drape in the room's light shows about the colour that its finish states.
		# On the side of the room daylight has met walls and floor first, and lost some of its blue.
		var inside=Color(sky.r*1.06,sky.g,sky.b*.92)
		for d in drape_fill:
			d[0].light_color=sky*(.7 if lite else 1.) if d[2]<0 else inside*.44+lamp*.3 if lite else inside*.78+lamp*.08
			d[0].light_energy=.55
		# Without live bounce light a fold that turns from both lights would be black, and
		# without live lamps the cloth would miss their pools too.
		if lite:
			var soft=inside*.14+lamp*.11
			for cloth in habitat.panels: cloth.set_shader_parameter("around",Vector3(soft.r,soft.g,soft.b))
		var behind=sky*.75+lamp*(.07 if lite else .02)
		for cloth in habitat.thin: cloth.set_shader_parameter("around",Vector3(behind.r,behind.g,behind.b))
	if fixtures: fixtures.emission_energy_multiplier=1.45 if lit else 0
	for p in probes:
		p.position.y=spec.ceiling_height*.5+.001*t

func reflection():
	if spec.mirrors.is_empty():
		viewport.free()
		mirror.free()
		return
	add_child(viewport)
	viewport.add_child(mirror)
	# Layer 2 holds the panels, so no mirror ever renders itself or another live panel.
	mirror.cull_mask=1
	viewport.render_target_update_mode=SubViewport.UPDATE_DISABLED
	for info in spec.mirrors:
		var panel=MeshInstance3D.new()
		panel.layers=2
		panel.mesh=QuadMesh.new()
		panel.mesh.size=Vector2(info.width,info.get("height",.917))
		panel.rotation.y=deg_to_rad(info.yaw)
		panel.position=vec(info.pos)
		panel.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		panel.gi_mode=GeometryInstance3D.GI_MODE_DISABLED
		var mat=ShaderMaterial.new()
		mat.shader=preload("res://mirror.gdshader")
		mat.set_shader_parameter("reflection",viewport.get_texture())
		mat.set_shader_parameter("oval",1. if info.get("oval",false) else 0.)
		panel.material_override=mat
		building.add_child(panel)
		panels.append([info,mat])

func hidden(info,p,yaw):
	# Glass behind a wall reflects nothing the eye could see. Heads of openings are open in
	# the collision model, so a mirror seen through a doorway always counts.
	var span=info.width*.5*.98
	for along in [-1.,-.5,0.,.5,1.]:
		var at=p+Vector3(along*span,0,.03).rotated(Vector3.UP,yaw)
		if not walled(camera.position,at): return false
	return true

func walled(from,to):
	var a=Vector3(from.x,1.,from.z)
	var b=Vector3(to.x,1.,to.z)
	for w in unit.blocks.values():
		if w.kind=="wall" and AABB(w.at-w.size*.5,w.size).intersects_segment(a,b)!=null: return true
	return false

func facing_mirror():
	# The mirror whose glass faces the eye and is on screen, nearest first. Glass in
	# another room counts only through a long sightline, so it pays a distance penalty.
	var best=-1
	var score=INF
	for i in panels.size():
		var info=panels[i][0]
		var p=vec(info.pos)
		var yaw=deg_to_rad(info.yaw)
		var q=(camera.position-p).rotated(Vector3.UP,-yaw)
		if q.z<=.08 or q.z>=9. or abs(q.x)>=4.:continue
		if hidden(info,p,yaw):continue
		var half=Vector3(info.width*.5,0,0).rotated(Vector3.UP,yaw)
		var tall=Vector3(0,info.get("height",.917)*.5,0)
		if not [p,p+half+tall,p-half+tall,p+half-tall,p-half-tall].any(func(c): return camera.is_position_in_frustum(c)):continue
		var s=q.length()+(0. if info.get("room","")==here else 2.5)
		if s<score:
			score=s
			best=i
	return best

func reflect_view():
	if panels.is_empty(): return
	var best=facing_mirror()
	if best!=active_mirror:
		if active_mirror>=0: panels[active_mirror][1].set_shader_parameter("live",0.)
		active_mirror=best
		if best>=0:
			var info=panels[best][0]
			# About a millimetre per texel, capped so phones keep a small target.
			var k=min(1000.,(640. if web else 1024.)/max(info.width,info.get("height",.917)))
			viewport.size=Vector2i(maxi(16,roundi(info.width*k)),maxi(16,roundi(info.get("height",.917)*k)))
			panels[best][1].set_shader_parameter("live",1.)
	if best<0:
		viewport.render_target_update_mode=SubViewport.UPDATE_DISABLED
		return
	var info=panels[best][0]
	var p=vec(info.pos)
	var yaw=deg_to_rad(info.yaw)
	var q=(camera.position-p).rotated(Vector3.UP,-yaw)
	var d=q.z
	# q is the eye in the mirror's own frame, so the frustum below never sees world axes.
	mirror.rotation.y=yaw+PI
	mirror.position=p+Vector3(q.x,q.y,-d).rotated(Vector3.UP,yaw)
	mirror.set_frustum(info.get("height",.917),Vector2(q.x,-q.y),d+.006,camera.far)
	viewport.render_target_update_mode=SubViewport.UPDATE_ONCE

func track_room():
	# Keep the HUD's room on the space the body actually entered, for any blueprint.
	var id=unit.room_id_at(camera.position)
	if id==here or id=="":return
	here=id
	if room_views.has(id) and unit.room_id_at(unit.viewpoints[view_index].pos)!=id:
		view_index=room_views[id]

func rail_lean():
	for rail in spec.rails:
		var outwards=Vector3(rail.outward[0],0,rail.outward[1])
		var offset=Vector3(rail.at[0],0,rail.at[1])-camera.position
		var dist=offset.dot(outwards)
		if dist>0 and dist<.65 and abs(offset.cross(outwards).y)<rail.width*.5:
			return outwards*.21*(1-smoothstep(.27,.65,dist))*smoothstep(.18,.68,-look.y)
	return Vector3.ZERO

func jump(i):
	habitat.leave()
	if i<0 or i>=unit.viewpoints.size():return
	view_index=i
	var v=unit.viewpoints[i]
	here=unit.room_id_at(v.pos)
	lean=Vector3.ZERO
	camera.position=v.pos
	if not capture:camera.position.y=unit.floor_height_at(v.pos)+1.57
	camera.look_at(v.target)
	camera.fov=v.fov if capture else (80 if web else 69)
	look=Vector2(camera.rotation.y,camera.rotation.x)
	if capture:camera.position+=rail_lean()
	stride.reset()

func shoot(path,only):
	DirAccess.make_dir_recursive_absolute(path)
	for i in spec.views.size():
		# Any view can be asked for in any period by its suffix.
		for t in 4:
			var id=spec.views[i][0]+["_morning","","_sunset","_night"][t]
			if not id in only and (only.size()>0 or t==0 or (t>1 and i>0)):continue
			jump(i)
			set_time(t)
			for j in (26 if i==0 or i==1 else 6):
				await RenderingServer.frame_post_draw
			var img=get_viewport().get_texture().get_image()
			if img.save_png(path+"/"+id+".png")!=OK:
				get_tree().quit(2)
				return
			print("CAPTURE ",id," ",img.get_size())
	# QA views of each mirror, only when named (mirror_0, mirror_1 ...): stand inside the
	# mirror's room, a little off axis, and look at the glass.
	for i in panels.size():
		var id="mirror_%d"%i
		if not id in only:continue
		var info=panels[i][0]
		var p=vec(info.pos)
		var out=Vector3(0,0,1).rotated(Vector3.UP,deg_to_rad(info.yaw))
		var eye=p+out*.6
		for d in [1.4,1.2,1.,.8,.6]:
			eye=p+out*d+out.cross(Vector3.UP)*.25*d
			if unit.room_id_at(eye)==info.get("room",unit.room_id_at(eye)):break
		jump(0)
		set_time(1)
		camera.position=Vector3(eye.x,unit.floor_height_at(eye)+1.5,eye.z)
		camera.look_at(p)
		camera.fov=70
		here=unit.room_id_at(camera.position)
		for j in 6:
			await RenderingServer.frame_post_draw
		var img=get_viewport().get_texture().get_image()
		if img.save_png(path+"/"+id+".png")!=OK:
			get_tree().quit(2)
			return
		print("MIRROR ",id," ",info.get("room","")," live ",active_mirror)
	await finish()

func _process(dt):
	if not building:return
	if not capture:track_room()
	if web:
		var state=[period,lit,habitat.closed,view_index]
		if state!=last_hud:
			last_hud=state
			host.sync(period,lit,habitat.closed,view_index)
		if hud_paused:return
	reflect_view()
	track_carried()
	if screen:screen.uv1_offset=Vector3(.075+.072*sin(Time.get_ticks_msec()*.00019),.072,0)
	if capture:return
	sharp.frame(dt)
	if feel.step(dt):return
	habitat.tick(dt,not splat.showing_splat)
	# Held keys turn at a steady rate, in radians per second.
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
		if splat.showing_splat or not unit.blocked(camera.position+delta,.184):camera.position+=delta
	stride.moved(camera.position-prev,max(.001,dt))
	if not splat.showing_splat:camera.position.y=unit.floor_height_at(camera.position)+1.57
	lean=Vector3.ZERO if splat.showing_splat else rail_lean()
	camera.position+=lean
	camera.rotation=Vector3(look.y,look.x,0)
	if host and show_map: host.place(camera.position.x,camera.position.z,look.x)

func _notification(what):
	if what == NOTIFICATION_APPLICATION_FOCUS_OUT:
		motion=Vector2.ZERO
		aim=Vector2.ZERO
		gaze=-1
		stick=-1

func _unhandled_input(e):
	if hud_paused or capture or not building or splat.showing_splat or feel.pointer(e):return
	if e is InputEventMouseButton and e.button_index!=MOUSE_BUTTON_LEFT:return
	if e is InputEventMouseButton or e is InputEventScreenTouch:
		var id=e.index if e is InputEventScreenTouch else -1
		if e.pressed:
			press_at=e.position
			pointer=id
		elif pointer==id:
			pointer=-2
			if press_at.distance_to(e.position)<10:
				var target=habitat.pick(e.position)
				if target!=null and habitat.seated==null and habitat.held==null:
					habitat.use(target)

func _input(e):
	if hud_paused or capture or not building or feel.input(e):return
	if e is InputEventScreenTouch:
		if e.pressed:
			if e.position.x < get_viewport().get_visible_rect().size.x * .42 and stick == -1:
				stick=e.index
				anchor=e.position
			elif gaze == -1:
				gaze=e.index
		else:
			if e.index == stick:
				motion=Vector2.ZERO
				stick=-1
			if e.index == gaze: gaze=-1
	if e is InputEventScreenDrag:
		if e.index == stick:
			motion=((e.position-anchor)/85.).limit_length()
		elif e.index == gaze:
			look.x-=e.relative.x*1.85/get_viewport().get_visible_rect().size.x
			look.y=clamp(look.y-e.relative.y*1.85/get_viewport().get_visible_rect().size.x,-1.48,1.43)
	if e is InputEventMouseMotion and e.button_mask&MOUSE_BUTTON_MASK_LEFT and stick==-1 and gaze==-1:
		look.x-=e.relative.x*.004
		look.y=clamp(look.y-e.relative.y*.004,-1.48,1.43)
	if e is InputEventKey and e.pressed and not e.echo:
		match e.keycode:
			KEY_F:
				if not splat.showing_splat: habitat.use(habitat.selected)
			KEY_E:
				waiting=false
				lit=not lit
				set_time(period)
			KEY_L:set_time((period+1)%4)
			KEY_C:habitat.closed=not habitat.closed
			KEY_TAB:
				if not web: toggle_splat()
			_:
				if e.keycode>=KEY_1 and e.keycode<=KEY_9:jump(e.keycode-KEY_1)

func toggle_splat():
	habitat.leave()
	# An optional photographic scan for review on the machine that holds it. Never exported.
	var base=OS.get_environment("MIRASA_SPLAT_DIR")
	if not spec.get("splat") or base=="":return
	base=base.path_join("")
	if not splat.splat_loaded:
		if not FileAccess.file_exists(base+"splat_viewpoints.json"):return
		if not splat.load_splat(base+"out/"+spec.splat+".compressed.ply"):return
		var compositor=Compositor.new()
		compositor.compositor_effects=[load("res://addons/gdgs/runtime/compositor/gaussian_compositor_effect.gd").new()]
		world.compositor=compositor
	splat.set_mode_splat(not splat.showing_splat)
	for l in lamps:l[0].visible=not splat.showing_splat
	if splat.showing_splat:
		lean=Vector3.ZERO
		var v=JSON.parse_string(FileAccess.get_file_as_string(base+"splat_viewpoints.json")).viewpoints[0]
		camera.position=vec(v.pos)
		camera.look_at(vec(v.look_at))
		look=Vector2(camera.rotation.y,camera.rotation.x)
	else:jump(0)

func test_walk():
	var motion=stride.move(0,1,0,1.78,.016)
	assert(motion.z<0 and motion.z>-.029)
	stride.moved(Vector3.ZERO,.016)
	assert(stride.velocity==Vector3.ZERO)
	# Reachability on a 5 cm orthogonal lattice using the actual walk radius.
	var start=unit.viewpoints[0].pos
	var queue=[Vector2i(roundi(start.x*20),roundi(start.z*20))]
	var seen={}
	var visited={}
	var errors=[]
	while queue.size():
		var q=queue.pop_back()
		if q in seen:continue
		var p=Vector3(q.x*.05,1.57,q.y*.05)
		seen[q]=not unit.blocked(p,.184)
		if not seen[q]:continue
		visited[unit.room_id_at(p)]=true
		for d in [Vector2i.LEFT,Vector2i.RIGHT,Vector2i.UP,Vector2i.DOWN]:
			queue.append(q+d)
	for r in spec.rooms:
		if not r.id in visited:errors.append(r.id)
	for v in unit.viewpoints:
		if unit.blocked(v.pos,.184):errors.append(v.id)
	for b in spec.colliders:
		if not unit.blocked(vec(b.at),.184):errors.append(b.id)
	for op in unit.openings:
		if op.kind not in ["arch","door"] or op.get("to_room","exterior")=="exterior":continue
		# An arch that a counter or a sofa closes. Every room is still checked above.
		if not op.get("passage",true):continue
		var p=Vector3(op.center,0,op.wall_coord) if op.wall_axis=="z" else Vector3(op.wall_coord,0,op.center)
		if unit.blocked(p,.184):errors.append(op.id)
	for path in spec.walks:
		var route=[]
		for i in range(1,path.size()):
			var a=Vector3(path[i-1][0],0,path[i-1][1])
			var b=Vector3(path[i][0],0,path[i][1])
			var steps=ceili(a.distance_to(b)*40)
			for j in range(steps+1):
				var p=a.lerp(b,float(j)/steps)
				var id=unit.room_id_at(p)
				if route.is_empty() or route.back()!=id:route.append(id)
				if unit.blocked(p,.184):
					errors.append(p)
					break
				# The HUD room follows the body: any room with a view must select one inside it.
				camera.position=p
				track_room()
				if room_views.has(id) and unit.room_id_at(unit.viewpoints[view_index].pos)!=id:
					errors.append("track "+id)
		print("WALK ",route)
	print("Room views ",room_views)
	print("Rooms ",visited," failures ",errors)
	for n in [viewport,mirror,camera,world,sun,splat,habitat,feel.audio,feel.measure,feel]:n.free()
	get_tree().quit(0 if errors.is_empty() else 1)
