extends Node3D
## Architectural cutaway plan view: lifts smoothly from eye level to an angled
## or top-down section cut of a building, supports orbit/tilt/zoom/pan and
## room selection with mouse, touch, keyboard and gamepad (`interface/keys.gd`),
## handles single- and multi-storey buildings (one cut at a time), costs nothing
## while closed, and restores camera, lights, shadows and materials identically
## on close (including mid-transition cancellation).
##
## Zero dependencies outside `addons/anka_world/camera/`; `interface/keys.gd`
## and `interior/furnished.gd` are duck-typed. Metres, seconds, radians, Y up.

signal opened
signal closed
signal room_hovered(room_id: String, screen_uv: Vector2, label: String)
signal room_selected(room_id: String, position: Vector3, yaw: float, storey: int)
signal storey_changed(storey: int)

const FOV := 26.0
const LOW := 0.733 # 42 deg: architectural model on a table
const HIGH := 1.50 # 86 deg: near-orthographic plan
const REST := 0.96
const TURN := 0.42
const UP := 1.8
const DOWN := 1.5
const QUICK := 0.55
const NARROWEST := 3.4
const ROOM := Vector2(0.90, 0.84)
const DEFAULT_BODY := 0.184
const DEFAULT_EYE := 1.57
const DEFAULT_ACTIONS := {
	"toggle": "cutaway_toggle",
	"close": "cutaway_close",
	"orbit": "cutaway_orbit",
	"pan": "cutaway_pan",
	"zoom_in": "cutaway_zoom_in",
	"zoom_out": "cutaway_zoom_out",
	"select": "cutaway_select",
	"next_room": "cutaway_next_room",
	"prev_room": "cutaway_prev_room",
	"storey_up": "cutaway_storey_up",
	"storey_down": "cutaway_storey_down",
}
const GLOBAL_CUT := "anka_cut_plane"
const GLOBAL_INK := "anka_cut_ink"

const HEAD := """
global uniform vec4 anka_cut_plane;
global uniform vec4 anka_cut_ink;
uniform float anka_cut_wall = 0.0;
vec3 anka_cut_srgb(vec3 c) {
	c = max(c, vec3(0.0));
	return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
vec3 anka_cut_emission(vec3 c) {
	vec3 x = pow((anka_cut_srgb(c) + 0.055) / 1.055, vec3(2.4));
	vec3 e = (sqrt(0.00015682247 + 2.728684444 * x) - 0.012522878) / 1.364342222;
	for (int i = 0; i < 2; i++) {
		e -= (e * (e * (e * 0.305306011 + 0.682171111) + 0.012522878) - x) / (e * (e * 0.915918033 + 1.364342222) + 0.012522878);
	}
	return e;
}
bool anka_cut_gone(vec3 p) {
	if (p.y > anka_cut_plane.w && distance(p.xz, anka_cut_plane.xy) < anka_cut_plane.z) return true;
	%s
	return false;
}
"""
const GONE := "\n\tif (!IN_SHADOW_PASS && anka_cut_gone((INV_VIEW_MATRIX * vec4(VERTEX, 1.0)).xyz)) discard;"
const INK := """
	if (!FRONT_FACING) {
		vec3 anka_flat_ink = anka_cut_ink.rgb;
		%s
		ALBEDO = vec3(0.0); METALLIC = 0.0; ROUGHNESS = 1.0; SPECULAR = 0.0; AO = 1.0;
		EMISSION = OUTPUT_IS_SRGB ? anka_cut_emission(anka_flat_ink) : anka_flat_ink;
	}
"""
const OWN_PLAIN := "if (anka_cut_wall < 0.5) anka_flat_ink = mix(anka_cut_ink.rgb, (OUTPUT_IS_SRGB ? pow(max(anka_cut_base, vec3(0.0)), vec3(2.2)) : anka_cut_base) * 0.35, 0.72);"
const PLAIN := """shader_type spatial;
uniform vec4 anka_tint : source_color = vec4(1.0);
uniform sampler2D anka_albedo_map : source_color, hint_default_white, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D anka_normal_map : hint_normal, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D anka_rough_map : hint_default_white, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D anka_ao_map : hint_default_white, filter_linear_mipmap_anisotropic, repeat_enable;
uniform float anka_use_normal = 0.0;
uniform float anka_normal_scale = 1.0;
uniform vec4 anka_rough_ch = vec4(0.0, 1.0, 0.0, 0.0);
uniform float anka_use_rough = 0.0;
uniform vec4 anka_ao_ch = vec4(1.0, 0.0, 0.0, 0.0);
uniform float anka_use_ao = 0.0;
uniform float anka_ao_strength = 1.0;
uniform float anka_rough = 1.0;
uniform float anka_metal = 0.0;
uniform vec3 anka_glow = vec3(0.0);
uniform sampler2D anka_glow_map : source_color, hint_default_black, filter_linear_mipmap_anisotropic, repeat_enable;
uniform float anka_glow_add = 0.0;
uniform float anka_glow_times = 0.0;
uniform vec2 anka_uv_scale = vec2(1.0);
uniform vec2 anka_uv_offset = vec2(0.0);
uniform float anka_use_vcol = 0.0;
uniform float anka_unshaded = 0.0;
void fragment() {
	vec2 uv = UV * anka_uv_scale + anka_uv_offset;
	vec4 tex = texture(anka_albedo_map, uv);
	vec3 anka_cut_base = anka_tint.rgb * tex.rgb * mix(vec3(1.0), COLOR.rgb, anka_use_vcol);
	ALBEDO = mix(anka_cut_base, vec3(0.0), anka_unshaded);
	ROUGHNESS = anka_rough * mix(1.0, dot(texture(anka_rough_map, uv), anka_rough_ch), anka_use_rough);
	METALLIC = anka_metal;
	if (anka_use_normal > 0.5) {
		NORMAL_MAP = texture(anka_normal_map, uv).rgb;
		NORMAL_MAP_DEPTH = anka_normal_scale;
	}
	AO = mix(1.0, dot(texture(anka_ao_map, uv), anka_ao_ch), anka_use_ao * anka_ao_strength);
	vec3 anka_shown = texture(anka_glow_map, uv).rgb;
	EMISSION = anka_glow * mix(vec3(1.0), anka_shown, anka_glow_times) + anka_shown * anka_glow_add + anka_cut_base * anka_unshaded;
}
"""
const TABLE := """shader_type spatial;
render_mode unshaded, cull_disabled, depth_draw_never, shadows_disabled, fog_disabled;
uniform vec3 paper = vec3(0.79, 0.76, 0.70);
uniform vec3 far_paper = vec3(0.62, 0.59, 0.54);
uniform float shade = 0.42;
uniform float share = 0.0;
uniform float base_y = 0.0;
uniform int count = 0;
uniform vec4 rooms[32];
varying vec3 at;
void vertex() { at = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz; }
void fragment() {
	vec3 ray = normalize(at - CAMERA_POSITION_WORLD);
	vec3 c = paper;
	if (ray.y < -0.02) {
		vec2 p = CAMERA_POSITION_WORLD.xz + ray.xz * (CAMERA_POSITION_WORLD.y - base_y + 0.3) / -ray.y;
		float away = 1e3;
		for (int i = 0; i < count; i++) {
			away = min(away, length(max(max(rooms[i].xy - p, p - rooms[i].zw), vec2(0.0))));
		}
		c = mix(paper, far_paper, smoothstep(2.0, 16.0, away));
		c *= 1.0 - shade * (0.62 * exp(-away * 2.6) + 0.38 * exp(-away * 0.62));
	}
	c *= 1.0 + (fract(52.9829189 * fract(dot(FRAGCOORD.xy, vec2(0.06711056, 0.00583715)))) - 0.5) * 0.014;
	ALBEDO = OUTPUT_IS_SRGB ? pow(max(c, vec3(0.0)), vec3(1.0 / 2.2)) : c;
	ALPHA = share;
}
"""
const CAP_SHADER := """shader_type spatial;
render_mode unshaded, cull_disabled, shadows_disabled, fog_disabled;
global uniform vec4 anka_cut_plane;
global uniform vec4 anka_cut_ink;
uniform float anka_cap_alpha = 1.0;
varying vec3 at;
void vertex() { at = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz; }
void fragment() {
	if (anka_cap_alpha <= 0.0 || distance(at.xz, anka_cut_plane.xy) >= anka_cut_plane.z) discard;
	ALBEDO = OUTPUT_IS_SRGB ? pow(max(anka_cut_ink.rgb, vec3(0.0)), vec3(1.0 / 2.2)) : anka_cut_ink.rgb;
}
"""
const WALL_PREFIXES := ["wall", "tile", "roof", "ceiling", "plaster", "brick", "stucco", "concrete", "slab", "exterior", "masonry", "facade"]

