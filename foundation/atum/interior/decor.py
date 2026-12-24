"""What makes a home lived in: pictures, lamps, fans, air conditioning, plants and cushions."""

from math import cos, pi, radians, sin

import numpy as np

from .bath import looking_glass
from .furniture import bent
from .props import VASES, V, wall
from .registry import archetype, flag, num, pick, whole


@archetype(
    "picture",
    "Decor",
    "fixture",
    styles=dict(canvas={}, framed=dict(frame=0.018)),
    params=dict(
        width=num(0.6, 0.1, 3),
        height=num(0.8, 0.1, 2.4),
        bottom=num(1.2, 0, 2.6, "Lower edge above the floor."),
        frame=num(0.006, 0.002, 0.08, "Width of the frame on the face."),
    ),
    slots=dict(image="accent.art", frame="joinery.white"),
    nominal=lambda p: (p["width"], 0.034, 0, 0.017),
    collides=False,
)
def picture(s, p):
    """A canvas or framed print on a wall. The image is a finish whose map is a generic motif."""
    w, h, f = p["width"], p["height"], p["frame"]
    with s.frame(0, p["bottom"] + h / 2, 0):
        s.box("joinery.white", 0, 0, 0.013, w, h, 0.026, 0.002)
        for e in (-1, 1):
            s.box("joinery.white", e * (w - f) / 2, 0, 0.018, f, h, 0.032, 0.001)
            s.box("joinery.white", 0, e * (h - f) / 2, 0.018, w - 2 * f, f, 0.032, 0.001)
        x, y = np.meshgrid([f - w / 2, w / 2 - f], [f - h / 2, h / 2 - f])
        # One whole tile of the map, however large the picture is.
        s.patch("accent.art", np.stack([x, y, 0 * x + 0.0275], -1),
                uv=np.stack(np.meshgrid([0.0, 1.0], [1.0, 0.0]), -1) * s.materials[s.resolve("accent.art")][4])


@archetype(
    "wall_mirror",
    "Decor",
    "fixture",
    styles=dict(plain={}, framed=dict(frame=0.02)),
    params=dict(
        width=num(0.6, 0.15, 3),
        height=num(1.6, 0.2, 2.8),
        bottom=num(0.4, 0, 2.2, "Lower edge above the floor."),
        frame=num(0, 0, 0.08, "Width of the frame on the face."),
    ),
    slots=dict(frame="metal.brass"),
    nominal=lambda p: (p["width"], 0.03, 0, 0.015),
    collides=False,
)
def wall_mirror(s, p):
    """A looking glass on a wall, plain or framed."""
    w, h, f, y = p["width"], p["height"], p["frame"], p["bottom"]
    s.box("mirror", 0, y + h / 2, 0.01, w - 2 * f, h - 2 * f, 0.02, 0.001)
    if f:
        for e in (-1, 1):
            s.box("metal.brass", e * (w - f) / 2, y + h / 2, 0.0125, f, h, 0.025, 0.002)
            s.box("metal.brass", 0, y + h / 2 + e * (h - f) / 2, 0.0125, w - 2 * f, f, 0.025, 0.002)
    looking_glass(s, 0, y + h / 2, 0.024, w - 2 * f - 0.004, h - 2 * f - 0.004)


@archetype(
    "air_grille",
    "Decor",
    "fixture",
    params=dict(
        width=num(1.2, 0.2, 4),
        height=num(0.14, 0.05, 0.6),
        bottom=num(2.5, 0.05, 3.6, "Lower edge above the floor."),
        blades=whole(4, 1, 12),
    ),
    slots=dict(frame="joinery.white", blades="metal.graphite"),
    nominal=lambda p: (p["width"], 0.03, 0, 0.015),
    collides=False,
)
def air_grille(s, p):
    """A linear grille of a ducted air conditioner, in a wall or in the face of a lowered ceiling."""
    w, h, y, b = p["width"], p["height"], p["bottom"] + p["height"] / 2, 0.018
    s.box("metal.graphite", 0, y, 0.004, w - b, h - b, 0.008)
    for e in (-1, 1):
        s.box("joinery.white", e * (w - b) / 2, y, 0.009, b, h, 0.018, 0.002)
        s.box("joinery.white", 0, y + e * (h - b) / 2, 0.009, w - 2 * b, b, 0.018, 0.002)
    for i in range(p["blades"]):
        with s.frame(0, y + ((i + 0.5) / p["blades"] - 0.5) * (h - 2 * b), 0.011, pitch=0.5):
            s.box("joinery.white", 0, 0, 0, w - 2 * b, 0.003, 0.014)


