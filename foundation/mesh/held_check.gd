extends SceneTree
# Look into every held vessel in the running player, after Godot's own GLB import.
#   godot --path <project> --script <this file> -- --held <out dir> <solids.json> [--mesh-only]
# --mesh-only skips the pick-up checks, for builds that predate the eased lift.
var failures := []

func _initialize():
	run.call_deferred()

func expect(ok, text):
	if not ok:
		failures.append(text)
		printerr("HELD_FAIL ",text)

func frames(n):
	for i in n: await process_frame

func until(condition):
	# Eased poses advance per frame, so wait for the pose and not for the clock.
	var limit=Time.get_ticks_msec()+20000
	while not condition.call() and Time.get_ticks_msec()<limit: await process_frame

func drag(from, to, pressed_only=false):
	var press=InputEventMouseButton.new()
	press.button_index=MOUSE_BUTTON_LEFT
	press.pressed=true
	press.position=from
	root.push_input(press,true)
	for i in 6:
		var move=InputEventMouseMotion.new()
		move.button_mask=MOUSE_BUTTON_MASK_LEFT
		move.position=from.lerp(to,(i+1)/6.)
		move.relative=(to-from)/6.
		root.push_input(move,true)
	if not pressed_only: drop(to)

func drop(at):
	var up=InputEventMouseButton.new()
	up.button_index=MOUSE_BUTTON_LEFT
	up.pressed=false
	up.position=at
	root.push_input(up,true)

func shot(path=""):
	await frames(3)
	await RenderingServer.frame_post_draw
	var img=root.get_texture().get_image()
	if path!="": img.save_png(path)
	return img

func stand(scene, item):
	# A free spot near the prop, with the prop at the centre of the view.
	var h=scene.habitat
	var target=h.point_for(item)
	for distance in [1.1,1.35,.95,1.6]:
		for i in 16:
			var eye=target+Vector3(sin(i*PI/8),0,cos(i*PI/8))*distance
			eye.y=1.57
			if scene.unit.blocked(eye,.184) or scene.unit.room_id_at(eye)=="":continue
			scene.camera.position=eye
			scene.camera.look_at(target)
			if h.pick(root.get_visible_rect().size*.5,true)!=item:continue
			scene.look=Vector2(scene.camera.rotation.y,scene.camera.rotation.x)
			return true
	return false

func magenta(scene, item, body, out):
	# Only this prop, on a flat magenta world. Any magenta inside the mouth is a hole.
	var env=scene.env
	var keep=[env.background_mode,env.background_color,env.reflected_light_source,env.fog_enabled,env.glow_enabled,env.tonemap_mode,env.adjustment_enabled]
	env.background_mode=Environment.BG_COLOR
	env.background_color=Color.MAGENTA
	env.background_energy_multiplier=1.
	env.reflected_light_source=Environment.REFLECTION_SOURCE_DISABLED
	env.fog_enabled=false
	env.glow_enabled=false
	env.adjustment_enabled=false
	env.tonemap_mode=Environment.TONE_MAPPER_LINEAR
	var shown=[]
	for n in scene.building.get_children():
		if n is VisualInstance3D and n!=item.mesh and n.visible:
			n.visible=false
			shown.append(n)
	scene.set_process(false)
	var rest=item.mesh.transform
	var cam=scene.camera
	var worst=0
	for degrees in [0,20,40,60]:
		var basis=Basis(cam.basis.x,deg_to_rad(degrees))
		var grip=cam.position-cam.basis.z*.54-cam.basis.y*.17+cam.basis.x*.13
		item.mesh.transform=Transform3D(basis,grip-basis*item.point)
		var img=await shot(out+"/magenta_%s_%d.png"%[body.label.replace(" ","_"),degrees])
		var at=item.mesh.transform
		var inside=0
		var holes=0
		for i in 48:
			for j in 160:
				var r=.86*sqrt((i+.5)/48.)
				var a=TAU*j/160.
				var p=scene.vec(body.mouth)+scene.vec(body.along)*r*cos(a)+scene.vec(body.across)*r*sin(a)
				var q=Vector2i(cam.unproject_position(at*p))
				if not Rect2i(Vector2i.ZERO,img.get_size()).has_point(q):continue
				var c=img.get_pixelv(q)
				inside+=1
				if c.r>.5 and c.b>.5 and c.g<.35:holes+=1
		expect(inside>4000,"%s: the mouth is off screen at %d degrees"%[body.label,degrees])
		worst=maxi(worst,holes)
		print("MAGENTA ",body.label," tilt ",degrees," samples ",inside," holes ",holes)
	expect(worst==0,"%s: background shows through the mouth"%body.label)
	item.mesh.transform=rest
	scene.set_process(true)
	for n in shown:n.visible=true
	env.background_mode=keep[0]
	env.background_color=keep[1]
	env.reflected_light_source=keep[2]
	env.fog_enabled=keep[3]
	env.glow_enabled=keep[4]
	env.tonemap_mode=keep[5]
	env.adjustment_enabled=keep[6]
	scene.set_time(1)