## Runtime state
var up := false
var rising := false
var share := 0.0
var pace := UP
var cut := 2.1
var floor_y := 0.0
var ceiling_y := 2.7
var base_y := 0.0
var middle := Vector2.ZERO
var half := Vector2.ONE
var active_storey := 0
var storeys: Array = []

## Orbit / framing state
var turn := TURN
var tilt := REST
var zoom := 1.0
var pan := Vector2.ZERO
var to_turn := TURN
var to_tilt := REST
var to_zoom := 1.0
var to_pan := Vector2.ZERO

## Selection / input state
var fingers := {}
var pointed: Variant = null
var room := ""
var reduced_motion := false
var orbit_key_rate := 1.9
var zoom_key_rate := 1.35
var pan_key_rate := 4.5
var eye_height := DEFAULT_EYE
var body_radius := DEFAULT_BODY
var overhead_fill := 0.26
var overhead_fill_color := Color(0.95, 0.96, 1.0)
var cut_cap_walls := true
var auto_hanging := true
var refine_scale := 1.6

## Connected scene / callbacks (all optional except camera + building)
var camera: Camera3D = null
var building: Node3D = null
var environment: Environment = null
var sun: DirectionalLight3D = null
var keys: Variant = null
var keys_state := "cutaway"
var actions := DEFAULT_ACTIONS.duplicate()
var wall_predicate := Callable()
var transparent_predicate := Callable()
var is_blocked := Callable()
var room_at := Callable()
var floor_y_at := Callable()
var room_view := Callable()
var on_refine := Callable()
var custom_shader_own := {}
var curtains: Array = []
var outside: Array = []

## Theme (linear colours; defaults to architectural warm paper & charcoal ink)
var paper_color := Color("e6e2da").srgb_to_linear()
var far_paper_color := Color("cfcac0").srgb_to_linear()
var ink_color := Color("35332f").srgb_to_linear()
var paper_shade := 0.42

## Saved pre-open state & lazy graphics
var eye := Transform3D.IDENTITY
var eye_look := Vector2.ZERO
var lens := 69.0
var near := 0.035
var far_clip := 4000.0
var opened_overrides: Array = [] # [[MeshInstance3D, surface_idx, prev_override]]
var opened_mat_overrides: Array = [] # [[MeshInstance3D, prev_material_override]]
var swapped_shaders: Array = [] # [[ShaderMaterial, prev_shader, had_wall, prev_wall]]
var plain_materials: Array = [] # [[ShaderMaterial, BaseMaterial3D]]
var hidden_hanging: Array = [] # [[Node3D, prev_visible]]
var sliced_cache := {}
var _ready_made := false
var _table: MeshInstance3D = null
var _floor_mark: MeshInstance3D = null
var _wall_cap: MeshInstance3D = null
var _fill_light: DirectionalLight3D = null
var _before := {}
var _told := Vector3.INF
var _press_pos := Vector2.ZERO
var _press_id := -2
var _press_spoiled := false
var _cur_cut := 2.1
var _cur_focus_y := 0.735
var _target_cut := 2.1
var _target_focus_y := 0.735
var _auto_hanging_nodes: Array = [] # [{node, storey, center, y_min, y_max}]
static var _globals_registered := false


func _init() -> void:
	name = "Cutaway"


## Build a cutaway spec dictionary from a loaded `interior/furnished.gd` node (duck-typed).
static func spec_from_furnished(place: Node3D, camera_node: Camera3D, extra := {}) -> Dictionary:
	var walls: Array[AABB] = []
	if "blocks" in place:
		for b in place.blocks.values():
			if b.get("kind", "") == "wall":
				var at: Vector3 = b.at
				var sz: Vector3 = b.size
				walls.append(AABB(at - sz * 0.5, sz))
	var floors_list: Array = place.floors if "floors" in place else []
	var data: Dictionary = place.data if "data" in place else {}
	var ceil_h := 2.7
	if data.has("shell") and data.shell is Dictionary:
		ceil_h = float(data.shell.get("ceiling_height", 2.7))
	elif data.has("ceiling_height"):
		ceil_h = float(data.ceiling_height)
	var doors: Array = []
	for item in data.get("interactions", []):
		if item.get("kind", "") == "door" and item.has("size"):
			doors.append(float(item.size[1]))
	var out := {
		"camera": camera_node,
		"building": place.model if "model" in place else place,
		"floors": floors_list,
		"walls": walls,
		"ceiling_height": ceil_h,
		"doors": doors,
		"baked": data.has("light"),
	}
	out.merge(extra, true)
	return out


## Configure cutaway for any single- or multi-storey building. Safe to call while closed.
func setup(spec: Dictionary) -> void:
	if up: cut_short()
	camera = spec.get("camera", camera)
	building = spec.get("building", building)
	environment = spec.get("environment", environment)
	sun = spec.get("sun", sun)
	keys = spec.get("keys", keys)
	keys_state = str(spec.get("keys_state", keys_state))
	if spec.has("actions") and spec.actions is Dictionary:
		actions = DEFAULT_ACTIONS.duplicate()
		actions.merge(spec.actions, true)
	if spec.has("wall_predicate"): wall_predicate = spec.wall_predicate
	if spec.has("transparent_predicate"): transparent_predicate = spec.transparent_predicate
	if spec.has("is_blocked"): is_blocked = spec.is_blocked
	if spec.has("room_at"): room_at = spec.room_at
	if spec.has("floor_y_at"): floor_y_at = spec.floor_y_at
	if spec.has("room_view"): room_view = spec.room_view
	if spec.has("on_refine"): on_refine = spec.on_refine
	if spec.has("custom_shader_own") and spec.custom_shader_own is Dictionary:
		custom_shader_own = spec.custom_shader_own.duplicate()
	curtains = spec.get("curtains", []).duplicate()
	outside = spec.get("outside", []).duplicate()
	eye_height = float(spec.get("eye_height", DEFAULT_EYE))
	body_radius = float(spec.get("body_radius", DEFAULT_BODY))
	reduced_motion = bool(spec.get("reduced_motion", false))
	cut_cap_walls = bool(spec.get("cut_cap_walls", true))
	auto_hanging = bool(spec.get("auto_hanging", true))
	refine_scale = float(spec.get("refine_scale", 1.6))
	var is_baked := bool(spec.get("baked", false))
	overhead_fill = float(spec.get("overhead_fill", 0.0 if is_baked else 0.26))
	if spec.has("overhead_fill_color"): overhead_fill_color = spec.overhead_fill_color
	if spec.has("paper_color"): paper_color = spec.paper_color
	if spec.has("far_paper_color"): far_paper_color = spec.far_paper_color
	if spec.has("ink_color"): ink_color = spec.ink_color
	if spec.has("paper_shade"): paper_shade = float(spec.paper_shade)

	storeys.clear()
	var raw_storeys: Array = spec.get("storeys", [])
	if raw_storeys.is_empty():
		raw_storeys = [{
			"id": str(spec.get("storey_id", "storey_0")),
			"name": str(spec.get("storey_name", "")),
			"floor_y": float(spec.get("floor_y", 0.0)),
			"ceiling_y": float(spec.get("ceiling_height", _infer_ceiling(building))),
			"cut_y": spec.get("cut_y", NAN),
			"floors": spec.get("floors", []),
			"walls": spec.get("walls", []),
			"doors": spec.get("doors", []),
			"lowest_soffit": float(spec.get("lowest_soffit", INF)),
			"hanging": spec.get("hanging", []),
		}]
	for i in raw_storeys.size():
		storeys.append(_normalize_storey(raw_storeys[i], i))
	base_y = INF
	for st in storeys:
		base_y = minf(base_y, st.floor_y)
	if is_inf(base_y): base_y = 0.0
	active_storey = clampi(int(spec.get("storey", 0)), 0, maxi(storeys.size() - 1, 0))
	_apply_storey_metrics(active_storey, true)
	_detect_auto_hanging()
	if _ready_made:
		_update_table_rooms()
		_rebuild_wall_cap()


func _infer_ceiling(root_node: Node3D) -> float:
	if root_node == null: return 2.7
	var hi := -INF
	for n: MeshInstance3D in root_node.find_children("*", "MeshInstance3D", true, false):
		if n.mesh == null: continue
		var box := _world_aabb(n)
		hi = maxf(hi, box.end.y)
	return hi if hi > 0.5 and hi < 100.0 else 2.7


