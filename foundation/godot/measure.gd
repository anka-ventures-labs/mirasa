extends Node3D
# What is under a finger, a two-tap metric tape, and furniture that shows if it would fit.
# Geometry comes from frame.measure (foundation/nav/surfaces.py), in unit metres.
signal changed
signal notice(text: String)

const RADIUS := .184
const LAYER := 8
const FAR := 40.
const KEEP := 3
const SNAP_DISTANCE := .03
const SNAP_ANGLE := deg_to_rad(3.)
const HEAD := 1.9
const AMBER := Color("ffb747")
const STATES := {"fits":Color("46d07f"),"tight":Color("ffb020"),"no":Color("ff5a4f")}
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

# ---------- surfaces ----------
var chunks := []
var file := ""
var furniture := {}
var first_use_ms := 0.

# ---------- mode ----------
var active := false
var tool := "tape"
var snap := true
var hidden := false
var concealed := []
var pending = null
var measures := []
var pin: MeshInstance3D
# ---------- fit ----------
var presets := PRESETS
var preset = null
var quarter := 0
var spot := Vector3.ZERO
var verdict := {}
var ghost: Node3D
var grids := {}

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
	if data.has("surfaces"):
		file="res://"+data.surfaces.file
		for c in data.surfaces.chunks:
			var node=building.find_child(c.node,false,false)
			if node==null:continue
			var low=habitat.v(c.min)
			chunks.append({"node":node,"owner":c.owner,"glass":c.glass,"first":int(c.first),"count":int(c.count),
				"box":AABB(low,habitat.v(c.max)-low).grow(.001),"mesh":null})

func available() -> bool:
	return not chunks.is_empty()

func triangles(c) -> TriangleMesh:
	# Read and indexed when a ray first enters its bounds, so nothing is paid at start.
	if c.mesh==null:
		var began=Time.get_ticks_usec()
		var f=FileAccess.open(file,FileAccess.READ)
		f.seek(c.first*12)
		c.mesh=TriangleMesh.new()
		c.mesh.create_from_faces(f.get_buffer(c.count*12).to_vector3_array())
		first_use_ms+=(Time.get_ticks_usec()-began)*.001
	return c.mesh

func ray(from: Vector3, along: Vector3, reach := FAR) -> Dictionary:
	# The first visible surface. Glass and curtains stop a ray but are not measurable, and
	# markers, ghosts, the city and walking colliders are not in the data at all.
	var best={}
	var distance=reach
	for c in chunks:
		if not c.node.visible or c.node==(habitat.held.mesh if habitat.held!=null else null):continue
		var back=c.node.transform.affine_inverse()
		var o=back*from
		var d=back.basis*along
		var enter=c.box.intersects_ray(o,d)
		if enter==null or (not c.box.has_point(o) and o.distance_to(enter)>distance):continue
		var hit=triangles(c).intersect_ray(o,d)
		if hit.is_empty():continue
		var span=o.distance_to(hit.position)
		if span>=distance:continue
		distance=span
		var normal=(c.node.transform.basis*hit.normal).normalized()
		best={"position":c.node.transform*hit.position,"normal":normal if normal.dot(along)<0. else -normal,
			"distance":span,"glass":c.glass,"curtain":false,"owner":c.owner,"node":c.node.name}
	for c in spec.get("curtains",[]):
		var at=drape(c).intersects_ray(from,along)
		if at!=null and from.distance_to(at)<distance:
			distance=from.distance_to(at)
			best={"position":at,"normal":-along,"distance":distance,"glass":false,"curtain":true,"owner":"","node":c.name}
	if best.is_empty():return best
	best.furniture=furniture.has(best.owner)
	var y=unit.floor_height_at(best.position)
	best.floor=not best.glass and not best.curtain and best.normal.y>.9 and not is_nan(y) and absf(best.position.y-y)<.03
	return best

func drape(c) -> AABB:
	# The shader bends cloth beyond its mesh, so stand in the box it can reach right now.
	var at=building.find_child(c.name,false,false).position
	var out=lerpf(.5,c.span+.02,clampf(maxf(habitat.travel,habitat.hem),0.,1.))
	var along=Vector3(-c.side*out,0,0) if c.axis=="x" else Vector3(0,0,-c.side*out)
	var into=Vector3(0,0,c.inward*.36) if c.axis=="x" else Vector3(-c.inward*.36,0,0)
	return AABB(at,Vector3(0,c.height,0)).expand(at+along).expand(at+into)

