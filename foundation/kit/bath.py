"""Vanities, basins, showers and toilets, with their planar mirrors.

Each handed part has its own side parameter. Moving a drain never moves the handset, the
door or the mirror.
"""

from math import pi, sin

import numpy as np

from .kitchen import bowl, counter_round, tap
from .registry import archetype, flag, num, pick, side, sign, whole

# Width and depth of a shower whose size is not given.
SHOWER = (1, 0.785)


def stretch(s):
    """How far this fixture is scaled along its width and its depth.

    Boxes and shelves may stretch with the footprint. Pipes, round mirrors and handles
    may not: draw those in a frame scaled by the inverse.
    """
    return (float(np.linalg.norm(s.T[:, i])) for i in (0, 2))


def looking_glass(s, x, y, z, w, h, oval=False):
    """Declare the live panel just in front of a mirror's glass, facing local +Z."""
    at = s.world_point(x, y, z)
    facing = s.T @ [0, 0, 1]
    yaw = np.degrees(np.arctan2(facing[0], facing[2]))
    panel = dict(
        pos=at,
        yaw=round(float(yaw), 6),
        width=w * float(np.linalg.norm(s.T[:, 0])),
        height=h * float(np.linalg.norm(s.T[:, 1])),
        room=s.spec.get("_room", ""),
    )
    if oval:
        panel["oval"] = True
    if s.owner:
        panel["owner"] = s.owner
    s.spec["mirrors"].append(panel)


@archetype(
    "vanity",
    "Bath",
    "fixture",
    styles=dict(desk_round_led={}, wall_hung=dict(mirror=0.6)),
    params=dict(
        pedestal_side=side("right", "End with the panel leg."),
        mirror=num(0.476, 0.3, 0.9, "Mirror diameter."),
        drawers=whole(1, 1, 3, "Drawer fronts side by side."),
        corner=num(0.09, 0, 0.2, "Radius of a desk's two front corners."),
        lift=num(0, -0.15, 0.1, "Moves the shelf and its mirror. The top stands at 0.85 m."),
    ),
    slots=dict(
        top="joinery.dark",
        drawer="joinery.white",
        leg="joinery.deep",
        ring="metal.brass",
    ),
    nominal=(1.11, 0.55, 0, 0.275),
    supports=lambda p: {"top": (0, 0.8455 + p["lift"], 0.27)},
    handed=dict(
        pedestal=lambda p: sign(p["pedestal_side"])
        if p["style"] == "desk_round_led"
        else 0
    ),
)
def vanity(s, p):
    """Dressing shelf with a drawer and a round mirror in a lit ring."""
    if p["style"] == "desk_round_led":
        with s.feature("pedestal"):
            foot, top = 0.007, 0.697 + p["lift"]
            s.box("joinery.deep", sign(p["pedestal_side"]) * 0.395, (foot + top) / 2, 0.244, 0.057, top - foot, 0.428)
    with s.frame(0, p["lift"], 0):
        shelf_and_mirror(s, p)


def shelf_and_mirror(s, p):
    kx, kz = stretch(s)
    r = p["corner"] if p["style"] == "desk_round_led" else 0
    r = min(r, 0.4 * kx, 0.4 * kz)
    if r:
        # Drawn in metres, so the corner stays round however the desk is proportioned.
        with s.frame(scale=(1 / kx, 1, 1 / kz)):
            s.prism("joinery.dark", 0, 0.761, 0.27 * kz, 1.114 * kx, 0.169, 0.534 * kz, (r, r, 0, 0))
    else:
        s.box("joinery.dark", 0, 0.761, 0.27, 1.114, 0.169, 0.534, 0.026, 2)
    # Drawer fronts stop where the corners start to turn.
    b = 0.557 - max(r / kx + 0.012, 0.0495)
    n = p["drawers"]
    for i in range(n):
        x = b * ((2 * i + 1) / n - 1)
        s.box("joinery.white", x, 0.743, 0.541, 2 * b / n - 0.004 * (n > 1), 0.117, 0.016, 0.004)
    # The mirror stays round, and stays on its desk, however narrow the desk is.
    r = min(p["mirror"], 1.05 * kx) / 2
    y = 0.928 + r
    with s.frame(scale=(1 / kx, 1, 1 / kz)):
        with s.frame(0, y, 0.072, pitch=pi / 2):
            s.disc("mirror", 0, 0, 0, r, 0.021, 48)
            s.ring("light", 0, 0.025, 0, r, 0.009, 1, 64)
            s.ring("metal.brass", 0, 0.02, 0, r + 0.009, 0.006, 1, 64)
        # The glass face stands at z = 0.093, inside the lit ring.
        looking_glass(s, 0, y, 0.096, 2 * r - 0.018, 2 * r - 0.018, oval=True)


