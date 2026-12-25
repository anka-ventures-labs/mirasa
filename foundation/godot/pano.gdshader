shader_type spatial;
render_mode unshaded, cull_disabled, shadows_disabled, fog_disabled, depth_draw_never;
// The far view on a cylinder around the eye that photographed it. See foundation/exterior/build.py.
uniform sampler2D atlas : source_color, filter_linear_mipmap, repeat_disable;
uniform vec3 grade = vec3(1.);
uniform vec3 haze = vec3(.8);
uniform float veil = 0.;
uniform float night = 0.;
uniform float encoded = 0.;
uniform vec3 anchor = vec3(0.);
uniform float follow = 0.;
uniform vec4 towers[6];
uniform float heading = 0.;
uniform vec4 portals[4];
uniform float side = 0.;
bool shut(vec3 eye, vec3 at){
	bool through = false;
	for (int i=0;i<4;i++) {
		vec4 d = portals[i];
		if (d.z>=d.w) continue;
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
	vec3 c = encoded>.5 ? pow(seen.rgb,vec3(2.2)) : seen.rgb;
	float elev = degrees(atan(ray.y,length(ray.xz)));
	c = mix(c*grade,haze,veil*smoothstep(-19.,1.,elev));
	if (night>0.) {
		float az = mod(degrees(atan(ray.x,-ray.z))-heading+180.,360.)-180.;
		float hits = 0.;
		for (int i=0;i<6;i++) {
			vec4 b = towers[i];
			if (az>b.x && az<b.z && elev>b.y && elev<b.w) hits += 1.;
		}
		if (hits>0.) {
			vec2 grid = vec2(az,elev)/vec2(.42,.36);
			vec2 cell = floor(grid);
			vec2 q = abs(fract(grid)-.5);
			float seed = fract(sin(dot(cell,vec2(17.19,78.233)))*4731.54);
			float pane = (1.-smoothstep(.13,.24,q.x))*(1.-smoothstep(.13,.24,q.y));
			c += vec3(1.,.66,.33)*step(.8,seed)*(.25+seed*.35)*pane*night*hits;
		}
	}
	ALBEDO = encoded>.5 ? pow(max(c,vec3(0.)),vec3(.4545)) : c;
	ALPHA = seen.a;
}
