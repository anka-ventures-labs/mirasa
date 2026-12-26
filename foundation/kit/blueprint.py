"""Validate a unit: schema, references, geometry and handedness (B1, B2, H1, H3).

A unit is data only: ``blueprint.json``, ``palette.json``, ``photos.json`` and
``exterior.json``.
"""

import json
from hashlib import sha256
from math import cos, hypot, radians, sin
from pathlib import Path

import numpy as np

from foundation.exterior import pano
from foundation.materials import palette as colours
from pipeline.blueprint import to_v1, validate_blueprint

from . import schema
from foundation.atum.interior.assemble import humanise
from foundation.atum.interior.registry import finish, get

FILES = {"blueprint.json", "palette.json", "photos.json", "exterior.json", "README.md"}


class UnitError(ValueError):
    pass


def read(path):
    def pairs(items):
        keys = [k for k, _ in items]
        if len(set(keys)) != len(keys):
            raise UnitError(f"{path.name}: duplicate key")
        return dict(items)

    def constant(name):
        raise UnitError(f"{path.name}: {name} is not a number")

    return json.loads(
        path.read_text(), object_pairs_hook=pairs, parse_constant=constant
    )


def load(folder):
    """Return (blueprint, palette, photos) of a validated unit directory."""
    folder = Path(folder)
    for path in sorted(folder.rglob("*")):
        if path.is_symlink() or (path.is_file() and path.name not in FILES):
            raise UnitError(f"A unit holds data files only, not {path.name}")
    unit = read(folder / "blueprint.json")
    chosen = folder / "palette.json"
    palette = read(chosen) if chosen.exists() else None
    listed = folder / "photos.json"
    photos = read(listed) if listed.exists() else None
    validate(unit, palette, photos)
    outlook(unit, exterior(folder))
    return unit, palette, photos


def outlook(unit, spec):
    """The openings that a view outside names are real ones, and one side shares one wall."""
    if not spec or spec["mode"] not in ("pano", "strips"):
        return
    known = {
        op["id"]: op for op in unit["openings"]
        if op.get("to_room", "exterior") == "exterior" and op["kind"] not in ("door", "arch")
    }  # fmt: skip
    said = [name for side in spec.get("sides", []) for name in side["openings"]]
    said += [item["opening"] for item in spec.get("illustrated", [])]
    for name in said:
        if name not in known:
            raise UnitError(f"exterior.json: {name} is not an opening to the outside")
    if len(said) != len(set(said)):
        raise UnitError("exterior.json: an opening belongs to one side or is illustrated, not both")
    for side in pano.like(spec):
        walls = {(known[n]["wall_axis"], known[n]["wall_coord"]) for n in side["openings"]}
        if len(walls) > 1:
            raise UnitError("exterior.json: the openings of one side must lie in one wall")
        over = [n for n in side["openings"] if known[n]["kind"] == "balcony_rail"]
        if over and "foot_deg" not in side:
            raise UnitError(f"exterior.json: over {over[0]} a visitor looks down past the end of the strip, and its "
                            "last row becomes upright streaks. Give that side foot_deg, about 5")
        axis = "z" if side["heading_deg"] in (0, 180) else "x"
        if walls and next(iter(walls))[0] != axis:
            raise UnitError(f"exterior.json: a side heading {side['heading_deg']} needs openings in a wall across {axis}")


