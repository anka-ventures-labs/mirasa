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
// A baked surface of a balcony or loggia, which has no reflection box and mirrors the sky.
uniform float skylit = 0.;
uniform float pooled = 0.;
// What live bounce light adds to a room in Forward+, as a share of the sky. 0 where it runs.
uniform float fill = 0.;
// Lightmap pages of foundation/atum/roomlight, found through UV2. RGB is the root of sky,
// lamp and pool light over light_scale, alpha how open the nearest 35 cm are. Both hold
// plain numbers: no colour space, no mips, no repeat. Without an atlas the light comes per
// vertex: UV2 is sky and lamp, COLOR the tint and the root of a quarter of the pool.
uniform sampler2D light_map : hint_default_black, filter_linear, repeat_disable;
uniform sampler2D tint_map : hint_default_white, filter_linear, repeat_disable;
uniform vec3 light_scale = vec3(1.);
uniform float atlas = 0.;
uniform vec3 sky_light = vec3(1.);
uniform vec3 lamp_light = vec3(0.);
// The room's baked reflections (foundation/materials/probes.py), where no live probe runs.
// A room of several rectangles has a box for each. The first is this surface's own, the
// others touch it, and near a joint they mix, or the floor would show a hard edge there.
uniform sampler2D probe_map : hint_default_black, filter_linear, repeat_disable;
uniform sampler2D probe_map1 : hint_default_black, filter_linear, repeat_disable;
uniform sampler2D probe_map2 : hint_default_black, filter_linear, repeat_disable;
uniform sampler2D probe_map3 : hint_default_black, filter_linear, repeat_disable;
uniform float probed = 0.;
uniform int probe_count = 1;
uniform float probe_n = 64.;
uniform vec3 probe_min[4];
uniform vec3 probe_max[4];
uniform vec3 probe_at[4];
uniform vec2 probe_scale[4];
// How far a box still counts beyond its own edge, in metres.
const float PROBE_REACH = .6;
// Things that can be picked up and tipped. Their light was baked where they stood.
uniform float loose = 0.;

// Along a ray that meets a room's box, the way from the capture point to the hit, in
// metres. Without a hit only the direction is known, and the length says so by being tiny.
vec3 boxed(int k, vec3 p, vec3 d){
	vec3 low = probe_min[k];
	vec3 high = probe_max[k];
	if (distance(p,clamp(p,low,high))>PROBE_REACH) return d*.001;
	p = clamp(p,low,high);
	vec3 safe = mix(d,vec3(1e-5),lessThan(abs(d),vec3(1e-5)));
	vec3 far = max((low-p)/safe,(high-p)/safe);
	float t = min(far.x,min(far.y,far.z));
	return t>0. ? p+d*t-probe_at[k] : d*.001;
}

// Atlas pixel of a direction on one level, in the sky block.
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

// Linear radiance of both responses, each at its live strength, and the distance to it.
vec4 reflected(sampler2D map, vec2 scale, vec3 d, float level){
	vec2 at = texel(d,level);
	vec2 whole = vec2(textureSize(map,0));
	vec4 s = textureLod(map,at/whole,0.);
	vec3 l = textureLod(map,(at+vec2(0.,probe_n*1.5+8.))/whole,0.).rgb;
	return vec4(s.rgb*s.rgb*scale.x*sky_light+l*l*scale.y*lamp_light,s.a*8.);
}

// What one box mirrors along d at a roughness level, and how bright its side `facing` is.
// The probe looks over furniture: beside a bed it holds the bright bed top where this
// surface faces the floor. What stands clearly nearer than the room's box gives way to a
// plain surface in the light that arrives here. Metal keeps it, because chrome with some
// wrong furniture in it still looks like chrome.
vec4 mirrored(sampler2D map, int k, vec3 p, vec3 d, vec3 facing, float level, vec3 plain, float metallic){
	d = boxed(k,p,d);
	float low = min(floor(level),2.);
	vec4 seen = mix(reflected(map,probe_scale[k],d,low),reflected(map,probe_scale[k],d,low+1.),level-low);
	float hidden = 1.-smoothstep(.55,.85,seen.a/max(length(d),.001));
	vec3 grey = vec3(.2126,.7152,.0722);
	return vec4(mix(seen.rgb,plain,hidden*(1.-metallic)),
		dot(reflected(map,probe_scale[k],dot(facing,facing)>0. ? facing : d,3.).rgb,grey));
}

float beside(int k, vec3 p){
	return max(1.-distance(p,clamp(p,probe_min[k],probe_max[k]))/PROBE_REACH,0.);
}

// Split-sum response after Karis, from the finish's own reflectance.
vec3 sheen(vec3 f0, float r, float nv){
	vec4 k = r*vec4(-1.,-.0275,-.572,.022)+vec4(1.,.0425,1.04,-.04);
	float a = min(k.x*k.x,exp2(-9.28*nv))*k.x+k.y;
	vec2 ab = vec2(-1.04,1.04)*a+k.zw;
	return max(f0*ab.x+ab.y,vec3(0.));
}

// The light of the open sky and of the ground under it, from one direction.
vec3 heaven(float up){
	return mix(vec3(.2,.22,.17),vec3(1.),.5+.5*up)*sky_light;
}

