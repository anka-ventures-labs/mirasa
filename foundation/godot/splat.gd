extends Node3D
var splat_loaded=false
var showing_splat=false
var splat_root=self
var structured_root: Node3D
var splat_node: Node3D


func _exit_tree():
	if is_instance_valid(splat_node) and not splat_node.is_inside_tree():
		splat_node.free()

func load_splat(splat_path: String, splat_cfg: Dictionary = {}) -> bool:
	if not FileAccess.file_exists(splat_path):
		return false
	if not ResourceLoader.exists("res://addons/gdgs/runtime/nodes/gaussian_splat_node.gd"):
		return false
	var decoded: Dictionary = {}
	if splat_path.ends_with(".compressed.ply"):
		var decoder = load("res://addons/gdgs/importers/decoders/compressed_ply_decoder.gd")
		decoded = decoder.decode(splat_path)
	elif splat_path.ends_with(".sog"):
		var decoder = load("res://addons/gdgs/importers/decoders/sog_decoder.gd")
		decoded = decoder.decode(splat_path)
	elif splat_path.ends_with(".ply"):
		var decoder = load("res://addons/gdgs/importers/decoders/standard_ply_decoder.gd")
		decoded = decoder.decode(splat_path)
	if not decoded.get("ok", false):
		push_warning("GDGS decode failed: " + str(decoded.get("message", decoded.get("error", ""))))
		return false

	# GaussianResourceBuilder re-centers points around their mean; compute that
	# centroid so we restore exact COLMAP camera alignment after the 180-deg Z flip.
	var canonical: Dictionary = decoded["canonical"]
	var positions: PackedVector3Array = canonical["positions"]
	var mean := Vector3.ZERO
	if positions.size() > 0:
		for p in positions:
			mean += p
		mean /= float(positions.size())

	var builder = load("res://addons/gdgs/importers/builders/gaussian_resource_builder.gd")
	var built: Dictionary = builder.build(canonical)
	if not built.get("ok", false):
		push_warning("GDGS build failed: " + str(built.get("message", "")))
		return false
	var g_res: Resource = built["resource"]

	var node_script = load("res://addons/gdgs/runtime/nodes/gaussian_splat_node.gd")
	splat_node = node_script.new()
	splat_node.name = "ApartmentSplat"
	splat_node.gaussian = g_res
	var rot: Array = splat_cfg.get("rotation_deg", [0.0, 0.0, 180.0])
	var sc: float = float(splat_cfg.get("scale", 1.0))
	var offset: Array = splat_cfg.get("position", [0.0, 0.0, 0.0])
	# Restore centroid in rotated (GDGS 180-deg Z) frame: (x, y, z) -> (-x, -y, z)
	splat_node.position = Vector3(float(offset[0]) - mean.x * sc, float(offset[1]) - mean.y * sc, float(offset[2]) + mean.z * sc)
	splat_node.rotation_degrees = Vector3(float(rot[0]), float(rot[1]), float(rot[2]))
	splat_node.scale = Vector3.ONE * sc
	splat_node.visible = true
	splat_loaded = true
	print("MIRASA_SPLAT_LOADED count=%d mean=%s" % [positions.size(), str(mean)])
	return true


func set_mode_splat(enabled: bool):
	if enabled and not splat_loaded:
		return
	showing_splat = enabled
	structured_root.visible = not enabled
	splat_root.visible = enabled
	if splat_node != null:
		if enabled:
			if splat_node.get_parent() == null:
				splat_root.add_child(splat_node)
			splat_node.visible = true
		else:
			if splat_node.get_parent() == splat_root:
				splat_root.remove_child(splat_node)
