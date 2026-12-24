extends Node3D
## Doors, sliding panels, windows, curtains, taps, seats and things to pick up, in a room that
## was built elsewhere. Metres, Y up, every point in the space of this node's parent.
##
## The host calls `setup()` once and `tick()` every frame, shows `prompt`, and calls
## `use(selected)` when the player acts. Extend `radius`, `words`, `act()` for kinds of its own.
signal pose_changed
## Emitted by leave(), so whoever steers the walker can drop what it was doing on a jump.
signal left
signal prompt_changed(text: String)

## What the prompt says. "%s" is the kind, for things that run.
var words := {
	"stand": "Stand up", "place": "Place here", "return": "Put back", "lift": "Pick up",
	"sit": "Sit down", "lie": "Lie down",
	"door": ["Open door", "Close door"], "window": ["Open window", "Close window"],
	"slider": ["Open sliding door", "Close sliding door"],
	"curtain": ["Draw curtains", "Open curtains"], "run": ["Start %s", "Stop %s"],
}
## How far from its point each kind can be aimed at, and from how far away.
var radius := {"move":.13,"door":.47,"window":.66,"slider":.53,"lie":1.,"sit":.37,"shower":.66,"tap":.29,"curtain":.3}
var reaches := {}
const REACH := 2.75
## Half the walker's width. A leaf stops rather than sweep through them.
var girth := .184
## Thinnest collider of a sliding panel, and how far a thing may graze a wall it stands against.
const PANEL := .09
const GRAZE := .005
## Cloth that a curtain's plain materials are woven from, and the material names drawn sheer.
var weave: Texture2D
var sheer := ["sheer"]
# World-space GLB batches, metres, Y up.
var items := []
## The materials of all curtains, and those among them that stay gathered while the sheers before them draw.
var panels := []
var still := []
var blockers := {}
var camera: Camera3D
var prompt := ""
var selected = null
var seated = null
var held = null
# Sitting, lying and standing up travel for this long. Zero cuts, for reduced motion.
const POSE_TIME := .4
# Kept between the travelling eye and every wall, leaf and pane, past the near plane.
const EYE := .06
var pose_time := POSE_TIME
var easing = null
# Where the walker's eye would be without bob or lean. The camera, unless the host says so.
var body = null
# The host is using taps for something else: offer nothing.
var quiet := false
# A carried prop. Vertices are baked in unit space, so a pose is the world position of
# the compiled grip plus a rotation about it, never a bare node transform.
const LIFT_TIME := .25
const TILT := PI/3
const CARRIED := ["wall","door","window","fixed glass","slider"]
var lift := 0.
var snap := 0.
var reach := .54
var tilt := 0.
var tilt_goal := 0.
var tilt_pointer := -2
var ticked := -1000
var from_grip := Vector3.ZERO
var from_basis := Basis.IDENTITY
var preview := Vector3.ZERO
# It touched a wall where it was picked up.
var flush := false
var settling := []
var surfaces := []
var placement = null
var return_pose: Transform3D
var travel := 0.0
var hem := 0.0
var speed := 0.0
var closed := false

func v(a):
	return Vector3(a[0],a[1],a[2])

func setup(model, data, blocks, eye):
	camera=eye
	surfaces=data.get("surfaces",[])
	blockers=blocks
	for spec in data.get("interactions",[]):
		var a=spec.duplicate(true)
		a.mesh=model.find_child(a.node,false,false)
		a.progress=0.0
		a.on=false
		a.shut=a.get("shut",true)
		a.point=v(a.at)
		match a.kind:
			"door":
				a.original=blocks[a.block].at
				a.yaw=blocks[a.block].get("rotation",0.)
				a.point=v(a.handle)
			"slider":
				a.block=a.node
				a.shut=false
			"tap","shower":
				a.water=water(a)
		items.append(a)
	for c in data.get("curtains",[]):
		var panel=model.find_child(c.name,false,false)
		# Shader vertices travel beyond the gathered mesh bounds.
		panel.extra_cull_margin=c.span+.05
		var moves := false
		for i in panel.mesh.get_surface_count():
			var original=panel.mesh.surface_get_material(i)
			if original==null: original=StandardMaterial3D.new()
			var fabric=ShaderMaterial.new()
			var thin: bool=original.resource_name in sheer
			fabric.shader=preload("sheer.gdshader") if thin and c.get("daylight",false) else preload("drape.gdshader")
			fabric.set_shader_parameter("tint",original.albedo_color)
			fabric.set_shader_parameter("weave",original.albedo_texture if original.albedo_texture else weave)
			fabric.set_shader_parameter("extent",c.span*(1.-c.get("parted",0.)) if thin else c.span)
			fabric.set_shader_parameter("side",float(c.side))
			fabric.set_shader_parameter("depth",float(c.front))
			fabric.set_shader_parameter("vertical",c.axis=="z")
			fabric.set_shader_parameter("height",c.height)
			fabric.set_shader_parameter("sheer",thin)
			if not thin:
				fabric.set_shader_parameter("tied",c.get("tied",false))
				if not c.get("drapes",true): still.append(fabric)
				# Opaque, so it may be drawn before all that is see-through. Else it covers its sheer from outside.
				if c.get("daylight",false): fabric.render_priority=-1
			moves=moves or fabric not in still
			panel.set_surface_override_material(i,fabric)
			panels.append(fabric)
		if not moves: continue
		# The panel starts on the wall's middle line, and the cloth hangs in front of the wall.
		var front=(Vector3.RIGHT if c.axis=="z" else Vector3.BACK)*c.front*.17
		items.append({"kind":"curtain","point":panel.position+front+Vector3.UP*1.3,"span":c.span})

