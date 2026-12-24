// Reflections of a room that is no single rectangle. Each rectangle has a box with a picture taken from one point
// inside it. A surface reads its own box and those that touch it, and near a joint they mix, or a floor would show a
// hard edge there. Everything here is in the space of the boxes: turn points and directions into it first.

// How far a box still counts beyond its own edge, in metres.
const float BOX_REACH = .6;

// How much of a box a point sees: 1 inside, falling to 0 at BOX_REACH. The shares of all boxes do not add up to one,
// so divide by their sum, and give a surface's own box at least .001.
float box_share(vec3 p, vec3 low, vec3 high) {
	return max(1.-distance(p,clamp(p,low,high))/BOX_REACH,0.);
}

// Along a ray that meets a box, the way from the point its picture was taken at, `eye`, to the hit, in metres.
// Without a hit only the direction is known, and the length says so by being tiny.
vec3 box_way(vec3 p, vec3 d, vec3 low, vec3 high, vec3 eye) {
	if (distance(p,clamp(p,low,high))>BOX_REACH) return d*.001;
	p = clamp(p,low,high);
	vec3 safe = mix(d,vec3(1e-5),lessThan(abs(d),vec3(1e-5)));
	vec3 far = max((low-p)/safe,(high-p)/safe);
	float t = min(far.x,min(far.y,far.z));
	return t>0. ? p+d*t-eye : d*.001;
}
