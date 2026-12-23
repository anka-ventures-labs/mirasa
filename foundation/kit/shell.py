"""Walls, slabs, trims and the lights that hang from them."""

from collections import defaultdict
from math import pi

import numpy as np

from .registry import archetype, get, num

WALL = 0.12


@archetype(
    "slab",
    "Shell",
    "shell",
    params=dict(
        width=num(3, 0.2, 40),
        depth=num(3, 0.2, 40),
        thickness=num(0.18, 0.05, 0.6),
    ),
    slots=dict(floor="floor.main", core="wall.paint"),
)
def slab(s, p):
    """Structural floor with a finish laid along the room."""
    x, y, z, w, d = p["x"], p["y"], p["z"], p["width"], p["depth"]
    s.box("wall.paint", x, y - 0.003 - p["thickness"] / 2, z, w, p["thickness"], d)
    a, b, c, e = p["bounds"]
    # The finish is flat and its map runs straight, so two triangles carry it. Only light
    # that lives in vertices needs more of them.
    fine = s.carrier != "atlas"
    u, v = np.meshgrid(
        np.linspace(a, b, max(2, int(w * 13)) if fine else 2),
        np.linspace(e, c, max(2, int(d * 13)) if fine else 2),
    )
    s.floors.add(s.resolve("floor.main"))
    s.patch(
        "floor.main",
        np.stack([u, u * 0 + y, v], axis=-1),
        uv=np.stack([v, -u], axis=-1),
    )


@archetype(
    "ceiling",
    "Shell",
    "shell",
    params=dict(width=num(3, 0.2, 40), depth=num(3, 0.2, 40)),
    slots=dict(body="wall.paint"),
)
def ceiling(s, p):
    """Flat soffit slab at the unit's ceiling height."""
    s.box("wall.paint", p["x"], p["y"] + 0.09, p["z"], p["width"], 0.18, p["depth"])


@archetype(
    "wall",
    "Shell",
    "shell",
    params=dict(
        width=num(3, 0.001, 60),
        height=num(2.8, 0.1, 6),
        thickness=num(WALL, 0.05, 0.6),
    ),
    slots=dict(body="wall.paint"),
)
def wall(s, p):
    """One straight run of wall between two corners or jambs, with its collider."""
    s.box("wall.paint", 0, p["y"], 0, p["width"], p["height"], p["thickness"])
    s.solid(0, 0, p["width"], p["thickness"], "wall")


@archetype(
    "tile_wainscot",
    "Shell",
    "shell",
    params=dict(height=num(2.8, 0.2, 6), depth=num(0.012, 0.004, 0.05)),
    slots=dict(tile="tile.cool"),
)
def tile_wainscot(s, p):
    """Tile or another skin over one side of a wall, full height or to a line."""
    s.box("tile.cool", 0, p["y"], p["z"], p["width"], p["height"], p["depth"])


@archetype(
    "baseboard",
    "Shell",
    "shell",
    params=dict(height=num(0.084, 0.03, 0.3), depth=num(0.015, 0.005, 0.05)),
    slots=dict(body="joinery.dark"),
)
def baseboard(s, p):
    """Skirting with an eased top edge."""
    h = p["height"]
    s.box("joinery.dark", 0, p["y"] + h / 2, p["z"], p["width"], h, p["depth"], 0.003)


@archetype(
    "corner_return",
    "Shell",
    "shell",
    params=dict(height=num(2.8, 0.2, 6)),
    slots=dict(tile="tile.cool"),
)
def corner_return(s, p):
    """Covers the wall ends that a re-entrant tiled corner would expose."""
    s.box("tile.cool", p["x"], p["y"], p["z"], 0.141, p["height"], 0.141)


@archetype(
    "pelmet",
    "Shell",
    "shell",
    params=dict(height=num(0.095, 0.04, 0.4), depth=num(0.12, 0.05, 0.3)),
    slots=dict(body="joinery.trim"),
)
def pelmet(s, p):
    """Boxed head trim over a window."""
    s.box(
        "joinery.trim", 0, p["y"], p["z"], p["width"], p["height"], p["depth"], 0.01
    )


# ---------- lighting ----------


@archetype(
    "downlight",
    "Lighting",
    "shell",
    params=dict(radius=num(0.066, 0.03, 0.15)),
    slots=dict(trim="joinery.white", baffle="metal.black"),
)
def downlight(s, p):
    """Recessed spot: a realtime light, its bake pool and a visible fitting."""
    x, h, z, r = p["x"], p["y"], p["z"], p["radius"]
    s.spec["spots"].append([x, h - 0.056, z])
    for m, radius, dh in [
        ("joinery.white", r, 0.018),
        ("metal.black", r * 0.055 / 0.066, 0.022),
        ("light", r * 0.043 / 0.066, 0.026),
    ]:
        s.disc(m, x, h - dh, z, radius, 0.019)