func _normalize_storey(raw: Dictionary, idx: int) -> Dictionary:
	var fy := float(raw.get("floor_y", 0.0))
	var norm_floors: Array = []
	var low := Vector2(INF, INF)
	var high := Vector2(-INF, -INF)
	for f in raw.get("floors", []):
		var nf := _normalize_floor(f, fy)
		norm_floors.append(nf)
		low = low.min(Vector2(nf.min_x, nf.min_z))
		high = high.max(Vector2(nf.max_x, nf.max_z))
	if norm_floors.is_empty():
		var b := _building_xz_bounds()
		low = b[0]
		high = b[1]
	var cy := float(raw.get("ceiling_y", raw.get("ceiling_height", fy + 2.7)))
	var doors: Array = []
	for d in raw.get("doors", []):
		if d is float or d is int: doors.append(float(d))
		elif d is MeshInstance3D and d.mesh != null: doors.append(_world_aabb(d).end.y)
	var soffit := float(raw.get("lowest_soffit", INF))
	var raw_cut: Variant = raw.get("cut_y", NAN)
	var cut_y := float(raw_cut) if (raw_cut is float or raw_cut is int) and not is_nan(float(raw_cut)) else cut_height(cy, doors, soffit, fy)
	var norm_walls: Array[AABB] = []
	for w in raw.get("walls", []):
		if w is AABB: norm_walls.append(w)
		elif w is Dictionary and w.has("at") and w.has("size"):
			var at := _vec3(w.at)
			var sz := _vec3(w.size)
			norm_walls.append(AABB(at - sz * 0.5, sz))
		elif w is Dictionary and w.has("min") and w.has("max"):
			var lo := _vec3(w.min)
			var hi := _vec3(w.max)
			norm_walls.append(AABB(lo, hi - lo))
	var norm_hanging: Array[AABB] = []
	for h in raw.get("hanging", []):
		if h is AABB: norm_hanging.append(h)
		elif h is Dictionary and h.has("min") and h.has("max"):
			var lo := _vec3(h.min)
			var hi := _vec3(h.max)
			norm_hanging.append(AABB(lo, hi - lo))
	return {
		"id": str(raw.get("id", "storey_%d" % idx)),
		"name": str(raw.get("name", "")),
		"floor_y": fy,
		"ceiling_y": cy,
		"cut_y": cut_y,
		"floors": norm_floors,
		"walls": norm_walls,
		"hanging": norm_hanging,
		"middle": (low + high) * 0.5,
		"half": ((high - low) * 0.5).max(Vector2(0.5, 0.5)),
	}


func _normalize_floor(f: Dictionary, default_y: float) -> Dictionary:
	var min_x := float(f.min_x) if f.has("min_x") else float(f.min[0])
	var max_x := float(f.max_x) if f.has("max_x") else float(f.max[0])
	var min_z := float(f.min_z) if f.has("min_z") else float(f.min[1])
	var max_z := float(f.max_z) if f.has("max_z") else float(f.max[1])
	return {
		"id": str(f.get("id", "")),
		"name": str(f.get("name", f.get("id", ""))),
		"min_x": minf(min_x, max_x),
		"max_x": maxf(min_x, max_x),
		"min_z": minf(min_z, max_z),
		"max_z": maxf(min_z, max_z),
		"y": float(f.get("y", default_y)),
	}


func _building_xz_bounds() -> Array:
	if building == null: return [Vector2(-3.0, -3.0), Vector2(3.0, 3.0)]
	var lo := Vector2(INF, INF)
	var hi := Vector2(-INF, -INF)
	for n: MeshInstance3D in building.find_children("*", "MeshInstance3D", true, false):
		if n.mesh == null or n in outside: continue
		var box := _world_aabb(n)
		lo = lo.min(Vector2(box.position.x, box.position.z))
		hi = hi.max(Vector2(box.end.x, box.end.z))
	if is_inf(lo.x): return [Vector2(-3.0, -3.0), Vector2(3.0, 3.0)]
	return [lo, hi]


static func _vec3(v: Variant) -> Vector3:
	if v is Vector3: return v
	return Vector3(float(v[0]), float(v[1]), float(v[2]))


static func _world_aabb(n: MeshInstance3D) -> AABB:
	var local := n.get_aabb()
	var xf := n.global_transform if n.is_inside_tree() else n.transform
	return xf * local


func _apply_storey_metrics(idx: int, snap := false) -> void:
	if storeys.is_empty(): return
	var st: Dictionary = storeys[idx]
	floor_y = st.floor_y
	ceiling_y = st.ceiling_y
	cut = st.cut_y
	middle = st.middle
	half = st.half
	_target_cut = cut
	_target_focus_y = floor_y + (cut - floor_y) * 0.35
	if snap or reduced_motion or not up:
		_cur_cut = _target_cut
		_cur_focus_y = _target_focus_y


func _detect_auto_hanging() -> void:
	_auto_hanging_nodes.clear()
	if not auto_hanging or building == null or storeys.is_empty(): return
	for n: MeshInstance3D in building.find_children("*", "MeshInstance3D", true, false):
		if n.mesh == null or n in outside: continue
		if n.cast_shadow == GeometryInstance3D.SHADOW_CASTING_SETTING_SHADOWS_ONLY: continue
		var box := _world_aabb(n)
		for i in storeys.size():
			var st: Dictionary = storeys[i]
			# A separate mesh that hangs from the ceiling into the cut zone without reaching the floor.
			if box.end.y >= st.ceiling_y - 0.16 and box.end.y <= st.ceiling_y + 0.25 \
					and box.position.y >= st.floor_y + 0.85 and box.position.y < st.cut_y \
					and box.size.x < 2.2 and box.size.z < 2.2:
				_auto_hanging_nodes.append({
					"node": n,
					"storey": i,
					"center": Vector2(box.get_center().x, box.get_center().z),
				})
				break


## Just under the heads of the doors and lowest soffit, above eye height, never in the ceiling.
static func cut_height(ceiling: float, doors: Array, soffit := INF, floor_base := 0.0) -> float:
	var h := ceiling - 0.6
	for top in doors:
		h = minf(h, float(top) - 0.03)
	return minf(maxf(h, floor_base + 1.9), soffit - 0.03)


static func eased(t: float) -> float:
	t = clampf(t, 0.0, 1.0)
	return t * t * t * (t * (t * 6.0 - 15.0) + 10.0)


## Distance at which a camera with `yaw`, `pitch`, `fov` and `aspect` frames the whole box within `ROOM`.
static func fit(box: Vector2, height: float, focus_y: float, yaw: float, pitch: float, fov: float, aspect: float, floor_base := 0.0) -> float:
	var b := Basis.from_euler(Vector3(-pitch, yaw, 0.0))
	var ty := tan(deg_to_rad(fov) * 0.5)
	var d := 0.0
	for i in 8:
		var p := Vector3(box.x if i & 1 else -box.x, (height if i & 2 else floor_base) - focus_y, box.y if i & 4 else -box.y)
		var q := b.transposed() * p
		d = maxf(d, q.z + maxf(absf(q.x) / (ty * maxf(aspect, 0.1) * ROOM.x), absf(q.y) / (ty * ROOM.y)))
	return d


## Continuous path from eye pose to cutaway orbit pose without leaps or backing through walls.
static func way(t: float, from: Vector3, look: Vector2, fov: float, focus: Vector3,
		yaw: float, pitch: float, distance: float, lift_height := 1.9) -> Dictionary:
	var e := eased(t)
	var rot := Vector3(lerpf(look.y, -pitch, smoothstep(0.0, 0.62, e)), lerp_angle(look.x, yaw, e), 0.0)
	var at := from.lerp(focus, smoothstep(0.02, 1.0, e)) + Vector3.UP * lift_height * sin(PI * pow(e, 0.42)) * (1.0 - e)
	var lens_now := lerpf(tan(deg_to_rad(fov) * 0.5), tan(deg_to_rad(FOV) * 0.5), e)
	return {
		"position": at + Basis.from_euler(rot).z * distance * pow(e, 2.2),
		"rotation": rot,
		"fov": rad_to_deg(atan(lens_now)) * 2.0,
	}


