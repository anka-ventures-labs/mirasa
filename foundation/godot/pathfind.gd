extends RefCounted
# Walk to a tapped floor point. The lattice in frame.nav (foundation/nav/lattice.py) knows
# the permanent blockers; doors and sliding panels are drawn over it here as they move.
# This file decides where to walk. The caller moves the body and owns collision.
signal finished(result: String)

enum { IDLE, SEARCH, WALK }
const RADIUS := .184
const SNAP := .4
const LIMIT := 40000
const PER_FRAME := 2500
# Paths keep this much more than the body's radius where there is room for it.
const MARGIN := .05
const TIGHT := 7
const TURN := 1.2
const COSTS := [1.,1.,1.,1.,sqrt(2.),sqrt(2.),sqrt(2.),sqrt(2.)]

var unit
var habitat
var ready := false
var state := IDLE
var goal := Vector3.ZERO
var path := []
var index := 0
var expansions := 0
var replans := 0
# The closed door that stands between the body and the last goal, or null.
var closed_door = null

var width := 0
var height := 0
var cell := .05
var origin := Vector2.ZERO
var mask := PackedByteArray()
var clearance := PackedByteArray()
var floor_ids := PackedByteArray()
var live := PackedByteArray()
var leaves := {}
var stamp := []

var start_cell := -1
var goal_cell := -1
var score := PackedFloat32Array()
var came := PackedInt32Array()
var shut := PackedByteArray()
var heap_keys := PackedFloat32Array()
var heap := PackedInt32Array()
var ignore_live := false
var stuck := 0.
var last_error := ""

func setup(frame, habitat_node):
	unit=frame
	habitat=habitat_node
	var nav=unit.spec.get("nav")
	if nav==null:return
	width=int(nav.dims[0])
	height=int(nav.dims[1])
	cell=nav.cell
	origin=Vector2(nav.origin[0],nav.origin[1])
	mask.resize(width*height)
	live.resize(width*height)
	var at=0
	var open=0
	for count in nav.mask:
		for i in range(at,at+int(count)):mask[i]=open
		at+=int(count)
		open=1-open
	clearance=expand(nav.clearance)
	floor_ids=expand(nav.floor)
	for a in habitat.items:
		if a.kind in ["door","slider"]: leaves[a.block]=a
	ready=true

func expand(pairs):
	var out=PackedByteArray()
	out.resize(width*height)
	var at=0
	for i in range(0,pairs.size(),2):
		for j in range(at,at+int(pairs[i+1])):out[j]=int(pairs[i])
		at+=int(pairs[i+1])
	return out

# ---------- geometry ----------

func cell_at(p: Vector3) -> int:
	var x=roundi((p.x-origin.x)/cell)
	var z=roundi((p.z-origin.y)/cell)
	return -1 if x<0 or z<0 or x>=width or z>=height else z*width+x

func point_of(i: int) -> Vector3:
	return Vector3(origin.x+(i%width)*cell,0,origin.y+floorf(float(i)/width)*cell)

static func crosses(b, from: Vector3, to: Vector3, radius: float) -> bool:
	# Swept form of UnitFrame.blocked: the whole segment against one grown footprint.
	var rot=-b.get("rotation",0.)
	var p=(from-b.at).rotated(Vector3.UP,rot)
	var d=(to-from).rotated(Vector3.UP,rot)
	var low=0.
	var high=1.
	for axis in [0,2]:
		var half=b.size[axis]*.5+radius
		if absf(d[axis])<1e-9:
			if absf(p[axis])>=half:return false
			continue
		var t0=(-half-p[axis])/d[axis]
		var t1=(half-p[axis])/d[axis]
		low=maxf(low,minf(t0,t1))
		high=minf(high,maxf(t0,t1))
		if low>=high:return false
	return true

func clear(from: Vector3, to: Vector3, radius := RADIUS) -> bool:
	# Continuous: no sampling between the ends, except for the floor under them.
	for b in unit.blocks.values():
		if crosses(b,from,to,radius):return false
	var steps=maxi(1,ceili(from.distance_to(to)/.025))
	for i in range(steps+1):
		if not unit.floor_at(from.lerp(to,float(i)/steps)):return false
	return true

static func is_closed(a) -> bool:
	# A slider rests parked open and an entry door rests shut. Others rest open.
	return a.on if a.kind=="slider" else a.on!=a.entry