def exterior(folder):
    """The unit's validated view out, or None when it declares none."""
    path = Path(folder) / "exterior.json"
    if not path.exists():
        return None
    spec = read(path)
    schema.check(spec, schema.exterior_schema())
    if spec["mode"] == "pano":
        known = set(spec["sources"])
        if any(layer["source"] not in known for layer in spec["far"]["layers"]):
            raise UnitError("exterior.json: a layer names a source that is not listed")
        if not any(layer.get("tone") for layer in spec["far"]["layers"]):
            raise UnitError("exterior.json: one layer must set the tone")
        for name, source in spec["sources"].items():
            indices = [f[0] for f in source.get("frames", [])]
            if any(type(i) is not int or i < 0 for i in indices) or len(indices) != len(set(indices)):
                raise UnitError(f"exterior.json: {name} needs distinct non-negative integer frame indices")
        for axis in ("azimuth", "elevation"):
            lo, hi = spec["far"][axis]
            if lo >= hi:
                raise UnitError(f"exterior.json: far.{axis} runs from low to high")
        for name, rect in spec["ground"].items():
            for axis in "xz":
                if rect[axis][0] >= rect[axis][1]:
                    raise UnitError(f"exterior.json: ground.{name}.{axis} runs from low to high")
            for wall in rect.get("walls", []):
                far = [z for _, z in wall["line"]]
                if far != sorted(set(far)):
                    raise UnitError(f"exterior.json: a wall line of ground.{name} starts at its far end: z must rise")
        at = [a for a, _ in spec["far"]["skyline"]]
        if at != sorted(at):
            raise UnitError("exterior.json: the skyline runs from left to right: azimuth must rise")
        for wing in spec["wings"]:
            if not wing["x"] or ("side" in wing and (wing["x"] > 0) != (wing["side"] == "right")):
                raise UnitError("exterior.json: a left wing has a negative x, a right one a positive x")
            spans = [wing["z"], *(bay["z"] for bay in wing["bays"]), *wing["bands"], *wing["fins"], *wing["boxes"]]
            if any(lo >= hi for lo, hi in spans):
                raise UnitError("exterior.json: wing z spans run from far to near")
    if spec["mode"] == "massing":
        for box in spec["boxes"]:
            if any(box[axis][0] >= box[axis][1] for axis in "xyz"):
                raise UnitError("exterior.json: x, y and z of a box run from low to high")
            if box.get("face", 0) >= max(1, len(spec.get("faces", []))):
                raise UnitError("exterior.json: a box wears a face that is not listed")
        for face in spec.get("faces", []):
            if any(not 0 <= a < b <= face["width_m"] for a, b in (*(bay["x"] for bay in face["bays"]), *face.get("fins", []))):
                raise UnitError("exterior.json: the bays of a face lie between 0 and its width_m")
    for item in spec.get("ground", []) if spec["mode"] in ("massing", "generic") else ():
        c = np.array(item["corners"], float)
        a, b = np.roll(c, -1, 0) - c, np.roll(c, -2, 0) - np.roll(c, -1, 0)
        turns = a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]
        if (turns * np.sign(turns.sum()) < -1e-6).any() or abs(turns).sum() < 1e-3:
            raise UnitError(f"exterior.json: the corners of a {item['kind']} on the ground run once round a shape without a notch")
        if item["kind"] in ("basketball", "court", "pitch") and len(c) != 4:
            raise UnitError(f"exterior.json: a {item['kind']} has four corners")
        if (np.linalg.norm(c, axis=1) > 900).any():
            raise UnitError(f"exterior.json: a {item['kind']} on the ground lies within 900 m")
        if item.get("storeys", [1, 1])[0] > item.get("storeys", [1, 1])[1]:
            raise UnitError("exterior.json: storeys of houses run from low to high")
    if spec["mode"] in ("pano", "strips"):
        for i, side in enumerate(spec["sides"] if "sides" in spec else []):
            if "like" in side:
                if side["like"] >= i or "like" in spec["sides"][side["like"]]:
                    raise UnitError("exterior.json: a side is like an earlier one that has its own footage")
                continue
            if side.get("wide") and "facade" in side:
                raise UnitError("exterior.json: a wide side fills its band, so it has no room for a facade")
            indices = [f[0] for f in side["source"]["frames"]]
            if any(type(i) is not int or i < 0 for i in indices) or len(indices) != len(set(indices)):
                raise UnitError("exterior.json: a side needs distinct non-negative integer frame indices")
            for key in ("azimuth", "elevation", "haze"):
                if side[key][0] >= side[key][1]:
                    raise UnitError(f"exterior.json: {key} of a side runs from low to high")
            at = [a for a, _ in side.get("skyline", [])]
            if at != sorted(at):
                raise UnitError("exterior.json: the skyline of a side runs from left to right: azimuth must rise")
            wall = side.get("facade")
            if wall:
                spans = [wall["x"], *(bay["x"] for bay in wall["bays"]), *wall["bands"], *wall["fins"], *wall["boxes"]]
                if any(lo >= hi for lo, hi in spans):
                    raise UnitError("exterior.json: the x spans of a facade run from left to right")
    return spec


