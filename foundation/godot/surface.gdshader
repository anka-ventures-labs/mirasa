shader_type spatial;
#include "roomlight.gdshaderinc"
uniform vec4 tint : source_color = vec4(1.);
uniform sampler2D albedo_map : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D normal_map : hint_normal, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D orm_map : hint_default_white, filter_linear_mipmap_anisotropic, repeat_enable;
uniform float rough = 1.;
uniform float metal = 0.;
uniform float fuzz = 0.;
uniform float outdoor = 0.;
uniform float sheltered = 0.;
uniform float skylit = 0.;
uniform float pooled = 0.;
uniform float fill = 0.;
uniform sampler2D light_map : hint_default_black, filter_linear, repeat_disable;
uniform sampler2D tint_map : hint_default_white, filter_linear, repeat_disable;
uniform vec3 light_scale = vec3(1.);
uniform float atlas = 0.;
uniform vec3 sky_light = vec3(1.);
uniform vec3 lamp_light = vec3(0.);
uniform sampler2D probe_map : hint_default_black, filter_linear, repeat_disable;
uniform float probed = 0.;
uniform float probe_n = 64.;
uniform vec3 probe_min = vec3(-1.);
uniform vec3 probe_max = vec3(1.);
uniform vec3 probe_at = vec3(0.);
uniform vec2 probe_scale = vec2(1.);
uniform float loose = 0.;

vec3 boxed(vec3 p, vec3 d){
	if (any(lessThan(p,probe_min-.02)) || any(greaterThan(p,probe_max+.02))) return d*.001;
	vec3 safe = mix(d,vec3(1e-5),lessThan(abs(d),vec3(1e-5)));
	vec3 far = max((probe_min-p)/safe,(probe_max-p)/safe);
	float t = min(far.x,min(far.y,far.z));
	return t>0. ? p+d*t-probe_at : d*.001;
}

vec2 texel(vec3 d, float level){
	vec3 a = abs(d);
	float face;
	vec2 q;
	if (a.x>=a.y && a.x>=a.z) { face = d.x>0. ? 0. : 1.; q = vec2(d.x>0. ? -d.z : d.z,d.y)/a.x; }
	else if (a.y>=a.z) { face = d.y>0. ? 2. : 3.; q = vec2(d.x,d.y>0. ? -d.z : d.z)/a.y; }
	else { face = d.z>0. ? 4. : 5.; q = vec2(d.z>0. ? d.x : -d.x,d.y)/a.z; }
	float size = probe_n*exp2(-level);
	float left = level<1.5 ? 0. : 6.*(probe_n*.5+4.)+(level>2.5 ? 6.*(probe_n*.25+4.) : 0.);
	return vec2(left+face*(size+4.)+2.+(q.x+1.)*.5*size,(level<.5 ? 0. : probe_n+4.)+2.+(1.-q.y)*.5*size);
}

vec4 reflected(vec3 d, float level, vec2 inv_whole, float lamp_y){
	vec2 at = texel(d,level);
	vec4 s = texture(probe_map,at*inv_whole);
	vec3 l = texture(probe_map,(at+vec2(0.,lamp_y))*inv_whole).rgb;
	return vec4(s.rgb*s.rgb*probe_scale.x*sky_light+l*l*probe_scale.y*lamp_light,s.a*8.);
}

vec3 sheen(vec3 f0, float r, float nv){
	vec4 k = r*vec4(-1.,-.0275,-.572,.022)+vec4(1.,.0425,1.04,-.04);
	float a = min(k.x*k.x,exp2(-9.28*nv))*k.x+k.y;
	vec2 ab = vec2(-1.04,1.04)*a+k.zw;
	return max(f0*ab.x+ab.y,vec3(0.));
}

vec3 heaven(float up){
	return mix(vec3(.2,.22,.17),vec3(1.),.5+.5*up)*sky_light;
}

