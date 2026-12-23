shader_type spatial;
// A plain surface in baked light. A host with finishes of its own includes roomlight.gdshaderinc.
render_mode ambient_light_disabled;
#include "roomlight.gdshaderinc"
uniform vec4 tint : source_color = vec4(1.);
uniform sampler2D light_page : hint_default_black, filter_linear, repeat_disable;
uniform sampler2D tint_page : hint_default_white, filter_linear, repeat_disable;
uniform vec3 light_scale = vec3(1.);
uniform vec3 sky_light = vec3(1.);
uniform vec3 lamp_light = vec3(0.);

void fragment() {
	RoomLight baked = room_light(light_page, tint_page, UV2, light_scale);
	vec3 arriving = baked.tone*(baked.light.x*sky_light+baked.light.y*lamp_light)+baked.light.z*lamp_light;
	ALBEDO = vec3(0.);
	SPECULAR = 0.;
	ROUGHNESS = 1.;
	EMISSION = OUTPUT_IS_SRGB ? to_emission(to_linear(tint.rgb)*arriving) : tint.rgb*arriving;
}