@archetype(
    "basin_mirror",
    "Bath",
    "fixture",
    styles=dict(slab={}, framed={}, led_round={}, semi_recessed={}),
    params=dict(
        basin_offset=num(
            0, -0.3, 0.3, "Bowl and tap from the middle. Positive is right."
        ),
        mirror_width=num(1.09, 0.4, 1.4),
        mirror_height=num(0.917, 0.4, 1.3),
        mirror_bottom=num(1.1085, 0.85, 1.4, "Lower edge of the mirror above the floor."),
        lift=num(0, -0.25, 0.15, "Moves the shelf, its bowl and the tap. The top stands at 0.84 m, the slab's bowl at 0.94 m."),
        overhang=num(0, 0, 0.16, "Slab only: how far the front of the bowl reaches down over the face of the shelf, as a semi-recessed square one does."),
    ),
    slots=dict(
        counter="stone.counter",
        bowl="ceramic.white",
        tap="metal.chrome",
        frame="metal.black",
    ),
    nominal=(1.11, 0.574, 0, 0.287),
    supports=lambda p: {"top": (0, 0.8365 + p["lift"], 0.268)},
    handed=dict(basin=lambda p: int(np.sign(p["basin_offset"]))),
    inventory=lambda p: {"basin": 1},
)
def basin_mirror(s, p):
    """Stone washstand with a bowl, tap and a wall mirror."""
    x, w, h = p["basin_offset"], p["mirror_width"], p["mirror_height"]
    with s.frame(0, p["lift"], 0):
        washstand(s, p, x)
    y = p["mirror_bottom"] + h / 2
    if p["style"] == "led_round":
        r = min(w, h) / 2
        with s.frame(0, y, 0.012, pitch=pi / 2):
            s.disc("mirror", 0, 0, 0, r, 0.021, 64)
            s.ring("light", 0, 0.02, 0, r, 0.009, 1, 72)
        looking_glass(s, 0, y, 0.036, 2 * r - 0.018, 2 * r - 0.018, oval=True)
    else:
        s.box("mirror", 0, y, 0.02, w, h, 0.028, 0.006)
        if p["style"] == "framed":
            for e in (-1, 1):
                s.box(
                    "metal.black", e * w / 2, y, 0.024, 0.02, h + 0.02, 0.044, 0.004
                )
                s.box("metal.black", 0, y + e * h / 2, 0.024, w, 0.02, 0.044, 0.004)
        # The slab's front face is at z = 0.034.
        looking_glass(s, 0, y, 0.047, w, h)


def washstand(s, p, x):
    """The shelf, its bowl, the tap and the waste pipe under them."""
    if p["style"] == "semi_recessed":
        behind = round_basin(s, x)
    else:
        s.box("stone.counter", 0, 0.748, 0.268, 1.11, 0.177, 0.525, 0.009)
    with s.feature("basin"):
        if p["style"] == "semi_recessed":
            with s.frame(x, 0.8365, behind):
                tap(s, dict(height=0.2))
        else:
            bowl(s, "basin", x, 0.944, 0.371, 0.501, 0.384, "ceramic.white", 0.11)
            if p["overhang"]:
                s.box("ceramic.white", x, 0.836 - p["overhang"] / 2, 0.549, 0.519, p["overhang"], 0.04, 0.003)
                s.box("ceramic.white", x, (1.778 - p["overhang"]) / 2, 0.5725, 0.519, 0.106 + p["overhang"], 0.009, 0.004, 2)
            with s.frame(x, 0.82, 0.109):
                tap(s, dict(height=0.256))
    s.rod("metal.chrome", [0, 0.452, 0.27], [0, 0.7, 0.27], 0.02)


