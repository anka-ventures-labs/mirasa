"""Convert an annotated, rectified plan into metre-space blueprints.

    trace_plan.py <trace.json> <blueprint.json>                 mirasa.blueprint/1
    trace_plan.py <trace.json> <blueprint.json> --v2 [--keep old.json]

``--v2`` emits `mirasa.unit-blueprint/2`. A trace holds only geometry, so names, styles,
props and evidence come from ``--keep``, the unit's reviewed blueprint, where it has them.
Anything new is marked as assumed.
"""

import argparse
import json
import sys
from copy import deepcopy
from math import cos, isfinite, pi, sin, sqrt
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from pipeline.blueprint import validate_blueprint  # noqa: E402


def compile_trace(source):
    bp = deepcopy(source)
    trace = bp.pop("trace")
    origin = trace["origin"]
    area = sum(
        (x1 - x0) * (z1 - z0)
        for room in bp["rooms"]
        for x0, z0, x1, z1 in room["boxes"]
    )
    if area <= 0 or not isfinite(trace["area_m2"]) or trace["area_m2"] <= 0:
        raise ValueError("Trace needs positive floor and reference areas")
    scale = sqrt(trace["area_m2"] / area)
    bp["evidence"] = dict(trace, metres_per_pixel=scale, dimensions="estimated")

    def coord(v, axis):
        return round((v - origin[axis]) * scale, 5)

    def point(p):
        return [coord(v, i) for i, v in enumerate(p)]

    for room in bp["rooms"]:
        rects = [dict(min=point(b[:2]), max=point(b[2:])) for b in room.pop("boxes")]
        if len(rects) == 1:
            room.update(rects[0])
        else:
            room["rects"] = rects
        if "label_pos" in room:
            room["label_pos"] = point(room["label_pos"])
    for op in bp["openings"]:
        i = ("x", "z").index(op["wall_axis"])
        op["wall_coord"] = coord(op["wall_coord"], i)
        lo, hi = op.pop("span")
        if hi <= lo:
            raise ValueError(f"Empty or reversed span for {op['id']}")
        a, b = coord(lo, 1 - i), coord(hi, 1 - i)
        op["center"] = (a + b) / 2
        op["width"] = b - a
    for fx in bp["fixtures"]:
        x, z, u, v = fx.pop("box")
        fx["pos"] = point([(x + u) / 2, (z + v) / 2])
        fx["size"] = [round((u - x) * scale, 5), round((v - z) * scale, 5)]
    tour = bp.get("tour", {})
    for walk in tour.get("walks", []):
        walk[:] = [point(p) for p in walk]
    for _, eye, target, _ in tour.get("views", []):
        for p in (eye, target):
            p[::2] = point(p[::2])
    validate_blueprint(bp)
    return bp


# ---------- mirasa.unit-blueprint/2 ----------
# The kit needs NumPy. It is imported where version 2 begins, so version 1 still runs without.

CONSOLE_TOP = 0.887
KETTLE = (1.446, 0.877, 0.187)


def _part(shape, role, at, **fields):
    return dict(shape=shape, role=role, at=[round(v, 6) for v in at], **fields)


def _intercom():
    """The small wall panel that the v1 console model carried."""
    at = lambda x, y, z: (x, y - CONSOLE_TOP, z)  # noqa: E731
    return [
        _part("box", "panel.black", at(0.131, 1.445, -0.15), size=[0.231, 0.144, 0.033], radius=0.009),
        _part("box", "accent.cool", at(0.131, 1.445, -0.131), size=[0.181, 0.114, 0.004]),
        *(
            _part("box", "display", at(0.132, 1.47 - i * 0.013, -0.128), size=[0.065, 0.002, 0.001])
            for i in range(4)
        ),
    ]


def _kettle():
    x, y, z = KETTLE

    def at(a, b, c):
        return a - x, b - y, c - z

    return [
        _part("disc", "metal.black", (0, 0, 0), radius=0.102, height=0.039),
        _part("disc", "glass", at(1.446, 0.91, 0.187), radius=0.091, height=0.173),
        _part("ring", "metal.steel", at(1.446, 0.935, 0.187), radius=0.091, tube=0.006),
        _part("rod", "metal.black", (0, 0, 0), radius=0.029, radius_end=0.015,
              path=[[round(v, 6) for v in at(*p)] for p in
                    [(1.386, 1.068, 0.187), (1.302, 1.103, 0.187)]]),
        _part("disc", "metal.black", at(1.446, 1.081, 0.187), radius=0.097, height=0.033),
        _part("ring", "metal.black", at(1.544, 1, 0.19), radius=0.063, tube=0.015, axis="z"),
    ]


