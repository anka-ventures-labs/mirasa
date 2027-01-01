"""Turn a checked description of a place into a drawn Scene."""

from math import pi

import numpy as np

from .openings import curtain, landing
from .registry import finish, get
from .shell import accents, baseboard, boundaries, crown, headroom, led_strip, room_slab, tile_wainscot

NOMINAL_CEILING = 2.8


# Closer than this and not touching, a thing leaves a dark slit that nobody meant and no light reaches.
SLIT = 0.0005, 0.03


def snug(fx, parts, wall, above):
    """The fixture with a slit behind it, or between it and the ceiling, closed.

    ``parts`` are the rectangles of its room. A gap of three centimetres or more is taken as meant."""
    kind = get(fx["type"], "fixture", "part")
    if kind.ceiling:
        return fx
    p = kind.fill(fx.get("style"), fx.get("params"))
    turn = int(fx.get("yaw_deg", 0)) % 360
    along, toward = {0: (1, -1), 90: (0, -1), 180: (1, 1), 270: (0, 1)}[turn]
    mw, md = kind.size(p)[:2]
    size = fx.get("size") or ((md, mw) if turn % 180 else (mw, md))
    at = list(fx["pos"])
    back = at[along] + toward * size[along] / 2
    for r in parts:
        edge = r["min" if toward < 0 else "max"][along]
        beyond = list(at)
        beyond[along] = edge + toward * 0.01
        inside = all(r["min"][i] <= at[i] <= r["max"][i] for i in (0, 1))
        if not inside or any(all(o["min"][i] <= beyond[i] <= o["max"][i] for i in (0, 1)) for o in parts):
            continue
        skin = 0.011 if r["wall_tile"] or r["walls"] != "wall.paint" else 0
        gap = (edge - back) * toward - wall / 2 - skin
        if SLIT[0] < gap < SLIT[1]:
            at[along] += toward * gap
            fx = dict(fx, pos=at)
        break
    if fx["type"] in ("wall_cabinet", "wall_panel"):
        gap = above - p["bottom"] - p["height"]
        if SLIT[0] < gap < SLIT[1]:
            fx = dict(fx, params=dict(fx.get("params") or {}, height=p["height"] + gap))
    return fx


def fixture(s, fx, y, h):
    """Place one fixture: collider, scale, reflection, turn, model, extra reach."""
    # Models face +Z. Nominal width, depth and local origin do not depend on the place.
    # Given sizes are the final world-axis footprints.
    item = get(fx["type"], "fixture", "part")
    p = item.fill(fx.get("style"), fx.get("params"))
    mw, md, cx, cz = item.size(p)
    x, z = fx["pos"]
    yaw = fx.get("yaw_deg", 0)
    if yaw % 90:
        raise ValueError("Fixture yaw must be a quarter turn")
    w, d = fx.get("size") or ((md, mw) if yaw % 180 else (mw, md))
    base = h if item.ceiling else y
    s.spec["_room"] = fx.get("room", "")
    with s.owned(fx.get("id"), finish(item, fx.get("finishes"))):
        if item.collides:
            s.solid(x, z, w, d, fx.get("kind", item.id))
        # Safe landing points clear of dishes, chairs and wall fixtures.
        axis = 0 if w > d else 2
        for height in item.heights(p):
            for sign in (-1, 1):
                point = [x, y + height, z]
                point[axis] += sign * max(0, max(w, d) * 0.5 - 0.165)
                s.spec.setdefault("surfaces", []).append(point)
        if yaw % 180:
            w, d = d, w
        # Reflect around the centred model before the turn. The footprint and the +Z
        # front stay fixed. Colliders, mirror centres and interaction points follow.
        sx = (-1 if fx.get("mirror_x", False) else 1) * w / mw
        # A cupboard may stop short of the ceiling. A worktop never moves with it.
        sy = (p.get("top") or h) / NOMINAL_CEILING if item.tall and not p.get("metric") else 1
        if item.to_ceiling:
            p = dict(p, _top=h)
        with s.frame(x, base, z, yaw * pi / 180, scale=(sx, sy, d / md)):
            with s.frame(-cx, 0, -cz):
                item.build(s, p)
                extra = item.reach and item.reach(p)
                if extra:
                    s.solid(*extra, "shelf")
                if fx.get("id"):
                    s.placed[fx["id"]] = (s.origin, s.T, item, p, y)
    s.spec["_room"] = ""
    return p


def humanise(id):
    return id.replace("_", " ")