## Inject cutaway discard and architectural section-ink backface shading into any spatial shader.
static func sliced_code(code: String, gone := "", ink := true, own := "", clear := false, base_dir := "res://") -> String:
	var inc_re := RegEx.new()
	inc_re.compile(r'#include\s+"([^"]+)"')
	var resolved := code
	var matches := inc_re.search_all(code)
	for i in range(matches.size() - 1, -1, -1):
		var m := matches[i]
		var target := m.get_string(1)
		if target.begins_with("res://"): continue
		var full := base_dir.path_join(target).simplify_path()
		if not full.begins_with("res://"): full = "res://" + full.trim_prefix("/")
		resolved = resolved.substr(0, m.get_start()) + '#include "' + full + '"' + resolved.substr(m.get_end())

	if ink:
		var rm_re := RegEx.new()
		rm_re.compile(r"(?m)^(\s*render_mode\s+)([^;]+);")
		var rm := rm_re.search(resolved)
		if rm != null:
			var modes: Array = []
			for tok in rm.get_string(2).split(","):
				var t := tok.strip_edges()
				if t != "" and t != "cull_back" and t != "cull_front" and t != "cull_disabled":
					modes.append(t)
			modes.append("cull_disabled")
			resolved = resolved.substr(0, rm.get_start()) + rm.get_string(1) + ", ".join(modes) + ";" + resolved.substr(rm.get_end())
		else:
			var st_pos := resolved.find("shader_type spatial;")
			if st_pos >= 0:
				var after_st := st_pos + "shader_type spatial;".length()
				resolved = resolved.substr(0, after_st) + "\nrender_mode cull_disabled;" + resolved.substr(after_st)

	var sh_pos := resolved.find("shader_type spatial;")
	if sh_pos >= 0:
		var after_sh := sh_pos + "shader_type spatial;".length()
		resolved = resolved.substr(0, after_sh) + (HEAD % gone) + resolved.substr(after_sh)
	var frag_re := RegEx.new()
	frag_re.compile(r"void\s+fragment\s*\(\s*\)\s*\{")
	var fm := frag_re.search(resolved)
	if fm != null:
		resolved = resolved.substr(0, fm.get_end()) + GONE + resolved.substr(fm.get_end())
	var tail := (INK % own if ink else "") + ("\n\tALPHA = anka_tint.a * tex.a;\n" if clear else "")
	var end := resolved.rfind("}")
	if end >= 0:
		resolved = resolved.substr(0, end) + tail + resolved.substr(end)
	return resolved


func _hanging_glsl() -> String:
	var lines := ""
	for st in storeys:
		for box: AABB in st.hanging:
			if box.end.y < st.ceiling_y - 0.12 or box.position.y < st.floor_y + 0.85 or box.position.y > st.cut_y:
				continue
			var low: float = box.position.y - 0.02
			var hi: float = float(st.ceiling_y) - 0.004
			lines += "if (anka_cut_plane.w <= %f && p.y < mix(%f, %f, min(anka_cut_plane.z / 1.5, 1.0)) && p.y > %f" % [st.ceiling_y, low, hi, low]
			lines += " && p.x > %f && p.x < %f && p.z > %f && p.z < %f) return true;\n\t" % [box.position.x - 0.02, box.end.x + 0.02, box.position.z - 0.02, box.end.z + 0.02]
	return lines


func _slice_shader(shader: Shader, ink := true, own := "") -> Shader:
	var key := [shader, ink, own]
	if not sliced_cache.has(key):
		var sh := Shader.new()
		var base := shader.resource_path.get_base_dir() if not shader.resource_path.is_empty() else "res://"
		sh.code = sliced_code(shader.code, _hanging_glsl(), ink, own, false, base)
		sliced_cache[key] = sh
	return sliced_cache[key]


func _ensure_globals() -> void:
	if _globals_registered: return
	_globals_registered = true
	for pname in [GLOBAL_CUT, GLOBAL_INK]:
		RenderingServer.global_shader_parameter_add(pname, RenderingServer.GLOBAL_VAR_TYPE_VEC4, Vector4.ZERO)


func _make() -> void:
	_ready_made = true
	_ensure_globals()
	_table = MeshInstance3D.new()
	_table.name = "CutawayTable"
	var q := QuadMesh.new()
	q.size = Vector2.ONE
	_table.mesh = q
	_table.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	_table.gi_mode = GeometryInstance3D.GI_MODE_DISABLED
	_table.ignore_occlusion_culling = true
	_table.extra_cull_margin = 1000.0
	var paper_mat := ShaderMaterial.new()
	paper_mat.shader = Shader.new()
	paper_mat.shader.code = TABLE
	paper_mat.render_priority = -90
	_table.material_override = paper_mat
	_table.visible = false
	add_child(_table)
	_update_table_rooms()

	_floor_mark = MeshInstance3D.new()
	_floor_mark.name = "CutawayFloorMark"
	_floor_mark.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	_floor_mark.gi_mode = GeometryInstance3D.GI_MODE_DISABLED
	var wash := StandardMaterial3D.new()
	wash.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	wash.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	wash.disable_fog = true
	wash.albedo_color = Color(1.0, 0.72, 0.28, 0.0)
	wash.render_priority = 1
	_floor_mark.material_override = wash
	_floor_mark.visible = false
	add_child(_floor_mark)

	_wall_cap = MeshInstance3D.new()
	_wall_cap.name = "CutawayWallCap"
	_wall_cap.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	_wall_cap.gi_mode = GeometryInstance3D.GI_MODE_DISABLED
	var cap_mat := ShaderMaterial.new()
	cap_mat.shader = Shader.new()
	cap_mat.shader.code = CAP_SHADER
	_wall_cap.material_override = cap_mat
	_wall_cap.visible = false
	add_child(_wall_cap)
	_rebuild_wall_cap()

	if overhead_fill > 0.0:
		_fill_light = DirectionalLight3D.new()
		_fill_light.name = "CutawayFillLight"
		_fill_light.shadow_enabled = false
		_fill_light.light_indirect_energy = 0.0
		_fill_light.light_specular = 0.15
		_fill_light.light_color = overhead_fill_color
		_fill_light.light_energy = 0.0
		_fill_light.rotation_degrees = Vector3(-68.0, 28.0, 0.0)
		_fill_light.visible = false
		add_child(_fill_light)


func _update_table_rooms() -> void:
	if _table == null: return
	var rooms_v4 := PackedVector4Array()
	for st in storeys:
		for r in st.floors:
			if rooms_v4.size() >= 32: break
			rooms_v4.append(Vector4(r.min_x - 0.06, r.min_z - 0.06, r.max_x + 0.06, r.max_z + 0.06))
	var mat: ShaderMaterial = _table.material_override
	mat.set_shader_parameter("count", rooms_v4.size())
	mat.set_shader_parameter("rooms", rooms_v4)
	mat.set_shader_parameter("base_y", base_y)


func _rebuild_wall_cap() -> void:
	if _wall_cap == null or storeys.is_empty(): return
	if not cut_cap_walls:
		_wall_cap.mesh = null
		return
	var st: Dictionary = storeys[active_storey]
	var c: float = st.cut_y - 0.001
	var tool := SurfaceTool.new()
	tool.begin(Mesh.PRIMITIVE_TRIANGLES)
	var added := 0
	for box: AABB in st.walls:
		if box.position.y >= st.cut_y - 0.01 or box.end.y <= st.cut_y + 0.01:
			continue
		var x0 := box.position.x
		var x1 := box.end.x
		var z0 := box.position.z
		var z1 := box.end.z
		tool.add_vertex(Vector3(x0, c, z0))
		tool.add_vertex(Vector3(x1, c, z0))
		tool.add_vertex(Vector3(x1, c, z1))
		tool.add_vertex(Vector3(x0, c, z0))
		tool.add_vertex(Vector3(x1, c, z1))
		tool.add_vertex(Vector3(x0, c, z1))
		added += 1
	_wall_cap.mesh = tool.commit() if added > 0 else null


func set_palette(paper: Color, far_paper: Color, ink: Color, shade_strength := 0.42) -> void:
	paper_color = paper
	far_paper_color = far_paper
	ink_color = ink
	paper_shade = shade_strength
	if up: relight()


func set_storey(idx: int) -> void:
	if storeys.is_empty(): return
	var target := clampi(idx, 0, storeys.size() - 1)
	if target == active_storey: return
	active_storey = target
	_apply_storey_metrics(active_storey, false)
	if _ready_made: _rebuild_wall_cap()
	point_at(null)
	if up:
		_restore_hanging_visibility()
		apply()
	storey_changed.emit(active_storey)


func step_storey(delta: int) -> void:
	if storeys.size() <= 1: return
	set_storey(active_storey + delta)


func storey_for_height(y: float) -> int:
	if storeys.size() <= 1: return 0
	var best := 0
	var best_d := INF
	for i in storeys.size():
		var st: Dictionary = storeys[i]
		if y >= st.floor_y - 0.15 and y <= st.ceiling_y + 0.15:
			return i
		var d := absf(y - st.floor_y)
		if d < best_d:
			best_d = d
			best = i
	return best


func toggle() -> void:
	if rising: lower()
	else: lift()


func cancel_gesture() -> void:
	fingers.clear()
	_press_id = -2
	_press_spoiled = false
	point_at(null)


