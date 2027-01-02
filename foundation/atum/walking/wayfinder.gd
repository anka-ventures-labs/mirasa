extends RefCounted
# Finds the way to a point on the floor. The grid from tools/walking knows what never moves. Doors
# and sliding panels are drawn over it here as they move. This file says where to go: the caller
# moves the body, or walker.gd does.

# "arrived", "blocked", or "door" when `closed_door` is what stands in the way.
signal finished(result: String)

enum { IDLE, SEARCH, WALK, ASK, WAIT }
const Ground := preload("ground.gd")
const Underfoot := preload("../underfoot.gd")
# Paths keep this much more than the body's radius where there is room for it.
const MARGIN := 0.05
# Cells of room beyond which more is no better.
const TIGHT := 7
const TURN := 1.2
# Kinds of block that nobody looks over. One without a kind counts as a wall.
const SOLID := ["wall", "door", "slider", "fixed glass", "window", "rail"]
const COSTS := [1.0, 1.0, 1.0, 1.0, sqrt(2.0), sqrt(2.0), sqrt(2.0), sqrt(2.0)]

# How far beside a tap to look for a place to stand, and how many cells to try in all. A frame ends
# its share of the search after so many cells or microseconds.
var reach := 0.4
var limit := 40000
var per_frame := 2500
var frame_usec := 6000

var ground
var leaves := {}
var ready := false
var state := IDLE
# The point that was asked for, and the place to stand near it.
var wanted := Vector3.ZERO
var goal := Vector3.ZERO
var path := []
var index := 0
var expansions := 0
var replans := 0
var closed_door = null

var radius := 0.184
var step := 0.2
var width := 0
var height := 0
var cell := 0.05
var origin := Vector2.ZERO
var mask := PackedByteArray()
var clearance := PackedByteArray()
# Height of the floor in every cell.
var floor_y := PackedFloat32Array()
# The mask without the cells that a leaf covers now.
var open := PackedByteArray()
var stamp = null
# Between two free cells can lie the tip of a turned block, a crack or a kerb. Steps from the cells
# around those are tested exactly.
var care := PackedByteArray()
var fixed_care := PackedByteArray()
var turned := []
var turned_leaves := []
# Shut doors that the search takes for open, to learn which one is in the way.
var gone := []

var start_cell := -1
var goal_cell := -1
var score := PackedFloat32Array()
var came := PackedInt32Array()
var shut := PackedByteArray()
var heap_keys := PackedFloat32Array()
var heap := PackedInt32Array()
var stuck := 0.0
# Frames since a leaf last moved.
var calm := 2


# `leaves` names the moving blocks. Each value is a function that says whether the leaf is closed.
func setup(on, grid: Dictionary, moving := {}) -> void:
	cancel()
	ground = on
	leaves = moving
	stamp = null
	gone = []
	ready = false
	if grid.is_empty(): return
	Underfoot.check(on, Underfoot.WAY)
	width = int(grid.dims[0])
	height = int(grid.dims[1])
	cell = grid.cell
	radius = grid.radius
	step = grid.step
	origin = Vector2(grid.origin[0], grid.origin[1])
	mask = PackedByteArray()
	var bit := 0
	for count in grid.mask:
		var run := PackedByteArray()
		run.resize(int(count))
		run.fill(bit)
		mask.append_array(run)
		bit = 1 - bit
	clearance = expand(grid.clearance)
	floor_y = PackedFloat32Array()
	floor_y.resize(width * height)
	var ids := expand(grid.floor)
	for i in ids.size():
		if ids[i]: floor_y[i] = grid.floors[ids[i] - 1].y
	fixed_care = PackedByteArray()
	fixed_care.resize(width * height)
	for f in ground.floors: outline(f)
	turned = []
	for id in ground.blocks:
		if id in leaves or ground.blocks[id].get("rotation", 0.0) == 0.0: continue
		turned.append(ground.blocks[id])
		draw(ground.blocks[id], fixed_care, cell * 1.5, 1)
	ready = mask.size() == width * height
	if not ready: push_error("The walking grid does not have the size it states")


func expand(pairs: Array) -> PackedByteArray:
	var out := PackedByteArray()
	for i in range(0, pairs.size(), 2):
		var run := PackedByteArray()
		run.resize(int(pairs[i + 1]))
		run.fill(int(pairs[i]))
		out.append_array(run)
	return out


# ---------- geometry ----------


func cell_at(p: Vector3) -> int:
	var x := roundi((p.x - origin.x) / cell)
	var z := roundi((p.z - origin.y) / cell)
	return -1 if x < 0 or z < 0 or x >= width or z >= height else z * width + x


func point_of(i: int) -> Vector3:
	@warning_ignore("integer_division")
	return Vector3(origin.x + (i % width) * cell, 0, origin.y + (i / width) * cell)


