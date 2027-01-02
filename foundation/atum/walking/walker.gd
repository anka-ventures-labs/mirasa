extends RefCounted
# A body on foot: keys, sticks and taps become steps that respect walls, doors and floors.

const Ground := preload("ground.gd")
const Underfoot := preload("../underfoot.gd")
const Stride := preload("stride.gd")
const Wayfinder := preload("wayfinder.gd")
# Longest frame that is walked in one go.
const FRAME := 0.066
const RADIUS := 0.184
const STEP := 0.2
# How soon the body faces where it goes, in 1/s.
const TURNS := 11.0
# Sway and rise of the eye in metres.
const BOB := Vector2(0.004, 0.010)

var stride := Stride.new()
var way := Wayfinder.new()
# ground.gd, or whatever answers to FEET in underfoot.gd.
var ground:
	set(on):
		ground = on
		Underfoot.check(on, Underfoot.FEET)
# Where the feet are, in the space of the ground.
var body := Vector3.ZERO
# A grid brings its own. Without one, set them after setup().
var radius := RADIUS
var step_height := STEP
var eye_height := 1.57
# One footstep in metres. `phase` runs from 0 to 2 over a left and a right one.
var step_length := 0.62
var phase := 0.0
# Which way the body faces, as `yaw`: it turns to where it goes, for a figure that is seen.
var facing := 0.0
# What the eye still has to rise, or to sink if negative, after an edge.
var rise := 0.0
var reduced_motion := false
# Metres above the floor and their rate, in a jump.
var lift := 0.0
var vertical := 0.0


# Without a grid there is no walking to a point, and all else works.
func setup(on, grid := {}, leaves := {}) -> void:
	ground = on
	way.setup(on, grid, leaves)
	radius = way.radius if way.ready else RADIUS
	step_height = way.step if way.ready else STEP


func place(at: Vector3) -> void:
	# A jump. The body stands still afterwards, on the floor if there is one.
	stop()
	stride.reset()
	rise = 0.0
	lift = 0.0
	vertical = 0.0
	var y: float = ground.floor_height_at(at)
	body = Vector3(at.x, at.y if is_nan(y) else y, at.z)


## The whole world has moved by `by` under the feet, as onward/road.gd does it, and `ground` is the one there. Whoever walks goes on.
func carry_over(by: Vector3) -> void:
	stop()
	body += by


func go(to: Vector3) -> bool:
	return way.go(body, to)


func stop() -> void:
	way.cancel()


# On the spot, or over whatever is no higher than the feet get. False if the body has no ground under it.
func jump() -> bool:
	return not is_nan(ground.floor_height_at(body)) and stride.press()


func face(yaw: float, dt: float) -> float:
	# Where to look on the way to a point. Call it before step() unless the visitor looks around.
	var d := way.steer(body)
	return yaw if d == Vector3.ZERO else Wayfinder.yaw_step(yaw, d, dt)


# One frame. `wish` is right and forward, up to 1 each, and ends a walk to a point. Returns the
# metres walked.
func step(dt: float, wish: Vector2, yaw: float, pace: float) -> float:
	dt = clampf(dt, 0.0, FRAME)
	if dt == 0.0: return 0.0
	if wish != Vector2.ZERO: stop()
	way.think(body)
	var change: Vector3
	var d := way.steer(body)
	if d == Vector3.ZERO: change = stride.move(yaw, wish.y, wish.x, pace, dt)
	else:
		# Feet follow the path exactly. Momentum along it stays, sideways drift goes.
		stride.velocity = d * stride.velocity.length()
		var left := Vector2(way.goal.x - body.x, way.goal.z - body.z).length()
		change = stride.move(atan2(-d.x, -d.z), 1, 0, pace * clampf(left / 0.3, 0.3, 1.0), dt)
		var next: Vector3 = way.path[way.index]
		change = change.limit_length(Vector2(next.x - body.x, next.z - body.z).length())
	var was := body
	body = advance(body, change)
	var y: float = ground.floor_height_at(body)
	if not is_nan(y):
		var change_ := y - (body.y - lift)
		# In the air the floor may rise under the feet. On it, they climb at once and the eye follows.
		if stride.air: lift = maxf(0.0, lift - change_)
		else: rise += change_
		rise *= exp(-16.0 * dt)
		var hop := stride.leap(lift, vertical, dt)
		lift = hop.x
		vertical = hop.y
		body.y = y + lift
	var did := Vector2(body.x - was.x, body.z - was.z).length()
	stride.moved(Vector3(body.x - was.x, 0, body.z - was.z), dt)
	way.walked(body, change.length(), did, dt)
	if not stride.air: phase = fmod(phase + did / step_length, 2.0)
	if did > 0.0005: facing = lerp_angle(facing, atan2(was.x - body.x, was.z - body.z), 1.0 - exp(-TURNS * dt))
	return did


func opens(from: Vector3, to: Vector3) -> bool:
	return ground.opens(from, to, radius, step_height + lift)


func advance(from: Vector3, change: Vector3) -> Vector3:
	if opens(from, from + change): return from + change
	var at := from
	for part in [Vector3(change.x, 0, 0), Vector3(0, 0, change.z)]:
		if part != Vector3.ZERO and opens(at, at + part): at += part
	# One axis at a time stops dead on a block that stands at an angle. Slide along it then.
	if change.length() < 1e-5 or at.distance_to(from) > change.length() * 0.7: return at
	# Ground with walls that are not boxes knows its own way along them.
	var beside: Vector3 = Underfoot.slide(ground, from, change, radius, step_height + lift)
	if beside.distance_to(from) > at.distance_to(from) + 1e-6: at = beside
	for b in ground.blocks.values():
		if not b.has("rotation") or not Ground.crosses(b, from, from + change, radius): continue
		for axis in [Vector3.RIGHT, Vector3.BACK]:
			var along: Vector3 = axis.rotated(Vector3.UP, b.rotation)
			var slide := from + along * change.dot(along)
			if slide.distance_to(from) > at.distance_to(from) + 1e-6 and opens(from, slide): at = slide
	return at


func eye(yaw: float) -> Vector3:
	# Lowest as each foot lands, which is when a step sounds. Collision never sees this.
	var at := body + Vector3.UP * (eye_height - rise - 0.057 * stride.load)
	if reduced_motion: return at
	var side := Vector3.RIGHT.rotated(Vector3.UP, yaw)
	return at + stride.stride * (Vector3.UP * -BOB.y * cos(TAU * phase) + side * BOB.x * sin(PI * phase))
