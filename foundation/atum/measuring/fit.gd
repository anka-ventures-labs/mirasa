extends RefCounted
# Would a piece of furniture fit here? Not only its own space counts: nothing may stand in it or hang
# into it, no door may sweep it, and somebody must be able to walk up to it.

const HEAD := 1.9
const CELL := 0.05

# As walking/ground.gd has them: { min_x, max_x, min_z, max_z, y }, never two above each other.
var floors: Array = []
# What takes up space, with its true heights: { at, size, rotation about Y or none, flush: true for a
# wall, whose skirting may stand proud of it }, and whatever the host wants to find again.
var things: Array = []
# Doors: { pivot, at, size, angle }, the leaf where it stands at no angle, and how far it swings.
var doors: Array = []
# Sliding panels: { at, size, along }, the leaf at one end and its whole way.
var panels: Array = []
# Above the floor, or INF for the open air.
var ceiling := INF
# Where people come in, a point where somebody can stand. Furniture that nobody can walk up to from
# there does not fit.
var entrance := Vector3.ZERO
var radius := 0.184
var step := 0.2

var walks := {}


# Call it when floors, things or the radius have changed.
func changed() -> void:
	walks = {}


func floor_height_at(p: Vector3) -> float:
	for f in floors:
		if p.x >= f.min_x and p.x <= f.max_x and p.z >= f.min_z and p.z <= f.max_z: return f.y
	return NAN


static func half(piece: Dictionary, quarter: int) -> Vector2:
	var h := Vector2(piece.size[0], piece.size[1]) * 0.5
	return h if quarter % 2 == 0 else Vector2(h.y, h.x)


static func toward(side: String, quarter: int) -> Vector2:
	var d: Vector2 = {"front": Vector2(0, 1), "back": Vector2(0, -1), "left": Vector2(-1, 0), "right": Vector2(1, 0)}[side]
	# A quarter turn about Y takes +Z to +X.
	for i in posmod(quarter, 4): d = Vector2(d.y, -d.x)
	return d


# How far to move an upright rectangle so that it just leaves a box: the shortest way out, or zero
# if they are apart. Separating axes, so the box may be turned.
static func overlap(r: Rect2, at: Vector3, size: Vector3, turn := 0.0, grow := 0.0) -> Vector2:
	# About Y, a positive turn takes +X to -Z.
	var u := Vector2(cos(turn), -sin(turn))
	var v := Vector2(sin(turn), cos(turn))
	var a := size.x * 0.5 + grow
	var b := size.z * 0.5 + grow
	var h := r.size * 0.5
	var d := r.get_center() - Vector2(at.x, at.z)
	var least := INF
	var out := Vector2.ZERO
	for n: Vector2 in [Vector2(1, 0), Vector2(0, 1), u, v] if turn != 0.0 else [Vector2(0, 1), Vector2(1, 0)]:
		var deep := h.x * absf(n.x) + h.y * absf(n.y) + a * absf(n.dot(u)) + b * absf(n.dot(v)) - absf(n.dot(d))
		if deep <= 0.0: return Vector2.ZERO
		if deep < least:
			least = deep
			out = n * deep * (1.0 if n.dot(d) >= 0.0 else -1.0)
	return out


func hits(r: Rect2, low: float, high: float) -> Array:
	# [thing, the way out of it] for everything between two heights.
	var found := []
	for t in things:
		if t.at.y + t.size.y * 0.5 <= low + 0.03 or t.at.y - t.size.y * 0.5 >= high: continue
		var out := overlap(r, t.at, t.size, t.get("rotation", 0.0), 0.008 if t.get("flush", false) else 0.0)
		if out.length() > 0.002: found.append([t, out])
	return found


func on_floor(r: Rect2, y: float) -> bool:
	# Floors never overlap, so the parts of r on floors of this height must add up to r.
	var area := 0.0
	for f in floors:
		if absf(f.y - y) <= 0.005: area += r.intersection(Rect2(f.min_x, f.min_z, f.max_x - f.min_x, f.max_z - f.min_z)).get_area()
	return area >= r.get_area() - 0.0005


