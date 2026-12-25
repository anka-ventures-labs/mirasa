extends SceneTree
# L7: does the player show the light exactly as it was baked?
#   godot --path <build>/MirasaAAA [--rendering-method gl_compatibility] --script <this file> -- <build>
# Compares UV2 and the lightmap pages after import with their files, and what
# surface.gdshader draws from known texels with the same sum done in floating point.
# Adds one entry per renderer to BUILD/light-shader.json for foundation/kit/light.py.
var problems := []
var shader := ShaderMaterial.new()

func _initialize(): run.call_deferred()

func srgb(v: float) -> float:
	v=clampf(v,0.,1.)
	return v*12.92 if v<=.0031308 else 1.055*pow(v,1./2.4)-.055

func linear(v: float) -> float:
	return v/12.92 if v<=.04045 else pow((v+.055)/1.055,2.4)

# Largest distance, in texels, between UV2 in the file and in the mesh that is drawn.
func moved(path: String, size: int) -> float:
	var data=FileAccess.get_file_as_bytes(path)
	var length=data.decode_u32(12)
	var doc=JSON.parse_string(data.slice(20,20+length).get_string_from_utf8())
	var start=28+length
	var read=func(number):
		var a=doc.accessors[number]
		var view=doc.bufferViews[a.bufferView]
		var at=start+int(view.get("byteOffset",0))
		var bytes=data.slice(at,at+int(view.byteLength))
		return bytes.to_int32_array() if a.type=="SCALAR" else bytes.to_float32_array()
	var gltf=GLTFDocument.new()
	var state=GLTFState.new()
	# The same flags as tour.gd.
	if gltf.append_from_buffer(data,"res://",state,8)!=OK:
		problems.append("the scene does not import")
		return INF
	var scene=gltf.generate_scene(state)
	var worst=0.
	var known={}
	for n in doc.nodes: known[n.name]=doc.meshes[n.mesh]
	for n in scene.find_children("*","MeshInstance3D",true,false):
		var prims=known[String(n.name)].primitives
		for i in prims.size():
			var given=prims[i].attributes
			if not given.has("TEXCOORD_1"): continue
			var uv=read.call(given.TEXCOORD_1)
			var index=read.call(prims[i].indices)
			var arrays=n.mesh.surface_get_arrays(i)
			var drawn=arrays[Mesh.ARRAY_TEX_UV2]
			var order=arrays[Mesh.ARRAY_INDEX]
			if drawn==null or index.size()!=order.size():
				problems.append("%s lost its UV2" % n.name)
				continue
			for c in index.size():
				# The importer turns each triangle over: corners 0, 2, 1.
				var from=index[c-c%3+[0,2,1][c%3]]
				worst=maxf(worst,maxf(absf(uv[2*from]-drawn[order[c]].x),absf(uv[2*from+1]-drawn[order[c]].y)))
	scene.free()
	return worst*size

func plain(code: Color, format) -> ImageTexture:
	var image=Image.create_empty(8,8,false,format)
	image.fill(code)
	return ImageTexture.create_from_image(image)

