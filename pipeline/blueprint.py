#!/usr/bin/env python3
"""Mirasa Blueprint-First Pipeline (`mirasa.blueprint/1`).

Supports rectangular AND multi-rect (L-shaped) rooms, mathematically validates
non-overlap, shared-wall doorway adjacency, and graph connectivity, and renders
a clean dimensioned 2D architectural blueprint PNG for 10-second verification.
`render_blueprint_svg` draws the same plan as resolution-independent SVG, with
a compact variant for minimaps.

CLI:
    python pipeline/blueprint.py <blueprint.json> <out.png> [out.svg]
    python pipeline/blueprint.py <blueprint.json> <out.svg>
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path
from xml.sax.saxutils import escape, quoteattr

from PIL import Image, ImageDraw, ImageFont


def _room_rects(room: dict) -> list[tuple[float, float, float, float]]:
    if "rects" in room:
        out = []
        for rc in room["rects"]:
            x0, z0 = float(rc["min"][0]), float(rc["min"][1])
            x1, z1 = float(rc["max"][0]), float(rc["max"][1])
            assert x1 > x0 and z1 > z0, f"Invalid rect in {room['id']}"
            out.append((x0, z0, x1, z1))
        return out
    x0, z0 = float(room["min"][0]), float(room["min"][1])
    x1, z1 = float(room["max"][0]), float(room["max"][1])
    assert x1 > x0 and z1 > z0, f"Invalid room bounds for {room['id']}"
    return [(x0, z0, x1, z1)]


def _room_area(room: dict) -> float:
    return sum((x1 - x0) * (z1 - z0) for x0, z0, x1, z1 in _room_rects(room))


def _room_bounds(room: dict) -> tuple[float, float, float, float]:
    rects = _room_rects(room)
    return (
        min(r[0] for r in rects),
        min(r[1] for r in rects),
        max(r[2] for r in rects),
        max(r[3] for r in rects),
    )


def _intersection(a, b):
    return max(0, min(a[2], b[2])-max(a[0], b[0])) * max(
        0, min(a[3], b[3])-max(a[1], b[1]))


def wardrobe_shelf(fx):
    """World X/Z centre and size of the open shelf bay at a wardrobe's end, in metres."""
    yaw = math.radians(fx.get("yaw_deg", 0))
    c, s = round(math.cos(yaw)), round(math.sin(yaw))
    w, d = fx["size"][::-1] if s else fx["size"]
    # BAY in foundation/atum/interior/furniture.py, as fractions of the 2.29 by .612 m model. The
    # bay lies within the cabinet, so the footprint check covers it.
    u = (-1 if fx.get("mirror_x") else 1) * w * 0.944 / 2.29
    v = d * (0.3005 - 0.306) / 0.612
    x, z = fx["pos"]
    size = [w * 0.3985 / 2.29, d * 0.595 / 0.612]
    return [x + c * u + s * v, z - s * u + c * v], size[::-1] if s else size


def _validate_handedness(fx, openings, room):
    kind = fx["type"]
    yaw = fx.get("yaw_deg", 0)
    if type(yaw) not in (int, float) or yaw % 90:
        raise ValueError(f"{kind} yaw_deg must be a quarter turn")
    if not isinstance(fx.get("mirror_x", False), bool):
        raise ValueError(f"{kind} mirror_x must be boolean")
    if "drain_side" in fx and (
        kind != "rain_shower" or fx["drain_side"] not in ("left", "right")
    ):
        raise ValueError("drain_side requires a rain_shower and left or right")
    if "shelf_door" in fx and (kind != "wardrobe" or "mirror_x" not in fx):
        raise ValueError("shelf_door requires a wardrobe with explicit mirror_x")
    if kind != "wardrobe":
        return
    if "shelf_door" not in fx:
        return
    (x, z), _ = wardrobe_shelf(fx)
    doors = [op for op in openings if op["id"] == fx["shelf_door"]]
    if (
        not isinstance(fx["shelf_door"], str)
        or not fx["shelf_door"]
        or len(doors) != 1
        or doors[0].get("kind") != "door"
        or room["id"] not in (doors[0]["from_room"], doors[0].get("to_room"))
    ):
        raise ValueError(f"Invalid shelf_door for {room['id']}")
    door = doors[0]
    # Compare the two possible shelf centres along the wardrobe's width.
    axis = 1 if yaw % 180 else 0
    mid = fx["pos"][axis]
    target = door["wall_coord"] if door["wall_axis"] == "xz"[axis] else door["center"]
    if ((x, z)[axis] - mid) * (target - mid) <= 0:
        raise ValueError(f"Wardrobe shelf must be at the end nearer {door['id']}")