## How wide a gathered drape is at a height from 0 at the floor to 1 at the rail. `cloth.gdshaderinc` has the same shape.
static func outline(y: float, tied := false) -> float:
	var width := .42*(1.-.14*exp(-pow((y-.45)/.27,2.))+.18*pow(1.-y,3.))
	if not tied: return width
	return width*(.46+.54*pow((y-.42)/.58,.65) if y>.42 else .46+.29*smoothstep(0.,1.,(.42-y)/.26))

## How far a rail runs from the middle of its opening, toward the low and toward the high end of its axis: `beyond` the opening on
## each side, but not into the walls of the room, whose faces are `low` and `high` away from that middle. A curtain's node stands at an end.
static func rail(width: float, beyond: float, low: float, high: float) -> Vector2:
	var half := width*.5
	return Vector2(minf(half+beyond,maxf(half,low-.02)),minf(half+beyond,maxf(half,high-.02)))

## A gathered curtain for `drape.gdshader`: a flat grid from the gathered edge along the rail, seen
## from both sides. `axis`, `side` and `height` as in the data. A `tied` one has the outline of a drape that is tied back,
## with a row of corners where the band sits.
static func curtain_mesh(axis: String, side: int, height: float, material: BaseMaterial3D = null, tied := false) -> ArrayMesh:
	var tool := SurfaceTool.new()
	tool.begin(Mesh.PRIMITIVE_TRIANGLES)
	const ACROSS := 96
	const DOWN := 24
	for y in DOWN+1:
		var up := float(y)/DOWN
		if tied: up=.042*y if y<=10 else .42+.58*(y-10)/(DOWN-10)
		# A sheer is wider than a drape, and widest at the floor. What reaches beyond the outline lies on its edge.
		var wide := outline(up,true) if tied else .56*maxf(1.,outline(up)/.42)
		for x in ACROSS+1:
			var along := -side*wide*x/ACROSS
			tool.set_uv(Vector2(float(x)/ACROSS,up))
			tool.add_vertex(Vector3(along if axis=="x" else 0.,height*up if tied else height*y/DOWN,along if axis=="z" else 0.))
	for y in DOWN:
		for x in ACROSS:
			var a := y*(ACROSS+1)+x
			var up := a+ACROSS+1
			# The shader gives the normal, so both faces share their corners.
			for k in [a,a+1,up,a+1,up+1,up, a,up,a+1,a+1,up,up+1]: tool.add_index(k)
	tool.set_material(material if material else StandardMaterial3D.new())
	return tool.commit()

func water(a):
	var stream=MultiMeshInstance3D.new()
	var mm=MultiMesh.new()
	var drop=SphereMesh.new()
	drop.radial_segments=6
	drop.rings=2
	var mat=StandardMaterial3D.new()
	mat.transparency=BaseMaterial3D.TRANSPARENCY_ALPHA
	mat.albedo_color=Color(.69,.88,1,.48)
	mat.roughness=.07
	mat.emission_enabled=true
	mat.emission=Color(.1,.16,.2)
	drop.material=mat
	mm.transform_format=MultiMesh.TRANSFORM_3D
	mm.mesh=drop
	mm.instance_count=192 if a.kind=="shower" else 25
	stream.multimesh=mm
	stream.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	stream.visible=false
	add_child(stream)
	return stream