def digests(folder):
    """What a build was made from, to notice a unit that changed since."""
    return {
        p.name: sha256(p.read_bytes()).hexdigest() for p in sorted(Path(folder).glob("*.json"))
    }


def model(fx):
    """The archetype and filled parameters of a fixture."""
    item = get(fx["type"], "fixture", "part")
    return item, item.fill(fx.get("style"), fx.get("params"))


def nominal_size(fx):
    item, p = model(fx)
    w, d, _, _ = item.size(p)
    return [d, w] if fx.get("yaw_deg", 0) % 180 else [w, d]


def side_axis(fx):
    """World X/Z direction of the fixture's right side, seen from its front."""
    yaw = radians(fx.get("yaw_deg", 0))
    return round(cos(yaw)), -round(sin(yaw))


def seen_side(fx, at):
    """Final side of a feature that the model puts at ``at`` (+1 right, -1 left)."""
    return at * (-1 if fx.get("mirror_x") else 1)


def landmark(unit, name):
    """Plan position of an opening or a fixture that an anchor refers to."""
    for op in unit["openings"]:
        if op["id"] == name:
            point = [op["wall_coord"], op["center"]]
            return point if op["wall_axis"] == "x" else point[::-1]
    for fx in unit["fixtures"]:
        if fx["id"] == name:
            return fx["pos"]
    raise UnitError(f"Unknown anchor {name}")


def wanted_side(unit, fx, anchor):
    """The side an anchor asks for: +1 right, -1 left, seen from the front."""
    if "side" in anchor:
        return {"left": -1, "right": 1}[anchor["side"]]
    name = anchor.get("near") or anchor["far"]
    x, z = landmark(unit, name)
    a, b = side_axis(fx)
    along = (x - fx["pos"][0]) * a + (z - fx["pos"][1]) * b
    if abs(along) < 0.02:
        raise UnitError(f"{fx['id']}: {name} is level with its middle, so it has no side")
    return (1 if along > 0 else -1) * (1 if "near" in anchor else -1)


def opening_features(op):
    item = get(op["kind"], "opening")
    p = item.fill(op.get("style"), {k: op[k] for k in item.params if k in op})
    found = item.features(p)
    if op.get("curtain") is not None:
        soft = get("curtain")
        q = soft.fill(op["curtain"].get("style"), op["curtain"].get("params"))
        found.update(soft.features(q))
    return found


def handed(unit):
    """Every asymmetric feature with its final side: (owner kind, item, feature, side)."""
    for fx in unit["fixtures"]:
        item, p = model(fx)
        for name, at in item.features(p).items():
            yield "fixture", fx, name, seen_side(fx, at)
    for op in unit["openings"]:
        for name, at in opening_features(op).items():
            yield "opening", op, name, at


def side_name(kind, at):
    return {"fixture": {-1: "left", 1: "right"}, "opening": {-1: "low", 1: "high"}}[
        kind
    ][at]


