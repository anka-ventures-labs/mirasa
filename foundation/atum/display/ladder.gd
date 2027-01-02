extends Node
## Opt-in adaptive quality ladder for phones and slower devices.
## Off by default (`enabled = false`): nothing runs or changes Engine settings until a game asks for it.
##
## Steps down cheapest-for-the-eye first (resolution -> shadows -> crowd & far animation -> distant
## LOD & draw distance), probes whether pixels or geometry is the bottleneck, plunges quickly on
## < 20 FPS emergencies, breaks hold on >= 15% degradation, drops to steady 30 FPS when 60 cannot
## hold (retrying 60 later), watches for thermal drift over ~45 s, optionally persists steady state
## to a ConfigFile (`persist_path`), and optionally publishes status to `window.atumPace` on the web.
##
## Wire game-specific hooks via callbacks or signals; no game names or scene assumptions live here:
##   var ladder := preload("res://addons/anka_world/display/ladder.gd").new()
##   ladder.enabled = true
##   ladder.is_busy = func(): return in_combat
##   ladder.on_apply = func(s): world.set_adaptive(s.row.shadow, s.row.lod, s.row.dist, s.row.lamps)
##   ladder.on_scale = func(scale): get_viewport().scaling_3d_scale = scale
##
## Pixel-budgeted single-owner scaling (replacing a separate pixel-count ladder):
##   ladder.pixel_budget = Panel_.budget_for(OS.has_feature("web"), DisplayServer.is_touchscreen_available())
##   ladder.ladder = Ladder.pixel_rungs()
##   ladder.bind_viewport(get_window(), Vector2i(1280, 720))
##   ladder.refine(1.6)   # supersample a sharp cutaway plan within pixel budget, then refine(1.0) back

const Panel_ := preload("panel.gd")

const SLOW := 1.0 / 45.0
const FAST := 1.0 / 56.0
const SEVERE := 1.0 / 36.0
const EMERGENCY := 1.0 / 20.0
const CRITICAL := 1.0 / 16.5
const SLOW_30 := 1.0 / 26.0
const FAST_30 := 1.0 / 28.0
## Seconds and frames per window, and settling pause after a change.
const WINDOW := 1.0
const MIN_FRAMES := 8
const EMERGENCY_WINDOW := 0.45
const EMERGENCY_FRAMES := 6
const SETTLE := 0.35
const LEAST := 0.55
## Less frame time counts as real help only past this ratio.
const HELPS := 0.93
## Break hold immediately when frames get >= 15% slower than when hold began.
const HOLD_BREAK := 1.15
## Thermal drift: >= 20% slower after >= 45 s at the same level.
const HEAT_WINDOW := 45.0
const HEAT_RATIO := 1.20
const SAVE_HOLD := 20.0

## Default seven-rung ladder, cheapest-for-the-eye first.
## Rung 6 is an emergency rung for < 20 FPS (shadows off, tightest crowd/LOD).
const DEFAULT_LADDER := [
	{"scale": 1.00, "shadow": 1.00, "lod": 1.00, "dist": 1.00, "crowd": 24, "anim": 1, "lamps": 12},
	{"scale": 0.86, "shadow": 1.00, "lod": 1.00, "dist": 1.00, "crowd": 24, "anim": 1, "lamps": 12},
	{"scale": 0.74, "shadow": 0.72, "lod": 0.92, "dist": 0.90, "crowd": 20, "anim": 1, "lamps": 10},
	{"scale": 0.68, "shadow": 0.54, "lod": 0.82, "dist": 0.78, "crowd": 15, "anim": 2, "lamps": 8},
	{"scale": 0.64, "shadow": 0.42, "lod": 0.72, "dist": 0.66, "crowd": 12, "anim": 2, "lamps": 8},
	{"scale": 0.60, "shadow": 0.30, "lod": 0.62, "dist": 0.55, "crowd": 10, "anim": 3, "lamps": 6},
	{"scale": 0.55, "shadow": 0.00, "lod": 0.46, "dist": 0.42, "crowd": 6,  "anim": 4, "lamps": 4},
]

signal changed(state: Dictionary)
signal scale_applied(share: float)

