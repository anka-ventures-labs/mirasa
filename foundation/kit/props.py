"""Things that stand on other things. The origin of each is the middle of its base."""

from math import cos, pi, sin

import numpy as np

from .registry import archetype, flag, num, whole

V = np.array
WALLS = dict(ceramic=0.004, glass=0.0025, metal=0.002)


def wall(default):
    return num(default, 0.0015, 0.02, "Wall thickness in metres.")


# Outside profiles from the base edge to the lip, for scale 1.
VASES = {
    "gourd": [
        (0.053, 0),
        (0.079, 0.014),
        (0.108, 0.058),
        (0.112, 0.094),
        (0.105, 0.124),
        (0.063, 0.158),
        (0.035, 0.18),
        (0.033, 0.25),
        (0.043, 0.266),
        (0.044, 0.272),
    ],
    "ovoid_wide": [
        (0.059, 0),
        (0.081, 0.059),
        (0.094, 0.167),
        (0.086, 0.237),
        (0.068, 0.27),
    ],
    "cylinder": [(0.055, 0), (0.06, 0.006), (0.06, 0.24)],
    # A lidded-jar body with a short neck, and a slim bottle with a flared lip.
    "jar": [
        (0.058, 0),
        (0.066, 0.012),
        (0.084, 0.09),
        (0.09, 0.15),
        (0.082, 0.195),
        (0.056, 0.214),
        (0.054, 0.23),
        (0.061, 0.24),
    ],
    "baluster": [
        (0.04, 0),
        (0.036, 0.03),
        (0.05, 0.1),
        (0.054, 0.15),
        (0.042, 0.195),
        (0.026, 0.215),
        (0.025, 0.25),
        (0.04, 0.275),
    ],
}


@archetype(
    "vase",
    "Props",
    "prop",
    styles=dict(gourd={}, ovoid_wide=dict(detail=4, facets=40), cylinder={}, jar=dict(detail=3), baluster=dict(detail=3)),
    params=dict(
        scale=num(1, 0.3, 3),
        wall=wall(WALLS["ceramic"]),
        facets=whole(28, 12, 64),
        detail=whole(1, 1, 6, "Smoothing steps between profile points."),
        ornament=flag(True, "Relief beads or a petal ring, where the style has one."),
    ),
    slots=dict(
        body="accent.cool", neck="metal.brass", ornament="joinery.white"
    ),
    nominal=(0.22, 0.22, 0, 0),
    inventory=lambda p: {"vase": 1},
    loose=True,
    grip=0.12,
)
def vase(s, p):
    """Open ceramic vase with a real wall, floor and rolled lip."""
    k, style = p["scale"], p["style"]
    outer = V(VASES[style], dtype=float) * k
    body = "accent.cool"
    if style == "gourd":
        same = s.resolve(body) == s.resolve("metal.brass")
        body = body if same else [(body, 0.124 * k), ("metal.brass", None)]
    s.vessel(
        p.get("label", "vase"),
        body,
        0,
        0,
        0,
        outer,
        wall=p["wall"],
        k=p["facets"],
        detail=p["detail"],
    )
    if not p["ornament"]:
        return
    if style == "gourd":
        for i in range(10):
            with s.frame(0, 0, 0, i * pi / 5):
                s.ball(
                    "joinery.white",
                    0,
                    0.074 * k,
                    0.109 * k,
                    0.009 * k,
                    0.025 * k,
                    0.003 * k,
                    10,
                )
    elif style == "ovoid_wide":
        for a in np.linspace(0, pi * 2, 9):
            # Petals wrap round the body. On a flat plane they would pierce its wall.
            y = (0.139 + 0.034 * sin(a)) * k
            r = np.interp(y, outer[:, 1], outer[:, 0]) + 0.0025 * k
            turn = 0.033 * k * cos(a) / r
            with s.frame(r * sin(turn), y, r * cos(turn), turn, roll=a):
                s.ball("joinery.white", 0, 0, 0, 0.013 * k, 0.006 * k, 0.003 * k, 12)


