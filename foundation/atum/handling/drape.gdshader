shader_type spatial;
render_mode depth_prepass_alpha;
#include "cloth.gdshaderinc"
varying float up;
varying float loose;
void vertex(){
	up=clamp(VERTEX.y/height,0.,1.);
	loose=max(draw,hem);
	hang(41.,0.,TIME,VERTEX,NORMAL,UV);
}
void fragment(){
	ALBEDO=tint.rgb*mix(vec3(1.),texture(weave,UV).rgb,sheer?.13:.64);
	EMISSION=ALBEDO*around;
	if (tied) {
		// The band that holds it.
		float band=(1.-smoothstep(.013,.016,abs(up-.42)))*(1.-smoothstep(0.,.15,loose));
		ALBEDO*=1.-.22*band;
		NORMAL=normalize(mix(NORMAL,VIEW,.7*band));
	}
	ROUGHNESS=.91;
	ALPHA=sheer?.33:1.;
}
