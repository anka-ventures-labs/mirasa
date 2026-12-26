extends RefCounted

static func run(scene):
	var h=scene.habitat
	var cam=scene.camera
	var original=cam.transform
	# These checks move the camera by hand, so it stands in for the body here.
	var stood=h.body
	h.body=null
	for n in scene.building.find_children("*","MeshInstance3D",true,false):
		for i in n.mesh.get_surface_count():
			var m=n.mesh.surface_get_material(i)
			# Any other kind of transparency casts a full shadow, and no sun comes in at a window.
			if m!=null and m.resource_name=="glass":assert(m.transparency==BaseMaterial3D.TRANSPARENCY_ALPHA)
	var counts={}
	for a in h.items:
		counts[a.kind]=counts.get(a.kind,0)+1
		var pos=cam.position
		h.use(a)
		for i in 60:h.tick(.025,true)
		match a.kind:
			"sit","lie":
				assert(cam.position.distance_to(h.v(a.eye))<.001)
			"slider","door","window":
				assert(a.progress==1.0)
				assert(a.mesh.transform!=Transform3D.IDENTITY)
				if a.kind=="door" and not a.entry:
					assert(scene.unit.blocked(h.v(a.at),.184))
			"tv":assert(not h.playing)
			"tap","shower":assert(a.water.visible)
			"move":assert(a.mesh.position.length()>0)
			"curtain":assert(h.hem>.90)
		h.use(a)
		for i in 60:h.tick(.025,true)
		if a.kind in ["door","window","slider"]:assert(a.progress==0.)
		if a.kind=="slider":assert(not h.blockers.has(a.block))
		if a.kind in ["tap","shower"]:assert(not a.water.visible)
		assert(cam.position.distance_to(pos)<.001)
	assert(cam.transform.is_equal_approx(original))
	for c in scene.spec.curtains:
		var panel=scene.building.find_child(c.name,false,false)
		assert(panel.extra_cull_margin>=c.span)
	var samples=0
	for a in h.items:
		if a.kind!="door":continue
		var pivot=h.v(a.pivot)
		var axis=Basis(Vector3.UP,a.angle)*(a.original-pivot)
		for step in range(3,10):
			for side in [-.15,0.,.15]:
				var pos=pivot+axis*step*.2+axis.normalized().cross(Vector3.UP)*side
				pos.y=1.57
				if scene.unit.blocked(pos,.184):continue
				samples+=1
				cam.position=pos
				for frame in range(1,31):
					if not h.animate_leaf(a,frame/30.):break
					assert(not scene.unit.blocked(pos,.184),"Door trapped player: "+a.node)
				cam.transform=original
				assert(h.animate_leaf(a,0.))
	print("Door sweep positions ",samples)
	# Check reach and actual picking separately from scripted toggles.
	var missed=[]
	var reached=[]
	for a in h.items:
		var point=h.point_for(a)
		var matched=false
		for i in 16:
			# Close steps: a narrow bathroom leaves only a small patch of floor to stand on.
			for distance in [.85,1.1,1.35,1.6,1.85,2.1]:
				var pos=point+Vector3(sin(i*PI/8),0,cos(i*PI/8))*distance
				if scene.unit.blocked(pos,.184):continue
				pos.y=1.57
				cam.position=pos
				cam.look_at(point)
				if h.pick(scene.get_viewport().get_visible_rect().size*.5)==a:
					matched=true
					break
			if matched:break
		if a.kind=="curtain":
			(reached if matched else missed).append(a)
			continue
		assert(matched,"Cannot target %s at %s" % [a.kind,point])
	# Both panels of a window move together, so a bed may stand before one of them.
	for a in missed:
		var other=reached.any(func(b):return a.point.distance_to(b.point)<a.span*2.+.01)
		assert(other,"Cannot target either curtain at %s" % [a.point])
	cam.transform=original
	print("HABITAT_PASS ",counts)
	poses(h,cam)
	h.body=stood
	if "feel" in scene:
		walks(scene)
		measures(scene)