## Off until the game opts in.
var enabled := false
## Active ladder table (each entry must contain "scale"; other keys are passed straight to `on_apply`).
var ladder: Array = DEFAULT_LADDER.duplicate(true)
## Optional lower clamp for `share` (defaults to LEAST).
var least_scale := LEAST
## Optional 3D pixel budget (0.0 disables pixel-budget scaling and uses rung `share` directly).
## When > 0.0, effective scale is `Panel.share(viewport_pixels, density, pixel_budget * share^2, finest)`.
var pixel_budget := 0.0
## Upper scale ceiling (`> 1.0` enables supersampling within `pixel_budget`, e.g. for a cutaway plan).
var finest := 1.0
## When `pixel_budget > 0.0`, never scale below `1 / density` (one 3D pixel per logical point).
var density_floor := true
## Optional viewport owned by this ladder (set via `bind_viewport()`).
var viewport: Viewport = null
## Optional overrides for deterministic headless tests (`0` / `<= 0.0` reads the live viewport/display).
var test_viewport_size := Vector2i.ZERO
var test_density := 0.0
## When true (and not headless), adjust Engine.max_fps (30 when goal == 30, 0 otherwise).
var manage_engine := false
## When true alongside manage_engine, also step physics TPS (30/base) and max_physics_steps_per_frame (1 or 2).
var manage_physics := false
var base_physics_tps := 60
## Optional ConfigFile path (e.g. "user://pace.cfg") for remembering steady state; empty disables persistence.
var persist_path := ""
## Opt-in web telemetry/pinning (`window.atumPace` and `window.atumPacePin`).
var web_publish := false
## Optional callbacks supplied by the game.
var is_busy := Callable()
var is_paused := Callable()
var effective_scale := Callable()
var on_apply := Callable()
var on_scale := Callable()

## Current adaptive state.
var level := 0
var detail := 0
var share := 1.0
var goal := 60
## Detected bottleneck: "auto", "pixels", "geometry", or "locked30".
var bound := "auto"
## True while a resolution change is deferred until `is_busy` clears.
var pending_scale := false

var _applied_share := 1.0
var _probe_applied := true
var _spent := 0.0
var _seen := 0
var _wait := 2.5
var _from_level := 0
var _from_detail := 0
var _from_share := 1.0
var _was := 0.0
var _before := 0.0
var _sure := false
var _probing := ""
var _floor_slow := 0
var _rise := 20.0
var _rise_next := 20.0
var _raised := false
var _hold := 0.0
var _hold_mean := 0.0
var _hold_next := 60.0
var _retry_60 := 0.0
var _retry_60_next := 120.0
var _trying_60 := false
var _retry_from_level := 0
var _retry_from_detail := 0
var _retry_from_share := 1.0
var _heat_time := 0.0
var _cool_mean := 0.0
var _steady_time := 0.0
var _saved_sig := ""
var _last := 0
var _web_clock := 0.0
var _refined_saved := {}
## Fewer pixels were tried at this pace and bought nothing, so they are not taken away.
var _pixels_idle := false
var _plunge_mean := 0.0
var _plunge_share := 1.0
var _vp_bound: Viewport = null


## Build a scale-only ladder whose rungs each trim 3D pixels by `step_pixels` (e.g. 0.7).
static func pixel_rungs(steps := 6, step_pixels := 0.7) -> Array:
	var out: Array = []
	var ratio := sqrt(clampf(step_pixels, 0.25, 0.95))
	var s := 1.0
	for i in maxi(steps, 1):
		out.append({"scale": clampf(s, 0.25, 1.0)})
		s *= ratio
	return out


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	_last = Time.get_ticks_usec()
	if enabled:
		if not persist_path.is_empty(): load_remembered(persist_path)
		apply(true)
		_publish_web()
	elif pixel_budget > 0.0 and viewport != null:
		apply_viewport()


func _exit_tree() -> void:
	unbind_viewport()


func _process(dt: float) -> void:
	var now := Time.get_ticks_usec()
	var took := (now - _last) / 1e6
	_last = now
	if not enabled:
		if level != 0 or detail != 0 or share < 0.999 or goal != 60:
			arrived(false)
		_rest()
		return
	if web_publish:
		_web_clock += dt
		if _web_clock >= 2.0:
			_web_clock = 0.0
			_publish_web()
	# Apply any deferred scale change once the busy moment (e.g. combat) ends.
	if pending_scale and not _busy():
		pending_scale = false
		_applied_share = share
		apply_viewport()
		_emit_scale(effective_viewport_scale())
		_publish_web()
	if _paused() or Engine.time_scale < 0.99:
		_rest()
		return
	if frame(took):
		apply(false)
		_publish_web()