# The place near a tap where a piece stands free: a finger is not precise enough to set a bed flush
# against a wall, so up to 15 cm of overlap mean "against it".
func settle(piece: Dictionary, spot: Vector3, quarter := 0) -> Vector3:
	var from := Vector2(spot.x, spot.z)
	var at := from
	var h := half(piece, quarter)
	for i in 5:
		# It may have gone up or down a step.
		var y := floor_height_at(Vector3(at.x, 0, at.y))
		if is_nan(y) or at.distance_to(from) > 0.15: break
		var push := Vector2.ZERO
		for item in hits(Rect2(at - h, h * 2.0), y, y + piece.height):
			if item[1].length() > push.length(): push = item[1]
		if push == Vector2.ZERO: return Vector3(at.x, y, at.y)
		at += push * (1.0 + 0.001 / push.length())
	var was := floor_height_at(spot)
	return Vector3(spot.x, spot.y if is_nan(was) else was, spot.z)


# `piece`: { size: [width, depth], height, clearance, access: the sides of which one must stay open }
# with its front on +Z before `quarter` turns. Returns { state: "fits", "tight" or "no", reason, by:
# the thing in the way, strip: the floor in front of the open side }. Reasons: "floor", "headroom",
# "taken", "door", and "access" for a piece that is only tight.
func judge(piece: Dictionary, at: Vector3, quarter := 0) -> Dictionary:
	var y := floor_height_at(at)
	if is_nan(y): return {"state": "no", "reason": "floor"}
	var h := half(piece, quarter)
	var r := Rect2(Vector2(at.x, at.z) - h, h * 2.0)
	if piece.height + 0.02 > ceiling: return {"state": "no", "reason": "headroom"}
	for item in hits(r, y, y + piece.height + 0.02):
		var over: bool = item[0].at.y - item[0].size.y * 0.5 > y + 0.3
		return {"state": "no", "reason": "headroom" if over else "taken", "by": item[0]}
	if not on_floor(r, y): return {"state": "no", "reason": "floor"}
	if swept(r, y, y + piece.height): return {"state": "no", "reason": "door"}
	var depth: float = piece.get("clearance", 0.6)
	# Nobody walks where a head has no room.
	for side in piece.get("access", ["front"]) if ceiling >= HEAD else []:
		var way := toward(side, quarter)
		var strip := Rect2(Vector2.ZERO, Vector2(depth, r.size.y) if way.x != 0.0 else Vector2(r.size.x, depth))
		strip.position = r.get_center() + way * (h + Vector2.ONE * depth * 0.5) - strip.size * 0.5
		if on_floor(strip, y) and hits(strip, y, y + HEAD).is_empty() and reaches(r, r.get_center() + way * (h + Vector2.ONE * maxf(depth * 0.5, radius + 0.005))):
			return {"state": "fits", "reason": "", "strip": strip}
	return {"state": "tight", "reason": "access"}


func swept(r: Rect2, low: float, high: float) -> bool:
	# Everywhere a leaf can be, not just where it is now.
	for p in panels:
		if p.at.y + p.size.y * 0.5 <= low + 0.03 or p.at.y - p.size.y * 0.5 >= high: continue
		var way: Vector3 = p.along
		var turn := atan2(-way.z, way.x)
		var size: Vector3 = p.size
		# The panel's own length lies along its way.
		if overlap(r, p.at + way * 0.5, Vector3(maxf(size.x, size.z) + way.length(), size.y, minf(size.x, size.z)), turn) != Vector2.ZERO: return true
	for d in doors:
		if d.at.y + d.size.y * 0.5 <= low + 0.03 or d.at.y - d.size.y * 0.5 >= high: continue
		# The leaf is 1 cm fatter: that much is asked for, and as far its edge can be from the nearest look.
		var far: float = 0.01 + Vector2(d.at.x - d.pivot.x, d.at.z - d.pivot.z).length() + Vector2(d.size.x, d.size.z).length() * 0.5
		if not Rect2(d.pivot.x - far, d.pivot.z - far, far * 2.0, far * 2.0).intersects(r): continue
		var looks := maxi(1, ceili(absf(d.angle) * far / 0.02))
		for i in looks + 1:
			var turn: float = d.angle * i / looks
			var at: Vector3 = d.pivot + (d.at - d.pivot).rotated(Vector3.UP, turn)
			if overlap(r, at, d.size, turn + d.get("rotation", 0.0), 0.01) != Vector2.ZERO: return true
	return false


# ---------- on foot ----------


