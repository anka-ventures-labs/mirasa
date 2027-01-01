"""What a small old hotel has that a flat has not: a desk with a rack of keys, a fireplace, a stair between two floors,
the cage of a lift, and chairs of wicker.

Sizes are those of common goods and of old houses: a desk to stand at is 1.07 m, a stair of 1913 rises 17 cm on a tread
of 28, a hand rail runs 0.9 m over the nosings. `stair_steps` tells a game where the treads lie, so that feet climb what is drawn.
"""

from math import cos, pi, sin

import numpy as np

from .registry import archetype, flag, num, pick, side, sign, whole


def stair_steps(rise, risers, tread):
    """[(far edge of the tread from the foot, its height), ...] for a straight flight: the last one is the floor above."""
    return [(round(tread * (i + 1), 4), round(rise * (i + 1) / risers, 4)) for i in range(risers)]


@archetype(
    "reception_desk",
    "Hotel",
    "fixture",
    params=dict(
        width=num(2.4, 1.2, 5.0),
        depth=num(0.7, 0.5, 1.1),
        height=num(1.07, 0.9, 1.2, "The ledge that a guest writes on."),
        panels=whole(4, 2, 10, "Raised panels across the front."),
        bell=flag(True, "A bell to ring, and a book to sign."),
        lamp=flag(True, "A lamp with a green shade at one end."),
    ),
    slots=dict(body="joinery.dark", top="joinery.deep", inset="timber.frame", brass="metal.brass", shade="accent.shade", paper="joinery.white"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    supports=lambda p: {"top": (0, p["height"], p["depth"] / 2 - 0.16), "work": (0, 0.76, -0.1)},
)
def reception_desk(s, p):
    """A panelled desk. The guest stands before it at +Z, the staff behind it at -Z, where it has a lower top to work on."""
    w, d, h = p["width"], p["depth"], p["height"]
    front = d / 2
    # The front: a plinth, a wall of panels, a ledge on top that reaches out over it.
    s.box("joinery.deep", 0, 0.06, front - 0.03, w, 0.12, 0.05)
    s.box("joinery.dark", 0, (h - 0.04) / 2 + 0.02, front - 0.06, w, h - 0.08, 0.05)
    for end in (-1, 1): s.box("joinery.dark", end * (w / 2 - 0.025), (h - 0.04) / 2, 0.02, 0.05, h - 0.04, d - 0.1)
    n = p["panels"]
    each = (w - 0.1) / n
    for i in range(n):
        x = -w / 2 + 0.05 + each * (i + 0.5)
        s.box("joinery.deep", x, h * 0.5, front - 0.028, each - 0.1, h - 0.36, 0.012)
        s.box("timber.frame", x, h * 0.5, front - 0.02, each - 0.2, h - 0.46, 0.01)
    s.box("joinery.deep", 0, h - 0.02, front - 0.14, w + 0.06, 0.04, 0.34, r=0.012)
    s.box("joinery.deep", 0, h - 0.06, front - 0.01, w + 0.02, 0.03, 0.03)
    # Behind it: a top to work on at the height of a table, and pigeon holes below.
    s.box("joinery.dark", 0, 0.74, -0.1, w - 0.1, 0.04, d - 0.28)
    for i in range(n + 1): s.box("joinery.dark", -w / 2 + 0.05 + each * i, 0.37, -0.1, 0.02, 0.7, d - 0.3)
    s.box("joinery.dark", 0, 0.4, -0.1, w - 0.1, 0.02, d - 0.3)
    if p["bell"]:
        s.disc("metal.brass", -0.25, h, front - 0.16, 0.045, 0.012, 16)
        s.ball("metal.brass", -0.25, h + 0.03, front - 0.16, 0.04, 0.035, 0.04)
        s.rod("metal.brass", [-0.25, h + 0.045, front - 0.16], [-0.25, h + 0.06, front - 0.16], 0.006, k=8)
        s.box("joinery.white", 0.2, h + 0.012, front - 0.17, 0.42, 0.024, 0.28)
        s.box("joinery.deep", 0.2, h + 0.006, front - 0.17, 0.44, 0.012, 0.3)
    if p["lamp"]:
        x = w / 2 - 0.3
        s.disc("metal.brass", x, h, front - 0.2, 0.07, 0.015, 16)
        s.rod("metal.brass", [x, h + 0.015, front - 0.2], [x, h + 0.3, front - 0.2], 0.008, k=8)
        s.box("accent.shade", x, h + 0.33, front - 0.2, 0.26, 0.07, 0.11, r=0.03)
        s.glow((x - 0.1, h + 0.29, front - 0.2), (x + 0.1, h + 0.29, front - 0.2), 1.6, 0.5, color="#ffd9a0")
    s.interaction("order", (0, 0, front + 0.55), stand=True)


@archetype(
    "key_rack",
    "Hotel",
    "fixture",
    params=dict(
        width=num(1.2, 0.5, 2.4), height=num(0.8, 0.4, 1.4), rows=whole(4, 2, 6), columns=whole(6, 3, 12), lift=num(1.15, 0.6, 1.6, "Its foot above the floor."),
        keys=num(0.7, 0, 1, "Share of the hooks that hold a key."), seed=whole(1, 0, 999),
    ),
    slots=dict(board="joinery.dark", frame="joinery.deep", brass="metal.brass", tag="accent.tag"),
    nominal=lambda p: (p["width"], 0.09, 0, 0.045),
    collides=False,
)
def key_rack(s, p):
    """Pigeon holes on a wall, each with a hook, and on most a key with a tag. The wall is at -Z."""
    import random
    rng = random.Random(p["seed"])
    w, h, y0 = p["width"], p["height"], p["lift"]
    s.box("joinery.dark", 0, y0 + h / 2, 0.012, w, h, 0.024)
    for i in range(p["columns"] + 1): s.box("joinery.deep", -w / 2 + w * i / p["columns"], y0 + h / 2, 0.05, 0.016, h, 0.076)
    for j in range(p["rows"] + 1): s.box("joinery.deep", 0, y0 + h * j / p["rows"], 0.05, w + 0.016, 0.016, 0.08)
    for j in range(p["rows"]):
        for i in range(p["columns"]):
            x, y = -w / 2 + w * (i + 0.5) / p["columns"], y0 + h * (j + 0.72) / p["rows"]
            s.rod("metal.brass", [x, y, 0.024], [x, y, 0.045], 0.004, k=6)
            if rng.random() < p["keys"]:
                s.box("metal.brass", x, y - 0.035, 0.04, 0.012, 0.06, 0.004)
                s.box("accent.tag", x + 0.004, y - 0.09, 0.043, 0.03, 0.05, 0.004, r=0.006)


@archetype(
    "fireplace",
    "Hotel",
    "fixture",
    params=dict(
        width=num(1.5, 1.0, 2.4, "Of the surround."),
        height=num(1.25, 1.0, 1.6, "To the top of the shelf."),
        opening=num(0.8, 0.5, 1.2, "Width of the firebox."),
        opening_height=num(0.65, 0.45, 0.9),
        breast=num(0.3, 0.1, 0.6, "How far the surround stands before the wall."),
        hearth=num(0.45, 0.2, 0.8, "The slab before it."),
        lit=flag(True, "Logs that burn."),
    ),
    slots=dict(stone="accent.marble", shelf="joinery.dark", box="accent.soot", log="accent.log", fire="accent.fire", brass="metal.brass"),
    nominal=lambda p: (p["width"] + 0.24, p["breast"] + p["hearth"], 0, (p["breast"] + p["hearth"]) / 2),
    supports=lambda p: {"shelf": (0, p["height"], p["breast"] - 0.1)},
)
def fireplace(s, p):
    """A surround of stone with a firebox, a wooden shelf on two brackets, a slab before it. The wall is at -Z, the room at +Z."""
    w, h, ow, oh, b = p["width"], p["height"], p["opening"], p["opening_height"], p["breast"]
    side_w = (w - ow) / 2
    for end in (-1, 1): s.box("accent.marble", end * (ow / 2 + side_w / 2), (h - 0.1) / 2, b / 2, side_w, h - 0.1, b)
    s.box("accent.marble", 0, oh + (h - 0.1 - oh) / 2, b / 2, ow, h - 0.1 - oh, b)
    # The firebox: dark inside, set back.
    s.box("accent.soot", 0, oh / 2, 0.02, ow, oh, 0.04)
    for end in (-1, 1): s.box("accent.soot", end * (ow / 2 - 0.005), oh / 2, b / 2, 0.01, oh, b - 0.02)
    s.box("accent.soot", 0, oh - 0.005, b / 2, ow, 0.01, b - 0.02)
    s.box("metal.brass", 0, oh + 0.012, b + 0.004, ow + 0.05, 0.024, 0.008)
    for end in (-1, 1): s.box("metal.brass", end * (ow / 2 + 0.013), oh / 2, b + 0.004, 0.024, oh, 0.008)
    # The shelf, on brackets.
    s.box("joinery.dark", 0, h - 0.05, b / 2 + 0.05, w + 0.24, 0.05, b + 0.14, r=0.012)
    s.box("joinery.dark", 0, h - 0.1, b / 2 + 0.02, w + 0.12, 0.05, b + 0.06)
    for end in (-1, 1):
        s.box("joinery.dark", end * (w / 2 + 0.01), h - 0.2, b / 2 + 0.03, 0.09, 0.16, b + 0.02, r=0.02)
    s.box("accent.marble", 0, 0.025, b + p["hearth"] / 2, w + 0.1, 0.05, p["hearth"])
    for i, (x, y, turn) in enumerate(((-0.12, 0.07, 0.1), (0.1, 0.07, -0.15), (0.0, 0.17, 0.05))):
        with s.frame(x, y, b * 0.5, yaw=pi / 2 + turn):
            s.rod("accent.log", [0, 0, -ow * 0.32], [0, 0, ow * 0.32], 0.05, k=9)
    if p["lit"]:
        for x, tall in ((-0.14, 0.2), (0.0, 0.28), (0.13, 0.18)):
            s.ball("accent.fire", x, 0.2 + tall / 2, b * 0.5, 0.06, tall / 2, 0.04)
        s.glow((-ow / 2 + 0.1, 0.25, b * 0.6), (ow / 2 - 0.1, 0.25, b * 0.6), 2.5, 0.9, up=1, color="#ff9a4a")


@archetype(
    "stair_flight",
    "Hotel",
    "fixture",
    params=dict(
        rise=num(3.6, 0.5, 5.0, "From this floor to the next."),
        risers=whole(21, 3, 30),
        tread=num(0.28, 0.22, 0.36),
        width=num(1.1, 0.7, 2.2),
        rail=pick("left", "left", "right", "both", "none", note="Where the balustrade stands, going up."),
        runner=num(0.6, 0, 1, "Share of the width under a carpet. 0 for bare wood."),
        closed=flag(True, "A wall of panels below the open side, so that nobody walks under it."),
    ),
    slots=dict(tread="joinery.dark", riser="joinery.white", string="joinery.white", rail="joinery.deep", baluster="joinery.white", carpet="textile.runner", panel="joinery.light"),
    nominal=lambda p: (p["width"] + 0.2, p["tread"] * (p["risers"] - 1), 0, p["tread"] * (p["risers"] - 1) / 2),
    collides=False,
)
def stair_flight(s, p):
    """A straight flight that goes up along +Z from its foot at the origin: treads with nosings, risers, strings, turned posts and a hand rail.
    `stair_steps(rise, risers, tread)` gives the same treads to whatever walks on it. The floor above begins where the last riser stands."""
    n, w, t = p["risers"], p["width"], p["tread"]
    r = p["rise"] / n
    run = t * (n - 1)
    for i in range(n - 1):
        y, z = r * (i + 1), t * i
        s.box("joinery.dark", 0, y - 0.02, z + t / 2 + 0.01, w, 0.04, t + 0.03, r=0.01)
        s.box("joinery.white", 0, y - r / 2 - 0.02, z + 0.01, w, r - 0.04, 0.02)
        if p["runner"] > 0:
            s.box("textile.runner", 0, y + 0.004, z + t / 2 + 0.012, w * p["runner"], 0.008, t + 0.03)
            s.box("textile.runner", 0, y - r / 2, z - 0.002, w * p["runner"], r, 0.006)
    s.box("joinery.white", 0, p["rise"] - r / 2 - 0.02, run + 0.01, w, r - 0.04, 0.02)
    slope = p["rise"] / (run + t)
    sides = {"left": (-1,), "right": (1,), "both": (-1, 1), "none": ()}[p["rail"]]
    for end in (-1, 1):
        x = end * (w / 2 + 0.02)
        # The string: a board along the slope.
        s.beam("joinery.white", [[x, 0.17, 0], [x, 0.17 + slope * run, run]], 0.04, 0.3)
        if end in sides:
            for i in range(n - 1):
                for k in (0.3, 0.8):
                    z = t * (i + k)
                    y = r * (i + 1)
                    s.rod("joinery.white", [x, y, z], [x, y + 0.86 + (k - 0.3) * r * 0.0, z], 0.014, k=6)
            top = 0.9
            s.beam("joinery.deep", [[x, r + top, t * 0.3], [x, r * (n - 1) + top + slope * t * 0.5, run]], 0.06, 0.05)
            for z, y in ((0.0, 0.0), (run + 0.02, p["rise"] - r)):
                s.box("joinery.deep", x, y + 0.6, z, 0.1, 1.2, 0.1)
                s.box("joinery.deep", x, y + 1.22, z, 0.13, 0.04, 0.13)
            if p["closed"]:
                for near, far in ((0, run), (run, 0)):
                    s.patch("joinery.light", np.array([[[x, 0, near], [x, 0, far]], [[x, slope * near + 0.001, near], [x, slope * far + 0.001, far]]], float))
    s.interaction("climb", (0, 0, -0.4), rise=p["rise"], risers=n, tread=t, width=w)


@archetype(
    "lift_cage",
    "Hotel",
    "fixture",
    params=dict(width=num(1.3, 0.9, 2.0), depth=num(1.3, 0.9, 2.0), height=num(2.4, 2.0, 3.2), bars=whole(14, 6, 30, "Across the front."), dial=flag(True, "A brass plate with a hand over the gate.")),
    slots=dict(bar="metal.black", brass="metal.brass", car="joinery.dark", floor="joinery.deep", glass="glass"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
)
def lift_cage(s, p):
    """The cage of an old lift, of the kind called a birdcage: bars, a folding gate at +Z, a car of dark wood inside. It does not move."""
    w, d, h = p["width"], p["depth"], p["height"]
    for ex in (-1, 1):
        for ez in (-1, 1): s.box("metal.black", ex * (w / 2 - 0.025), h / 2, ez * (d / 2 - 0.025), 0.05, h, 0.05)
    for y in (0.03, h * 0.45, h - 0.03):
        for ez in (-1, 1): s.box("metal.black", 0, y, ez * (d / 2 - 0.025), w, 0.04, 0.03)
        for ex in (-1, 1): s.box("metal.black", ex * (w / 2 - 0.025), y, 0, 0.03, 0.04, d)
    n = p["bars"]
    for i in range(1, n):
        x = -w / 2 + w * i / n
        s.rod("metal.black", [x, 0.05, d / 2 - 0.025], [x, h - 0.05, d / 2 - 0.025], 0.007, k=6)
    m = max(4, int(n * d / w))
    for i in range(1, m):
        z = -d / 2 + d * i / m
        for ex in (-1, 1): s.rod("metal.black", [ex * (w / 2 - 0.025), 0.05, z], [ex * (w / 2 - 0.025), h - 0.05, z], 0.007, k=6)
    # The gate's scissors, drawn as two rows of slanting bars.
    for i in range(n):
        x0, x1 = -w / 2 + w * i / n, -w / 2 + w * (i + 1) / n
        for y0, y1 in ((0.5, 1.1), (1.1, 0.5), (1.1, 1.7), (1.7, 1.1)):
            s.rod("metal.brass", [x0, y0, d / 2 - 0.005], [x1, y1, d / 2 - 0.005], 0.004, k=5)
    s.box("joinery.deep", 0, 0.02, 0, w - 0.12, 0.04, d - 0.12)
    s.box("joinery.dark", 0, h / 2, -d / 2 + 0.08, w - 0.14, h - 0.2, 0.03)
    for ex in (-1, 1): s.box("joinery.dark", ex * (w / 2 - 0.08), 0.55, 0, 0.03, 1.0, d - 0.16)
    s.box("joinery.dark", 0, h - 0.1, 0, w - 0.14, 0.03, d - 0.16)
    if p["dial"]:
        s.box("metal.brass", 0, h + 0.1, d / 2 - 0.03, 0.4, 0.2, 0.02)
        s.rod("metal.black", [0, h + 0.03, d / 2 - 0.012], [0.1, h + 0.15, d / 2 - 0.012], 0.006, k=6)


@archetype(
    "wicker_chair",
    "Hotel",
    "fixture",
    params=dict(width=num(0.72, 0.55, 0.95), depth=num(0.68, 0.5, 0.9), seat=num(0.42, 0.36, 0.5), back=num(0.82, 0.7, 1.0, "Top of the back."), cushion=flag(True)),
    slots=dict(wicker="accent.wicker", cushion="textile.seat"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    loose=True,
)
def wicker_chair(s, p):
    """A tub chair woven of cane: a round back that runs down into the arms, a skirt to the floor, a striped pad. It faces +Z."""
    w, d, seat, back = p["width"], p["depth"], p["seat"], p["back"]
    k = 14
    for i in range(k + 1):
        a = pi * i / k                      # from one arm round the back to the other
        x, z = cos(a) * (w / 2 - 0.03), -sin(a) * (d / 2 - 0.03) + 0.02
        top = seat + 0.2 + (back - seat - 0.2) * sin(a) ** 1.5
        s.rod("accent.wicker", [x, 0.02, z], [x * 1.04, top, z * 1.04 - 0.01], 0.022, k=6)
    ring = [[cos(pi * i / k) * (w / 2 - 0.03) * 1.04, seat + 0.2 + (back - seat - 0.2) * sin(pi * i / k) ** 1.5, (-sin(pi * i / k) * (d / 2 - 0.03) + 0.02) * 1.04 - 0.01] for i in range(k + 1)]
    s.tube("accent.wicker", ring, 0.03, k=8)
    s.box("accent.wicker", 0, seat - 0.05, 0.02, w - 0.08, 0.06, d - 0.1, r=0.03)
    s.box("accent.wicker", 0, seat / 2 - 0.04, d / 2 - 0.06, w - 0.1, seat - 0.08, 0.02)
    for ex in (-1, 1): s.rod("accent.wicker", [ex * (w / 2 - 0.05), 0, d / 2 - 0.05], [ex * (w / 2 - 0.05), seat + 0.2, d / 2 - 0.05], 0.024, k=6)
    if p["cushion"]: s.cushion_at("textile.seat", 0, seat + 0.03, 0.03, w - 0.16, 0.08, d - 0.18)
    s.interaction("sit", (0, seat + 0.08, 0.02))