func clear(from: Vector3, to: Vector3, room := radius) -> bool:
	for b in ground.blocks.values():
		if Ground.crosses(b, from, to, room): return false
	return ground.level(from, to, step)


func refresh() -> bool:
	# Draw the moving leaves again if any of them moved. True when they did.
	var now := []
	for id in leaves:
		var b = ground.blocks.get(id)
		now.append(null if b == null else [b.at, b.size, b.get("rotation", 0.0)])
	if now == stamp: return false
	stamp = now
	open = mask.duplicate()
	care = fixed_care.duplicate()
	turned_leaves = []
	for id in leaves:
		var b = ground.blocks.get(id)
		if b == null or id in gone: continue
		draw(b, open, 0.0, 0)
		if b.get("rotation", 0.0) != 0.0:
			turned_leaves.append(b)
			draw(b, care, cell * 1.5, 1)
	return true


func outline(f: Dictionary) -> void:
	# Mark the cells from which a step may cross the edge of a floor.
	var far := cell * 1.5
	if f.get("rotation", 0.0) != 0.0:
		var half := Vector3(f.max_x - f.min_x, 0, f.max_z - f.min_z) * 0.5
		var middle := Vector3(f.min_x, 0, f.min_z) + half
		for way in [Vector3(1, 0, 0), Vector3(-1, 0, 0), Vector3(0, 0, 1), Vector3(0, 0, -1)]:
			draw({"at": middle + (way * half).rotated(Vector3.UP, f.rotation), "size": Vector3(half.x * 2.0 * absf(way.z), 0, half.z * 2.0 * absf(way.x)),
				"rotation": f.rotation}, fixed_care, far - radius, 1)
		return
	for z in range(maxi(0, ceili((f.min_z - far - origin.y) / cell)), mini(height - 1, floori((f.max_z + far - origin.y) / cell)) + 1):
		var at := origin.y + z * cell
		var whole: bool = at - f.min_z < far or f.max_z - at < far
		for side in [[f.min_x - far, f.max_x + far]] if whole else [[f.min_x - far, f.min_x + far], [f.max_x - far, f.max_x + far]]:
			for x in range(maxi(0, ceili((side[0] - origin.x) / cell)), mini(width - 1, floori((side[1] - origin.x) / cell)) + 1):
				fixed_care[z * width + x] = 1


func draw(b: Dictionary, cells: PackedByteArray, more: float, value: int) -> void:
	# Fill the cells where a body would touch a block, or come within `more` of that.
	var turn := Vector2.from_angle(b.get("rotation", 0.0)).abs()
	var wide: float = (b.size.x * turn.x + b.size.z * turn.y) * 0.5 + (radius + more) * (turn.x + turn.y)
	var deep: float = (b.size.x * turn.y + b.size.z * turn.x) * 0.5 + (radius + more) * (turn.x + turn.y)
	var x0 := maxi(0, floori((b.at.x - wide - origin.x) / cell))
	var x1 := mini(width - 1, ceili((b.at.x + wide - origin.x) / cell))
	var z0 := maxi(0, floori((b.at.z - deep - origin.y) / cell))
	var z1 := mini(height - 1, ceili((b.at.z + deep - origin.y) / cell))
	for z in range(z0, z1 + 1):
		for x in range(x0, x1 + 1):
			var i := z * width + x
			if Ground.inside(b, point_of(i), radius + more) > 0.0: cells[i] = value


func nearest(p: Vector3, seen_from: Callable) -> int:
	# The closest cell to stand in on the same floor that can be told to belong to the point.
	var from := cell_at(p)
	var y: float = ground.floor_height_at(p)
	if from < 0 or is_nan(y): return -1
	var n := ceili(reach / cell)
	var flat := Vector3(p.x, 0, p.z)
	var near := []
	for dz in range(-n, n + 1):
		for dx in range(-n, n + 1):
			var x := from % width + dx
			@warning_ignore("integer_division")
			var z := from / width + dz
			if x < 0 or z < 0 or x >= width or z >= height: continue
			var i := z * width + x
			var d := point_of(i).distance_to(flat)
			if open[i] and d <= reach + 0.001: near.append([d, i])
	near.sort()
	for spot in near:
		if seen_from.call(flat, spot[1]): return spot[1]
	return -1


func sees(from: Vector3, i: int) -> bool:
	# A tap on the rug under a table may mean the floor beside it, but never the floor behind a wall
	# or on another level.
	if absf(floor_y[i] - ground.floor_height_at(from)) > 0.005: return false
	for id in ground.blocks:
		var b: Dictionary = ground.blocks[id]
		if id not in gone and b.get("kind", "wall") in SOLID and Ground.crosses(b, from, point_of(i), 0.0): return false
	return true


