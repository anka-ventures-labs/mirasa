shader_type spatial;
render_mode depth_prepass_alpha;
// A drape that is tied back while it is open. Its shape and its parameters are those of
// atum/handling/drape.gdshader, which this replaces on such panels only. held() in
// foundation/kit/openings.py draws the same outline.
uniform sampler2D weave : source_color, filter_linear_mipmap, repeat_enable;
uniform vec4 tint : source_color;
uniform float extent; uniform float side; uniform float depth; uniform float height; uniform float draw; uniform float hem;
// Light from all round, for a renderer that has no bounce light of its own.
uniform vec3 around = vec3(0.);
uniform bool vertical; uniform bool sheer;
varying float up;
varying float loose;
float held(float y){
	if (y>.42) return .46+.54*pow((y-.42)/.58,.65);
	return .46+.29*smoothstep(0.,1.,(.42-y)/.26);
}
void vertex(){
	float y=clamp(VERTEX.y/height,0.,1.);
	float x=vertical?VERTEX.z:VERTEX.x;
	float tuck=exp(-pow(abs((y-.45)/.27),2.));
	float width=(sheer?.56:.42)*(1.-.14*tuck+.18*pow(1.-y,3.));
	float tie=held(y);
	float u=clamp(abs(x)/(width*tie),0.,1.);
	float amount=mix(hem,draw,smoothstep(0.,1.,y));
	float phase=u*41.+.94*y+.62*cos(13.*u)+.24*sin(7.*u+4.*y);
	up=y;
	loose=max(draw,hem);
	float spread=mix(width*tie,extent+.018,amount);
	float amp=(.039-.012*tuck)*(1.-.42*amount)*mix(.45+.55*tie,1.,amount);
	float sway=(1.-y)*(1.-y)*(.009*sin(TIME*1.4+5.*u)+.13*(draw-hem));
	float lateral=-side*u*spread;
	float z=depth*((sheer?.13:.235)+amp*sin(phase)+sway);
	VERTEX.x=vertical?z:lateral;
	VERTEX.z=vertical?lateral:z;
	VERTEX.y+=.014*(1.-y)*sin(phase)+.055*abs(draw-hem)*u;
	// Toward the room, whichever way the wall faces: ``depth`` is 1 or -1.
	vec3 n=normalize(vec3(side*amp*41.*cos(phase),.02,depth*spread));
	NORMAL=vertical?n.zyx:n;
	UV=vec2(u*3.,y*5.);
}
void fragment(){
	ALBEDO=tint.rgb*mix(vec3(1.),texture(weave,UV).rgb,sheer?.13:.64);
	EMISSION=ALBEDO*around;
	// The band that holds it.
	float band=(1.-smoothstep(.013,.016,abs(up-.42)))*(1.-smoothstep(0.,.15,loose));
	ALBEDO*=1.-.22*band;
	NORMAL=normalize(mix(NORMAL,VIEW,.7*band));
	ROUGHNESS=.91;
	ALPHA=sheer?.33:1.;
}