static func poses(h,cam):
	# Sitting and standing travel: unhurried, frozen while no time passes, cut by a jump.
	var original=cam.transform
	var arrived=[0]
	var count=func(): arrived[0]+=1
	h.pose_changed.connect(count)
	var eased=0
	var cut=0
	for a in h.items:
		if a.kind not in ["sit","lie"]:continue
		var eye=h.v(a.eye)
		cam.transform=original
		arrived[0]=0
		h.use(a)
		assert(h.seated==a)
		if h.easing==null:
			# A wall or leaf stands in the straight way from here, so this one cuts.
			assert(cam.position.distance_to(eye)<.001 and arrived[0]==1)
			assert(not h.clear_travel(original.origin,eye))
			cut+=1
		h.leave()
		# From beside it, the way is clear.
		var from=null
		for i in 48:
			var p=eye+Vector3(sin(i*PI/24),0,cos(i*PI/24))*(1. if i%2 else 1.4)
			p.y=1.57
			if h.clear_travel(p,eye):from=p
		if from==null:continue
		cam.transform=Transform3D(original.basis,from)
		arrived[0]=0
		h.use(a)
		h.tick(.1,true)
		h.tick(.1,true)
		var half=cam.position
		assert(absf(half.distance_to(from)/eye.distance_to(from)-.5)<.01,"Not half way at half time")
		assert(arrived[0]==0 and h.label(a)=="" and h.selected==null)
		# Nothing else is possible on the way, and nothing moves while no time passes.
		h.use(a)
		for i in 5:h.tick(0.,true)
		assert(cam.position.distance_to(half)<1e-5 and h.easing!=null)
		# A host that turns the camera meanwhile does not win.
		cam.rotation=Vector3.ZERO
		h._process(0.)
		assert(cam.position.distance_to(half)<1e-4)
		h.tick(.1,true)
		h.tick(.11,true)
		assert(h.easing==null and arrived[0]==1 and cam.position.distance_to(eye)<.001)
		assert((-cam.basis.z).angle_to(h.v(a.target)-eye)<.01)
		h.use(null)
		h.tick(.1,true)
		assert(h.seated!=null and arrived[0]==1,"Stood up too soon")
		for i in 4:h.tick(.1,true)
		assert(h.seated==null and arrived[0]==2 and cam.position.distance_to(from)<.001)
		# A jump in the middle ends it at once, back where the body stood.
		h.use(a)
		h.tick(.1,true)
		h.leave()
		assert(h.easing==null and h.seated==null and cam.position.distance_to(from)<.001)
		h.tick(.1,true)
		assert(cam.position.distance_to(from)<.001)
		# Reduced motion cuts.
		var time=h.pose_time
		h.pose_time=0.
		h.use(a)
		assert(h.easing==null and cam.position.distance_to(eye)<.001)
		h.use(null)
		assert(h.seated==null and cam.position.distance_to(from)<.001)
		h.pose_time=time
		eased+=1
	cam.transform=original
	h.pose_changed.disconnect(count)
	# An empty home has nothing to sit or lie on.
	assert(eased>0 or not h.items.any(func(a): return a.kind in ["sit","lie"]))
	print("POSE_PASS eased ",eased," cut from the first view ",cut)

static func follow(scene,seconds,each=null):
	# Real frames of walking, each one checked against the live colliders.
	var feel=scene.feel
	var frames=0
	while feel.nav.active() and frames<seconds*30:
		if each!=null:each.call(frames)
		feel.step(1/30.)
		assert(not scene.unit.blocked(feel.body,.184),"Walked into something")
		frames+=1
	return frames/30.

static func stand(scene,at):
	scene.jump(0)
	scene.camera.position=Vector3(at.x,1.57,at.z)
	scene.feel.step(1/30.)