func enters(from: Vector3, i: int) -> bool:
	# The body itself must get to its first cell, from the first centimetre on.
	var to := point_of(i)
	return ground.opens(from, to, radius, step, gone) and ground.opens(from, from.move_toward(to, 0.01), radius, step, gone)


# ---------- search ----------


func go(from: Vector3, to: Vector3) -> bool:
	# Start for a point on the floor. False when nobody can stand near it.
	cancel()
	if not ready: return false
	closed_door = null
	replans = 0
	calm = 2
	return plan(from, to)


func plan(from: Vector3, to: Vector3) -> bool:
	if gone.size(): stamp = null
	gone = []
	refresh()
	wanted = to
	start_cell = nearest(from, enters)
	goal_cell = nearest(to, sees)
	if goal_cell < 0 or start_cell < 0:
		state = IDLE
		return false
	goal = point_of(goal_cell)
	goal.y = floor_y[goal_cell]
	begin()
	state = SEARCH
	return true


func begin() -> void:
	var n := width * height
	score.resize(n)
	score.fill(INF)
	came.resize(n)
	came.fill(-1)
	shut.resize(n)
	shut.fill(0)
	heap.clear()
	heap_keys.clear()
	expansions = 0
	score[start_cell] = 0.0
	push(start_cell, octile(start_cell))


func octile(i: int) -> float:
	var dx := absi(i % width - goal_cell % width)
	@warning_ignore("integer_division")
	var dz := absi(i / width - goal_cell / width)
	return maxi(dx, dz) + 0.41421356 * mini(dx, dz)


func push(i: int, key: float) -> void:
	var at := heap.size()
	heap.append(i)
	heap_keys.append(key)
	while at > 0:
		var up := (at - 1) >> 1
		if heap_keys[up] <= key: break
		heap[at] = heap[up]
		heap_keys[at] = heap_keys[up]
		at = up
	heap[at] = i
	heap_keys[at] = key


func pop() -> int:
	var top := heap[0]
	var end := heap.size() - 1
	var i := heap[end]
	var key := heap_keys[end]
	heap.resize(end)
	heap_keys.resize(end)
	if end == 0: return top
	var at := 0
	while true:
		var child := at * 2 + 1
		if child >= end: break
		if child + 1 < end and heap_keys[child + 1] < heap_keys[child]: child += 1
		if heap_keys[child] >= key: break
		heap[at] = heap[child]
		heap_keys[at] = heap_keys[child]
		at = child
	heap[at] = i
	heap_keys[at] = key
	return top


func search(budget: int) -> int:
	# 1 found, 0 still looking, -1 no way, or too far. Eight neighbours, no cut corners.
	var until := Time.get_ticks_usec() + frame_usec
	var steps := [1, -1, width, -width, 1 + width, 1 - width, -1 + width, -1 - width]
	while heap.size():
		if budget <= 0: return 0
		var i := pop()
		if shut[i]: continue
		shut[i] = 1
		if i == goal_cell: return 1
		budget -= 1
		expansions += 1
		if expansions > limit: return -1
		if expansions % 8 == 0 and Time.get_ticks_usec() >= until: budget = 0
		var x := i % width
		# Nothing on the rim of a grid is walkable, but one from elsewhere could be wrong.
		if x == 0 or x == width - 1 or i < width or i >= width * (height - 1): continue
		var careful := care[i] == 1
		var side := [open[i + 1] and (not careful or onto(i, i + 1)), open[i - 1] and (not careful or onto(i, i - 1)),
			open[i + width] and (not careful or onto(i, i + width)), open[i - width] and (not careful or onto(i, i - width))]
		for k in 8:
			var j: int = i + steps[k]
			if shut[j]: continue
			if k < 4:
				if not side[k]: continue
			elif not open[j] or not side[0 if k < 6 else 1] or not side[2 if k % 2 == 0 else 3] or (careful and not onto(i, j)): continue
			# Room to spare costs nothing. Hugging a jamb costs up to twice the distance.
			var cost: float = score[i] + COSTS[k] * (1.0 + maxf(0.0, TIGHT - clearance[j]) / TIGHT)
			if cost < score[j]:
				score[j] = cost
				came[j] = i
				push(j, cost + octile(j))
	return -1


func onto(i: int, j: int) -> bool:
	# One step between neighbours, from a cell that needs care.
	var from := point_of(i)
	var to := point_of(j)
	for list in [turned, turned_leaves]:
		for b in list:
			if Ground.crosses(b, from, to, radius): return false
	return ground.level(from, to, step)


func trail() -> Array:
	var cells := []
	var i := goal_cell
	while i >= 0:
		cells.append(point_of(i))
		i = came[i]
	cells.reverse()
	return cells


