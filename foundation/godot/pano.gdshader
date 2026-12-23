shader_type spatial;
render_mode unshaded, cull_disabled, shadows_disabled, fog_disabled, depth_draw_never;
// The far view on a cylinder around the eye that photographed it. The sky is cut out, so
// the live sky of each period shows behind the roofs. See foundation/exterior/build.py.
uniform sampler2D atlas : source_color, filter_linear_mipmap, repeat_disable;
uniform vec3 grade = vec3(1.);
uniform vec3 haze = vec3(.8);
uniform float veil = 0.;
uniform float night = 0.;
uniform float encoded = 0.;
uniform vec3 anchor = vec3(0.);
// Share of the eye's own movement that the far view follows: 1 - radius / real distance.
uniform float follow = 0.;
// Buildings that may show lit windows: azimuth, elevation, azimuth, elevation in degrees.
uniform vec4 towers[6];
// The bearing those azimuths are counted from.
uniform float heading = 0.;
// Openings of other sides of the home: axis (0 x, 1 z), coordinate, from, to. A side's own
// planes show only through its first entry, and the front's through none of them.
uniform vec4 portals[4];
uniform float side = 0.;
bool shut(vec3 eye, vec3 at){
	bool through = false;
	for (int i=0;i<4;i++) {
		vec4 d = portals[i];
		vec2 a = d.x<.5 ? eye.xz : eye.zx;
		vec2 b = d.x<.5 ? at.xz : at.zx;
		float t = (d.y-a.x)/(abs(b.x-a.x)<1e-5 ? 1e-5 : b.x-a.x);
		float cross_at = mix(a.y,b.y,t);
		if (t>0. && t<1. && cross_at>d.z && cross_at<d.w) through = true;
	}
	return side>.5 ? !through : through;
}
varying vec3 ray;
varying vec3 spot;
void vertex(){
	ray = (MODEL_MATRIX*vec4(VERTEX,1.)).xyz-anchor;
	VERTEX += (INV_VIEW_MATRIX[3].xyz-anchor)*follow;
	spot = (MODEL_MATRIX*vec4(VERTEX,1.)).xyz;
}
void fragment(){
	if (shut(INV_VIEW_MATRIX[3].xyz,spot)) discard;
	vec4 seen = texture(atlas,UV);
	// Compatibility hands colour textures over still encoded.
	vec3 c = encoded>.5 ? pow(seen.rgb,vec3(2.2)) : seen.rgb;
	vec2 at = degrees(vec2(atan(ray.x,-ray.z),atan(ray.y,length(ray.xz))));
	c = mix(c*grade,haze,veil*smoothstep(-19.,1.,at.y));
	if (night>0.) {
		at.x = mod(at.x-heading+180.,360.)-180.;
		vec2 pitch = vec2(.42,.36);
		vec2 cell = floor(at/pitch);
		vec2 q = abs(fract(at/pitch)-.5);
		float seed = fract(sin(dot(cell,vec2(17.19,78.233)))*4731.54);
		float pane = (1.-smoothstep(.13,.24,q.x))*(1.-smoothstep(.13,.24,q.y));
		for (int i=0;i<6;i++) {
			vec4 b = towers[i];
			if (at.x>b.x && at.x<b.z && at.y>b.y && at.y<b.w)
				c += vec3(1.,.66,.33)*step(.8,seed)*(.25+seed*.35)*pane*night;
		}
	}
	ALBEDO = encoded>.5 ? pow(max(c,vec3(0.)),vec3(.4545)) : c;
	ALPHA = seen.a;
}