@archetype(
    "led_strip",
    "Lighting",
    "shell",
    params=dict(reach=num(1.7, 0.3, 6), power=num(0.2, 0.01, 3)),
)
def led_strip(s, p):
    """A lit line with a baked pool and no realtime light of its own."""
    (x0, y, z0), (x1, _, z1) = p["from"], p["to"]
    w, d = abs(x1 - x0), abs(z1 - z0)
    s.box(
        "light", (x0 + x1) / 2, y, (z0 + z1) / 2, max(w, 0.02), 0.012, max(d, 0.02)
    )
    s.glow((x0, y - 0.008, z0), (x1, y - 0.008, z1), p["reach"], p["power"])


@archetype(
    "ac_cassette",
    "Lighting",
    "fixture",
    nominal=(1.26, 0.185, 0, 0),
    slots=dict(body="joinery.white", grille="metal.graphite"),
    ceiling=True,
    collides=False,
)
def ac_cassette(s, p):
    """Slim ceiling air conditioner with a slotted grille."""
    s.box("joinery.white", 0, -0.02, 0, 1.26, 0.03, 0.185)
    for i in range(6):
        s.box("metal.graphite", 0, -0.038, -0.065 + i * 0.026, 1.18, 0.007, 0.013)


@archetype(
    "pendant",
    "Lighting",
    "fixture",
    styles=dict(dome={}, globe={}, cage={}),
    params=dict(
        drop=num(0.9, 0.2, 2.2, "Ceiling to the shade's lower edge."),
        diameter=num(0.36, 0.12, 0.9),
    ),
    nominal=lambda p: (p["diameter"], p["diameter"], 0, 0),
    slots=dict(shade="metal.black", cord="metal.graphite"),
    inventory=lambda p: {"pendant shade": 1} if p["style"] == "dome" else {},
    ceiling=True,
    collides=False,
)
def pendant(s, p):
    """Hanging lamp over a table or island."""
    drop, r = p["drop"], p["diameter"] / 2
    s.disc("metal.black", 0, -0.025, 0, 0.055, 0.025)
    if p["style"] == "globe":
        s.rod("metal.graphite", [0, -drop + 2 * r, 0], [0, -0.02, 0], 0.004)
        s.disc("metal.black", 0, -drop + 1.93 * r, 0, r * 0.3, 0.03)
        s.ball("light", 0, -drop + r, 0, r, r, r, 28)
    elif p["style"] == "cage":
        # Flat fins stand round a small globe, wide at the waist.
        s.rod("metal.graphite", [0, -drop + r, 0], [0, -0.02, 0], 0.004)
        for i in range(18):
            with s.frame(0, -drop + 0.55 * r, 0, i * pi / 9):
                a = np.linspace(-1, 1, 9)
                fin = np.stack([0 * a, 0.55 * r * a, r * (0.98 - 0.45 * a**2)], -1)
                s.beam("metal.black", fin, 0.006, 0.05, (0, 0, 1), k=6)
        for y in (0.03, 1.07):
            s.ring("metal.black", 0, -drop + y * r, 0, 0.55 * r, 0.006, k=28)
        s.ball("light", 0, -drop + 0.55 * r, 0, 0.32 * r, 0.32 * r, 0.32 * r, 16)
    else:
        rise = 0.62 * r
        s.rod("metal.graphite", [0, -drop + rise, 0], [0, -0.02, 0], 0.004)
        # The shade opens downward, so turn an ordinary bowl over.
        with s.frame(0, -drop + rise, 0, pitch=pi):
            s.vessel(
                "pendant shade",
                "metal.black",
                0,
                0,
                0,
                [(0.14 * r, 0), (0.55 * r, 0.2 * rise), (r, rise)],
                wall=0.003,
                k=40,
                detail=4,
                clear=False,
            )
        s.ball("light", 0, -drop + 0.45 * rise, 0, 0.042, 0.042, 0.042)
    s.spec["spots"].append(s.world_point(0, -drop + 0.02, 0))


# ---------- assembly ----------


def lamps(rect, setting):
    """Ceiling points for one rectangle: automatic, none, or the given ones inside it."""
    a, c = rect["min"]
    b, d = rect["max"]
    if setting == "none":
        return []
    if setting != "auto":
        return [[x, z] for x, z in setting if a <= x < b and c <= z < d]
    w, length = b - a, d - c
    x, z = (a + b) / 2, (c + d) / 2
    return [
        [x + dx * w, z + dz * length]
        for dx in ((-0.24, 0.24) if w > 2.2 else (0,))
        for dz in ((-0.25, 0.25) if length > 2.5 else (0,))
    ]


