extends RefCounted
## Over a rail, onto a car roof and down again: a throw from one place to stand to another, at the speed of free fall.
## Whoever knows the world finds the two places and looks whether the way is clear.
##
##   if vault.start(walker.body, landing, rail_top + 0.3): ...        # false if nobody jumps that high
##   while vault.active: walker.body = vault.step(dt, walker.stride)

const Stride := preload("stride.gd")
const GRAVITY := 9.81
## With a hand on the thing people get up about so far.
const HIGHEST := 2.6

var active := false
var from := Vector3.ZERO
var to := Vector3.ZERO
var crest := 0.0
var time := 0.0
var whole := 0.0


## `over` is how high the feet have to come. It is at least a little above both ends. False, and nothing changes, if that is too
## high or somebody is already on the way.
func start(a: Vector3, b: Vector3, over := -INF) -> bool:
	var top := maxf(over, maxf(a.y, b.y) + 0.3)
	if active or top - a.y > HIGHEST: return false
	crest = top
	from = a
	to = b
	time = 0.0
	whole = sqrt(2.0 * (crest - a.y) / GRAVITY) + sqrt(2.0 * (crest - b.y) / GRAVITY)
	active = true
	return true


func step(dt: float, stride: Stride = null) -> Vector3:
	time = minf(whole, time + dt)
	var u := time / whole
	var v := sqrt(2.0 * GRAVITY * (crest - from.y))
	# Going up, over the edge only when high enough. Going down, off it early.
	var p := from.lerp(to, smoothstep(0.26 if to.y > from.y + 0.5 else 0.0, 0.7 if to.y < from.y - 0.5 else 1.0, u))
	p.y = from.y + time * (v - 0.5 * GRAVITY * time)
	if stride:
		stride.reset()
		stride.state = Stride.FLIGHT
		stride.tuck = 0.98 * sin(PI * u)
	if time >= whole:
		p = to
		active = false
		if stride:
			stride.reset()
			stride.state = Stride.SETTLE
			stride.impact = 0.86
	return p
