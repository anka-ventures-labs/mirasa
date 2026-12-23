extends Node3D
# Walking feel, tap-to-walk, sound and measuring, attached to tour.gd in a few lines.
# tour.gd keeps the scene, the lighting and its input state. While no photo scan is shown, step() moves the camera.
#
# The body is one point: collision, doors, sound and paths all use it. Bob and the lean over
# a rail are added to the camera afterwards and never feed back.
const RADIUS := .184
const HEIGHT := 1.57
const WALK := 1.25
const HURRY := 1.78
const TAP := 10.
const STRIDE := .62
const BOB := Vector2(.004,.010)
const LAYER := 8

signal notice(text: String)

var tour = null
var nav = preload("res://pathfind.gd").new()
var audio = preload("res://audio.gd").new()
var measure = preload("res://measure.gd").new()
var pace := WALK
var reduced := false
var hud := false
var body := Vector3.ZERO
var drawn := Vector3.ZERO
var phase := 0.
var looked := -10000
var ring: MeshInstance3D
var ring_life := 0.
var touches := {}
var spoiled := false

func setup(player):
	tour=player
	name="Feel"
	pace=float(tour.spec.get("feel",{}).get("walk_speed",WALK))
	for part in [audio,measure]:add_child(part)
	var h=tour.habitat
	nav.setup(tour.unit,h)
	measure.setup(tour.unit,h,tour.camera,tour.building)
	audio.setup(tour.unit,h,tour.camera,tour.host.window if tour.host else null)
	nav.finished.connect(walk_over)
	measure.changed.connect(tell)
	measure.notice.connect(say)
	h.pose_changed.connect(func():
		if h.seated==null:body=h.return_pose.origin
		drawn=tour.camera.position)
	h.left.connect(func():
		stop_walking()
		measure.stop()
		audio.jumped())
	body=tour.camera.position
	drawn=body
	h.body=body
	ring=destination()
	add_child(ring)
	set_reduced("--reduced-motion" in OS.get_cmdline_user_args())
	audio.set_paused(tour.hud_paused)
	if tour.host and tour.host.window.attachFeel!=null:
		hud=true
		tour.host.window.attachFeel(JSON.stringify({"walk":nav.ready,"audio":audio.ready_to_play(),
			"measure":measure.available(),"hide":measure.can_hide(),
			"presets":measure.presets.map(func(p): return {"id":p.id,"name":p.name})}))

func set_reduced(on: bool):
	reduced=on
	tour.habitat.pose_time=0. if on else tour.habitat.POSE_TIME

# ---------- the page ----------

func command(args) -> bool:
	# True when the verb belongs to this file and tour.gd should not look at it.
	if tour==null:return false
	match args[0]:
		"tap":tap(Vector2(args[1],args[2])*get_viewport().get_visible_rect().size)
		"measure":
			if args[1]:
				stop_walking()
				measure.start()
				tell()
			else:measure.stop()
		"tool":use_tool(str(args[1]),str(args[2]))
		"env":
			measure.set_locale(str(args[1]))
			set_reduced(bool(args[2]))
		"clips":audio.clips(str(args[1]))
		"use":
			stop_walking()
			return measure.active
		"pause":
			if args[1]:
				stop_walking()
				touches.clear()
			audio.set_paused(args[1])
			return false
		"look","aim":
			if args[1]!=0 or args[2]!=0:looked=Time.get_ticks_msec()
			return false
		_:return false
	return true

func use_tool(tool: String, value: String):
	if not measure.active:return
	match tool:
		"tape":measure.set_tool("tape")
		"fit":
			if value=="":measure.set_tool("fit")
			else:measure.choose(value)
		"rotate":measure.rotate_ghost()
		"snap":measure.toggle_snap()
		"clear":measure.wipe()
		"hide":
			stop_walking()
			measure.set_hidden(not measure.hidden)

func tell():
	if hud:tour.host.window.measureState(JSON.stringify(measure.report()))

func say(text: String):
	notice.emit(text)
	if hud:tour.host.window.showNotice(text)

# ---------- taps ----------

func input(e) -> bool:
	# Before tour._input. Only keys are ever consumed: drags still turn the view there.
	if tour==null or tour.hud_paused:return false
	if e is InputEventScreenDrag or (e is InputEventMouseMotion and e.button_mask&MOUSE_BUTTON_MASK_LEFT):
		if e is InputEventMouseMotion or e.index!=tour.stick:looked=Time.get_ticks_msec()
		var id=e.index if e is InputEventScreenDrag else -1
		if touches.has(id) and touches[id].distance_to(e.position)>TAP:spoiled=true
	if tour.web or not e is InputEventKey or not e.pressed or e.echo:return false
	match e.keycode:
		KEY_T:
			if measure.active:measure.stop()
			else:
				stop_walking()
				measure.start()
		KEY_N:audio.set_muted(not audio.muted)
		KEY_ESCAPE:
			if not measure.active:return false
			measure.stop()
		_:return false
	return true