func handle(scene, item, name, out):
	var h=scene.habitat
	var cam=scene.camera
	var rest=item.mesh.transform
	var size=root.get_visible_rect().size
	h.use(item)
	await process_frame
	var first=item.mesh.transform*item.point
	expect(first.distance_to(rest*item.point)<.25,name+": jumped into the hand")
	await until(func(): return h.lift>=1.)
	expect(h.held==item,name+": not held")
	var view=cam.transform
	drag(Vector2(size.x*.5,size.y*.7),Vector2(size.x*.5,size.y*.98),true)
	await until(func(): return is_equal_approx(h.tilt,h.tilt_goal))
	var lean=rad_to_deg(item.mesh.transform.basis.y.angle_to(Vector3.UP))
	expect(lean>50. and lean<61.,"%s: tilted %.1f degrees, not 60"%[name,lean])
	expect(cam.transform.is_equal_approx(view),name+": inspecting turned the camera")
	# Turning about the grip keeps the prop in the hand.
	var grip=item.mesh.transform*item.point
	expect(grip.distance_to(cam.position)<.62,name+": left the hand while tilting")
	await shot(out+"/held_%s.png"%name)
	drop(Vector2(size.x*.5,size.y*.98))
	await until(func(): return h.tilt==0.)
	await process_frame
	expect(item.mesh.transform.basis.y.angle_to(Vector3.UP)<.01,name+": did not return upright")
	print("HELD ",name," tilt %.1f"%lean," grip distance %.3f"%grip.distance_to(cam.position))
	# Face away from every surface, so the action is a put back rather than a place.
	scene.look.y=1.2
	await until(func(): return h.placement==null and h.snap==0.)
	h.use(null)
	expect(h.held==null,name+": still held")
	await until(func(): return h.settling.is_empty())
	expect(item.mesh.transform==rest,name+": rest pose changed after put back")
	# Cancel halfway up, as a room jump does.
	h.use(item)
	await until(func(): return h.lift>.2)
	h.leave()
	expect(item.mesh.transform==rest,name+": rest pose changed after cancel")

func run():
	var args=OS.get_cmdline_user_args()
	var out=args[args.find("--held")+1]
	var solids=JSON.parse_string(FileAccess.get_file_as_string(args[args.find("--held")+2]))
	DirAccess.make_dir_recursive_absolute(out)
	var scene=load("res://main.tscn").instantiate()
	root.add_child(scene)
	await frames(30)
	scene.habitat.focus.modulate.a=0.
	for item in scene.habitat.items:
		if item.kind!="move":continue
		var name="prop"
		var vessel=null
		for body in solids.bodies:
			if body.node!=item.node:continue
			name=body.label
			if body.kind=="vessel":
				vessel=body
				break
		if not stand(scene,item):
			expect(false,name+": no free spot to pick it up from")
			continue
		await frames(4)
		if vessel!=null: await magenta(scene,item,vessel,out)
		if "--mesh-only" in args:
			if vessel!=null:
				scene.habitat.use(item)
				await create_timer(.4).timeout
				await shot(out+"/held_%s.png"%name.replace(" ","_"))
				scene.habitat.leave()
		else: await handle(scene,item,name.replace(" ","_"),out)
	print("HELD_PASS" if failures.is_empty() else "HELD_FAILED %d"%failures.size())
	scene.queue_free()
	await frames(5)
	quit(0 if failures.is_empty() else 1)