func flow(a,t):
	for i in a.water.multimesh.instance_count: a.water.multimesh.set_instance_transform(i,drop(a,i,t))

## One drop of a running tap or shower: it falls freely from `start` to the height of `end`.
func drop(a,i,t) -> Transform3D:
	var start=v(a.get("start",a.at))
	var length=start.y-a.end[1]
	var shower=a.kind=="shower"
	var jet=i%24 if shower else 0
	var f=fposmod(t*sqrt(4.905/length)+jet*.618034+floorf(i/24.)/8. if shower else t*sqrt(4.905/length)+i/25.,1.)
	var r=(.024+.085*fmod(jet*.414,1.))*(1.+.75*f*f) if shower else .001
	var pos=start+Vector3(cos(jet*2.4)*r,-length*f*f,sin(jet*2.4)*r)
	var w=.005 if shower else .012
	var h=minf(.025+(.23 if shower else .06)*f,2*length*(1.-f*f))
	return Transform3D(Basis.from_scale(Vector3(w,h,w)),pos)

func point_for(a):
	if a.kind=="door": return a.mesh.transform*v(a.handle)
	# A prop still easing down already counts as standing where it will land.
	if a.kind=="move" and a.has("target"): return a.target*a.point
	if a.kind=="move" or a.kind=="window": return a.mesh.transform*a.point
	if a.kind=="slider": return a.point+a.mesh.position
	return a.point

func clear_path(point,exclude):
	var eye=camera.position
	for id in blockers:
		var b=blockers[id]
		if id==exclude or b.kind not in CARRIED: continue
		var end=point.move_toward(eye,.12)
		var rot=Basis(Vector3.UP,-b.get("rotation",0.))
		if AABB(-b.size*.5,b.size).intersects_segment(rot*(eye-b.at),rot*(end-b.at))!=null:return false
	return true

func pick(pixel,aim=false):
	var best=null
	var score=INF
	# The camera answers in the world, and everything here is in the room's own space.
	var ray=camera.basis*(camera.global_basis.inverse()*camera.project_ray_normal(pixel))
	for a in items:
		if taken(a): continue
		var p=point_for(a)
		var delta=p-camera.position
		var dist=delta.length()
		if dist>reaches.get(a.kind,REACH) or delta.dot(ray)<.05:continue
		var wide=radius.get(a.kind,.3)
		var miss=ray.cross(delta).length()
		var rank=miss/(wide+.08)+dist*.07
		if rank>=score or miss>wide+(.39 if aim else .08):continue
		if clear_path(p,a.get("block","")):
			best=a
			score=rank
	return best

func label(a):
	if easing!=null:return ""
	if seated!=null:return words.stand
	if held!=null:return words.place if placement!=null else words["return"]
	if a==null:return ""
	match a.kind:
		# ``on`` means moved from where it was drawn, which may be open or shut.
		"door","window","slider":return words[a.kind][int(a.on==a.shut)]
		"curtain":return words.curtain[int(closed)]
		"tap","shower":return words.run[int(a.on)] % a.kind
		"sit","lie":return words[a.kind]
		"move":return words.lift
	return describe(a)

## The prompt for a kind that this script does not know.
func describe(_a) -> String:
	return ""

## What happens when the player uses such a thing.
func act(a) -> void:
	a.on=not a.on

func standing():
	return camera.position if body==null else body

func travel_to(to, done):
	# The camera belongs to this node until the pose arrives. Time only passes in tick(),
	# so a paused player freezes half way and goes on from there.
	easing={"from":camera.transform,"to":to,"age":0.,"done":done}
	if pose_time<=0. or not clear_travel(easing.from.origin,to.origin): arrive()

func arrive():
	camera.transform=easing.to
	var done=easing.done
	easing=null
	done.call()

func clear_travel(from, to, margin=EYE):
	# The whole straight way, against the same walls, leaves and panes that stop a prop.
	for id in blockers:
		var b=blockers[id]
		if b.kind not in CARRIED:continue
		var rot=Basis(Vector3.UP,-b.get("rotation",0.))
		if AABB(-b.size*.5,b.size).grow(margin).intersects_segment(rot*(from-b.at),rot*(to-b.at))!=null:return false
	return true

func ease_pose(step):
	var was=camera.transform.origin
	easing.age=minf(pose_time,easing.age+step)
	var e=smoothstep(0.,1.,easing.age/pose_time) if pose_time>0. else 1.
	var next=easing.from.interpolate_with(easing.to,e)
	# A leaf may have swung into the way since the start. Then cut instead of passing it.
	if easing.age>=pose_time or not clear_travel(was,next.origin):
		arrive()
		return
	camera.transform=next