func pointer(e) -> bool:
	# In place of the tap handler in tour._unhandled_input. The HUD owns taps in a page.
	if tour==null:return false
	if tour.web:return hud
	if not (e is InputEventScreenTouch or (e is InputEventMouseButton and e.button_index==MOUSE_BUTTON_LEFT)):return true
	if e.device==InputEvent.DEVICE_ID_EMULATION:return true
	var id=e.index if e is InputEventScreenTouch else -1
	if e.pressed:
		spoiled=not touches.is_empty()
		touches[id]=e.position
	elif touches.has(id):
		var from=touches[id]
		touches.erase(id)
		if e.is_canceled():spoiled=true
		if touches.is_empty() and not spoiled and from.distance_to(e.position)<=TAP:tap(e.position)
	return true

func tap(pixel: Vector2):
	# Measuring first, then an object in reach, then the floor. Whatever is in front counts:
	# a tap on a sofa, a pane, a shut door or a wall never walks to the floor behind it.
	var h=tour.habitat
	if tour.hud_paused or h.easing!=null or h.seated!=null or h.held!=null or tour.splat.showing_splat:return
	if measure.active:
		measure.tap(pixel)
		return
	var hit=measure.at_pixel(pixel)
	var item=h.pick(pixel)
	if item!=null and hit.get("floor",false) and item.kind in ["sit","lie","door"]:
		# These are big and solid. Seeing the floor there means the finger is beside them.
		item=null
	if item!=null and not hit.is_empty() and not hit.curtain and hit.distance<h.point_for(item).distance_to(tour.camera.position)-.75:
		item=null
	if item!=null:
		stop_walking()
		h.use(item)
	elif hit.get("floor",false):walk_to(hit.position)

func walk_to(point: Vector3) -> bool:
	if not nav.ready:return false
	stop_walking()
	if not nav.go(body,point):
		mark(point,false)
		return false
	mark(nav.goal,true)
	return true

func stop_walking():
	if nav.active():nav.cancel()
	ring_life=0.
	if ring:ring.visible=false

func walk_over(result: String):
	if result=="arrived":ring_life=minf(ring_life,.25)
	else:mark(nav.goal,false)
	if result=="door":say("Open door first")

func destination() -> MeshInstance3D:
	var tool=SurfaceTool.new()
	tool.begin(Mesh.PRIMITIVE_TRIANGLE_STRIP)
	for i in 49:
		var d=Vector3(cos(TAU*i/48.),0,sin(TAU*i/48.))
		tool.add_vertex(d*.18)
		tool.add_vertex(d*.145)
	var n=MeshInstance3D.new()
	n.mesh=tool.commit()
	var mat=StandardMaterial3D.new()
	mat.shading_mode=BaseMaterial3D.SHADING_MODE_UNSHADED
	mat.cull_mode=BaseMaterial3D.CULL_DISABLED
	mat.transparency=BaseMaterial3D.TRANSPARENCY_ALPHA
	mat.disable_fog=true
	n.material_override=mat
	n.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	n.gi_mode=GeometryInstance3D.GI_MODE_DISABLED
	# Off layer 1, so no mirror shows it.
	n.layers=LAYER
	n.visible=false
	return n

func mark(point: Vector3, good: bool):
	ring.position=point+Vector3.UP*.002
	ring.material_override.albedo_color=Color(1,1,1,.92) if good else Color("ffb020")
	ring.visible=true
	ring_life=INF if good else 1.2

# ---------- the body ----------

