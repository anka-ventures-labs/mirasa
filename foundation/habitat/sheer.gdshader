shader_type spatial;
render_mode depth_draw_never;
// A drawn sheer. Its shape and its parameters are those of atum/handling/drape.gdshader, which
// this replaces on the thin panels only: daylight comes through the cloth, and a fold seen along
// itself is looked through many times over, so the folds show white and the flats stay clear.
uniform sampler2D weave : source_color, filter_linear_mipmap, repeat_enable;
uniform vec4 tint : source_color;
uniform float extent; uniform float side; uniform float depth; uniform float height; uniform float draw; uniform float hem;
uniform vec3 around = vec3(0.);
uniform bool vertical; uniform bool sheer;
const float FOLDS=74.; // The drape has 41: thin cloth gathers finer.
void vertex(){
	float y=clamp(VERTEX.y/height,0.,1.);
	float x=vertical?VERTEX.z:VERTEX.x;
	float tuck=exp(-pow(abs((y-.45)/.27),2.));
	float width=(sheer?.56:.42)*(1.-.14*tuck+.18*pow(1.-y,3.));
	float u=clamp(abs(x)/width,0.,1.);
	float amount=mix(hem,draw,smoothstep(0.,1.,y));
	float phase=u*FOLDS+.94*y+.62*cos(13.*u)+.24*sin(7.*u+4.*y);
	float spread=mix(width,extent+.018,amount);
	float amp=(.039-.012*tuck)*(1.-.42*amount)*(1.-.6*smoothstep(.93,1.,y));
	float sway=(1.-y)*(1.-y)*(.009*sin(TIME*1.4+5.*u)+.13*(draw-hem));
	float lateral=-side*u*spread;
	float z=depth*((sheer?.13:.235)+amp*sin(phase)+sway);
	VERTEX.x=vertical?z:lateral;
	VERTEX.z=vertical?lateral:z;
	VERTEX.y+=.014*(1.-y)*sin(phase)+.055*abs(draw-hem)*u;
	// Toward the room, whichever way the wall faces: ``depth`` is 1 or -1.
	vec3 n=normalize(vec3(side*amp*FOLDS*cos(phase),.02,depth*spread));
	NORMAL=vertical?n.zyx:n;
	UV=vec2(u*3.,y*5.);
}
void fragment(){
	float layers=1./max(abs(dot(NORMAL,VIEW)),.12);
	ALBEDO=tint.rgb*mix(vec3(1.),texture(weave,UV).rgb,.13);
	EMISSION=ALBEDO*around;
	ROUGHNESS=.91;
	SPECULAR=.1;
	ALPHA=1.-pow(.68,layers);
}