## Makes this ladder the single owner of `vp.scaling_3d_scale` and `vp.scaling_3d_mode`.
## Optional `points` sizes a windowed desktop `Window` via `Panel.frame()` on dense displays.
func bind_viewport(vp: Viewport, points := Vector2i.ZERO) -> void:
	if _vp_bound != null and _vp_bound != vp:
		unbind_viewport()
	viewport = vp
	_vp_bound = vp
	if vp == null: return
	if vp is Window and points.x > 0 and points.y > 0 and DisplayServer.get_name() != "headless":
		var win: Window = vp
		var density := _viewport_density(win)
		if density > 1.0 and not OS.has_feature("web") and win.mode == Window.MODE_WINDOWED:
			var place := Panel_.frame(points, density, DisplayServer.screen_get_usable_rect(win.current_screen))
			win.size = place.size
			win.position = place.position
	if not vp.size_changed.is_connected(apply_viewport):
		vp.size_changed.connect(apply_viewport)
	if vp is Window and DisplayServer.get_name() != "macOS":
		var win: Window = vp
		if not win.dpi_changed.is_connected(apply_viewport):
			win.dpi_changed.connect(apply_viewport)
	apply_viewport()


func unbind_viewport() -> void:
	if _vp_bound != null and is_instance_valid(_vp_bound):
		if _vp_bound.size_changed.is_connected(apply_viewport):
			_vp_bound.size_changed.disconnect(apply_viewport)
		if _vp_bound is Window:
			var win: Window = _vp_bound
			if win.dpi_changed.is_connected(apply_viewport):
				win.dpi_changed.disconnect(apply_viewport)
	_vp_bound = null
	viewport = null


func _viewport_density(vp: Viewport) -> float:
	if test_density > 0.0: return test_density
	if DisplayServer.get_name() == "headless": return 1.0
	if vp is Window: return Panel_._density(vp)
	return maxf(DisplayServer.screen_get_scale(), 1.0)


func _viewport_size(vp: Viewport) -> Vector2i:
	if test_viewport_size.x > 0 and test_viewport_size.y > 0: return test_viewport_size
	if vp is Window: return vp.size
	if vp is SubViewport: return vp.size
	return Vector2i.ZERO


func _floor_scale() -> float:
	return -1.0 if density_floor else least_scale


## The actual 3D scale for the viewport, combining pixel budget, display density, `finest`, and rung `share`.
func effective_viewport_scale(size := Vector2i.ZERO, density := -1.0) -> float:
	if pixel_budget <= 0.0:
		return clampf(_applied_share, least_scale, maxf(finest, 1.0))
	var sz := size if (size.x > 0 and size.y > 0) else _viewport_size(viewport)
	var d := density if density > 0.0 else _viewport_density(viewport)
	var limit := pixel_budget * _applied_share * _applied_share
	return Panel_.share(float(sz.x) * float(sz.y), d, limit, finest, _floor_scale())


## Applies the current scale and upscaler mode to the bound viewport (if any).
func apply_viewport() -> void:
	var eff := effective_viewport_scale()
	if viewport != null and is_instance_valid(viewport):
		var sz := _viewport_size(viewport)
		var d := _viewport_density(viewport)
		var device := RenderingServer.get_rendering_device()
		var forward_plus := RenderingServer.get_current_rendering_method() == "forward_plus"
		var metal_fx := device != null and device.has_feature(RenderingDevice.SUPPORTS_METALFX_SPATIAL)
		var limit := pixel_budget * _applied_share * _applied_share if pixel_budget > 0.0 else 0.0
		var mode := Viewport.SCALING_3D_MODE_BILINEAR
		if pixel_budget > 0.0:
			var how := Panel_.plan_budget(sz, d, limit, forward_plus, metal_fx, finest, _floor_scale())
			eff = float(how.scale)
			mode = int(how.mode)
		elif eff < 0.999 and eff >= 0.5:
			if metal_fx: mode = Viewport.SCALING_3D_MODE_METALFX_SPATIAL
			elif forward_plus: mode = Viewport.SCALING_3D_MODE_FSR
		viewport.scaling_3d_mode = mode
		viewport.scaling_3d_scale = eff
		if eff < 0.999 and RenderingServer.get_current_rendering_method() != "gl_compatibility" and viewport.screen_space_aa == Viewport.SCREEN_SPACE_AA_DISABLED:
			viewport.screen_space_aa = Viewport.SCREEN_SPACE_AA_SMAA


