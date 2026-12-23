extends RefCounted
# A tape between two points on surfaces. It finds the corner of two faces near a finger and
# straightens a line that nearly follows an axis. The exact points are kept, so snapping can be
# switched off afterwards.

const NEAR := 0.03
# A floor may end that far from the wall.
const GAP := 0.004
const STRAIGHT := deg_to_rad(3.0)

var surfaces
var snap := true
# The first point of a line that has only one, or null.
var pending = null


# Give it hits of surfaces.gd. After the second one: { a, b, sa, sb, owners }, the ends as pointed at
# and as snapped. After the first one nothing.
func add(hit: Dictionary) -> Dictionary:
	hit = hit.duplicate()
	hit.fine = corner(hit)
	if pending == null:
		pending = hit
		return {}
	var line := {"a": pending.position, "b": hit.position, "sa": pending.fine, "sb": straight(pending.fine, hit),
		"owners": [pending.owner, hit.owner]}
	pending = null
	return line


func ends(line: Dictionary) -> Array:
	return [line.sa, line.sb] if snap else [line.a, line.b]


func length(line: Dictionary) -> float:
	return ends(line)[0].distance_to(ends(line)[1])


func corner(hit: Dictionary) -> Vector3:
	# The foot of a face that stands on this one, if it is within 3 cm, or the point where two meet.
	var p: Vector3 = hit.position
	var from: Vector3 = p + hit.normal * 0.006
	var side: Vector3 = hit.normal.cross(Vector3.UP if absf(hit.normal.y) < 0.9 else Vector3.RIGHT).normalized()
	var found := []
	for i in 8:
		# A little farther than 3 cm, as a wall may lie between two looks.
		var seen: Dictionary = surfaces.ray(from, side.rotated(hit.normal, i * PI / 4), NEAR * 1.1)
		if not upright(seen, hit.normal): continue
		# Straight at it now, for its true distance.
		var way: Vector3 = -seen.normal.slide(hit.normal).normalized()
		var wall: Dictionary = surfaces.ray(from, way, NEAR)
		# It may stand beyond the edge of the thing that was pointed at.
		if upright(wall, hit.normal) and meets(p + way * (wall.distance - GAP), hit.normal): found.append([wall.distance, way])
	if found.is_empty(): return p
	found.sort_custom(func(a, b): return a[0] < b[0])
	var first: Vector3 = found[0][1]
	for other in found:
		var along: Vector3 = other[1].slide(first)
		if along.length() < 0.4: continue
		var more: float = (other[0] - found[0][0] * first.dot(other[1])) / along.length()
		var both: Vector3 = p + first * found[0][0] + along.normalized() * more
		if absf(more) <= NEAR and meets(both - (first + other[1]) * GAP, hit.normal): return both
	return p + first * found[0][0]


func meets(at: Vector3, normal: Vector3) -> bool:
	# Whether the face that was pointed at still is there.
	var under: Dictionary = surfaces.ray(at + normal * 0.006, -normal, 0.01)
	return not under.is_empty() and absf(under.distance - 0.006) < 0.001


static func upright(wall: Dictionary, normal: Vector3) -> bool:
	return not wall.is_empty() and not wall.glass and not wall.soft and absf(wall.normal.dot(normal)) <= 0.1


func straight(a: Vector3, hit: Dictionary) -> Vector3:
	# Along one axis, if it was within 3 cm and 3 degrees of that and stays on the same face.
	var d: Vector3 = hit.fine - a
	for axis in 3:
		var line := Vector3.ZERO
		line[axis] = d[axis]
		var off := (d - line).length()
		if off < 1e-5 or off > NEAR or line.length() < 1e-3 or atan2(off, line.length()) > STRAIGHT: continue
		var there := a + line
		var again: Dictionary = surfaces.ray(there + hit.normal * 0.02, -hit.normal, 0.03)
		if again.is_empty() or again.glass or again.soft or again.owner != hit.owner: continue
		if absf(again.distance - 0.02) < 0.001 and again.normal.dot(hit.normal) > 0.999: return there
	return hit.fine
