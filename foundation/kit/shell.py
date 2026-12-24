"""Walls, slabs, trims and the lights that hang from them."""

from collections import defaultdict
from math import pi

import numpy as np

from .registry import archetype, get, num, pick, whole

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
    "soffit",
    "Shell",
    "shell",
    params=dict(width=num(3, 0.05, 40), depth=num(3, 0.05, 40)),
    slots=dict(body="wall.paint"),
)
def soffit(s, p):
    """A lower ceiling over part of a room, with the faces it shows beside a higher one."""
    s.box("wall.paint", p["x"], (p["height"] + p["y"]) / 2, p["z"], p["width"], p["y"] - p["height"], p["depth"])


@archetype(
    "cornice",
    "Shell",
    "shell",
    params=dict(height=num(0.09, 0.03, 0.3), depth=num(0.08, 0.02, 0.3)),
    slots=dict(body="joinery.white"),
)
def cornice(s, p):
    """Crown moulding: a hollow curve between two small steps under the ceiling."""
    w, h, d, top, e = p["width"], p["height"], p["depth"], p["y"], p["side"]
    a = np.linspace(0, pi / 2, 7)
    lip = 0.16
    # It starts inside the wall. A slit there would show the wall behind it, which has no light of its own.
    back = -0.005
    # From the wall outward: foot, lower step, curve, upper step. Each run is smooth in itself.
    curve = [(d * (lip + (1 - 2 * lip) * (1 - np.cos(t))), -h * (1 - lip) + h * (1 - 2 * lip) * np.sin(t)) for t in a]
    runs = [
        [(back, -h), (d * lip, -h)],
        [(d * lip, -h), (d * lip, -h * (1 - lip))],
        curve,
        [(d * (1 - lip), -h * lip), (d, -h * lip)],
        [(d, -h * lip), (d, 0)],
    ]
    for run in runs:
        z, y = np.array(run).T
        sheet = np.stack([np.stack([0 * z + x, top + y, p["z"] + e * z], -1) for x in (-e * w / 2, e * w / 2)], 1)
        far = np.r_[0, np.cumsum(np.hypot(np.diff(z), np.diff(y)))]
        uv = np.stack([np.stack([0 * far + v, far], -1) for v in (0, w)], 1)
        s.patch("joinery.white", sheet, uv=uv)
    # Where a lower ceiling or a passage cuts it short, one looks at its end. A fan keeps that face true to
    # scale: stretched over a grid, its narrow foot would leave the slanting triangles too few texels.
    z, y = np.concatenate([[(back, 0), (back, -h)], runs[0][1:], curve, runs[3][1:], runs[4][1:], [(back, 0)]]).T
    z, y = np.r_[d * lip / 2, z], np.r_[-h * lip / 2, y]
    for x in (-w / 2, w / 2):
        s.fan("joinery.white", np.stack([0 * z + x, top + y, p["z"] + e * z], -1), (np.sign(x), 0, 0), np.stack([z, y], -1))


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
    params=dict(radius=num(0.066, 0.03, 0.15),
                face=pick("deep", "deep", "flush", note="Deep: a small lamp behind a dark baffle. Flush: a panel that glows from rim to rim. A unit sets it for all under `shell`.")),
    slots=dict(trim="joinery.white", baffle="metal.black"),
)
def downlight(s, p):
    """Recessed spot: a realtime light, its bake pool and a visible fitting."""
    x, h, z, r = p["x"], p["y"], p["z"], p["radius"]
    s.spec["spots"].append([x, h - 0.056, z])
    if p["face"] == "flush":
        s.disc("joinery.white", x, h - 0.016, z, r, 0.017)
        s.disc("light", x, h - 0.0185, z, r * 0.84, 0.017)
        return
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
    params=dict(
        reach=num(1.7, 0.3, 6),
        power=num(0.2, 0.01, 3),
        aim=pick("down", "down", "up", note="Up for a cove: it washes the ceiling and stays behind its lip."),
        color=dict(type="string", pattern="^#[0-9a-fA-F]{6}$", default="#ffffff",
                   description="Of its light beside the other lamps: amber coves in a white room are about #ffc060."),
    ),
)
def led_strip(s, p):
    """A lit line with a baked pool and no realtime light of its own."""
    (x0, y, z0), (x1, _, z1) = p["from"], p["to"]
    w, d = abs(x1 - x0), abs(z1 - z0)
    s.box(
        "light", (x0 + x1) / 2, y, (z0 + z1) / 2, max(w, 0.02), 0.012, max(d, 0.02)
    )
    up = 1 if p["aim"] == "up" else -1
    s.glow((x0, y + up * 0.008, z0), (x1, y + up * 0.008, z1), p["reach"], p["power"], up, p["color"])