## Temporarily raise or restore the top scale ceiling (for example `1.6` while a cutaway plan is open,
## then `1.0` when returning to eye level). Snapshots and restores adaptive walking state cleanly.
func refine(to: float) -> void:
	var clamped := maxf(to, 1.0)
	if is_equal_approx(finest, clamped): return
	var was_refined := finest > 1.001
	var now_refined := clamped > 1.001
	finest = clamped
	if now_refined and not was_refined:
		_refined_saved = {
			"level": level, "detail": detail, "share": share, "applied_share": _applied_share,
			"goal": goal, "bound": bound, "hold": _hold, "hold_mean": _hold_mean,
			"before": _before, "sure": _sure, "probing": _probing, "probe_applied": _probe_applied,
			"from_level": _from_level, "from_detail": _from_detail, "from_share": _from_share, "was": _was,
			"spent": _spent, "seen": _seen, "wait": _wait,
			"heat_time": _heat_time, "cool_mean": _cool_mean, "steady_time": _steady_time,
			"rise": _rise, "rise_next": _rise_next, "raised": _raised, "hold_next": _hold_next,
			"retry_60": _retry_60, "retry_60_next": _retry_60_next, "trying_60": _trying_60,
			"retry_from_level": _retry_from_level, "retry_from_detail": _retry_from_detail, "retry_from_share": _retry_from_share,
			"floor_slow": _floor_slow,
			"pixels_idle": _pixels_idle, "plunge_mean": _plunge_mean, "plunge_share": _plunge_share,
		}
		level = 0
		detail = 0
		share = 1.0
		_applied_share = 1.0
		_hold = 0.0
		_hold_mean = 0.0
		_rest()
		_wait = SETTLE
	elif not now_refined and was_refined and not _refined_saved.is_empty():
		level = int(_refined_saved.level)
		detail = int(_refined_saved.detail)
		share = float(_refined_saved.share)
		_applied_share = float(_refined_saved.applied_share)
		goal = int(_refined_saved.goal)
		bound = str(_refined_saved.bound)
		_hold = float(_refined_saved.hold)
		_hold_mean = float(_refined_saved.hold_mean)
		_before = float(_refined_saved.before)
		_sure = bool(_refined_saved.sure)
		_probing = str(_refined_saved.probing)
		_probe_applied = bool(_refined_saved.probe_applied)
		_from_level = int(_refined_saved.from_level)
		_from_detail = int(_refined_saved.from_detail)
		_from_share = float(_refined_saved.from_share)
		_was = float(_refined_saved.was)
		_spent = float(_refined_saved.spent)
		_seen = int(_refined_saved.seen)
		_wait = float(_refined_saved.wait)
		_heat_time = float(_refined_saved.heat_time)
		_cool_mean = float(_refined_saved.cool_mean)
		_steady_time = float(_refined_saved.steady_time)
		_rise = float(_refined_saved.rise)
		_rise_next = float(_refined_saved.rise_next)
		_raised = bool(_refined_saved.raised)
		_hold_next = float(_refined_saved.hold_next)
		_retry_60 = float(_refined_saved.retry_60)
		_retry_60_next = float(_refined_saved.retry_60_next)
		_trying_60 = bool(_refined_saved.trying_60)
		_retry_from_level = int(_refined_saved.retry_from_level)
		_retry_from_detail = int(_refined_saved.retry_from_detail)
		_retry_from_share = float(_refined_saved.retry_from_share)
		_floor_slow = int(_refined_saved.floor_slow)
		_pixels_idle = bool(_refined_saved.pixels_idle)
		_plunge_mean = float(_refined_saved.plunge_mean)
		_plunge_share = float(_refined_saved.plunge_share)
		_refined_saved.clear()
	apply_viewport()
	_emit_scale(effective_viewport_scale())