def validate(unit, palette=None, photos=None):
    """Raise on the first problem. Return the shared plan statistics."""
    schema.check(unit, schema.unit_schema())
    plan = unit["evidence"]["plan"]
    if plan["status"] == "verified" and not (
        plan.get("identity_confirmed") and plan.get("source") and plan.get("sheet", "").strip()
        and "crop_xywh" in plan and all(plan["crop_xywh"][2:])
    ):
        raise UnitError("A verified plan needs confirmed identity, source, sheet and a non-empty crop")
    if palette is not None:
        schema.check(palette, schema.palette_schema())
    if photos is not None:
        schema.check(photos, schema.photos_schema())
        if photos["site"] != unit["unit"]["id"]:
            raise UnitError(f"photos.json is for {photos['site']}, the blueprint for {unit['unit']['id']}: use one id in both")
        views = {v["id"] for v in unit.get("tour", {}).get("views", [])}
        for photo in photos["photos"]:
            if photo["view"] not in views:
                raise UnitError(f"{photo['file']}: unknown view {photo['view']}")
    merged, _ = colours.merge(palette)
    known = set(merged["roles"])
    colours.resolve(merged)
    references(unit, known)
    plan = dict(
        unit, fixtures=[dict(f, size=f.get("size") or nominal_size(f)) for f in unit["fixtures"]]
    )
    stats = validate_blueprint(to_v1(plan))
    walls(unit)
    handedness(unit)
    return stats


def unique(items, what):
    ids = [i["id"] for i in items]
    twice = sorted({i for i in ids if ids.count(i) > 1})
    if twice:
        raise UnitError(f"Duplicate {what} {twice}")
    return set(ids)


def references(unit, roles):
    fixtures, openings = unit["fixtures"], unit["openings"]
    props = unit.get("props", [])
    rooms = unique(unit["rooms"], "room")
    # One namespace, because evidence, anchors and exported parts refer to all three.
    unique([*fixtures, *openings, *props], "opening, fixture or prop")
    unique(unit.get("tour", {}).get("views", []), "view")

    def role(name, at):
        if name is not None and name not in roles:
            raise UnitError(f"{at}: the palette has no role {name}")

    for room in unit["rooms"]:
        if ("rects" in room) == ("min" in room and "max" in room) or (
            "rects" in room and ("min" in room or "max" in room)
        ):
            raise UnitError(f"{room['id']}: give either min and max, or rects")
        for name in room.get("finishes", {}).values():
            role(name, room["id"])
        for q in room.get("accents", []):
            role(q["finish"], room["id"])
            i, parts = "xz".index(q["axis"]), room.get("rects", [room])
            if not any(q["at"] in (rc["min"][i], rc["max"][i]) for rc in parts):
                raise UnitError(f"{room['id']}: an accent lies on a wall of its room, and {q['axis']} {q['at']} is none")
            if q.get("from", -1e9) >= q.get("to", 1e9) or q.get("bottom", 0) >= q.get("top", 1e9):
                raise UnitError(f"{room['id']}: an accent runs from low to high")
        role(room.get("baseboard", {}).get("finish"), room["id"])
        for q in room.get("soffits", []):
            role(q.get("finish"), room["id"])
            if q["min"][0] >= q["max"][0] or q["min"][1] >= q["max"][1]:
                raise UnitError(f"{room['id']}: a soffit runs from min to max")
            if q["height"] > unit["shell"]["ceiling_height"] - 0.01:
                raise UnitError(f"{room['id']}: a soffit hangs below the ceiling")
            shared = lambda rc, i: min(q["max"][i], rc["max"][i]) - max(q["min"][i], rc["min"][i])  # noqa: E731, B023
            if not any(shared(rc, 0) > 1e-3 and shared(rc, 1) > 1e-3 for rc in room.get("rects", [room])):
                raise UnitError(f"{room['id']}: a soffit lies outside its room")
    role(unit["shell"].get("baseboard", {}).get("finish"), "baseboard")
    role(unit["shell"].get("ceiling_finish"), "ceiling")
    role(unit["shell"].get("cornice", {}).get("finish"), "cornice")
    for op in openings:
        item = get(op["kind"], "opening")
        for name in finish(item, op.get("finishes")).values():
            role(name, op["id"])
        if op["from_room"] not in rooms:
            raise UnitError(f"{op['id']}: unknown room {op['from_room']}")
        if op.get("to_room", "exterior") not in rooms | {"exterior"}:
            raise UnitError(f"{op['id']}: unknown room {op['to_room']}")
        if op.get("landing") is not None and op.get("to_room", "exterior") != "exterior":
            raise UnitError(f"{op['id']}: a landing belongs outside an entrance")
    places = {}
    for fx in fixtures:
        item, p = model(fx)
        places[fx["id"]] = item.places(p)
        if fx["room"] not in rooms:
            raise UnitError(f"{fx['id']}: unknown room {fx['room']}")
        for name in finish(item, fx.get("finishes")).values():
            role(name, fx["id"])
    for item in props:
        kind = get(item["type"], "prop")
        p = kind.fill(item.get("style"), item.get("params"))
        # A list that needs entries has an empty default, and would draw nothing.
        for name, rule in kind.params.items():
            if len(p[name] if "minItems" in rule else ()) < rule.get("minItems", 0):
                raise UnitError(f"{item['id']}: give its {name}")
        for name in finish(kind, item.get("finishes")).values():
            role(name, item["id"])
        for part in item.get("params", {}).get("parts", []):
            role(part["role"], item["id"])
        if ("on" in item) == ("pos" in item) or ("pos" in item) != ("room" in item):
            raise UnitError(f"{item['id']}: stand it on a support, or give room and pos")
        if "on" in item:
            owner, slot = item["on"].split(".")
            if slot not in places.get(owner, {}):
                raise UnitError(f"{item['id']}: no support {item['on']}")
        elif item["room"] not in rooms:
            raise UnitError(f"{item['id']}: unknown room {item['room']}")
    for view in unit.get("tour", {}).get("views", []):
        if sum((a - b) ** 2 for a, b in zip(view["eye"], view["target"])) < 1e-4:
            raise UnitError(f"{view['id']}: eye and target coincide")
        # Straight up or down has no heading.
        if hypot(view["eye"][0] - view["target"][0], view["eye"][2] - view["target"][2]) < 1e-3:
            raise UnitError(f"{view['id']}: the view needs a heading")