def _validate_footprints(bp, rooms):
    # Non-overlapping pieces let us test coverage against the union, even
    # when a fixture bridges two rectangles or straddles a concave corner.
    for rid, room in rooms.items():
        parts = _room_rects(room)
        connected = {0}
        for i, a in enumerate(parts):
            if any(_intersection(a, b) > 1e-7 for b in parts[:i]):
                raise ValueError(f"Overlapping pieces in {rid}")
        while True:
            before = len(connected)
            for i, a in enumerate(parts):
                for j in tuple(connected):
                    b = parts[j]
                    dx = min(a[2], b[2])-max(a[0], b[0])
                    dz = min(a[3], b[3])-max(a[1], b[1])
                    if min(dx, dz) >= -1e-7 and max(dx, dz) > 1e-7:
                        connected.add(i)
            if len(connected) == before:
                break
        if len(connected) != len(parts):
            raise ValueError(f"Disconnected pieces in {rid}")

    for fx in bp.get("fixtures", []):
        x, z = fx["pos"]
        w, d = fx["size"]
        rid = fx["room"]
        box = x-w/2, z-d/2, x+w/2, z+d/2
        if rid not in rooms or not all(map(math.isfinite, box)) or min(w, d) <= 0:
            raise ValueError(f"Invalid fixture in {rid}")
        covered = sum(_intersection(box, r) for r in _room_rects(rooms[rid]))
        if abs(covered - w*d) > 1e-5 * (w+d):
            raise ValueError(f"{fx['type']} outside {rid}")
        _validate_handedness(fx, bp.get("openings", []), rooms[rid])


def validate_blueprint(bp: dict) -> dict:
    assert bp.get("schema") == "mirasa.blueprint/1", "Unsupported blueprint schema"
    rooms = {r["id"]: r for r in bp.get("rooms", [])}
    assert rooms, "Blueprint must define at least one room"

    if len(rooms) != len(bp["rooms"]):
        raise ValueError("Duplicate room ID")
    _validate_footprints(bp, rooms)

    # 1. Check no non-trivial overlap between distinct rooms
    room_list = list(rooms.values())
    for i in range(len(room_list)):
        for j in range(i + 1, len(room_list)):
            for ax0, az0, ax1, az1 in _room_rects(room_list[i]):
                for bx0, bz0, bx1, bz1 in _room_rects(room_list[j]):
                    ox = min(ax1, bx1) - max(ax0, bx0)
                    oz = min(az1, bz1) - max(az0, bz0)
                    if ox > 1e-6 and oz > 1e-6:
                        raise ValueError(
                            f"Rooms '{room_list[i]['id']}' and '{room_list[j]['id']}' overlap by {ox:.2f}m x {oz:.2f}m"
                        )

    # 2. Validate every interior opening lies on a real shared boundary between a rect of from_room and a rect of to_room
    adjacency: dict[str, set[str]] = {rid: set() for rid in rooms}
    for op in bp.get("openings", []):
        r_from = op["from_room"]
        r_to = op.get("to_room")
        assert r_from in rooms, f"Opening {op['id']} references unknown room {r_from}"
        if r_to is None or r_to == "exterior":
            continue
        assert r_to in rooms, f"Opening {op['id']} references unknown room {r_to}"
        axis = op["wall_axis"]
        coord = float(op["wall_coord"])
        center = float(op["center"])
        half_w = float(op["width"]) * 0.5
        eps = 1e-5
        matched = False
        for ax0, az0, ax1, az1 in _room_rects(rooms[r_from]):
            for bx0, bz0, bx1, bz1 in _room_rects(rooms[r_to]):
                if axis == "x":
                    touches_a = abs(ax0 - coord) < eps or abs(ax1 - coord) < eps
                    touches_b = abs(bx0 - coord) < eps or abs(bx1 - coord) < eps
                    lo, hi = max(az0, bz0), min(az1, bz1)
                else:
                    touches_a = abs(az0 - coord) < eps or abs(az1 - coord) < eps
                    touches_b = abs(bz0 - coord) < eps or abs(bz1 - coord) < eps
                    lo, hi = max(ax0, bx0), min(ax1, bx1)
                if touches_a and touches_b and center - half_w >= lo - eps and center + half_w <= hi + eps:
                    matched = True
                    break
            if matched:
                break
        if not matched:
            raise ValueError(
                f"Opening '{op['id']}' ({r_from} <-> {r_to}) does not fit a shared {axis}={coord} wall"
            )
        if op.get("kind") in ("window", "louver", "balcony_rail"):
            continue
        adjacency[r_from].add(r_to)
        adjacency[r_to].add(r_from)

    # 3. Verify full room graph connectivity
    start = room_list[0]["id"]
    visited = {start}
    stack = [start]
    while stack:
        cur = stack.pop()
        for nxt in adjacency[cur]:
            if nxt not in visited:
                visited.add(nxt)
                stack.append(nxt)
    missing = set(rooms.keys()) - visited
    if missing:
        raise ValueError(f"Disconnected rooms in blueprint graph: {sorted(missing)}")

    return {
        "ok": True,
        "rooms": len(room_list),
        "openings": len(bp.get("openings", [])),
        "fixtures": len(bp.get("fixtures", [])),
        "total_sqm": round(sum(_room_area(r) for r in room_list), 1),
    }


# A v2 archetype under the name the v1 checks and drawings know it by.
V1_TYPES = {"basin_mirror": "vanity_mirror", "shower": "rain_shower"}
V1_KINDS = {"slider": "sliding_balcony"}


