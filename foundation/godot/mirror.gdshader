shader_type spatial;
render_mode unshaded, cull_back, shadows_disabled;
uniform sampler2D reflection : source_color, filter_linear;
uniform vec4 top : source_color = vec4(.86,.87,.88,1.);
uniform vec4 bottom : source_color = vec4(.6,.62,.63,1.);
uniform float live = 0.;
uniform float oval = 0.;
void fragment(){
	vec2 p = UV*2.-1.;
	if (oval>.5 && dot(p,p)>1.) discard;
	if (live>.5) {
		ALBEDO = texture(reflection,vec2(1.-UV.x,UV.y)).rgb;
	} else {
		float streak = .96+.04*sin((UV.x*.7+UV.y)*11.);
		ALBEDO = mix(top.rgb,bottom.rgb,smoothstep(.05,1.,UV.y))*streak;
	}
}