def prop(s, item_data):
    """Stand one prop on a fixture's named support, or freely on a floor."""
    item = get(item_data["type"], "prop")
    p = item.fill(item_data.get("style"), item_data.get("params"))
    p["label"] = label = item_data.get("label") or humanise(item_data["id"])
    dx, dy, dz = item_data.get("offset", (0, 0, 0))
    yaw = item_data.get("yaw_deg", 0) * pi / 180
    if item_data.get("on"):
        owner, slot = item_data["on"].split(".")
        origin, T, carrier, cp, _ = s.placed[owner]
        x, y, z = carrier.places(cp)[slot]
        at = V3(x + dx, y + dy, z + dz)
        state = (origin, T)
        if item_data.get("fit") != "support":
            # A metric prop keeps its own size and hand, whatever its carrier's scale.
            turn = T / np.linalg.norm(T, axis=0)
            if np.linalg.det(turn) < 0:
                turn = turn @ np.diag([-1, 1, 1])
            state, at = (origin + T @ at, turn), V3(0, 0, 0)
    else:
        x, z = item_data["pos"]
        state, at = (np.zeros(3), np.eye(3)), V3(x + dx, item_data["floor_y"] + dy, z + dz)
    with s.owned(item_data["id"], finish(item, item_data.get("finishes"))), s.at(state):
        name = None
        if item_data.get("movable"):
            grip = item_data.get("grip", item.grip)
            x, y, z = at
            name = s.movable(label, (x, y + grip, z), s.world_point(x, y, z)[1])
        with s.frame(*at, yaw, name=name):
            item.build(s, p)


def V3(x, y, z):
    return np.array([x, y, z], dtype=float)


def folds(openings):
    """How fine the curtains are when nobody says: all of them weigh what two would."""
    return min(1.0, max(0.4, (2 / max(1, sum(op.get("curtain") is not None for op in openings))) ** 0.5))


def opening(s, op, rooms, h, wall, detail=1.0):
    """Draw one opening in its wall's frame, with its curtain and landing."""
    cross = op["wall_axis"] == "x"
    w, c = op["width"], op["wall_coord"]
    x, z = (c, op["center"]) if cross else (op["center"], c)
    rect = next(
        r
        for r in rooms[op["from_room"]]
        if c in (r["min"][int(not cross)], r["max"][int(not cross)])
        and r["min"][int(cross)] <= op["center"] <= r["max"][int(cross)]
    )
    inward = (1 if c == rect["min"][int(not cross)] else -1) * (-1 if cross else 1)
    item = get(op["kind"], "opening")
    given = {k: op[k] for k in item.params if k in op}
    p = item.fill(op.get("style"), given)
    outside = op.get("to_room", "exterior") == "exterior"
    p.update(
        width=w,
        axis=op["wall_axis"],
        inward=inward,
        ceiling=h,
        wall=wall,
        entry=outside,
    )
    glazed = op["kind"] in ("window", "slider", "louver")
    frame = (x, 0, z, -pi / 2 if cross else 0)
    with s.owned(op["id"], finish(item, op.get("finishes"))):
        if op.get("curtain") is not None:
            soft = get("curtain")
            q = soft.fill(op["curtain"].get("style"), dict(detail=detail) | (op["curtain"].get("params") or {}))
            q.update(p | q, sill=p.get("sill", 0), height=p["height"], pane=p["style"])
            # The cassette of a zebra blind takes the place of a boxed head trim.
            p["pelmet"] = p.get("pelmet") and q["style"] != "zebra"
            # A curtain hangs from the ceiling just inside, which may be a lower box over the window.
            step = inward * 0.2 * (-1 if cross else 1)
            q["ceiling"] = min(headroom(rect, x + step * cross, z + step * (not cross), h), q["rail"] or h)
            # The rail runs on past the opening, and never into the wall beside it.
            free = [op["center"] - rect["min"][int(cross)], rect["max"][int(cross)] - op["center"]]
            q["reach"] = [min(w / 2 + q["beyond"], max(w / 2, f - wall / 2 - 0.02)) for f in free]
            with s.owned(op["id"], finish(soft, op["curtain"].get("finishes"))), s.frame(*frame):
                curtain(s, q)
        if glazed:
            s.spec["daylight"].append(
                [
                    x - 0.34 * inward * cross,
                    h * 0.68,
                    z + 0.34 * inward * (not cross),
                ]
            )
        with s.frame(*frame):
            skins(s, op, p, [(inward, rooms[op["from_room"]]), (-inward, rooms.get(op.get("to_room"), []))])
            item.build(s, p)
            if op.get("landing") is not None:
                q = get("landing").fill(None, op["landing"])
                q["ceiling"] = h
                # Outside the rooms, on the far side of the entrance.
                with s.frame(yaw=pi if inward > 0 else 0, name="Landing"):
                    landing(s, q)


def skins(s, op, p, sides):
    """Carry a room's tile, paper and skirting on over and under an opening in its wall."""
    pieces = []
    # The height of a rail is where it ends. Over it there is air, not wall.
    if op["kind"] != "balcony_rail" and p["ceiling"] - p.get("height", p["ceiling"]) > 0.002:
        pieces.append((p["height"], p["ceiling"], p["wall"] / 2))
    if op["kind"] == "window" and p["sill"]:
        pieces.append((0, p["sill"], p["wall"] / 2))
    for sign, rects in sides:
        skin = next((r["wall_tile"] or (r["walls"] if r["walls"] != "wall.paint" else None) for r in rects), None)
        for low, high, half in pieces if skin else ():
            with s.owned(None, {"tile.cool": skin}):
                tile_wainscot(s, dict(width=p["width"], y=(low + high) / 2, height=high - low, z=sign * (half + 0.004), depth=0.01))
        r = rects[0] if rects else None
        skirting = r and r["baseboard"]
        if r and skirting["height"] and r["indoors"] and not r["wall_tile"] and op["kind"] == "window" and p["sill"] > skirting["height"]:
            out = p["wall"] / 2 + 0.005 + (0.006 if r["walls"] != "wall.paint" else 0)
            with s.owned(None, {"joinery.dark": skirting["finish"]}):
                baseboard(s, dict(width=p["width"], y=r["floor_y"], z=sign * out, height=skirting["height"], depth=0.015))