func smooth(from: Vector3, cells: Array) -> Array:
	# Pull the string tight wherever the whole straight way is clear, with some margin if there is
	# room. Neighbouring cells are always a legal step.
	var out := []
	var at := Vector3(from.x, 0, from.z)
	var i := 0
	while i < cells.size():
		var best := i
		# Far ones first, halving, so a long hall costs few tests.
		var far := cells.size() - 1
		while far > i:
			if clear(at, cells[far], radius + MARGIN) or (far - i < 6 and clear(at, cells[far])):
				best = far
				break
			far = i + ((far - i) >> 1)
		while best + 1 < cells.size() and clear(at, cells[best + 1], radius + MARGIN): best += 1
		at = cells[best]
		out.append(at)
		i = best + 1
	return out


# ---------- walking ----------


func cancel() -> void:
	state = IDLE
	path = []
	heap.clear()
	heap_keys.clear()


func active() -> bool:
	return state != IDLE


func think(body: Vector3) -> void:
	# Once per frame, before steer(). The work per frame is bounded, so a tap never stalls the picture.
	if state == IDLE: return
	var moved := refresh()
	calm = 0 if moved else calm + 1
	match state:
		WAIT:
			if not plan(body, wanted): fail(body)
		WALK:
			if moved and not still_clear(body) and not plan(body, wanted): fail(body)
		SEARCH, ASK:
			if moved:
				# What was found beside a leaf that has moved since is worthless.
				if not plan(body, wanted): fail(body)
				return
			var found := search(per_frame)
			if state == ASK and found: over(leaf_on(trail()) if found == 1 else null)
			elif found < 0: fail(body)
			elif found:
				path = smooth(body, trail())
				index = 0
				stuck = 0.0
				state = WALK


func still_clear(body: Vector3) -> bool:
	var at := Vector3(body.x, 0, body.z)
	for i in range(index, path.size()):
		if not (clear(at, path[i]) or (i == index and ground.opens(at, path[i], radius, step))): return false
		at = path[i]
	return true


func fail(body: Vector3) -> void:
	path = []
	if calm < 2:
		# A leaf is moving. Nobody knows yet what it will leave open.
		state = WAIT
		return
	# Look for the way again as if every shut door were open. The first one on it is the reason.
	gone = leaves.keys().filter(shut_now)
	stamp = null
	refresh()
	start_cell = nearest(body, enters)
	goal_cell = nearest(wanted, sees)
	if gone.is_empty() or start_cell < 0 or goal_cell < 0:
		over(null)
		return
	begin()
	state = ASK


func over(door) -> void:
	closed_door = door
	cancel()
	finished.emit("blocked" if door == null else "door")


func shut_now(id) -> bool:
	return ground.blocks.has(id) and leaves[id].call()


func leaf_on(way: Array):
	for i in way.size():
		for id in gone:
			if ground.blocks.has(id) and Ground.crosses(ground.blocks[id], way[maxi(0, i - 1)], way[i], radius): return id
	return null


func steer(body: Vector3) -> Vector3:
	# The direction to walk in now, or zero.
	if state != WALK: return Vector3.ZERO
	var at := Vector3(body.x, 0, body.z)
	while index < path.size() - 1:
		var near := at.distance_to(path[index])
		# From beside a corner the next leg may not be free, for instance along the edge of a step.
		if near < 5e-5 or (near < 0.35 and clear(at, path[index + 1])): index += 1
		else: break
	var d: Vector3 = path[index] - at
	# Close by is good enough, but not at the foot of the step below.
	if index == path.size() - 1 and d.length() < 0.05 and (d.length() < 1e-4 or absf(ground.floor_height_at(at) - goal.y) < 0.005):
		cancel()
		finished.emit("arrived")
		return Vector3.ZERO
	return d.normalized()


func again(body: Vector3) -> void:
	# Held up by something that is not on the grid. One new plan per walk, then give up.
	replans += 1
	if replans > 1 or not plan(body, wanted): fail(body)


func walked(body: Vector3, wanted: float, did: float, dt: float) -> void:
	# The caller tests every step against what stands there now. Held up means plan again.
	if state != WALK: return
	stuck = stuck + dt if did < wanted * 0.25 else 0.0
	if stuck > 0.3:
		stuck = 0.0
		stamp = null
		again(body)


static func yaw_step(yaw: float, direction: Vector3, dt: float) -> float:
	# Turn to face the way at no more than TURN, easing out over the last few degrees.
	var error := angle_difference(yaw, atan2(-direction.x, -direction.z))
	return yaw + clampf(error * (1.0 - exp(-5.0 * dt)), -TURN * dt, TURN * dt)