@archetype(
    "ac_cassette",
    "Lighting",
    "fixture",
    styles=dict(proud={}, flush={}),
    nominal=(1.26, 0.185, 0, 0),
    slots=dict(body="joinery.white", grille="metal.graphite"),
    ceiling=True,
    collides=False,
)
def ac_cassette(s, p):
    """Slim ceiling air conditioner with a slotted grille, or the flush white air slot of a ducted one."""
    if p["style"] == "flush":
        s.box("metal.graphite", 0, -0.001, 0, 1.24, 0.002, 0.165)
        for e in (-1, 1):
            s.box("joinery.white", 0, -0.003, e * 0.0825, 1.26, 0.006, 0.02, 0.001)
            s.box("joinery.white", e * 0.62, -0.003, 0, 0.02, 0.006, 0.145, 0.001)
        for i in range(5):
            s.box("joinery.white", 0, -0.0035, -0.05 + i * 0.025, 1.22, 0.005, 0.013, 0.001)
        return
    s.box("joinery.white", 0, -0.02, 0, 1.26, 0.03, 0.185)
    for i in range(6):
        s.box("metal.graphite", 0, -0.038, -0.065 + i * 0.026, 1.18, 0.007, 0.013)


@archetype(
    "ceiling_fitting",
    "Lighting",
    "fixture",
    styles=dict(detector={}, sprinkler=dict(width=0.07), vent=dict(width=0.25)),
    params=dict(width=num(0.11, 0.04, 0.6, "Diameter, or the side of a vent.")),
    nominal=lambda p: (p["width"], p["width"], 0, 0),
    slots=dict(body="joinery.white", dark="metal.graphite", metal="metal.chrome"),
    ceiling=True,
    collides=False,
)
def ceiling_fitting(s, p):
    """What flats have on their ceilings beside lamps: a smoke detector, a sprinkler head, or the square grille of a bathroom's extractor."""
    w = p["width"]
    if p["style"] == "vent":
        for e in (-1, 1):
            s.box("joinery.white", e * (w / 2 - 0.0275), -0.006, 0, 0.055, 0.012, w, 0.003)
            s.box("joinery.white", 0, -0.006, e * (w / 2 - 0.0275), w - 0.11, 0.012, 0.055, 0.003)
        s.box("metal.graphite", 0, -0.001, 0, w - 0.11, 0.002, w - 0.11)
        for i in range(5):
            s.box("joinery.white", 0, -0.005, (w - 0.11) * ((i + 0.5) / 5 - 0.5), w - 0.11, 0.004, 0.006)
    elif p["style"] == "sprinkler":
        s.disc("metal.chrome", 0, -0.005, 0, w / 2, 0.005, 28)
        s.rod("metal.chrome", [0, -0.034, 0], [0, -0.004, 0], w * 0.09, w * 0.16, 12)
        s.disc("metal.chrome", 0, -0.038, 0, w * 0.21, 0.003, 16)
    else:
        s.disc("joinery.white", 0, -0.018, 0, w / 2, 0.018, 36)
        s.disc("metal.graphite", 0, -0.026, 0, w * 0.36, 0.009, 28)
        s.disc("joinery.white", 0, -0.036, 0, w * 0.39, 0.012, 28)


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
        # The shade opens downward, so turn an ordinary bowl over. A small one needs a crown as wide
        # as a larger one, or its floor runs out over the slope and thins.
        with s.frame(0, -drop + rise, 0, pitch=pi):
            s.vessel(
                "pendant shade",
                "metal.black",
                0,
                0,
                0,
                [(max(0.14 * r, 0.025), 0), (0.55 * r, 0.2 * rise), (r, rise)],
                wall=0.003,
                k=40,
                detail=4,
                clear=False,
            )
        s.ball("light", 0, -drop + 0.45 * rise, 0, 0.042, 0.042, 0.042)
    s.spec["spots"].append(s.world_point(0, -drop + 0.02, 0))


