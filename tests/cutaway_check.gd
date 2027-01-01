extends SceneTree
# The cutaway of tour.gd in a real player, without its page.
#   godot --path BUILD/MirasaAAA --script tests/cutaway_check.gd -- [--reduced-motion]
# Goes up from every view of the home, watches the way, turns, zooms, goes down into every room and compares what
# the rooms look like before and after. tests/test_cutaway.py runs the sums alone, without a build.
var tour
var plan
var wrong := 0

func _initialize(): run.call_deferred()

func check(good: bool, text: String):
	if good: return
	wrong+=1
	printerr("CUTAWAY_FAIL ",text)

func frames(n: int):
	for i in n: await process_frame

func settle():
	for i in 600:
		await process_frame
		if plan.share==(1. if plan.rising else 0.): break
	await frames(30)

func picture() -> Image:
	await frames(4)
	# macOS draws nothing in a window that another one covers, and then nobody says that a frame is done.
	RenderingServer.force_draw(false)
	return root.get_texture().get_image()

func apart(a: Image, b: Image) -> float:
	var sum:=0.
	var n:=0
	for y in range(0,a.get_height(),7):
		for x in range(0,a.get_width(),7):
			var p=a.get_pixel(x,y)
			var q=b.get_pixel(x,y)
			sum+=absf(p.r-q.r)+absf(p.g-q.g)+absf(p.b-q.b)
			n+=3
	return sum/n

func click(pixel: Vector2):
	for down in [true,false]:
		var e=InputEventMouseButton.new()
		e.button_index=MOUSE_BUTTON_LEFT
		e.pressed=down
		e.position=pixel
		root.push_input(e,true)
		await frames(2)

# A spot in a room that the walls in front do not hide, a free one if there is any.
func seen(f):
	var found=null
	for k in 81:
		var p=Vector3(lerpf(f.min_x,f.max_x,.1+.1*(k%9)),0,lerpf(f.min_z,f.max_z,.1+.1*(k/9)))
		var m=plan.meant(tour.camera.unproject_position(p))
		if m!=null and m.distance_to(p)<.02 and (found==null or tour.unit.blocked(found,.184)): found=p
	return found

