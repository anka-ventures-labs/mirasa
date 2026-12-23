extends RefCounted
# On-foot momentum, turning and the jump cycle. Native port of foot.js
# steps() and leap.js. Metres, seconds, radians. No scene, input or region
# knowledge: the caller owns collision, ground height and the saved pose.
const GRAVITY := 9.81
enum { READY, GATHER, FLIGHT, SETTLE }

var velocity := Vector3.ZERO
# 0..1 amplitude of the step and of the run blend, both eased from pace.
var stride := 0.0
var run := 0.0
var jogging := false
var state := READY
var age := 0.0
# Knee bend before take-off and on landing, tuck while airborne.
var load := 0.0
var tuck := 0.0
var impact := 0.0
var buffer := 0.0
# Remaining height of a kerb the body has not finished climbing.
var step_offset := 0.0
var air: bool:
	get:
		return state == FLIGHT


func reset():
	velocity = Vector3.ZERO
	stride = 0.0
	run = 0.0
	jogging = false
	step_offset = 0.0
	ground()


func ground():
	state = READY
	age = 0.0
	load = 0.0
	tuck = 0.0
	impact = 0.0
	buffer = 0.0


# Horizontal displacement for this step. Feet cannot redirect the body in
# the air, and a released key stops sooner than a pressed one accelerates.
func move(yaw: float, forward: float, right: float, pace: float, dt: float) -> Vector3:
	var held := forward != 0 or right != 0
	var want := Vector3(right, 0, -forward).normalized().rotated(Vector3.UP, yaw) * pace
	var rate := (0.93 if held else 0.095) if air else (14.0 if held else 57.0)
	velocity += (want - velocity) * (1.0 - exp(-rate * dt))
	if not held and not air and velocity.length() < 0.12:
		velocity = Vector3.ZERO
	return velocity * dt


# Keep only the motion the world allowed, so a wall does not store speed.
func moved(delta: Vector3, dt: float):
	var actual := delta / dt
	actual.y = 0
	if actual.length() < velocity.length():
		velocity = actual
	var pace := actual.length()
	stride = lerpf(stride, minf(1.0, pace / 1.17), 1.0 - exp(-17 * dt))
	run = lerpf(run, smoothstep(1.62, 3.91, pace), 1.0 - exp(-12 * dt))
	# Hysteresis keeps one gait through frame-time and speed ripple.
	jogging = pace > (2.25 if jogging else 2.85)
	if pace < 0.01 and stride < 0.005:
		stride = 0.0
		run = 0.0


func turn(facing: float, delta: Vector3, dt: float) -> float:
	var limit := (7.3 - 1.9 * run) * dt
	var error := angle_difference(facing, atan2(-delta.x, -delta.z))
	return facing + clampf(error * (1.0 - exp(-14 * dt)), -limit, limit)


# A kerb, threshold or deck edge. The collision height changes at once
# and the body follows over a few frames. Slopes are followed directly.
func climb(change: float, dt: float) -> float:
	if absf(change) > 0.02 and absf(change) < 0.3 and not air:
		step_offset -= change
	step_offset *= exp(-16 * dt)
	if absf(step_offset) < 0.0005:
		step_offset = 0.0
	return step_offset


func press() -> bool:
	if state == READY:
		state = GATHER
		age = 0.0
		return true
	if state == SETTLE and age > 0.075:
		buffer = 0.16
	return false


# Advance the jump. `lift` is height above the ground, `vertical` its rate.
# Returns the pair to store. A loaded trip with height resumes its fall.
func leap(lift: float, vertical: float, dt: float) -> Vector2:
	if state == READY and (lift > 0 or vertical > 0):
		state = FLIGHT
		age = 0.0
	if state == READY:
		return Vector2(0, 0)
	age += dt
	if state == GATHER:
		var u := age / (0.16 - 0.052 * run)
		load = pow(sin(PI * minf(1.0, u)), 2) * (1.0 - 0.45 * run)
		if u >= 1.0:
			state = FLIGHT
			age = 0.0
			load = 0.0
			return Vector2(0, 2.83 + 0.36 * run)
		return Vector2(0, 0)
	if state == FLIGHT:
		lift += dt * (vertical - 0.5 * GRAVITY * dt)
		vertical -= dt * GRAVITY
		tuck = smoothstep(0.0, 0.22, age) * smoothstep(0.01, 0.29, lift)
		if lift <= 0 and (vertical <= 0 or age > 0.06):
			state = SETTLE
			impact = clampf(-vertical / 2.9, 0.42, 1.55)
			age = 0.0
			tuck = 0.0
			return Vector2(0, 0)
		return Vector2(maxf(0.0, lift), vertical)
	load = impact * smoothstep(0.0, 0.07, age) * (1.0 - smoothstep(0.07, 0.25, age))
	buffer -= dt
	if age >= 0.25:
		var queued := buffer > 0
		ground()
		if queued:
			press()
	return Vector2(0, 0)