func at_pixel(pixel: Vector2) -> Dictionary:
	return ray(camera.project_ray_origin(pixel),camera.project_ray_normal(pixel))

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
	clear()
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

func clear():
	pending=null
	if pin:pin.queue_free()
	pin=null
	for m in measures:m.node.queue_free()
	measures.clear()
	if ghost:ghost.queue_free()
	ghost=null
	preset=null
	verdict={}
	quarter=0

func wipe():
	if tool=="tape":
		pending=null
		if pin:pin.queue_free()
		pin=null
		for m in measures:m.node.queue_free()
		measures.clear()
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
	elif hit.curtain:notice.emit("Curtains cannot be measured")
	else:add_point(hit)

# ---------- tape ----------

func edge_snap(hit) -> Vector3:
	# The inner corner line of two faces, when the finger is within 3 cm of it.
	var p=hit.position
	var out=hit.normal*.006
	var side=hit.normal.cross(Vector3.UP if absf(hit.normal.y)<.9 else Vector3.RIGHT).normalized()
	for along in [side,side.cross(hit.normal).normalized()]:
		var best=SNAP_DISTANCE
		var step=Vector3.ZERO
		for d in [along,-along]:
			var wall=ray(p+out,d,best)
			if wall.is_empty() or wall.glass or wall.curtain or absf(wall.normal.dot(hit.normal))>.1:continue
			best=wall.distance
			step=d*best
		p+=step
	return p

func axis_snap(a: Vector3, hit) -> Vector3:
	# Straight along one axis, when it was within 3 cm and 3 degrees, on the same face.
	var d=hit.position-a
	for axis in 3:
		var line=Vector3.ZERO
		line[axis]=d[axis]
		var off=(d-line).length()
		if off<1e-5 or off>SNAP_DISTANCE or line.length()<1e-3 or atan2(off,line.length())>SNAP_ANGLE:continue
		var there=a+line
		if absf((there-hit.position).dot(hit.normal))>.001:continue
		var again=ray(there+hit.normal*.02,-hit.normal,.03)
		if again.get("owner","?")==hit.owner and absf(again.distance-.02)<.001:return there
	return hit.position

func add_point(hit):
	hit.fine=edge_snap(hit)
	if pending==null:
		pending=hit
		pin=marker(.022)
		pin.position=hit.fine if snap else hit.position
		changed.emit()
		return
	var straight=hit.duplicate()
	straight.position=hit.fine
	var m={"a":pending.position,"b":hit.position,"sa":pending.fine,"sb":axis_snap(pending.fine,straight),
		"furniture":pending.furniture or hit.furniture}
	pending=null
	pin.queue_free()
	pin=null
	m.node=Node3D.new()
	add_child(m.node)
	measures.append(m)
	if measures.size()>KEEP:measures.pop_front().node.queue_free()
	draw(m)
	changed.emit()

func ends(m) -> Array:
	return [m.sa,m.sb] if snap else [m.a,m.b]

func span(m) -> float:
	return ends(m)[0].distance_to(ends(m)[1])

func format(metres: float) -> String:
	var cm=roundi(metres*100.)
	var text="%.2f m · %d cm" % [cm*.01,cm]
	return text.replace(".",",") if locale=="vi" else text

func toggle_snap():
	snap=not snap
	for m in measures:draw(m)
	if pin:pin.position=pending.fine if snap else pending.position
	changed.emit()

func set_locale(value: String):
	locale=value
	for m in measures:draw(m)
	changed.emit()

func paint(colour: Color, over := true) -> StandardMaterial3D:
	var mat=StandardMaterial3D.new()
	mat.shading_mode=BaseMaterial3D.SHADING_MODE_UNSHADED
	mat.albedo_color=colour
	mat.transparency=BaseMaterial3D.TRANSPARENCY_ALPHA
	mat.no_depth_test=over
	mat.disable_fog=true
	mat.render_priority=5
	mat.cull_mode=BaseMaterial3D.CULL_DISABLED
	return mat

func show_mesh(mesh: Mesh, mat: Material, parent: Node) -> MeshInstance3D:
	var n=MeshInstance3D.new()
	n.mesh=mesh
	n.material_override=mat
	n.layers=LAYER
	n.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	n.gi_mode=GeometryInstance3D.GI_MODE_DISABLED
	parent.add_child(n)
	return n

func marker(size: float, parent: Node = self) -> MeshInstance3D:
	var ball=SphereMesh.new()
	ball.radius=size
	ball.height=size*2.
	ball.radial_segments=16
	ball.rings=8
	return show_mesh(ball,paint(AMBER),parent)