## Open the cutaway from the current camera pose. Safe to call while already lowering.
func lift(storey_idx := -1) -> void:
	if rising or camera == null or building == null: return
	if not up:
		eye = camera.global_transform
		var ang := eye.basis.get_euler()
		eye_look = Vector2(ang.y, ang.x)
		lens = camera.fov
		near = camera.near
		far_clip = camera.far
		var want_st := storey_idx if storey_idx >= 0 else storey_for_height(eye.origin.y - eye_height)
		active_storey = clampi(want_st, 0, maxi(storeys.size() - 1, 0))
		_apply_storey_metrics(active_storey, true)
	elif storey_idx >= 0:
		set_storey(storey_idx)
	cancel_gesture()
	rising = true
	pace = UP
	if not up:
		to_turn = TURN
		var view_size := _view_size()
		if view_size.y > view_size.x and half.x > half.y * 1.25:
			to_turn -= PI * 0.5
		to_tilt = REST
		to_zoom = 1.0
		to_pan = Vector2.ZERO
		turn = to_turn
		tilt = to_tilt
		zoom = to_zoom
		pan = to_pan
		_open()
	if reduced_motion:
		share = 1.0
	apply()
	opened.emit()


## Close smoothly back to eye level (or immediately if `reduced_motion`).
func lower(seconds := DOWN) -> void:
	if not rising: return
	rising = false
	pace = maxf(seconds, 0.05)
	cancel_gesture()
	if reduced_motion:
		cut_short()


## Close immediately and restore camera, lights, shadows and materials bit-for-bit.
func cut_short() -> void:
	if not up: return
	cancel_gesture()
	rising = false
	_shut()


func _exit_tree() -> void:
	cut_short()


## Restore the camera to eye level temporarily so caller code can move the player, then call `land()`.
func stand() -> void:
	if not up or not is_instance_valid(camera) or not camera.is_inside_tree(): return
	camera.global_transform = eye
	camera.fov = lens
	camera.near = near
	camera.far = far_clip


## Capture a moved player eye pose and smoothly descend into it.
func land() -> void:
	if not up or camera == null: return
	eye = camera.global_transform
	var ang := eye.basis.get_euler()
	eye_look = Vector2(ang.y, ang.x)
	lens = camera.fov
	if rising:
		lower()
	if up:
		apply()


## Advance transition, orbit damping, keyboard/gamepad controls and hover wash.
## Returns true while cutaway owns the camera; returns false immediately (zero work) while closed.
func step(dt: float) -> bool:
	if not up: return false
	var step_dt := minf(maxf(dt, 0.0), 0.05)
	if rising and keys != null and step_dt > 0.0:
		_step_keys(step_dt)
	share = move_toward(share, 1.0 if rising else 0.0, step_dt / maxf(pace, 0.01))
	if share <= 0.0 and not rising:
		_shut()
		return false
	var smooth := 1.0 if reduced_motion else 1.0 - exp(-step_dt * 11.0)
	turn = lerpf(turn, to_turn, smooth)
	tilt = lerpf(tilt, to_tilt, smooth)
	zoom = lerpf(zoom, to_zoom, smooth)
	pan = pan.lerp(to_pan, smooth)
	_cur_cut = lerpf(_cur_cut, _target_cut, smooth)
	_cur_focus_y = lerpf(_cur_focus_y, _target_focus_y, smooth)
	apply()
	if rising and pointed != null:
		point_at(pointed)
	if _floor_mark != null:
		var wash: StandardMaterial3D = _floor_mark.material_override
		var goal := 0.0 if (room == "" or not rising) else 0.22
		if wash.albedo_color.a != goal:
			wash.albedo_color.a = move_toward(wash.albedo_color.a, goal, step_dt * 1.6)
	_emit_hover()
	return true


func _step_keys(dt: float) -> void:
	if keys.has_method("way"):
		var orb_id: String = actions.get("orbit", "")
		if not orb_id.is_empty():
			var ov: Vector2 = keys.way(orb_id, keys_state)
			if ov.length_squared() > 1e-6:
				to_turn -= ov.x * orbit_key_rate * dt
				to_tilt = clampf(to_tilt - ov.y * orbit_key_rate * 0.75 * dt, LOW, HIGH)
				point_at(null)
		var pan_id: String = actions.get("pan", "")
		if not pan_id.is_empty():
			var pv: Vector2 = keys.way(pan_id, keys_state)
			if pv.length_squared() > 1e-6:
				var right := Vector2(cos(turn), -sin(turn))
				var fwd := Vector2(-sin(turn), -cos(turn))
				to_pan += (right * pv.x + fwd * pv.y) * pan_key_rate * maxf(zoom, 0.25) * dt
				hold()
	if keys.has_method("held"):
		var zin: String = actions.get("zoom_in", "")
		var zout: String = actions.get("zoom_out", "")
		var center := _view_size() * 0.5
		if not zin.is_empty() and bool(keys.held(zin, keys_state)):
			zoom_by(exp(-zoom_key_rate * dt), center)
		if not zout.is_empty() and bool(keys.held(zout, keys_state)):
			zoom_by(exp(zoom_key_rate * dt), center)


func _view_size() -> Vector2:
	if camera != null and camera.get_viewport() != null:
		var r := camera.get_viewport().get_visible_rect().size
		if r.x > 0.0 and r.y > 0.0: return r
	return Vector2(1280.0, 720.0)


func aspect() -> float:
	var s := _view_size()
	return s.x / maxf(s.y, 1.0)


func farthest(yaw := turn, pitch := tilt) -> float:
	return fit(half, _cur_cut, _cur_focus_y, yaw, pitch, FOV, aspect(), floor_y)


func apply() -> void:
	if not up or camera == null: return
	var distance := farthest() * zoom
	var focus := Vector3(middle.x + pan.x, _cur_focus_y, middle.y + pan.y)
	var lift_h := maxf(1.9, (_cur_cut - eye.origin.y) + 1.1)
	var now := way(share, eye.origin, eye_look, lens, focus, turn, tilt, distance, lift_h)
	camera.global_position = now.position
	camera.global_rotation = now.rotation
	camera.fov = now.fov
	var e := eased(share)
	camera.near = lerpf(near, maxf(near, distance * 0.20), smoothstep(0.45, 1.0, e))
	var span := half.length() * 2.0 + 4.0
	var deep := camera.global_position.distance_to(focus)
	var want_far := maxf(far_clip, deep + span + 80.0)
	camera.far = lerpf(far_clip, want_far, smoothstep(0.0, 0.3, e))
	var reach := (span + 4.0) * smoothstep(0.02, 0.16, share)
	RenderingServer.global_shader_parameter_set(GLOBAL_CUT, Vector4(eye.origin.x, eye.origin.z, reach, _cur_cut))
	for item in _auto_hanging_nodes:
		var n: Node3D = item.node
		if not is_instance_valid(n): continue
		var d := Vector2(eye.origin.x, eye.origin.z).distance_to(item.center)
		var should_hide: bool = item.storey >= active_storey and d < reach
		if should_hide and n.visible:
			hidden_hanging.append([n, true])
			n.visible = false
		elif not should_hide:
			for k in range(hidden_hanging.size() - 1, -1, -1):
				if hidden_hanging[k][0] == n:
					n.visible = hidden_hanging[k][1]
					hidden_hanging.remove_at(k)
					break
	for c in curtains:
		var node: Node3D = c.node if c is Dictionary else c[0]
		var ch: float = float(c.height) if c is Dictionary else float(c[1].height)
		if is_instance_valid(node) and ch > 0.01:
			var orig_sy: float = _before.curtain_scales.get(node, 1.0)
			var target_sy := minf(orig_sy, orig_sy * clampf((_cur_cut - floor_y) / ch, 0.05, 1.0))
			node.scale.y = lerpf(orig_sy, target_sy, smoothstep(0.08, 0.30, share))
	var covered := smoothstep(0.06, 0.30, share)
	if _table != null:
		(_table.material_override as ShaderMaterial).set_shader_parameter("share", covered)
		var away := clampf(camera.far * 0.72, deep + span * 0.8 + 10.0, 700.0)
		var high := 2.2 * away * tan(deg_to_rad(camera.fov) * 0.5)
		_table.global_transform = camera.global_transform * Transform3D(Basis.from_scale(Vector3(high * maxf(aspect(), 1.0), high, 1.0)), Vector3(0.0, 0.0, -away))
	if _wall_cap != null:
		_wall_cap.visible = cut_cap_walls and _wall_cap.mesh != null and reach > 0.05 and absf(_cur_cut - _target_cut) < 0.02
	for entry in _before.outside:
		var n: Node3D = entry[0]
		if is_instance_valid(n): n.visible = entry[1] and covered < 1.0
	if environment != null:
		environment.fog_density = _before.fog * (1.0 - e)
	if sun != null:
		sun.directional_shadow_max_distance = lerpf(_before.shadow_far, deep + span * 0.5, smoothstep(0.0, 0.3, e))
		sun.directional_shadow_split_1 = lerpf(_before.shadow_split, clampf((deep - span * 0.5) / maxf(deep + span * 0.5, 0.01), 0.1, 0.8), smoothstep(0.0, 0.3, e))
	if _fill_light != null:
		var compat_scale := 0.72 if RenderingServer.get_current_rendering_method() == "gl_compatibility" else 1.0
		var fill_e := overhead_fill * compat_scale * smoothstep(0.10, 0.85, e)
		_fill_light.light_energy = fill_e
		_fill_light.visible = fill_e > 0.0005