func _busy() -> bool:
	return is_busy.is_valid() and bool(is_busy.call())


func _paused() -> bool:
	return is_paused.is_valid() and bool(is_paused.call())


func _last_index() -> int:
	return maxi(0, ladder.size() - 1)


func _row_scale(idx: int) -> float:
	if ladder.is_empty(): return 1.0
	return float(ladder[clampi(idx, 0, _last_index())].get("scale", 1.0))


func current_state() -> Dictionary:
	var row: Dictionary = ladder[clampi(detail, 0, _last_index())] if not ladder.is_empty() else {"scale": share}
	return {
		"level": level,
		"detail": detail,
		"share": share,
		"applied_share": _applied_share,
		"viewport_scale": effective_viewport_scale(),
		"finest": finest,
		"pixel_budget": pixel_budget,
		"goal": goal,
		"bound": bound,
		"pending_scale": pending_scale,
		"row": row,
	}


func status_text() -> String:
	var eff: float = float(effective_scale.call()) if effective_scale.is_valid() else effective_viewport_scale()
	return "level=%d scale=%.2f goal=%d" % [level, eff, goal]


## Pin to a fixed rung (e.g. for deterministic per-rung benchmarks).
func pin(rung: int) -> void:
	var p := clampi(rung, 0, _last_index())
	var want_goal := 60 if p == 0 else 30
	if level != p or detail != p or goal != want_goal:
		goal = want_goal
		_set_state(p, p, _row_scale(p))
		apply(true)


func _publish_web() -> void:
	if not web_publish or not OS.has_feature("web"): return
	var win := JavaScriptBridge.get_interface("window")
	if win == null: return
	var p: Variant = win.atumPacePin
	if typeof(p) == TYPE_INT or typeof(p) == TYPE_FLOAT:
		pin(int(p))
	win.atumPace = status_text()


func _rest() -> void:
	_wait = maxf(_wait, SETTLE)
	_spent = 0.0
	_seen = 0
	_before = 0.0
	_sure = false
	_probing = ""
	_probe_applied = true


## A new place, or another manual quality choice, starts clean.
func arrived(keep_remembered := false) -> void:
	level = 0
	detail = 0
	share = 1.0
	goal = 60
	bound = "auto"
	pending_scale = false
	_applied_share = 1.0
	_probe_applied = true
	_rise = 20.0
	_rise_next = 20.0
	_raised = false
	_hold = 0.0
	_hold_mean = 0.0
	_hold_next = 60.0
	_retry_60 = 0.0
	_retry_60_next = 120.0
	_trying_60 = false
	_retry_from_level = 0
	_retry_from_detail = 0
	_retry_from_share = 1.0
	_floor_slow = 0
	_pixels_idle = false
	_plunge_mean = 0.0
	_heat_time = 0.0
	_cool_mean = 0.0
	_steady_time = 0.0
	_rest()
	_wait = 2.5
	if keep_remembered and enabled and not persist_path.is_empty():
		load_remembered(persist_path)
	apply(true)
	_publish_web()


func reset_saved(path := "") -> void:
	var target := path if not path.is_empty() else persist_path
	_saved_sig = ""
	if not target.is_empty() and FileAccess.file_exists(target):
		DirAccess.remove_absolute(ProjectSettings.globalize_path(target))


func save_remembered(path := "") -> bool:
	var target := path if not path.is_empty() else persist_path
	if target.is_empty(): return false
	var sig := "%d:%d:%.2f:%d" % [level, detail, share, goal]
	if sig == _saved_sig: return true
	var cfg := ConfigFile.new()
	cfg.set_value("pace", "level", level)
	cfg.set_value("pace", "detail", detail)
	cfg.set_value("pace", "share", share)
	cfg.set_value("pace", "goal", goal)
	cfg.set_value("pace", "bound", bound)
	if cfg.save(target) == OK:
		_saved_sig = sig
		return true
	return false


