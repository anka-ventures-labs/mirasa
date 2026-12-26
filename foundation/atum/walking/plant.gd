extends RefCounted
## Puts the shoes of an animated body on the ground that is there: one on the kerb and one in the road, a heel on a stair.
## Captured walking is made on a flat floor, so only the difference is corrected, and level ground is left alone.
##
##   var plant := Plant.new()
##   plant.setup(skeleton, [["L_Thigh", "L_Calf", "L_Foot", "L_Toe"], ["R_Thigh", "R_Calf", "R_Foot", "R_Toe"]])
##   plant.apply(figure, walker.body, func(p): return ground.floor_height_at(p), dt, walker.stride)    # after the animation

const Stride := preload("stride.gd")
# Below this a clip looks better as it was captured. Above, it is a drop and no step.
const LEAST := 0.036
const MOST := 0.31
# Metres a second that a shoe comes down from an edge.
const FALL := 2.25

var rig: Skeleton3D
var legs := []
var supports := []
var _at := Vector3.ZERO


func setup(on: Skeleton3D, names: Array) -> void:
	rig = on
	legs = names.map(func(leg): return leg.map(func(n): return rig.find_bone(n)))
	for leg in legs: if leg.has(-1): push_error("A leg has a bone that the skeleton lacks")


## After a jump in place, or while the body is in the air, in a car or in a chair.
func reset() -> void:
	supports.clear()


## `figure` stands at `feet` with its front along its +Z unless `front` says otherwise. It is lowered to the lower foot.
func apply(figure: Node3D, feet: Vector3, floor_at: Callable, dt: float, stride: Stride = null, front := Vector3.BACK) -> void:
	if stride and (stride.air or stride.state == Stride.GATHER):
		reset()
		return
	var forward := (figure.global_basis * front).normalized()
	var heights := []
	for leg in legs:
		var heel := rig.to_global(rig.get_bone_global_pose(leg[2]).origin)
		var tip := rig.to_global(rig.get_bone_global_pose(leg[3]).origin)
		var under := func(p: Vector3) -> float:
			var y: float = floor_at.call(p)
			return feet.y if is_nan(y) else y
		# The outer rim of a sole can hang over a kerb without carrying any weight.
		var support := maxf(under.call(heel), under.call(heel.lerp(tip, 0.35)))
		# Keep the level while the heel rolls off it. An edge behind the ankle alone must never pull anybody up a step.
		heights.append(maxf(support, minf(feet.y, under.call(heel - forward * 0.045))))
	var low := minf(heights[0], heights[1])
	var high := maxf(heights[0], heights[1])
	if high - low > MOST or maxf(absf(high - feet.y), absf(low - feet.y)) < LEAST: heights = [feet.y, feet.y]
	if stride and stride.state == Stride.SETTLE and supports.is_empty():
		supports = [feet.y, feet.y]
		_at = feet
	if not supports.is_empty() and feet.distance_to(_at) < 0.55:
		for i in 2: heights[i] = move_toward(supports[i], heights[i], dt * FALL)
	supports = heights
	_at = feet
	low = minf(heights[0], heights[1])
	# Set and not added, so that it is the same whether or not the caller put the figure back first.
	figure.global_position.y = low
	for i in 2: lift(rig, legs[i], rig.global_basis.inverse() * forward, heights[i] - low)


## Raises one shoe by that many metres, bends the knee for it and keeps the shoe as it was turned.
static func lift(rig: Skeleton3D, leg: Array, bend: Vector3, rise: float) -> void:
	if absf(rise) < 0.001: return
	var thigh := rig.get_bone_global_pose(leg[0])
	var shin := rig.get_bone_global_pose(leg[1])
	var shoe := rig.get_bone_global_pose(leg[2])
	var a := thigh.origin
	var b := shin.origin
	var c := shoe.origin
	var goal := c + rig.global_basis.inverse() * (Vector3.UP * rise)
	var axis := (goal - a).normalized()
	var upper := a.distance_to(b)
	var lower := b.distance_to(c)
	var far := clampf(a.distance_to(goal), absf(upper - lower) + 0.001, upper + lower - 0.001)
	var along := (upper * upper + far * far - lower * lower) / (2.0 * far)
	var pole := (b - a).slide((c - a).normalized())
	if pole.dot(bend) < 0.008: pole = bend
	var knee := a + axis * along + pole.slide(axis).normalized() * sqrt(maxf(0.0, upper * upper - along * along))
	thigh.basis = Basis(Quaternion((b - a).normalized(), (knee - a).normalized())) * thigh.basis
	rig.set_bone_global_pose(leg[0], thigh)
	shin = rig.get_bone_global_pose(leg[1])
	var moved := rig.get_bone_global_pose(leg[2]).origin
	shin.basis = Basis(Quaternion((moved - shin.origin).normalized(), (goal - shin.origin).normalized())) * shin.basis
	rig.set_bone_global_pose(leg[1], shin)
	shoe.origin = rig.get_bone_global_pose(leg[2]).origin
	rig.set_bone_global_pose(leg[2], shoe)
