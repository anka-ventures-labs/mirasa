extends Node3D
# The measuring mode of a home: when it may start, what the words are, and which furniture can be
# hidden. Pointing, the tape, the fit of furniture and their marks come from Atum World.
signal changed
signal notice(text: String)

const LAYER := 8
const KEEP := 3
# Size is width (local X) by depth (local Z), front on +Z. Access: any one side will do.
const PRESETS := [
	{"id":"queen","name":{"vi":"Giường Queen","en":"Queen bed"},"size":[1.6,2.],"height":.55,"clearance":.6,"access":["left","right"]},
	{"id":"king","name":{"vi":"Giường King","en":"King bed"},"size":[1.8,2.],"height":.55,"clearance":.6,"access":["left","right"]},
	{"id":"sofa","name":{"vi":"Sofa 3 chỗ","en":"3-seat sofa"},"size":[2.2,.95],"height":.85,"clearance":.6,"access":["front"]},
	{"id":"desk","name":{"vi":"Bàn làm việc","en":"Desk"},"size":[1.4,.7],"height":.75,"clearance":.6,"access":["front"]},
]

var unit
var habitat
var camera: Camera3D
var building: Node3D
var spec: Dictionary
var locale := "en"
var surfaces = preload("res://surfaces.gd").new()
var tape = preload("res://tape.gd").new()
var fit = preload("res://fit.gd").new()
var marks = preload("res://marks.gd").new()
var furniture := {}
# Everything that takes up space, as fit.gd wants it, with owner, kind and loose beside it.
var volumes := []

# ---------- mode ----------
var active := false
var tool := "tape"
var hidden := false
var concealed := []
var measures := []
var pin: Node3D
# ---------- fit ----------
var presets := PRESETS
var preset = null
var quarter := 0
var spot := Vector3.ZERO
var verdict := {}
var ghost: Node3D

func setup(frame, habitat_node, eye, model):
	unit=frame
	habitat=habitat_node
	camera=eye
	building=model
	spec=unit.spec
	var data=spec.get("measure",{})
	presets=data.get("presets",PRESETS)
	for f in spec.get("fixtures",[]):furniture[f.id]=true
	for p in spec.get("props",[]):furniture[p.id]=true
	marks.layer=LAYER
	add_child(marks)
	surfaces.floor_height=unit.floor_height_at
	surfaces.soft=drapes
	tape.surfaces=surfaces
	if data.has("surfaces"):surfaces.setup(building,data.surfaces,"res://"+data.surfaces.file)
	for v in data.get("volumes",[]):
		var low=habitat.v(v.min)
		var high=habitat.v(v.max)
		volumes.append({"at":(low+high)*.5,"size":high-low,"flush":v.kind=="wall","owner":v.owner,"kind":v.kind,"loose":v.loose})
	fit.floors=unit.floors
	fit.things=volumes
	fit.ceiling=spec.ceiling_height
	for a in habitat.items:
		if a.kind=="slider":
			var way=habitat.v(a.delta)
			var along=way.normalized()
			fit.panels.append({"at":habitat.v(a.at)-along*(a.width*.5-.06),"along":way,"size":along.abs()*a.width+Vector3(way.z,0,way.x).normalized().abs()*.09+Vector3.UP*2.})
		if a.kind!="door":continue
		var size=habitat.blockers[a.block].size
		fit.doors.append({"pivot":habitat.v(a.pivot),"at":a.original,"size":size,"angle":a.angle,"rotation":a.yaw})
		if a.entry:fit.entrance=habitat.v(a.at)

func available() -> bool:
	return surfaces.ready()

func ray(from: Vector3, along: Vector3) -> Dictionary:
	surfaces.unseen=[habitat.held.mesh] if habitat.held!=null else []
	var hit=surfaces.ray(from,along)
	hit.furniture=furniture.has(hit.get("owner",""))
	return hit if hit.has("position") else {}

func at_pixel(pixel: Vector2) -> Dictionary:
	return ray(camera.project_ray_origin(pixel),camera.project_ray_normal(pixel))

func drapes() -> Array:
	# The shader bends cloth beyond its mesh, so stand in the box it can reach right now.
	return spec.get("curtains",[]).map(func(c):
		var at=building.find_child(c.name,false,false).position
		var out=lerpf(.5,c.span+.02,clampf(maxf(habitat.travel,habitat.hem),0.,1.))
		var along=Vector3(-c.side*out,0,0) if c.axis=="x" else Vector3(0,0,-c.side*out)
		var into=Vector3(0,0,c.inward*.36) if c.axis=="x" else Vector3(-c.inward*.36,0,0)
		return {"name":c.name,"box":AABB(at,Vector3(0,c.height,0)).expand(at+along).expand(at+into)})

# ---------- mode ----------

func start() -> bool:
	if active:return true
	if habitat.seated!=null or habitat.easing!=null:
		notice.emit("Stand up to measure")
		return false
	if habitat.held!=null:
		notice.emit("Put the item down to measure")
		return false
	active=true
	habitat.quiet=true
	changed.emit()
	return true

func stop():
	if not active:return
	active=false
	habitat.quiet=false
	reveal()
	forget()
	if ghost:ghost.queue_free()
	ghost=null
	preset=null
	verdict={}
	quarter=0
	tool="tape"
	changed.emit()

func set_tool(name: String):
	if name not in ["tape","fit"]:return
	tool=name
	if tool=="fit" and preset==null and presets.size():choose(presets[0].id)
	dress()
	changed.emit()

