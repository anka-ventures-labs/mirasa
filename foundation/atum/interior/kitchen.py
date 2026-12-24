"""Kitchen units and appliances.

A run is a list of modules from left to right, seen from the front. Lengths along it are
in the model's own metres from the left end at x = 0, with the back wall at z = 0.
"""

from math import pi, sin

import numpy as np

from .registry import archetype, flag, num, pick, side, sign, whole

MODULE = 0.534
TOP = 0.876  # finished counter height


@archetype(
    "base_unit",
    "Kitchen",
    "part",
    styles=dict(door={}, drawers=dict(fronts=3)),
    params=dict(width=num(MODULE, 0.2, 1.2), fronts=whole(1, 1, 4)),
    slots=dict(front="joinery.mid", pulls="metal.black"),
    nominal=lambda p: (p["width"], 0.63, 0, 0.315),
)
def base_unit(s, p):
    """One cabinet front below the counter, whole or split into drawers."""
    n = p["fronts"]
    high = 0.731 / n
    for i in range(n):
        s.box(
            "joinery.mid",
            0,
            0.468 + (i - (n - 1) / 2) * high,
            0.615,
            p["width"] - 0.003,
            high - (0.004 if n > 1 else 0),
            0.025,
            0.003,
        )


@archetype(
    "upper_unit",
    "Kitchen",
    "part",
    params=dict(width=num(MODULE, 0.2, 1.2), light_box=flag(True),
                bottom=num(1.528, 1.3, 1.7, "Underside above the floor."),
                depth=num(0.356, 0.28, 0.5),
                split=num(0, 0, 2.6, "Height of the joint between the tiers. At 0 it is 2.44 m.")),
    slots=dict(front="joinery.light", seam="metal.graphite"),
    nominal=lambda p: (p["width"], 0.36, 0, 0.18),
)
def upper_unit(s, p):
    """Wall cabinet with a second tier up to the ceiling, or a single one where that is low."""
    w, top = p["width"] - 0.003, p.get("_top", 2.8) - 0.005
    low = p.get("bottom", 1.528)
    split = 2.4415 if top > 2.62 and p.get("split") is not None else top + 0.0015
    if p.get("split"):
        split = min(max(p["split"], 1.7), top - 0.12)
    deep = p.get("depth", 0.356)
    z = 0.002 + deep / 2
    s.box("joinery.light", 0, (low + split - 0.0015) / 2, z, w, split - low - 0.0015, deep, 0.004)
    s.box("metal.graphite", p["width"] / 2, (low + split - 0.0015) / 2, deep - 0.008, 0.003, split - low - 0.0035, 0.003)
    if top > split:
        s.box("joinery.light", 0, (split + 0.0015 + top) / 2, z, w, top - split - 0.0015, deep, 0.004)


@archetype(
    "counter",
    "Kitchen",
    "part",
    params=dict(length=num(3.206, 0.3, 8)),
    slots=dict(stone="stone.counter"),
    nominal=lambda p: (p["length"], 0.66, p["length"] / 2, 0.33),
)
def counter(s, p, cut=None):
    """Stone worktop, cut round a sink without crossing the bowls."""
    length = p["length"]
    spans = [(0, length)]
    if cut:
        c, half, bridge = cut
        spans = [(0, c - half), (c + half, length)]
        if bridge:
            spans.insert(1, (c - 0.015, c + 0.015))
    for a, b in spans:
        if b - a > 0.004:
            s.box(
                "stone.counter", (a + b) / 2, 0.853, 0.335, b - a, 0.046, 0.66, 0.004
            )
    if cut:
        for z, d in [(0.063, 0.116), (0.605, 0.12)]:
            s.box("stone.counter", c, 0.853, z, 2 * half, 0.046, d, 0.003)


def counter_round(s, m, w, d, top, thick, holes):
    """A slab from z = 0 to its depth with a rectangular hole for each ``(x, z, width, depth)``.

    The holes stand in one row and share their z and depth."""
    y = top - thick / 2
    _, z, _, deep = holes[0]
    back, front = z - deep / 2, z + deep / 2
    s.box(m, 0, y, back / 2, w, thick, back, 0.002)
    s.box(m, 0, y, (front + d) / 2, w, thick, d - front, 0.002)
    at = -w / 2
    for x, _, wide, _ in sorted(holes):
        s.box(m, (at + x - wide / 2) / 2, y, z, x - wide / 2 - at, thick, deep)
        at = x + wide / 2
    s.box(m, (at + w / 2) / 2, y, z, w / 2 - at, thick, deep)