@archetype(
    "bowl",
    "Props",
    "prop",
    styles=dict(shallow=dict(height=0.07), deep=dict(height=0.12)),
    params=dict(
        diameter=num(0.26, 0.08, 0.6),
        height=num(0.07, 0.03, 0.3),
        wall=wall(WALLS["ceramic"]),
    ),
    slots=dict(body="ceramic.white"),
    nominal=lambda p: (p["diameter"], p["diameter"], 0, 0),
    inventory=lambda p: {"bowl": 1},
    loose=True,
    grip=0.04,
)
def bowl(s, p):
    """Open bowl on a foot ring."""
    r, h = p["diameter"] / 2, p["height"]
    s.vessel(
        p.get("label", "bowl"),
        "ceramic.white",
        0,
        0,
        0,
        [(0.42 * r, 0), (0.46 * r, 0.06 * h), (0.82 * r, 0.45 * h), (r, h)],
        wall=p["wall"],
        k=40,
        detail=4,
    )


@archetype(
    "bottle",
    "Props",
    "prop",
    styles=dict(pump=dict(pump=True), open={}),
    params=dict(
        pump=flag(False), wall=wall(WALLS["glass"]), scale=num(1, 0.4, 2)
    ),
    slots=dict(body="ceramic.white", pump="accent.cool"),
    nominal=(0.095, 0.095, 0, 0),
    inventory=lambda p: {"bottle": 1},
    loose=True,
    grip=0.1,
)
def bottle(s, p):
    """Shouldered bottle, open at the neck or with a soap pump."""
    k = p["scale"]
    s.vessel(
        p.get("label", "bottle"),
        "ceramic.white",
        0,
        0,
        0,
        V([(0.04, 0), (0.047, 0.132), (0.04, 0.166), (0.018, 0.19), (0.018, 0.214)])
        * k,
        wall=p["wall"],
        clear=not p["pump"],
    )
    if p["pump"]:
        s.box("accent.cool", 0, 0.215 * k, 0.013 * k, 0.02, 0.018, 0.066, 0.007)


@archetype(
    "cup",
    "Props",
    "prop",
    params=dict(tea=flag(True), saucer=flag(True), wall=wall(0.0035)),
    slots=dict(body="ceramic.white", saucer="joinery.white", tea="textile.throw"),
    nominal=(0.092, 0.092, 0, 0),
    inventory=lambda p: {"cup": 1},
    loose=True,
    grip=0.03,
)
def cup(s, p):
    """Small tea cup, empty or poured, with an optional saucer."""
    y = 0.006 if p["saucer"] else 0
    if p["saucer"]:
        s.disc("joinery.white", 0, 0, 0, 0.046, 0.006)
    s.vessel(
        p.get("label", "cup"),
        "ceramic.white",
        0,
        y,
        0,
        [(0.022, 0), (0.035, 0.042)],
        wall=p["wall"],
        floor=0.006,
        clear=not p["tea"],
    )
    if p["tea"]:
        s.disc("textile.throw", 0, y + 0.033, 0, 0.028, 0.002)


@archetype(
    "tea_set",
    "Props",
    "prop",
    params=dict(cups=whole(6, 1, 8)),
    slots=dict(
        tray="metal.black",
        body="ceramic.white",
        saucer="joinery.white",
        tea="textile.throw",
    ),
    nominal=(0.43, 0.325, 0, 0),
    supports=dict(tray=(0, 0.037, 0)),
    inventory=lambda p: {"tea cup": p["cups"]},
    loose=True,
)
def tea_set(s, p):
    """A tray with poured cups round the place for a pot."""
    s.box("metal.black", 0, 0.0185, 0, 0.43, 0.037, 0.325, 0.015)
    n = p["cups"]
    for i in range(n):
        a = i * 2 * pi / n
        with s.frame(0.157 * cos(a), 0.0395, 0.119 * sin(a)):
            cup(s, dict(tea=True, saucer=True, wall=0.0035, label="tea cup"))