def to_v1(unit: dict) -> dict:
    """A `mirasa.unit-blueprint/2` seen as a v1 plan, for the shared checks and drawings.

    It carries geometry, names and the wardrobe's open end only. Nothing reads finishes,
    evidence rows or private identity from it.
    """
    fixtures = []
    for fx in unit.get("fixtures", []):
        # A plan is cut at a metre: nothing on the ceiling, and nothing flat on a wall.
        if fx["type"] in ("ac_cassette", "pendant", "ceiling_panel", "picture", "wall_panel"):
            continue
        params = fx.get("params", {})
        kind = V1_TYPES.get(fx["type"], fx["type"])
        # Without an open end there is no shelf bay to draw.
        if kind == "wardrobe" and params.get("shelf_return") == "none":
            kind = "cabinet"
        item = dict(
            id=fx["id"], type=kind, room=fx["room"], pos=fx["pos"], size=fx["size"],
            yaw_deg=fx.get("yaw_deg", 0), label=fx.get("label", ""),
        )
        if "mirror_x" in fx:
            item["mirror_x"] = fx["mirror_x"]
        fixtures.append(item)
    rooms = []
    for room in unit["rooms"]:
        item = {k: room[k] for k in ("id", "min", "max", "rects", "floor_y", "indoors", "label_pos") if k in room}
        rooms.append(dict(item, name=room["name"]["en"]))
    openings = []
    for op in unit.get("openings", []):
        item = {k: op[k] for k in ("id", "from_room", "to_room", "wall_axis", "wall_coord", "center", "width", "hinge", "swing_dir") if k in op}
        openings.append(dict(item, kind=V1_KINDS.get(op["kind"], op["kind"])))
    evidence = unit["evidence"]
    return {
        "schema": "mirasa.blueprint/1",
        "site": {"id": unit["unit"]["id"], "title": unit["unit"]["title"]["en"]},
        "ceiling_height": unit["shell"]["ceiling_height"],
        "rooms": rooms,
        "openings": openings,
        "fixtures": fixtures,
        "evidence": {
            "dimensions": evidence.get("scale", {}).get("dimensions", "estimated"),
            "plan": evidence["plan"]["status"],
        },
    }


def _load_font(size: int):
    for cand in [
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/System/Library/Fonts/SFNS.ttf",
    ]:
        if Path(cand).exists():
            try:
                return ImageFont.truetype(cand, size)
            except Exception:
                pass
    return ImageFont.load_default()


def _free_spot(rects, size, taken):
    """The middle of a label inside one of ``rects`` that covers least, nearest the centre."""
    best = None
    for x0, y0, x1, y1 in sorted(rects, key=lambda r: (r[0] - r[2]) * (r[3] - r[1])):
        mx, my = (x0 + x1) / 2, (y0 + y1) / 2
        room = max(0, (x1 - x0 - size[0]) / 2 - 6), max(0, (y1 - y0 - size[1]) / 2 - 6)
        for i in range(-4, 5):
            for j in range(-4, 5):
                x, y = mx + room[0] * i / 4, my + room[1] * j / 4
                box = (x - size[0] / 2, y - size[1] / 2, x + size[0] / 2, y + size[1] / 2)
                cost = sum(_intersection(box, t) for t in taken) + 0.5 * math.hypot(x - mx, y - my)
                if best is None or cost < best[0]:
                    best = cost, (x, y)
    return best[1]