func refresh() -> bool:
	# Redraw the moving leaves if any of them moved. True when they did.
	var now=[]
	for id in leaves:
		var b=unit.blocks.get(id)
		now.append([] if b==null else [b.at,b.get("rotation",0.)])
	if now==stamp:return false
	stamp=now
	live.fill(0)
	for id in leaves:
		var b=unit.blocks.get(id)
		if b==null:continue
		var reach=Vector2(b.size.x,b.size.z).length()*.5+RADIUS*1.5
		var x0=maxi(0,floori((b.at.x-reach-origin.x)/cell))
		var x1=mini(width-1,ceili((b.at.x+reach-origin.x)/cell))
		var z0=maxi(0,floori((b.at.z-reach-origin.y)/cell))
		var z1=mini(height-1,ceili((b.at.z+reach-origin.y)/cell))
		for z in range(z0,z1+1):
			for x in range(x0,x1+1):
				var i=z*width+x
				var p=point_of(i)
				p.y=b.at.y
				if crosses(b,p,p,RADIUS):live[i]=1
	return true

func walkable(i: int) -> bool:
	return mask[i]==1 and (ignore_live or live[i]==0)

func nearest(p: Vector3, sight: float) -> int:
	# The closest walkable cell within SNAP on the same floor, in a straight clear line.
	var best=-1
	var distance=SNAP+.001
	var y=unit.floor_height_at(p)
	var from=cell_at(p)
	if from<0 or is_nan(y):return -1
	var n=ceili(SNAP/cell)
	for dz in range(-n,n+1):
		for dx in range(-n,n+1):
			var x=from%width+dx
			@warning_ignore("integer_division")
			var z=from/width+dz
			if x<0 or z<0 or x>=width or z>=height or not walkable(z*width+x):continue
			var q=point_of(z*width+x)
			var d=Vector2(q.x-p.x,q.z-p.z).length()
			if d>=distance or absf(unit.floor_height_at(q)-y)>.005:continue
			var flat=Vector3(p.x,0,p.z)
			if not sees(flat,q,sight):continue
			distance=d
			best=z*width+x
	return best

func sees(from, to, radius) -> bool:
	for b in unit.blocks.values():
		if b.kind in ["wall","door","slider","fixed glass","window","rail"] and crosses(b,from,to,radius):return false
	return true

# ---------- search ----------

func go(from: Vector3, to: Vector3) -> bool:
	# Start walking to a floor point. False when nothing near it can be stood on.
	cancel()
	if not ready:return false
	closed_door=null
	replans=0
	return plan(from,to)

func plan(from, to) -> bool:
	refresh()
	ignore_live=false
	start_cell=nearest(from,0.)
	goal_cell=nearest(to,0.)
	if goal_cell<0 or start_cell<0:
		last_error="spot"
		return false
	goal=point_of(goal_cell)
	goal.y=unit.floor_height_at(goal)
	begin()
	state=SEARCH
	return true

func begin():
	var n=width*height
	score.resize(n)
	score.fill(INF)
	came.resize(n)
	came.fill(-1)
	shut.resize(n)
	shut.fill(0)
	heap.clear()
	heap_keys.clear()
	expansions=0
	score[start_cell]=0.
	push(start_cell,octile(start_cell))

func octile(i: int) -> float:
	var dx=absi(i%width-goal_cell%width)
	@warning_ignore("integer_division")
	var dz=absi(i/width-goal_cell/width)
	return maxi(dx,dz)+.41421356*mini(dx,dz)

func push(i: int, key: float):
	var at=heap.size()
	heap.append(i)
	heap_keys.append(key)
	while at>0:
		var up=(at-1)>>1
		if heap_keys[up]<=key:break
		heap[at]=heap[up]
		heap_keys[at]=heap_keys[up]
		at=up
	heap[at]=i
	heap_keys[at]=key

func pop() -> int:
	var top=heap[0]
	var end=heap.size()-1
	var i=heap[end]
	var key=heap_keys[end]
	heap.resize(end)
	heap_keys.resize(end)
	if end==0:return top
	var at=0
	while true:
		var child=at*2+1
		if child>=end:break
		if child+1<end and heap_keys[child+1]<heap_keys[child]:child+=1
		if heap_keys[child]>=key:break
		heap[at]=heap[child]
		heap_keys[at]=heap_keys[child]
		at=child
	heap[at]=i
	heap_keys[at]=key
	return top

