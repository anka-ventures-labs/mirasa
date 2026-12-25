shader_type spatial;
render_mode depth_draw_never;
// A sheer. With `daylight` the light of the window comes through it: a fold seen along itself is looked through many times over, so the folds show
// white and the flats stay clear.
#include "cloth.gdshaderinc"
uniform bool daylight = true;
void vertex(){
	// Thin cloth gathers finer than a drape.
	hang(daylight?74.:41.,daylight?.6:0.,TIME,VERTEX,NORMAL,UV);
}
void fragment(){
	float layers=1./max(abs(dot(NORMAL,VIEW)),.12);
	ALBEDO=tint.rgb*mix(vec3(1.),texture(weave,UV).rgb,.13);
	EMISSION=ALBEDO*around;
	ROUGHNESS=.91;
	SPECULAR=daylight?.1:.5;
	ALPHA=daylight?1.-pow(.68,layers):.33;
}