@archetype(
    "split_ac",
    "Decor",
    "fixture",
    params=dict(bottom=num(2.2, 1.6, 2.6, "Lower edge above the floor.")),
    slots=dict(body="joinery.white", flap="metal.graphite"),
    nominal=(0.86, 0.22, 0, 0.11),
    collides=False,
)
def split_ac(s, p):
    """Wall-hung indoor unit with a rounded face and an air slot."""
    with s.frame(0, p["bottom"], 0):
        s.box("joinery.white", 0, 0.155, 0.1, 0.86, 0.28, 0.2, 0.045, 4)
        # The case is rounded all over, but its back lies flat on the wall. A wedge of air there would
        # draw a dark line, so a plate with the same rounded outline closes it.
        with s.frame(0, 0.155, 0.0005, pitch=pi / 2):
            s.prism("joinery.white", 0, 0.025, 0, 0.859, 0.05, 0.279, (0.045,) * 4)
        s.box("metal.graphite", 0, 0.03, 0.14, 0.72, 0.014, 0.09, 0.004)
        s.box("joinery.white", 0, 0.024, 0.165, 0.74, 0.008, 0.07, 0.003)


@archetype(
    "outdoor_unit",
    "Decor",
    "fixture",
    styles=dict(fan={}, covered={}),
    params=dict(bottom=num(0.1, 0, 2.6, "Lower edge above the floor.")),
    slots=dict(case="joinery.white", grille="metal.black", bracket="metal.steel"),
    nominal=(0.82, 0.32, 0, 0.16),
    collides=False,
)
def outdoor_unit(s, p):
    """The outside half of an air conditioner on brackets, bare or under a dark cover."""
    with s.frame(0, p["bottom"], 0):
        for e in (-1, 1):
            s.box("metal.steel", e * 0.28, 0.012, 0.17, 0.035, 0.024, 0.34, 0.003)
        if p["style"] == "covered":
            s.cushion_at("metal.black", 0, 0.32, 0.17, 0.86, 0.6, 0.33, 0.03, 0.01, 4)
            return
        s.box("joinery.white", 0, 0.305, 0.17, 0.82, 0.55, 0.3, 0.018, 2)
        with s.frame(-0.11, 0.305, 0.32, pitch=pi / 2):
            s.disc("metal.black", 0, 0, 0, 0.215, 0.006, 40)
            for r in (0.06, 0.11, 0.16, 0.205):
                s.ring("metal.steel", 0, 0.009, 0, r, 0.0025, k=32)


@archetype(
    "fan",
    "Decor",
    "fixture",
    styles=dict(tower={}, loop=dict(height=1.05)),
    params=dict(height=num(1.0, 0.6, 1.3)),
    slots=dict(body="joinery.white", grille="metal.graphite"),
    nominal=(0.3, 0.3, 0, 0),
    loose=True,
)
def fan(s, p):
    """A slim tower fan, or a purifier with an open loop."""
    h = p["height"]
    m = "joinery.white"
    if p["style"] == "tower":
        s.disc(m, 0, 0, 0, 0.145, 0.022, 40)
        s.disc(m, 0, 0.022, 0, 0.055, 0.05, 28)
        s.prism(m, 0, 0.07 + (h - 0.07) / 2, 0, 0.14, h - 0.07, 0.14, (0.06, 0.06, 0.06, 0.06), 6)
        for i in range(9):
            s.box("metal.graphite", 0, 0.3 + (h - 0.45) * i / 8, 0.0702, 0.07, 0.006, 0.003)
        return
    s.disc(m, 0, 0, 0, 0.112, 0.4 * h, 40)
    s.box("metal.graphite", 0, 0.33 * h, 0.112, 0.04, 0.04, 0.004, 0.0015)
    low, high, r = 0.42 * h, h, 0.066
    a = np.linspace(0, pi, 13)
    path = [[r, low, 0], *[[r * cos(t), high - r + r * sin(t), 0] for t in a], [-r, low, 0]]
    s.beam(m, path, 0.026, 0.11, (0, 0, 1), k=12)
    s.box(m, 0, low, 0, 0.17, 0.05, 0.12, 0.012, 2)