func _is_wall_material(node: MeshInstance3D, surface_idx: int, mat: Material) -> bool:
	if wall_predicate.is_valid():
		return bool(wall_predicate.call(node, surface_idx, mat))
	var rname := mat.resource_name.to_lower()
	for pref in WALL_PREFIXES:
		if rname == pref or rname.begins_with(pref + ".") or rname.begins_with(pref + "_"):
			return true
	var nname := String(node.name).to_lower()
	for pref in ["wall", "roof", "ceiling", "gable", "slab", "exterior"]:
		if nname.contains(pref):
			return true
	var box := _world_aabb(node)
	return box.size.y >= (cut - floor_y) * 0.85 and box.end.y > cut + 0.05


func _is_transparent_material(node: MeshInstance3D, surface_idx: int, mat: Material) -> bool:
	if transparent_predicate.is_valid():
		return bool(transparent_predicate.call(node, surface_idx, mat))
	if mat is BaseMaterial3D:
		return mat.transparency != BaseMaterial3D.TRANSPARENCY_DISABLED
	var rname := mat.resource_name.to_lower()
	return rname == "glass" or rname == "glazing" or rname == "mirror" or rname.begins_with("glass.")


func _open() -> void:
	if not _ready_made: _make()
	up = true
	share = 0.0
	_before = {
		"fog": environment.fog_density if environment != null else 0.0,
		"shadow_far": sun.directional_shadow_max_distance if sun != null else 100.0,
		"shadow_split": sun.directional_shadow_split_1 if sun != null else 0.3,
		"outside": [],
		"curtain_scales": {},
	}
	for n in outside:
		if is_instance_valid(n):
			_before.outside.append([n, n.visible])
	for c in curtains:
		var node: Node3D = c.node if c is Dictionary else c[0]
		if is_instance_valid(node):
			_before.curtain_scales[node] = node.scale.y

	var swapped_set := {}
	var lowest_cut := cut
	for st in storeys:
		lowest_cut = minf(lowest_cut, st.cut_y)

	for n: MeshInstance3D in building.find_children("*", "MeshInstance3D", true, false):
		if n.mesh == null or n in outside: continue
		if n.cast_shadow == GeometryInstance3D.SHADOW_CASTING_SETTING_SHADOWS_ONLY: continue
		if _world_aabb(n).end.y < lowest_cut - 0.01: continue
		if n.material_override != null:
			var mo := n.material_override
			if mo is ShaderMaterial:
				_swap_shader_material(mo, n, -1, swapped_set)
			elif mo is BaseMaterial3D:
				opened_mat_overrides.append([n, mo])
				n.material_override = _stand_in(mo, _is_wall_material(n, -1, mo), _is_transparent_material(n, -1, mo))
			continue
		for i in n.mesh.get_surface_count():
			var m := n.get_active_material(i)
			if m == null: continue
			if m is ShaderMaterial:
				_swap_shader_material(m, n, i, swapped_set)
			elif m is BaseMaterial3D:
				opened_overrides.append([n, i, n.get_surface_override_material(i)])
				n.set_surface_override_material(i, _stand_in(m, _is_wall_material(n, i, m), _is_transparent_material(n, i, m)))

	_table.visible = true
	_floor_mark.visible = true
	_rebuild_wall_cap()
	if on_refine.is_valid(): on_refine.call(refine_scale)
	relight()


func _swap_shader_material(m: ShaderMaterial, n: MeshInstance3D, surf: int, swapped_set: Dictionary) -> void:
	if m.shader == null or swapped_set.has(m): return
	swapped_set[m] = true
	var is_trans := _is_transparent_material(n, surf, m)
	var is_wall := _is_wall_material(n, surf, m)
	var own: String = str(custom_shader_own.get(m.shader, ""))
	var prev_shader := m.shader
	var prev_wall: Variant = m.get_shader_parameter("anka_cut_wall")
	swapped_shaders.append([m, prev_shader, prev_wall])
	m.shader = _slice_shader(prev_shader, not is_trans, own)
	if not is_trans:
		m.set_shader_parameter("anka_cut_wall", 1.0 if is_wall else 0.0)


func _stand_in(m: BaseMaterial3D, is_wall: bool, is_clear: bool) -> ShaderMaterial:
	for pair in plain_materials:
		if pair[1] == m and bool(pair[2]) == is_wall and bool(pair[3]) == is_clear:
			return pair[0]
	var key := ["plain", is_clear]
	if not sliced_cache.has(key):
		var sh := Shader.new()
		sh.code = sliced_code(PLAIN, _hanging_glsl(), not is_clear, OWN_PLAIN if not is_clear else "", is_clear)
		sliced_cache[key] = sh
	var s := ShaderMaterial.new()
	s.shader = sliced_cache[key]
	s.render_priority = m.render_priority
	s.set_shader_parameter("anka_cut_wall", 1.0 if is_wall else 0.0)
	_sync_stand_in(s, m)
	plain_materials.append([s, m, is_wall, is_clear])
	return s


static func _channel_vec(ch: int) -> Vector4:
	match ch:
		BaseMaterial3D.TEXTURE_CHANNEL_GREEN: return Vector4(0.0, 1.0, 0.0, 0.0)
		BaseMaterial3D.TEXTURE_CHANNEL_BLUE: return Vector4(0.0, 0.0, 1.0, 0.0)
		BaseMaterial3D.TEXTURE_CHANNEL_ALPHA: return Vector4(0.0, 0.0, 0.0, 1.0)
		_: return Vector4(1.0, 0.0, 0.0, 0.0)


func _sync_stand_in(s: ShaderMaterial, m: BaseMaterial3D) -> void:
	s.set_shader_parameter("anka_tint", m.albedo_color)
	if m.albedo_texture != null:
		s.set_shader_parameter("anka_albedo_map", m.albedo_texture)
	else:
		s.set_shader_parameter("anka_albedo_map", null)
	if m.normal_enabled and m.normal_texture != null:
		s.set_shader_parameter("anka_normal_map", m.normal_texture)
		s.set_shader_parameter("anka_use_normal", 1.0)
		s.set_shader_parameter("anka_normal_scale", m.normal_scale)
	else:
		s.set_shader_parameter("anka_use_normal", 0.0)
	if m.roughness_texture != null:
		s.set_shader_parameter("anka_rough_map", m.roughness_texture)
		s.set_shader_parameter("anka_rough_ch", _channel_vec(m.roughness_texture_channel))
		s.set_shader_parameter("anka_use_rough", 1.0)
	else:
		s.set_shader_parameter("anka_use_rough", 0.0)
	if m.ao_enabled and m.ao_texture != null:
		s.set_shader_parameter("anka_ao_map", m.ao_texture)
		s.set_shader_parameter("anka_ao_ch", _channel_vec(m.ao_texture_channel))
		s.set_shader_parameter("anka_use_ao", 1.0)
		s.set_shader_parameter("anka_ao_strength", m.ao_light_affect if m.ao_light_affect > 0.0 else 1.0)
	else:
		s.set_shader_parameter("anka_use_ao", 0.0)
	s.set_shader_parameter("anka_rough", m.roughness)
	s.set_shader_parameter("anka_metal", m.metallic)
	var glow := (m.emission * m.emission_energy_multiplier) if m.emission_enabled else Color.BLACK
	s.set_shader_parameter("anka_glow", Vector3(glow.r, glow.g, glow.b))
	# A screen or a lit sign glows with a picture.
	var shown := m.emission_enabled and m.emission_texture != null
	var times := shown and m.emission_operator == BaseMaterial3D.EMISSION_OP_MULTIPLY
	s.set_shader_parameter("anka_glow_map", m.emission_texture if shown else null)
	s.set_shader_parameter("anka_glow_times", 1.0 if times else 0.0)
	s.set_shader_parameter("anka_glow_add", m.emission_energy_multiplier if shown and not times else 0.0)
	s.set_shader_parameter("anka_uv_scale", Vector2(m.uv1_scale.x, m.uv1_scale.y))
	s.set_shader_parameter("anka_uv_offset", Vector2(m.uv1_offset.x, m.uv1_offset.y))
	s.set_shader_parameter("anka_use_vcol", 1.0 if m.vertex_color_use_as_albedo else 0.0)
	s.set_shader_parameter("anka_unshaded", 1.0 if m.shading_mode == BaseMaterial3D.SHADING_MODE_UNSHADED else 0.0)