def round_basin(s, x):
    """A deep stone shelf with a round bowl that stands proud of its top and its front.

    Returns where the tap goes: between the splashback and the rim, however shallow the shelf."""
    kx, kz = stretch(s)
    centre = max(0.574 * kz - 0.215, 0.085 + 0.213)
    s.box("stone.counter", 0, 0.73, 0.225, 1.11, 0.213, 0.45, 0.006)
    s.box("stone.counter", 0, 0.93, 0.012, 1.11, 0.187, 0.024, 0.003)
    # The bowl stays round however the shelf is proportioned.
    with s.feature("basin"), s.frame(x, 0, centre / kz, scale=(1 / kx, 1, 1 / kz)):
        # One closed body: the round underside hangs in front of the shelf, the hollow stays above it.
        s.vessel("basin", "ceramic.white", 0, 0.7, 0,
                 [(0.07, 0), (0.135, 0.018), (0.18, 0.062), (0.2, 0.125), (0.213, 0.2215)],
                 inner=[(0.202, 0.2215), (0.19, 0.18), (0.155, 0.152), (0, 0.145)], wall=0.011, k=56)  # fmt: skip
        s.disc("metal.chrome", 0, 0.8465, 0, 0.026, 0.003)
    return (centre - 0.213 - 0.03) / kz


@archetype(
    "toilet",
    "Bath",
    "fixture",
    styles=dict(close_coupled={}, wall_hung={}, skirted={}),
    params=dict(
        controls=pick(
            "right", "none", "left", "right", note="Washlet panel. Facing the front."
        ),
        lid=pick("closed", "closed", "open", note="An open lid leans on the wall or the cistern."),
        spray=pick("none", "none", "left", "right", note="A hand spray on the wall beside the cistern. Facing the front."),
    ),
    slots=dict(
        body="ceramic.white",
        button="metal.chrome",
        panel="joinery.white",
        keys="metal.steel",
    ),
    nominal=(0.46, 0.722, 0, 0.361),
    handed=dict(
        controls=lambda p: 0 if p["controls"] == "none" else sign(p["controls"]),
        spray=lambda p: 0 if p["spray"] == "none" else sign(p["spray"]),
    ),
    inventory=lambda p: {"toilet bowl": 1},
)
def toilet(s, p):
    """Toilet with a real bowl under its lid and an optional washlet panel."""
    m = "ceramic.white"
    if p["style"] == "close_coupled":
        s.box(m, 0, 0.398, 0.121, 0.404, 0.792, 0.213, 0.071, 3)
        s.box(m, 0, 0.23, 0.233, 0.256, 0.452, 0.311, 0.089, 4)
        s.box(m, 0, 0.803, 0.107, 0.41, 0.04, 0.194, 0.019, 3)
        s.disc("metal.chrome", 0, 0.824, 0.119, 0.032, 0.005)
        outer = [
            (0.128, 0),
            (0.134, 0.017),
            (0.117, 0.174),
            (0.173, 0.29),
            (0.199, 0.372),
            (0.198, 0.418),
        ]
        base = 0
    elif p["style"] == "skirted":
        # A square cistern with a thin lid on a body whose smooth sides run down to the floor.
        s.box(m, 0, 0.58, 0.105, 0.375, 0.35, 0.18, 0.024, 3)
        s.box(m, 0, 0.769, 0.105, 0.392, 0.034, 0.197, 0.012, 2)
        s.disc("metal.chrome", 0, 0.786, 0.105, 0.03, 0.005)
        s.prism(m, 0, 0.21, 0.2, 0.262, 0.42, 0.38, (0.05, 0.05, 0.02, 0.02))
        outer = [(0.121, 0), (0.127, 0.012), (0.139, 0.16), (0.168, 0.3), (0.194, 0.385), (0.198, 0.418)]
        base = 0
    else:
        s.box(m, 0, 0.31, 0.12, 0.34, 0.24, 0.24, 0.05, 3)
        s.box("metal.chrome", 0, 1.02, 0.009, 0.24, 0.16, 0.016, 0.004)
        outer = [(0.1, 0), (0.15, 0.07), (0.185, 0.17), (0.198, 0.248)]
        base = 0.17
    s.vessel(
        "toilet bowl",
        m,
        0,
        base,
        0.417,
        outer,
        ratio=1.464,
        inner=[(0.163, 0.421 - base), (0.138, 0.323 - base), (0, 0.249 - base)],
        clear=False,
        k=48,
    )
    if p["lid"] == "open":
        # The seat stays down round the open bowl.
        s.ring(m, 0, 0.424, 0.417, 0.178, 0.018, k=48, ratio=1.45)
        with s.frame(0, 0.435, 0.262 if p["style"] == "wall_hung" else 0.25, pitch=-pi / 2 + 0.12):
            s.disc(m, 0, 0, 0.27, 0.186, 0.02, 48, 1.4)
    else:
        s.disc(m, 0, 0.429, 0.422, 0.193, 0.041, 48, 1.43)
    if p["spray"] != "none":
        hand_spray(s, sign(p["spray"]))
    if p["controls"] != "none":
        e = sign(p["controls"])
        with s.feature("controls"):
            s.box("joinery.white", e * 0.212, 0.424, 0.319, 0.108, 0.048, 0.235, 0.023)
            for i in range(5):
                s.disc(
                    "metal.steel",
                    e * 0.228,
                    0.449,
                    0.245 + 0.032 * i,
                    0.009,
                    0.003,
                    10,
                )