def room_slab(s, r, h, hang):
    """Floor, soffit, probe and ceiling fittings for one rectangle of a room."""
    a, c = r["min"]
    b, d = r["max"]
    w, length = b - a, d - c
    x, z = (a + b) / 2, (c + d) / 2
    y = r["floor_y"]
    with s.owned(None, {"floor.main": r["floor"]}):
        slab(
            s,
            dict(
                x=x,
                y=y,
                z=z,
                width=w,
                depth=length,
                thickness=0.18,
                bounds=(a, b, c, d),
            ),
        )
    with s.owned(None, {"wall.paint": r["ceiling"]}):
        ceiling(s, dict(x=x, y=h, z=z, width=w, depth=length))
    if not r["indoors"]:
        hang(r)
        return
    s.spec["probes"].append(dict(pos=[x, h / 2, z], size=[w, h - y + 0.08, length]))
    fitting = get("downlight").fill()
    for at in lamps(r, r["downlights"]):
        downlight(s, dict(fitting, x=at[0], y=h, z=at[1]))
    hang(r)


def boundaries(s, rects, openings, height, shell):
    """Walls between rooms, cut at openings, with tile or skirting per side."""
    # A re-entrant corner exposes the ends of two perpendicular wall boxes.
    # Cover the end grain with the room tile where three quadrants are floor.
    for rid in sorted({r["id"] for r in rects if r["wall_tile"]}):
        parts = [r for r in rects if r["id"] == rid]
        corners = {
            (x, z)
            for r in parts
            for x in (r["min"][0], r["max"][0])
            for z in (r["min"][1], r["max"][1])
        }
        for x, z in sorted(corners):
            occupied = sum(
                any(
                    r["min"][0] < x + dx < r["max"][0]
                    and r["min"][1] < z + dz < r["max"][1]
                    for r in parts
                )
                for dx in (-0.001, 0.001)
                for dz in (-0.001, 0.001)
            )
            if occupied == 3:
                bottom = parts[0]["floor_y"]
                with s.owned(None, {"tile.cool": parts[0]["wall_tile"]}):
                    corner_return(
                        s,
                        dict(
                            x=x, y=(height + bottom) / 2, z=z, height=height - bottom
                        ),
                    )
    thick = shell["wall_thickness"]
    skirting = shell["baseboard"]
    # Partition collinear edges at every endpoint and jamb. Opposite edges
    # of one room cancel, even when they share only part of an edge.
    for axis, i in (("x", 0), ("z", 1)):
        edges = defaultdict(list)
        for r in rects:
            for side, key in ((1, "min"), (-1, "max")):
                edges[r[key][i]].append((r["min"][1 - i], r["max"][1 - i], side, r))
        for coord, runs in edges.items():
            cuts = [
                (op["center"] - op["width"] / 2, op["center"] + op["width"] / 2)
                for op in openings
                if op["wall_axis"] == axis and op["wall_coord"] == coord
            ]
            points = sorted({v for a, b, *_ in runs + cuts for v in (a, b)})
            for a, b in zip(points, points[1:]):
                mid = (a + b) / 2
                faces = [(side, r) for low, high, side, r in runs if low < mid < high]
                if (
                    not faces
                    or b - a < 1e-3  # rounding, where an opening ends in the corner
                    or any(low < mid < high for low, high in cuts)
                ):
                    continue
                if len(faces) > 1 and len({r["id"] for _, r in faces}) == 1:
                    continue
                x, z = (coord, mid) if i == 0 else (mid, coord)
                with s.frame(x, 0, z, -pi / 2 if i == 0 else 0):
                    bottom = min(0, *(r["floor_y"] for _, r in faces))
                    size = dict(
                        width=b - a, y=(height + bottom) / 2, height=height - bottom
                    )
                    wall(s, dict(size, thickness=thick))
                    for side, r in faces:
                        sign = side if i else -side
                        face = sign * (thick / 2 + 0.005)
                        skin = r["wall_tile"] or (
                            r["walls"] if r["walls"] != "wall.paint" else None
                        )
                        if skin:
                            with s.owned(None, {"tile.cool": skin}):
                                tile_wainscot(s, dict(size, z=face, depth=0.012))
                        if not r["wall_tile"] and r["indoors"] and skirting["height"]:
                            with s.owned(None, {"joinery.dark": skirting["finish"]}):
                                baseboard(
                                    s,
                                    dict(
                                        width=b - a,
                                        y=r["floor_y"],
                                        z=face if not skin else face + sign * 0.006,
                                        height=skirting["height"],
                                        depth=0.015,
                                    ),
                                )