@archetype(
    "bar_pendant",
    "Lighting",
    "fixture",
    styles=dict(line={}, globes=dict(globes=8)),
    params=dict(
        length=num(1.2, 0.4, 3),
        drop=num(0.9, 0.2, 2.2, "Ceiling to the lower edge."),
        globes=whole(0, 0, 14, "Glass globes along the bar, alternately above and below it. 0 for a lit bar."),
        globe=num(0.15, 0.06, 0.3, "Diameter of a globe."),
    ),
    nominal=lambda p: (p["length"], max(0.06, p["globe"] if p["globes"] else 0), 0, 0),
    slots=dict(bar="metal.black", cord="metal.graphite", shade="glass", lamp="light"),
    ceiling=True,
    collides=False,
)
def bar_pendant(s, p):
    """A long bar on two cords, lit along its lower edge or set with glass globes."""
    w, r = p["length"], p["globe"] / 2
    y = -p["drop"] + (r * 1.6 if p["globes"] else 0.03)
    s.box("metal.black", 0, -0.0125, 0, min(0.6, w * 0.5), 0.025, 0.06, 0.004)
    for e in (-1, 1):
        s.rod("metal.graphite", [e * w * 0.36, y, 0], [e * min(0.27, w * 0.22), -0.02, 0], 0.0025, k=6)
    if not p["globes"]:
        s.box("metal.black", 0, y, 0, w, 0.06, 0.035, 0.003)
        s.box("light", 0, y - 0.031, 0, w - 0.03, 0.006, 0.022)
        s.glow((-w / 2, y - 0.04, 0), (w / 2, y - 0.04, 0), 2.2, 0.25)
        return
    s.rod("metal.black", [-w / 2, y, 0], [w / 2, y, 0], 0.012)
    n = p["globes"]
    for i in range(n):
        x, up = ((i + 0.5) / n - 0.5) * w, 1 if i % 2 else -1
        s.disc("metal.black", x, y + up * 0.022 - 0.016, 0, 0.024, 0.032, 16)
        s.ball("glass", x, y + up * (0.03 + r), 0, r, r, r, 18)
        s.ball("light", x, y + up * (0.03 + r * 0.8), 0, r * 0.3, r * 0.4, r * 0.3, 10)
    s.spec["spots"].append(s.world_point(0, -p["drop"] + 0.02, 0))


@archetype(
    "chandelier",
    "Lighting",
    "fixture",
    params=dict(
        drop=num(0.9, 0.3, 2.2, "Ceiling to the lowest tier."),
        diameter=num(0.7, 0.3, 1.2, "Of the widest tier."),
        tiers=whole(3, 1, 4),
        height=num(0.5, 0.15, 1.2, "Of all tiers together."),
    ),
    nominal=lambda p: (p["diameter"], p["diameter"], 0, 0),
    slots=dict(metal="metal.brass", drops="glass", lamp="light"),
    ceiling=True,
    collides=False,
)
def chandelier(s, p):
    """Tiers of hanging glass bars on metal rings, wide above and narrow below, lit from inside."""
    n, drop = p["tiers"], p["drop"]
    high = p["height"] / n
    s.disc("metal.brass", 0, -0.03, 0, 0.09, 0.03, 32)
    top = -drop + p["height"]
    s.rod("metal.brass", [0, top - 0.02, 0], [0, -0.02, 0], 0.008)
    for i in range(n):
        r = p["diameter"] / 2 * (1 - 0.62 * i / max(1, n))
        y = top - i * high
        for at, thick in ((y, 0.009), (y - 0.03, 0.005)):
            s.ring("metal.brass", 0, at, 0, r, thick, k=48)
        for a in np.arange(3) * 2 * pi / 3:
            s.rod("metal.brass", [0, y, 0], [r * np.cos(a), y, r * np.sin(a)], 0.005, k=6)
        count = max(12, round(2 * pi * r / 0.042))
        for k in range(count):
            a = 2 * pi * k / count
            with s.frame(r * np.sin(a), y - 0.03 - high * 0.42, r * np.cos(a), a):
                s.box("glass", 0, 0, 0, 0.026, high * 0.84, 0.01)
        s.disc("light", 0, y - high * 0.6, 0, r * 0.34, high * 0.36, 24)
    s.spec["spots"].append(s.world_point(0, -drop - 0.02, 0))


# ---------- assembly ----------