// Baked finishes: every diffuse bounce, from foundation/atum/roomlight.
void fragment(){
	vec3 base = tint.rgb*texture(albedo_map,UV).rgb*mix(vec3(1.),COLOR.rgb,outdoor);
	vec3 orm = texture(orm_map,UV).rgb;
	vec3 bump = texture(normal_map,UV).rgb;
	ALBEDO = base;
	ROUGHNESS = rough*orm.g;
	METALLIC = metal*orm.b;
	NORMAL_MAP = bump;
	vec3 up = (INV_VIEW_MATRIX*vec4(NORMAL,0.)).xyz;
	// Open air: a sky hemisphere over a darker ground. Indoors: the baked radiosity.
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
	// The tint is the colour of bounced light. A pool comes straight from its lamp.
	vec3 room = tone*((baked.x+fill*near*smoothstep(0.,.03,baked.x))*sky_light+baked.y*lamp_light)+pooled*baked.z*lamp_light;
	float rim = pow(1.-clamp(dot(NORMAL,VIEW),0.,1.),3.);
	vec3 glow = max((1.-METALLIC)*mix(room,open_air,outdoor)*orm.r*(1.+fuzz*rim),vec3(0.));
	if (OUTPUT_IS_SRGB) {
		// The Compatibility renderer hands over display colours and linearises ALBEDO and
		// EMISSION after this function, so light is summed in linear terms here and encoded
		// once at the end.
		vec3 paint = to_linear(base);
		vec3 light = paint*glow;
		if (probed>.5) {
			vec2 xy = bump.xy*2.-1.;
			vec3 n = normalize(TANGENT*xy.x+BINORMAL*xy.y+NORMAL*sqrt(max(0.,1.-dot(xy,xy))));
			float nv = clamp(dot(n,VIEW),0.,1.);
			vec3 d = (INV_VIEW_MATRIX*vec4(reflect(-VIEW,n),0.)).xyz;
			vec3 p = (INV_VIEW_MATRIX*vec4(VERTEX,1.)).xyz;
			// Levels stand for these roughnesses, as in ROUGH of probes.py.
			float r = ROUGHNESS;
			float level = r<.28 ? max(r-.04,0.)/.24 : r<.55 ? 1.+(r-.28)/.27 : min(2.+(r-.55)/.35,3.);
			// A held vase can point its dark inside at a bright wall, so a loose thing is
			// judged by what it would mirror, and strictly.
			vec3 facing = loose>.5 ? vec3(0.) : (INV_VIEW_MATRIX*vec4(NORMAL,0.)).xyz;
			float share = max(beside(0,p),.001);
			vec4 seen = mirrored(probe_map,0,p,d,facing,level,room*.3,METALLIC)*share;
			if (probe_count>1) {
				float w = beside(1,p);
				if (w>0.) { seen += mirrored(probe_map1,1,p,d,facing,level,room*.3,METALLIC)*w; share += w; }
			}
			if (probe_count>2) {
				float w = beside(2,p);
				if (w>0.) { seen += mirrored(probe_map2,2,p,d,facing,level,room*.3,METALLIC)*w; share += w; }
			}
			if (probe_count>3) {
				float w = beside(3,p);
				if (w>0.) { seen += mirrored(probe_map3,3,p,d,facing,level,room*.3,METALLIC)*w; share += w; }
			}
			seen /= share;
			vec3 f0 = mix(vec3(.04),paint,METALLIC);
			// Sheen needs a way in. Where far less light arrives than this side of the room
			// holds, little is mirrored either. Metal has almost no diffuse light to judge
			// by, so chrome keeps a third.
			float reach = dot(room,vec3(.2126,.7152,.0722))/max(seen.a,.001);
			reach = loose>.5 ? smoothstep(1.,3.,reach) : smoothstep(.1,.7,reach);
			float open = orm.r*mix(reach,clamp(.35+(baked.x+baked.y+baked.z*.25)*4.,0.,1.),METALLIC);
			// What touches the surface also stands in its mirror image. A corner alone
			// already covers half of a diffuse view, so only more than that counts.
			open *= smoothstep(0.,.5,near);
			light += seen.rgb*sheen(f0,r,nv)*open;
		} else if (skylit>.5) {
			// This renderer draws no sky reflection itself, and without one black paint and
			// steel are holes in the picture.
			float nv = clamp(dot(NORMAL,VIEW),0.,1.);
			float d = (INV_VIEW_MATRIX*vec4(reflect(-VIEW,NORMAL),0.)).y;
			light += heaven(d)*sheen(mix(vec3(.04),paint,METALLIC),ROUGHNESS,nv)*orm.r
				*clamp(.35+baked.x*4.,0.,1.)*smoothstep(0.,.5,near);
		}
		EMISSION = to_emission(light);
	} else {
		// Branch rather than mix: one undefined pow would poison the live reflection probes.
		EMISSION = base*glow;
	}
	// The sky radiance would mirror a sky inside every room. The baked reflections replace
	// it. Where there are none, it is only dimmed where little sky arrives. The nearest
	// surroundings count here alone, because the baked light already has their shadow.
	AO = probed>.5 ? 0. : mix(1.,clamp(baked.x*2.5+.08,0.,1.),sheltered*(1.-outdoor))*mix(near,1.,outdoor);
}
