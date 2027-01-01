"""Is a description of a place sound? Its form, its names, and whether things stand where they can.

``validate`` raises ``Invalid`` at the first problem and says what to change. It does not judge taste:
two chairs may stand in each other, and a room may have no door.
"""

import json
from pathlib import Path

from . import finishes as looks
from . import schema
from .registry import finish, get
from .schema import Invalid

OUTSIDE = "exterior"
EDGE = 1e-5  # metres of rounding
SLIVER = 0.05  # A narrower piece of wall between two openings is a slip, not a pillar.


def read(path):
    """A place from a JSON file. Refuses a key that is given twice, and NaN."""
    path = Path(path)

    def pairs(items):
        keys = [k for k, _ in items]
        for k in keys:
            if keys.count(k) > 1:
                raise Invalid(f"{path.name}: {k} is given twice in one object")
        return dict(items)

    def constant(name):
        raise Invalid(f"{path.name}: {name} is not a number")

    try:
        return json.loads(path.read_text(), object_pairs_hook=pairs, parse_constant=constant)
    except json.JSONDecodeError as problem:
        raise Invalid(f"{path.name}, line {problem.lineno}: {problem.msg}") from None


def parts(room):
    """The rectangles of a room."""
    return room.get("rects") or [room]


def footprint(fx):
    """What a fixture covers on the plan, after it was turned: metres along x and along z."""
    item = get(fx["type"], "fixture", "part")
    w, d, *_ = item.size(item.fill(fx.get("style"), fx.get("params")))
    return list(fx.get("size") or ([d, w] if fx.get("yaw_deg", 0) % 180 else [w, d]))


def validate(place):
    """Raise ``Invalid`` at the first problem. Return the merged finishes."""
    schema.check(place, schema.place())
    try:
        palette = looks.merge(place.get("finishes"), place.get("maps"))
        looks.resolve(palette)
    except ValueError as problem:
        raise Invalid(str(problem)) from None
    rooms(place)
    references(place, set(palette["roles"]))
    walls(place)
    footprints(place)
    return palette


def unique(items, what):
    ids = [i["id"] for i in items]
    twice = sorted({i for i in ids if ids.count(i) > 1})
    if twice:
        raise Invalid(f"two {what} are called {twice[0]}")
    return set(ids)


def shared(a, b):
    """How far two rectangles overlap along x and along z. Negative where they lie apart."""
    return [min(a["max"][i], b["max"][i]) - max(a["min"][i], b["min"][i]) for i in (0, 1)]


def rooms(place):
    """Rooms are rectangles that do not overlap, and the pieces of one room hang together."""
    unique(place["rooms"], "rooms")
    tall = place["shell"]["ceiling_height"]
    laid = []
    for room in place["rooms"]:
        name = room["id"]
        if name == OUTSIDE:
            raise Invalid(f"no room may be called {OUTSIDE}: that is what lies beyond the walls")
        if ("rects" in room) == ("min" in room or "max" in room) or ("min" in room) != ("max" in room):
            raise Invalid(f"{name}: give either min and max, or rects")
        for r in parts(room):
            if r["min"][0] >= r["max"][0] or r["min"][1] >= r["max"][1]:
                raise Invalid(f"{name}: a room runs from min to max, and {r['min']} to {r['max']} does not")
            for other, q in laid:
                if min(shared(r, q)) > EDGE:
                    raise Invalid(f"{name} and {other if other != name else 'another piece of it'} overlap by {shared(r, q)[0]:.2f} x {shared(r, q)[1]:.2f} m")
            laid.append((name, r))
        joined, rest = [parts(room)[0]], list(parts(room)[1:])
        while touching := [r for r in rest if any(min(shared(r, q)) > -EDGE and max(shared(r, q)) > EDGE for q in joined)]:
            joined += touching
            rest = [r for r in rest if r not in touching]
        if rest:
            raise Invalid(f"{name}: the piece from {rest[0]['min']} to {rest[0]['max']} touches no other")
        for q in room.get("soffits", []):
            if q["min"][0] >= q["max"][0] or q["min"][1] >= q["max"][1]:
                raise Invalid(f"{name}: a soffit runs from min to max")
            if q["height"] > tall - 0.01:
                raise Invalid(f"{name}: a soffit hangs below the ceiling, which is at {tall} m")
            if not any(min(shared(q, r)) > 1e-3 for r in parts(room)):
                raise Invalid(f"{name}: a soffit lies outside its room")
        for q in room.get("accents", []):
            i = "xz".index(q["axis"])
            stand = sorted({r[end][i] for r in parts(room) for end in ("min", "max")})
            if q["at"] not in stand:
                raise Invalid(f"{name}: an accent lies on a wall of its room, and there is none at {q['axis']} {q['at']}, only at {stand}")
            if q.get("from", -1e9) >= q.get("to", 1e9) or q.get("bottom", 0) >= q.get("top", 1e9):
                raise Invalid(f"{name}: an accent runs from low to high")
    if "start" in place and not any(all(r["min"][i] < place["start"][i] < r["max"][i] for i in (0, 1)) for _, r in laid):
        raise Invalid(f"start: {place['start']} lies in no room")