def headroom(rect, x, z, height):
    """The ceiling height over one point of a room, under whatever part of it hangs lower."""
    return min([height, *(q["height"] for q in rect["soffits"]
                          if q["min"][0] <= x <= q["max"][0] and q["min"][1] <= z <= q["max"][1])])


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
    for q in r["soffits"]:
        # Only the part over this rectangle, so an L-shaped room may name one long soffit.
        lo = [max(q["min"][i], r["min"][i]) for i in (0, 1)]
        hi = [min(q["max"][i], r["max"][i]) for i in (0, 1)]
        if hi[0] - lo[0] < 1e-6 or hi[1] - lo[1] < 1e-6:
            continue
        with s.owned(None, {"wall.paint": q.get("finish", r["ceiling"])}):
            soffit(s, dict(x=(lo[0] + hi[0]) / 2, z=(lo[1] + hi[1]) / 2, y=h, height=q["height"],
                           width=hi[0] - lo[0], depth=hi[1] - lo[1]))
    if not r["indoors"]:
        hang(r)
        return
    s.spec["probes"].append(dict(pos=[x, h / 2, z], size=[w, h - y + 0.08, length]))
    fitting = get("downlight").fill(None, dict(face=r.get("downlight", "deep")))
    for at in lamps(r, r["downlights"]):
        downlight(s, dict(fitting, x=at[0], y=headroom(r, *at, h), z=at[1]))
    hang(r)


def painted_corners(rects):
    """Where a wall turns round a corner into a painted room: the room, the point, and the way the corner points."""
    for rid in sorted({r["id"] for r in rects if not r["wall_tile"]}):
        parts = [r for r in rects if r["id"] == rid]
        points = {(x, z) for r in parts for x in (r["min"][0], r["max"][0]) for z in (r["min"][1], r["max"][1])}
        for x, z in sorted(points):
            floor = {
                (dx, dz) for dx in (-1, 1) for dz in (-1, 1)
                if any(r["min"][0] < x + dx * 1e-3 < r["max"][0] and r["min"][1] < z + dz * 1e-3 < r["max"][1] for r in parts)
            }  # fmt: skip
            if len(floor) == 3:
                (dx, dz), = {(-1, -1), (-1, 1), (1, -1), (1, 1)} - floor
                yield parts[0], x, z, -dx, -dz


def round_the_corner(s, r, x, z, dx, dz, height, thick):
    """The square that two walls leave open where they meet, and the skirting round it."""
    half, y = thick / 2, r["floor_y"]
    # A paper or a paint of its own is a skin on the walls beside it.
    wide = half + (0.011 if r["walls"] != "wall.paint" else 0)
    with s.owned(None, {"wall.paint": r["walls"]}):
        s.box("wall.paint", x + dx * wide / 2, (height + y) / 2, z + dz * wide / 2, wide, height - y, wide)
    skirting = r["baseboard"]
    if r["indoors"] and skirting["height"]:
        high, out = skirting["height"], wide + 0.005
        with s.owned(None, {"joinery.dark": skirting["finish"]}):
            s.box("joinery.dark", x + dx * (out + 0.0075) / 2, y + high / 2, z + dz * out, out + 0.0075, high, 0.015, 0.003)
            s.box("joinery.dark", x + dx * out, y + high / 2, z + dz * (out - 0.0075) / 2, 0.015, high, out - 0.0075, 0.003)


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
    for corner in painted_corners(rects):
        round_the_corner(s, *corner, height, thick)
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
                    # Where both sides wear the same paper, so does the end of the wall.
                    worn = {r["wall_tile"] or r["walls"] for _, r in faces}
                    with s.owned(None, {"wall.paint": worn.pop()} if len(worn) == 1 else {}):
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
                        skirting = r["baseboard"]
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


PROUD = 0.0008  # of a painted accent, before the wall that it is painted on