@archetype(
    "wall_fan",
    "Decor",
    "fixture",
    params=dict(bottom=num(1.9, 1.2, 2.6, "Lower edge above the floor."), diameter=num(0.42, 0.25, 0.6),
                turned=num(0, -60, 60, "Degrees the head looks to its own left.")),
    slots=dict(body="joinery.white", blades="joinery.white", grille="metal.steel"),
    nominal=lambda p: (p["diameter"], 0.36, 0, 0.18),
    collides=False,
)
def wall_fan(s, p):
    """A fan on the wall: a foot, a short arm and a round cage with three blades."""
    r = p["diameter"] / 2
    y = p["bottom"] + r
    s.box("joinery.white", 0, y - 0.05, 0.02, 0.12, 0.2, 0.04, 0.012, 2)
    s.tube("joinery.white", bent([[0, y - 0.09, 0.035], [0, y - 0.07, 0.09], [0, y - 0.01, 0.12]], 12), 0.016, 10)
    with s.frame(0, y, 0.13, yaw=radians(p["turned"])):
        with s.frame(pitch=pi / 2):
            s.disc("joinery.white", 0, 0, 0, 0.055, 0.1, 28)
            s.disc("joinery.white", 0, 0.13, 0, 0.032, 0.03, 24)
        for i in range(3):
            # Broad blades with a twist, from the hub to just inside the cage.
            u, v = np.meshgrid(np.linspace(-1, 1, 9), np.linspace(0, 1, 9))
            out = r * (0.14 + 0.76 * v)
            half = (0.25 + 0.55 * np.sin(np.clip(v * 1.25, 0, 1) * pi / 2)) * 0.95
            a = 2 * pi * i / 3 + u * half * (1 - 0.35 * v**6)
            sheet = np.stack([out * np.cos(a), out * np.sin(a), 0.135 + 0.022 * u], -1)
            s.patch("joinery.white", sheet)
            s.patch("joinery.white", sheet[:, ::-1])
        # The cage: a rim, and wires that arch from it to the middle, before and behind.
        with s.frame(0, 0, 0.13, pitch=pi / 2):
            s.ring("metal.steel", 0, 0, 0, r, 0.005, k=40)
            for z, share in ((0.055, 0.62), (-0.045, 0.62)):
                s.ring("metal.steel", 0, z, 0, r * share, 0.0016, k=36)
        for i in range(30):
            a = 2 * pi * i / 30
            for front, high in ((1, 0.07), (-1, 0.06)):
                t = np.linspace(0.16, 1, 5)
                s.tube("metal.steel", [[r * k * cos(a), r * k * sin(a), 0.13 + front * high * (1 - k**4)] for k in t], 0.0012, 4)
        with s.frame(0, 0, 0.196, pitch=pi / 2):
            s.disc("joinery.white", 0, 0, 0, r * 0.18, 0.006, 24)