func load_remembered(path := "") -> bool:
	var target := path if not path.is_empty() else persist_path
	if target.is_empty(): return false
	var cfg := ConfigFile.new()
	if cfg.load(target) != OK: return false
	var last := _last_index()
	level = clampi(int(cfg.get_value("pace", "level", 0)), 0, last)
	detail = clampi(int(cfg.get_value("pace", "detail", level)), 0, last)
	share = clampf(float(cfg.get_value("pace", "share", _row_scale(level))), least_scale, 1.0)
	goal = 30 if int(cfg.get_value("pace", "goal", 60)) == 30 else 60
	bound = str(cfg.get_value("pace", "bound", "auto"))
	if goal == 30: _retry_60 = _retry_60_next
	_saved_sig = "%d:%d:%.2f:%d" % [level, detail, share, goal]
	return true


func _emit_scale(val: float) -> void:
	if on_scale.is_valid(): on_scale.call(val)
	scale_applied.emit(val)


## Applies current ladder values without reallocating renderbuffers while `is_busy` is true.
func apply(allow_scale_now := false) -> void:
	if manage_engine and DisplayServer.get_name() != "headless":
		var cap_30: bool = goal == 30 and enabled
		Engine.max_fps = 30 if cap_30 else 0
		if manage_physics:
			Engine.physics_ticks_per_second = 30 if cap_30 else base_physics_tps
			Engine.max_physics_steps_per_frame = 1 if (cap_30 and detail >= _last_index()) else 2
	if allow_scale_now or not _busy():
		pending_scale = false
		if allow_scale_now or not is_equal_approx(share, _applied_share):
			_applied_share = share
			apply_viewport()
			_emit_scale(effective_viewport_scale())
	elif not is_equal_approx(share, _applied_share):
		pending_scale = true
		if _probing == "pixels":
			_probe_applied = false
	else:
		pending_scale = false
	var st := current_state()
	if on_apply.is_valid(): on_apply.call(st)
	changed.emit(st)


## Advance the state machine by one frame duration (seconds).
## True when level, detail, share or goal changed.
func frame(took: float) -> bool:
	# A long gap is a hidden tab or a load, not a slow picture.
	if took > 0.25: return false
	if _wait > 0.0:
		_wait -= took
		return false
	_seen += 1
	_spent += took
	var cur_mean := _spent / _seen
	var emergency_ready := _seen >= EMERGENCY_FRAMES and _spent >= EMERGENCY_WINDOW and cur_mean >= EMERGENCY
	var normal_ready := _spent >= WINDOW and _seen >= MIN_FRAMES
	if not emergency_ready and not normal_ready: return false
	var mean := cur_mean
	var long := _spent
	_seen = 0
	_spent = 0.0
	_hold = maxf(0.0, _hold - long)
	if _hold <= 0.0: _hold_mean = 0.0

	var old_level := level
	var old_detail := detail
	var old_share := share
	var old_goal := goal

	var slow_cut := SLOW if goal == 60 else SLOW_30
	if mean > slow_cut:
		_slow(mean)
	else:
		_well(mean, long)

	var did_change := level != old_level or detail != old_detail or not is_equal_approx(share, old_share) or goal != old_goal
	if did_change:
		_wait = SETTLE
		_heat_time = 0.0
		_cool_mean = 0.0
		_steady_time = 0.0
		return true

	# Remember a level once it holds steady for SAVE_HOLD seconds.
	_steady_time += long
	if not persist_path.is_empty() and _steady_time >= SAVE_HOLD:
		save_remembered(persist_path)
	return false


func _set_state(new_level: int, new_detail: int, new_share: float) -> void:
	var last := _last_index()
	level = clampi(new_level, 0, last)
	detail = clampi(new_detail, 0, last)
	share = clampf(new_share, least_scale, 1.0)