def accents(s, room, rects, openings, height, thick):
    """Walls, or parts of them, in a colour of their own: skins over whatever the room's walls wear, so thin that
    a tape between two of them still reads what the plan says."""
    parts = [r for r in rects if r["id"] == room["id"]]
    turns = {(x, z) for r, x, z, _, _ in painted_corners(rects) if r["id"] == room["id"]}
    for accent in room.get("accents", []):
        i, coord = "xz".index(accent["axis"]), accent["at"]
        cuts = [op for op in openings if op["wall_axis"] == accent["axis"] and op["wall_coord"] == coord]
        for r in parts:
            for side, key in ((1, "min"), (-1, "max")):
                if r[key][i] != coord:
                    continue
                low, high = r["min"][1 - i], r["max"][1 - i]
                # Where the room goes on behind this line there is no wall.
                gone = [(o["min"][1 - i], o["max"][1 - i]) for o in parts if o["max" if side > 0 else "min"][i] == coord]
                a, b = max(low, accent.get("from", low)), min(high, accent.get("to", high))
                doors = [(op, op["center"] - op["width"] / 2, op["center"] + op["width"] / 2) for op in cuts]
                marks = sorted({v for v in (a, b, *(v for g in gone for v in g), *(v for _, *d in doors for v in d)) if a <= v <= b})
                foot, top = max(r["floor_y"], accent.get("bottom", 0)), min(height, accent.get("top", height))
                sign = side if i else -side
                base = thick / 2 + (0.011 if r["wall_tile"] or r["walls"] != "wall.paint" else 0)
                for u, v in zip(marks, marks[1:]):
                    mid = (u + v) / 2
                    if v - u < 1e-3 or any(g[0] < mid < g[1] for g in gone):
                        continue
                    op = next((op for op, *d in doors if d[0] < mid < d[1]), None)
                    spans = [(foot, top)]
                    if op:
                        p = get(op["kind"], "opening").fill(op.get("style"), {k: op[k] for k in get(op["kind"], "opening").params if k in op})
                        lintel = height if op["kind"] == "balcony_rail" else p.get("height", height)
                        spans = [(foot, min(top, p.get("sill", 0) or 0)), (max(foot, lintel), top)]
                    else:
                        # Round an outer corner the skin covers the end of the wall as well.
                        at = lambda w: (coord, w) if i == 0 else (w, coord)  # noqa: E731, B023
                        u -= (thick / 2 + PROUD) * (at(u) in turns)
                        v += (thick / 2 + PROUD) * (at(v) in turns)
                    x, z = (coord, (u + v) / 2) if i == 0 else ((u + v) / 2, coord)
                    for y0, y1 in spans:
                        if y1 - y0 > 2e-3:
                            with s.frame(x, 0, z, -pi / 2 if i == 0 else 0), s.owned(None, {"tile.cool": accent["finish"]}):
                                tile_wainscot(s, dict(width=v - u, y=(y0 + y1) / 2, height=y1 - y0, z=sign * (base + PROUD - 0.002), depth=0.004))


def crown(s, rects, openings, height, shell):
    """Crown moulding along every painted wall of an indoor room, under its own ceiling height."""
    trim = shell["cornice"]
    if not trim or not trim["height"]:
        return
    half = shell["wall_thickness"] / 2
    q = dict(height=trim["height"], depth=trim["depth"])
    for axis, i in (("x", 0), ("z", 1)):
        for r in rects:
            if not r["indoors"] or not r["cornice"]:
                continue
            for side, key in ((1, "min"), (-1, "max")):
                coord = r[key][i]
                low, high = r["min"][1 - i], r["max"][1 - i]
                # A piece of the same room on the other side, or a passage up to the ceiling, has no wall.
                gaps = [
                    (o["min"][1 - i], o["max"][1 - i]) for o in rects
                    if o["id"] == r["id"] and o is not r and o["max" if side > 0 else "min"][i] == coord
                ] + [
                    (op["center"] - op["width"] / 2, op["center"] + op["width"] / 2) for op in openings
                    if op["wall_axis"] == axis and op["wall_coord"] == coord and op["kind"] == "arch"
                    and op.get("height", 6) >= height - trim["height"]
                ]
                cuts = {low, high, *(v for gap in gaps for v in gap)}
                cuts |= {q_[end][1 - i] for q_ in r["soffits"] for end in ("min", "max")}
                cuts = sorted(v for v in cuts if low <= v <= high)
                for a, b in zip(cuts, cuts[1:]):
                    mid = (a + b) / 2
                    if b - a < 0.02 or any(lo < mid < hi for lo, hi in gaps):
                        continue
                    x, z = (coord, mid) if i == 0 else (mid, coord)
                    inside = (x + side * 0.01, z) if i == 0 else (x, z + side * 0.01)
                    sign = side if i else -side
                    with s.frame(x, 0, z, -pi / 2 if i == 0 else 0), s.owned(None, {"joinery.white": trim["finish"]}):
                        cornice(s, dict(q, width=b - a, y=headroom(r, *inside, height), z=sign * (half + 0.004), side=sign))