def _socket():
    cord = [
        [
            round(0.094 * sin(2 * pi * i / 30), 6),
            round(-0.001 - 0.46 * i / 30, 6),
            round(0.024 + 0.089 * i / 30, 6),
        ]
        for i in range(31)
    ]
    return [
        _part("box", "joinery.white", (0, 0, 0), size=[0.094, 0.1, 0.028], radius=0.006),
        _part("tube", "metal.black", (0, 0, 0), path=cord, radius=0.006),
    ]


def _shelf_vase(i, body):
    vase = dict(
        type="vase", style="gourd", on=f"shelf_{i + 1}", label="shelf vase",
        offset=[0, 0.0005, 0], params=dict(scale=0.86),
    )
    vase["finishes"] = (
        dict(body=body)
        if body == "accent.cool"
        else dict(body=body, neck=body, ornament="metal.brass")
    )
    return vase


def _decor(kind, pedestal=1):
    """The objects that v1 models had built in, now ordinary props on named supports."""
    if kind == "dining_set":
        return dict(
            vase=dict(type="vase", style="gourd", on="top", offset=[0, 0.002, 0],
                      label="dining vase", movable=True, grip=0.107,
                      params=dict(scale=0.89, facets=42, detail=3)),
            holder=dict(type="assembly", on="top", offset=[0.32, 0.007, 0], params=dict(
                footprint=[0.158, 0.048],
                parts=[_part("box", "joinery.white", (0, 0, 0), size=[0.158, 0.017, 0.048],
                             radius=0.008)])),
        )
    if kind == "sofa":
        return dict(remote=dict(
            type="remote", on="seat", offset=[0.53, 0, 0.043], label="remote", movable=True,
            grip=0.01, yaw_deg=round(0.33 * 180 / pi, 6)))
    if kind == "coffee_table":
        return dict(
            tea=dict(type="tea_set", on="top", offset=[0, -0.0035, 0]),
            teapot=dict(type="teapot", on="top", offset=[0, 0.033, 0], label="teapot",
                        movable=True, grip=0.071),
        )
    if kind == "console":
        return dict(
            vase=dict(type="vase", style="ovoid_wide", on="top", label="console vase",
                      movable=True, grip=0.133,
                      finishes=dict(body="accent.warm", ornament="metal.brass")),
            intercom=dict(type="assembly", on="top", params=dict(
                footprint=[0.231, 0.03], parts=_intercom())),
        )
    if kind == "kitchen_run":
        bottle = dict(type="bottle", style="pump", on="counter", label="kitchen bottle",
                      params=dict(wall=0.0025))
        return dict(
            bottle_a=dict(bottle, offset=[1.733, 0, 0.131]),
            bottle_b=dict(bottle, offset=[2.944, 0, 0.131], finishes=dict(body="accent.cool")),
            kettle=dict(type="assembly", on="counter", offset=[1.446, 0.001, 0.187], params=dict(
                footprint=[0.3, 0.2], parts=_kettle())),
            socket=dict(type="assembly", on="splash", offset=[1.38, 0.151, 0.021], params=dict(
                footprint=[0.094, 0.03], parts=_socket())),
        )
    if kind == "wardrobe":
        return {
            f"vase_{i + 1}": _shelf_vase(i, body)
            for i, body in enumerate(["accent.warm", "ceramic.white", "accent.cool"])
        }
    if kind == "vanity":
        return dict(tissue=dict(
            type="assembly", on="top", offset=[pedestal * 0.29, 0.0245, -0.016], params=dict(
                footprint=[0.227, 0.133],
                parts=[_part("box", "accent.cool", (0, 0, 0), size=[0.227, 0.061, 0.133],
                             radius=0.025)])))
    return {}


V1_FIELDS = {
    "id", "room", "type", "label", "pos", "size", "yaw_deg", "mirror_x", "premium",
    "recessed", "drain_side", "shelf_door", "live_mirror",
}  # fmt: skip


