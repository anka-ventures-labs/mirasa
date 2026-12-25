extends Node3D
# What the flat sounds like from where the body stands. This file decides what plays, how
# loud and where from. In a browser the HUD owns the only sound graph, because Godot's Web
# samples have no filters, and gets short updates. Elsewhere private players do the work.
# No shared bus is ever changed. Clips come from foundation/audio/synth.py.
const STRIDE := .62
const LEAK := 4.5
const PERIOD := .08

var unit
var habitat
var camera: Camera3D
var manifest = null
# The browser's window object, or null.
var page = null
var muted := false
var paused := false

var walked := 0.
var take := 0
var gen := RandomNumberGenerator.new()
var openings := []
var last := {}
var drawn := false
var age := 1.
var flowing := {}
# What was asked for last, for tests: gains by bed and a short log of events.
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
	var rooms={}
	for r in unit.spec.rooms:rooms[r.id]=r
	for a in habitat.items:
		if a.kind=="slider":openings.append([a,true])
		elif a.kind=="window":openings.append([a,false])
		elif a.kind=="door" and not a.entry:
			# An inner door to a loggia lets the city in as well.
			for op in unit.openings:
				if op.id==a.get("owner","") and rooms.get(op.from_room,{}).get("indoors",true)!=rooms.get(op.to_room,{}).get("indoors",true):
					openings.append([a,true])
	remember()
	if page==null:native()

func ready_to_play() -> bool:
	return manifest!=null

func clips(kind: String):
	# The HUD asks once it has a running context, so nothing is copied before that.
	if manifest==null or page==null or not kind in ["ogg","wav"]:return
	var bytes=FileAccess.get_file_as_bytes("res://"+manifest.files[kind].file)
	page.tourClips(kind,JSON.stringify(manifest),Marshalls.raw_to_base64(bytes))
	flowing.clear()
	age=PERIOD

func remember():
	for a in habitat.items:
		if a.kind in ["door","slider","window"]:last[a.node]=a.progress
	drawn=habitat.closed

func moved(distance: float, body: Vector3, stride: float):
	# One step for every 0.62 m the body really covered.
	walked+=distance
	if walked<STRIDE:return
	walked=fmod(walked,STRIDE)
	var room=unit.room_id_at(body)
	for r in unit.spec.rooms:
		if r.id!=room:continue
		take=(take+gen.randi_range(1,3))%4
		var side=.09*(1. if int(log.size())%2 else -1.)
		var surface=r.get("audio",{}).get("floor","tile")
		var soft=0.
		if manifest!=null and not surface in manifest.surfaces:
			# Carpet has no clip of its own: a much quieter wooden one.
			surface="wood"
			soft=-9.
		play("step_%s_%d" % [surface,take],body+Vector3.DOWN*1.4+camera.basis.x*side,
			soft+lerpf(-4.,0.,clampf(stride,0.,1.)),gen.randf_range(.94,1.06))
		return

func jumped():
	walked=0.
	remember()
	age=PERIOD

func tick(dt: float, body: Vector3):
	if manifest==null or paused:return
	for a in habitat.items:
		if a.kind in ["door","slider","window"]:
			var was=last[a.node]
			if was==a.progress:continue
			last[a.node]=a.progress
			var at=habitat.point_for(a)
			if a.kind=="door":
				if was in [0.,1.] or a.progress in [0.,1.]:play("latch",at,0. if a.progress in [0.,1.] else -5.)
			elif was in [0.,1.]:play("roll",at)
	if habitat.closed!=drawn:
		drawn=habitat.closed
		for a in habitat.items:
			if a.kind=="curtain":
				play("swish",a.point)
				break
	age+=dt
	if age<PERIOD:return
	age=0.
	level(body)
	for a in habitat.items:
		if a.kind in ["tap","shower"] and flowing.get(a.node,false)!=a.on:
			flowing[a.node]=a.on
			flow(a)

func level(body: Vector3):
	var room=unit.room_id_at(body)
	var kind=""
	var inside=unit.indoors(body)
	for r in unit.spec.rooms:
		if r.id==room:kind=r.kind
	var open=0. if inside else 1.
	for pair in openings:
		var a=pair[0]
		var gap=1.-a.progress if pair[1] else a.progress
		open=maxf(open,gap*clampf(1.-Vector2(body.x-habitat.v(a.at).x,body.z-habitat.v(a.at).z).length()/LEAK,0.,1.))
	var bath=kind in ["bathroom","wc","toilet"]
	# Shut windows still let a trace through, dull and far away.
	mix={"room":0. if bath or not inside else 1.,"bath":1. if bath else 0.,"breeze":lerpf(.05,1.,open),"open":open}
	if page:
		page.soundTick(camera.position.x,camera.position.y,camera.position.z,camera.rotation.y,mix.room,mix.bath,mix.breeze,open)
		return
	for name in ["room","bath"]:beds[name].volume_db=gain(name,mix[name])
	beds.breeze.volume_db=gain("breeze",0. if inside else 1.)
	var best=null
	for pair in openings:
		if best==null or habitat.v(pair[0].at).distance_to(body)<habitat.v(best.at).distance_to(body):best=pair[0]
	beds.leak.volume_db=gain("breeze",open if inside else 0.)
	if best:beds.leak.position=habitat.v(best.at)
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

# ---------- private native players ----------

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
	# The HUD silences its own graph in the same task that raises a pause reason.
	paused=on
	if page:return
	for p in beds.values():p.stream_paused=on
	if on:
		for p in shots:p.stop()

func set_muted(on: bool):
	muted=on
	age=PERIOD
	if page or not on:return
	for p in beds.values():p.volume_db=-80.
	for p in shots:p.stop()