def edges(room, axis):
    """Boundary lines of a room across one axis: (coordinate, low, high)."""
    i = "xz".index(axis)
    for rc in room.get("rects", [room]):
        for end in ("min", "max"):
            yield rc[end][i], rc["min"][1 - i], rc["max"][1 - i]


# A narrower piece of wall between two openings is a slip in the trace, not a pillar.
SLIVER = 0.05


def walls(unit):
    """Openings sit on their own rooms' edges, clear of each other."""
    rooms = {r["id"]: r for r in unit["rooms"]}
    h = unit["shell"]["ceiling_height"]
    taken = {}
    for op in unit["openings"]:
        low, high = op["center"] - op["width"] / 2, op["center"] + op["width"] / 2
        if not any(
            c == op["wall_coord"] and a - 1e-5 <= low and high <= b + 1e-5
            for c, a, b in edges(rooms[op["from_room"]], op["wall_axis"])
        ):
            raise UnitError(f"{op['id']}: not on one straight edge of {op['from_room']}")
        if op.get("to_room", "exterior") == "exterior":
            for room in unit["rooms"]:
                if room["id"] == op["from_room"]:
                    continue
                for c, a, b in edges(room, op["wall_axis"]):
                    if c == op["wall_coord"] and min(b, high) - max(a, low) > 1e-5:
                        raise UnitError(f"{op['id']}: {room['id']} is behind it, not outside")
        top = op.get("height")
        if top is not None and op["kind"] != "arch" and top > h - 0.02:
            raise UnitError(f"{op['id']}: taller than the ceiling")
        if op.get("sill", 0) >= op.get("height", 2.42) - 0.3:
            raise UnitError(f"{op['id']}: the sill leaves no window")
        for other, a, b in taken.setdefault((op["wall_axis"], op["wall_coord"]), []):
            if min(b, high) - max(a, low) > 1e-5:
                raise UnitError(f"{op['id']} overlaps {other}")
            if 1e-5 < max(a, low) - min(b, high) < SLIVER:
                raise UnitError(f"{op['id']} and {other} leave a post under {SLIVER * 100:.0f} cm wide: let them meet")
        if op["kind"] == "arch":
            for c, a, b in edges(rooms[op["from_room"]], op["wall_axis"]):
                if c == op["wall_coord"] and any(1e-5 < gap < SLIVER for gap in (low - a, b - high)):
                    raise UnitError(f"{op['id']} ends just short of the corner and leaves a post: end it there")
        taken[op["wall_axis"], op["wall_coord"]].append((op["id"], low, high))