def upgrade_fixture(fx, id=None):
    """One v1 fixture as (v2 fixture, its props by short name)."""
    unknown = set(fx) - V1_FIELDS
    if unknown:
        raise ValueError(f"{fx['type']}: no v2 meaning for {sorted(unknown)}")
    kind, premium = fx["type"], fx.get("premium", False)
    new = {
        "vanity_mirror": dict(type="basin_mirror", style="slab"),
        "rain_shower": dict(
            type="shower",
            style="recessed" if fx.get("recessed") else "glass_corner",
            params=dict(drain_side=fx.get("drain_side", "right"), handset_side="right",
                        door_side="left"),
        ),
        "bed": dict(type="bed", style="platform_dimple" if premium else "upholstered_channel"),
        "wardrobe": dict(type="wardrobe", style="hinged_short_pull" if premium else "hinged"),
        "vanity": dict(type="vanity", style="desk_round_led",
                       params=dict(pedestal_side="right" if premium else "left")),
        "toilet": dict(type="toilet", style="close_coupled", params=dict(controls="right")),
        "kitchen_run": dict(type="kitchen_run", params=dict(
            modules=["door", "oven", "door", "door", "door", "door"])),
        "fridge": dict(type="fridge", style="side_by_side", params=dict(control_side="right")),
        "sofa": dict(type="sofa", style="daybed_timber"),
        "dining_set": dict(type="dining_set", style="rect_4"),
        "coffee_table": dict(type="coffee_table", style="box_hairpin"),
        "console": dict(type="console", style="moulded_doors"),
        "tv": dict(type="tv", style="wall"),
        "washer": dict(type="washer", style="front_load"),
    }
    if kind not in new:
        raise ValueError(f"No v2 archetype for {kind}")
    name, room = new[kind]["type"], fx.get("room", "")
    name = name if name.startswith(room + "_") else f"{room}_{name}"
    item = dict(id=id or fx.get("id") or name, **new[kind])
    item["room"] = room
    if "label" in fx:
        item["label"] = fx["label"]
    item.update(pos=fx["pos"], size=fx["size"], yaw_deg=fx.get("yaw_deg", 0))
    from foundation.kit.blueprint import model

    if model(item)[0].handed:
        item["mirror_x"] = fx.get("mirror_x", False)
    elif fx.get("mirror_x"):
        item["mirror_x"] = True
    if kind in LOOSE:
        item["loose"] = True
    return item, _decor(kind, 1 if premium else -1)


LOOSE = ("sofa", "dining_set", "coffee_table", "console")
UNCHECKED = "Carried over from the trace. Not checked against the listing's media."


def _kind_of(room, inside):
    if not room.get("indoors", True):
        return "balcony"
    for kind, types in [
        ("bathroom", {"toilet", "rain_shower"}),
        ("kitchen", {"kitchen_run"}),
        ("bedroom", {"bed"}),
        ("living", {"sofa", "tv"}),
    ]:
        if inside & types:
            return kind
    return "hall"


def _v2_opening(op):
    old = dict(op)
    kind = old.pop("kind")
    new = {k: old.pop(k) for k in ("id",)}
    new.update(
        kind={"sliding_balcony": "slider"}.get(kind, kind),
        **{k: old.pop(k) for k in ("wall_axis", "wall_coord", "center", "width", "from_room")},
        to_room=old.pop("to_room", "exterior"),
    )
    glazed, hinge, swing = (old.pop(k, None) for k in ("glazed", "hinge", "swing_dir"))
    if old:
        raise ValueError(f"{op['id']}: no v2 meaning for {sorted(old)}")
    if kind == "door":
        outside = new["to_room"] == "exterior"
        new.update(
            style="glazed" if glazed else "entry_smart" if outside else "flush",
            hinge=int(hinge or -1),
            swing_dir=int(swing or 1),
        )
        if outside:
            new["landing"] = {}
    if kind in ("window", "sliding_balcony"):
        new["active"] = 1
    if kind == "sliding_balcony":
        new["curtain"] = dict(style="pleat_sheer")
    return new


# What a trace decides. Every other field of a reviewed blueprint is kept.
GEOMETRY = {
    "rooms": ("min", "max", "rects", "label_pos"),
    "openings": ("wall_axis", "wall_coord", "center", "width"),
    "fixtures": ("pos", "size"),
}


def _merge(fresh, kept, fields, measured=()):
    """Reviewed items with the traced geometry. The trace must still hold each of them, except those
    whose place and size were ``measured`` in photos since: they stay as they are."""
    old = {i["id"]: i for i in kept}
    lost = sorted(set(old) - {i["id"] for i in fresh} - set(measured))
    if lost:
        raise ValueError(f"The trace has no {lost}. Trace it, or remove it from the review")
    out = []
    for item in fresh:
        base = old.get(item["id"])
        if base and item["id"] in measured:
            item = base
        elif base:
            traced = {k: item[k] for k in fields if k in item}
            base = {k: traced.get(k, v) for k, v in base.items() if k in traced or k not in fields}
            item = {**base, **traced}
        out.append(item)
    there = {i["id"] for i in out}
    return out + [i for i in kept if i["id"] not in there]