func _process(_dt):
	# A host that turns the camera from its own look angles runs before this node.
	if easing!=null and easing.age>0.:
		var e=smoothstep(0.,1.,easing.age/pose_time)
		camera.transform=easing.from.interpolate_with(easing.to,e)

func sit(a):
	return_pose=Transform3D(camera.basis,standing())
	seated=a
	var at=v(a.eye)
	travel_to(Transform3D(Basis.looking_at(v(a.target)-at),at),func(): pose_changed.emit())

func stand():
	travel_to(return_pose,func():
		seated=null
		pose_changed.emit())

func leave():
	easing=null
	if seated!=null:
		camera.transform=return_pose
		seated=null
		pose_changed.emit()
	if held!=null:
		held.mesh.transform=held.rest
		release()
	# A jump cuts to a new view, so nothing should still be moving when it arrives.
	for a in settling:
		a.mesh.transform=a.target
		a.erase("target")
	settling.clear()
	offer(null)
	left.emit()

func offer(a):
	selected=a
	var text=label(a)
	if text!=prompt:
		prompt=text
		prompt_changed.emit(text)

func _exit_tree():
	# Whoever frees this in the middle of a move finds everything standing where it belongs.
	if held!=null and is_instance_valid(held.mesh): held.mesh.transform=held.rest
	for a in settling:
		if is_instance_valid(a.mesh): a.mesh.transform=a.target
	release()
	settling.clear()

func release():
	held=null
	placement=null
	tilt=0.
	tilt_goal=0.
	tilt_pointer=-2

func pose(a,grip,basis):
	a.mesh.transform=Transform3D(basis,grip-basis*a.point)

func lift_up(a):
	# The rest pose is the full transform the prop had, or was on its way back to.
	a.rest=a.target if a.has("target") else a.mesh.transform
	a.erase("target")
	settling.erase(a)
	held=a
	from_grip=a.mesh.transform*a.point
	from_basis=a.mesh.transform.basis
	flush=touches(a.mesh.transform,GRAZE)
	lift=0.
	snap=0.
	reach=.54
	placement=null
	tilt=0.
	tilt_goal=0.

func set_down():
	# Look again at the landing spot: something may have moved since the last frame.
	var target=held.rest
	if placement!=null and stands(Transform3D(Basis.IDENTITY,placement)):
		target=Transform3D(Basis.IDENTITY,placement)
	held.target=target
	# With a wall in the way, as from the next room, it is simply back.
	held.from_grip=held.mesh.transform*held.point
	held.from_basis=held.mesh.transform.basis
	held.settled=0. if glides(target) else 1.
	settling.append(held)
	release()

## Whether the held thing can ease from the hand to its landing place without touching anything.
func glides(target: Transform3D) -> bool:
	if not clear_travel(held.from_grip,target*held.point,0.): return false
	# What stands against a wall touches it at the end anyway.
	if touches(target,GRAZE): return true
	# In steps of half its width at most, so nothing slips between two of them.
	var size: Vector3=held.mesh.get_aabb().size
	var way: float=held.from_grip.distance_to(target*held.point)
	var steps:=clampi(ceili(way*3./maxf(.01,size[size.min_axis_index()])),4,48)
	return range(1,steps).all(func(i): return not touches(eased(held,target,float(i)/steps),GRAZE))

func eased(a,target,share) -> Transform3D:
	var e=smoothstep(0.,1.,share)
	var basis=Basis(a.from_basis.slerp(target.basis,e))
	return Transform3D(basis,a.from_grip.lerp(target*a.point,e)+Vector3.UP*.04*sin(PI*e)-basis*a.point)

func settle(step):
	for a in settling.duplicate():
		a.settled=minf(1.,a.settled+step/LIFT_TIME)
		if a.settled>=1.:
			# Land on the stored transform itself, so repeated handling cannot drift.
			a.mesh.transform=a.target
			a.erase("target")
			settling.erase(a)
			continue
		a.mesh.transform=eased(a,a.target,a.settled)

## Whether the held thing would stand there clear of the others and of every wall and leaf.
func stands(at: Transform3D) -> bool:
	var bounds: AABB=at*held.mesh.get_aabb()
	for a in items:
		if a.kind!="move" or a==held: continue
		var other: Transform3D=a.target if a.has("target") else a.mesh.transform
		if (other*a.mesh.get_aabb()).grow(.01).intersects(bounds): return false
	return not touches(at,GRAZE)

