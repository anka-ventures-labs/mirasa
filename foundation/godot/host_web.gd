extends RefCounted
# The page around a Web export: the HUD in web/godot-controls.js. This is the only script
# that touches JavaScriptBridge, so the rest of the player runs without a browser.
var window
var callback

func attach(frame: Dictionary, handler: Callable):
	window=JavaScriptBridge.get_interface("window")
	callback=JavaScriptBridge.create_callback(handler)
	window.attachTour(callback,JSON.stringify(frame),true)

func prompt(text: String):
	window.showAction(text)

func sync(period: int, lit: bool, closed: bool, view: int):
	window.syncTour(period,lit,closed,view)

func place(x: float, z: float, yaw: float):
	window.placePlayer(x,z,yaw)

# True when the page is replacing this pack with the portable one (web/pack-select.js).
func refused(lost: Array) -> bool:
	if lost.is_empty(): return false
	push_warning("Textures that did not load: "+", ".join(lost))
	var pack=JavaScriptBridge.get_interface("tourPack")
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
	window.tourStats=JSON.stringify(found)