def hand_spray(s, e):
    """A trigger spray in its holder, with a hose down to a valve."""
    m = "metal.chrome"
    x = e * 0.285
    with s.feature("spray"):
        s.box(m, x, 0.66, 0.018, 0.03, 0.04, 0.034, 0.005)
        s.rod(m, [x, 0.6, 0.045], [x, 0.72, 0.04], 0.012, 0.014)
        s.ball(m, x, 0.735, 0.048, 0.02, 0.024, 0.024)
        s.rod(m, [x, 0.24, 0.002], [x, 0.24, 0.05], 0.013)
        hang = [[x + e * 0.07 * sin(pi * t), 0.6 - 0.36 * t - 0.1 * sin(pi * t), 0.045] for t in np.linspace(0, 1, 28)]
        s.tube(m, hang, 0.006, 8)


@archetype(
    "shower",
    "Bath",
    "fixture",
    styles=dict(glass_corner={}, recessed={}, walk_in={}, open={}, cut_corner={}),
    params=dict(
        cut=num(0.45, 0.2, 0.8, "cut_corner: how much the slanting door takes off the front and the side, as a share of the shorter one."),
        drain_side=side("right", "Floor drain."),
        handset_side=side(
            "right", "Hand shower and its hose, from the riser. Facing the riser's wall:"
        ),
        door_side=side("left", "Edge with the pull handle, or the open end of a walk-in. Of cut_corner, the end with the slanting door, away from the other wall."),
        riser=pick(
            "back",
            "back",
            "left",
            "right",
            note="Wall with the riser. On an end wall the handset row names that end.",
        ),
        riser_offset=num(0, -0.45, 0.45, "Metres from the middle of its wall to the riser. Positive is right, facing that wall."),
        towel_bar=flag(False, "Glass door only: a rail across the glass from the foot of its pull handle."),
        head=pick("rain", "rain", "hand", note="A rain head on a tall riser, or only a hand shower on a short bar."),
        kerb=flag(False, "A raised stone kerb under the glass."),
        curtain=num(0, 0, 0.9, "Share of the front that a cloth curtain covers, from the end without the door."),
    ),
    slots=dict(
        metal="metal.chrome",
        head="metal.graphite",
        drain="metal.steel",
        slots="metal.black",
        kerb="ceramic.white",
        curtain="textile.curtain",
    ),
    nominal=(*SHOWER, 0, SHOWER[1] / 2),
    handed=dict(
        drain=lambda p: sign(p["drain_side"]),
        handset=lambda p: sign(p["handset_side" if p["riser"] == "back" else "riser"]),
        door=lambda p: sign(p["door_side"]),
    ),
    # A hand shower hangs beside its riser, wherever on the wall that is.
    datum=dict(handset=lambda p: p["riser_offset"] if p["riser"] == "back" else 0),
)
def shower(s, p):
    """Shower behind glass, or open to the room with a strip in the floor, with a separate drain, handset and door side."""
    m = "metal.chrome"
    kx, kz = stretch(s)
    # Half the width and the whole depth in metres. Nothing below is stretched.
    e, deep = SHOWER[0] * kx / 2, SHOWER[1] * kz
    d = sign(p["door_side"])
    with s.frame(scale=(1 / kx, 1, 1 / kz)):
        if p["style"] == "glass_corner":
            s.box("glass", e - 0.005, 1.116, deep / 2, 0.01, 2.214, deep)
        if p["kerb"]:
            s.box("ceramic.white", 0, 0.025, deep, 2 * e, 0.05, 0.05, 0.004)
        if p["style"] == "open":
            # Nothing but a dark line of stone across the floor.
            with s.feature("door"):
                s.box("metal.black", d * e / 2, 0.003, deep, e, 0.006, 0.05, 0.001)
            s.box("metal.black", -d * e / 2, 0.003, deep, e, 0.006, 0.05, 0.001)
        elif p["style"] == "cut_corner":
            cut_corner(s, m, d, e, deep, p["cut"] * min(2 * e, deep))
        elif p["style"] == "walk_in":
            # One fixed pane, open on the door side.
            edge, wall = d * e * 0.2, -d * e
            s.box("glass", (edge + wall) / 2, 1.05, deep, abs(edge - wall), 2.1, 0.01)
            with s.feature("door"):
                s.box(m, edge, 1.05, deep, 0.014, 2.1, 0.018, 0.003)
            for y in (0.3, 1.86):
                s.box(m, wall + d * 0.02, y, deep, 0.04, 0.05, 0.026, 0.004)
            s.rod(m, [edge - d * 0.05, 2.08, deep], [edge - d * 0.05, 2.08, 0.01], 0.008)
        else:
            s.box("glass", 0, 1.116, deep, 2 * e, 2.214, 0.01)
            for y in (0.398, 1.777):
                s.box(m, -d * (e - 0.045), y, deep + 0.008, 0.081, 0.084, 0.034, 0.007)
            with s.feature("door"):
                x = d * (e - 0.245)
                s.tube(
                    m,
                    [
                        [x, 1.26, deep - 0.005],
                        [x, 1.26, deep + 0.071],
                        [x, 1.246, deep + 0.088],
                        [x, 0.917, deep + 0.088],
                        [x, 0.904, deep + 0.07],
                        [x, 0.904, deep - 0.005],
                    ],
                    0.012,
                )
            if p["towel_bar"]:
                far = -d * (e - 0.16)
                s.rod(m, [x, 0.904, deep + 0.07], [far, 0.904, deep + 0.07], 0.012)
                s.rod(m, [far, 0.904, deep - 0.005], [far, 0.904, deep + 0.076], 0.012)
        if p["curtain"]:
            wide, z = 2 * e * p["curtain"], deep + 0.05
            s.rod("metal.steel", [-e, 2.12, z], [e, 2.12, z], 0.011)
            u, v = np.meshgrid(np.linspace(0, 1, 61), [0.0, 1.0])
            sheet = np.stack([-d * (e - 0.02 - wide * u), 0.22 + 1.89 * v, z + 0.018 * np.sin(38 * u) * (1.1 - 0.5 * v)], -1)
            uv = np.stack([wide * u, 1.89 * (1 - v)], -1)
            for turned in (sheet, sheet[:, ::-1]):
                s.patch("textile.curtain", turned, uv=uv if turned is sheet else uv[:, ::-1])
        # The riser stands on the back wall or half way along an end wall.
        turn = {"back": 0, "left": 1, "right": -1}[p["riser"]]
        with s.frame(-turn * e, 0, deep / 2 if turn else 0, yaw=turn * pi / 2), s.frame(p["riser_offset"], 0, 0):
            (hand_shower if p["head"] == "hand" else riser)(s, sign(p["handset_side"]))
        with s.feature("drain"):
            x = sign(p["drain_side"]) * (e - 0.201)
            s.box("metal.steel", x, 0.006, 0.218, 0.141, 0.011, 0.14)
            for i in range(7):
                s.box(
                    "metal.black", x - 0.049 + i * 0.016, 0.012, 0.218, 0.006, 0.002, 0.091
                )