@archetype(
    "teapot",
    "Props",
    "prop",
    slots=dict(body="joinery.white", lid="metal.brass"),
    nominal=(0.23, 0.15, 0, 0),
    inventory=lambda p: {},
    loose=True,
    grip=0.071,
)
def teapot(s, p):
    """Lidded pot with a closed spout and a loop handle."""
    m = "joinery.white"
    s.ball(m, 0, 0.069, 0, 0.075, 0.063, 0.075)
    s.disc("metal.brass", 0, 0.124, 0, 0.042, 0.008)
    s.ball(m, 0, 0.142, 0, 0.012, 0.013, 0.012)
    s.ring(m, -0.073, 0.077, 0, 0.041, 0.009, 2)
    s.rod(m, [0.05, 0.054, 0], [0.114, 0.112, 0], 0.023, 0.011)


@archetype(
    "remote",
    "Props",
    "prop",
    slots=dict(body="metal.black", keys="metal.steel"),
    nominal=(0.048, 0.185, 0, 0),
    loose=True,
    grip=0.01,
)
def remote(s, p):
    """Slim remote control with a row of keys."""
    s.box("metal.black", 0, 0.01, 0, 0.048, 0.022, 0.185, 0.01, 2)
    for i in range(7):
        s.box("metal.steel", 0, 0.021, 0.061 - 0.018 * i, 0.03, 0.002, 0.006)


@archetype(
    "book_stack",
    "Props",
    "prop",
    styles=dict(flat={}, upright={}),
    params=dict(books=whole(4, 1, 12), seed=whole(1, 0, 9999)),
    slots=dict(
        cover_a="accent.cool",
        cover_b="accent.warm",
        cover_c="textile.light",
        pages="ceramic.white",
    ),
    nominal=(0.24, 0.17, 0, 0),
    loose=True,
)
def book_stack(s, p):
    """Books lying in a pile or standing in a row. The seed varies their sizes."""
    rng = np.random.default_rng(p["seed"])
    covers = ["accent.cool", "accent.warm", "textile.light"]
    at = 0.0
    for i in range(p["books"]):
        thick = float(rng.uniform(0.014, 0.034))
        w, d = float(rng.uniform(0.19, 0.24)), float(rng.uniform(0.13, 0.165))
        m = covers[i % 3]
        if p["style"] == "flat":
            place = dict(y=at, yaw=float(rng.uniform(-0.16, 0.16)))
        else:
            # Stand it on its lower edge, spine toward the room.
            place = dict(x=at + thick, y=w / 2, roll=pi / 2)
        with s.frame(**place):
            for y in (0.0012, thick - 0.0012):
                s.box(m, 0, y, 0, w, 0.0024, d, 0.0008)
            s.box(m, 0, thick / 2, d / 2 - 0.0012, w, thick, 0.0024, 0.0008)
            s.box(
                "ceramic.white", 0, thick / 2, -0.002, w - 0.008, thick - 0.004, d - 0.008
            )
        at += thick + 0.0005


