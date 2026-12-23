shader_type sky;
// The photographed sky of a period, with the bright air that lies over a horizon. Without it a
// clear sky stood darker than the towers before it, and they looked cut out.
uniform sampler2D panorama : source_color, filter_linear, repeat_enable;
uniform vec3 air = vec3(.8);
// How much of the horizon is air, and the elevation, as a sine, over which it thins out.
uniform float thick = 0.;
uniform float depth = .55;
void sky(){
	vec3 c = texture(panorama,SKY_COORDS).rgb;
	COLOR = mix(c,air,thick*exp(-max(EYEDIR.y,0.)/depth));
}
