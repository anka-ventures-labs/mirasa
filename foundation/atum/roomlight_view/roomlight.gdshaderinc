// Reads the pages of tools/roomlight and hands linear light to either renderer.

struct RoomLight {
	vec3 light; // sky, lamps and downlight pools, each per unit of its source
	vec3 tone;  // colour of the bounced light, its largest channel is 1
	float near; // how open the nearest 35 cm are
};

// `light_page` holds the roots of the three lights over `light_scale`, and openness as alpha.
// Both are plain numbers: import them lossless, without mipmaps, and sample without repeat.
RoomLight room_light(sampler2D light_page, sampler2D tint_page, vec2 uv2, vec3 light_scale) {
	vec4 code = textureLod(light_page, uv2, 0.);
	return RoomLight(code.rgb*code.rgb*light_scale, textureLod(tint_page, uv2, 0.).rgb, code.a);
}

vec3 to_linear(vec3 c) {
	return mix(c/12.92, pow((max(c, vec3(0.))+.055)/1.055, vec3(2.4)), step(.04045, c));
}

vec3 to_srgb(vec3 c) {
	c = max(c, vec3(0.));
	return mix(c*12.92, 1.055*pow(c, vec3(1./2.4))-.055, step(.0031308, c));
}

// What EMISSION must hold for the Compatibility renderer to show linear light c. It turns
// EMISSION into linear light with a cubic that is up to 3.5 of 255 codes too dark in the
// shadows, and encodes the sum with a curve that reaches black early. Both are undone.
vec3 to_emission(vec3 c) {
	vec3 x = pow((to_srgb(c)+.055)/1.055, vec3(2.4));
	vec3 e = (sqrt(.00015682247+2.728684444*x)-.012522878)/1.364342222;
	for (int i = 0; i < 2; i++)
		e -= (e*(e*(e*.305306011+.682171111)+.012522878)-x)/(e*(e*.915918033+1.364342222)+.012522878);
	return e;
}