void fragment(){
	vec3 base = tint.rgb*texture(albedo_map,UV).rgb*mix(vec3(1.),COLOR.rgb,outdoor);
	vec3 orm = texture(orm_map,UV).rgb;
	vec3 bump = texture(normal_map,UV).rgb;
	ALBEDO = base;
	ROUGHNESS = rough*orm.g;
	METALLIC = metal*orm.b;
	NORMAL_MAP = bump;
	mat3 inv_rot = mat3(INV_VIEW_MATRIX);
	vec3 up = inv_rot*NORMAL;
	vec3 open_air = heaven(up.y)*.5;
	vec3 tone;
	vec3 baked;
	float near = 1.;
	if (atlas>.5) {
		RoomLight page = room_light(light_map,tint_map,UV2,light_scale);
		baked = page.light;
		tone = page.tone;
		near = page.near;
	} else {
		baked = vec3(UV2,COLOR.a*COLOR.a*4.);
		tone = COLOR.rgb/max(max(COLOR.r,COLOR.g),max(COLOR.b,.004));
	}
	vec3 room = tone*((baked.x+fill*near)*sky_light+baked.y*lamp_light)+pooled*baked.z*lamp_light;
	float ndv = clamp(dot(NORMAL,VIEW),0.,1.);
	float rim = 1.-ndv;
	rim = rim*rim*rim;
	vec3 glow = max((1.-METALLIC)*mix(room,open_air,outdoor)*orm.r*(1.+fuzz*rim),vec3(0.));
	if (OUTPUT_IS_SRGB) {
		vec3 paint = to_linear(base);
		vec3 light = paint*glow;
		if (probed>.5) {
			vec2 inv_whole = 1./vec2(textureSize(probe_map,0));
			float lamp_y = probe_n*1.5+8.;
			vec2 xy = bump.xy*2.-1.;
			vec3 n = normalize(TANGENT*xy.x+BINORMAL*xy.y+NORMAL*sqrt(max(0.,1.-dot(xy,xy))));
			float nv = clamp(dot(n,VIEW),0.,1.);
			vec3 d = inv_rot*reflect(-VIEW,n);
			d = boxed((INV_VIEW_MATRIX*vec4(VERTEX,1.)).xyz,d);
			float r = ROUGHNESS;
			float level = r<.28 ? max(r-.04,0.)/.24 : r<.55 ? 1.+(r-.28)/.27 : min(2.+(r-.55)/.35,3.);
			float low = min(floor(level),2.);
			vec4 seen = mix(reflected(d,low,inv_whole,lamp_y),reflected(d,low+1.,inv_whole,lamp_y),level-low);
			vec3 f0 = mix(vec3(.04),paint,METALLIC);
			vec3 grey = vec3(.2126,.7152,.0722);
			vec3 facing = loose>.5 ? d : up;
			float around = dot(reflected(facing,3.,inv_whole,lamp_y).rgb,grey);
			float reach = dot(room,grey)/max(around,.001);
			reach = loose>.5 ? smoothstep(1.,3.,reach) : smoothstep(.1,.7,reach);
			float open = orm.r*mix(reach,clamp(.35+(baked.x+baked.y+baked.z*.25)*4.,0.,1.),METALLIC)*smoothstep(0.,.5,near);
			float hidden = 1.-smoothstep(.55,.85,seen.a/max(length(d),.001));
			seen.rgb = mix(seen.rgb,room*.3,hidden*(1.-METALLIC));
			light += seen.rgb*sheen(f0,r,nv)*open;
		} else if (skylit>.5) {
			float d = (inv_rot*reflect(-VIEW,NORMAL)).y;
			light += heaven(d)*sheen(mix(vec3(.04),paint,METALLIC),ROUGHNESS,ndv)*orm.r
				*clamp(.35+baked.x*4.,0.,1.)*smoothstep(0.,.5,near);
		}
		EMISSION = to_emission(light);
	} else {
		EMISSION = base*glow;
	}
	AO = probed>.5 ? 0. : mix(1.,clamp(baked.x*2.5+.08,0.,1.),sheltered*(1.-outdoor))*mix(near,1.,outdoor);
}
