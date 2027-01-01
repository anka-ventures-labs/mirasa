"""What a café and its yard have that a home has not: a counter to order at, a case of pastries, a menu
board, the machine, and the furniture of a court: picnic tables, director's chairs, planters, a picket fence.

Sizes are those of the common makes, each named at its builder. They were first set beside photographs of a café
court in Santa Monica (Wanderlust, `places/bixby/sources/venues/sm_bubueys`).
"""

from math import atan2, cos, pi, sin

import numpy as np

from .registry import archetype, flag, num, pick, whole


def _sit(s, x, y, z, yaw):
    """A seat whose sitter looks along `yaw`, 0 toward +Z."""
    ahead = (x + 2 * sin(yaw), y + 0.65, z + 2 * cos(yaw))
    s.interaction("sit", (x, y, z), eye=s.world_point(x, y + 0.7, z), target=s.world_point(*ahead))


# ---------- the court ----------


@archetype(
    "picnic_table",
    "Court",
    "fixture",
    params=dict(
        length=num(1.83, 1.2, 2.44, "Along the boards. Six feet is the common one, eight the long one."),
        height=num(0.75, 0.68, 0.8, "Top of the table."),
        seat=num(0.44, 0.38, 0.48, "Top of the benches."),
        board=num(0.14, 0.085, 0.24, "Width of a board: 0.14 is a 2 by 6."),
        thick=num(0.038, 0.02, 0.05),
    ),
    slots=dict(boards="joinery.white", frame="joinery.white"),
    nominal=lambda p: (p["length"], 1.5, 0, 0),
    supports=lambda p: {"top": (0, p["height"], 0), "left": (-p["length"] * 0.3, p["height"], 0), "right": (p["length"] * 0.3, p["height"], 0)},
    landing=lambda p: (p["height"],),
    loose=True,
)
def picnic_table(s, p):
    """The A-frame table with a bench on either side, of boards 38 mm thick: five on top, two a bench."""
    long, top, seat, b, t = p["length"], p["height"], p["seat"], p["board"], p["thick"]
    gap = 0.006
    for i in range(5):
        s.box("joinery.white", 0, top - t / 2, (i - 2) * (b + gap), long, t, b)
    out = 0.62
    for e in (-1, 1):
        for i in (-0.5, 0.5):
            s.box("joinery.white", 0, seat - t / 2, e * (out + i * (b + gap)), long, t, b)
        for x in (-long * 0.26, long * 0.26):
            _sit(s, x, seat, e * out, 0 if e < 0 else pi)
    for e in (-1, 1):
        x = e * (long / 2 - 0.2)
        # Legs splay from under the top to beyond the benches' inner edge.
        for a in (-1, 1):
            s.beam("joinery.white", [[x, 0.035, a * 0.6], [x, top - t, a * 0.22]], t, b, up=(0, 0, 1))
        s.box("joinery.white", x - e * t, top - t - b / 2, 0, t, b, 5 * b + 0.02)
        s.box("joinery.white", x - e * t, seat - t - b / 2, 0, t, b, 2 * (out + b) + 0.02)
        s.beam("joinery.white", [[x - e * t, seat - t - b / 2, 0], [e * 0.08, top - t - 0.01, 0]], t, 0.09, up=(0, 0, 1))
    s.solid(0, 0, long, 0.74)
    for e in (-1, 1):
        s.solid(0, e * out, long, 0.3)


@archetype(
    "director_chair",
    "Court",
    "fixture",
    params=dict(
        width=num(0.56, 0.5, 0.62),
        seat=num(0.46, 0.42, 0.78, "Top of the cloth. A tall one for a counter has 0.76."),
    ),
    slots=dict(frame="timber.frame", cloth="textile.seat"),
    nominal=lambda p: (p["width"], 0.46, 0, 0),
    loose=True,
)
def director_chair(s, p):
    """A folding chair of crossed legs with a cloth seat and back, as film crews and cafés have them."""
    w, h = p["width"], p["seat"]
    d, x = 0.42, w / 2 - 0.015
    arm, top = h + 0.2, h + 0.4
    _sit(s, 0, h - 0.02, 0, 0)
    for z in (-d / 2 + 0.03, d / 2 - 0.03):
        for e in (-1, 1):
            s.beam("timber.frame", [[e * x, 0.03, z], [-e * x, h - 0.03, z]], 0.02, 0.032, up=(0, 0, 1))
    for e in (-1, 1):
        s.box("timber.frame", e * x, 0.016, 0, 0.03, 0.032, d + 0.04)
        s.box("timber.frame", e * x, h - 0.02, 0, 0.03, 0.036, d)
        s.box("timber.frame", e * x, (h + arm) / 2, d / 2 - 0.02, 0.03, arm - h, 0.022)
        s.box("timber.frame", e * x, (h + top) / 2, -d / 2 + 0.012, 0.03, top - h, 0.022)
        s.box("timber.frame", e * x, arm + 0.01, 0.01, 0.05, 0.02, d + 0.03)
    # The cloth sags between its rails.
    u = np.linspace(-1, 1, 9)
    v = np.linspace(-d / 2 + 0.02, d / 2 - 0.02, 4)
    grid = np.stack([np.broadcast_to(u[None] * x, (4, 9)), np.broadcast_to(h - 0.035 * (1 - u[None] ** 2), (4, 9)), np.broadcast_to(v[:, None], (4, 9))], -1)
    uv = np.stack(np.broadcast_arrays(u[None] * x, v[:, None]), -1)
    s.patch("textile.seat", grid, uv=uv)
    s.patch("textile.seat", grid[::-1] - [0, 0.004, 0], uv=uv[::-1])
    y = np.linspace(top - 0.19, top - 0.01, 3)
    back = np.stack([np.broadcast_to(u[None] * x, (3, 9)), np.broadcast_to(y[:, None], (3, 9)), np.broadcast_to(-d / 2 + 0.012 - 0.03 * (1 - u[None] ** 2), (3, 9))], -1)
    buv = np.stack(np.broadcast_arrays(u[None] * x, y[:, None]), -1)
    s.patch("textile.seat", back[::-1], uv=buv[::-1])
    s.patch("textile.seat", back - [0, 0, 0.004], uv=buv)
    s.solid(0, 0, w, d)


