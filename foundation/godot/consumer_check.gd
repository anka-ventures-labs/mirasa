extends SceneTree
# Two units in one building, driven by a host that is not the tour player.
#   godot --headless --path <host project> --script <this file> -- <unit dir> <unit dir>
# Each folder holds unit_frame.json and unit.bin. The engine files stand beside this one.
#
# The contract it proves: a unit simulates in its own metres under one root node. Habitat
# gets a camera in unit space, and the host draws from that camera times the unit's
# transform. Only the host's own positions pass through UnitFrame's world methods.
const PLACES := [Vector3(41, 36, -17), Vector3(-9.5, 6, 23)]
var base: String = get_script().resource_path.get_base_dir()+"/"
var failures := []
var checks := 0

func _initialize():
	run.call_deferred()

func expect(ok, text):
	checks+=1
	if not ok:
		failures.append(text)
		printerr("CONSUMER_FAIL ",text)

func place(folder, at):
	var home={"place":Transform3D(Basis(Vector3.UP,PI/2),at)}
	home.unit=load(base+"unit_frame.gd").new()
	home.unit.load_frame(folder+"/unit_frame.json",home.place)
	home.spec=home.unit.spec
	var state=GLTFState.new()
	var file=GLTFDocument.new()
	var bytes=FileAccess.get_file_as_bytes("%s/%s.bin" % [folder,home.spec.scene.get_basename()])
	expect(file.append_from_buffer(bytes,"",state)==OK,"%s does not import" % folder)
	home.root=Node3D.new()
	home.root.transform=home.place
	root.add_child(home.root)
	home.model=file.generate_scene(state)
	home.root.add_child(home.model)
	# Unit space: this camera has no turned or moved parent, and is never drawn.
	home.eye=Camera3D.new()
	root.add_child(home.eye)
	home.eye.position=home.unit.viewpoints[0].pos
	home.eye.look_at(home.unit.viewpoints[0].target)
	home.habitat=load(base+"habitat.gd").new()
	home.root.add_child(home.habitat)
	home.habitat.setup(home.model,home.spec,home.unit.blocks,home.eye,null)
	return home

func poses(home):
	return home.model.get_children().map(func(n): return n.transform)

func items(home, kind):
	return home.habitat.items.filter(func(a): return a.kind==kind)

func settle(home):
	for i in 80: home.habitat.tick(.025,true)

func aim(home, a):
	# Stand anywhere in reach that is free, in world terms, and look at the thing.
	var point=home.habitat.point_for(a)
	for i in 16:
		for d in [1.1,1.6,2.1]:
			var spot=point+Vector3(sin(i*PI/8),0,cos(i*PI/8))*d
			var world=home.place*spot
			if home.unit.blocked(world,.184):continue
			world.y=home.unit.floor_height_at(world)+1.57
			home.eye.position=home.unit.to_local(world)
			home.eye.look_at(point)
			if home.habitat.pick(root.get_visible_rect().size*.5)==a:return true
	return false

func check(home, other):
	var name=home.spec.site.id
	var still=poses(other)
	var turned=load(base+"unit_frame.gd").new()
	turned.setup(home.spec.duplicate(true))
	# Collision, floors and rooms agree with the same unit at the origin.
	for x in range(0,41):
		for z in range(0,41):
			var p=Vector3(lerpf(home.unit.bounds_min.x,home.unit.bounds_max.x,x/40.),0,lerpf(home.unit.bounds_min.z,home.unit.bounds_max.z,z/40.))
			var w=home.place*p
			if home.unit.blocked(w,.184)!=turned.blocked(p,.184) or home.unit.room_id_at(w)!=turned.room_id_at(p):
				expect(false,"%s: %s differs once placed" % [name,p])
				return
			var h=home.unit.floor_height_at(w)
			if is_finite(h) and absf(h-home.place.origin.y-turned.floor_height_at(p))>.001:
				expect(false,"%s: the floor ignores its storey" % name)
				return
	expect(not other.unit.floor_at(home.place*home.unit.viewpoints[0].pos),"%s overlaps its neighbour" % name)
	for a in items(home,"door"):
		expect(aim(home,a),"%s: %s cannot be picked" % [name,a.node])
		var hinge=home.root.to_global(home.habitat.v(a.pivot))
		var before=a.mesh.global_transform
		home.eye.position=home.unit.viewpoints[0].pos
		home.habitat.use(a)
		settle(home)
		expect(a.progress==1.,"%s: %s did not move" % [name,a.node])
		# The leaf turns about its hinge in the building, wherever the unit stands.
		var pivot=home.habitat.v(a.pivot)
		expect((a.mesh.global_transform*pivot).distance_to(hinge)<.001,"%s: %s left its hinge" % [name,a.node])
		expect(absf(before.basis.x.angle_to(a.mesh.global_basis.x)-absf(a.angle))<.001,"%s: %s turned wrongly" % [name,a.node])
		home.habitat.use(a)
		settle(home)
	for a in items(home,"move"):
		expect(aim(home,a),"%s: %s cannot be picked" % [name,a.node])
		var rest=a.mesh.transform
		home.habitat.use(a)
		# Look up from the table, or the prop hovers over its landing spot instead.
		home.eye.rotation.x=.5
		settle(home)
		expect(home.habitat.placement==null,"%s: %s still snaps to a surface" % [name,a.node])
		var drawn=home.place*home.eye.transform
		var grip=a.mesh.global_transform*a.point
		var seen=drawn.affine_inverse()*grip
		expect(home.habitat.held==a and seen.z<-.2 and seen.length()<.7,"%s: %s is not in hand" % [name,a.node])
		home.habitat.leave()
		expect(a.mesh.transform==rest,"%s: %s did not go back" % [name,a.node])
	expect(poses(other)==still,"%s moved something next door" % name)

func run():
	var folders=OS.get_cmdline_user_args()
	var homes=[]
	for i in 2: homes.append(place(folders[i],PLACES[i]))
	await process_frame
	check(homes[0],homes[1])
	check(homes[1],homes[0])
	var a=homes[0].habitat
	var b=homes[1].habitat
	a.closed=true
	settle(homes[0])
	settle(homes[1])
	expect(a.hem>.9 and b.hem==0.,"The curtains are shared")
	for home in homes: home.root.queue_free()
	for home in homes: home.eye.queue_free()
	await process_frame
	print("CONSUMER_PASS " if failures.is_empty() else "CONSUMER_FAILED ",checks," checks")
	quit(0 if failures.is_empty() else 1)