func dress():
	# Each tool shows its own marks only. An old tape across a new bed says nothing.
	if ghost:ghost.visible=tool=="fit"
	if pin:pin.visible=tool=="tape"
	for m in measures:m.node.visible=tool=="tape"

func forget():
	tape.pending=null
	if pin:pin.queue_free()
	pin=null
	for m in measures:m.node.queue_free()
	measures.clear()

func wipe():
	if tool!="tape":return
	forget()
	changed.emit()

func tap(pixel: Vector2):
	var hit=at_pixel(pixel)
	if tool=="fit":
		if hit.get("floor",false):
			spot=hit.position
			settle()
		else:notice.emit("Tap a clear spot on the floor")
		return
	if hit.is_empty():notice.emit("Point at a surface")
	elif hit.glass:notice.emit("Glass cannot be measured")
	elif hit.soft:notice.emit("Curtains cannot be measured")
	else:add_point(hit)

# ---------- tape ----------

func add_point(hit):
	var line=tape.add(hit)
	if pin:pin.queue_free()
	pin=null
	if line.is_empty():pin=marks.pin(tape.pending.fine if tape.snap else hit.position)
	else:
		line.furniture=line.owners.any(func(o): return furniture.has(o))
		line.node=null
		measures.append(line)
		if measures.size()>KEEP:measures.pop_front().node.queue_free()
		draw(line)
	changed.emit()

func format(metres: float) -> String:
	var cm=roundi(metres*100.)
	var text="%.2f m · %d cm" % [cm*.01,cm]
	return text.replace(".",",") if locale=="vi" else text

func toggle_snap():
	tape.snap=not tape.snap
	for m in measures:draw(m)
	if pin:pin.position=tape.pending.fine if tape.snap else tape.pending.position
	changed.emit()

func set_locale(value: String):
	locale=value
	for m in measures:draw(m)
	changed.emit()

func draw(m):
	if m.node:m.node.free()
	var ends=tape.ends(m)
	m.node=marks.tape(ends[0],ends[1],format(tape.length(m)))
	m.node.visible=tool=="tape"

# ---------- loose furniture ----------

func can_hide() -> bool:
	return not spec.get("loose",[]).is_empty()

func set_hidden(on: bool):
	# Drawn geometry only. Every collider stays, so the caller stops the body from walking.
	if not active or on==hidden or not can_hide():return
	if not on:reveal()
	else:
		for item in spec.loose:conceal(building.find_child(item.node,false,false))
		for a in habitat.items:
			if a.kind!="move":continue
			# A prop goes with whatever it stands on now, not where it started.
			var p=habitat.point_for(a)
			for v in volumes:
				if v.loose and absf(p.x-v.at.x)<v.size.x*.5 and absf(p.z-v.at.z)<v.size.z*.5:
					conceal(a.mesh)
					break
		clear_out(true)
	if preset!=null:settle()
	changed.emit()

func conceal(node):
	if node and node.visible:
		node.visible=false
		concealed.append(node)

func reveal():
	for node in concealed:node.visible=true
	concealed.clear()
	clear_out(false)

func clear_out(on: bool):
	if on==hidden:return
	hidden=on
	fit.things=volumes.filter(func(v): return not v.loose) if on else volumes
	fit.changed()

# ---------- fit ----------

func choose(id: String):
	for p in presets:
		if p.id==id:preset=p
	if preset==null:return
	tool="fit"
	if ghost==null:
		var hit=at_pixel(camera.get_viewport().get_visible_rect().size*.5)
		var ahead=habitat.standing()-camera.basis.z.slide(Vector3.UP).normalized()*1.6
		spot=hit.position if hit.get("floor",false) else ahead if unit.floor_at(ahead) else habitat.standing()
	settle()

func rotate_ghost():
	if preset==null:return
	quarter=(quarter+1)%4
	settle()

func half() -> Vector2:
	return fit.half(preset,quarter)

func settle():
	var at=fit.settle(preset,spot,quarter)
	verdict=judge(at)
	if ghost:ghost.free()
	ghost=marks.piece(at,half(),preset.height,verdict)
	dress()
	changed.emit()

func judge(at: Vector3) -> Dictionary:
	# A home without a front door in its plan is entered where the visitor stands.
	if not habitat.items.any(func(a): return a.kind=="door" and a.entry):fit.entrance=habitat.standing()
	var found=fit.judge(preset,at,quarter)
	if found.reason=="taken":found.reason="furniture" if furniture.has(found.by.owner) else "wall"
	return found

# ---------- report ----------

func report() -> Dictionary:
	var out={"active":active,"tool":tool,"snap":tape.snap,"hidden":hidden,"can_hide":can_hide(),
		"pending":tape.pending!=null,"count":measures.size(),"text":"","metres":0.,"snapped":false,
		"furniture":false,"preset":"","state":"","reason":""}
	if measures.size():
		var m=measures.back()
		out.points=[]
		for p in tape.ends(m):out.points.append([p.x,p.y,p.z])
		out.metres=tape.length(m)
		out.text=format(out.metres)
		out.snapped=tape.snap and (m.sa!=m.a or m.sb!=m.b)
	if tool=="fit":
		# Every verdict compares against furniture whose sizes are estimates.
		out.furniture=true
		if preset!=null:
			out.preset=preset.id
			out.state=verdict.get("state","")
			out.reason=verdict.get("reason","")
	else:out.furniture=measures.any(func(m): return m.furniture) or (tape.pending!=null and tape.pending.furniture)
	return out