@archetype(
    "planter_box",
    "Court",
    "fixture",
    params=dict(
        width=num(1.2, 0.4, 3.0),
        depth=num(0.45, 0.25, 1.0),
        height=num(0.6, 0.3, 1.0),
        board=num(0.14, 0.08, 0.2, "Height of one board."),
    ),
    slots=dict(boards="timber.frame", soil="accent.soil"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    supports=lambda p: {"soil": (0, p["height"] - 0.05, 0)},
)
def planter_box(s, p):
    """A trough of boards on edge with corner posts, filled with earth to a hand below the rim."""
    w, d, h, b = p["width"], p["depth"], p["height"], p["board"]
    rows = max(1, round(h / b))
    b = h / rows
    for i in range(rows):
        y = (i + 0.5) * b
        for e in (-1, 1):
            s.box("timber.frame", 0, y, e * (d / 2 - 0.011), w, b - 0.004, 0.022)
            s.box("timber.frame", e * (w / 2 - 0.011), y, 0, 0.022, b - 0.004, d - 0.044)
    for e in (-1, 1):
        for a in (-1, 1):
            s.box("timber.frame", e * (w / 2 - 0.045), h / 2, a * (d / 2 - 0.045), 0.045, h, 0.045)
    s.box("accent.soil", 0, h - 0.07, 0, w - 0.05, 0.04, d - 0.05)
    s.solid(0, 0, w, d)


POTS = {
    # (radius, height) from foot to lip, as shares of the widest radius and of the height.
    "tall": [(0.72, 0), (0.8, 0.04), (0.97, 0.5), (1.0, 0.93), (0.96, 1.0)],
    "bowl": [(0.55, 0), (0.62, 0.03), (0.92, 0.45), (1.0, 0.86), (0.93, 0.96), (0.97, 1.0)],
    "urn": [(0.5, 0), (0.56, 0.05), (0.9, 0.3), (1.0, 0.58), (0.86, 0.86), (0.78, 0.95), (0.84, 1.0)],
    "drum": [(0.96, 0), (1.0, 0.03), (1.0, 0.97), (0.97, 1.0)],
}


@archetype(
    "glazed_pot",
    "Court",
    "fixture",
    styles={k: {} for k in POTS},
    params=dict(
        radius=num(0.24, 0.08, 0.6, "At its widest."),
        height=num(0.55, 0.12, 1.1),
    ),
    slots=dict(pot="accent.cool", soil="accent.soil"),
    nominal=lambda p: (2 * p["radius"], 2 * p["radius"], 0, 0),
    supports=lambda p: {"soil": (0, p["height"] - 0.04, 0)},
)
def glazed_pot(s, p):
    """A large pot for a shrub or a small tree: a straight tall one, a bowl, an urn or a drum."""
    r, h = p["radius"], p["height"]
    outline = POTS[p["style"]]
    k = 28
    a = np.linspace(0, 2 * pi, k + 1)
    rings = np.stack([np.stack([q[0] * r * np.sin(a), 0 * a + q[1] * h, q[0] * r * np.cos(a)], -1) for q in outline])
    # The lip turns in and down to the earth.
    lip = outline[-1][0] * r
    inner = [(lip - 0.012, h), (lip - 0.022, h - 0.05)]
    rings = np.r_[rings, np.stack([np.stack([q[0] * np.sin(a), 0 * a + q[1], q[0] * np.cos(a)], -1) for q in inner])]
    run = np.r_[0, np.cumsum(np.linalg.norm(np.diff(rings[:, 0], axis=0), axis=1))]
    s.patch("accent.cool", rings, uv=np.stack(np.broadcast_arrays(a[None] * r, run[:, None]), -1))
    s.disc("accent.cool", 0, 0, 0, outline[0][0] * r, 0.004, k)
    s.disc("accent.soil", 0, h - 0.06, 0, lip - 0.02, 0.012, k)
    s.solid(0, 0, 2 * r, 2 * r)


@archetype(
    "picket_fence",
    "Court",
    "fixture",
    params=dict(
        length=num(2.4, 0.6, 6.0),
        height=num(1.05, 0.6, 1.5),
        picket=num(0.09, 0.04, 0.14, "Width of a picket."),
        gap=num(0.065, 0.02, 0.12),
        feet=flag(True, "Stands on blocks, to be moved in the evening."),
    ),
    slots=dict(wood="joinery.white", feet="accent.concrete"),
    nominal=lambda p: (p["length"], 0.3 if p["feet"] else 0.06, 0, 0),
)
def picket_fence(s, p):
    """A panel of flat pickets on two rails, as before a front yard. With `feet` it is one that a café sets out."""
    long, h, w = p["length"], p["height"], p["picket"]
    n = max(2, int((long + p["gap"]) / (w + p["gap"])))
    step = (long - w) / (n - 1)
    for i in range(n):
        s.box("joinery.white", -long / 2 + w / 2 + i * step, h / 2 + 0.03, 0.012, w, h - 0.06, 0.018)
    for y in (0.3, h - 0.25):
        s.box("joinery.white", 0, y, -0.012, long, 0.07, 0.03)
    if p["feet"]:
        for e in (-1, 1):
            s.box("accent.concrete", e * (long / 2 - 0.12), 0.06, 0, 0.2, 0.12, 0.3, 0.012)
    s.solid(0, 0, long, 0.08)


# ---------- the counter ----------


@archetype(
    "service_counter",
    "Cafe",
    "fixture",
    params=dict(
        width=num(3.6, 1.0, 8.0),
        depth=num(0.75, 0.5, 1.2),
        height=num(1.07, 0.85, 1.2, "Top of the slab: 1.07 m is the common counter to stand at."),
        tile=num(0.2, 0.05, 0.6, "Length of a tile on the front. They are half as high."),
        tile_height=num(0, 0, 0.6, "Height of a tile, if not half its length: as much as the length for square ones."),
        gate=num(0, 0, 1.2, "A gap for the staff at the left end."),
        slab=num(0.05, 0.03, 0.12, "Thickness of the top. 0.05 is stone, 0.09 a baulk of old timber."),
        returns=num(0, 0, 3.0, "Length of a leg that turns back toward the staff at the right end: the counter has a corner."),
        handmade=num(0, 0, 1, "Tiles that were cut and glazed by hand: so much of 3 mm do they stand out of line, and every third is of the second glaze."),
    ),
    slots=dict(top="stone.counter", tiles="accent.cool", tiles_b="tile.cool", grout="accent.grout", inside="joinery.light", kick="metal.graphite"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    supports=lambda p: {"top": (0, p["height"], 0), "left": (-p["width"] * 0.3, p["height"], 0), "right": (p["width"] * 0.3, p["height"], 0),
                        "back": (0, p["height"], -p["depth"] * 0.25), "corner": (p["width"] / 2 - p["depth"] / 2, p["height"], -p["depth"] / 2 - p["returns"] / 2)},
    landing=lambda p: (p["height"],),
)
def service_counter(s, p):
    """A counter to order at: a slab on a body whose front is tiled in running bond. Guests stand at +Z. With `returns` it turns a corner."""
    w, d, h, gate = p["width"], p["depth"], p["height"], p["gate"]
    body = w - gate
    x0 = -w / 2 + gate + body / 2
    _counter_run(s, p, x0, body, d / 2 + 0.03)
    s.interaction("order", (x0, h, d / 2 + 0.45), eye=s.world_point(x0, 1.6, d / 2 + 0.6), target=s.world_point(x0, 1.5, -d / 2 - 0.6))
    s.solid(x0, 0, body, d)
    if p["returns"]:
        # The leg stands at the right end and shows its tiles to whoever comes round that end.
        with s.frame(w / 2 - d / 2, 0, -d / 2 - p["returns"] / 2, yaw=pi / 2):
            _counter_run(s, p, 0, p["returns"], 0.0, seed=7)
        s.solid(w / 2 - d / 2, -d / 2 - p["returns"] / 2, d, p["returns"])


def _counter_run(s, p, x0, body, over, seed=0):
    d, h, slab = p["depth"], p["height"], p["slab"]
    s.box("stone.counter", x0, h - slab / 2, 0, body + 0.04, slab, d + 0.06, 0.008 if slab < 0.07 else 0)
    s.box("joinery.light", x0, (h - slab + 0.1) / 2 + 0.05, -0.02, body - 0.01, h - slab - 0.1, d - 0.06)
    s.box("metal.graphite", x0, 0.05, -0.03, body - 0.02, 0.1, d - 0.1)
    s.box("accent.grout", x0, (h - slab + 0.1) / 2, d / 2 - 0.022, body, h - slab - 0.1, 0.012)
    long, high, joint = p["tile"], p["tile_height"] or p["tile"] / 2, 0.004 + 0.003 * p["handmade"]
    rows = max(1, round((h - slab - 0.1) / high))
    high = (h - slab - 0.1) / rows
    rng = np.random.default_rng(int(body * 1000) + seed)
    for j in range(rows):
        at = -body / 2 - (long / 2 if j % 2 else 0)
        while at < body / 2 - 0.001:
            a, b = max(at, -body / 2), min(at + long, body / 2)
            if b - a > 0.012:
                out = rng.uniform(0, 0.003) * p["handmade"]
                glaze = "tile.cool" if p["handmade"] and rng.random() < 0.34 else "accent.cool"
                s.box(glaze, x0 + (a + b) / 2, 0.1 + (j + 0.5) * high, d / 2 - 0.012 + out, b - a - joint, high - joint, 0.012)
            at += long


@archetype(
    "pastry_case",
    "Cafe",
    "prop",
    params=dict(
        width=num(1.2, 0.5, 2.0),
        depth=num(0.5, 0.3, 0.7),
        height=num(0.46, 0.25, 0.7),
        tiers=whole(2, 1, 3),
        filled=flag(True, "With pastries on boards."),
    ),
    slots=dict(frame="timber.frame", glass="glass", board="joinery.light", bake="accent.bake", bake_dark="accent.crust", paper="ceramic.white"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
)
def pastry_case(s, p):
    """A glazed case of timber rails that stands on a counter, open to the staff behind. Its boards carry what was baked that morning."""
    w, d, h, n = p["width"], p["depth"], p["height"], p["tiers"]
    r = 0.028
    for e in (-1, 1):
        for a in (-1, 1):
            s.box("timber.frame", e * (w / 2 - r / 2), h / 2, a * (d / 2 - r / 2), r, h, r)
        for y in (r / 2, h - r / 2):
            s.box("timber.frame", 0, y, e * (d / 2 - r / 2), w - 2 * r, r, r)
            s.box("timber.frame", e * (w / 2 - r / 2), y, 0, r, r, d - 2 * r)
        s.box("glass", e * (w / 2 - r / 2), h / 2, 0, 0.005, h - 2 * r, d - 2 * r)
    s.box("timber.frame", 0, h / 2, d / 2 - r / 2, r * 0.8, h - 2 * r, r * 0.8)
    s.box("glass", 0, h / 2, d / 2 - r / 2, w - 2 * r, h - 2 * r, 0.004)
    s.box("glass", 0, h - r / 2, 0, w - 2 * r, 0.005, d - 2 * r)
    rng = np.random.default_rng(int(w * 1000) + n)
    for i in range(n):
        y = r + (h - 2 * r) * i / n
        s.box("joinery.light", 0, y + 0.006, -0.005, w - 2 * r - 0.01, 0.012, d - 2 * r - 0.02)
        if not p["filled"]:
            continue
        count = max(2, int((w - 0.1) / 0.3))
        for j in range(count):
            x = -w / 2 + 0.05 + (j + 0.5) * (w - 0.1) / count
            s.disc("ceramic.white", x, y + 0.012, 0, 0.115, 0.006, 20)
            kind = (i + j) % 3
            for q in range(5 if kind else 3):
                a = q * 2 * pi / (5 if kind else 3) + rng.uniform(0, 1)
                px, pz = x + 0.062 * cos(a), 0.062 * sin(a)
                if kind == 0:      # a crescent, as a croissant
                    with s.frame(px, y + 0.018, pz, yaw=a):
                        s.ball("accent.bake", 0, 0.022, 0, 0.1, 0.05, 0.052, 10)
                        s.ball("accent.crust", 0, 0.03, 0, 0.06, 0.042, 0.04, 8)
                elif kind == 1:    # a round bun
                    s.ball("accent.bake", px, y + 0.04, pz, 0.072, 0.055, 0.072, 10)
                else:              # a slice of loaf
                    with s.frame(px, y + 0.018, pz, yaw=a):
                        s.box("accent.crust", 0, 0.025, 0, 0.085, 0.05, 0.03, 0.008)


@archetype(
    "menu_board",
    "Cafe",
    "fixture",
    params=dict(
        width=num(2.4, 0.6, 4.0),
        height=num(0.9, 0.4, 1.6),
        bottom=num(1.9, 0.6, 2.6, "Lower edge above the floor."),
    ),
    slots=dict(board="accent.board", frame="timber.frame"),
    nominal=lambda p: (p["width"], 0.04, 0, 0.02),
    supports=lambda p: {"face": (0, p["bottom"] + p["height"] / 2, 0.026)},
    collides=False,
)
def menu_board(s, p):
    """A board in a timber frame on the wall behind a counter. What is written on it the game writes, at `face`."""
    w, h, y = p["width"], p["height"], p["bottom"] + p["height"] / 2
    s.box("accent.board", 0, y, 0.012, w - 0.06, h - 0.06, 0.012)
    for e in (-1, 1):
        s.box("timber.frame", e * (w / 2 - 0.02), y, 0.02, 0.04, h, 0.03)
        s.box("timber.frame", 0, y + e * (h / 2 - 0.02), 0.02, w - 0.08, 0.04, 0.03)


@archetype(
    "espresso_machine",
    "Cafe",
    "prop",
    params=dict(groups=whole(2, 1, 3, "Brewing groups."), width=num(0, 0, 1.2, "0 gives 0.38 m and 0.22 a group.")),
    slots=dict(body="metal.steel", dark="metal.black", bright="metal.chrome", cup="ceramic.white"),
    nominal=lambda p: (p["width"] or 0.38 + 0.22 * p["groups"], 0.56, 0, 0),
)
def espresso_machine(s, p):
    """A café's machine as its barista sees it from +Z: groups with their handles, two steam wands, a rail of cups on top."""
    n = p["groups"]
    w = p["width"] or 0.38 + 0.22 * n
    d, h = 0.56, 0.5
    for e in (-1, 1):
        for a in (-1, 1):
            s.disc("metal.black", e * (w / 2 - 0.06), 0, a * (d / 2 - 0.06), 0.022, 0.05, 12)
    s.box("metal.black", 0, 0.075, 0.03, w - 0.02, 0.05, d - 0.02, 0.006)                  # the drip tray
    s.box("metal.chrome", 0, 0.102, 0.12, w - 0.06, 0.004, d - 0.24)
    s.box("metal.steel", 0, 0.3, -0.13, w, 0.4, 0.3, 0.02)                                 # the boiler's case
    s.box("metal.steel", 0, 0.41, 0.09, w, 0.18, 0.24, 0.02)                               # the head over the groups
    s.box("metal.black", 0, 0.415, 0.212, w - 0.08, 0.1, 0.004)
    s.box("metal.chrome", 0, h + 0.008, -0.05, w - 0.02, 0.006, d - 0.12)
    for e in (-1, 1):
        s.rod("metal.chrome", [e * (w / 2 - 0.012), h + 0.01, d / 2 - 0.12], [e * (w / 2 - 0.012), h + 0.01, -d / 2 + 0.04], 0.005)
        s.rod("metal.chrome", [e * (w / 2 - 0.012), h + 0.01, d / 2 - 0.12], [e * (w / 2 - 0.012), h + 0.06, d / 2 - 0.12], 0.005)
    s.rod("metal.chrome", [-w / 2 + 0.012, h + 0.06, d / 2 - 0.12], [w / 2 - 0.012, h + 0.06, d / 2 - 0.12], 0.005)
    for i in range(n):
        x = (i - (n - 1) / 2) * 0.22
        s.disc("metal.chrome", x, 0.265, 0.1, 0.034, 0.055, 16)
        s.disc("metal.black", x, 0.24, 0.1, 0.038, 0.026, 16)
        s.rod("metal.black", [x, 0.25, 0.13], [x + 0.03, 0.235, 0.27], 0.011)
        for c in range(2):
            s.disc("ceramic.white", x - 0.045 + c * 0.09, h + 0.012, -0.08, 0.036, 0.055, 14)
    for e in (-1, 1):
        s.tube("metal.chrome", [[e * (w / 2 - 0.05), 0.36, 0.2], [e * (w / 2 - 0.035), 0.3, 0.24], [e * (w / 2 - 0.02), 0.16, 0.25]], 0.006, 8)
        s.ball("metal.black", e * (w / 2 - 0.05), 0.37, 0.215, 0.04, 0.04, 0.04, 10)


@archetype(
    "coffee_urn",
    "Cafe",
    "prop",
    params=dict(height=num(0.42, 0.25, 0.7), radius=num(0.11, 0.06, 0.2)),
    slots=dict(body="metal.steel", dark="metal.black"),
    nominal=lambda p: (2 * p["radius"], 2 * p["radius"] + 0.06, 0, 0.03),
)
def coffee_urn(s, p):
    """A steel urn on three feet with a tap at the front, for brewed coffee and for milk."""
    h, r = p["height"], p["radius"]
    for i in range(3):
        a = i * 2 * pi / 3 + pi
        s.rod("metal.black", [r * 0.75 * sin(a), 0, r * 0.75 * cos(a)], [r * 0.7 * sin(a), 0.06, r * 0.7 * cos(a)], 0.008)
    s.disc("metal.steel", 0, 0.06, 0, r, h - 0.1, 28)
    s.disc("metal.black", 0, h - 0.04, 0, r * 1.02, 0.012, 28)
    s.ball("metal.steel", 0, h - 0.01, 0, 2 * r, 0.06, 2 * r, 16)
    s.ball("metal.black", 0, h + 0.03, 0, 0.03, 0.03, 0.03, 8)
    s.rod("metal.black", [0, 0.11, r - 0.005], [0, 0.11, r + 0.045], 0.009)
    s.rod("metal.black", [0, 0.11, r + 0.04], [0, 0.075, r + 0.04], 0.007)
    s.box("metal.black", 0, 0.135, r + 0.035, 0.014, 0.04, 0.02)


@archetype(
    "bracket_shelf",
    "Cafe",
    "fixture",
    params=dict(
        width=num(1.5, 0.4, 3.0),
        depth=num(0.28, 0.12, 0.45),
        bottom=num(1.5, 0.3, 2.4, "Top of the lower board above the floor."),
        boards=whole(2, 1, 4),
        rise=num(0.36, 0.2, 0.6, "From one board to the next."),
    ),
    slots=dict(wood="timber.frame"),
    nominal=lambda p: (p["width"], p["depth"], 0, p["depth"] / 2),
    supports=lambda p: {f"shelf_{i + 1}": (0, p["bottom"] + i * p["rise"], p["depth"] / 2) for i in range(p["boards"])},
    collides=False,
)
def bracket_shelf(s, p):
    """Rough boards on the wall, each on brackets with a strut, as a shop of reclaimed timber has them."""
    w, d = p["width"], p["depth"]
    n = max(2, int(w / 0.8) + 1)
    for i in range(p["boards"]):
        y = p["bottom"] + i * p["rise"]
        s.box("timber.frame", 0, y - 0.016, d / 2, w, 0.032, d)
        for j in range(n):
            x = -w / 2 + 0.1 + j * (w - 0.2) / (n - 1)
            s.box("timber.frame", x, y - 0.032 - 0.09, 0.016, 0.04, 0.18, 0.032)
            s.box("timber.frame", x, y - 0.05, d / 2 - 0.02, 0.04, 0.036, d - 0.06)
            s.beam("timber.frame", [[x, y - 0.2, 0.03], [x, y - 0.066, d - 0.07]], 0.036, 0.03, up=(1, 0, 0))


@archetype(
    "longboard",
    "Cafe",
    "fixture",
    styles=dict(leaning={}, hung=dict(lean=0.0)),
    params=dict(
        length=num(2.75, 1.6, 3.4, "Nine feet is a longboard."),
        width=num(0.57, 0.4, 0.62),
        lean=num(0.1, 0, 0.3, "How far its foot stands from the wall, as a share of its length."),
        bottom=num(1.6, 0.35, 2.5, "hung: its middle line above the floor."),
    ),
    slots=dict(board="accent.warm", stringer="joinery.light"),
    nominal=lambda p: (p["width"] if p["style"] == "leaning" else p["length"], 0.5 if p["style"] == "leaning" else 0.1, 0, 0.2 if p["style"] == "leaning" else 0.05),
)
def longboard(s, p):
    """A surfboard that leans in a corner with its nose up, or hangs flat on the wall."""
    long, wide = p["length"], p["width"]
    t = np.linspace(0, 1, 25)
    # Outline of a longboard: full in the middle, round at the nose, a little narrower at the tail.
    half = wide / 2 * np.clip(np.sin(pi * (0.04 + 0.92 * t)) ** 0.55, 0, 1) * (0.86 + 0.14 * np.sin(pi * t) ** 0.5)
    thick = 0.035 * np.sin(pi * (0.03 + 0.94 * t)) ** 0.5
    rocker = 0.07 * (2 * t - 1) ** 2
    k = np.linspace(0, 2 * pi, 17)
    rings = np.stack([np.stack([half[i] * np.cos(k), t[i] * long + 0 * k, rocker[i] + thick[i] * np.sin(k)], -1) for i in range(len(t))])
    uv = np.stack(np.broadcast_arrays(t[:, None] * long, k[None] * 0.2), -1)
    if p["style"] == "leaning":
        with s.frame(0, 0, p["lean"] * long + 0.03, pitch=-atan2(p["lean"], 1)):
            s.patch("accent.warm", rings, uv=uv)
            s.box("joinery.light", 0, long / 2, 0.036, 0.008, long * 0.96, 0.003)
        s.solid(0, 0.2, wide, 0.4)
    else:
        with s.frame(-long / 2, p["bottom"], 0.06, roll=-pi / 2):
            s.patch("accent.warm", rings, uv=uv)
            s.box("joinery.light", 0, long / 2, 0.036, 0.008, long * 0.96, 0.003)


# ---------- what a shop has on its shelves and over its head ----------


@archetype(
    "shelf_goods",
    "Cafe",
    "prop",
    styles=dict(mixed={}, cups={}, jars={}, bags={}, cans={}),
    params=dict(width=num(1.2, 0.2, 3.0, "Of the row."), depth=num(0.2, 0.1, 0.4), seed=whole(1, 0, 99)),
    slots=dict(cup="ceramic.white", jar="glass", lid="metal.brass", fill="accent.bake", fill_dark="accent.crust", bag="textile.light", label="joinery.white", can="metal.steel", band="accent.warm"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
)
def shelf_goods(s, p):
    """A row of what a café sells and uses, one thing beside the next for the width of a shelf: cups in stacks, jars of beans and
    leaves, paper bags with a label, cans. Each is a few flat faces, for a shelf holds dozens."""
    rng = np.random.default_rng(p["seed"] * 31 + int(p["width"] * 100))
    kinds = ["cups", "jars", "bags", "cans"] if p["style"] == "mixed" else [p["style"]]
    x, end, kind = -p["width"] / 2, p["width"] / 2, None
    while True:
        # Things of a kind stand together, three to five of them.
        if kind is None or rng.random() < 0.28:
            kind = kinds[rng.integers(len(kinds))]
        wide = {"cups": 0.095, "jars": 0.11, "bags": 0.13, "cans": 0.08}[kind] * rng.uniform(0.92, 1.1)
        if x + wide > end:
            break
        c, z = x + wide / 2, rng.uniform(-0.02, 0.02)
        if kind == "cups":
            for k in range(int(rng.integers(1, 4))):
                s.disc("ceramic.white", c, k * 0.062, z, wide * 0.42, 0.058, 10)
        elif kind == "jars":
            tall = rng.uniform(0.13, 0.2)
            s.disc("accent.bake" if rng.random() < 0.6 else "accent.crust", c, 0.004, z, wide * 0.4, tall * rng.uniform(0.5, 0.9), 10)
            s.disc("glass", c, 0, z, wide * 0.44, tall, 10)
            s.disc("metal.brass", c, tall, z, wide * 0.4, 0.014, 10)
        elif kind == "bags":
            tall = rng.uniform(0.17, 0.24)
            with s.frame(c, 0, z, yaw=rng.uniform(-0.2, 0.2)):
                s.box("textile.light", 0, tall / 2, 0, wide * 0.8, tall, 0.07)
                s.box("joinery.white", 0, tall * 0.5, 0.036, wide * 0.5, tall * 0.3, 0.002)
        else:
            tall = rng.uniform(0.1, 0.13)
            s.disc("metal.steel", c, 0, z, wide * 0.42, tall, 10)
            s.disc("accent.warm", c, tall * 0.25, z, wide * 0.43, tall * 0.45, 10)
        x += wide + rng.uniform(0.008, 0.03)


@archetype(
    "till",
    "Cafe",
    "prop",
    params=dict(drawer=flag(True, "A cash drawer under it.")),
    slots=dict(body="metal.black", screen="panel.black", stand="metal.steel"),
    nominal=(0.4, 0.42, 0, 0),
)
def till(s, p):
    """A screen on a stand that tips toward the staff at -Z, a reader for cards before it toward the guest, a drawer below."""
    y = 0.0
    if p["drawer"]:
        s.box("metal.black", 0, 0.05, 0, 0.4, 0.1, 0.42)
        s.box("metal.steel", 0, 0.05, -0.211, 0.3, 0.012, 0.004)
        y = 0.1
    s.box("metal.steel", 0, y + 0.008, 0, 0.16, 0.016, 0.16)
    s.rod("metal.steel", [0, y + 0.016, 0], [0, y + 0.2, -0.02], 0.014, k=8)
    with s.frame(0, y + 0.24, -0.03, pitch=-0.5):
        s.box("metal.black", 0, 0, 0, 0.27, 0.19, 0.014)
        s.box("panel.black", 0, 0, -0.008, 0.25, 0.17, 0.002)
    with s.frame(0.13, y, 0.14, pitch=0.35):
        s.box("metal.black", 0, 0.03, 0, 0.08, 0.02, 0.15)
        s.box("panel.black", 0, 0.041, -0.03, 0.06, 0.002, 0.05)


@archetype(
    "ceiling_fan",
    "Cafe",
    "fixture",
    params=dict(diameter=num(1.3, 0.9, 1.8), drop=num(0.35, 0.2, 1.0, "Ceiling to the blades."), blades=whole(4, 3, 5), turn=num(20, 0, 90, "Where the blades stand, in degrees.")),
    slots=dict(body="joinery.white", blade="timber.frame"),
    nominal=lambda p: (p["diameter"], p["diameter"], 0, 0),
    ceiling=True,
    collides=False,
)
def ceiling_fan(s, p):
    """A fan on a rod under the ceiling, with flat blades of wood on arms. A game that turns it finds its hub at the origin's `drop` below."""
    drop, r = p["drop"], p["diameter"] / 2
    s.disc("joinery.white", 0, -0.04, 0, 0.07, 0.04, 14)
    s.rod("joinery.white", [0, -drop + 0.1, 0], [0, -0.04, 0], 0.014, k=8)
    s.disc("joinery.white", 0, -drop - 0.03, 0, 0.11, 0.13, 16)
    for i in range(p["blades"]):
        with s.frame(0, -drop, 0, yaw=p["turn"] * pi / 180 + i * 2 * pi / p["blades"]):
            s.box("joinery.white", 0, 0.012, 0.17, 0.035, 0.006, 0.16)
            with s.frame(0, 0, 0.24 + (r - 0.24) / 2, roll=0.21):
                s.box("timber.frame", 0, 0, 0, 0.13, 0.008, r - 0.24)


@archetype(
    "basket_lamp",
    "Cafe",
    "fixture",
    params=dict(drop=num(0.9, 0.3, 2.2, "Ceiling to the basket's rim."), diameter=num(0.5, 0.25, 0.9), height=num(0.34, 0.15, 0.7)),
    slots=dict(weave="textile.light", cord="metal.graphite"),
    nominal=lambda p: (p["diameter"], p["diameter"], 0, 0),
    ceiling=True,
    collides=False,
)
def basket_lamp(s, p):
    """A shade woven of cane, open below: hoops that grow wider downward, staves between them, and the lamp seen through them."""
    drop, r, h = p["drop"], p["diameter"] / 2, p["height"]
    s.disc("metal.graphite", 0, -0.025, 0, 0.05, 0.025, 12)
    s.rod("metal.graphite", [0, -drop + h, 0], [0, -0.02, 0], 0.004, k=6)
    shape = lambda t: r * (0.2 + 0.8 * sin(min(t * 1.15, 1) * pi / 2) ** 0.8)
    hoops = 7
    for i in range(hoops + 1):
        t = i / hoops
        s.ring("textile.light", 0, -drop + h * (1 - t), 0, shape(t), 0.008 if i in (0, hoops) else 0.005, k=14)
    for k in range(12):
        a = k * pi / 6
        path = [[shape(t) * cos(a), -drop + h * (1 - t), shape(t) * sin(a)] for t in np.linspace(0, 1, 6)]
        s.tube("textile.light", np.array(path), 0.004, 4)
    s.ball("light", 0, -drop + h * 0.45, 0, 0.045, 0.06, 0.045, 10)
    s.spec["spots"].append(s.world_point(0, -drop + 0.02, 0))


@archetype(
    "skylight",
    "Cafe",
    "fixture",
    params=dict(length=num(1.2, 0.4, 3.0), width=num(0.8, 0.3, 2.0), well=num(0.25, 0.05, 0.8, "How deep the shaft is seen from below."),
                power=num(1.6, 0, 6, "What the bake lets it throw down, as a strip of lamps would.")),
    slots=dict(frame="joinery.white"),
    nominal=lambda p: (p["length"], p["width"], 0, 0),
    ceiling=True,
    collides=False,
)
def skylight(s, p):
    """A window in the roof, seen from the room: a white shaft and the bright pane at its top. The tool cuts no hole into the ceiling, so the
    shaft hangs a hand below it, and the day it lets in is a strip of light for the bake. A patch of sun is the game's to add."""
    l, w, deep = p["length"], p["width"], p["well"]
    t = 0.03
    for e in (-1, 1):
        s.box("joinery.white", e * (l / 2 + t / 2), -0.04, 0, t, 0.08, w + 2 * t)
        s.box("joinery.white", 0, -0.04, e * (w / 2 + t / 2), l, 0.08, t)
    s.box("light", 0, -0.012, 0, l, 0.004, w)
    if p["power"]:
        for z in (-w / 4, w / 4):
            s.glow((-l / 2, -0.03, z), (l / 2, -0.03, z), 5.0, p["power"] / 2, color="#eef4ff")


@archetype(
    "pipe_run",
    "Cafe",
    "fixture",
    params=dict(length=num(3.0, 0.5, 12.0), drop=num(0.18, 0.06, 0.8, "Ceiling to the pipe's middle."), radius=num(0.04, 0.012, 0.12), bend=flag(True, "It turns up into the ceiling at its right end.")),
    slots=dict(pipe="joinery.white"),
    nominal=lambda p: (p["length"], 2 * p["radius"], 0, 0),
    ceiling=True,
    collides=False,
)
def pipe_run(s, p):
    """A painted pipe under the ceiling on hangers, as an old shed shows its water and its air."""
    l, y, r = p["length"], -p["drop"], p["radius"]
    s.rod("joinery.white", [-l / 2, y, 0], [l / 2, y, 0], r, k=10)
    n = max(2, int(l / 1.4) + 1)
    for i in range(n):
        x = -l / 2 + 0.2 + i * (l - 0.4) / (n - 1)
        s.rod("joinery.white", [x, y, 0], [x, 0, 0], 0.005, k=4)
        s.disc("joinery.white", x, y - r - 0.004, 0, r * 1.25, 2 * r + 0.008, 8)
    if p["bend"]:
        s.rod("joinery.white", [l / 2, y, 0], [l / 2, 0, 0], r, k=10)
        s.ball("joinery.white", l / 2, y, 0, r * 1.15, r * 1.15, r * 1.15, 8)