def _rows(unit):
    """One evidence row per handed feature, marked as an assumption."""
    from foundation.kit.blueprint import handed, side_name

    for kind, item, name, at in handed(unit):
        yield {
            kind: item["id"], "feature": name, "side": side_name(kind, at),
            "sources": [dict(note=UNCHECKED)], "confidence": "assumed",
        }


def emit(v1, kept=None):
    """`mirasa.unit-blueprint/2` from a compiled v1 plan and a reviewed v2 blueprint."""
    from foundation.kit.blueprint import model, seen_side, side_name

    known = {"schema", "site", "ceiling_height", "exterior", "rooms", "openings", "fixtures",
             "tour", "evidence"}  # fmt: skip
    if set(v1) - known:
        raise ValueError(f"No v2 meaning for {sorted(set(v1) - known)}")
    kept = kept or {}
    site, trace = v1["site"], v1.get("evidence", {})
    types, rooms = {}, []
    for fx in v1.get("fixtures", []):
        types.setdefault(fx["room"], set()).add(fx["type"])
    for room in v1["rooms"]:
        room = dict(room)
        tile, name = room.pop("tile", None), room.pop("name", room["id"])
        outdoors = not room.get("indoors", True)
        floor = {None: "tile.floor" if outdoors else "floor.main", "slate": "tile.cool",
                 "stone": "tile.floor"}[tile]
        new = dict(id=room.pop("id"), name=dict(vi=name, en=name),
                   kind="other")
        new["kind"] = _kind_of(room, types.get(new["id"], set()))
        new.update({k: room.pop(k) for k in ("min", "max", "rects") if k in room})
        new.update(floor_y=room.pop("floor_y", 0), indoors=room.pop("indoors", True))
        if "label_pos" in room:
            new["label_pos"] = room.pop("label_pos")
        if room:
            raise ValueError(f"{new['id']}: no v2 meaning for {sorted(room)}")
        new["finishes"] = dict(
            floor=floor, walls="wall.paint",
            wall_tile={None: None, "slate": "tile.cool", "stone": "tile.warm"}[tile],
        )
        new["audio"] = dict(
            floor="balcony" if outdoors else "wood" if floor == "floor.main" else "tile"
        )
        rooms.append(new)
    openings = [_v2_opening(op) for op in v1.get("openings", [])]
    fixtures, props = [], []
    for fx in v1.get("fixtures", []):
        item, carried = upgrade_fixture(fx)
        archetype, p = model(item)
        if archetype.handed:
            item["anchors"] = [
                dict(feature=name, near=fx["shelf_door"])
                if name == "shelf" and "shelf_door" in fx
                else dict(feature=name, side=side_name("fixture", seen_side(item, at)))
                for name, at in archetype.features(p).items()
            ]
        fixtures.append(item)
        for name, prop in carried.items():
            prop = dict(prop, on=f"{item['id']}.{prop['on']}", fit="support")
            props.append(dict(id=f"{item['id']}_{name}", **prop))
    # v1 put a slim air conditioner in the middle of every large room.
    for room in rooms:
        for i, rc in enumerate(room.get("rects", [room]) if room["indoors"] else []):
            (x0, z0), (x1, z1) = rc["min"], rc["max"]
            if min(x1 - x0, z1 - z0) > 3:
                fixtures.append(dict(
                    id=f"{room['id']}_ac" + (str(i + 1) if i else ""), type="ac_cassette",
                    room=room["id"], pos=[(x0 + x1) / 2, (z0 + z1) / 2]))
    tour = v1.get("tour", {})
    old_views = {v["id"]: v for v in kept.get("tour", {}).get("views", [])}
    views = [
        dict(id=id, eye=eye, target=target, fov=fov,
             label=old_views.get(id, {}).get("label") or dict.fromkeys(
                 ("vi", "en"), id.replace("_", " ").capitalize()))
        for id, eye, target, fov in tour.get("views", [])
    ]
    # The first nine views are the number keys, so their order is a reviewed choice.
    order = list(old_views)
    views.sort(key=lambda v: order.index(v["id"]) if v["id"] in order else len(order))
    title = tour.get("title") or site.get("title") or site["id"]
    unit = dict(id=site["id"], title=dict(vi=title, en=title))
    unit.update({k: site[k] for k in ("building", "address", "region", "unit", "floor",
                                      "elevation_m") if k in site})  # fmt: skip
    confirmed = bool(trace.get("identity_confirmed"))
    plan = dict(status="verified" if confirmed else "estimated")
    plan.update({k: trace[k] for k in ("source", "stack", "crop_xywh", "sheet") if k in trace})
    plan["identity_confirmed"] = confirmed
    scale = dict(method="area_fit" if "area_m2" in trace else "assumed",
                 dimensions=trace.get("dimensions", "estimated"))
    scale.update({k: trace[k] for k in ("area_m2", "metres_per_pixel") if k in trace})
    old = kept.get("evidence", {})
    rows = {(r.get("fixture") or r.get("opening"), r["feature"]): r
            for r in old.get("handedness", [])}
    evidence = dict(
        plan={**plan, **{k: v for k, v in old.get("plan", {}).items() if k not in plan}},
        scale=scale,
        handedness=[],
        assumptions=old.get("assumptions", []),
        **({"measured": old["measured"]} if "measured" in old else {}),
    )
    if not all(evidence["plan"].get(k) for k in ("source", "sheet", "crop_xywh")):
        evidence["plan"]["status"] = "estimated"
    # A review adds what no trace holds, such as the sky of the photos.
    routes = dict(views=views, walks=tour.get("walks", []))
    routes.update({k: v for k, v in kept.get("tour", {}).items() if k not in (*routes, "splat")})
    # A reviewed public scan name can differ from the private trace's filename.
    scan = kept.get("tour", tour).get("splat")
    if scan:
        routes["splat"] = scan
    if kept:
        seen = {i for row in old.get("measured", []) for i in row["items"]}
        rooms = _merge(rooms, kept["rooms"], GEOMETRY["rooms"], seen)
        openings = _merge(openings, kept["openings"], GEOMETRY["openings"], seen)
        # An air conditioner was implied, never traced, so a review may take it away.
        there = {f["id"] for f in kept["fixtures"]}
        fixtures = [f for f in fixtures if f["type"] != "ac_cassette" or f["id"] in there]
        fixtures = _merge(fixtures, kept["fixtures"], GEOMETRY["fixtures"], seen)
        # A reviewer may add, change or clear props, so theirs replace the implied ones.
        props = kept.get("props", props)
        unit = {**unit, **kept["unit"]}
    # The review may have changed a style, and with it which features have a side at all.
    evidence["handedness"] = [
        rows.get((r.get("fixture") or r.get("opening"), r["feature"]), r)
        for r in _rows(dict(fixtures=fixtures, openings=openings))
    ]
    return dict(
        schema="mirasa.unit-blueprint/2", unit=unit, evidence=evidence,
        shell=kept.get("shell") or dict(
            ceiling_height=v1["ceiling_height"], wall_thickness=0.12,
            baseboard=dict(height=0.084, finish="joinery.dark")),
        rooms=rooms, openings=openings, fixtures=fixtures, props=props, tour=routes,
    )