func _restore_hanging_visibility() -> void:
	for entry in hidden_hanging:
		if is_instance_valid(entry[0]): entry[0].visible = entry[1]
	hidden_hanging.clear()


func _shut() -> void:
	stand()
	up = false
	share = 0.0
	for entry in swapped_shaders:
		if is_instance_valid(entry[0]):
			entry[0].shader = entry[1]
			entry[0].set_shader_parameter("anka_cut_wall", entry[2])
	swapped_shaders.clear()
	for entry in opened_overrides:
		if is_instance_valid(entry[0]):
			entry[0].set_surface_override_material(entry[1], entry[2])
	opened_overrides.clear()
	for entry in opened_mat_overrides:
		if is_instance_valid(entry[0]):
			entry[0].material_override = entry[1]
	opened_mat_overrides.clear()
	_restore_hanging_visibility()
	for c in curtains:
		var node: Node3D = c.node if c is Dictionary else c[0]
		if is_instance_valid(node) and _before.has("curtain_scales"):
			node.scale.y = _before.curtain_scales.get(node, 1.0)
	for entry in _before.get("outside", []):
		if is_instance_valid(entry[0]): entry[0].visible = entry[1]
	if _table != null: _table.visible = false
	if _floor_mark != null: _floor_mark.visible = false
	if _wall_cap != null: _wall_cap.visible = false
	if _fill_light != null:
		_fill_light.light_energy = 0.0
		_fill_light.visible = false
	room = ""
	_emit_hover()
	if on_refine.is_valid(): on_refine.call(1.0)
	if environment != null and _before.has("fog"):
		environment.fog_density = _before.fog
	if is_instance_valid(sun) and _before.has("shadow_far"):
		sun.directional_shadow_max_distance = _before.shadow_far
		sun.directional_shadow_split_1 = _before.shadow_split
	closed.emit()


## Refresh paper, ink and stand-in material parameters after time-of-day or exposure changes.
func relight() -> void:
	if not up or not _ready_made: return
	for pair in plain_materials:
		if is_instance_valid(pair[0]) and is_instance_valid(pair[1]):
			_sync_stand_in(pair[0], pair[1])
	var exp_scale := 1.0 / maxf(environment.tonemap_exposure, 0.1) if environment != null else 1.0
	var p := paper_color * exp_scale
	var fp := far_paper_color * exp_scale
	var ik := ink_color * exp_scale
	var m: ShaderMaterial = _table.material_override
	m.set_shader_parameter("paper", Vector3(p.r, p.g, p.b))
	m.set_shader_parameter("far_paper", Vector3(fp.r, fp.g, fp.b))
	m.set_shader_parameter("shade", paper_shade)
	RenderingServer.global_shader_parameter_set(GLOBAL_INK, Vector4(ik.r, ik.g, ik.b, 1.0))


# ---------- input (mouse, touch, keyboard, gamepad via duck-typed interface/keys.gd) ----------

func handle_input(event: InputEvent) -> bool:
	if keys != null and keys.has_method("pressed"):
		var hit: String = str(keys.pressed(event, keys_state))
		if not hit.is_empty():
			if hit == actions.get("toggle", ""):
				toggle()
				return true
			if rising:
				if hit == actions.get("close", ""):
					lower()
					return true
				if hit == actions.get("select", ""):
					if not room.is_empty():
						descend_to_room(room)
						return true
					var ids := _storey_room_ids()
					if not ids.is_empty():
						descend_to_room(ids[0])
						return true
					return false
				if hit == actions.get("next_room", ""):
					_cycle_room(1)
					return true
				if hit == actions.get("prev_room", ""):
					_cycle_room(-1)
					return true
				if hit == actions.get("storey_up", ""):
					step_storey(1)
					return true
				if hit == actions.get("storey_down", ""):
					step_storey(-1)
					return true
	if not rising: return false
	var size := _view_size()
	if event is InputEventKey:
		if event.pressed and not event.echo and event.keycode == KEY_ESCAPE and keys == null:
			lower()
			return true
		return false
	if event is InputEventMouseButton:
		var mb: InputEventMouseButton = event
		if mb.pressed:
			if mb.button_index == MOUSE_BUTTON_WHEEL_UP:
				zoom_by(pow(0.9, maxf(mb.factor, 0.2)), mb.position)
				return true
			if mb.button_index == MOUSE_BUTTON_WHEEL_DOWN:
				zoom_by(pow(1.0 / 0.9, maxf(mb.factor, 0.2)), mb.position)
				return true
			if mb.button_index == MOUSE_BUTTON_LEFT:
				_press_pos = mb.position
				_press_id = -1
				_press_spoiled = false
				return true
		elif mb.button_index == MOUSE_BUTTON_LEFT and _press_id == -1:
			_press_id = -2
			if not _press_spoiled and _press_pos.distance_to(mb.position) < 10.0:
				tap(mb.position)
			return true
		return false
	if event is InputEventMagnifyGesture:
		zoom_by(1.0 / maxf(event.factor, 0.2), event.position)
		return true
	if event is InputEventPanGesture:
		zoom_by(exp(event.delta.y * 0.04), event.position)
		return true
	if event is InputEventMouseMotion and fingers.is_empty():
		var mm: InputEventMouseMotion = event
		if mm.button_mask & (MOUSE_BUTTON_MASK_LEFT | MOUSE_BUTTON_MASK_RIGHT):
			if _press_id == -1 and _press_pos.distance_to(mm.position) >= 10.0:
				_press_spoiled = true
			orbit(mm.relative, size)
		else:
			pointed = mm.position
		return true
	if event is InputEventScreenTouch:
		var st: InputEventScreenTouch = event
		if st.pressed:
			if not fingers.is_empty(): _press_spoiled = true
			else:
				_press_pos = st.position
				_press_id = st.index
				_press_spoiled = false
			fingers[st.index] = st.position
			pointed = st.position if fingers.size() == 1 else null
		else:
			var was_tap := (not st.canceled and _press_id == st.index and not _press_spoiled and fingers.size() == 1 and _press_pos.distance_to(st.position) < 12.0)
			fingers.erase(st.index)
			if _press_id == st.index: _press_id = -2
			if was_tap: tap(st.position)
		if fingers.size() != 1: point_at(null)
		return true
	if event is InputEventScreenDrag and fingers.has(event.index):
		var sd: InputEventScreenDrag = event
		if _press_id == sd.index and _press_pos.distance_to(sd.position) >= 12.0:
			_press_spoiled = true
		if fingers.size() == 1:
			orbit(sd.relative, size)
		elif fingers.size() == 2:
			var other: Vector2 = fingers.values()[1 - fingers.keys().find(sd.index)]
			var was: Vector2 = fingers[sd.index]
			var center := (sd.position + other) * 0.5
			zoom_by(clampf(was.distance_to(other) / maxf(sd.position.distance_to(other), 1.0), 0.5, 2.0), center)
			slide(ground((was + other) * 0.5, floor_y), ground(center, floor_y))
		fingers[sd.index] = sd.position
		return true
	return false


func orbit(by: Vector2, size := Vector2.ZERO) -> void:
	var sz := size if (size.x > 0.0 and size.y > 0.0) else _view_size()
	var unit := 3.1 / maxf(1.0, minf(sz.x, sz.y))
	to_turn -= by.x * unit
	to_tilt = clampf(to_tilt + by.y * unit, LOW, HIGH)
	if by.length() > 1.0: point_at(null)


func closest() -> float:
	return minf(1.0, NARROWEST / maxf(2.0 * tan(deg_to_rad(FOV) * 0.5) * farthest(to_turn, to_tilt), 0.01))


func zoom_by(by: float, pixel: Vector2) -> void:
	var was := to_zoom
	to_zoom = clampf(to_zoom * by, closest(), 1.0)
	var q: Variant = ground(pixel, floor_y)
	if q != null and was > 1e-6:
		to_pan += (Vector2(q.x, q.z) - middle - to_pan) * (1.0 - to_zoom / was)
	hold()


func slide(from: Variant, to: Variant) -> void:
	if from == null or to == null: return
	to_pan += Vector2(from.x - to.x, from.z - to.z)
	hold()


func hold() -> void:
	var loose := half * clampf((1.0 - to_zoom) * 1.25, 0.0, 1.0)
	to_pan = to_pan.clamp(-loose, loose)


# ---------- rooms ----------

func _active_floors() -> Array:
	return [] if storeys.is_empty() else storeys[active_storey].floors


func _active_walls() -> Array:
	return [] if storeys.is_empty() else storeys[active_storey].walls


