extends "handling.gd"
# What a home adds to the shared doors, curtains, seats and things to lift (foundation/atum/handling):
# a television, the button of the Mac app, and its words.
var film: StandardMaterial3D
var focus: Button
var playing := true
var source_color: Color
var is_web := OS.has_feature("web")
var last_prompt := ""
var thin := [] # Sheers, which the day shines through

func setup(model, data, blocks, eye, screen=null):
	film=screen
	if film: source_color=film.albedo_color
	words.slider=["Open balcony","Close balcony"]
	radius.tv=.76
	reaches.tv=3.9
	weave=data_texture(model)
	for c in data.get("curtains",[]):
		c.front=-c.inward if c.axis=="z" else c.inward
		c.daylight=true
	super(model,data,blocks,eye)
	thin=panels.filter(func(cloth): return cloth.get_shader_parameter("sheer"))
	var start=data.get("start",{})
	if start.get("curtains","")=="drawn":
		closed=true
		travel=1.
		hem=1.
		for cloth in panels:
			for key in ["draw","hem"]: cloth.set_shader_parameter(key,0. if cloth in still else 1.)
	if film and start.get("television","")=="off": act({"kind":"tv"})
	for a in items:
		if a.kind=="door": a.shut=a.entry
		# It is lit and checked as drawn, and only a visit starts with it shut.
		if a.get("rests","")=="shut":
			a.on=true
			animate_leaf(a,1.)
	if is_web: return
	focus=Button.new()
	focus.focus_mode=Control.FOCUS_NONE
	focus.set_anchors_preset(Control.PRESET_CENTER)
	focus.add_theme_font_size_override("font_size",22)
	focus.custom_minimum_size=Vector2(238,56)
	focus.position=Vector2(-119,128)
	focus.visible=false
	focus.pressed.connect(func(): use(selected))
	var layer=CanvasLayer.new()
	add_child(layer)
	layer.add_child(focus)

func data_texture(model):
	for c in model.get_children():
		if c is MeshInstance3D:
			for i in c.mesh.get_surface_count():
				var mat=c.mesh.surface_get_material(i)
				if mat.resource_name=="grey": return mat.albedo_texture
	return null

func describe(a) -> String:
	return ("TV off" if playing else "TV on") if a.kind=="tv" else ""

func act(a) -> void:
	if a.kind!="tv": return
	playing=not playing
	film.emission_enabled=playing
	film.albedo_color=source_color if playing else Color.BLACK

func tick(dt,enabled):
	super(dt,enabled)
	if is_web or focus==null: return
	var vis: bool=enabled and prompt!=""
	if focus.visible!=vis: focus.visible=vis
	if vis and prompt!=last_prompt:
		last_prompt=prompt
		focus.text="F   "+prompt
