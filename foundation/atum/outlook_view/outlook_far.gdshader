shader_type spatial;
render_mode unshaded, cull_disabled, shadows_disabled, fog_disabled, depth_draw_never;
// The skyline on a cylinder around the anchor. The sky is cut out of it, so whatever sky the player has shows behind the roofs.
uniform sampler2D atlas : source_color, filter_linear_mipmap, repeat_disable;
uniform vec3 grade = vec3(1.);
uniform vec3 haze = vec3(.8);
uniform float veil = 0.;
uniform float encoded = 0.;
uniform vec3 anchor = vec3(0.);
// Share of the eye's own movement that the skyline follows: 1 - radius / real distance.
uniform float follow = 0.;
varying vec3 ray;
void vertex(){
	ray = (MODEL_MATRIX*vec4(VERTEX,1.)).xyz-anchor;
	VERTEX += inverse(mat3(MODEL_MATRIX))*(INV_VIEW_MATRIX[3].xyz-anchor)*follow;
}
void fragment(){
	vec4 seen = texture(atlas,UV);
	// Compatibility hands colour textures over still encoded.
	vec3 c = encoded>.5 ? pow(seen.rgb,vec3(2.2)) : seen.rgb;
	c = mix(c*grade,haze,veil*smoothstep(-19.,1.,degrees(atan(ray.y,length(ray.xz)))));
	ALBEDO = encoded>.5 ? pow(max(c,vec3(0.)),vec3(.4545)) : c;
	ALPHA = seen.a;
}