func _storey_room_ids() -> Array[String]:
	var ids: Array[String] = []
	for r in _active_floors():
		if not r.id.is_empty() and not ids.has(r.id):
			ids.append(r.id)
	return ids


func _cycle_room(delta: int) -> void:
	var ids := _storey_room_ids()
	if ids.is_empty(): return
	var idx := ids.find(room)
	var next_id := ids[posmod((idx + delta) if idx >= 0 else (0 if delta >= 0 else ids.size() - 1), ids.size())]
	_select_highlight(next_id)
	pointed = null
	_emit_hover()


func room_id_at(p: Vector3) -> String:
	if room_at.is_valid():
		return str(room_at.call(p))
	for r in _active_floors():
		if p.x >= r.min_x and p.x <= r.max_x and p.z >= r.min_z and p.z <= r.max_z:
			return r.id
	return ""


func floor_height_at(p: Vector3) -> float:
	if floor_y_at.is_valid():
		return float(floor_y_at.call(p))
	for r in _active_floors():
		if p.x >= r.min_x and p.x <= r.max_x and p.z >= r.min_z and p.z <= r.max_z:
			return r.y
	return floor_y


func ground(pixel: Vector2, y := 0.0) -> Variant:
	if camera == null: return null
	var from := camera.project_ray_origin(pixel)
	var along := camera.project_ray_normal(pixel)
	return null if along.y > -0.01 else from + along * ((y - from.y) / along.y)


## Floor point intended by a screen pixel: walls below `cut` resolve to the room in front of them.
func meant(pixel: Vector2) -> Variant:
	var q: Variant = ground(pixel, floor_y)
	var top: Variant = ground(pixel, cut)
	if q == null or top == null: return null
	var span_y := maxf(cut - floor_y, 0.01)
	var floor_hit: Variant = null
	for r in _active_floors():
		var p: Vector3 = q if is_equal_approx(r.y, floor_y) else q + (top - q) * ((r.y - floor_y) / span_y)
		if p.x < r.min_x or p.x > r.max_x or p.z < r.min_z or p.z > r.max_z: continue
		if floor_hit == null or p.y > floor_hit.y: floor_hit = p
	if floor_hit != null: q = floor_hit
	var hit: Variant = null
	for box: AABB in _active_walls():
		var low := box
		if low.position.y >= cut: continue
		low.size.y = minf(low.size.y, cut - low.position.y)
		var p: Variant = low.intersects_segment(top, q)
		if p != null and (hit == null or p.distance_squared_to(top) < hit.distance_squared_to(top)):
			hit = p
	if hit == null: return floor_hit
	var hit_v: Vector3 = hit
	var back := (camera.global_position - hit_v).slide(Vector3.UP).normalized()
	return Vector3(hit_v.x, floor_y, hit_v.z) + back * 0.3


func point_at(pixel: Variant) -> void:
	pointed = pixel
	var q: Variant = null if pixel == null else meant(pixel)
	var id := "" if (q == null or share < 0.9) else room_id_at(q)
	_select_highlight(id)


func _select_highlight(id: String) -> void:
	if id == room: return
	room = id
	if _floor_mark == null or id == "": return
	var tool := SurfaceTool.new()
	tool.begin(Mesh.PRIMITIVE_TRIANGLES)
	for r in _active_floors():
		if r.id != id: continue
		for k in [[0, 0], [1, 0], [1, 1], [0, 0], [1, 1], [0, 1]]:
			tool.add_vertex(Vector3([r.min_x, r.max_x][k[0]], r.y + 0.014, [r.min_z, r.max_z][k[1]]))
	_floor_mark.mesh = tool.commit()


func _emit_hover() -> void:
	var at := Vector3.INF
	var id := room if (up and rising) else ""
	var display_name := ""
	if id != "":
		var best: Variant = null
		for r in _active_floors():
			if r.id == id and (best == null or (r.max_x - r.min_x) * (r.max_z - r.min_z) > (best.max_x - best.min_x) * (best.max_z - best.min_z)):
				best = r
		if best != null:
			display_name = best.name
			var spot := camera.unproject_position(Vector3((best.min_x + best.max_x) * 0.5, best.y, (best.min_z + best.max_z) * 0.5))
			at = Vector3(spot.x, spot.y, float(hash(id)))
	if at == _told or (at != Vector3.INF and _told != Vector3.INF and is_equal_approx(at.z, _told.z) and at.distance_to(_told) < 0.4):
		return
	_told = at
	var size := _view_size()
	var uv := Vector2(at.x / maxf(size.x, 1.0), at.y / maxf(size.y, 1.0)) if id != "" else Vector2.ZERO
	room_hovered.emit(id, uv, display_name)


func _blocked(p: Vector3) -> bool:
	if is_blocked.is_valid():
		return bool(is_blocked.call(p, body_radius))
	for box: AABB in _active_walls():
		if box.grow(body_radius).has_point(Vector3(p.x, floor_y + 1.0, p.z)):
			return true
	return false


## Tap on screen pixel to descend into that room at a clear standing point.
func tap(pixel: Vector2) -> bool:
	if not rising or share < 0.9: return false
	var q: Variant = meant(pixel)
	if q == null: return false
	var id := room_id_at(q)
	if id.is_empty(): return false
	return _descend_at(id, q)


## Descend into a named room on the active storey (used by keyboard/gamepad select or room list).
func descend_to_room(id: String) -> bool:
	if not rising or share < 0.9 or id.is_empty(): return false
	var best: Variant = null
	for r in _active_floors():
		if r.id == id and (best == null or (r.max_x - r.min_x) * (r.max_z - r.min_z) > (best.max_x - best.min_x) * (best.max_z - best.min_z)):
			best = r
	if best == null: return false
	var center := Vector3((best.min_x + best.max_x) * 0.5, best.y, (best.min_z + best.max_z) * 0.5)
	return _descend_at(id, center)


func _descend_at(id: String, q: Vector3) -> bool:
	var target := q
	if _blocked(target):
		if room_view.is_valid():
			var rv: Variant = room_view.call(id)
			if rv is Vector3 and not _blocked(rv):
				target = rv
		if _blocked(target):
			var free: Variant = free_spot(id, target)
			if free == null: return false
			target = free
	var fy := floor_height_at(target)
	var stand_pos := Vector3(target.x, fy + eye_height, target.z)
	var yaw := outlook(target)
	stand()
	camera.global_position = stand_pos
	camera.global_rotation = Vector3(-0.06, yaw, 0.0)
	room_selected.emit(id, stand_pos, yaw, active_storey)
	land()
	return true


func free_spot(id: String, near_to: Vector3) -> Variant:
	var best: Variant = null
	for r in _active_floors():
		if r.id != id: continue
		for x in range(1, 20):
			for z in range(1, 20):
				var p := Vector3(lerpf(r.min_x, r.max_x, x * 0.05), r.y, lerpf(r.min_z, r.max_z, z * 0.05))
				if (best == null or p.distance_squared_to(near_to) < best.distance_squared_to(near_to)) and room_id_at(p) == id and not _blocked(p):
					best = p
	return best


func outlook(at: Vector3) -> float:
	var from := Vector3(at.x, floor_y + 1.0, at.z)
	var id := room_id_at(at)
	var best := turn
	var score := -INF
	for i in 24:
		var yaw := turn + i * TAU / 24.0
		var ahead := -Vector3(sin(yaw), 0.0, cos(yaw))
		var clear := 0.0
		while clear < 4.0 and room_id_at(at + ahead * (clear + 0.25)) == id:
			clear += 0.25
		for box: AABB in _active_walls():
			var p: Variant = box.intersects_segment(from, from + ahead * 4.0)
			if p != null:
				clear = minf(clear, p.distance_to(from))
		var s := clear - absf(angle_difference(turn, yaw)) * 0.5
		if s > score:
			score = s
			best = yaw
	return best


## Deterministic still pose for captures and visual inspection (`t` in 0..1; `t <= 0` closes immediately).
func show_still(t: float, plan_view := false, storey_idx := -1) -> void:
	if t <= 0.0:
		cut_short()
		return
	if not up:
		lift(storey_idx)
	elif storey_idx >= 0:
		set_storey(storey_idx)
	rising = true
	share = clampf(t, 0.0, 1.0)
	_cur_cut = _target_cut
	_cur_focus_y = _target_focus_y
	tilt = HIGH if plan_view else REST
	to_tilt = tilt
	turn = 0.0 if plan_view else to_turn
	apply()


func _notification(what: int) -> void:
	if what == NOTIFICATION_WM_MOUSE_EXIT and rising:
		point_at(null)
	elif what == NOTIFICATION_APPLICATION_FOCUS_OUT and up:
		cancel_gesture()
