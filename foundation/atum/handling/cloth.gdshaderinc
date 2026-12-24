// How a curtain hangs and draws, for drape.gdshader and sheer.gdshader. `outline()` in handling.gd has the same shape.
uniform sampler2D weave : source_color, filter_linear_mipmap, repeat_enable;
uniform vec4 tint : source_color;
uniform float extent; uniform float side; uniform float depth; uniform float height; uniform float draw; uniform float hem;
// Light from all round, for a renderer that has no bounce light of its own.
uniform vec3 around = vec3(0.);
uniform bool vertical; uniform bool sheer;
// Tied back to its side while it is open.
uniform bool tied = false;

// Share of its width that a tied drape keeps, from the floor at 0 to the rail at 1.
float held(float y){
	if (y>.42) return .46+.54*pow((y-.42)/.58,.65);
	return .46+.29*smoothstep(0.,1.,(.42-y)/.26);
}

// `at` goes in as a corner of the flat grid and comes out on the cloth. `calm` flattens the folds under the rail.
void hang(float folds, float calm, float time, inout vec3 at, out vec3 n, out vec2 uv){
	float y=clamp(at.y/height,0.,1.);
	float x=vertical?at.z:at.x;
	float tuck=exp(-pow(abs((y-.45)/.27),2.));
	float width=(sheer?.56:.42)*(1.-.14*tuck+.18*pow(1.-y,3.));
	float tie=tied?held(y):1.;
	width*=tie;
	float u=clamp(abs(x)/width,0.,1.);
	float amount=mix(hem,draw,smoothstep(0.,1.,y));
	float phase=u*folds+.94*y+.62*cos(13.*u)+.24*sin(7.*u+4.*y);
	float spread=mix(width,extent+.018,amount);
	float amp=(.039-.012*tuck)*(1.-.42*amount);
	if (tied) amp*=mix(.45+.55*tie,1.,amount);
	amp*=1.-calm*smoothstep(.93,1.,y);
	float sway=(1.-y)*(1.-y)*(.009*sin(time*1.4+5.*u)+.13*(draw-hem));
	float lateral=-side*u*spread;
	float z=depth*((sheer?.13:.235)+amp*sin(phase)+sway);
	at.x=vertical?z:lateral;
	at.z=vertical?lateral:z;
	at.y+=.014*(1.-y)*sin(phase)+.055*abs(draw-hem)*u;
	// Toward the room, whichever way the wall faces: ``depth`` is 1 or -1.
	n=normalize(vec3(side*amp*folds*cos(phase),.02,depth*spread));
	if (vertical) n=n.zyx;
	uv=vec2(u*3.,y*5.);
}