def handedness(unit):
    """H1 and H3 on the data. verify.py repeats H2 on the exported vertices."""
    rows = {}
    for row in unit["evidence"]["handedness"]:
        if ("fixture" in row) == ("opening" in row):
            raise UnitError("A handedness row names one fixture or one opening")
        key = row.get("fixture") or row["opening"], row["feature"]
        if key in rows:
            raise UnitError(f"Two handedness rows for {key[0]} {key[1]}")
        rows[key] = row
    for fx in unit["fixtures"]:
        item, p = model(fx)
        features = item.features(p)
        if features and type(fx.get("mirror_x")) is not bool:
            raise UnitError(f"H1 {fx['id']}: mirror_x must be explicit")
        anchors = {a["feature"]: a for a in fx.get("anchors", [])}
        if len(anchors) != len(fx.get("anchors", [])) or set(anchors) != set(features):
            raise UnitError(
                f"H1 {fx['id']}: anchors must name each of {sorted(features)} once"
            )
        for name, at in features.items():
            if seen_side(fx, at) != wanted_side(unit, fx, anchors[name]):
                raise UnitError(
                    f"H2 {fx['id']}: {humanise(name)} is on the "
                    f"{side_name('fixture', seen_side(fx, at))}, against its anchor"
                )
    for op in unit["openings"]:
        needs = {"door": ("hinge", "swing_dir"), "slider": ("active",)}.get(op["kind"], ())
        if op["kind"] == "window" and op.get("style") != "fixed":
            needs = ("active",)
            if op.get("active") == 0 and op.get("style") != "sash_over_fixed":
                raise UnitError(f"{op['id']}: only sash_over_fixed can have a single column (active 0)")
        for field in needs:
            if field not in op:
                raise UnitError(f"H1 {op['id']}: {field} must be explicit")
    for kind, item, name, at in handed(unit):
        row = rows.pop((item["id"], name), None)
        if row is None or kind not in row:
            raise UnitError(f"H3 {item['id']}: no evidence for its {humanise(name)}")
        if row["side"] != side_name(kind, at):
            raise UnitError(
                f"H3 {item['id']}: evidence puts the {humanise(name)} on the "
                f"{row['side']}, the blueprint on the {side_name(kind, at)}"
            )
        proof = [s for s in row["sources"] if set(s) != {"note"}]
        if row["confidence"] != "assumed" and not proof:
            raise UnitError(f"H3 {item['id']}: only an assumed {name} may lack a source")
        if row["confidence"] == "high" and len(proof) < 2:
            raise UnitError(f"H3 {item['id']}: high confidence needs two sources")
        if "anchor" in row:
            landmark(unit, row["anchor"])
    if rows:
        raise UnitError(f"H3: evidence for unknown features {sorted(rows)}")
    known = {i["id"] for part in ("rooms", "openings", "fixtures") for i in unit[part]}
    lost = {i for row in unit["evidence"].get("measured", []) for i in row["items"]} - known
    if lost:
        raise UnitError(f"H3: evidence.measured names unknown items {sorted(lost)}")