def flatten(place, shell):
    """Rooms as rectangles with their finishes and lighting resolved."""
    flat = []
    for room in place["rooms"]:
        chosen = room.get("finishes", {})
        light = room.get("lighting", {})
        for rc in room.get("rects", [room]):
            flat.append(
                dict(
                    id=room["id"],
                    min=rc["min"],
                    max=rc["max"],
                    floor_y=room.get("floor_y", 0),
                    indoors=room.get("indoors", True),
                    floor=chosen.get("floor", "floor.main"),
                    walls=chosen.get("walls", "wall.paint"),
                    ceiling=chosen.get("ceiling", shell.get("ceiling_finish", "wall.paint")),
                    wall_tile=chosen.get("wall_tile"),
                    downlights=light.get("downlights", "auto"),
                    soffits=room.get("soffits", []),
                    cornice=room.get("cornice", True),
                    baseboard=skirting(shell, room),
                    downlight=shell.get("downlight", "deep"),
                )
            )
    return flat


def skirting(shell, room):
    """Height and finish of the skirting in one room: its own, else the shell's."""
    return dict(height=0.084, finish="joinery.dark") | shell.get("baseboard", {}) | room.get("baseboard", {})


def assemble(s, place):
    """Draw all rooms. ``place`` has passed ``place.validate``. Return its floor rectangles."""
    shell = place["shell"]
    h = shell["ceiling_height"]
    rects = flatten(place, shell)
    s.spec.update(
        ceiling_height=h, probes=[], daylight=[], curtains=[], rails=[], interactions=[]
    )
    s.spec["surfaces"] = []
    if "lamp_color" in shell:
        s.spec["lamp_color"] = shell["lamp_color"]
    fixtures, props = place.get("fixtures", []), place.get("props", [])
    rooms = {r["id"]: r for r in place["rooms"]}
    overhead = [f for f in fixtures if get(f["type"], "fixture", "part").ceiling]
    hung = set()

    def hang(r):
        for fx in overhead:
            x, z = fx["pos"]
            if (
                fx["id"] not in hung
                and fx["room"] == r["id"]
                and r["min"][0] <= x <= r["max"][0]
                and r["min"][1] <= z <= r["max"][1]
            ):
                hung.add(fx["id"])
                fixture(s, fx, r["floor_y"], headroom(r, x, z, h))

    for r in rects:
        room_slab(s, r, h, hang)
    boundaries(
        s,
        rects,
        place.get("openings", []),
        h,
        dict(
            wall_thickness=shell.get("wall_thickness", 0.12),
        ),
    )
    for room in place["rooms"]:
        accents(s, room, rects, place.get("openings", []), h, shell.get("wall_thickness", 0.12))
    trim = shell.get("cornice")
    crown(
        s,
        rects,
        place.get("openings", []),
        h,
        dict(
            wall_thickness=shell.get("wall_thickness", 0.12),
            cornice=trim and dict(get("cornice").fill(None, {k: v for k, v in trim.items() if k != "finish"}),
                                  finish=trim.get("finish", "joinery.white")),
        ),
    )
    by_room = {}
    for r in rects:
        by_room.setdefault(r["id"], []).append(r)
    detail = folds(place.get("openings", []))
    for op in place.get("openings", []):
        opening(s, op, by_room, h, shell.get("wall_thickness", 0.12), detail)
    for room in place["rooms"]:
        for strip in room.get("lighting", {}).get("strips", []):
            q = get("led_strip").fill(None, {k: strip[k] for k in ("reach", "power", "aim", "color") if k in strip})
            led_strip(s, dict(q, **{"from": strip["from"], "to": strip["to"]}))
    carried = {}
    for item in props:
        key = item["on"].split(".")[0] if item.get("on") else None
        carried.setdefault(key, []).append(item)
    for fx in fixtures:
        if fx["id"] not in hung:
            above = min(headroom(r, *fx["pos"], h) for r in by_room[fx["room"]])
            closed = snug(fx, by_room[fx["room"]], shell.get("wall_thickness", 0.12), above)
            fixture(s, closed, rooms[fx["room"]].get("floor_y", 0), above)
        for item in carried.get(fx["id"], []):
            prop(s, item)
    for item in carried.get(None, []):
        prop(s, dict(item, floor_y=rooms[item["room"]].get("floor_y", 0)))
    return rects