def render_blueprint_png(bp: dict, out_png: Path, *, show_shelves=False, marks=()) -> None:
    """Draw the plan. `marks` labels plan points as (x, z, text), for a handedness review."""
    W, H = 1600, 1180
    img = Image.new("RGB", (W, H), (15, 22, 34))
    draw = ImageDraw.Draw(img)

    xs = [v for r in bp["rooms"] for rc in _room_rects(r) for v in (rc[0], rc[2])]
    zs = [v for r in bp["rooms"] for rc in _room_rects(r) for v in (rc[1], rc[3])]
    min_x, max_x = min(xs) - 2.4, max(xs) + 2.4
    min_z, max_z = min(zs) - 3.6, max(zs) + 1.4

    margin_x, top_bar, bottom_bar = 70, 95, 75
    avail_w = W - 2 * margin_x
    avail_h = H - top_bar - bottom_bar
    scale = min(avail_w / (max_x - min_x), avail_h / (max_z - min_z))
    ox = margin_x + (avail_w - (max_x - min_x) * scale) * 0.5 - min_x * scale
    oz = top_bar + (avail_h - (max_z - min_z) * scale) * 0.5 - min_z * scale

    def px(x: float, z: float) -> tuple[float, float]:
        return (ox + x * scale, oz + z * scale)

    for gx in range(int(math.floor(min_x)), int(math.ceil(max_x)) + 1):
        draw.line([px(gx, min_z), px(gx, max_z)], fill=(24, 36, 54), width=1)
    for gz in range(int(math.floor(min_z)), int(math.ceil(max_z)) + 1):
        draw.line([px(min_x, gz), px(max_x, gz)], fill=(24, 36, 54), width=1)

    font_title = _load_font(26)
    font_sub = _load_font(15)
    font_room = _load_font(16)
    font_dim = _load_font(13)
    font_small = _load_font(12)

    site = bp.get("site", {})
    draw.text((34, 22), f"MIRASA BLUEPRINT · {site.get('title', 'Unit')}", fill=(240, 245, 252), font=font_title)
    said = bp.get("evidence", {})
    if "plan" in said:
        # Seen from a unit, which keeps its address and floor to itself.
        facts = f"{said['plan'].capitalize()} plan  |  {said['dimensions']} dimensions  |  1 m grid"
    else:
        facts = f"{site.get('address', '')}  |  Floor {site.get('floor', '?')}  |  Schema: {bp['schema']}  |  Scale: 1m grid"
    draw.text((34, 56), facts, fill=(146, 173, 206), font=font_sub)

    # Exterior clear view corridor
    bal_room = next((r for r in bp["rooms"] if r["id"] == "balcony"), None)
    if bal_room and bp.get("exterior", {}).get("view_corridor"):
        bx0, bz0, bx1, _ = _room_bounds(bal_room)
        bx_mid = 0.5 * (bx0 + bx1)
        cone = [
            px(bx0, bz0),
            px(bx1, bz0),
            px(bx_mid + 3.4, min_z + 0.15),
            px(bx_mid - 3.4, min_z + 0.15),
        ]
        draw.polygon(cone, fill=(22, 54, 62), outline=(72, 198, 178))
        draw.text(
            px(bx_mid - 2.35, min_z + 0.45),
            "ESTIMATED VIEW CORRIDOR\n(Green Lawn · Courtyard 48m Below · Distant Horizon)",
            fill=(128, 232, 210),
            font=font_dim,
        )
        for label, fx0, fx1 in [
            ("FLANKING WING\n(Left edge only)", min_x + 0.2, bx0 - 2.1),
            ("FLANKING WING\n(Right edge only)", bx1 + 2.1, max_x - 0.2),
        ]:
            if fx1 > fx0 + 0.4:
                r0, r1 = px(fx0, min_z + 0.2), px(fx1, bz0 - 0.3)
                draw.rectangle([r0, r1], fill=(32, 42, 58), outline=(100, 122, 152), width=2)
                draw.text((r0[0] + 10, r0[1] + 14), label, fill=(165, 185, 210), font=font_small)

    palette = {
        "living": (32, 49, 72),
        "balcony": (26, 58, 66),
        "foyer": (36, 54, 70),
        "kitchen": (42, 56, 74),
        "loggia": (28, 52, 60),
        "master_bed": (40, 46, 74),
        "master_wc": (56, 46, 56),
        "bed2": (36, 50, 74),
        "common_wc": (44, 48, 56),
    }

    # Draw room outlines first, then fill interiors cleanly so multi-rect L-rooms have no internal wall seam
    for r in bp["rooms"]:
        fill = palette.get(r["id"], (34, 48, 68))
        for x0, z0, x1, z1 in _room_rects(r):
            draw.rectangle([px(x0, z0), px(x1, z1)], fill=fill, outline=(224, 236, 250), width=4)
    for r in bp["rooms"]:
        rects = _room_rects(r)
        if len(rects) > 1:
            fill = palette.get(r["id"], (34, 48, 68))
            for i in range(len(rects)):
                ax0, az0, ax1, az1 = rects[i]
                for j in range(i + 1, len(rects)):
                    bx0, bz0, bx1, bz1 = rects[j]
                    if abs(az1 - bz0) < 0.05 or abs(bz1 - az0) < 0.05:
                        z = az1 if abs(az1 - bz0) < 0.05 else bz1
                        lo, hi = max(ax0, bx0), min(ax1, bx1)
                        if hi > lo + 0.1:
                            p0, p1 = px(lo, z), px(hi, z)
                            draw.line([(p0[0] + 4, p0[1]), (p1[0] - 4, p1[1])], fill=fill, width=9)

                    if abs(ax1 - bx0) < 1e-6 or abs(bx1 - ax0) < 1e-6:
                        x = ax1 if abs(ax1 - bx0) < 1e-6 else bx1
                        lo, hi = max(az0, bz0), min(az1, bz1)
                        if hi > lo:
                            draw.line([px(x, lo + .04), px(x, hi - .04)], fill=fill, width=9)

    # Fixtures
    for fx in bp.get("fixtures", []):
        cx, cz = float(fx["pos"][0]), float(fx["pos"][1])
        fw, fd = float(fx["size"][0]), float(fx["size"][1])
        p0, p1 = px(cx - fw * 0.5, cz - fd * 0.5), px(cx + fw * 0.5, cz + fd * 0.5)
        draw.rectangle([p0, p1], fill=(54, 76, 104), outline=(156, 192, 228), width=2)
        if show_shelves and fx["type"] == "wardrobe":
            (sx, sz), (sw, sd) = wardrobe_shelf(fx)
            draw.rectangle([px(sx-sw/2, sz-sd/2), px(sx+sw/2, sz+sd/2)],
                           fill=(128, 84, 58), outline=(240, 194, 140), width=2)
        label = fx.get("label", fx["type"])
        x,y = px(cx,cz)
        if draw.textlength(label, font=font_small) > p1[0]-p0[0]-2:
            label = {"console":"C", "vanity_mirror":"S", "tv":"", "vanity":"D"}.get(fx["type"],label)
        draw.text((x,y),label,anchor="mm",fill=(215,232,248),font=font_small)
        if fx["type"] in ("toilet", "vanity_mirror", "rain_shower") and "yaw_deg" in fx:
            angle = math.radians(fx["yaw_deg"])
            dx, dz = math.sin(angle), math.cos(angle)
            tx,ty = px(cx+dx*fw/2,cz+dz*fd/2)
            draw.line([(tx-dz*8,ty+dx*8),(tx+dz*8,ty-dx*8)],fill=(100,226,211),width=4)

    # Openings
    for op in bp.get("openings", []):
        axis = op["wall_axis"]
        coord = float(op["wall_coord"])
        center = float(op["center"])
        w = float(op["width"])
        kind = op.get("kind", "door")
        if axis == "x":
            p0, p1 = px(coord, center - w * 0.5), px(coord, center + w * 0.5)
        else:
            p0, p1 = px(center - w * 0.5, coord), px(center + w * 0.5, coord)

        if kind in ("window", "sliding_balcony", "balcony_rail", "louver"):
            col = (94, 214, 242) if kind != "balcony_rail" else (126, 230, 190)
            draw.line([p0, p1], fill=col, width=7)
        elif kind == "arch":
            draw.line([p0, p1], fill=(34, 52, 72), width=7)
            draw.line([p0, p1], fill=(110, 165, 215), width=2)
        else:
            draw.line([p0, p1], fill=(15, 22, 34), width=7)
            draw.line([p0, p1], fill=(242, 186, 86), width=3)
            swing = float(op.get("swing_dir", 1.0))
            hinge = op.get("hinge", -1)
            p0 = p1 if hinge == 1 else p0
            if axis == "x":
                leaf_end = px(coord + swing * w, center + hinge * w * 0.5)
            else:
                leaf_end = px(center + hinge * w * 0.5, coord + swing * w)
            draw.line([p0, leaf_end], fill=(242, 186, 86), width=2)

    # Highlight direct sightline arrows for key doors (Master Door -> Master WC Door)
    m_door = next((o for o in bp["openings"] if o["id"] == "living_master"), None)
    wc_door = next((o for o in bp["openings"] if o["id"] == "master_to_wc"), None)
    if m_door and wc_door and m_door["wall_axis"] == "x" and wc_door["wall_axis"] == "x":
        p_a = px(m_door["wall_coord"] - 0.15, m_door["center"])
        p_b = px(wc_door["wall_coord"] + 0.15, wc_door["center"])
        draw.line([p_a, p_b], fill=(255, 210, 110), width=2)

    # Room labels, clear of fixtures and marks where the room has the space
    taken = []
    for fx in bp.get("fixtures", []):
        (cx, cz), (w, d) = fx["pos"], fx["size"]
        taken.append(px(cx - w / 2, cz - d / 2) + px(cx + w / 2, cz + d / 2))
    spots = []
    for x, z, text in marks:
        cx, cz = px(x, z)
        wide = draw.textlength(text, font=font_small)
        # Beside its dot, on the first side where it covers no other mark.
        sides = [(8, -6), (-8 - wide, -6), (-wide / 2, 8), (-wide / 2, -20)]
        boxes = [(cx + a, cz + b, cx + a + wide, cz + b + 13) for a, b in sides]
        box = min(boxes, key=lambda b: sum(_intersection(b, other) for other in spots))
        spots += [box, (cx - 5, cz - 5, cx + 5, cz + 5)]
    taken += spots
    for r in bp["rooms"]:
        rects = _room_rects(r)
        area = _room_area(r)
        lp = r.get("label_pos")
        lbl = f"{r['name']}"
        dims = f"{area:.1f} m²"
        tw = max(len(lbl) * 9, len(dims) * 8) + 18
        if lp:
            cx, cz = px(lp[0], lp[1])
        elif not marks:
            x0, z0, x1, z1 = max(rects, key=lambda rc: (rc[2] - rc[0]) * (rc[3] - rc[1]))
            cx, cz = px((x0 + x1) * 0.5, (z0 + z1) * 0.5)
        else:
            cx, cz = _free_spot([px(a, b) + px(c, d) for a, b, c, d in rects], (tw, 38), taken)
        draw.rounded_rectangle(
            [cx - tw * 0.5, cz - 18, cx + tw * 0.5, cz + 20],
            radius=6,
            fill=(14, 21, 33),
            outline=(90, 122, 158),
            width=1,
        )
        draw.text((cx - tw * 0.5 + 9, cz - 14), lbl, fill=(248, 250, 255), font=font_room)
        draw.text((cx - tw * 0.5 + 9, cz + 4), dims, fill=(144, 184, 226), font=font_dim)

    for (x, z, text), box in zip(marks, spots[::2]):
        cx, cz = px(x, z)
        draw.ellipse([cx - 5, cz - 5, cx + 5, cz + 5], fill=(255, 96, 88), outline=(15, 22, 34))
        draw.text(box[:2], text, fill=(255, 178, 170), font=font_small, stroke_width=2, stroke_fill=(15, 22, 34))

    ly = H - 46
    legend = [
        ((242, 186, 86), "Doorway (with swing)"),
        ((110, 165, 215), "Open Passage / Arch"),
        ((94, 214, 242), "Window / Glass / Louvers"),
        ((126, 230, 190), "Balcony Rail / Clear View"),
    ]
    lx = 34
    for col, txt in legend:
        draw.rectangle([lx, ly + 3, lx + 18, ly + 15], fill=col)
        draw.text((lx + 26, ly), txt, fill=(195, 212, 230), font=font_dim)
        lx += 265

    out_png.parent.mkdir(parents=True, exist_ok=True)
    if bp.get("evidence"):
        draw.text((lx,ly), "Teal = fixture front   ·   S = sink   ·   C = console",
                  fill=(128,232,210), font=font_dim)
    img.save(out_png)