func run():
	var build=OS.get_cmdline_user_args()[0]
	var compat=RenderingServer.get_current_rendering_method()=="gl_compatibility"
	var frame=JSON.parse_string(FileAccess.get_file_as_string("res://unit_frame.json"))
	var tiers=frame.lightmap.tiers
	var tier="native" if tiers.has("native") else "web"
	for k in tiers[tier].scales.size():
		for kind in ["light%d","tint%d"]:
			var name=kind % k
			var shown=load("res://tex/%s.png" % name).get_image()
			var source=Image.load_from_file(build.path_join("light/%s/%s.png" % [tier,name]))
			if shown.has_mipmaps() or shown.is_compressed(): problems.append(name+" has mips or blocks")
			shown.convert(source.get_format())
			if shown.get_data()!=source.get_data(): problems.append(name+" changed on import")
	var uv=moved("res://unit.bin",int(tiers[tier].size))
	root.size=Vector2i(64,64)
	var env=Environment.new()
	env.background_mode=Environment.BG_COLOR
	env.background_color=Color.BLACK
	env.ambient_light_source=Environment.AMBIENT_SOURCE_DISABLED
	env.reflected_light_source=Environment.REFLECTION_SOURCE_DISABLED
	var eye=Camera3D.new()
	eye.environment=env
	eye.position.z=1.
	root.add_child(eye)
	eye.current=true
	# A tile with UV2 in the middle of the page.
	var tile=MeshInstance3D.new()
	var tool=SurfaceTool.new()
	tool.begin(Mesh.PRIMITIVE_TRIANGLES)
	for p in [Vector2(-1,-1),Vector2(-1,1),Vector2(1,1),Vector2(-1,-1),Vector2(1,1),Vector2(1,-1)]:
		tool.set_normal(Vector3.BACK)
		tool.set_uv(p)
		tool.set_uv2(Vector2(.5,.5)+p*.2)
		tool.add_vertex(Vector3(p.x,p.y,0)*2.)
	tool.generate_tangents()
	tile.mesh=tool.commit()
	root.add_child(tile)
	shader.shader=load("res://surface.gdshader")
	tile.material_override=shader
	var normal=plain(Color(.5,.5,1),Image.FORMAT_RGB8)
	var white=plain(Color.WHITE,Image.FORMAT_RGB8)
	var fixed={"albedo_map":white,"normal_map":normal,"orm_map":white,"rough":1.,"metal":0.,"atlas":1.}
	for name in fixed: shader.set_shader_parameter(name,fixed[name])
	var error=0.
	# code of sky, lamp, pool and openness; tint; scales; paint; strengths of sky and lamps
	var cases=[
		[[255,0,0,255],[255,255,255],Vector3(.5,1,5),.8,Vector3(1,1,1),Vector3.ZERO],
		[[0,200,0,255],[255,230,200],Vector3(.5,1,5),.7,Vector3(1,1,1),Vector3(.9,.8,.6)],
		[[0,0,90,255],[255,240,220],Vector3(.5,1,5),.8,Vector3(1,1,1),Vector3(1,.9,.7)],
		[[120,80,60,30],[250,255,240],Vector3(.6,1.1,4.8),.9,Vector3(.9,1,1.1),Vector3(1,.85,.7)],
		[[30,20,10,255],[255,255,255],Vector3(.6,1.1,4.8),.6,Vector3(.9,1,1.1),Vector3(3,2.6,2)],
		[[12,0,0,1],[200,220,255],Vector3(.6,1.1,4.8),.9,Vector3(.03,.04,.08),Vector3.ZERO],
		[[0,0,0,1],[255,255,255],Vector3(1,1,1),1.,Vector3(1,1,1),Vector3(3,3,3)],
		[[255,255,255,255],[255,255,255],Vector3(.2,.1,.05),1.,Vector3(1,1,1),Vector3(1,1,1)],
	]
	for number in cases.size():
		var c=cases[number]
		shader.set_shader_parameter("light_map",plain(Color8(c[0][0],c[0][1],c[0][2],c[0][3]),Image.FORMAT_RGBA8))
		shader.set_shader_parameter("tint_map",plain(Color8(c[1][0],c[1][1],c[1][2]),Image.FORMAT_RGB8))
		shader.set_shader_parameter("light_scale",c[2])
		shader.set_shader_parameter("tint",Color(c[3],c[3],c[3]))
		shader.set_shader_parameter("sky_light",c[4])
		shader.set_shader_parameter("lamp_light",c[5])
		# With real spots the pool must be left out, or it would light the room twice.
		for pooled in [0.,1.]:
			shader.set_shader_parameter("pooled",pooled)
			shader.set_shader_parameter("fill",.16*pooled)
			for i in 3: await process_frame
			await RenderingServer.frame_post_draw
			var image=root.get_texture().get_image()
			var got=image.get_pixel(image.get_width()/2,image.get_height()/2)
			var l=[0,1,2].map(func(k): return pow(c[0][k]/255.,2.)*c[2][k])
			# Where the pool is baked, so is the soft fill of the sky. A room no sky reaches gets none.
			var fill=.16*pooled*c[0][3]/255.*smoothstep(0.,.03,l[0])
			for k in 3:
				var want=srgb(linear(c[3])*(c[1][k]/255.*((l[0]+fill)*c[4][k]+l[1]*c[5][k])+pooled*l[2]*c[5][k]))
				var off=absf(got[k]-want)
				error=maxf(error,off)
				if not is_finite(got[k]) or off>.012:
					problems.append("case %d pooled %d channel %d shows %.4f, the reference is %.4f" % [number,pooled,k,got[k],want])
	var path=build.path_join("light-shader.json")
	var kept=JSON.parse_string(FileAccess.get_file_as_string(path)) if FileAccess.file_exists(path) else {}
	kept["gl_compatibility" if compat else "forward_plus"]={"glb":FileAccess.get_sha256("res://unit.bin"),"uv_texels":uv,"decode_error":error,"problems":problems}
	FileAccess.open(path,FileAccess.WRITE).store_string(JSON.stringify(kept," ")+"\n")
	print("LIGHT_SHADER ","OK" if problems.is_empty() else "FAILED"," UV2 moved ",snappedf(uv,.0001)," texels, colours within ",snappedf(error*255,.01)," codes ",problems)
	quit(1 if problems else 0)