func draw(m):
	for n in m.node.get_children():n.free()
	var pair=ends(m)
	var d=pair[1]-pair[0]
	if d.length()>.001:
		var along=d.normalized()
		var side=along.cross(Vector3.UP if absf(along.y)<.95 else Vector3.RIGHT).normalized()
		var basis=Basis(side,along.cross(side).normalized(),along)
		var bar=BoxMesh.new()
		bar.size=Vector3(.007,.007,d.length())
		show_mesh(bar,paint(AMBER),m.node).transform=Transform3D(basis,(pair[0]+pair[1])*.5)
		for p in pair:
			var cap=BoxMesh.new()
			cap.size=Vector3(.09,.09,.005)
			show_mesh(cap,paint(Color(AMBER,.85)),m.node).transform=Transform3D(basis,p)
	var text=Label3D.new()
	text.text=format(span(m))
	text.billboard=BaseMaterial3D.BILLBOARD_ENABLED
	text.no_depth_test=true
	text.fixed_size=true
	text.pixel_size=.0011
	text.font_size=40
	text.outline_size=16
	text.outline_modulate=Color(.05,.06,.08,.92)
	text.modulate=Color("fff3dc")
	text.render_priority=7
	text.outline_render_priority=6
	text.layers=LAYER
	text.position=(pair[0]+pair[1])*.5+Vector3.UP*.05
	m.node.add_child(text)

# ---------- loose furniture ----------

func can_hide() -> bool:
	return not spec.get("loose",[]).is_empty()

func set_hidden(on: bool):
	# Drawn geometry only. Every collider stays, so the caller stops the body from walking.
	if not active or on==hidden or not can_hide():return
	if not on:reveal()
	else:
		hidden=true
		for item in spec.loose:conceal(building.find_child(item.node,false,false))
		for a in habitat.items:
			if a.kind!="move":continue
			# A prop goes with whatever it stands on now, not where it started.
			var p=habitat.point_for(a)
			for v in volumes(true):
				if v.loose and p.x>v.min[0] and p.x<v.max[0] and p.z>v.min[2] and p.z<v.max[2]:
					conceal(a.mesh)
					break
	if preset!=null:settle()
	changed.emit()

func conceal(node):
	if node and node.visible:
		node.visible=false
		concealed.append(node)

func reveal():
	for node in concealed:node.visible=true
	concealed.clear()
	hidden=false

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
	var s=Vector2(preset.size[0],preset.size[1])*.5
	return s if quarter%2==0 else Vector2(s.y,s.x)

func toward(side: String) -> Vector2:
	var d={"front":Vector2(0,1),"back":Vector2(0,-1),"left":Vector2(-1,0),"right":Vector2(1,0)}[side]
	# A quarter turn about Y takes +Z to +X.
	for i in quarter:d=Vector2(d.y,-d.x)
	return d

func volumes(every := false) -> Array:
	return spec.get("measure",{}).get("volumes",[]).filter(func(v): return every or not (hidden and v.loose))

static func overlap(a: Rect2, v, grow := 0.) -> Vector2:
	# How deep a rectangle is inside a volume's footprint, on each axis.
	return Vector2(minf(a.end.x,v.max[0]+grow)-maxf(a.position.x,v.min[0]-grow),
		minf(a.end.y,v.max[2]+grow)-maxf(a.position.y,v.min[2]-grow))

func hits(r: Rect2, low: float, high: float, list: Array) -> Array:
	var found=[]
	for v in list:
		# Skirting stands a little proud of a wall.
		var d=overlap(r,v,.008 if v.kind=="wall" else 0.)
		if d.x>.002 and d.y>.002 and v.max[1]>low+.03 and v.min[1]<high:found.append([v,d])
	return found

func on_floor(r: Rect2, y: float) -> bool:
	# Rooms never overlap, so the parts of r inside floors of this height must add up to r.
	var area=0.
	for f in unit.floors:
		if absf(f.y-y)>.005:continue
		var part=r.intersection(Rect2(f.min_x,f.min_z,f.max_x-f.min_x,f.max_z-f.min_z))
		area+=part.get_area()
	return area>=r.get_area()-.0005

