shader_type spatial;
render_mode unshaded, cull_disabled, shadows_disabled, fog_disabled;
// The near planes of the view: flanking walls and the ground, at their real distance, so
// they part from the skyline as the eye moves. Alpha marks windows that glow at night.
uniform sampler2D atlas : source_color, filter_linear_mipmap_anisotropic, repeat_disable;
uniform vec3 grade = vec3(1.);
uniform vec3 haze = vec3(.8);
uniform float veil = 0.;
uniform float night = 0.;
uniform float encoded = 0.;
uniform float plain = 0.;
// Drawn neighbours have real normals and take the sun. A photographed wall already has its light in it.
uniform float relief = 0.;
uniform vec3 sunward = vec3(0.,1.,0.);
// Drawn things beyond ``close`` stand nearer than they are, at most ``room`` behind it, and the far ground
// ``drop`` below the anchor behind them all (nearer and beyond in foundation/exterior). The haze goes by
// the true distance: at ``air`` metres it hides two thirds.
uniform vec3 anchor = vec3(0.);
uniform float close = 110.;
uniform float room = 26.;
uniform float drop = 30.;
uniform float air = 1700.;
float truly(vec3 way){
	float r = length(way.xz);
	if (r>close+room+.1) return drop*r/max(-way.y,.01);
	return r<close ? r : close-160.*log(max(1.-(r-close)/room,.002));
}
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
varying vec3 p;
varying vec3 outward;
varying vec3 way;
void vertex(){
	way = (MODEL_MATRIX*vec4(VERTEX,1.)).xyz-anchor;
	// What is drawn nearer than it stands follows the eye, and so moves as little as the real thing.
	if (relief>.5) VERTEX += (INV_VIEW_MATRIX[3].xyz-anchor)*(1.-min(1.,length(way.xz)/truly(way)));
	p = (MODEL_MATRIX*vec4(VERTEX,1.)).xyz;
	outward = (MODEL_MATRIX*vec4(NORMAL,0.)).xyz;
}
void fragment(){
	vec4 seen = texture(atlas,UV);
	vec3 c = encoded>.5 ? pow(seen.rgb,vec3(2.2)) : seen.rgb;
	c *= mix(1.,.66+.2*max(outward.y,0.)+.34*max(dot(normalize(outward),sunward),0.),relief);
	// Derivatives need their neighbours, so what another side hides is dropped at the end.
	float away = distance(p,INV_VIEW_MATRIX[3].xyz);
	// Panes seen along the wall mirror the sky, as glass does at a flat angle.
	vec3 n = normalize(cross(dFdx(p),dFdy(p)));
	float slant = pow(1.-abs(dot(n,normalize(p-INV_VIEW_MATRIX[3].xyz))),4.);
	float pane = (1.-smoothstep(.03,.07,dot(c,vec3(.2126,.7152,.0722))))*step(abs(n.y),.5);
	c += pane*slant*.22*haze/max(grade,vec3(.01));
	c = mix(c*grade,haze,max(plain,mix(veil*(1.-exp(-away/260.)),1.-exp(-pow(truly(way)/air,1.5)),relief)));
	c += vec3(1.,.66,.33)*seen.a*night*(1.-plain)*.42;
	if (shut(INV_VIEW_MATRIX[3].xyz,p)) discard;
	ALBEDO = encoded>.5 ? pow(max(c,vec3(0.)),vec3(.4545)) : c;
}