def cut_corner(s, m, d, e, deep, cut):
    """Glass across the front and down one side, and a door over the corner between them."""
    inner, turn = d * e - d * cut, deep - cut
    # The two fixed panes, from their walls to the slanting door.
    s.box("glass", (inner - d * e) / 2, 1.05, deep, abs(inner + d * e), 2.0, 0.009)
    s.box("glass", d * e, 1.05, turn / 2, 0.009, 2.0, turn)
    long = cut * 2**0.5
    with s.frame((inner + d * e) / 2, 0, (deep + turn) / 2, yaw=d * pi / 4):
        s.box("glass", 0, 1.05, 0, long - 0.012, 1.98, 0.009)
        for y in (0.3, 1.8):
            s.box(m, -d * (long / 2 - 0.03), y, 0, 0.06, 0.09, 0.03, 0.004)
        with s.feature("door"):
            x = d * (long / 2 - 0.09)
            s.tube(m, [[x, 1.27, 0], [x, 1.27, 0.05], [x, 0.93, 0.05], [x, 0.93, 0]], 0.01)
    # A rail on top and a dark strip under the glass follow the outline.
    ways = [(-d * e, deep), (inner, deep), (d * e, turn), (d * e, 0)]
    for (x0, z0), (x1, z1) in zip(ways, ways[1:]):
        s.rod(m, [x0, 2.07, z0], [x1, 2.07, z1], 0.012)
        s.rod("metal.black", [x0, 0.012, z0], [x1, 0.012, z1], 0.012, k=6)