func search(budget: int) -> int:
	# 1 found, 0 still looking, -1 no way (or the limit). Eight neighbours, no cut corners.
	var steps=[1,-1,width,-width,1+width,1-width,-1+width,-1-width]
	while heap.size():
		if budget<=0:return 0
		var i=pop()
		if shut[i]:continue
		shut[i]=1
		if i==goal_cell:return 1
		budget-=1
		expansions+=1
		if expansions>LIMIT:return -1
		var x=i%width
		# Nothing on the rim of the grid is walkable, but a frame from elsewhere could be wrong.
		if x==0 or x==width-1 or i<width or i>=width*(height-1):continue
		var side=[walkable(i+1),walkable(i-1),walkable(i+width),walkable(i-width)]
		for k in 8:
			var j=i+steps[k]
			if k<4:
				if not side[k]:continue
			elif not side[0 if k<6 else 1] or not side[2 if k%2==0 else 3] or not walkable(j):continue
			if shut[j]:continue
			# Room to spare costs nothing. Hugging a jamb costs up to twice the distance.
			var cost=score[i]+COSTS[k]*(1.+maxf(0.,TIGHT-clearance[j])/TIGHT)
			if cost<score[j]:
				score[j]=cost
				came[j]=i
				push(j,cost+octile(j))
	return -1

func trail() -> Array:
	var cells=[]
	var i=goal_cell
	while i>=0:
		cells.append(point_of(i))
		i=came[i]
	cells.reverse()
	return cells

func smooth(from: Vector3, cells: Array) -> Array:
	# Pull the string tight wherever the whole straight way is clear, with some margin if
	# the lattice path had it. Neighbouring cells are always a legal step.
	var out=[]
	var at=Vector3(from.x,0,from.z)
	var i=0
	while i<cells.size():
		var best=i
		# Try far first, halving, so a long hall costs few tests.
		var far=cells.size()-1
		while far>i:
			if clear(at,cells[far],RADIUS+MARGIN) or (far-i<6 and clear(at,cells[far])):
				best=far
				break
			far=i+((far-i)>>1)
		# Walk on from there while the next cells stay in sight.
		while best+1<cells.size() and clear(at,cells[best+1],RADIUS+MARGIN):best+=1
		at=cells[best]
		out.append(at)
		i=best+1
	return out

# ---------- walking ----------

func cancel():
	state=IDLE
	path=[]
	heap.clear()
	heap_keys.clear()

func active() -> bool:
	return state!=IDLE

func think(body: Vector3):
	# Once per frame, before steer(). Bounded work, so a tap never stalls the picture.
	if state==SEARCH:
		if refresh():
			# Results against a leaf that has moved since are worthless.
			if not plan(body,goal):fail(body)
			return
		var found=search(PER_FRAME)
		if found==0:return
		if found<0:
			fail(body)
			return
		path=smooth(body,trail())
		index=0
		stuck=0.
		state=WALK
	elif state==WALK and refresh():
		var at=Vector3(body.x,0,body.z)
		for i in range(index,path.size()):
			if not clear(at,path[i]):
				again(body)
				return
			at=path[i]

func again(body):
	# One new plan per obstruction, then give up.
	replans+=1
	if replans>1 or not plan(body,goal):fail(body)

func fail(body):
	closed_door=door_between(body)
	cancel()
	finished.emit("door" if closed_door!=null else "blocked")

func door_between(body):
	# Search again as if every leaf were gone. A closed one on that way is the reason.
	if start_cell<0 or goal_cell<0:return null
	start_cell=nearest(body,0.) if nearest(body,0.)>=0 else start_cell
	ignore_live=true
	begin()
	var way=trail() if search(LIMIT)==1 else []
	ignore_live=false
	for i in way.size():
		for id in leaves:
			var b=unit.blocks.get(id)
			if b!=null and is_closed(leaves[id]) and crosses(b,way[maxi(0,i-1)],way[i],RADIUS):return leaves[id]
	return null

func steer(body: Vector3) -> Vector3:
	# The world direction to walk in now, or zero.
	if state!=WALK:return Vector3.ZERO
	var at=Vector3(body.x,0,body.z)
	while index<path.size()-1:
		var near=at.distance_to(path[index])
		if near<.06 or (near<.35 and clear(at,path[index+1])):index+=1
		else:break
	var d=path[index]-at
	if index==path.size()-1 and d.length()<.05:
		cancel()
		finished.emit("arrived")
		return Vector3.ZERO
	return d.normalized()

func walked(body: Vector3, wanted: float, did: float, dt: float):
	# The caller tests every step against the live colliders. Held up means plan again.
	if state!=WALK:return
	stuck=stuck+dt if did<wanted*.25 else 0.
	if stuck>.3:
		stuck=0.
		stamp=[]
		again(body)

static func yaw_step(yaw: float, direction: Vector3, dt: float) -> float:
	# Turn to face the way at no more than TURN, easing out over the last few degrees.
	var error=angle_difference(yaw,atan2(-direction.x,-direction.z))
	return yaw+clampf(error*(1.-exp(-5.*dt)),-TURN*dt,TURN*dt)