## Whether the held thing would reach into a wall, a leaf or a pane.
func touches(at: Transform3D, graze:=0.) -> bool:
	var bounds: AABB=held.mesh.get_aabb()
	for id in blockers:
		var b=blockers[id]
		if b.kind not in CARRIED:continue
		var rot=Basis(Vector3.UP,-b.get("rotation",0.))
		var box=AABB(rot*(at*bounds.get_endpoint(0)-b.at),Vector3.ZERO)
		for i in range(1,8):box=box.expand(rot*(at*bounds.get_endpoint(i)-b.at))
		if AABB(-b.size*.5,b.size).intersects(box.grow(-graze)):return true
	return false

func fits(grip,basis):
	# The prop's turned bounds stay ahead of the near plane, on this side of every wall and leaf.
	var bounds=held.mesh.get_aabb()
	var at=Transform3D(basis,grip-basis*held.point)
	for i in 8:
		if (at*bounds.get_endpoint(i)-camera.position).dot(-camera.basis.z)<camera.near+.015:return false
	return clear_travel(camera.position,at*bounds.get_center(),0.) and not touches(at)

func hand(distance):
	# Hold it nearer the middle on an upright phone, where the full offset leaves the screen.
	var view=camera.get_viewport().get_visible_rect().size
	return camera.position-camera.basis.z*distance-camera.basis.y*.17+camera.basis.x*.13*clampf(view.x/view.y,.35,1.)

func carry(step):
	# Nothing flies through a wall into the hand: then it is there at once.
	lift=minf(1.,lift+step/LIFT_TIME) if clear_travel(from_grip,hand(reach),0.) else 1.
	tilt=lerpf(tilt,tilt_goal,1.-exp(-step*16.))
	if absf(tilt-tilt_goal)<.0005:tilt=tilt_goal
	var upright=held.rest.basis
	# Too close to a wall: draw the prop in, then lean it less, before letting it clip.
	var best=null
	for lean in [tilt,tilt*.5,0.]:
		for distance in [.54,.46,.38,.31,.24,.18,.12]:
			var turned=Basis(camera.basis.x,lean)*upright
			if fits(hand(distance),turned):
				best=[distance,turned]
				break
		if best!=null:break
	if best!=null:
		# Come in at once, go back out smoothly.
		var out=minf(best[0],reach+step*.8)
		reach=out if fits(hand(out),best[1]) else best[0]
		if placement!=null:preview=placement+held.point+Vector3.UP*.065
		var grip=hand(reach)
		# Out to the surface as far as nothing is in between.
		var was=snap
		snap=0.
		for share in [move_toward(was,1. if placement!=null else 0.,step/.18),was]:
			var to=hand(reach).lerp(preview,smoothstep(0.,1.,share))
			if share>0. and clear_travel(hand(reach),to,0.) and not touches(Transform3D(best[1],to-best[1]*held.point)):
				snap=share
				grip=to
				break
		var e=smoothstep(0.,1.,lift)
		pose(held,from_grip.lerp(grip,e)+Vector3.UP*.04*sin(PI*e),from_basis.slerp(best[1].orthonormalized(),e))
		if lift<1. and not flush and touches(held.mesh.transform,GRAZE):
			lift=1.
			pose(held,grip,best[1])
	# Otherwise nothing fits here, and the prop waits in its last safe pose.

func _input(e):
	# Drag up or down in the lower third to tip a held prop and look inside it. This node
	# sits below the player, so it sees the event first and keeps it from turning the view.
	if held==null or Time.get_ticks_msec()-ticked>250:
		tilt_goal=0.
		tilt_pointer=-2
		return
	var view=get_viewport().get_visible_rect().size
	if e is InputEventScreenTouch or (e is InputEventMouseButton and e.button_index==MOUSE_BUTTON_LEFT):
		var id=e.index if e is InputEventScreenTouch else -1
		if e.pressed and tilt_pointer==-2 and e.position.y>view.y*2./3.:
			tilt_pointer=id
			get_viewport().set_input_as_handled()
		elif not e.pressed and id==tilt_pointer:
			tilt_pointer=-2
			tilt_goal=0.
			get_viewport().set_input_as_handled()
	elif e is InputEventScreenDrag or e is InputEventMouseMotion:
		var id=e.index if e is InputEventScreenDrag else -1
		if id==tilt_pointer:
			# Down tips the mouth toward the eye. A quarter of the screen is the full range.
			tilt_goal=clampf(tilt_goal+e.relative.y/(view.y*.25)*TILT,-TILT,TILT)
			get_viewport().set_input_as_handled()