def dump(data):
    """JSON with one line per short list or object, so a unit diff stays readable."""
    def write(v, pad):
        flat = json.dumps(v, ensure_ascii=False)
        if not isinstance(v, (dict, list)) or len(flat) + len(pad) <= 96:
            return flat
        inner = pad + "  "
        if isinstance(v, list):
            rows = [write(i, inner) for i in v]
            return "[\n" + ",\n".join(inner + r for r in rows) + "\n" + pad + "]"
        rows = [f"{json.dumps(k, ensure_ascii=False)}: {write(i, inner)}" for k, i in v.items()]
        return "{\n" + ",\n".join(inner + r for r in rows) + "\n" + pad + "}"

    return write(data, "") + "\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("trace", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--v2", action="store_true", help="emit mirasa.unit-blueprint/2")
    parser.add_argument("--keep", type=Path, help="reviewed v2 blueprint to refresh")
    args = parser.parse_args()
    if args.keep and not args.v2:
        parser.error("--keep needs --v2")
    bp = compile_trace(json.loads(args.trace.read_text()))
    if args.v2:
        text = dump(emit(bp, json.loads(args.keep.read_text()) if args.keep else None))
    else:
        text = json.dumps(bp, indent=2, ensure_ascii=False) + "\n"
    args.out.write_text(text)