func settle():
	# A finger is not precise enough to stand a bed flush against a wall, so an overlap of
	# up to 15 cm is taken as "against it".
	var y=unit.floor_height_at(spot)
	var at=Vector2(spot.x,spot.z)
	var h=half()
	for i in 4:
		var found=hits(Rect2(at-h,h*2.),y,y+preset.height,volumes())
		if found.is_empty():break
		var push=Vector2.ZERO
		for item in found:
			var v=item[0]
			var d=item[1]
			var away=Vector2(signf(at.x-(v.min[0]+v.max[0])*.5),signf(at.y-(v.min[2]+v.max[2])*.5))
			var move=Vector2(away.x*d.x,0) if d.x<d.y else Vector2(0,away.y*d.y)
			if move.length()>push.length():push=move*(1.+.001/maxf(move.length(),.001))
		if (at+push-Vector2(spot.x,spot.z)).length()>.15:
			at=Vector2(spot.x,spot.z)
			break
		at+=push
	place(Vector3(at.x,y,at.y))

func place(at: Vector3):
	verdict=judge(at)
	verdict.at=at
	redraw()
	changed.emit()

func judge(at: Vector3) -> Dictionary:
	var y=unit.floor_height_at(at)
	var h=half()
	var r=Rect2(Vector2(at.x,at.z)-h,h*2.)
	var top=y+preset.height
	if is_nan(y):return {"state":"no","reason":"floor"}
	if top+.02>y+spec.ceiling_height:return {"state":"no","reason":"headroom"}
	for item in hits(r,y,top+.02,volumes()):
		var v=item[0]
		if v.min[1]>y+.3:return {"state":"no","reason":"headroom"}
		return {"state":"no","reason":"furniture" if furniture.has(v.owner) else "wall"}
	if not on_floor(r,y):return {"state":"no","reason":"floor"}
	if sweeps(r):return {"state":"no","reason":"door"}
	for side in preset.get("access",["front"]):
		var way=toward(side)
		var depth=float(preset.get("clearance",.6))
		var strip=Rect2(r.position+Vector2(minf(way.x,0),minf(way.y,0))*depth,r.size)
		if way.x!=0.:
			strip.position.x=r.end.x if way.x>0. else r.position.x-depth
			strip.size.x=depth
		else:
			strip.position.y=r.end.y if way.y>0. else r.position.y-depth
			strip.size.y=depth
		if not on_floor(strip,y) or not hits(strip,y,y+HEAD,volumes()).is_empty():continue
		if reaches(r,strip.get_center()):return {"state":"fits","reason":"","strip":strip}
	return {"state":"tight","reason":"access"}

func sweeps(r: Rect2) -> bool:
	# Everywhere a leaf can be, not just where it is now.
	for a in habitat.items:
		if a.kind=="slider":
			var way=habitat.v(a.delta)
			var size=way.normalized().abs()*a.width+Vector3(way.z,0,way.x).normalized().abs()*.09
			var middle=habitat.v(a.at)-way.normalized()*(a.width*.5-.06)
			var box=AABB(middle-size*.5,size).merge(AABB(middle+way-size*.5,size))
			if r.intersects(Rect2(box.position.x,box.position.z,box.size.x,box.size.z)):return true
		if a.kind!="door":continue
		var pivot=habitat.v(a.pivot)
		var size=habitat.blockers[a.block].size
		var long=maxf(size.x,size.z)+.03
		if not Rect2(pivot.x-long,pivot.z-long,long*2.,long*2.).intersects(r):continue
		var steps=ceili(absf(a.angle)/deg_to_rad(1.5))
		for i in range(steps+1):
			var turn=Basis(Vector3.UP,a.angle*i/steps)
			if leaf_hits(pivot+turn*(a.original-pivot),turn,size,r):return true
	return false

static func leaf_hits(at: Vector3, turn: Basis, size: Vector3, r: Rect2) -> bool:
	# Separating axes of a turned rectangle and an upright one. The leaf is 1 cm fatter, more
	# than its edge travels between two samples.
	var u=Vector2(turn.x.x,turn.x.z)
	var v=Vector2(turn.z.x,turn.z.z)
	var a=size.x*.5+.01
	var b=size.z*.5+.01
	var d=r.get_center()-Vector2(at.x,at.z)
	var h=r.size*.5
	return (absf(d.x)<h.x+a*absf(u.x)+b*absf(v.x) and absf(d.y)<h.y+a*absf(u.y)+b*absf(v.y)
		and absf(d.dot(u))<a+h.x*absf(u.x)+h.y*absf(u.y) and absf(d.dot(v))<b+h.x*absf(v.x)+h.y*absf(v.y))

# ---------- reach ----------