func run():
	tour=load("res://main.tscn").instantiate()
	root.add_child(tour)
	await frames(40)
	plan=tour.plan
	var calm="--reduced-motion" in OS.get_cmdline_user_args()
	var ceiling: float=tour.spec.ceiling_height
	check(plan.cut>=1.9 and plan.cut<=ceiling-.18,"cut at %f under %f" % [plan.cut,ceiling])
	check(tour.surfaces.size()>0 and tour.surfaces.all(func(s): return s.shader==tour.SURFACE_SHADER),"shaders at the start")
	var walls: Array=tour.wall_aabbs
	# ---------- the way from every view, without waiting for it ----------
	for v in tour.unit.viewpoints:
		var angles=Basis.looking_at(v.target-v.pos).get_euler()
		var eye=Vector3(v.pos.x,tour.unit.floor_height_at(v.pos)+1.57,v.pos.z)
		var far=plan.farthest()
		var last=eye
		for k in 181:
			var now=plan.way(k/180.,eye,Vector2(angles.y,angles.x),80.,Vector3(plan.middle.x,plan.cut*.35,plan.middle.y),plan.TURN,plan.REST,far)
			if k==0: check(now.position.distance_to(eye)<.001 and absf(now.fov-80.)<.01,"the way starts elsewhere")
			check(now.position.distance_to(last)<.6,"a leap of %f m from %s" % [now.position.distance_to(last),v.id])
			last=now.position
			# Under the cut a wall still stands. A hand's width stays between it and the camera.
			if last.y<plan.cut+.03 and walls.any(func(box): return box.grow(.03).has_point(last)): check(false,"the camera goes through a wall from "+str(v.id))
	# ---------- up and down again ----------
	for i in 1:
		tour.jump(i)
		await frames(3)
		var from: Transform3D=tour.camera.transform
		var fov: float=tour.camera.fov
		var look: Vector2=tour.look
		# The picture on the television drifts by the clock, and a slow machine takes longer up there than down here.
		tour.habitat.playing=false
		# The curtains sway all the time, so two pictures of the same view are never quite the same.
		var earlier=await picture()
		await frames(200)
		var first=await picture()
		var sway=apart(earlier,first)
		plan.toggle()
		var steps=0
		while plan.share<1. and steps<600:
			await process_frame
			steps+=1
		check(steps<=2 if calm else steps>10,"%d steps" % steps)
		check(plan.up and tour.habitat.quiet and not tour.show_map,"state above")
		if i==0:
			await settle()
			# All of the home is in the picture, and nothing more than a third of it is left empty.
			var size=root.get_visible_rect().size
			var low=Vector2(INF,INF)
			var high=-low
			for k in 8:
				var p=tour.camera.unproject_position(Vector3(plan.middle.x+plan.half.x*(1. if k&1 else -1.),plan.cut if k&2 else 0.,plan.middle.y+plan.half.y*(1. if k&4 else -1.)))
				low=low.min(p)
				high=high.max(p)
			check(low.x>=0. and low.y>=0. and high.x<=size.x and high.y<=size.y,"the home leaves the picture %s %s" % [low,high])
			check(maxf((high.x-low.x)/size.x,(high.y-low.y)/size.y)>.66,"the home is small %s %s" % [low,high])
			check(tour.feel.body.distance_to(Vector3(from.origin.x,tour.feel.body.y,from.origin.z))<.01,"the visitor moved")
			# Turn and tilt to the stops, zoom to one room and out again.
			plan.orbit(Vector2(400,-4000),size)
			await frames(90)
			check(absf(plan.tilt-plan.LOW)<.01,"lowest tilt %f" % plan.tilt)
			plan.orbit(Vector2(0,8000),size)
			await frames(90)
			check(absf(plan.tilt-plan.HIGH)<.01,"highest tilt %f" % plan.tilt)
			plan.to_tilt=plan.REST
			for k in 60: plan.zoom_by(.9,size*.5)
			await frames(90)
			check(absf(plan.zoom-plan.closest())<.01 and plan.closest()<.75,"closest zoom %f" % plan.zoom)
			for k in 60: plan.zoom_by(1.1,size*Vector2(.2,.3))
			await frames(90)
			check(plan.to_zoom==1. and plan.pan.length()<.01,"zoom out ends in the middle")
			tour.habitat.closed=not tour.habitat.closed
			await frames(20)
			tour.habitat.closed=not tour.habitat.closed
		plan.toggle()
		await settle()
		check(not plan.up and not tour.habitat.quiet,"state below")
		check(tour.camera.transform.is_equal_approx(from) and is_equal_approx(tour.camera.fov,fov) and tour.look.is_equal_approx(look),
			"not back where it was: %s %s" % [tour.camera.transform,from])
		check(tour.surfaces.all(func(s): return s.shader==tour.SURFACE_SHADER) and is_equal_approx(tour.camera.near,.035),"shaders after")
		if i==0:
			await frames(200)
			var d=apart(first,await picture())
			print("CUTAWAY before and after differ by ",d,", the curtains alone by ",sway)
			check(d<sway*2.+.001,"the room looks different afterwards: %f" % d)
	# ---------- every time of day, seen from above ----------
	# After the pictures: on the Mac a quick change of time can leave the reflections of the rooms a little darker,
	# with or without a plan (session-logs/2027-01-01-cutaway-plan.md).
	plan.toggle()
	await settle()
	for t in [3,0,2,1]:
		tour.set_time(t)
		await frames(2)
		check(plan.up and plan.rising and tour.period==t,"the time of day closes the plan")
	# ---------- down into every room ----------
	var went={}
	for id in tour.unit.floors.map(func(f): return f.id):
		if went.has(id): continue
		if not plan.rising: plan.toggle()
		await settle()
		var f=tour.unit.floors.filter(func(r): return r.id==id)[0]
		var found=seen(f)
		if found==null:
			# From straight above nothing hides a floor.
			plan.to_tilt=plan.HIGH
			await frames(90)
			found=seen(f)
		check(found!=null,id+" cannot be reached from above")
		if found==null: continue
		var pixel=tour.camera.unproject_position(found)
		# In one breath: the desktop's own pointer may leave the window in any later frame.
		plan.point_at(pixel)
		plan.label()
		check(plan.room==id,"%s is under the pointer, not %s" % [id,plan.room])
		check(plan.pill==null or (plan.pill.visible and plan.pill_text.text!=""),"no name for "+id)
		await click(pixel)
		check(not plan.rising,"a click on %s does not go down" % id)
		await settle()
		var at=tour.camera.position
		went[id]=tour.unit.room_id_at(at)
		check(went[id]==id,"came down in %s, not in %s" % [went[id],id])
		check(not tour.unit.blocked(at,.17),"came down inside something in "+id)
		if not tour.unit.blocked(found,.184): check(Vector2(at.x-found.x,at.z-found.z).length()<.2,"not where the click was in "+id)
		check(absf(at.y-tour.unit.floor_height_at(at)-1.57)<.06,"eye height %f" % at.y)
		check(tour.feel.body.distance_to(at)<.1,"the body stayed behind")
	print("CUTAWAY rooms ",went)
	# ---------- beside everything else ----------
	tour.jump(0)
	await frames(2)
	if tour.feel.measure.available():
		tour.feel.measure.start()
		plan.toggle()
		check(not tour.feel.measure.active and plan.rising,"measuring goes on over the plan")
		await settle()
		tour.feel.command(["measure",true])
		check(tour.feel.measure.active and not plan.rising,"the plan stays over the tape")
		await settle()
		check(tour.habitat.quiet,"things can be used while measuring")
		tour.feel.measure.stop()
	plan.toggle()
	await settle()
	tour.jump(tour.unit.viewpoints.size()-1)
	check(not plan.rising,"a jump leaves the plan")
	await settle()
	check(tour.unit.room_id_at(tour.camera.position)==tour.unit.room_id_at(tour.unit.viewpoints[-1].pos),"a jump ends in its room")
	# A key that walks takes the visitor down at once, and the sheet would stay.
	plan.toggle()
	await settle()
	tour.motion=Vector2(0,-1)
	await frames(3)
	check(not plan.rising and tour.show_map,"walking does not leave the plan")
	tour.motion=Vector2.ZERO
	tour.show_map=false
	await settle()
	var seat=tour.habitat.items.filter(func(a): return a.kind in ["sit","lie"])
	if seat.size():
		tour.habitat.use(seat[0])
		await frames(60)
		check(tour.habitat.seated!=null,"nobody sat down")
		plan.toggle()
		check(tour.habitat.seated==null and plan.rising,"somebody sits on the plan")
		await settle()
		plan.toggle()
		await settle()
		check(not tour.unit.blocked(tour.camera.position,.17),"stood up inside something")
	# In the middle of the way somebody changes their mind.
	if not calm:
		plan.toggle()
		await frames(25)
		var half_way=plan.share
		plan.toggle()
		check(plan.share==half_way and not plan.rising,"turning round leaps")
		await settle()
	print("CUTAWAY_PASS" if wrong==0 else "CUTAWAY_FAIL %d" % wrong)
	quit(1 if wrong else 0)