def bowl(s, label, x, y, z, w, d, m, depth):
    # Open top, separate side walls and a drain set into the bottom.
    with s.receptacle(label, x, y, z, w - 0.018, d - 0.018, depth - 0.0085):
        s.box(m, x, y - depth, z, w, 0.017, d, 0.006)
        for e in (-1, 1):
            s.box(
                m, x + e * w / 2, y - depth * 0.5, z, 0.018, depth, d + 0.016, 0.007
            )
            s.box(
                m, x, y - depth * 0.5, z + e * d / 2, w, 0.995 * depth, 0.018, 0.007
            )
        s.disc("metal.chrome", x, y - depth + 0.01, z, 0.033, 0.005)


BOWLS = {"double": (0.247, 0.461, 0.478), "single": (0, 0.6, 0.317)}


@archetype(
    "sink",
    "Kitchen",
    "part",
    styles=dict(double={}, single={}),
    params=dict(bowl_depth=num(0.178, 0.1, 0.3)),
    slots=dict(bowl="metal.steel", drain="metal.chrome"),
    nominal=lambda p: (0.96 if p["style"] == "double" else 0.64, 0.45, 0, 0),
    inventory=lambda p: {"sink": 2 if p["style"] == "double" else 1},
)
def sink(s, p):
    """Undermounted bowls below the counter's upper face."""
    reach, w, _ = BOWLS[p["style"]]
    for x in (-reach, reach) if reach else (0,):
        bowl(s, "sink", x, 0.877, 0, w, 0.425, "metal.steel", p["bowl_depth"])


@archetype(
    "tap",
    "Kitchen",
    "part",
    params=dict(height=num(0.33, 0.12, 0.5)),
    slots=dict(body="metal.chrome"),
    nominal=(0.06, 0.2, 0, 0.08),
)
def tap(s, p):
    """Swan-neck tap with running water."""
    h = p["height"]
    m = "metal.chrome"
    s.interaction("tap", (0, h - 0.038, 0.16), end=s.world_point(0, -p.get("fall", 0.06), 0.16))
    s.rod(m, [0, 0, 0], [0, h - 0.065, 0], 0.024, 0.017)
    s.tube(
        m,
        [
            [0, h - 0.065 + 0.065 * sin(a), 0.065 - 0.065 * np.cos(a)]
            for a in np.linspace(0, pi / 2, 12)
        ]
        + [[0, h, 0.14], [0, h - 0.005, 0.16], [0, h - 0.038, 0.16]],
        0.015,
    )
    s.box(m, 0.028, 0.112, 0, 0.019, 0.094, 0.017, 0.006)


@archetype(
    "cooktop",
    "Kitchen",
    "part",
    styles=dict(induction_2={}, gas_2={}),
    slots=dict(
        glass="panel.black",
        rings="metal.graphite",
        marks="metal.steel",
        grate="metal.black",
    ),
    nominal=(0.85, 0.53, 0, 0),
)
def cooktop(s, p):
    """Two-zone hob, induction glass or gas burners with grates."""
    s.box("panel.black", 0, 0.883, 0, 0.847, 0.014, 0.53, 0.006)
    for e in (-1, 1):
        x = e * 0.203
        if p["style"] == "induction_2":
            s.ring("metal.graphite", x, 0.891, -0.019, 0.158, 0.0018)
            for j in range(4):
                s.box(
                    "metal.steel", -0.031 + 0.025 * j, 0.891, 0.208, 0.011, 0.002, 0.004
                )
        else:
            s.disc("metal.graphite", x, 0.889, -0.02, 0.055, 0.018)
            s.disc("metal.black", x, 0.906, -0.02, 0.036, 0.01)
            for a in np.arange(4) * pi / 2:
                with s.frame(x, 0.921, -0.02, a):
                    s.box("metal.black", 0.085, 0, 0, 0.11, 0.012, 0.012, 0.003)
                    s.box("metal.black", 0.134, -0.016, 0, 0.012, 0.033, 0.012, 0.003)
            with s.frame(e * 0.1, 0.9, 0.225):
                s.disc("metal.steel", 0, 0, 0, 0.021, 0.022)


@archetype(
    "hood",
    "Kitchen",
    "part",
    styles=dict(slim={}, chimney={}),
    slots=dict(body="metal.steel"),
    nominal=(0.55, 0.36, 0, 0.18),
)
def hood(s, p):
    """Extractor: a slim pull-out under the wall units, or a chimney."""
    if p["style"] == "slim":
        s.box("metal.steel", 0, 1.536, 0.361, 0.55, 0.065, 0.079, 0.007)
        return
    s.box("metal.steel", 0, 1.57, 0.24, 0.6, 0.06, 0.48, 0.006)
    top = min(2.645, p.get("_top", 2.8) - 0.005)
    s.box("metal.steel", 0, (1.595 + top) / 2, 0.15, 0.28, top - 1.595, 0.26, 0.004)