static func walks(scene):
	var feel=scene.feel
	var nav=feel.nav
	var h=scene.habitat
	assert(nav.ready)
	var results=[]
	var note=func(r): results.append(r)
	nav.finished.connect(note)
	var said=[]
	var hear=func(text): said.append(text)
	feel.notice.connect(hear)
	# Room to room, all the way round.
	scene.jump(0)
	feel.step(1/30.)
	var slowest=0.
	var most=0
	for id in scene.room_views:
		var goal=scene.unit.viewpoints[scene.room_views[id]].pos
		goal.y=0.
		results.clear()
		var closed=null
		var time=follow(scene,60) if feel.walk_to(goal) else 0.
		if results!=["arrived"]:
			closed=shut_the_way(scene,goal,results)
			assert(closed!=null,"No way to "+id)
		assert(results==["arrived"],"%s: %s" % [id,results])
		assert(scene.unit.room_id_at(feel.body)==id)
		assert(Vector2(feel.body.x-goal.x,feel.body.z-goal.z).length()<.45)
		slowest=maxf(slowest,time)
		most=maxi(most,nav.expansions)
		assert(nav.expansions<=nav.limit)
		if closed!=null:
			stand(scene,scene.unit.viewpoints[0].pos)
			h.use(closed)
			for i in 60:h.tick(.033,true)
	# Shut doors: known before starting, and shut while walking.
	var shut=0
	for a in h.items:
		if a.kind!="door" or a.entry:continue
		var axis=(h.v(a.at)-h.v(a.pivot)).slide(Vector3.UP).normalized().cross(Vector3.UP)
		var near=null
		var far=null
		for d in [.8,1.,1.2]:
			for aside in [0.,-.2,.2,-.4,.4]:
				var off=axis.cross(Vector3.UP)*aside
				if near==null and not scene.unit.blocked(h.v(a.at)+axis*d+off,.184):near=h.v(a.at)+axis*d+off
				if far==null and not scene.unit.blocked(h.v(a.at)-axis*d+off,.184):far=h.v(a.at)-axis*d+off
		if near==null or far==null:continue
		# Only a door that is the single way in must report itself.
		for turn in 2:
			stand(scene,near)
			h.use(a)
			for i in 30:h.tick(.033,true)
			if a.progress==1.:break
			# It will not shut on someone. Stand on the side it does not swing over.
			assert(a.progress==0. or not a.on)
			for i in 60:h.tick(.033,true)
			var swap=near
			near=far
			far=swap
		if a.progress!=1.:continue
		results.clear()
		assert(feel.walk_to(Vector3(far.x,0,far.z)))
		var room=scene.unit.room_id_at(feel.body)
		follow(scene,60)
		if results==["door"]:
			assert(nav.closed_door==a.block and scene.unit.room_id_at(feel.body)==room)
			shut+=1
			h.use(a)
			for i in 30:h.tick(.033,true)
			stand(scene,near)
			results.clear()
			feel.walk_to(Vector3(far.x,0,far.z))
			follow(scene,60,func(frame):
				if frame==4:h.use(a))
			# It either got through first, or the door closed and said so.
			assert(results in [["door"],["arrived"]],str(results))
		if a.on:h.use(a)
		for i in 60:h.tick(.033,true)
		assert(a.progress==0.)
	assert(shut>0)
	# Only a known shut door says so.
	assert(said.size()>=shut and said.all(func(t): return t=="Open door first"),str(said))
	feel.notice.disconnect(hear)
	# A stick takes over at once, and so does a pause.
	stand(scene,scene.unit.viewpoints[0].pos)
	var other=scene.unit.viewpoints[scene.room_views.values().back()].pos
	assert(feel.walk_to(other*Vector3(1,0,1)))
	for i in 5:feel.step(1/30.)
	assert(nav.active() and feel.ring.visible)
	scene.motion=Vector2(0,-1)
	feel.step(1/30.)
	scene.motion=Vector2.ZERO
	assert(not nav.active() and not feel.ring.visible)
	assert(feel.walk_to(other*Vector3(1,0,1)))
	feel.command(["pause",true])
	assert(not nav.active())
	feel.command(["pause",false])
	# Pushing at an angled leaf slides along it and never enters it.
	var slid=0
	for a in h.items:
		if a.kind!="door":continue
		scene.jump(0)
		if not h.animate_leaf(a,.5):continue
		var b=h.blockers[a.block]
		var along=Vector3.RIGHT.rotated(Vector3.UP,b.rotation)
		var across=Vector3.BACK.rotated(Vector3.UP,b.rotation)
		if b.size.x<b.size.z:
			var swap=along
			along=across
			across=swap
		for side in [-1.,1.]:
			var p=b.at+across*side*(minf(b.size.x,b.size.z)*.5+.19)
			p.y=1.57
			if scene.unit.blocked(p,.184):continue
			var want=(-across*side+along*.6).normalized()*.03
			var q=p
			for i in 8:
				q=feel.walker.advance(q,want)
				assert(not scene.unit.blocked(q,.184))
			if (q-p).dot(along)>.05:slid+=1
		h.animate_leaf(a,0.)
	assert(slid>0)
	# Walking speed, and how far the head moves from the body.
	stand(scene,scene.unit.viewpoints[0].pos)
	var longest=[0.,0.]
	assert(feel.walk_to(other*Vector3(1,0,1)))
	var fastest=0.
	while nav.active():
		var was=feel.body
		feel.step(1/30.)
		fastest=maxf(fastest,Vector2(feel.body.x-was.x,feel.body.z-was.z).length()*30.)
		var off=scene.camera.position-feel.body
		longest=[maxf(longest[0],absf(off.y+feel.walker.rise)),maxf(longest[1],Vector2(off.x,off.z).length())]
	assert(fastest<1.27 and fastest>1.2,str(fastest))
	assert(longest[0]>.008 and longest[0]<=.0101 and longest[1]<=.0041,str(longest))
	feel.set_reduced(true)
	# The eye may still be settling after a step in the floor, so the two sums round differently.
	assert(feel.walker.eye(1.).is_equal_approx(feel.body-Vector3.UP*feel.walker.rise))
	feel.set_reduced(false)
	nav.finished.disconnect(note)
	scene.jump(0)
	print("PATH_PASS slowest %.1f s, most cells %d, shut doors %d, slides %d" % [slowest,most,shut,slid])

