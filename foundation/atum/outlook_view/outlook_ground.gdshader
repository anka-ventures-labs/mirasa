shader_type spatial;
render_mode unshaded, cull_disabled, shadows_disabled, fog_disabled, depth_draw_never;
// What lies on the ground. Its pieces share one plane and leave no depth, so each covers the ones before it and none flickers.
#include "outlook_near.gdshaderinc"