func _slow(mean: float) -> void:
	_rise = _rise_next
	_heat_time = 0.0
	_cool_mean = 0.0

	# Break hold immediately whenever frames degrade >= 15% from when hold began
	# or whenever frame rate drops below 20 FPS (emergency).
	if _hold > 0.0:
		if mean >= EMERGENCY or (_hold_mean > 0.0 and mean >= _hold_mean * HOLD_BREAK):
			_hold = 0.0
			_hold_mean = 0.0
			_hold_next = 60.0
			_sure = true

	# Emergency fast-path (< 20 FPS): never wait or hold; drop straight to 30 FPS
	# and plunge to the emergency rung within ~1-3 s.
	if mean >= EMERGENCY:
		_probing = ""
		_probe_applied = true
		_before = 0.0
		_sure = false
		_raised = false
		_trying_60 = false
		_hold = 0.0
		_hold_mean = 0.0
		goal = 30
		_retry_60 = _retry_60_next
		var last := _last_index()
		if _plunge_mean <= 0.0:
			_plunge_mean = mean
			_plunge_share = _applied_share
		elif not pending_scale and _applied_share < _plunge_share - 0.001 and mean > _plunge_mean * HELPS and not _pixels_idle:
			_pixels_idle = true
			share = _plunge_share
		if _pixels_idle:
			_set_state(last, last, share)
		elif mean >= CRITICAL:
			_set_state(last, last, _row_scale(last))
		else:
			var nd := mini(last, maxi(detail + 2, 4))
			var nl := mini(last, maxi(level + 2, nd))
			_set_state(nl, nd, minf(share, _row_scale(nl)))
		return

	if _trying_60:
		_trying_60 = false
		goal = 30
		_retry_60_next = minf(_retry_60_next * 2.0, 600.0)
		_retry_60 = _retry_60_next
		_set_state(_retry_from_level, _retry_from_detail, _retry_from_share)
		_before = 0.0
		_probing = ""
		_probe_applied = true
		_floor_slow = 0
		return

	if _raised:
		_raised = false
		_rise_next = minf(_rise_next * 2.0, 600.0)
		_rise = _rise_next
		_step_down_one()
		_before = 0.0
		_probing = ""
		_probe_applied = true
		return

	# Evaluate an active probe to determine whether pixels or geometry is slow.
	if _probing == "pixels" and _before > 0.0:
		# Never judge a pixel probe whose scale change was deferred by `is_busy`.
		if not _probe_applied or pending_scale:
			_probing = "geometry"
			_probe_applied = true
			_before = mean
			var nd := mini(_last_index(), maxi(3, detail + 3))
			_set_state(nd, nd, _from_share)
			return
		if mean <= _before * HELPS:
			bound = "pixels"
			_probing = ""
			_before = mean
			_step_down_one()
			return
		# Fewer pixels did NOT help: restore resolution and probe geometry.
		_pixels_idle = true
		_probing = "geometry"
		_probe_applied = true
		_before = mean
		var nd := mini(_last_index(), maxi(3, detail + 3))
		_set_state(nd, nd, _from_share)
		return

	if _probing == "geometry" and _before > 0.0:
		if mean <= _before * HELPS:
			bound = "geometry"
			_probing = ""
			_before = mean
			if detail < _last_index():
				var nd := detail + 1
				_set_state(nd, nd, share)
			return
		_probing = ""
		_probe_applied = true
		_before = 0.0
		_sure = false
		if mean <= 0.0385 and goal == 60:
			# Hovering around 30 Hz regardless of cuts (display / Low Power Mode).
			bound = "locked30"
			goal = 30
			_retry_60 = _retry_60_next
			_set_state(_from_level, _from_detail, _from_share)
			_hold = _hold_next
			_hold_mean = mean
			_hold_next = minf(_hold_next * 2.0, 900.0)
			return
		if goal == 60:
			_drop_to_30()
			return
		_step_down_one()
		return

	if _hold > 0.0: return

	if _at_bottom():
		_floor_slow += 1
		if goal == 60 and _floor_slow >= 2:
			_drop_to_30()
		return
	_floor_slow = 0

	if _before <= 0.0:
		if not _sure and mean < SEVERE:
			_sure = true
			return
		_sure = false
		_from_level = level
		_from_detail = detail
		_from_share = share
		_was = mean
		_before = mean
		if goal == 30:
			_step_down_one()
		elif _busy():
			# Resolution changes are deferred while busy; probe geometry first.
			_probing = "geometry"
			_probe_applied = true
			var nd := mini(_last_index(), maxi(3, detail + 3))
			_set_state(nd, nd, share)
		elif bound == "geometry" and detail < _last_index():
			var nd := detail + 1
			_set_state(nd, nd, share)
		elif level == 0 and detail == 0 and share >= 0.99:
			_probing = "pixels"
			_probe_applied = true
			_set_state(1, 0, _row_scale(1))
		else:
			_step_down_one()
		return

	if mean > _before * HELPS:
		if goal == 30:
			_before = mean
			_step_down_one()
			return
		if bound != "geometry" and detail < _last_index():
			bound = "geometry"
			_probing = "geometry"
			_probe_applied = true
			_before = mean
			var nd := mini(_last_index(), maxi(detail + 1, 3))
			_set_state(nd, nd, share)
			return
		if goal == 60 and mean > 0.0385:
			_drop_to_30()
			return
		_before = 0.0
		_hold = _hold_next
		_hold_mean = mean
		_hold_next = minf(_hold_next * 2.0, 900.0)
		return

	_before = mean
	_step_down_one()