@archetype(
    "oven",
    "Kitchen",
    "part",
    slots=dict(
        door="joinery.white",
        glass="panel.black",
        window="metal.graphite",
        handle="metal.steel",
    ),
    nominal=(MODULE, 0.67, 0, 0.335),
)
def oven(s, p):
    """Built-in oven filling one base module."""
    s.box("joinery.white", 0, 0.48, 0.609, 0.527, 0.55, 0.04, 0.013)
    s.box("panel.black", 0, 0.494, 0.636, 0.48, 0.428, 0.03, 0.018)
    s.box("metal.graphite", 0, 0.494, 0.655, 0.344, 0.343, 0.014, 0.008)
    s.box("metal.steel", 0.189, 0.49, 0.67, 0.022, 0.36, 0.024, 0.007)
    s.box("display", 0.212, 0.644, 0.658, 0.044, 0.016, 0.005)


@archetype(
    "splashback",
    "Kitchen",
    "part",
    params=dict(length=num(3.206, 0.3, 8), height=num(0.694, 0.08, 1.4, "Height above the counter.")),
    slots=dict(panel="accent.splash"),
    nominal=lambda p: (p["length"], 0.03, p["length"] / 2, 0.015),
)
def splashback(s, p):
    """Glazed panel between the counter and the wall units."""
    length, high = p["length"], p["height"]
    s.box("accent.splash", length / 2, 0.852 + high / 2, 0.021, length, high, 0.029, 0.006)


def _edges(p):
    """Where the base units meet, from the left end. A unit without a width of its own is a standard one."""
    given = p.get("widths") or []
    wide = [given[i] if i < len(given) else MODULE for i in range(len(p["modules"]))]
    return np.concatenate([[0.0], np.cumsum(wide)])


def _length(p):
    return 0.002 + float(_edges(p)[-1])


def _along(p, at):
    """A place given in units, which may straddle a joint, as metres."""
    return float(np.interp(at, range(len(p["modules"]) + 1), _edges(p)))


def _sink(p):
    return _along(p, p["sink_at"]) + 0.004


def _half(p):
    """Half the opening in the worktop, 0 without a sink."""
    return 0 if p["sink"] == "none" else p["sink_width"] / 2 or BOWLS[p["sink"]][2]


def niche(s, a, b):
    """The lining of a base unit without a front: floor, back and two cheeks."""
    mid, wide = (a + b) / 2, b - a
    s.box("joinery.deep", mid, 0.099, 0.31, wide, 0.02, 0.6, 0.002)
    s.box("joinery.deep", mid, 0.42, 0.02, wide - 0.036, 0.62, 0.02, 0.002)
    for x in (a + 0.009, b - 0.009):
        s.box("joinery.mid", x, 0.42, 0.31, 0.018, 0.62, 0.6, 0.002)
    s.box("joinery.mid", mid, 0.047, 0.3, wide, 0.084, 0.56, 0.002)


def machine_bay(s, a, b, microwave):
    """A light bay between a rail and a drawer, with or without a microwave in it."""
    mid, wide = (a + b) / 2, b - a
    low, high = 0.285, 0.72
    s.box("joinery.mid", mid, 0.056, 0.305, wide, 0.094, 0.61, 0.002)
    for y0, y1 in ((0.1025, low - 0.004), (high, 0.83)):
        s.box("joinery.mid", mid, (y0 + y1) / 2, 0.615, wide - 0.003, y1 - y0, 0.025, 0.003)
    for x in (a + 0.012, b - 0.012):
        s.box("joinery.mid", x, (low + high) / 2 - 0.002, 0.615, 0.021, high - low + 0.004, 0.025, 0.002)
        s.box("joinery.white", x, (low + high) / 2, 0.312, 0.022, high - low, 0.58, 0.001)
    for y in (low - 0.009, high + 0.009):
        s.box("joinery.white", mid, y, 0.312, wide - 0.004, 0.018, 0.58, 0.001)
    s.box("joinery.white", mid, (low + high) / 2, 0.03, wide - 0.046, high - low, 0.016, 0.001)
    if microwave:
        w = min(0.48, wide - 0.1)
        s.box("panel.black", mid, low + 0.146, 0.37, w, 0.27, 0.34, 0.008)
        s.box("metal.graphite", mid - 0.055, low + 0.146, 0.5405, w - 0.18, 0.2, 0.003, 0.001)
        s.box("metal.graphite", mid + w / 2 - 0.105, low + 0.146, 0.549, 0.012, 0.21, 0.016, 0.004)
        for y in (0.09, 0.19):
            with s.frame(mid + w / 2 - 0.045, low + y, 0.54, pitch=pi / 2):
                s.disc("metal.graphite", 0, 0, 0, 0.019, 0.014, 20)


def end_splash(s, x, facing, high, room, under):
    """The splashback carried round onto the wall at the run's end, with its front corner cut away under the wall units."""
    foot, knee, top = 0.852, 0.852 + 0.45 * high, 0.852 + high
    for y0, y1, z0, z1 in ((foot, knee, room, room), (knee, top, room, under)):
        sheet = np.array([[[x, y0, 0.036], [x, y0, z0]], [[x, y1, 0.036], [x, y1, z1]]], float)
        s.patch("accent.splash", sheet if facing < 0 else sheet[:, ::-1])