@archetype(
    "plant_pot",
    "Props",
    "prop",
    styles=dict(broadleaf={}, bushy={}, empty=dict(plant=False)),
    params=dict(
        diameter=num(0.3, 0.08, 0.8),
        pot_height=num(0.28, 0.06, 0.8),
        plant_height=num(0.7, 0.1, 2.4),
        plant=flag(True),
        leaves=whole(16, 3, 60, "Of a broadleaf plant. A bushy one has as many small leaves as its crown takes."),
        seed=whole(1, 0, 9999),
        wall=wall(0.008),
    ),
    slots=dict(
        pot="ceramic.white",
        soil="joinery.deep",
        stem="textile.seat",
        leaf="accent.leaf",
    ),
    nominal=lambda p: (p["diameter"], p["diameter"], 0, 0),
    inventory=lambda p: {"plant pot": 1},
    loose=True,
)
def plant_pot(s, p):
    """Planter with soil and large leaves on one stem, a dense bush of small ones, or an empty pot."""
    r, h = p["diameter"] / 2, p["pot_height"]
    s.vessel(
        p.get("label", "plant pot"),
        "ceramic.white",
        0,
        0,
        0,
        [(0.72 * r, 0), (0.76 * r, 0.02 * h), (r, h)],
        wall=p["wall"],
        k=40,
        clear=not p["plant"],
    )
    if not p["plant"]:
        return
    s.disc("joinery.deep", 0, h * 0.86, 0, r * 0.88, 0.01, 32)
    rng = np.random.default_rng(p["seed"])
    tall = p["plant_height"]
    if p["style"] == "bushy":
        return bush(s, h, tall, rng, r)
    s.rod("textile.seat", [0, h * 0.86, 0], [0, h + tall * 0.6, 0], 0.012, 0.005)
    for i in range(p["leaves"]):
        t = (i + 0.5) / p["leaves"]
        yaw = i * 2.399963 + float(rng.uniform(-0.2, 0.2))
        size = tall * (0.2 + 0.1 * float(rng.uniform(0, 1))) * (1.1 - 0.4 * t)
        with s.frame(0, h + tall * (0.12 + 0.55 * t), 0, yaw):
            tip = [0, size * 0.5, size * 0.7]
            s.tube("textile.seat", [[0, -0.02, 0], [v * 0.45 for v in tip]], 0.003, 6)
            with s.frame(*[v * 0.8 for v in tip], pitch=-0.62):
                s.ball(
                    "accent.leaf", 0, 0, size * 0.18, size * 0.26, 0.004, size * 0.44, 14
                )


def bush(s, foot, tall, rng, r):
    """Several stems that part in the pot, and drooping pointed leaves all over a rounded crown."""
    wide = tall * 0.44
    for i in range(6):
        a, out = i * 2.399963, wide * (0.25 + 0.4 * (i % 3) / 2)
        s.tube("textile.seat", [[0.25 * r * cos(a), foot * 0.86, 0.25 * r * sin(a)], [0.4 * out * cos(a), foot + tall * 0.3, 0.4 * out * sin(a)],
                                [out * cos(a), foot + tall * 0.72, out * sin(a)]], 0.005, 5)
    count = 230
    size = 0.26 * (wide * tall) ** 0.5
    for i in range(count):
        # Evenly over the crown, two thirds of them near its surface. Its foot is drawn in over the pot.
        up, a = 1 - 2 * (i + 0.5) / count, i * 2.399963 + float(rng.uniform(-0.2, 0.2))
        deep = float(rng.uniform(0.9, 1.05)) if i % 3 else float(rng.uniform(0.5, 0.8))
        level = (1 - up * up) ** 0.5
        at = [wide * deep * level * cos(a), foot + tall * (0.56 + 0.4 * up * deep), wide * deep * level * sin(a)]
        long = size * float(rng.uniform(0.75, 1.2))
        droop = 0.75 - 0.75 * up + float(rng.uniform(-0.3, 0.3))
        with s.frame(*at, pi / 2 - a + float(rng.uniform(-0.6, 0.6)), pitch=droop, roll=float(rng.uniform(-0.5, 0.5))):
            leaflet(s, long)


def leaflet(s, long):
    """A pointed leaf folded along its middle, green on both sides."""
    # Its two ends keep a millimetre of width: a grid that runs to a point has empty triangles.
    half, z = np.array([0.012, 0.2, 0.26, 0.16, 0.012]) * long, np.linspace(-0.4, 0.6, 5) * long
    fall = -0.22 * (z / long + 0.4) ** 2 * long
    skin = np.stack([np.stack([e * half, fall + 0.3 * half * abs(e), z], -1) for e in (-1, 0, 1)])
    for one in (skin, skin[::-1]):
        s.patch("accent.leaf", one)


# ---------- escape hatch ----------

