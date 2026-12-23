shader_type spatial;
uniform float night;
uniform vec3 sky_light;
varying vec3 p;
varying vec3 world_n;
void vertex(){world_n=MODEL_NORMAL_MATRIX*NORMAL;p=(MODEL_MATRIX*vec4(VERTEX,1.)).xyz;}
void fragment(){
 vec3 ray = normalize(p - CAMERA_POSITION_WORLD);
 vec2 q = vec2(abs(world_n.x)>0.6?p.z:p.x,p.y);
 vec2 cell=floor(q/3.);
 float seed=fract(sin(dot(cell,vec2(17.19,78.233)))*4731.54);
 vec2 uv=fract((q+vec2(ray.z+ray.x,ray.y)*.67)/3.);
 float wall=smoothstep(.31,.42,max(abs(uv.x-.5),abs(uv.y-.5)));
 float blind=step(.58,seed)*step(uv.y,seed-.23);
 ALBEDO=mix(vec3(.017,.03,.043),vec3(.254,.216,.163),max(wall*seed,blind*.79));
 EMISSION=vec3(1.,.62,.27)*step(.723,seed)*night*(.62+.4*wall)+ALBEDO*sky_light*.3;
 METALLIC=.48; ROUGHNESS=.19;
}
