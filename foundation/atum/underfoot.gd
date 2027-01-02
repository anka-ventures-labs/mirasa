extends RefCounted
## What may be asked of whatever is underfoot, by plants, ears, feet and wheels. This is the one place that says so. Metres, Y up, x east and z south.
##
## height_at(x, z) -> float               the ground itself, also where nobody may stand and past its edge, never NAN. Plants ask it from other threads: see grid()
## floor_at(x, z) -> float                height_at() for feet and wheels: NAN in water, where it is too steep, and where it does not know
## inside(x, z) -> bool                   whether it knows the ground there. May be left out: everywhere
## floor_height_at(p) -> float            what somebody at p stands on, a room, a kerb or a deck. p.y tells a bridge from what is below it. NAN: nobody stands there
## opens(from, to, radius, step) -> bool  whether a body gets there: floor all the way, no edge higher than a step, and nothing in the way
## slide(from, change, radius, step) -> Vector3     where a step ends that goes along the wall in its way. May be left out: `from`
## blocks                                 name -> {at, size, rotation}: boxes that stop whoever walks
## body_clear(pose, half) -> bool         whether a body, half as wide and long as `half`, has room there
## base(x, z) -> float                    where wheels stand, a deck too, without kerbs. May be left out, or NAN: whoever asks keeps their own height
## knows(x, z) -> bool                    whether base() means anything there. May be left out: everywhere
## elsewhere                              a Callable, for where it does not know: takes x and z, gives the height of the street or NAN. May be left out
## ride(pose, axles, width) -> Transform3D          the same pose standing on its four wheels. May be left out: as it was
##
## Whoever keeps a ground lets check() look at it when it is handed over, which names what is missing at once and not when it is first needed. What may be left out is asked through
## the functions below, which take the ground first. walking/ground.gd answers for feet, streets/footing.gd for feet and wheels, landscape/land.gd for open country, and
## landscape/heights.gd and onward/road.gd for its height. people/ sets down on floor_height_at() and streets/lot_cars.gd on ride(), and both
## put what they stand there into `blocks`.
##
## An answer that may be left out and takes other arguments is not noticed: whoever extends walking/ground.gd has its inside(), which asks something else, and is no open country.

# What each of them cannot do without, and with how many arguments, or -1 for something that is no function.
## Plants and sounds.
const HEIGHT := {"height_at": 2}
## Where a town ends: footing.beyond.
const COUNTRY := {"height_at": 2, "floor_at": 2}
## walker.gd.
const FEET := {"floor_height_at": 1, "opens": 4, "blocks": -1}
## wayfinder.gd with a grid. `opens` takes the names of blocks as well that do not count, `floors` are rectangles as in walking/ground.gd, and level(from, to, step) is `opens` without the blocks.
const WAY := {"floor_height_at": 1, "opens": 5, "level": 3, "blocks": -1, "floors": -1}
## driver.gd and traffic.gd.
const WHEELS := {"body_clear": 2}

static var _told := {}


## Names what this ground lacks for that, once for each ground. None at all, or one that is gone, lacks nothing.
static func check(ground, needed: Dictionary) -> void:
	if not is_instance_valid(ground): return
	var lacks := missing(ground, needed)
	var told := [ground.get_instance_id(), lacks]
	if lacks.is_empty() or _told.has(told): return
	_told[told] = true
	push_error("This ground does not answer %s. See underfoot.gd" % ", ".join(lacks))


## Which of these it does not answer, or not with as many arguments.
static func missing(ground: Object, needed: Dictionary) -> Array:
	return needed.keys().filter(func(name: String) -> bool:
		if needed[name] < 0: return not name in ground
		return not ground.has_method(name) or ground.get_method_argument_count(name) < needed[name])


## For whoever asks for thousands of heights: the grid that a ground lends as `heights`, which any thread may ask, also after the ground is gone. Or else the ground,
## which then has to stand being asked from another thread, and to stay.
static func grid(ground: Object) -> Object:
	var lent = ground.get("heights")
	if lent is Object and missing(lent, HEIGHT).is_empty(): return lent
	check(ground, HEIGHT)
	return ground


static func inside(ground: Object, x: float, z: float) -> bool: return ground.inside(x, z) if ground.has_method("inside") else true


static func slide(ground: Object, from: Vector3, change: Vector3, radius: float, step: float) -> Vector3:
	return ground.slide(from, change, radius, step) if ground.has_method("slide") else from


## A point at the height where wheels stand there, or as it is if the ground does not say.
static func set_down(ground: Object, at: Vector3) -> Vector3:
	var y: float = ground.base(at.x, at.z) if ground.has_method("base") else NAN
	return at if is_nan(y) else Vector3(at.x, y, at.z)


static func knows(ground: Object, x: float, z: float) -> bool: return ground.knows(x, z) if ground.has_method("knows") else true


static func elsewhere(ground: Object, x: float, z: float) -> float:
	var who = ground.get("elsewhere")
	return who.call(x, z) if who is Callable and who.is_valid() else NAN


static func ride(ground: Object, pose: Transform3D, axles: float, width: float) -> Transform3D:
	return ground.ride(pose, axles, width) if ground.has_method("ride") else pose


## The same for a kind of vehicle as fleet.gd's kinds() has it: a car on four wheels, whatever has `two_wheels` on the line in its middle.
static func stand(ground: Object, pose: Transform3D, kind: Dictionary) -> Transform3D:
	return ride(ground, pose, kind.get("axles", kind.length * 0.6), 0.0 if kind.get("two_wheels", false) else kind.width)