@archetype(
    "kitchen_run",
    "Kitchen",
    "fixture",
    styles=dict(handleless={}),
    params=dict(
        modules=dict(
            type="array",
            items=dict(enum=["door", "drawers", "drawers_2", "oven", "open", "bay", "microwave"]),
            minItems=2,
            maxItems=12,
            default=["door", "door", "door", "door", "door", "door"],
            description="Base units from left to right. `open` is a niche without a front, as for an oven that is not there yet. "
            "`bay` is a light shelf bay over a drawer, and `microwave` the same with the machine in it.",
        ),
        widths=dict(
            type="array", items=dict(type="number", minimum=0.15, maximum=1.2), maxItems=12, default=[],
            description="Width of each base unit in metres, in the same order. What is left out is 0.534.",
        ),
        upper_widths=dict(
            type="array", items=dict(type="number", minimum=0.15, maximum=1.8), maxItems=12, default=[],
            description="Width of each wall unit, when they do not stand over the joints below. They are fitted to the run's length.",
        ),
        hob_at=num(1.5, 0, 12, "Hob centre, in modules from the left end."),
        sink_at=num(13 / 3, 0, 12, "Sink centre, in modules from the left end."),
        sink=pick("double", "double", "single", "none"),
        sink_width=num(0, 0, 1.1, "Over both bowls. 0 keeps the drawn 0.96 m, or 0.63 m for a single one."),
        hob_width=num(0.85, 0.5, 0.95),
        cooktop=pick("induction_2", "induction_2", "gas_2", "none"),
        hood=pick("slim", "slim", "chimney", "none"),
        hood_width=num(0, 0, 1.2, "Width of a slim hood that is built in flush, under wall units with shorter doors. 0 for a plain one of 0.55 m that stands proud."),
        lift=num(0, -0.1, 0.06, "Moves the worktop, which stands at 0.876 m, with all on it."),
        splash_end=pick("none", "none", "left", "right", note="End where the splashback goes on round the corner onto the wall. Facing the front."),
        splash=num(0.694, 0.08, 1.4, "Height of the splashback, low where the run backs onto a half wall."),
        uppers=flag(True),
        upper_bottom=num(1.528, 1.3, 1.7, "Underside of the wall units above the floor."),
        upper_depth=num(0.356, 0.28, 0.5, "Of the wall units."),
        fascia=num(0, 0, 0.2, "Height of a plain strip over the doors of the wall units, along the ceiling."),
        flaps=dict(
            type="array", items=dict(type="integer", minimum=1, maximum=12), maxItems=12, default=[],
            description="Wall units, counted from the left, with two flaps that meet at `upper_split`. The others then have one door each.",
        ),
        upper_split=num(0, 0, 2.6, "Height of the joint between the two tiers of wall units. At 0 it is 2.44 m, with one tier under a low ceiling."),
        edge=num(0, 0, 0.04, "Thickness of a line in the finish of `edge` between the tiers, along the ceiling and under the worktop."),
        under_light=flag(True, "A lit strip under the wall units."),
        glow=num(0.2, 0.02, 4, "Strength of that strip over its whole length."),
    ),
    slots=dict(
        carcass="joinery.mid",
        recess="joinery.deep",
        uppers="joinery.light",
        splash="accent.splash",
        counter="stone.counter",
        edge="timber.frame",
        sink="metal.steel",
        tap="metal.chrome",
        oven="joinery.white",
        glass="panel.black",
        seam="metal.graphite",
        grate="metal.black",
    ),
    nominal=lambda p: (_length(p), 0.67, _length(p) / 2, 0.335),
    to_ceiling=True,
    handed=dict(
        sink=lambda p: 0
        if p["sink"] == "none"
        else int(np.sign(round(_sink(p) - _length(p) / 2, 3))),
        hob=lambda p: 0
        if p["cooktop"] == "none"
        else int(np.sign(round(_along(p, p["hob_at"]) - _length(p) / 2, 3))),
    ),
    supports=lambda p: {"counter": (0, TOP + p["lift"], 0), "splash": (0, 0.853 + p["lift"] + p["splash"] / 2, 0.036)},
    inventory=lambda p: {"sink": {"double": 2, "single": 1, "none": 0}[p["sink"]]},
)
def kitchen_run(s, p):
    """A straight run composed of base units, counter, sink, hob, hood and uppers."""
    length = _length(p)
    middle = length / 2
    c = _sink(p)
    half = _half(p)
    edges = _edges(p)
    hob = _along(p, p["hob_at"])
    with s.frame(scale=(1, 1 + p["lift"] / TOP, 1)):
        base_run(s, p, length, edges, c, half, hob)
    with s.frame(0, p["lift"], 0):
        splashback(s, dict(length=length, height=p["splash"]))
        if p["splash_end"] != "none":
            left = p["splash_end"] == "left"
            end_splash(s, 0.003 if left else length - 0.003, 1 if left else -1, p["splash"], 0.57, p["upper_depth"])
        if half:
            with s.feature("sink"), s.frame(c - 0.014, TOP, 0.089):
                tap(s, dict(height=0.33))
    if p["uppers"]:
        wall_run(s, p, length, edges, hob)
    if p["hood"] != "none" and not (p["hood"] == "slim" and p["hood_width"]):
        with s.frame(hob, p["upper_bottom"] - 1.528, 0):
            hood(s, dict(style=p["hood"], _top=p.get("_top", 2.8) - p["upper_bottom"] + 1.528))