def hand_shower(s, e):
    """A short bar with a hand shower, and the mixer below it."""
    m = "metal.chrome"
    s.interaction("shower", (0, 1.25, 0.2), start=s.world_point(0, 1.9, 0.24), end=s.world_point(0, 0.015, 0.34))
    s.rod(m, [0, 1.12, 0.055], [0, 1.86, 0.055], 0.011)
    for y in (1.15, 1.83):
        s.rod(m, [0, y, 0.004], [0, y, 0.062], 0.014)
    s.rod(m, [-0.096, 0.967, 0.07], [0.096, 0.967, 0.07], 0.028)
    for x in (-0.075, 0.075):
        s.rod(m, [x, 0.967, 0.004], [x, 0.967, 0.07], 0.018)
    with s.feature("handset"):
        s.box(m, e * 0.012, 1.74, 0.07, 0.035, 0.05, 0.045, 0.006)
        s.rod(m, [e * 0.02, 1.66, 0.085], [e * 0.045, 1.85, 0.15], 0.013)
        s.ball(m, e * 0.047, 1.862, 0.163, 0.05, 0.035, 0.045)
        # The hose hangs in a bow from the hand shower to the mixer.
        hang = [[e * (0.02 + 0.13 * sin(pi * t)), 1.66 - 0.69 * t - 0.26 * sin(pi * t), 0.085 + 0.012 * sin(2 * pi * t)]
                for t in np.linspace(0, 1, 40)]  # fmt: skip
        s.tube(m, hang, 0.007)


def riser(s, e):
    """Pipe, rain head, mixer and hand shower on the wall at z = 0."""
    m = "metal.chrome"
    s.interaction(
        "shower",
        (0, 1.25, 0.35),
        start=s.world_point(0, 2.222, 0.406),
        end=s.world_point(0, 0.015, 0.406),
    )
    s.tube(
        m,
        [
            [0, 0.967, 0.099],
            [0, 2.242, 0.099],
            [0, 2.278, 0.11],
            [0, 2.296, 0.148],
            [0, 2.296, 0.392],
            [0, 2.265, 0.406],
        ],
        0.014,
    )
    s.disc(m, 0, 2.237, 0.406, 0.142, 0.024, 36)
    for r in [0.04, 0.08, 0.12]:
        s.ring("metal.graphite", 0, 2.236, 0.406, r, 0.002)
    s.rod(m, [-0.096, 0.967, 0.127], [0.096, 0.967, 0.127], 0.037)
    with s.feature("handset"):
        s.rod(m, [e * 0.091, 1.545, 0.12], [e * 0.18, 1.854, 0.198], 0.017)
        s.ball(m, e * 0.18, 1.854, 0.198, 0.057, 0.068, 0.022)
        s.tube(
            m,
            [
                [
                    e * (0.045 + 0.075 * sin(a)),
                    1.547 - 1.139 * sin(a * 0.68),
                    0.157 + 0.026 * sin(a * 3),
                ]
                for a in np.linspace(0, 3.84, 48)
            ],
            0.008,
        )