def references(place, roles):
    """Every name leads somewhere: roles, rooms, supports."""
    known = {r["id"] for r in place["rooms"]}
    fixtures, openings, props = (place.get(k, []) for k in ("fixtures", "openings", "props"))
    # One namespace, because the data that comes out names all three as owners.
    unique([*fixtures, *openings, *props], "openings, fixtures or props")

    def role(name, at):
        if name is not None and name not in roles:
            raise Invalid(f"{at}: there is no finish {name}. {schema.like(name, roles)}")

    def room(name, at):
        if name not in known:
            raise Invalid(f"{at}: there is no room {name}. {schema.like(name, known)}")

    shell = place["shell"]
    for name in (shell.get("ceiling_finish"), shell.get("baseboard", {}).get("finish"), shell.get("cornice", {}).get("finish")):
        role(name, "shell")
    for r in place["rooms"]:
        chosen = [*r.get("finishes", {}).values(), r.get("baseboard", {}).get("finish")]
        for name in chosen + [q.get("finish") for q in [*r.get("soffits", []), *r.get("accents", [])]]:
            role(name, r["id"])
    for op in openings:
        room(op["from_room"], op["id"])
        if op.get("to_room", OUTSIDE) != OUTSIDE:
            room(op["to_room"], op["id"])
            if op.get("landing") is not None:
                raise Invalid(f"{op['id']}: a landing lies outside, and this leads to {op['to_room']}")
        for name in finish(get(op["kind"], "opening"), op.get("finishes")).values():
            role(name, op["id"])
        for name in (op.get("curtain") or {}).get("finishes", {}).values():
            role(name, op["id"])
    places = {}
    for fx in fixtures:
        item = get(fx["type"], "fixture", "part")
        room(fx["room"], fx["id"])
        p = item.fill(fx.get("style"), fx.get("params"))
        if item.id == "slab_vanity" and p["width"] - p["drawer_width"] <= 0.12:
            raise Invalid(f"{fx['id']}: no room for the basin, reduce drawer_width or increase width")
        places[fx["id"]] = item.places(p)
        for name in finish(item, fx.get("finishes")).values():
            role(name, fx["id"])
    for item in props:
        kind = get(item["type"], "prop")
        p = kind.fill(item.get("style"), item.get("params"))
        # A list that needs entries has an empty default, and would draw nothing.
        for name, rule in kind.params.items():
            if len(p[name] if "minItems" in rule else ()) < rule.get("minItems", 0):
                raise Invalid(f"{item['id']}: give its {name}")
        for name in [*finish(kind, item.get("finishes")).values(), *(part["role"] for part in p.get("parts", []))]:
            role(name, item["id"])
        if ("on" in item) == ("pos" in item) or ("pos" in item) != ("room" in item):
            raise Invalid(f"{item['id']}: stand it on a support with on, or on the floor with room and pos")
        if "on" in item:
            owner, slot = item["on"].split(".")
            if owner not in places:
                raise Invalid(f"{item['id']}: there is no fixture {owner}. {schema.like(owner, places) if places else ''}")
            if slot not in places[owner]:
                has = f"It has {', '.join(places[owner])}" if places[owner] else "Nothing can stand on it"
                raise Invalid(f"{item['id']}: {owner} has no support {slot}. {has}")
        else:
            room(item["room"], item["id"])


def edges(room, axis):
    """Boundary lines of a room across one axis: (coordinate, low, high)."""
    i = "xz".index(axis)
    for r in parts(room):
        for end in ("min", "max"):
            yield r[end][i], r["min"][1 - i], r["max"][1 - i]