static func shut_the_way(scene,goal,results):
	# An open leaf stands before the next door. Shut the one that bars the way, and walk on.
	var h=scene.habitat
	for a in h.items:
		if a.kind!="door" or a.entry:continue
		var axis=(h.v(a.at)-h.v(a.pivot)).slide(Vector3.UP).normalized().cross(Vector3.UP)
		# It will not shut on someone, so try a few places on either side, clear of its swing.
		for i in 24:
			var spot=h.v(a.at)+axis*[1.1,-1.1,1.5,-1.5][i%4]+axis.cross(Vector3.UP)*[0.,.4,-.4,.8,-.8,1.2][i/4]
			if scene.unit.blocked(spot,.184) or scene.unit.room_id_at(spot)=="":continue
			stand(scene,spot)
			h.use(a)
			for k in 60:h.tick(.033,true)
			results.clear()
			if a.progress==1. and scene.feel.walk_to(goal):follow(scene,60)
			if results==["arrived"]:return a
			if scene.feel.nav.active():scene.feel.nav.cancel()
			if a.on:h.use(a)
			for k in 60:h.tick(.033,true)
	return null

static func measures(scene):
	var m=scene.feel.measure
	var h=scene.habitat
	var unit=scene.unit
	assert(m.available())
	scene.jump(0)
	scene.feel.step(1/30.)
	# Opposite walls read what the plan says, from the middle of every room.
	var pairs=0
	var worst=0.
	for room in unit.floors:
		var middle=Vector3((room.min_x+room.max_x)*.5,2.35,(room.min_z+room.max_z)*.5)
		for axis in [Vector3.RIGHT,Vector3.BACK]:
			var a=m.ray(middle,axis)
			var b=m.ray(middle,-axis)
			# Under a low ceiling a crown moulding reaches down to here.
			if not a.is_empty() and not b.is_empty():
				var low=[m.ray(middle+Vector3.DOWN*.25,axis),m.ray(middle+Vector3.DOWN*.25,-axis)]
				if low.all(func(r):return not r.is_empty() and r.owner=="") and low[0].distance+low[1].distance>a.distance+b.distance+.002:
					a=low[0]
					b=low[1]
			if a.is_empty() or b.is_empty() or a.owner!="" or b.owner!="":continue
			var ends=[]
			for d in [axis,-axis]:
				var near=INF
				for wall in unit.blocks.values():
					if wall.kind!="wall":continue
					# Colliders need not reach the ceiling, so compare on their own level.
					var from=Vector3(middle.x,wall.at.y,middle.z)
					var hit=AABB(wall.at-wall.size*.5,wall.size).intersects_ray(from,d)
					if hit!=null:near=minf(near,from.distance_to(hit))
				ends.append(near)
			# Tile, or a room's own paint, is a skin of 11 mm on a wall, on neither, one or both. The tape stops at it.
			var short=ends[0]+ends[1]-a.distance-b.distance
			var error=minf(absf(short),minf(absf(short-.011),absf(short-.022)))
			if error<.1:
				pairs+=1
				worst=maxf(worst,error)
				if error>=.002:print("MEASURE_OFF ",room.id," ",axis," ",[a.distance,b.distance,ends])
	assert(pairs>=2,"Only %d pairs" % pairs)
	assert(worst<.002,str(worst))
	# The mode: prompts off, and everything back afterwards.
	assert(m.start() and h.quiet)
	h.tick(.02,true)
	assert(h.selected==null and h.prompt=="")
	m.choose("sofa")
	var states={}
	var checked=0
	for p in m.presets:
		m.preset=p
		states[p.id]={}
		for turn in 2:
			m.quarter=turn
			for room in unit.floors:
				for i in range(1,10):
					for j in range(1,10):
						var at=Vector3(lerpf(room.min_x,room.max_x,i*.1),room.y,lerpf(room.min_z,room.max_z,j*.1))
						var verdict=m.judge(at)
						states[p.id][verdict.state]=states[p.id].get(verdict.state,0)+1
						checked+=1
						if verdict.state=="no":continue
						# Never approve a spot that a collider in this build stands in.
						var half=m.half()
						for b in unit.blocks.values():
							if b.at.y-b.size.y*.5>p.height or b.has("rotation"):continue
							# A walking collider reaches the floor below a screen that hangs.
							if m.volumes.any(func(v): return v.kind==b.kind and v.at.y-v.size.y*.5>p.height+.02):continue
							assert(absf(at.x-b.at.x)>=half.x+b.size.x*.5-.02 or absf(at.z-b.at.z)>=half.y+b.size.z*.5-.02,
								"%s approved inside %s at %s" % [p.id,b.kind,at])
	# Hiding loose furniture: drawn geometry only, and it all comes back.
	var solids=unit.blocks.size()
	var before=scene.building.get_children().filter(func(n): return n.visible).size()
	m.set_hidden(true)
	assert(not m.can_hide() or scene.building.get_children().filter(func(n): return n.visible).size()<before)
	assert(unit.blocks.size()==solids)
	var body=scene.feel.body
	scene.motion=Vector2(0,-1)
	for i in 10:scene.feel.step(1/30.)
	scene.motion=Vector2.ZERO
	# With nothing to hide the visit just goes on.
	assert(not m.can_hide() or scene.feel.body.is_equal_approx(body),"Walked while furniture was hidden")
	# A jump leaves the mode completely.
	scene.jump(1)
	assert(not m.active and not h.quiet and m.measures.is_empty() and m.ghost==null)
	assert(scene.building.get_children().filter(func(n): return n.visible).size()==before)
	scene.jump(0)
	print("MEASURE_PASS pairs %d, worst %.4f m, fit spots %d %s, first use %.0f ms" % [pairs,worst,checked,states,m.surfaces.read_ms])
