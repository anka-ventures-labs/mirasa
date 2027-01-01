extends Node3D
# What the flat sounds like from where the body stands. This file decides what plays, how
# loud and where from. In a browser the HUD owns the only sound graph, because Godot's Web
# samples have no filters, and gets short updates. Elsewhere private players do the work.
# No shared bus is ever changed. Clips come from foundation/audio/synth.py.
const STRIDE := .62
const LEAK := 4.5
const PERIOD := .08
const IDLE_PERIOD := .40

var unit
var habitat
var camera: Camera3D
var manifest = null
var page = null
var muted := false
var paused := false

var walked := 0.
var take := 0
var gen := RandomNumberGenerator.new()
var rooms := {}
var openings := []
var door_items := []
var water_items := []
var curtain_pt = null
var last := {}
var drawn := false
var age := 1.
var dirty := true
var settle := 2
var last_cam := Vector3(INF, INF, INF)
var last_rot := Vector2(INF, INF)
var flowing := {}
var mix := {"room":0.,"bath":0.,"breeze":0.,"open":0.}
var log := []

var beds := {}
var streams := {}
var shots := []

func setup(frame, habitat_node, eye, window):
	unit=frame
	habitat=habitat_node
	camera=eye
	page=window
	gen.seed=7
	if not FileAccess.file_exists("res://audio.json"):return
	manifest=JSON.parse_string(FileAccess.get_file_as_string("res://audio.json"))
	for r in unit.spec.rooms:rooms[r.id]=r
	for a in habitat.items:
		var k: String=a.kind
		if k in ["door","slider","window"]:door_items.append(a)
		elif k in ["tap","shower"]:water_items.append(a)
		elif k=="curtain" and curtain_pt==null:curtain_pt=a.point
		if k=="slider":openings.append([a,true,habitat.v(a.at)])
		elif k=="window":openings.append([a,false,habitat.v(a.at)])
		elif k=="door" and not a.entry:
			for op in unit.openings:
				if op.id==a.get("owner","") and rooms.get(op.from_room,{}).get("indoors",true)!=rooms.get(op.to_room,{}).get("indoors",true):
					openings.append([a,true,habitat.v(a.at)])
	remember()
	if page==null:native()

func ready_to_play() -> bool:
	return manifest!=null

func clips(kind: String):
	if manifest==null or page==null or not kind in ["ogg","wav"]:return
	var bytes=FileAccess.get_file_as_bytes("res://"+manifest.files[kind].file)
	page.tourClips(kind,JSON.stringify(manifest),Marshalls.raw_to_base64(bytes))
	flowing.clear()
	dirty=true
	settle=2
	age=PERIOD

func remember():
	for a in door_items:last[a.node]=a.progress
	drawn=habitat.closed

func moved(distance: float, body: Vector3, stride: float):
	walked+=distance
	if walked<STRIDE:return
	walked=fmod(walked,STRIDE)
	var r=rooms.get(unit.room_id_at(body))
	if r==null:return
	take=(take+gen.randi_range(1,3))%4
	var side=.09*(1. if int(log.size())%2 else -1.)
	var surface=r.get("audio",{}).get("floor","tile")
	var soft=0.
	if manifest!=null and not surface in manifest.surfaces:
		surface="wood"
		soft=-9.
	play("step_%s_%d" % [surface,take],body+Vector3.DOWN*1.4+camera.basis.x*side,
		soft+lerpf(-4.,0.,clampf(stride,0.,1.)),gen.randf_range(.94,1.06))

func jumped():
	walked=0.
	remember()
	dirty=true
	settle=2
	age=PERIOD

func tick(dt: float, body: Vector3, heartbeat := true):
	if manifest==null or paused:return
	for a in door_items:
		var was=last[a.node]
		if was==a.progress:continue
		last[a.node]=a.progress
		dirty=true
		var at=habitat.point_for(a)
		if a.kind=="door":
			if was in [0.,1.] or a.progress in [0.,1.]:play("latch",at,0. if a.progress in [0.,1.] else -5.)
		elif was in [0.,1.]:play("roll",at)
	if habitat.closed!=drawn:
		drawn=habitat.closed
		if curtain_pt!=null:play("swish",curtain_pt)
	age+=dt
	if age<PERIOD:return
	for a in water_items:
		if flowing.get(a.node,false)!=a.on:
			flowing[a.node]=a.on
			flow(a)
	var cp:=camera.position
	var cr:=Vector2(camera.rotation.y,camera.rotation.x)
	var moved_cam:=cp.distance_squared_to(last_cam)>1e-6 or absf(cr.x-last_rot.x)>1e-4 or absf(cr.y-last_rot.y)>1e-4
	if dirty or moved_cam:
		dirty=false
		settle=2
		last_cam=cp
		last_rot=cr
	if settle>0:
		settle-=1
		age=0.
		level(body)
	elif page and heartbeat and age>=IDLE_PERIOD:
		age=0.
		page.soundTick(cp.x,cp.y,cp.z,cr.x,mix.room,mix.bath,mix.breeze,mix.open)