func ground() -> Dictionary:
	# Where somebody can stand, with every door out of the way.
	if walks.size(): return walks
	var low := Vector2(INF, INF)
	var high := -low
	for f in floors:
		low = low.min(Vector2(f.min_x, f.min_z))
		high = high.max(Vector2(f.max_x, f.max_z))
	var g := {"x": low.x - CELL, "z": low.y - CELL, "w": ceili((high.x - low.x) / CELL) + 3, "h": ceili((high.y - low.y) / CELL) + 3}
	var y := PackedFloat32Array()
	y.resize(g.w * g.h)
	y.fill(NAN)
	for f in floors: fill(g, y, Rect2(f.min_x, f.min_z, f.max_x - f.min_x, f.max_z - f.min_z), func(_was): return f.y)
	for t in things:
		var top: float = t.at.y + t.size.y * 0.5
		var foot: float = t.at.y - t.size.y * 0.5
		block(g, y, t.at, t.size, t.get("rotation", 0.0), func(was): return NAN if foot < was + HEAD and top > was + 0.03 else was)
	g.y = y
	walks = g
	return g


static func fill(g: Dictionary, cells, r: Rect2, value: Callable) -> void:
	for z in range(maxi(1, ceili((r.position.y - g.z) / CELL - 1e-3)), mini(g.h - 2, floori((r.end.y - g.z) / CELL + 1e-3)) + 1):
		for x in range(maxi(1, ceili((r.position.x - g.x) / CELL - 1e-3)), mini(g.w - 2, floori((r.end.x - g.x) / CELL + 1e-3)) + 1):
			cells[z * g.w + x] = value.call(cells[z * g.w + x])


func block(g: Dictionary, cells, at: Vector3, size: Vector3, turn: float, value: Callable) -> void:
	# The cells in which a body would touch a box.
	var u := Vector2.from_angle(turn).abs()
	var a := size.x * 0.5 + radius
	var b := size.z * 0.5 + radius
	var wide := Vector2(a * u.x + b * u.y, a * u.y + b * u.x)
	var middle := Vector2(at.x, at.z)
	if turn == 0.0:
		fill(g, cells, Rect2(middle - wide, wide * 2.0), value)
		return
	for z in range(maxi(1, ceili((at.z - wide.y - g.z) / CELL)), mini(g.h - 2, floori((at.z + wide.y - g.z) / CELL)) + 1):
		for x in range(maxi(1, ceili((at.x - wide.x - g.x) / CELL)), mini(g.w - 2, floori((at.x + wide.x - g.x) / CELL)) + 1):
			var q := (Vector2(g.x + x * CELL, g.z + z * CELL) - middle).rotated(turn)
			if absf(q.x) < a and absf(q.y) < b: cells[z * g.w + x] = value.call(cells[z * g.w + x])


func home(g: Dictionary) -> int:
	# The cell of the entrance, or the nearest one within a metre where somebody can stand. Never one
	# on another level.
	var level := floor_height_at(entrance)
	var least := 1.0
	var found := -1
	var middle := Vector2i(roundi((entrance.x - g.x) / CELL), roundi((entrance.z - g.z) / CELL))
	var far := ceili(least / CELL)
	for z in range(maxi(0, middle.y - far), mini(g.h, middle.y + far + 1)):
		for x in range(maxi(0, middle.x - far), mini(g.w, middle.x + far + 1)):
			var y: float = g.y[z * g.w + x]
			var off := Vector2(g.x + x * CELL - entrance.x, g.z + z * CELL - entrance.z).length()
			if is_nan(y) or off >= least or absf(y - level) > 0.005: continue
			least = off
			found = z * g.w + x
	return found


func reaches(r: Rect2, to: Vector2) -> bool:
	# Is there a way from the open side of the piece to the entrance, with the piece standing there?
	var g := ground()
	var y: PackedFloat32Array = g.y
	var goal := home(g)
	var seen := PackedByteArray()
	seen.resize(y.size())
	fill(g, seen, r.grow(radius), func(_was): return 1)
	# From the four cells around the point: the nearest one alone may lie in the piece.
	var stack := PackedInt32Array()
	var x0 := floori((to.x - g.x) / CELL)
	var z0 := floori((to.y - g.z) / CELL)
	for z in range(maxi(0, z0), mini(g.h, z0 + 2)):
		for x in range(maxi(0, x0), mini(g.w, x0 + 2)):
			var i: int = z * g.w + x
			if seen[i] or is_nan(y[i]): continue
			seen[i] = 1
			stack.append(i)
	var w: int = g.w
	while stack.size():
		var i := stack[stack.size() - 1]
		stack.resize(stack.size() - 1)
		if i == goal: return true
		for j: int in [i + 1, i - 1, i + w, i - w]:
			# NAN is never within a step of anything.
			if seen[j] == 0 and absf(y[j] - y[i]) <= step + 1e-4:
				seen[j] = 1
				stack.append(j)
	return false
