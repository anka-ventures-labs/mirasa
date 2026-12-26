extends RefCounted
# What a walker can stand on and what stops them: level floors as rectangles, and boxes. One
# storey, in metres, Y up, within 1000 m of the origin: numbers there have no finer steps than HAIR.

# Rounding neither makes a step too high nor puts someone on the very edge beside the floor.
const HAIR := 1e-4

# { min_x, max_x, min_z, max_z, y }. Where two overlap the first one counts.
var floors: Array = []
# name -> { at: Vector3, the middle, size: Vector3, rotation: radians about Y, or none }. Whatever
# is in here stops the walker at any height, so leave out what hangs above a head.
var blocks: Dictionary = {}


func floor_height_at(p: Vector3) -> float:
	return height(floors, p)


static func height(of: Array, p: Vector3) -> float:
	for f in of:
		if (p.x >= f.min_x - HAIR and p.x <= f.max_x + HAIR and p.z >= f.min_z - HAIR
				and p.z <= f.max_z + HAIR): return f.y
	return NAN


static func inside(b: Dictionary, p: Vector3, radius: float) -> float:
	# How deep a body stands in a box, or 0.
	var q: Vector3 = (p - b.at).rotated(Vector3.UP, -b.get("rotation", 0.0))
	return maxf(0.0, minf(b.size.x * 0.5 + radius - absf(q.x), b.size.z * 0.5 + radius - absf(q.z)))


static func leaves(b: Dictionary, from: Vector3, to: Vector3, radius: float) -> bool:
	# Whether someone who stands in a box is on the way out, on the side where they are. Nobody
	# changes sides of the thin way through, or else a door that shuts on someone lets them pass.
	if inside(b, to, radius) >= inside(b, from, radius): return false
	var turn: float = -b.get("rotation", 0.0)
	var p: Vector3 = (from - b.at).rotated(Vector3.UP, turn)
	var q: Vector3 = (to - b.at).rotated(Vector3.UP, turn)
	var thin := 0 if b.size.x <= b.size.z else 2
	var near := 0 if b.size.x * 0.5 - absf(q.x) < b.size.z * 0.5 - absf(q.z) else 2
	return p[thin] * q[thin] >= 0.0 and p[near] * q[near] >= 0.0


static func crosses(b: Dictionary, from: Vector3, to: Vector3, radius: float) -> bool:
	# The whole way against the grown box, not samples along it.
	var turn: float = -b.get("rotation", 0.0)
	var p: Vector3 = (from - b.at).rotated(Vector3.UP, turn)
	var d := (to - from).rotated(Vector3.UP, turn)
	var low := 0.0
	var high := 1.0
	for axis in [0, 2]:
		var half: float = b.size[axis] * 0.5 + radius
		if absf(d[axis]) < 1e-9:
			if absf(p[axis]) >= half: return false
			continue
		var t0 := (-half - p[axis]) / d[axis]
		var t1 := (half - p[axis]) / d[axis]
		low = maxf(low, minf(t0, t1))
		high = minf(high, maxf(t0, t1))
		if low >= high: return false
	return true


func level(from: Vector3, to: Vector3, step: float) -> bool:
	# Floor all the way, and no edge higher than a step. Looks once between every two edges, so
	# neither a crack nor a kerb is too thin to count.
	var cuts := [0.0, 1.0]
	var under := []
	for f in floors:
		if (maxf(from.x, to.x) < f.min_x - HAIR or minf(from.x, to.x) > f.max_x + HAIR or maxf(from.z, to.z) < f.min_z - HAIR
				or minf(from.z, to.z) > f.max_z + HAIR): continue
		under.append(f)
		for edge in [[0, f.min_x - HAIR], [0, f.max_x + HAIR], [2, f.min_z - HAIR], [2, f.max_z + HAIR]]:
			var d := to[edge[0]] - from[edge[0]]
			var t: float = (edge[1] - from[edge[0]]) / d if absf(d) > 1e-9 else -1.0
			if t > 0.0 and t < 1.0: cuts.append(t)
	cuts.sort()
	var last := height(under, from)
	for i in cuts.size():
		# The last look is at the end itself, which may lie on an edge.
		var y := height(under, from.lerp(to, (cuts[i] + cuts[i + 1]) * 0.5) if i + 1 < cuts.size() else to)
		if is_nan(y) or is_nan(last) or absf(y - last) > step + HAIR: return false
		last = y
	return true


func opens(from: Vector3, to: Vector3, radius: float, step: float, without := []) -> bool:
	# Whether a body can go straight from one point to another. Someone who already stands in a
	# block may leave it.
	return level(from, to, step) and passes(blocks, from, to, radius, without)


static func passes(boxes: Dictionary, from: Vector3, to: Vector3, radius: float, without := []) -> bool:
	for id in boxes:
		if id in without or not crosses(boxes[id], from, to, radius): continue
		if inside(boxes[id], from, radius) <= 0.0 or not leaves(boxes[id], from, to, radius): return false
	return true