def walls(place):
    """Openings lie in a wall of their own rooms, clear of each other and under the ceiling."""
    known = {r["id"]: r for r in place["rooms"]}
    tall = place["shell"]["ceiling_height"]
    taken = {}
    for op in place.get("openings", []):
        name, axis, at = op["id"], op["wall_axis"], op["wall_coord"]
        low, high = op["center"] - op["width"] / 2, op["center"] + op["width"] / 2
        beyond = op.get("to_room", OUTSIDE)
        for one in [op["from_room"]] + [beyond] * (beyond != OUTSIDE):
            own = list(edges(known[one], axis))
            if not any(c == at and a - EDGE <= low and high <= b + EDGE for c, a, b in own):
                along = "xz"[axis == "x"]
                there = [f"{a} to {b}" for c, a, b in own if c == at]
                if there:
                    raise Invalid(f"{name}: it runs from {low:.3f} to {high:.3f} along {along}, and that wall of {one} only {' and '.join(there)}")
                raise Invalid(f"{name}: {one} has no wall at {axis} {at}. It has them at {sorted({c for c, *_ in own})}")
        if beyond == OUTSIDE:
            for room in place["rooms"]:
                if room["id"] != op["from_room"] and any(c == at and min(b, high) - max(a, low) > EDGE for c, a, b in edges(room, axis)):
                    raise Invalid(f"{name}: {room['id']} lies behind it, not the outside. Name it in to_room")
        elif beyond == op["from_room"]:
            raise Invalid(f"{name}: it leads from {beyond} to itself")
        item = get(op["kind"], "opening")
        p = item.fill(op.get("style"), {k: op[k] for k in item.params if k in op})
        if op["kind"] != "arch" and p.get("height", 0) > tall - 0.02:
            raise Invalid(f"{name}: it is {p['height']} m high, and the ceiling {tall} m")
        if op["kind"] == "window":
            if p["sill"] >= p["height"] - 0.3:
                raise Invalid(f"{name}: a sill at {p['sill']} m under a head at {p['height']} m leaves no window")
            if p["active"] == 0 and p["style"] not in ("fixed", "sash_over_fixed"):
                raise Invalid(f"{name}: a sliding sash rests at one end, so active is -1 or 1")
        for other, a, b in taken.setdefault((axis, at), []):
            if min(b, high) - max(a, low) > EDGE:
                raise Invalid(f"{name} overlaps {other}")
            if EDGE < max(a, low) - min(b, high) < SLIVER:
                raise Invalid(f"{name} and {other} leave a post under {SLIVER * 100:.0f} cm wide: let them meet")
        if op["kind"] == "arch":
            for c, a, b in edges(known[op["from_room"]], axis):
                if c == at and any(EDGE < gap < SLIVER for gap in (low - a, b - high)):
                    raise Invalid(f"{name} ends just short of the corner and leaves a post: end it there")
        taken[axis, at].append((name, low, high))


def footprints(place):
    """What stands on a floor stands in its room. What hangs on a wall or a ceiling has its middle there."""
    known = {r["id"]: r for r in place["rooms"]}
    for fx in place.get("fixtures", []):
        item = get(fx["type"], "fixture", "part")
        (x, z), (w, d) = fx["pos"], footprint(fx)
        if item.ceiling or not item.collides:
            w = d = 0
        box = dict(min=[x - w / 2, z - d / 2], max=[x + w / 2, z + d / 2])
        over = [shared(box, r) for r in parts(known[fx["room"]])]
        if w and sum(max(0, a) * max(0, b) for a, b in over) < w * d - EDGE * (w + d) or not any(min(q) >= -EDGE for q in over):
            raise Invalid(f"{fx['id']}: it covers x {box['min'][0]:.2f} to {box['max'][0]:.2f} and z {box['min'][1]:.2f} to {box['max'][1]:.2f}, "
                          f"which is not all in {fx['room']}")  # fmt: skip
    for item in place.get("props", []):
        if "pos" in item and not any(min(shared(dict(min=item["pos"], max=item["pos"]), r)) >= -EDGE for r in parts(known[item["room"]])):
            raise Invalid(f"{item['id']}: {item['pos']} is not in {item['room']}")