@archetype(
    "table_lamp",
    "Decor",
    "prop",
    styles=dict(pleated={}, dome={}, globe={}),
    params=dict(height=num(0.4, 0.2, 0.8)),
    slots=dict(shade="textile.light", base="timber.frame"),
    nominal=(0.24, 0.24, 0, 0),
    inventory=lambda p: {"lamp shade": 1} if p["style"] == "dome" else {},
    loose=True,
)
def table_lamp(s, p):
    """A pleated cone on a turned foot, a metal dome on a bent stem, or a ribbed globe on a metal cone."""
    h = p["height"]
    if p["style"] == "globe":
        r = 0.27 * h
        # A tall cone of metal carries the globe.
        t, v = np.meshgrid(np.linspace(0, 2 * pi, 33), [0.0, 1.0])
        wide, high = (0.135 - 0.075 * v) * h, v * (h - 1.7 * r)
        s.disc("timber.frame", 0, 0, 0, 0.135 * h, 0.004, 32)
        s.patch("timber.frame", np.stack([wide * np.cos(t), high, wide * np.sin(t)], -1)[:, ::-1])
        t, v = np.meshgrid(np.linspace(0, 2 * pi, 97), np.linspace(0.04, 0.985, 12) * pi)
        rib = 1 - 0.06 * (1 - np.abs(np.sin(8 * t)))
        ball = np.stack([rib * np.sin(v) * np.cos(t), np.cos(v) * -0.86, rib * np.sin(v) * np.sin(t)], -1) * r
        s.patch("textile.light", (ball + [0, h - 0.9 * r, 0])[:, ::-1])
        return
    if p["style"] == "pleated":
        s.ball("timber.frame", 0, 0.24 * h, 0, 0.17 * h, 0.24 * h, 0.17 * h, 20)
        s.rod("timber.frame", [0, 0.4 * h, 0], [0, 0.62 * h, 0], 0.01)
        t, v = np.meshgrid(np.linspace(0, 2 * pi, 97), [0.0, 1.0])
        fold = 1 + 0.035 * np.sign(np.sin(24 * t))
        r = (0.3 - 0.17 * v) * h * fold
        sheet = np.stack([r * np.cos(t), (0.55 + 0.45 * v) * h, r * np.sin(t)], -1)
        s.patch("textile.light", sheet[:, ::-1])
        s.patch("textile.light", sheet * [0.985, 1, 0.985])
        s.ball("light", 0, 0.68 * h, 0, 0.028, 0.035, 0.028, 10)
        return
    s.disc("timber.frame", 0, 0, 0, 0.09, 0.016, 36)
    s.tube("timber.frame", bent([[0, 0.016, 0], [-0.03, 0.4 * h, 0], [0.0, 0.85 * h, 0], [0.12, h, 0], [0.18, 0.93 * h, 0]], 24), 0.005, 8)
    with s.frame(0.18, 0.94 * h, 0, pitch=pi):
        s.vessel("lamp shade", "textile.light", 0, 0, 0, [(0.02, 0), (0.075, 0.03), (0.105, 0.09)], wall=0.003, k=36, detail=4, clear=False)
    s.ball("light", 0.18, 0.94 * h - 0.055, 0, 0.026, 0.026, 0.026, 10)