AXES = {"x": 0, "y": 1, "z": 2}
POINT = dict(
    type="array",
    items=dict(type="number", minimum=-10, maximum=10),
    minItems=3,
    maxItems=3,
)
PAIR = dict(
    type="array",
    items=dict(type="number", minimum=0, maximum=10),
    minItems=2,
    maxItems=2,
)
RADIUS = dict(type="number", exclusiveMinimum=0, maximum=5)
SHAPES = {
    "box": dict(size=POINT, radius=dict(RADIUS, minimum=0), rounds=whole(1, 1, 4)),
    "rod": dict(path=dict(type="array", items=POINT, minItems=2, maxItems=2),
                radius=RADIUS, radius_end=RADIUS),
    "tube": dict(path=dict(type="array", items=POINT, minItems=2, maxItems=128),
                 radius=RADIUS),
    "ring": dict(radius=RADIUS, tube=RADIUS, axis=dict(enum=list(AXES))),
    "disc": dict(radius=RADIUS, height=RADIUS),
    "ball": dict(size=POINT),
    "hollow_lathe": dict(
        profile=dict(type="array", items=PAIR, minItems=2, maxItems=32),
        wall=wall(0.004),
        clear=dict(type="boolean"),
        label=dict(type="string", pattern="^[a-z][a-z ]{0,40}$"),
    ),
    "beam": dict(path=dict(type="array", items=POINT, minItems=2, maxItems=64),
                 width=RADIUS, height=RADIUS),
    "cushion": dict(size=POINT, radius=RADIUS),
}
NEEDS = {
    "box": ["size"],
    "rod": ["path", "radius"],
    "tube": ["path", "radius"],
    "ring": ["radius", "tube"],
    "disc": ["radius", "height"],
    "ball": ["size"],
    "hollow_lathe": ["profile", "label"],
    "beam": ["path", "width", "height"],
    "cushion": ["size"],
}
PART = dict(
    anyOf=[
        dict(
            type="object",
            properties=dict(
                shape={"const": shape},
                role=dict(type="string", pattern="^[a-z]+(\\.[a-z_]+)?$"),
                at=POINT,
                rotation_deg=dict(
                    type="array",
                    items=dict(type="number", minimum=-360, maximum=360),
                    minItems=3,
                    maxItems=3,
                    description="Pitch, yaw, roll.",
                ),
                feature=dict(type="string", pattern="^[a-z_]+$"),
                **fields,
            ),
            required=["shape", "role", *NEEDS[shape]],
            additionalProperties=False,
        )
        for shape, fields in SHAPES.items()
    ]
)


def _labels(p):
    found = {}
    for part in p["parts"]:
        if part["shape"] == "hollow_lathe":
            found[part["label"]] = found.get(part["label"], 0) + 1
    return found


@archetype(
    "assembly",
    "Escape hatch",
    "prop",
    params=dict(
        parts=dict(type="array", items=PART, minItems=1, maxItems=64, default=[]),
        footprint=dict(PAIR, default=[0.2, 0.2]),
    ),
    nominal=lambda p: (*p["footprint"], 0, 0),
    inventory=_labels,
    loose=True,
)
def assembly(s, p):
    """A one-off object from a bounded list of closed primitives. Data, never code."""
    for part in p["parts"]:
        m, kind = part["role"], part["shape"]
        pitch, yaw, roll = (v * pi / 180 for v in part.get("rotation_deg", (0, 0, 0)))
        with (
            s.feature(part.get("feature")),
            s.frame(*part.get("at", (0, 0, 0)), yaw, pitch=pitch, roll=roll),
        ):
            r = part.get("radius", 0)
            if kind == "box":
                s.box(m, 0, 0, 0, *part["size"], r, part.get("rounds", 1))
            elif kind == "rod":
                s.rod(m, *part["path"], r, part.get("radius_end"))
            elif kind == "tube":
                s.tube(m, part["path"], r)
            elif kind == "ring":
                s.ring(m, 0, 0, 0, r, part["tube"], AXES[part.get("axis", "y")])
            elif kind == "disc":
                s.disc(m, 0, 0, 0, r, part["height"])
            elif kind == "ball":
                s.ball(m, 0, 0, 0, *(v / 2 for v in part["size"]))
            elif kind == "beam":
                s.beam(m, part["path"], part["width"], part["height"])
            elif kind == "cushion":
                s.cushion(m, *part["size"], part.get("radius", 0.045))
            else:
                s.vessel(
                    part["label"],
                    m,
                    0,
                    0,
                    0,
                    part["profile"],
                    wall=part.get("wall", 0.004),
                    clear=part.get("clear", True),
                )
