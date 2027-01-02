extends RefCounted
# The page around a Web export: the HUD in web/godot-controls.js. This is the only script
# that touches JavaScriptBridge, so the rest of the player runs without a browser.
var window
var callback
var last_place := Vector3(INF, INF, INF)
var place_dirty := true

func attach(frame: Dictionary, handler: Callable):
	window=JavaScriptBridge.get_interface("window")
	callback=JavaScriptBridge.create_callback(handler)
	window.attachTour(callback,JSON.stringify(frame),true)

func prompt(text: String):
	window.showAction(text)

func sync(period: int, lit: bool, closed: bool, view: int):
	window.syncTour(period,lit,closed,view)

func reset_place():
	place_dirty=true

func place(x: float, z: float, yaw: float):
	if not place_dirty and absf(x-last_place.x)<1e-4 and absf(z-last_place.y)<1e-4 and absf(yaw-last_place.z)<1e-4:return
	last_place=Vector3(x,z,yaw)
	place_dirty=false
	window.placePlayer(x,z,yaw)

# The player itself has closed the map ("") or changed what it shows ("2d").
func plan(mode: String):
	window.planState(mode)

# The room that somebody points at from above, and where its name goes, as shares of the picture.
func plan_room(id: String, x: float, y: float):
	window.planRoom(id,x,y)

# True when the page is replacing this pack with the portable one (Atum World's pack-select.js).
func refused(lost: Array) -> bool:
	if lost.is_empty(): return false
	push_warning("Textures that did not load: "+", ".join(lost))
	var pack=JavaScriptBridge.get_interface("atumPack")
	return pack!=null and pack.failed()

# Measurements for the browser checks, on request.
func stats(tour):
	var found := {
		renderer=RenderingServer.get_video_adapter_name(),
		textures=RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TEXTURE_MEM_USED),
		buffers=RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_BUFFER_MEM_USED),
		draws=RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_DRAW_CALLS_IN_FRAME),
		triangles=RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_PRIMITIVES_IN_FRAME),
	}
	found.merge(tour.reflections())
	found.plan={ "share":tour.plan.share, "turn":tour.plan.turn, "zoom":tour.plan.zoom,
		"scale":tour.get_viewport().scaling_3d_scale, "finest":tour.ladder.finest }
	window.tourStats=JSON.stringify(found)