@archetype(
    "wash_counter",
    "Bath",
    "fixture",
    styles=dict(open_shelf={}, closed=dict(shelf=0)),
    params=dict(
        width=num(1.2, 0.6, 3),
        depth=num(0.52, 0.4, 0.7),
        basins=whole(1, 1, 2),
        bowl=pick("sunken", "sunken", "vessel", note="A bowl under the top, or a round one that stands on it."),
        lift=num(0, -0.25, 0.1, "Moves the top, its drawers and the mirror. The top stands at 0.85 m."),
        basin_offset=num(0, -0.8, 0.8, "A single bowl from the middle. Positive is right."),
        apron=num(0.24, 0.1, 0.5, "Height of the drawer fronts under the top."),
        shelf=num(0.32, 0, 0.6, "Height of an open shelf under the drawers. 0 for none."),
        mirror_height=num(0.8, 0.4, 1.4),
        mirror_depth=num(0.14, 0.02, 0.2, "A deep mirror is a cupboard."),
        mirror_doors=whole(2, 1, 5),
        backsplash=num(0.1, 0, 0.4),
        lit=flag(True, "Thin lights over and under the mirror and under the cabinet."),
        glow=num(0.35, 0.02, 2, "Strength of each light for each metre."),
    ),
    slots=dict(
        counter="stone.counter", bowl="ceramic.white", tap="metal.chrome",
        body="joinery.dark", recess="joinery.deep", light="light",
    ),
    nominal=lambda p: (p["width"], p["depth"], 0, p["depth"] / 2),
    supports=lambda p: {"top": (0, 0.85 + p["lift"], p["depth"] / 2), "shelf": (0, 0.85 + p["lift"] - 0.04 - p["apron"] - p["shelf"] + 0.02, p["depth"] / 2)},
    handed=dict(basin=lambda p: int(np.sign(p["basin_offset"])) if p["basins"] == 1 else 0),
    inventory=lambda p: {"basin": p["basins"]},
)
def wash_counter(s, p):
    """Wall-hung washstand: a stone top with one or two sunken bowls, drawers, an open shelf and a wide mirror cupboard."""
    w, d, top, t = p["width"], p["depth"], 0.85 + p["lift"], 0.04
    at = [p["basin_offset"]] if p["basins"] == 1 else [-w / 4, w / 4]
    wide, deep = min(0.5, w / p["basins"] - 0.14), min(0.34, d - 0.17)
    z = d / 2 + 0.035
    if p["bowl"] == "vessel":
        s.box("stone.counter", 0, top - t / 2, d / 2, w, t, d, 0.003)
    else:
        counter_round(s, "stone.counter", w, d, top, t, [(x, z, wide, deep) for x in at])
    if p["backsplash"]:
        s.box("stone.counter", 0, top + p["backsplash"] / 2, 0.01, w, p["backsplash"], 0.02, 0.002)
    with s.feature("basin"):
        for x in at:
            if p["bowl"] == "vessel":
                standing_bowl(s, x, top, d, min(0.21, wide / 2, d / 2 - 0.05))
                continue
            bowl(s, "basin", x, top - t + 0.004, z, wide, deep, "ceramic.white", 0.13)
            with s.frame(x, top, z - deep / 2 - 0.05):
                tap(s, dict(height=0.2))
    # The drawers hang round the bowls: fronts and ends only, so nothing crosses them.
    a = p["apron"]
    low = top - t - a
    s.box("joinery.dark", 0, low + a / 2, d - 0.022, w - 0.01, a, 0.02, 0.002)
    s.box("joinery.deep", 0, low + a * 0.62, d - 0.0115, w - 0.012, 0.004, 0.003)
    for e in (-1, 1):
        s.box("joinery.dark", e * (w / 2 - 0.015), low + a / 2, (d - 0.032) / 2, 0.02, a, d - 0.032, 0.002)
    s.box("joinery.dark", 0, low - 0.009, d / 2 - 0.006, w - 0.01, 0.018, d - 0.012, 0.002)
    foot = low - 0.018
    if p["shelf"]:
        foot = low - p["shelf"]
        s.box("joinery.dark", 0, foot + 0.01, d / 2 - 0.006, w - 0.01, 0.02, d - 0.012, 0.002)
        s.box("joinery.deep", 0, (low + foot) / 2, 0.008, w - 0.01, low - foot, 0.014)
        for e in (-1, 1):
            s.box("joinery.dark", e * (w / 2 - 0.015), (low + foot) / 2, d / 2 - 0.006, 0.02, low - foot, d - 0.012, 0.002)
    y0 = top + p["backsplash"] + 0.1
    h, thick, y = p["mirror_height"], p["mirror_depth"], y0 + p["mirror_height"] / 2
    s.box("joinery.dark", 0, y, thick / 2 - 0.003, w - 0.004, h - 0.004, thick - 0.006, 0.002)
    s.box("mirror", 0, y, thick, w, h, 0.008, 0.001)
    for i in range(1, p["mirror_doors"]):
        s.box("joinery.deep", w * (i / p["mirror_doors"] - 0.5), y, thick + 0.004, 0.003, h, 0.002)
    looking_glass(s, 0, y, thick + 0.0075, w - 0.004, h - 0.004)
    if p["lit"]:
        for v, reach, up in ((y0 - 0.008, 1.0, -1), (y0 + h + 0.008, 1.3, 1), (foot - 0.01, 0.9, -1)):
            s.box("light", 0, v, 0.05, w - 0.06, 0.008, 0.012)
            s.glow((-w / 2 + 0.03, v + up * 0.006, 0.08), (w / 2 - 0.03, v + up * 0.006, 0.08), reach, p["glow"] * w, up)