func step(dt: float) -> bool:
	# One frame of looking, walking and drawing. False hands the frame to tour.gd.
	if tour==null:return false
	var h=tour.habitat
	var camera=tour.camera
	if tour.splat.showing_splat:
		stop_walking()
		measure.stop()
		h.body=null
		return false
	if h.seated==null and h.easing==null and camera.position!=drawn:
		# Someone else moved the camera: a jump, or a test.
		body=camera.position
		drawn=body
		tour.stride.reset()
	h.body=body
	h.tick(dt,true)
	var turn=Vector2(int(Input.is_physical_key_pressed(KEY_LEFT))-int(Input.is_physical_key_pressed(KEY_RIGHT)),
		int(Input.is_physical_key_pressed(KEY_UP))-int(Input.is_physical_key_pressed(KEY_DOWN)))-tour.aim
	if turn!=Vector2.ZERO:looked=Time.get_ticks_msec()
	tour.look.x+=turn.x*1.85*dt
	tour.look.y=clampf(tour.look.y+turn.y*1.25*dt,-1.48,1.43)
	if h.easing!=null or h.seated!=null:
		if nav.active():stop_walking()
		if h.easing==null:
			camera.rotation=Vector3(tour.look.y,tour.look.x,0)
			drawn=camera.position
		audio.tick(dt,camera.position)
		place()
		return true
	travel(minf(dt,.066))
	camera.position=body
	tour.lean=Vector3.ZERO
	camera.position=body+tour.rail_lean()+bob()
	camera.rotation=Vector3(tour.look.y,tour.look.x,0)
	drawn=camera.position
	audio.tick(dt,body)
	if ring.visible and ring_life<INF:
		ring_life-=dt
		if ring_life<=0.:ring.visible=false
	place()
	return true

func place():
	if tour.host and tour.show_map:tour.host.place(body.x,body.z,tour.look.x)

func wanted() -> Vector2:
	# Right and forward, from keys and either stick.
	var stick=tour.motion
	# A finger that lands on the left of the picture is a tap until it has moved 10 px.
	if tour.stick!=-1 and stick.length()*85.<TAP*(DisplayServer.screen_get_scale() if tour.web else 1.):stick=Vector2.ZERO
	return Vector2(int(Input.is_key_pressed(KEY_D))-int(Input.is_key_pressed(KEY_A))+stick.x,
		int(Input.is_key_pressed(KEY_W))-int(Input.is_key_pressed(KEY_S))-stick.y)

func travel(dt: float):
	var stride=tour.stride
	var by=wanted()
	var fast=HURRY if Input.is_key_pressed(KEY_SHIFT) else pace
	if by!=Vector2.ZERO:stop_walking()
	# Furniture that is only hidden is still there. Nobody walks through what they cannot see.
	if measure.hidden:by=Vector2.ZERO
	var change
	nav.think(body)
	var way=nav.steer(body)
	if way!=Vector3.ZERO:
		if Time.get_ticks_msec()-looked>350:tour.look.x=nav.yaw_step(tour.look.x,way,dt)
		# Feet follow the path exactly. Momentum along it stays, sideways drift goes.
		stride.velocity=way*stride.velocity.length()
		var left=Vector2(nav.goal.x-body.x,nav.goal.z-body.z).length()
		change=stride.move(atan2(-way.x,-way.z),1,0,fast*clampf(left/.3,.3,1.),dt)
		var next=nav.path[nav.index]
		change=change.limit_length(maxf(.001,Vector2(next.x-body.x,next.z-body.z).length()))
	else:change=stride.move(tour.look.x,by.y,by.x,fast,dt)
	var was=body
	body=advance(body,change)
	var did=Vector2(body.x-was.x,body.z-was.z).length()
	stride.moved(body-was,maxf(.001,dt))
	nav.walked(body,change.length(),did,dt)
	body.y=tour.unit.floor_height_at(body)+HEIGHT
	phase=fmod(phase+did/STRIDE,2.)
	audio.moved(did,body,stride.stride)

func advance(from: Vector3, change: Vector3) -> Vector3:
	var at=from
	for part in [Vector3(change.x,0,0),Vector3(0,0,change.z)]:
		if part!=Vector3.ZERO and not tour.unit.blocked(at+part,RADIUS):at+=part
	# One axis at a time stops dead on a leaf that stands at an angle. Slide along it then.
	if change.length()<1e-5 or at.distance_to(from)>change.length()*.7:return at
	for b in tour.unit.blocks.values():
		if not b.has("rotation") or not nav.crosses(b,from,from+change,RADIUS):continue
		for axis in [Vector3.RIGHT,Vector3.BACK]:
			var along=axis.rotated(Vector3.UP,b.rotation)
			var slide=from+along*change.dot(along)
			if slide.distance_to(from)>at.distance_to(from)+1e-6 and nav.clear(from,slide,RADIUS) and not tour.unit.blocked(slide,RADIUS):at=slide
	return at

func bob() -> Vector3:
	# Lowest as each foot lands, which is when the step sounds.
	if reduced:return Vector3.ZERO
	var amount=tour.stride.stride
	var side=Vector3.RIGHT.rotated(Vector3.UP,tour.look.x)
	return amount*(Vector3.UP*-BOB.y*cos(TAU*phase)+side*BOB.x*sin(PI*phase))

func _notification(what):
	if what==NOTIFICATION_APPLICATION_FOCUS_OUT and tour!=null:
		stop_walking()
		touches.clear()