def base_run(s, p, length, edges, c, half, hob):
    """Everything up to the worktop, with the bowls and the hob in it."""
    middle = length / 2
    # The carcass behind closed fronts, from one open niche to the next.
    shut, bays = [], []
    for i, kind in enumerate(p["modules"]):
        a, b = edges[i] if i else 0.0, edges[i + 1] if i + 1 < len(p["modules"]) else length
        if kind == "open":
            niche(s, a, b)
        elif kind in ("bay", "microwave"):
            machine_bay(s, a, b, kind == "microwave")
            bays.append((a, b))
        elif shut and shut[-1][1] == a:
            shut[-1][1] = b
        else:
            shut.append([a, b])
    for a, b in shut:
        s.box("joinery.mid", (a + b) / 2, 0.349, 0.31, b - a, 0.68, 0.601, 0.01)
    # A shadow gap under the counter, open where the bowls hang and over a bay.
    beside = max(0.5, half + 0.022)
    gaps = [(0, c - beside), (c + beside + 0.0045, length)] if half else [(0, length)]
    for a, b in bays:
        gaps = [part for x, y in gaps for part in ((x, min(y, a)), (max(x, b), y))]
    for a, b in gaps:
        if b - a > 0.004:
            s.box("joinery.deep", (a + b) / 2, 0.738, 0.296, b - a, 0.162, 0.57)
    for i, kind in enumerate(p["modules"]):
        wide = float(edges[i + 1] - edges[i])
        with s.frame(float(edges[i] + edges[i + 1]) / 2):
            if kind == "oven":
                with s.frame(scale=(wide / MODULE, 1, 1)):
                    oven(s, {})
            elif kind in ("door", "drawers", "drawers_2"):
                base_unit(s, dict(width=wide, fronts={"drawers": 3, "drawers_2": 2}.get(kind, 1)))
    if p["edge"]:
        s.box("timber.frame", middle, 0.828 - p["edge"] / 2, 0.64, length - 0.004, p["edge"], 0.014, 0.002)
    counter(s, dict(length=length), (c, half, p["sink"] == "double") if half else None)
    if half:
        with s.feature("sink"), s.frame(c, 0, 0.333, scale=(half / BOWLS[p["sink"]][2], 1, 1)):
            sink(s, dict(style=p["sink"], bowl_depth=0.178))
    if p["cooktop"] != "none":
        with s.feature("hob"), s.frame(hob, 0, 0.322, scale=(p["hob_width"] / 0.85, 1, 1)):
            cooktop(s, dict(style=p["cooktop"]))


def wall_run(s, p, length, edges, hob):
    """The wall units with their joints, a hood between them, and the light under them."""
    middle, low, deep = length / 2, p["upper_bottom"], p["upper_depth"]
    top = p.get("_top", 2.8) - p["fascia"]
    above = np.array(p.get("upper_widths") or np.diff(edges), float)
    above = np.concatenate([[0.0], np.cumsum(above * (edges[-1] / above.sum()))])
    flush = p["hood_width"] if p["hood"] == "slim" else 0
    for i, (a, b) in enumerate(zip(above, above[1:])):
        mid = float(a + b) / 2
        split = p["upper_split"] if not p["flaps"] or i + 1 in p["flaps"] else None
        with s.frame(mid):
            upper_unit(s, dict(width=float(b - a), _top=top, split=split, depth=deep, bottom=low + 0.09 * (abs(mid - hob) < flush / 2)))
    if flush:
        s.box("joinery.light", hob, low + 0.066, deep / 2 - 0.006, flush - 0.004, 0.046, deep - 0.02, 0.002)
        s.box("metal.steel", hob, low + 0.021, deep / 2 + 0.002, flush - 0.004, 0.042, deep, 0.003)
        s.box("metal.graphite", hob, low - 0.001, deep / 2, flush - 0.06, 0.004, deep - 0.08)
    if p["fascia"]:
        s.box("joinery.light", middle, top - 0.0025 + p["fascia"] / 2, deep / 2 + 0.003, length - 0.004, p["fascia"] + 0.003, deep + 0.006, 0.0015)
    if p["edge"]:
        line, ceiling = p["edge"], top - 0.005
        split = min(max(p["upper_split"], 1.7), ceiling - 0.12) if p["upper_split"] else 2.4415 if ceiling > 2.62 else None
        for y in [split, ceiling - line / 2] if split else [ceiling - line / 2]:
            s.box("timber.frame", middle, y, deep + 0.0025, length - 0.004, line, 0.008, 0.002)
    if p["under_light"]:
        s.box("light", middle + 0.007, low - 0.008, 0.215, length - 0.01, 0.012, 0.02)
        s.glow((0.02, low - 0.016, 0.215), (length - 0.006, low - 0.016, 0.215), 1.7, p["glow"])