ROOM_PALETTE = {
    "living": (32, 49, 72),
    "balcony": (26, 58, 66),
    "foyer": (36, 54, 70),
    "kitchen": (42, 56, 74),
    "loggia": (28, 52, 60),
    "master_bed": (40, 46, 74),
    "master_wc": (56, 46, 56),
    "bed2": (36, 50, 74),
    "common_wc": (44, 48, 56),
}
GLAZED_KINDS = ("window", "sliding_balcony", "balcony_rail", "louver")


def _hex(rgb: tuple) -> str:
    return "#%02x%02x%02x" % tuple(rgb)


def render_blueprint_svg(bp: dict, out_svg: Path | None = None, compact: bool = False) -> str:
    """The blueprint as SVG text, written to `out_svg` when given.

    One unit of the drawing is one centimetre, so it stays crisp at any size.
    Every room is a `<g class="room" data-room-id="...">` and every opening a
    `<g class="opening" data-opening-id="...">`, so a viewer can highlight the
    room the visitor is standing in. `compact=True` drops the title, grid,
    legend, fixtures and exterior for use as a minimap.
    """
    scale = 100.0  # drawing units per metre
    xs = [v for r in bp["rooms"] for rc in _room_rects(r) for v in (rc[0], rc[2])]
    zs = [v for r in bp["rooms"] for rc in _room_rects(r) for v in (rc[1], rc[3])]
    pad = (0.35, 0.35, 0.35, 0.35) if compact else (2.4, 4.6, 2.4, 2.2)  # left, top, right, bottom in metres
    min_x, max_x = min(xs) - pad[0], max(xs) + pad[2]
    min_z, max_z = min(zs) - pad[1], max(zs) + pad[3]
    W, H = (max_x - min_x) * scale, (max_z - min_z) * scale
    wall = 9.0

    def px(x: float, z: float) -> tuple[float, float]:
        return (round((x - min_x) * scale, 1), round((z - min_z) * scale, 1))

    def line(a, b, color, width, extra="") -> str:
        return f'<line x1="{a[0]}" y1="{a[1]}" x2="{b[0]}" y2="{b[1]}" stroke="{color}" stroke-width="{width}"{extra}/>'

    site = bp.get("site", {})
    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W:.0f} {H:.0f}" width="{W:.0f}" height="{H:.0f}" '
        f'preserveAspectRatio="xMidYMid meet" font-family="Helvetica, Arial, sans-serif" data-schema={quoteattr(bp["schema"])} '
        f'data-origin-x="{-min_x * scale:.1f}" data-origin-z="{-min_z * scale:.1f}" data-units-per-metre="{scale:.0f}">',
        f"<title>{escape(site.get('title', 'Mirasa blueprint'))}</title>",
        f'<rect width="{W:.0f}" height="{H:.0f}" fill="{_hex((15, 22, 34))}"/>',
    ]

    if not compact:
        out.append('<g class="grid" stroke="#18243a" stroke-width="2">')
        for gx in range(math.ceil(min_x), math.floor(max_x) + 1):
            a, b = px(gx, min_z), px(gx, max_z)
            out.append(f'<line x1="{a[0]}" y1="{a[1]}" x2="{b[0]}" y2="{b[1]}"/>')
        for gz in range(math.ceil(min_z), math.floor(max_z) + 1):
            a, b = px(min_x, gz), px(max_x, gz)
            out.append(f'<line x1="{a[0]}" y1="{a[1]}" x2="{b[0]}" y2="{b[1]}"/>')
        out.append("</g>")
        out.append(f'<text x="60" y="78" font-size="38" font-weight="700" fill="#f0f5fc">MIRASA BLUEPRINT · {escape(site.get("title", "Unit"))}</text>')
        out.append(f'<text x="60" y="118" font-size="22" fill="#92adce">{escape(site.get("address", ""))}</text>')
        out.append(f'<text x="60" y="150" font-size="22" fill="#92adce">Floor {escape(str(site.get("floor", "?")))}  |  Schema: {escape(bp["schema"])}  |  Scale: 1 m grid</text>')

        # Exterior: only what the blueprint actually states about the view.
        corridor = bp.get("exterior", {}).get("view_corridor", {})
        balcony = next((r for r in bp["rooms"] if r["id"] == "balcony"), None)
        half = corridor.get("clear_center_half_angle_deg")
        if balcony and half:
            bx0, bz0, bx1, _ = _room_bounds(balcony)
            top = min_z + 1.9  # below the title block
            reach = bz0 - top
            spread = min(reach * math.tan(math.radians(min(float(half), 75.0))), 0.5 * (max_x - min_x))
            cone = [px(bx0, bz0), px(bx1, bz0), px(bx1 + spread, top), px(bx0 - spread, top)]
            out.append(f'<polygon class="view-corridor" points="{" ".join(f"{p[0]},{p[1]}" for p in cone)}" fill="#16363e" stroke="#48c6b2" stroke-width="3"/>')
            tx, ty = px(0.5 * (bx0 + bx1), top + 0.5)
            label = ("Estimated " if corridor.get("status") == "estimated" else "") + f"OPEN VIEW ±{float(half):g}°"
            if corridor.get("courtyard_drop_m"):
                label += f" · {float(corridor['courtyard_drop_m']):.0f} m drop"
            far = corridor.get("distant_skyline_min_dist_m") or corridor.get("nearest_center_blocker_m")
            if far:
                label += f" · first building ahead {float(far):.0f} m"
            out.append(f'<text x="{tx}" y="{ty}" font-size="26" fill="#80e8d2" text-anchor="middle">{escape(label)}</text>')
        elif balcony:
            bx0, bz0, bx1, _ = _room_bounds(balcony)
            tx, ty = px(0.5 * (bx0 + bx1), bz0 - 0.6)
            note = "VIEW BLOCKED ON AXIS" if half == 0 else "EXTERIOR UNVERIFIED"
            out.append(f'<text x="{tx}" y="{ty}" font-size="26" fill="#ff8a65" text-anchor="middle">{note}</text>')

    # Rooms: walls first, then seams between the rects of one room painted out.
    for r in bp["rooms"]:
        fill = _hex(ROOM_PALETTE.get(r["id"], (34, 48, 68)))
        rects = _room_rects(r)
        out.append(
            f'<g class="room" data-room-id={quoteattr(r["id"])} data-name={quoteattr(r.get("name", r["id"]))} '
            f'data-area-sqm="{_room_area(r):.2f}" data-indoors="{str(bool(r.get("indoors", True))).lower()}">'
        )
        for x0, z0, x1, z1 in rects:
            a, b = px(x0, z0), px(x1, z1)
            out.append(f'<rect x="{a[0]}" y="{a[1]}" width="{b[0] - a[0]:.1f}" height="{b[1] - a[1]:.1f}" fill="{fill}" stroke="#e0ecfa" stroke-width="{wall}"/>')
        for i, (ax0, az0, ax1, az1) in enumerate(rects):
            for bx0, bz0, bx1, bz1 in rects[i + 1 :]:
                for z in (az0, az1):
                    lo, hi = max(ax0, bx0), min(ax1, bx1)
                    if (abs(z - bz0) < 0.05 or abs(z - bz1) < 0.05) and hi > lo + 0.1:
                        a, b = px(lo, z), px(hi, z)
                        out.append(line((a[0] + wall / 2, a[1]), (b[0] - wall / 2, b[1]), fill, wall + 3))
                for x in (ax0, ax1):
                    lo, hi = max(az0, bz0), min(az1, bz1)
                    if (abs(x - bx0) < 0.05 or abs(x - bx1) < 0.05) and hi > lo + 0.1:
                        a, b = px(x, lo), px(x, hi)
                        out.append(line((a[0], a[1] + wall / 2), (b[0], b[1] - wall / 2), fill, wall + 3))
        out.append("</g>")

    if not compact:
        out.append('<g class="fixtures">')
        for fx in bp.get("fixtures", []):
            cx, cz = float(fx["pos"][0]), float(fx["pos"][1])
            fw, fd = float(fx["size"][0]), float(fx["size"][1])
            a, b = px(cx - fw * 0.5, cz - fd * 0.5), px(cx + fw * 0.5, cz + fd * 0.5)
            out.append(
                f'<g class="fixture" data-type={quoteattr(fx["type"])} data-room={quoteattr(fx.get("room", ""))}>'
                f'<rect x="{a[0]}" y="{a[1]}" width="{b[0] - a[0]:.1f}" height="{b[1] - a[1]:.1f}" fill="#364c68" stroke="#9cc0e4" stroke-width="3"/>'
                f'<text x="{a[0] + 8}" y="{a[1] + 24}" font-size="20" fill="#d7e8f8">{escape(fx.get("label", fx["type"]))}</text></g>'
            )
            if fx["type"] == "wardrobe":
                (sx, sz), (sw, sd) = wardrobe_shelf(fx)
                lo, hi = px(sx-sw/2, sz-sd/2), px(sx+sw/2, sz+sd/2)
                out.append(f'<rect class="shelf" x="{lo[0]}" y="{lo[1]}" width="{hi[0]-lo[0]:.1f}" height="{hi[1]-lo[1]:.1f}" fill="#80543a" stroke="#f0c28c"/>')
        out.append("</g>")

    out.append('<g class="openings" stroke-linecap="butt">')
    for op in bp.get("openings", []):
        axis, coord, center, w = op["wall_axis"], float(op["wall_coord"]), float(op["center"]), float(op["width"])
        kind = op.get("kind", "door")
        if axis == "x":
            a, b = px(coord, center - w * 0.5), px(coord, center + w * 0.5)
        else:
            a, b = px(center - w * 0.5, coord), px(center + w * 0.5, coord)
        out.append(
            f'<g class="opening" data-opening-id={quoteattr(op["id"])} data-kind={quoteattr(kind)} '
            f'data-from={quoteattr(op["from_room"])} data-to={quoteattr(str(op.get("to_room") or "exterior"))}>'
        )
        if kind in GLAZED_KINDS:
            out.append(line(a, b, "#7ee6be" if kind == "balcony_rail" else "#5ed6f2", wall + 5))
        elif kind == "arch":
            out.append(line(a, b, "#223448", wall + 5))
            out.append(line(a, b, "#6ea5d7", 4, ' stroke-dasharray="14 10"'))
        else:
            out.append(line(a, b, "#0f1622", wall + 5))
            out.append(line(a, b, "#f2ba56", 5))
            swing = float(op.get("swing_dir", 1.0))
            reverse = op.get("hinge", -1) == 1
            if reverse:
                a, b = b, a
            radius = w * scale
            if axis == "x":
                tip = (a[0] + swing * radius, a[1])
                sweep = 1 if swing < 0 else 0
            else:
                tip = (a[0], a[1] + swing * radius)
                sweep = 1 if swing > 0 else 0
            if reverse:
                sweep = 1 - sweep
            out.append(line(a, tip, "#f2ba56", 4))
            out.append(f'<path d="M {tip[0]:.1f} {tip[1]:.1f} A {radius:.1f} {radius:.1f} 0 0 {sweep} {b[0]} {b[1]}" fill="none" stroke="#f2ba56" stroke-width="2" stroke-dasharray="8 8"/>')
        out.append("</g>")
    out.append("</g>")

    out.append('<g class="labels" text-anchor="middle">')
    for r in bp["rooms"]:
        x0, z0, x1, z1 = max(_room_rects(r), key=lambda rc: (rc[2] - rc[0]) * (rc[3] - rc[1]))
        lp = r.get("label_pos")
        cx, cz = px(lp[0], lp[1]) if lp else px((x0 + x1) * 0.5, (z0 + z1) * 0.5)
        if compact:
            out.append(f'<text x="{cx}" y="{cz + 8}" font-size="24" fill="#f8faff" data-room-id={quoteattr(r["id"])}>{escape(r["name"])}</text>')
            continue
        name, dims = r["name"], f"{_room_area(r):.1f} m²"
        tw = max(len(name) * 16, len(dims) * 14) + 30
        out.append(f'<rect x="{cx - tw / 2:.1f}" y="{cz - 38:.1f}" width="{tw}" height="76" rx="10" fill="#0e1521" stroke="#5a7a9e" stroke-width="2"/>')
        out.append(f'<text x="{cx}" y="{cz - 6:.1f}" font-size="28" font-weight="700" fill="#f8faff">{escape(name)}</text>')
        out.append(f'<text x="{cx}" y="{cz + 26:.1f}" font-size="22" fill="#90b8e2">{escape(dims)}</text>')
    out.append("</g>")

    if not compact:
        lx, ly = 60.0, H - 70.0
        out.append('<g class="legend" font-size="24" fill="#c3d4e6">')
        for color, text in (("#f2ba56", "Doorway (with swing)"), ("#6ea5d7", "Open passage / arch"), ("#5ed6f2", "Window / glass / louvers"), ("#7ee6be", "Balcony rail")):
            out.append(f'<rect x="{lx:.0f}" y="{ly - 20:.0f}" width="34" height="22" fill="{color}"/><text x="{lx + 48:.0f}" y="{ly:.0f}">{text}</text>')
            lx += 110 + len(text) * 13
        out.append("</g>")

    out.append("</svg>")
    svg = "\n".join(out) + "\n"
    if out_svg is not None:
        Path(out_svg).parent.mkdir(parents=True, exist_ok=True)
        Path(out_svg).write_text(svg, encoding="utf-8")
    return svg


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__.split("CLI:")[1].rstrip())
    bp_path = Path(sys.argv[1])
    outputs = [Path(a) for a in sys.argv[2:]]
    bp = json.loads(bp_path.read_text())
    stats = validate_blueprint(bp)
    for out in outputs:
        if out.suffix.lower() == ".svg":
            render_blueprint_svg(bp, out)
        else:
            render_blueprint_png(bp, out)
    print(f"BLUEPRINT_OK {json.dumps(stats)} -> {' + '.join(str(o) for o in outputs)}")


if __name__ == "__main__":
    main()
