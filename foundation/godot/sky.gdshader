shader_type sky;
// The photographed sky of a period, with the bright air that lies over a horizon. Without it a
// clear sky stood darker than the towers before it, and they looked cut out.
uniform sampler2D panorama : source_color, filter_linear, repeat_enable;
uniform vec3 air = vec3(.8);
// How much of the horizon is air, and the elevation, as a sine, over which it thins out.
uniform float thick = 0.;
uniform float depth = .55;
// The Compatibility renderer multiplies the visible sky by its energy before it turns the colour
// linear (Godot 4.7, gles3/sky.glsl). That blackens a night, and this makes up for it.
uniform float again = 1.;
void sky(){
	vec3 c = texture(panorama,SKY_COORDS).rgb;
	COLOR = mix(c,air,thick*exp(-max(EYEDIR.y,0.)/depth));
	if(!AT_CUBEMAP_PASS) COLOR *= again;
}