func use(a):
	if easing!=null or quiet:return
	if seated!=null:
		stand()
		return
	if held!=null:
		set_down()
		return
	if a==null:return
	match a.kind:
		"curtain":closed=not closed
		"sit","lie":
			if not taken(a): sit(a)
		"move":
			lift_up(a)
		"tap","shower":
			a.on=not a.on
			a.water.visible=a.on
		"door","window","slider":a.on=not a.on
		_:act(a)

## Everywhere the walker is or will be: where they stand, and while seated the seat and the place
## they get up to.
func people() -> Array:
	return [standing()]+([v(seated.eye),return_pose.origin] if seated!=null else [])

## Whether a walker there would stand in this door or panel, whatever their height.
func swept(b, at) -> bool:
	var off=Basis(Vector3.UP,-b.get("rotation",0.))*(at-b.at)
	return absf(off.x)<b.size.x*.5+girth and absf(off.z)<b.size.z*.5+girth

## A seat that a door or panel stands or swings in right now.
func taken(a) -> bool:
	if a.kind not in ["sit","lie"]: return false
	for leaf in items:
		if leaf.kind in ["door","slider"] and blockers.has(leaf.block) and swept(blockers[leaf.block],v(a.eye)): return true
	return false

func animate_leaf(a,p):
	var tr=Transform3D.IDENTITY
	if a.kind=="door":
		tr.basis=Basis(Vector3.UP,a.angle*p)
		var pivot=v(a.pivot)
		tr.origin=pivot-tr.basis*pivot
		var b=blockers[a.block]
		var next={"at":tr*a.original,"size":b.size,"rotation":a.yaw+a.angle*p}
		if people().any(func(at): return swept(next,at)): return false
		b.at=next.at
		b.rotation=next.rotation
	else:
		tr.origin=v(a.delta)*p
		if a.kind=="slider":
			var box: AABB=tr*a.mesh.get_aabb()
			var middle=box.get_center()
			box.size=box.size.max(Vector3.ONE*PANEL)
			box.position=middle-box.size*.5
			if p==0.:
				# The parked panel is already covered by fixed glass.
				blockers.erase(a.block)
			else:
				var next={"at":middle,"size":box.size,"kind":"slider"}
				if people().any(func(at): return swept(next,at)): return false
				blockers[a.block]=next
	a.mesh.transform=tr
	a.progress=p
	return true

func tick(dt,enabled):
	if not enabled:
		selected=null
		if prompt!="":
			prompt=""
			prompt_changed.emit("")
		return
	var t=Time.get_ticks_msec()*.001
	var step=minf(dt,.033)
	ticked=Time.get_ticks_msec()
	travel=move_toward(travel,1. if closed else 0.,step*.81)
	speed+=((smoothstep(0.,1.,travel)-hem)*74.-speed*11.)*step
	hem+=speed*step
	for panel in panels:
		if panel in still: continue
		panel.set_shader_parameter("draw",smoothstep(0.,1.,travel))
		panel.set_shader_parameter("hem",hem)
	for a in items:
		if a.kind in ["tap","shower"] and a.on: flow(a,t)
		if a.kind in ["door","slider","window"]:
			var target=1. if a.on else 0.
			if a.progress!=target:
				var p=move_toward(a.progress,target,step*1.7)
				if not animate_leaf(a,p): a.on=not a.on
	settle(step)
	if easing!=null:ease_pose(minf(dt,.1))
	if held!=null:
		var ray=-camera.basis.z
		placement=null
		var best=.34
		# Tipping a prop to look inside must not snap it onto a table.
		for spot in (surfaces if tilt_pointer==-2 and absf(tilt)<.05 else []):
			var point=v(spot)
			var delta=point-camera.position
			var miss=delta.cross(ray).length()
			if delta.dot(ray)<0 or delta.length()>2.5 or miss>=best:continue
			var foot=point-Vector3(held.point.x,held.base,held.point.z)
			var there=Transform3D(Basis.IDENTITY,foot)
			# The whole way to it: a pane right in front counts too.
			if not stands(there) or not clear_travel(camera.position,there*held.mesh.get_aabb().get_center(),0.):continue
			best=miss
			placement=foot
		carry(step)
	offer(null if quiet or easing!=null else pick(get_viewport().get_visible_rect().size*.5,true))