def standing_bowl(s, x, top, d, r):
    """A round bowl on the washstand's top, with a tall tap behind it. It stays round however the stand is stretched."""
    kx, kz = stretch(s)
    middle = max(d * kz / 2 + 0.02, r + 0.09)
    with s.frame(x, top, middle / kz, scale=(1 / kx, 1, 1 / kz)):
        s.vessel("basin", "ceramic.white", 0, 0, 0, [(0.55 * r, 0), (0.86 * r, 0.03), (0.98 * r, 0.085), (r, 0.14)], wall=0.009, k=56, detail=3)
        s.disc("metal.chrome", 0, 0.0145, 0, 0.022, 0.003)
    with s.frame(x, top, (middle - r - 0.035) / kz):
        tap(s, dict(height=0.32, fall=-0.02))


@archetype(
    "bathtub",
    "Bath",
    "fixture",
    params=dict(
        length=num(1.5, 1.1, 2),
        width=num(0.72, 0.6, 1),
        height=num(0.54, 0.35, 0.7),
        rim=num(0.07, 0.03, 0.25, "Stone round the bath."),
        tap_side=side("right", "End with the filler and the hand shower."),
    ),
    slots=dict(skirt="stone.counter", bath="ceramic.white", tap="metal.chrome"),
    nominal=lambda p: (p["length"], p["width"], 0, p["width"] / 2),
    handed=dict(tap=lambda p: sign(p["tap_side"])),
    inventory=lambda p: {"bathtub": 1},
)
def bathtub(s, p):
    """A bath sunk into a stone surround, with its filler on the rim at one end."""
    w, d, h, r, e = p["length"], p["width"], p["height"], p["rim"], sign(p["tap_side"])
    end = max(r, 0.12)  # the filler stands on this end
    long, deep = w - r - end - 0.02, d - 2 * r - 0.02
    x, z = -e * (end - r) / 2, d / 2
    counter_round(s, "stone.counter", w, d, h, 0.03, [(x, z, long, deep)])
    s.box("stone.counter", 0, (h - 0.03) / 2, d - 0.015, w, h - 0.03, 0.03, 0.002)
    for k in (-1, 1):
        s.box("stone.counter", k * (w / 2 - 0.015), (h - 0.03) / 2, (d - 0.03) / 2, 0.03, h - 0.03, d - 0.03, 0.002)
    bowl(s, "bathtub", x, h + 0.012, z, long, deep, "ceramic.white", h - 0.1)
    # A rolled lip covers the joint between the bath and the stone.
    for k in (-1, 1):
        s.box("ceramic.white", x + k * (long / 2 + 0.008), h + 0.008, z, 0.034, 0.016, deep + 0.05, 0.007, 2)
        s.box("ceramic.white", x, h + 0.008, z + k * (deep / 2 + 0.008), long - 0.018, 0.016, 0.034, 0.007, 2)
    with s.feature("tap"), s.frame(e * (w / 2 - 0.05), h, z, yaw=-e * pi / 2):
        m = "metal.chrome"
        s.rod(m, [0, 0, 0], [0, 0.13, 0], 0.017)
        s.beam(m, [[0, 0.125, -0.01], [0, 0.13, 0.08], [0, 0.11, 0.15]], 0.036, 0.014, k=8)
        for k in (-1, 1):
            s.disc(m, k * 0.11, 0, 0, 0.022, 0.05, 20)
            s.box(m, k * 0.11, 0.06, 0.02, 0.014, 0.01, 0.06, 0.003)
