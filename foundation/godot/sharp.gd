extends Node
# How many pixels the 3D picture gets.
#
# A Retina screen has four pixels where the page counts one, and an iPhone nine. The canvas has all of
# them, so that nothing is stretched into blocks. The rooms are drawn on as many as the device can
# fill, and smoothed up to the canvas. A picture that runs slowly gives pixels back, but never goes
# below one for each that the page counts. On an ordinary screen this does nothing.
#
# The plan from above is all thin edges, and what the cut leaves out has no smoothed rim of its own. So while it is
# up an ordinary screen draws it finer than the canvas, from the same budget that a Retina screen uses up anyway.
#
# The Mac app lights every pixel in full, which costs an M2 about 21 ms for a million of them. It draws no more
# than before, and MetalFX makes the picture as sharp as the window at no measurable cost.
const MOST := {"native":1.e6,"web":2.6e6,"touch":1.6e6}
const SLOW := 1./38.
const FRAMES := 90 # Frames in one judgement
const SETTLE := 20 # Frames left out after a change, while the new buffers are made
var most := 0.
var spent := 0.
var seen := -60 # The first frames still load
var before := 0. # Seconds a frame took before the last step down
var settled := false
var finest := 1. # More than one is finer than the canvas
var walking := {} # The open model can be much more expensive than one room.

func _ready():
	most=MOST["native" if not OS.has_feature("web") else "touch" if DisplayServer.is_touchscreen_available() else "web"]
	if RenderingServer.get_current_rendering_driver_name()=="metal":
		get_viewport().scaling_3d_mode=Viewport.SCALING_3D_MODE_METALFX_SPATIAL
	get_window().size_changed.connect(fit)
	fit()

func fit():
	var size=Vector2(get_window().size)
	get_viewport().scaling_3d_scale=share(size.x*size.y,DisplayServer.screen_get_scale(),most,finest)

func refine(to: float):
	if finest==to:return
	finest=to
	if to>1.:
		walking={ "most":most, "settled":settled, "before":before, "spent":spent, "seen":seen }
		settled=false
		seen=-SETTLE
		spent=0.
		before=0.
	else:
		most=walking.most
		settled=walking.settled
		before=walking.before
		spent=walking.spent
		seen=walking.seen
		walking.clear()
	fit()

static func share(pixels: float, density: float, limit: float, top := 1.) -> float:
	"""The scale of the 3D picture along one side of the canvas."""
	if pixels<=0.:return 1.
	return clampf(sqrt(limit/pixels),1./maxf(density,1.),top)

func frame(dt: float):
	# A long gap is a hidden tab or a dialog, not a slow picture.
	if settled or dt>.25:return
	seen+=1
	if seen<=0:return
	spent+=dt
	if seen<FRAMES:return
	var took=spent/seen
	seen=-SETTLE
	spent=0.
	if before>0. and took>before*.93:
		# Fewer pixels did not help: something else sets the pace, such as a phone saving power.
		most/=.7
		settled=true
		fit()
		return
	var size=Vector2(get_window().size)
	var now=get_viewport().scaling_3d_scale
	before=took
	if took<=SLOW or now<=1./maxf(DisplayServer.screen_get_scale(),1.)+.001:
		before=0.
		return
	most=size.x*size.y*now*now*.7
	fit()
