shader_type spatial;
// Opaque, and it never writes ALPHA: a shader that does is drawn with the see-through things, and in the Compatibility
// renderer on a phone or a Mac it then leaves no depth, so the sheer behind it shows in front.
#include "cloth.gdshaderinc"
varying float up;
varying float loose;
void vertex(){
	up=clamp(VERTEX.y/height,0.,1.);
	loose=max(draw,hem);
	hang(41.,0.,TIME,VERTEX,NORMAL,UV);
}
void fragment(){
	ALBEDO=tint.rgb*mix(vec3(1.),texture(weave,UV).rgb,.64);
	EMISSION=ALBEDO*around;
	if (tied) {
		// The band that holds it.
		float band=(1.-smoothstep(.013,.016,abs(up-.42)))*(1.-smoothstep(0.,.15,loose));
		ALBEDO*=1.-.22*band;
		NORMAL=normalize(mix(NORMAL,VIEW,.7*band));
	}
	ROUGHNESS=.91;
}
