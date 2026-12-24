// Neighbours, trees, roads and the land to the horizon, as tools/outlook draws them. Unshaded, so that the light of a room never
// reaches them: they take the sun and the air that the player sets. Alpha of the picture marks windows that glow at night.
uniform sampler2D atlas : source_color, filter_linear_mipmap_anisotropic, repeat_disable;
uniform vec3 grade = vec3(1.);
// Shares of the grade: what arrives anywhere, what more on a level face, and what more on one that faces the sun.
uniform vec3 around = vec3(.66);
uniform vec3 above = vec3(.2);
uniform vec3 direct = vec3(.34);
uniform vec3 sunward = vec3(0.,1.,0.);
uniform vec3 haze = vec3(.8);
uniform float night = 0.;
uniform float encoded = 0.;
// Drawn things beyond ``close`` stand nearer than they are, at most ``room`` behind it, and the far ground
// ``drop`` below the anchor behind them all (nearer and beyond in tools/outlook). The haze goes by
// the true distance: at ``air`` metres it hides two thirds.
uniform vec3 anchor = vec3(0.);
uniform float close = 110.;
uniform float room = 26.;
uniform float drop = 30.;
uniform float air = 1700.;
float truly(vec3 from_anchor){
	float r = length(from_anchor.xz);
	// By its height for whatever lies on the ground, which goes on at its real place to where the far ground begins.
	float lying = drop*r/max(-from_anchor.y,.01);
	if (r>close+room+.1) return lying;
	return r<close ? r : min(lying,close-160.*log(max(1.-(r-close)/room,.002)));
}
varying vec3 p;
varying vec3 outward;
varying vec3 way;
void vertex(){
	way = (MODEL_MATRIX*vec4(VERTEX,1.)).xyz-anchor;
	// What is drawn nearer than it stands follows the eye, and so moves as little as the real thing.
	VERTEX += inverse(mat3(MODEL_MATRIX))*(INV_VIEW_MATRIX[3].xyz-anchor)*(1.-min(1.,length(way.xz)/truly(way)));
	p = (MODEL_MATRIX*vec4(VERTEX,1.)).xyz;
	outward = (MODEL_MATRIX*vec4(NORMAL,0.)).xyz;
}
void fragment(){
	vec4 seen = texture(atlas,UV);
	vec3 c = encoded>.5 ? pow(seen.rgb,vec3(2.2)) : seen.rgb;
	c *= around+above*max(outward.y,0.)+direct*max(dot(normalize(outward),sunward),0.);
	// Panes seen along the wall mirror the sky, as glass does at a flat angle.
	vec3 n = normalize(cross(dFdx(p),dFdy(p)));
	float slant = pow(1.-abs(dot(n,normalize(p-INV_VIEW_MATRIX[3].xyz))),4.);
	float pane = (1.-smoothstep(.03,.07,dot(c,vec3(.2126,.7152,.0722))))*step(abs(n.y),.5);
	c += pane*slant*.22*haze/max(grade,vec3(.01));
	c = mix(c*grade,haze,1.-exp(-pow(truly(way)/air,1.5)));
	c += vec3(1.,.66,.33)*seen.a*night*.42;
	ALBEDO = encoded>.5 ? pow(max(c,vec3(0.)),vec3(.4545)) : c;
}