@archetype(
    "pillow",
    "Decor",
    "prop",
    styles=dict(square={}, bed=dict(width=0.62, height=0.4, depth=0.15), bolster=dict(width=0.85, height=0.24, depth=0.24)),
    params=dict(width=num(0.42, 0.15, 1.6), height=num(0.42, 0.15, 0.8), depth=num(0.14, 0.05, 0.5), seed=whole(1, 0, 99)),
    slots=dict(cover="textile.light"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    loose=True,
    grip=0.1,
)
def pillow(s, p):
    """A cushion that leans back, a flat bed pillow or a round bolster."""
    w, h, d = p["width"], p["height"], p["depth"]
    m = "textile.light"
    if p["style"] == "bolster":
        r = h / 2
        x = np.r_[-0.5, -0.499, -0.47, -0.44, np.linspace(-0.4, 0.4, 9), 0.44, 0.47, 0.499, 0.5] * w
        t = np.r_[0.12, 0.35, 0.82, 0.96, [1.0] * 9, 0.96, 0.82, 0.35, 0.12] * r
        s.tube(m, np.stack([x, 0 * x + r, 0 * x], -1), t.tolist(), 24)
        return
    if p["style"] == "bed":
        soft(s, m, w, h, d, p["seed"], flat=True)
        return
    with s.frame(0, 0.5 * h * cos(0.3) + 0.01, 0, pitch=-0.3):
        soft(s, m, w, h, d, p["seed"])


def soft(s, m, w, h, d, seed, flat=False):
    """Two pillowed faces that meet in a thin seam, with corners pulled in."""
    u, v = np.meshgrid(np.linspace(-1, 1, 21), np.linspace(-1, 1, 21))
    turn = np.random.default_rng(seed).uniform(0, 6, 3)
    puff = np.maximum((1 - u**2) * (1 - v**2), 0) ** 0.42 * (1 + 0.04 * np.sin(5 * u + turn[0]) * np.cos(4 * v + turn[1]))
    x, y = u * w / 2 * (1 - 0.06 * (1 - v**2) * u**2), v * h / 2 * (1 - 0.06 * (1 - u**2) * v**2)
    body, sides = dict(kind="solid"), []
    for e in (1, -1):
        z = e * (d / 2 * puff + 0.001)
        p = np.stack([x, y, z], -1) if not flat else np.stack([x, z + d / 2, -y], -1)
        uv = np.stack([x, y], -1)
        s.patch(m, p if e > 0 else p[:, ::-1], uv=uv if e > 0 else uv[:, ::-1], body=body)
        sides.append(np.concatenate([p[0, :-1], p[:-1, -1], p[-1, :0:-1], p[::-1, 0]]))
    # The seam itself. Without it a pillow in the hand is open all round.
    s.patch(m, np.stack(sides[::-1]), body=body)


@archetype(
    "flowers",
    "Decor",
    "prop",
    styles=dict(bouquet={}, berries=dict(spread=0.13, stems=9), blossom=dict(stems=5)),
    params=dict(
        height=num(0.3, 0.1, 1.2, "Flowers above the lip of the vase."),
        spread=num(0.2, 0.05, 0.6, "Radius of the bunch at its top."),
        stems=whole(16, 1, 40),
        vase=pick("jar", *VASES, note="Body of the vase."),
        vase_scale=num(1, 0.4, 2.5),
        seed=whole(1, 0, 9999),
        wall=wall(0.004),
    ),
    slots=dict(bloom="accent.warm", stem="accent.leaf", vase="accent.cool"),
    nominal=lambda p: (2 * p["spread"], 2 * p["spread"], 0, 0),
    inventory=lambda p: {"flowers": 1},
    loose=True,
    grip=0.12,
)
def flowers(s, p):
    """A vase with a bunch of round blooms, berry sprays or open blossoms."""
    k = p["vase_scale"]
    outer = V(VASES[p["vase"]], dtype=float) * k
    s.vessel(p.get("label", "flowers"), "accent.cool", 0, 0, 0, outer, wall=p["wall"], k=28, detail=3, clear=False)
    rng = np.random.default_rng(p["seed"])
    lip, neck = outer[-1][1], 0.55 * outer[:, 0].min()
    for i in range(p["stems"]):
        a, far = i * 2.399963, np.sqrt((i + 0.5) / p["stems"])
        reach = p["spread"] * far
        # A tied bunch is a dome of heads that touch, not a level cap.
        dome = p["style"] == "bouquet"
        high = lip + p["height"] * (1 - (0.68 if dome else 0.45) * far**2) * float(rng.uniform(0.93, 1.04) if dome else rng.uniform(0.85, 1.05))
        at = lambda t: [cos(a) * (neck * 0.5 + reach * t**1.4), lip - 0.02 + (high - lip) * t, sin(a) * (neck * 0.5 + reach * t**1.4)]  # noqa: E731, B023
        s.tube("accent.leaf", [at(t) for t in (0, 0.35, 0.7, 1)], 0.0022, 5)
        if p["style"] == "berries":
            for t in np.linspace(0.35, 1, 9):
                x, y, z = at(t)
                b = rng.uniform(-0.016, 0.016, 3)
                s.ball("accent.warm", x + b[0], y + b[1], z + b[2], 0.0105, 0.0105, 0.0105, 7)
        else:
            x, y, z = at(1)
            size = float(rng.uniform(0.8, 1.2))
            if dome:
                # As large as the bunch asks for, with a heart that stands out of its petals.
                r = size * min(0.05, max(0.022, 1.5 * p["spread"] / p["stems"] ** 0.5))
                with s.frame(x, y, z, pi / 2 - a, pitch=0.9 * far):
                    s.ball("accent.warm", 0, 0, 0, r, r * 0.72, r, 9)
                    s.ball("accent.warm", 0, r * 0.42, 0, r * 0.6, r * 0.5, r * 0.6, 8)
            else:
                r = 0.045 * size
                s.ball("accent.warm", x, y, z, r, r * 0.75, r, 9)
            if p["style"] == "blossom":
                for j in range(5):
                    with s.frame(x, y, z, a + j * 2 * pi / 5):
                        s.ball("accent.warm", 0, 0.004, r, r * 0.55, r * 0.25, r * 0.8, 8)
        if i % 2 == 0:
            x, y, z = at(0.8 if dome else 0.55)
            with s.frame(x, y, z, pi / 2 - a, pitch=-0.5):
                s.ball("accent.leaf", 0, 0, 0.035, 0.022 if dome else 0.014, 0.003, 0.045 if dome else 0.04, 8)


@archetype(
    "branch_tree",
    "Decor",
    "prop",
    params=dict(
        height=num(1.1, 0.4, 2.4),
        spread=num(0.4, 0.15, 1),
        branches=whole(24, 3, 28),
        leaves=whole(54, 4, 90, "Leaves on each branch."),
        leaf=num(0.095, 0.03, 0.2, "Length of a leaf."),
        slim=num(0.2, 0.08, 0.6, "A leaf's width against its length."),
        seed=whole(1, 0, 9999),
    ),
    slots=dict(stem="timber.frame", leaf="accent.leaf"),
    nominal=lambda p: (2 * p["spread"], 2 * p["spread"], 0, 0),
    loose=True,
)
def branch_tree(s, p):
    """An airy small-leaved tree, such as an olive, without its pot. Stand it in or on something."""
    rng = np.random.default_rng(p["seed"])
    h, wide = p["height"], p["spread"]
    trunk = bent([[0, 0, 0], [0.02 * h, 0.3 * h, 0.01], [-0.01 * h, 0.6 * h, 0.02], [0.02, 0.9 * h, 0]], 12)
    s.tube("timber.frame", trunk, np.linspace(0.011, 0.004, 12).tolist(), 8)
    n = p["leaves"]
    for i in range(p["branches"]):
        t = 0.16 + 0.8 * i / max(1, p["branches"] - 1)
        base = trunk[int(t * 11)]
        a = i * 2.399963 + float(rng.uniform(-0.3, 0.3))
        reach = wide * (1.05 - 0.5 * t) * float(rng.uniform(0.7, 1.1))
        rise = h * float(rng.uniform(0.12, 0.3))
        line = bent([base, base + V([cos(a) * reach * 0.5, rise * 0.75, sin(a) * reach * 0.5]),
                     base + V([cos(a) * reach, rise * 0.9, sin(a) * reach])], 14)
        s.tube("timber.frame", line, np.linspace(0.0045, 0.0015, 14).tolist(), 5)
        for j in range(n):
            # Leaves sit on short twigs all round the branch, so the crown closes up.
            at = line[min(13, 2 + int(j / n * 12))] + rng.normal(0, 0.3, 3) * p["leaf"]
            turn = a + (1 if j % 2 else -1) * float(rng.uniform(0.2, 1.6))
            up = float(rng.uniform(-0.7, 0.8))
            out = V([cos(turn) * cos(up), sin(up), sin(turn) * cos(up)])
            flat = np.cross(out, V([0, 1, 0]) + rng.uniform(-0.5, 0.5, 3))
            flat /= np.linalg.norm(flat)
            long = p["leaf"] * float(rng.uniform(0.7, 1.15))
            # One pointed blade: a flat rhomb with the light of its own upper side.
            side = flat * long * p["slim"] / 2
            blade = np.stack([[at, at + out * long * 0.45 + side], [at + out * long * 0.45 - side, at + out * long]])
            n_ = np.broadcast_to(np.cross(side, out) / np.linalg.norm(np.cross(side, out)), blade.shape)
            v, u = np.gradient(blade, axis=(0, 1))
            if np.cross(u, v)[0, 0] @ n_[0, 0] < 0:
                blade = blade[:, ::-1]
            s.patch("accent.leaf", blade, n_)
            s.patch("accent.leaf", blade[:, ::-1], -n_)
