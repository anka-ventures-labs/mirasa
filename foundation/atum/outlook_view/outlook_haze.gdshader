shader_type spatial;
render_mode unshaded, cull_disabled, shadows_disabled, fog_disabled, depth_draw_never;
// Below everything there is only haze, never a hole. It leaves no depth, so that the skyline shows before it.
uniform vec3 haze = vec3(.8);
uniform float encoded = 0.;
void fragment(){
	ALBEDO = encoded>.5 ? pow(haze,vec3(.4545)) : haze;
}