func level(body: Vector3):
	var r=rooms.get(unit.room_id_at(body))
	var kind: String=r.kind if r!=null else ""
	var inside: bool=r.get("indoors",true) if r!=null else unit.indoors(body)
	var open=0. if inside else 1.
	for pair in openings:
		var a=pair[0]
		var gap=1.-a.progress if pair[1] else a.progress
		var p: Vector3=pair[2]
		open=maxf(open,gap*clampf(1.-Vector2(body.x-p.x,body.z-p.z).length()/LEAK,0.,1.))
	var bath=kind in ["bathroom","wc","toilet"]
	# Shut windows still let a trace through, dull and far away.
	mix={"room":0. if bath or not inside else 1.,"bath":1. if bath else 0.,"breeze":lerpf(.05,1.,open),"open":open}
	if page:
		page.soundTick(camera.position.x,camera.position.y,camera.position.z,camera.rotation.y,mix.room,mix.bath,mix.breeze,open)
		return
	for name in ["room","bath"]:beds[name].volume_db=gain(name,mix[name])
	beds.breeze.volume_db=gain("breeze",0. if inside else 1.)
	var best_at=null
	var best_d:=INF
	for pair in openings:
		var p: Vector3=pair[2]
		var d:=p.distance_squared_to(body)
		if d<best_d:best_d=d;best_at=p
	beds.leak.volume_db=gain("breeze",open if inside else 0.)
	if best_at!=null:beds.leak.position=best_at
	beds.leak.attenuation_filter_cutoff_hz=lerpf(350.,9000.,open)

func gain(name: String, amount: float) -> float:
	return -80. if amount<=0. or muted else manifest.clips[name].gain_db+linear_to_db(amount)

func play(name: String, at: Vector3, trim := 0., rate := 1.):
	log.append(name)
	if log.size()>64:log.pop_front()
	if manifest==null or paused:return
	if page:
		page.soundEvent(name,at.x,at.y,at.z,trim,rate)
		return
	if muted:return
	for p in shots:
		if p.playing:continue
		p.stream=streams[name]
		p.position=at
		p.pitch_scale=rate
		p.volume_db=manifest.clips[name].gain_db+trim
		p.play()
		return

func flow(a):
	var at=habitat.v(a.at)
	if page:page.soundLoop(a.node,a.kind,a.on,at.x,at.y,at.z)
	elif a.on:
		var p=speaker(streams[a.kind])
		p.position=at
		p.volume_db=gain(a.kind,1.)
		p.play()
		beds[a.node]=p
	elif beds.has(a.node):
		beds[a.node].queue_free()
		beds.erase(a.node)

func speaker(stream) -> AudioStreamPlayer3D:
	var p=AudioStreamPlayer3D.new()
	p.stream=stream
	p.unit_size=2.2
	p.max_distance=18.
	add_child(p)
	return p

func native():
	var bytes=FileAccess.get_file_as_bytes("res://"+manifest.files.ogg.file)
	for name in manifest.clips:
		var c=manifest.clips[name]
		var stream=AudioStreamOggVorbis.load_from_buffer(bytes.slice(int(c.ogg[0]),int(c.ogg[0]+c.ogg[1])))
		if c.has("loop"):
			stream.loop=true
			stream.loop_offset=c.loop.ogg[0]*2.
		streams[name]=stream
	for name in ["room","bath","breeze"]:
		var p=AudioStreamPlayer.new()
		p.stream=streams[name]
		p.volume_db=-80.
		add_child(p)
		p.play()
		beds[name]=p
	beds.leak=speaker(streams.breeze)
	beds.leak.volume_db=-80.
	beds.leak.play()
	for i in 6:shots.append(speaker(null))

func set_paused(on: bool):
	paused=on
	if page:return
	for p in beds.values():p.stream_paused=on
	if on:
		for p in shots:p.stop()

func set_muted(on: bool):
	muted=on
	dirty=true
	settle=2
	age=PERIOD
	if page or not on:return
	for p in beds.values():p.volume_db=-80.
	for p in shots:p.stop()