func _well(mean: float, long: float) -> void:
	if _probing != "" and _probe_applied:
		bound = _probing
	_before = 0.0
	_sure = false
	_probing = ""
	_probe_applied = true
	_raised = false
	_floor_slow = 0
	_plunge_mean = 0.0
	if _trying_60:
		_trying_60 = false
		_retry_60_next = 120.0

	# Heat watch: detect gradual thermal slide over ~45 s at the same level.
	_heat_time += long
	if _heat_time >= 10.0:
		if _cool_mean <= 0.0:
			_cool_mean = mean
		elif mean < _cool_mean:
			_cool_mean = mean
	var warm_floor := (1.0 / 52.0) if goal == 60 else (1.0 / 28.0)
	if _heat_time >= HEAT_WINDOW and _cool_mean > 0.0 and mean >= _cool_mean * HEAT_RATIO and mean > warm_floor:
		_heat_time = 0.0
		_cool_mean = 0.0
		_rise = maxf(_rise, 120.0)
		if _at_bottom():
			if goal == 60: _drop_to_30()
		else:
			_step_down_one()
		return

	if goal == 30:
		if mean <= FAST_30:
			_retry_60 -= long
			if _retry_60 <= 0.0:
				_retry_from_level = level
				_retry_from_detail = detail
				_retry_from_share = share
				goal = 60
				_trying_60 = true
				if bound != "locked30":
					var target := maxi(level, mini(4, _last_index()))
					_set_state(target, target, _row_scale(target))
				return
			if level > 0 or detail > 0 or share < 0.999:
				_rise -= long
				if _rise <= 0.0:
					_rise = _rise_next
					_raised = true
					_step_up_one()
		return

	if mean >= FAST or (level == 0 and detail == 0 and share >= 0.999):
		return
	_rise -= long
	if _rise > 0.0: return
	_rise = _rise_next
	_raised = true
	_step_up_one()


func _at_bottom() -> bool:
	var last := _last_index()
	if bound == "geometry": return detail >= last
	return level >= last and detail >= last and share <= least_scale + 0.001


func _drop_to_30() -> void:
	goal = 30
	_retry_60 = _retry_60_next
	_floor_slow = 0
	_probing = ""
	_probe_applied = true
	_before = 0.0
	_sure = false
	var last := _last_index()
	var target := mini(level, 3) if level >= 4 else mini(last, maxi(level + 1, 2))
	var target_detail := mini(detail, 3) if detail >= 4 else mini(last, maxi(detail + 1, 2))
	var target_share := share if (bound == "geometry" or _pixels_idle or _busy()) else _row_scale(target)
	_set_state(target, target_detail, target_share)


func _step_down_one() -> void:
	var last := _last_index()
	if bound == "geometry" or _pixels_idle or _busy():
		var nd := mini(last, detail + 1)
		var nl := maxi(level, nd)
		var ns := share if (bound == "geometry" or _pixels_idle or _busy()) else minf(share, _row_scale(nl))
		_set_state(nl, nd, ns)
		return
	var nl := mini(last, level + 1)
	_set_state(nl, maxi(detail, nl if nl >= 2 else detail), minf(share, _row_scale(nl)))


func _step_up_one() -> void:
	if bound == "geometry" and detail > 0:
		var nd := detail - 1
		var nl := nd if nd >= 2 else 0
		_set_state(nl, nd, share)
		return
	var nl := maxi(0, level - 1)
	_set_state(nl, mini(detail, nl), _row_scale(nl))
