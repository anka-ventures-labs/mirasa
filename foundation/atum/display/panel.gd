extends RefCounted
## Fills a dense panel with sharp pixels without drawing more of the world.
##
## A Retina screen has four real pixels for every point. A game that ignores
## them is stretched by the system and looks soft. This gives the window all
## of them, keeps the 3D picture at one pixel a point, and rebuilds the rest
## with an upscaler. Type and other 2D drawing get the full panel. On an
## ordinary screen nothing changes.
##
## The upscaler sharpens what it is given, stair steps included. Bright edges
## keep theirs through multisampling, which averages before the tone curve.
## SMAA runs after that curve and before the upscaler, so fit() turns it on
## where the game chose no screen-space antialiasing of its own.
##
## Turn on display/window/dpi/allow_hidpi in the project, then once at start:
##   Panel.fit(get_window(), Vector2i(1280, 720))
##
## For pixel-budgeted 3D scaling (and runtime adaptation or cutaway supersampling),
## hand the window to `display/ladder.gd` (`ladder.pixel_budget = Panel.budget_for(...)`,
## `ladder.bind_viewport(get_window(), Vector2i(1280, 720))`) so one owner drives `scaling_3d_scale`.

## Default 3D pixel budgets (native Mac/desktop, desktop WebGL, touch WebGL).
const PIXEL_BUDGETS := {"native": 1.0e6, "web": 2.6e6, "touch": 1.6e6}


## Pixel budget for this runtime (native, desktop browser, or touch browser).
static func budget_for(web: bool, touch: bool, budgets := PIXEL_BUDGETS) -> float:
	var key := "native" if not web else ("touch" if touch else "web")
	return float(budgets.get(key, PIXEL_BUDGETS[key]))


## Scale of the 3D pass along one side of a canvas of `pixels` physical pixels so it stays
## within `limit` pixels, never dropping below `min_scale` (or `1 / density` when `min_scale < 0.0`)
## and never exceeding `top` (`> 1.0` allows supersampling on ordinary screens within budget).
static func share(pixels: float, density: float, limit: float, top := 1.0, min_scale := -1.0) -> float:
	if pixels <= 0.0: return 1.0
	var floor_scale := min_scale if min_scale >= 0.0 else (1.0 / maxf(density, 1.0))
	var top_scale := maxf(top, floor_scale)
	if limit <= 0.0: return floor_scale
	return clampf(sqrt(limit / pixels), floor_scale, top_scale)


## How to draw 3D on a screen with this many pixels a point.
static func plan(density: float, forward_plus: bool, metal_fx: bool) -> Dictionary:
	if density <= 1.0:
		return {"scale": 1.0, "mode": Viewport.SCALING_3D_MODE_BILINEAR}
	# MetalFX and FSR rebuild at most twice each way.
	var out := {"scale": clampf(1.0 / density, 0.5, 1.0), "mode": Viewport.SCALING_3D_MODE_BILINEAR}
	if metal_fx: out.mode = Viewport.SCALING_3D_MODE_METALFX_SPATIAL
	elif forward_plus: out.mode = Viewport.SCALING_3D_MODE_FSR
	return out


## How to draw 3D for a canvas of `size` physical pixels under a pixel `limit`, ceiling `top`,
## and optional lower clamp `min_scale` (`< 0.0` defaults to the `1 / density` floor).
static func plan_budget(size: Vector2i, density: float, limit: float, forward_plus: bool, metal_fx: bool, top := 1.0, min_scale := -1.0) -> Dictionary:
	var pixels := float(maxi(size.x, 0)) * float(maxi(size.y, 0))
	var scale := share(pixels, density, limit, top, min_scale)
	var mode := Viewport.SCALING_3D_MODE_BILINEAR
	# Spatial upscalers rebuild sub-native 3D (0.5..1.0); supersampling (>= 1.0) uses bilinear.
	if scale < 0.999 and scale >= 0.5:
		if metal_fx: mode = Viewport.SCALING_3D_MODE_METALFX_SPATIAL
		elif forward_plus: mode = Viewport.SCALING_3D_MODE_FSR
	return {"scale": scale, "mode": mode}


## A window of this many points, no larger than the screen has room for.
static func frame(points: Vector2i, density: float, room: Rect2i) -> Rect2i:
	var size := Vector2(points) * density
	size *= minf(1.0, minf(room.size.x / size.x, room.size.y / size.y))
	var whole := Vector2i(size.round()).max(Vector2i.ONE)
	return Rect2i(room.position + (room.size - whole) / 2, whole)


# Godot 4.7 macOS uses the launch-time maximum for window coordinates,
# backing layers and mouse deltas, even on a 1x display beside a 2x one.
static func _density(window: Window) -> float:
	if DisplayServer.get_name() == "macOS":
		return DisplayServer.screen_get_max_scale()
	return DisplayServer.screen_get_scale(window.current_screen)


static func fit(window: Window, points: Vector2i) -> void:
	if DisplayServer.get_name() == "headless": return
	var density := _density(window)
	# A project window size counts pixels, so it opens small on such a panel.
	# In a browser the page says how large the window is, and one set here would fill only a part of it.
	if density > 1.0 and not OS.has_feature("web") and window.mode == Window.MODE_WINDOWED and points.x > 0 and points.y > 0:
		var place := frame(points, density, DisplayServer.screen_get_usable_rect(window.current_screen))
		window.size = place.size
		window.position = place.position
	if density > 1.0: _draw(window)
	# macOS keeps its backing scale across moves. Elsewhere update 3D
	# without resetting the player's window size or position.
	if DisplayServer.get_name() != "macOS":
		var redraw := _draw.bind(window)
		if not window.dpi_changed.is_connected(redraw):
			window.dpi_changed.connect(redraw)


static func _draw(window: Window) -> void:
	var device := RenderingServer.get_rendering_device()
	var how := plan(_density(window),
		RenderingServer.get_current_rendering_method() == "forward_plus",
		device != null and device.has_feature(RenderingDevice.SUPPORTS_METALFX_SPATIAL))
	window.scaling_3d_mode = how.mode
	window.scaling_3d_scale = how.scale
	if how.scale < 1.0 and RenderingServer.get_current_rendering_method() != "gl_compatibility" and window.screen_space_aa == Viewport.SCREEN_SPACE_AA_DISABLED:
		window.screen_space_aa = Viewport.SCREEN_SPACE_AA_SMAA