func ground() -> Dictionary:
	# Where a person could stand, from true volumes, with the leaves taken as openable. The
	# walking lattice cannot answer this once loose furniture is hidden.
	if grids.has(hidden):return grids[hidden]
	var c=.05
	var low=unit.bounds_min
	var w=ceili((unit.bounds_max.x-low.x)/c)+1
	var h=ceili((unit.bounds_max.z-low.z)/c)+1
	var open=PackedByteArray()
	open.resize(w*h)
	var g={"cell":c,"x":low.x,"z":low.z,"w":w,"h":h}
	for f in unit.floors:fill(g,open,Rect2(f.min_x,f.min_z,f.max_x-f.min_x,f.max_z-f.min_z),1)
	for v in volumes():
		if v.min[1]<HEAD and v.max[1]>.03:
			fill(g,open,Rect2(v.min[0],v.min[2],v.max[0]-v.min[0],v.max[2]-v.min[2]).grow(RADIUS),0)
	g.open=open
	grids[hidden]=g
	return g

static func fill(g, cells: PackedByteArray, r: Rect2, value: int):
	for z in range(maxi(1,ceili((r.position.y-g.z)/g.cell)),mini(g.h-2,floori((r.end.y-g.z)/g.cell))+1):
		for x in range(maxi(1,ceili((r.position.x-g.x)/g.cell)),mini(g.w-2,floori((r.end.x-g.x)/g.cell))+1):
			cells[z*g.w+x]=value

func reaches(r: Rect2, to: Vector2) -> bool:
	# One flood from the strip. It must arrive where people come in, or else where we stand.
	var g=ground()
	var cells=g.open.duplicate()
	fill(g,cells,r.grow(RADIUS),0)
	var start=roundi((to.y-g.z)/g.cell)*g.w+roundi((to.x-g.x)/g.cell)
	if cells[start]!=1:return false
	var home=habitat.standing()
	for a in habitat.items:
		if a.kind=="door" and a.entry:home=habitat.v(a.at)
	var near=1.
	var stack=PackedInt32Array([start])
	cells[start]=2
	while stack.size():
		var i=stack[stack.size()-1]
		stack.resize(stack.size()-1)
		@warning_ignore("integer_division")
		if Vector2(g.x+(i%g.w)*g.cell-home.x,g.z+(i/g.w)*g.cell-home.z).length()<near:return true
		for j in [i+1,i-1,i+g.w,i-g.w]:
			if cells[j]==1:
				cells[j]=2
				stack.append(j)
	return false

func redraw():
	if ghost:ghost.free()
	ghost=Node3D.new()
	add_child(ghost)
	ghost.position=verdict.at
	dress()
	var colour=STATES[verdict.state]
	var h=half()
	var size=Vector3(h.x*2.,preset.height,h.y*2.)
	var box=BoxMesh.new()
	box.size=size-Vector3(.004,.004,.004)
	show_mesh(box,paint(Color(colour,.36),false),ghost).position=Vector3.UP*(preset.height*.5+.002)
	# Edges read through furniture, so a blocked box can still be found.
	for axis in 3:
		for i in 4:
			var line=BoxMesh.new()
			line.size=Vector3.ONE*.012
			line.size[axis]=size[axis]
			var p=Vector3.ZERO
			p[(axis+1)%3]=size[(axis+1)%3]*(.5 if i%2 else -.5)
			p[(axis+2)%3]=size[(axis+2)%3]*(.5 if i>1 else -.5)
			show_mesh(line,paint(Color(colour,.95)),ghost).position=p+Vector3.UP*preset.height*.5
	if verdict.has("strip"):
		var pad=PlaneMesh.new()
		pad.size=verdict.strip.size
		var c=verdict.strip.get_center()
		show_mesh(pad,paint(Color(colour,.22),false),ghost).position=Vector3(c.x,verdict.at.y+.004,c.y)-verdict.at

# ---------- report ----------

func report() -> Dictionary:
	var out={"active":active,"tool":tool,"snap":snap,"hidden":hidden,"can_hide":can_hide(),
		"pending":pending!=null,"count":measures.size(),"text":"","metres":0.,"snapped":false,
		"furniture":false,"preset":"","state":"","reason":""}
	if measures.size():
		var m=measures.back()
		var points=ends(m)
		out.points=[]
		for p in points:out.points.append([p.x,p.y,p.z])
		out.metres=span(m)
		out.text=format(out.metres)
		out.snapped=snap and (m.sa!=m.a or m.sb!=m.b)
	if tool=="fit":
		# Every verdict compares against furniture whose sizes are estimates.
		out.furniture=true
		if preset!=null:
			out.preset=preset.id
			out.state=verdict.get("state","")
			out.reason=verdict.get("reason","")
	else:out.furniture=measures.any(func(m): return m.furniture) or (pending!=null and pending.furniture)
	return out
