shader_type spatial;
render_mode depth_draw_never;
// A sheer that daylight comes through. A fold seen along itself is looked through many times over, so the folds show
// white and the flats stay clear.
#include "cloth.gdshaderinc"
void vertex(){
	// Thin cloth gathers finer than a drape.
	hang(74.,.6,TIME,VERTEX,NORMAL,UV);
}
void fragment(){
	float layers=1./max(abs(dot(NORMAL,VIEW)),.12);
	ALBEDO=tint.rgb*mix(vec3(1.),texture(weave,UV).rgb,.13);
	EMISSION=ALBEDO*around;
	ROUGHNESS=.91;
	SPECULAR=.1;
	ALPHA=1.-pow(.68,layers);
}
