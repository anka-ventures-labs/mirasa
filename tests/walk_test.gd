extends SceneTree
# Headless walkability & collision regression test for UnitFrame (mirrors Wanderlust's tests).
const UnitFrameScript = preload("res://unit_frame.gd")

func _initialize():
	var spec: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://data/unit.json"))
	var unit: UnitFrame = UnitFrameScript.new()
	unit.setup(spec, Transform3D.IDENTITY)

	# Verify every room viewpoint is walkable (not blocked) and resolves to the expected room
	var radius := 0.24
	for vp in unit.viewpoints:
		assert(unit.floor_at(vp.pos), "Viewpoint off floor: " + vp.id)
		assert(not unit.blocked(vp.pos, radius), "Viewpoint blocked: " + vp.id)

	# Verify continuous doorway paths between all 8 rooms
	var paths := [
		["Living -> Balcony", Vector3(0.0, 0.0, -3.1), Vector3(0.0, -0.02, -4.3)],
		["Living -> Kitchen", Vector3(0.0, 0.0, 2.2), Vector3(-1.2, 0.0, 3.4)],
		["Kitchen -> Loggia", Vector3(-3.8, 0.0, 3.45), Vector3(-5.0, -0.02, 3.45)],
		["Living -> Master Bedroom", Vector3(1.1, 0.0, -0.6), Vector3(2.4, 0.0, -0.6)],
		["Master Bedroom -> Master WC", Vector3(2.55, 0.0, -0.2), Vector3(2.55, -0.015, 0.9)],
		["Living -> Bedroom 2", Vector3(-1.2, 0.0, -0.45), Vector3(-2.6, 0.0, -0.45)],
		["Living -> Common WC", Vector3(-1.4, 0.0, 2.1), Vector3(-2.6, -0.015, 2.1)],
	]
	for p in paths:
		var label: String = p[0]
		var a: Vector3 = p[1]
		var b: Vector3 = p[2]
		for step in 12:
			var t := float(step) / 11.0
			var pos := a.lerp(b, t)
			assert(not unit.blocked(pos, radius), "Blocked along %s at t=%.2f (%s)" % [label, t, str(pos)])

	# Verify solid walls & furniture actually block walking
	assert(unit.blocked(Vector3(-1.52, 0.0, -2.10), radius), "Sofa collider missing")
	assert(unit.blocked(Vector3(0.0, 0.0, -5.05), radius), "Balcony railing must block walking off floor 16")
	assert(unit.blocked(Vector3(-2.35, 0.0, 4.35), radius), "Kitchen counter collider missing")

	# Verify interactive actions
	assert(unit.use("lights_entry") == "Lights OFF")
	assert(unit.use("lights_entry") == "Lights ON")
	assert(unit.use("curtains_living") == "Curtains closed")
	assert(unit.use("curtains_living") == "Curtains open")

	print("WALK_TEST_PASS rooms=%d viewpoints=%d paths=%d" % [unit.floors.size(), unit.viewpoints.size(), paths.size()])
	quit(0)