@archetype(
    "peninsula",
    "Kitchen",
    "fixture",
    params=dict(
        length=num(2.4, 1, 4.5),
        depth=num(0.62, 0.45, 1.2),
        round_side=side("right", "Free end, rounded like a half barrel."),
        fronts=whole(4, 1, 8, "Fronts along the straight part."),
        cooktop=pick("induction_2", "induction_2", "gas_2", "none"),
        hob_at=num(0.55, 0.45, 3, "Hob centre from the square end, in metres."),
        tower=num(0, 0, 2.5, "Length of wall units with a hood over the square end. 0 for none."),
    ),
    slots=dict(
        body="joinery.mid", recess="joinery.deep", counter="stone.counter", uppers="joinery.light",
        glass="panel.black", rings="metal.graphite", marks="metal.steel", grate="metal.black",
    ),
    nominal=lambda p: (p["length"], p["depth"], 0, 0),
    handed=dict(
        round=lambda p: sign(p["round_side"]),
        hob=lambda p: 0 if p["cooktop"] == "none" else -sign(p["round_side"]),
    ),
    supports=lambda p: {
        "counter": (0, TOP, 0),
        "round": (sign(p["round_side"]) * (p["length"] - p["depth"]) / 2, TOP, 0),
    },
)
def peninsula(s, p):
    """A counter that stands out into the room with a barrel-round free end, with an optional hob."""
    w, d, e = p["length"], p["depth"], sign(p["round_side"])
    r, inset = 0.488 * d, 0.03
    round_ = lambda v: (0, v, v, 0) if e > 0 else (v, 0, 0, v)  # noqa: E731
    s.prism("stone.counter", 0, 0.858, 0, w, 0.036, d, round_(r), 16)
    base = d - 2 * inset
    s.box("joinery.deep", -e * inset, 0.05, 0, w - 4 * inset - 0.2, 0.1, base - 0.08)
    with s.feature("round"):
        # The barrel is drawn apart from the straight base, so its side can be measured.
        s.prism("joinery.mid", e * (w / 2 - d / 2 - inset / 2), 0.42, 0, d - inset, 0.84, base, round_(0.488 * base), 16)
    run = w - d - 0.002
    x = -e * d / 2
    s.box("joinery.mid", x, 0.47, 0, run, 0.74, base - 0.004, 0.002)
    for i in range(p["fronts"]):
        at = x - run / 2 + run * (i + 0.5) / p["fronts"]
        s.box("joinery.mid", at, 0.45, base / 2 - 0.004, run / p["fronts"] - 0.004, 0.69, 0.016, 0.002)
    hob = -e * (w / 2 - p["hob_at"])
    if p["cooktop"] != "none":
        with s.feature("hob"), s.frame(hob, 0, 0.0, scale=(0.8, 1, min(1, (d - 0.1) / 0.53))):
            cooktop(s, dict(style=p["cooktop"]))
    if p["tower"]:
        long = p["tower"]
        at, back = -e * (w / 2 - long / 2), -d / 2
        s.box("joinery.light", at, 2.13, back + 0.18, long, 1.33, 0.36, 0.003)
        s.box("joinery.light", at, 1.17, back + 0.01, long, 0.58, 0.02)
        s.box("joinery.deep", at, 2.13, back + 0.361, 0.004, 1.32, 0.002)
        s.box("metal.steel", hob, 1.455, back + 0.2, 0.55, 0.025, 0.34, 0.004)


@archetype(
    "kitchen_island",
    "Kitchen",
    "fixture",
    params=dict(
        length=num(1.8, 0.9, 3.6),
        depth=num(0.85, 0.5, 1.4),
        height=num(0.9, 0.8, 1.1),
        radius=num(0.2, 0, 0.6, "Of the four upright corners. 0 for square ones."),
        top_thickness=num(0.04, 0.012, 0.12),
        overhang=num(0.02, 0, 0.4, "Of the top, all round."),
        bays=dict(
            type="array", items=dict(enum=["drawers", "drawers_2", "door", "open"]), minItems=1, maxItems=6,
            default=["drawers", "drawers", "door"], description="The front from left to right, between the rounded corners.",
        ),
        widths=dict(
            type="array", items=dict(type="number", minimum=0.15, maximum=1.5), maxItems=6, default=[],
            description="Relative widths of the bays. Left out, they are equal.",
        ),
        back=pick("plain", "plain", "inset", note="Inset: a panel of its own finish between the corners of the far side."),
        lift=num(0.06, 0, 0.2, "Recess under the body."),
    ),
    slots=dict(body="joinery.white", counter="stone.counter", recess="joinery.deep", inset="joinery.mid"),
    nominal=lambda p: (p["length"], p["depth"], 0, 0),
    supports=lambda p: {"counter": (0, p["height"], 0)},
    landing=lambda p: (p["height"],),
)
def kitchen_island(s, p):
    """A free-standing island with rounded corners, a stone top, drawers, doors or open bays in front and a plain or inset back."""
    w, d, h, thick, lift = p["length"], p["depth"], p["height"], p["top_thickness"], p["lift"]
    # Behind an open bay both halves of the body must still hold a whole corner.
    most = (0.3 if "open" in p["bays"] else 0.46) * min(w, d)
    r = min(p["radius"], most)
    s.prism("stone.counter", 0, h - thick / 2, 0, w, thick, d, (r,) * 4, 14)
    bw, bd, under = w - 2 * p["overhang"], d - 2 * p["overhang"], h - thick
    q = min(max(r - p["overhang"], 0), most)
    if lift:
        s.box("joinery.deep", 0, lift / 2, 0, bw - 2 * q - 0.06, lift, bd - 0.1)
    tall, middle = under - lift, (under + lift) / 2
    run = bw - 2 * q
    share = np.array(p["widths"] or [1.0] * len(p["bays"]), float)
    if len(share) != len(p["bays"]):
        raise ValueError("kitchen_island: give one width for each bay, or none")
    joints = np.r_[0, np.cumsum(share / share.sum())] * run - run / 2
    deep = min(0.42, bd * 0.6, bd - 2.1 * q)
    opened = [(a, b) for kind, a, b in zip(p["bays"], joints, joints[1:]) if kind == "open"]
    if not opened:
        s.prism("joinery.white", 0, middle, 0, bw, tall, bd, (q,) * 4, 14)
    else:
        # The body in three: its back, and in front what stands between the open bays.
        s.prism("joinery.white", 0, middle, -deep / 2, bw, tall, bd - deep, (0, 0, q, q), 14)
        front = bd / 2 - deep / 2
        ends = [-bw / 2, *(v for pair in opened for v in pair), bw / 2]
        for k in range(0, len(ends), 2):
            a, b = ends[k], ends[k + 1]
            if b - a > 0.004:
                left, right = (min(q, 0.97 * (b - a)) if at else 0 for at in (k == 0, k == len(ends) - 2))
                s.prism("joinery.white", (a + b) / 2, middle, front, b - a, tall, deep, (left, right, 0, 0), 14)
        for a, b in opened:
            for y in (lift + 0.009, middle, under - 0.009):
                s.box("joinery.white", (a + b) / 2, y, front - 0.004, b - a, 0.018, deep - 0.008, 0.001)
    for kind, a, b in zip(p["bays"], joints, joints[1:]):
        rows = {"drawers": 3, "drawers_2": 2, "door": 1}.get(kind, 0)
        for j in range(rows):
            each = (tall - 0.012) / rows
            s.box("joinery.white", (a + b) / 2, lift + 0.006 + (j + 0.5) * each, bd / 2 + 0.004, b - a - 0.004, each - 0.012, 0.012, 0.0015)
    if p["back"] == "inset":
        s.box("joinery.mid", 0, middle, -bd / 2 - 0.002, run, tall - 0.004, 0.008, 0.001)


@archetype(
    "fridge",
    "Kitchen",
    "fixture",
    styles=dict(
        side_by_side={}, top_freezer=dict(controls=False, energy_label=False),
        four_door=dict(controls=False, energy_label=False, over_cabinet=False),
    ),
    params=dict(
        controls=flag(True, "A touch panel on one door."),
        control_side=side("right", "Door with the controls, or the handle edge."),
        energy_label=flag(True),
        over_cabinet=flag(True, "A cupboard that fills the gap to the ceiling."),
        cabinet_depth=num(0.36, 0.2, 0.74, "Of that cupboard, as a part of the fridge's 0.75 m."),
        fascia=num(0, 0, 0.2, "Height of a plain strip over its door, as on the `kitchen_run` beside it."),
        height=num(1.95, 1.2, 2.1, "Top of the doors. Common ones with the freezer on top are 1.5 to 1.75 m."),
        badge=dict(type="null", default=None, description="Never a brand mark."),
    ),
    slots=dict(
        case="metal.black",
        doors="appliance.steel",
        panel="panel.black",
        cabinet="joinery.light",
        label="metal.steel",
        label_mark="accent.cool",
        label_text="joinery.white",
    ),
    nominal=lambda p: (0.92, 0.75, 0, 0.375),
    to_ceiling=True,
    handed=dict(controls=lambda p: 0 if p["style"] == "four_door" and not p["controls"] else sign(p["control_side"])),
)
def fridge(s, p):
    """Fridge freezer: side by side, with the freezer on top, or two doors over two."""
    e = sign(p["control_side"])
    with s.frame(scale=(1, p["height"] / 1.95, 1)):
        s.box("metal.black", 0, 0.965, 0.328, 0.914, 1.923, 0.651, 0.021)
        if p["style"] == "side_by_side":
            for j in (-1, 1):
                s.box(
                    "appliance.steel", j * 0.233, 0.99, 0.694, 0.451, 1.92, 0.097, 0.012, 2
                )
                s.box("metal.black", j * 0.019, 1.055, 0.741, 0.017, 1.66, 0.01, 0.004)
            spot = 0.148
        elif p["style"] == "four_door":
            for j in (-1, 1):
                for y, h in ((0.415, 0.75), (1.375, 1.15)):
                    s.box("appliance.steel", j * 0.2295, y, 0.694, 0.453, h, 0.097, 0.012, 2)
            # Grip rails lie in the shadow between the upper and the lower doors.
            s.box("metal.black", 0, 0.795, 0.68, 0.9, 0.012, 0.1)
            spot = 0.148
        else:
            for y, h in ((0.67, 1.28), (1.632, 0.636)):
                s.box("appliance.steel", 0, y, 0.694, 0.912, h, 0.097, 0.012, 2)
                with s.feature("controls"):
                    s.box(
                        "metal.black",
                        e * 0.4,
                        min(y, 1.5),
                        0.752,
                        0.02,
                        min(h * 0.6, 0.5),
                        0.022,
                        0.005,
                    )
            spot = 0.2
        if p["controls"]:
            with s.feature("controls"):
                s.box(
                    "panel.black", e * spot, 1.584, 0.745, 0.069, 0.302, 0.009, 0.004
                )
                for i in range(4):
                    s.box(
                        "display",
                        e * spot,
                        1.668 - 0.029 * i,
                        0.751,
                        0.032,
                        0.006,
                        0.002,
                    )
        if p["energy_label"]:
            x = e * 0.367
            s.box("metal.steel", x, 1.793, 0.746, 0.078, 0.101, 0.003)
            s.box("accent.cool", x, 1.771, 0.749, 0.063, 0.042, 0.003)
            for i in range(4):
                s.box("joinery.white", x, 1.83 - 0.006 * i, 0.749, 0.046, 0.002, 0.001)
    if p["over_cabinet"]:
        low, top, deep = p["height"] + 0.0265, p.get("_top", 2.8) - (0.001 if p["fascia"] else 0.0085), p["cabinet_depth"]
        if top - low > 0.1:
            strip = min(p["fascia"], top - low - 0.05)
            s.box("joinery.light", 0, (low + top - strip) / 2, deep / 2, 0.914, top - low - strip - 0.002 * (strip > 0), deep, 0.006)
            if strip:
                s.box("joinery.light", 0, top - strip / 2, deep / 2 + 0.002, 0.918, strip, deep + 0.004, 0.0015)


@archetype(
    "washer",
    "Kitchen",
    "fixture",
    styles=dict(front_load={}),
    params=dict(bottom=num(0, 0, 1.3, "Foot above the floor, for a dryer on top of a washer.")),
    slots=dict(
        case="metal.black",
        panel="panel.black",
        door="metal.graphite",
        rim="metal.steel",
    ),
    nominal=(0.65, 0.62, 0, 0),
    supports=lambda p: {"top": (0, p["bottom"] + 0.86, 0)},
)
def washer(s, p):
    """Front-loading washing machine or dryer."""
    with s.frame(0, p["bottom"], 0):
        drum_machine(s)


def drum_machine(s):
    s.box("metal.black", 0, 0.43, 0, 0.65, 0.86, 0.57, 0.02, 3)
    s.box("panel.black", 0, 0.772, 0.289, 0.626, 0.135, 0.025, 0.01)
    with s.frame(0, 0.402, 0.28, pitch=pi / 2):
        s.disc("metal.graphite", 0, 0, 0, 0.248, 0.046, 48)
        s.ring("metal.steel", 0, 0.046, 0, 0.219, 0.009, 1, 48)
        s.disc("panel.black", 0, 0.046, 0, 0.204, 0.009, 48)
        s.disc("panel.black", 0, 0.055, 0, 0.155, 0.004, 48)  # The dark drum, whatever the door wears
        s.ball("glass", 0, 0.06, 0, 0.177, 0.035, 0.177)
        s.disc("metal.steel", 0, 0.018, -0.37, 0.045, 0.032)
    for j in range(4):
        s.box("display", 0.143 + j * 0.018, 0.778, 0.303, 0.009, 0.016, 0.003)
