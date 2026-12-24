"""Fitted joinery: panelled walls, cupboard walls, low and wall-hung cabinets. Fronts face +Z."""

import numpy as np

from .bath import looking_glass, stretch
from .registry import archetype, flag, num, pick, side, sign, whole


ROUNDED = dict(
    rounded=pick("none", "none", "left", "right", "both", note="Front corners that are rounded, as you face it."),
    radius=num(0.12, 0.01, 0.6, "Of those corners."),
)


def corners(p, w, d):
    """The four corner radii of a prism, front left first."""
    r = min(p["radius"], 0.97 * d, 0.97 * (w / 2 if p["rounded"] == "both" else w))
    return (r if p["rounded"] in ("left", "both") else 0, r if p["rounded"] in ("right", "both") else 0, 0, 0)


def flutes(s, m, x, y, z, w, h, pitch=0.045, deep=0.012):
    """A ribbed front drawn as a folded sheet without backs or ends."""
    n = max(2, round(w / pitch))
    step, rows = w / n, []
    for i in range(n):
        a = -w / 2 + i * step
        rows += [(a, 0, 0, 1), (a + 0.3 * step, 0, 0, 1), (a + 0.3 * step, 0, -1, 0), (a + 0.3 * step, deep, -1, 0),
                 (a + 0.3 * step, deep, 0, 1), (a + step, deep, 0, 1), (a + step, deep, 1, 0), (a + step, 0, 1, 0)]
    xs, zs, nx, nz = np.array(rows).T
    p = np.stack([np.stack([x + xs, 0 * xs + v, z + zs], -1) for v in (y - h / 2, y + h / 2)])
    normal = np.stack([np.stack([nx, 0 * nx, nz], -1)] * 2)
    run = np.r_[0, np.cumsum(np.hypot(np.diff(xs), np.diff(zs)))]
    uv = np.stack([np.stack([0 * run + v, run], -1) for v in (0, h)])
    # Two rows at each corner carry two normals. Nothing may span them.
    for i in range(0, len(xs), 2):
        s.patch(m, p[:, i : i + 2], normal[:, i : i + 2], uv[:, i : i + 2])


@archetype(
    "wall_panel",
    "Joinery",
    "fixture",
    styles=dict(plain={}, strips=dict(strips=4), rolls=dict(strips=3, strip_width=0.05), ribbed=dict(strip_width=0.03)),
    params=dict(
        width=num(1.2, 0.1, 8),
        height=num(2.7, 0.05, 3.2, "Drawn for a 2.8 m room and follows the ceiling. A low one is a plinth."),
        bottom=num(0, 0, 2.5),
        metric=flag(False, "Its heights are metres as measured, and do not follow the ceiling."),
        depth=num(0.03, 0.008, 0.8),
        strips=whole(0, 0, 12, "Upright inlays, spread evenly. With the style rolls, pairs of padded half rounds."),
        strip_width=num(0.05, 0.005, 0.2, "Of an inlay, or from one rib to the next."),
        joints=whole(0, 0, 8, "Fine upright joints that divide the panel evenly."),
        rows=whole(0, 0, 8, "Fine level joints that divide the panel evenly."),
        joint_width=num(0.004, 0.002, 0.03),
        halo=pick("none", "none", "foot", "head", "both", "sides", note="Edges with a hidden light behind them."),
        glow=num(0.3, 0.02, 2, "Strength of that light for each metre."),
        **ROUNDED,
    ),
    slots=dict(panel="joinery.light", strip="timber.frame", joint="joinery.deep"),
    nominal=lambda p: (p["width"], p["depth"], 0, p["depth"] / 2),
    tall=True,
    collides=False,
)
def wall_panel(s, p):
    """A flat or ribbed facing on a wall: stone, timber, cloth or paint, with optional inlays, padded rolls, joints and hidden light."""
    w, h, d, y = p["width"], p["height"], p["depth"], p["bottom"] + p["height"] / 2
    if p["style"] == "ribbed":
        deep = min(0.012, d * 0.45)
        s.box("joinery.light", 0, y, (d - deep) / 2, w, h, d - deep, 0.002)
        flutes(s, "joinery.light", 0, y, d - deep + 0.0005, w - 0.004, h - 0.004, p["strip_width"], deep)
    elif p["rounded"] != "none":
        s.prism("joinery.light", 0, y, d / 2, w, h, d, corners(p, w, d), 14)
    else:
        s.box("joinery.light", 0, y, d / 2, w, h, d, 0.002)
    # The light lies in the shadow of the panel's edge and washes the wall beside it.
    for at in {"foot": (-1,), "head": (1,), "both": (-1, 1)}.get(p["halo"], ()):
        edge = y + at * (h / 2 + 0.006)
        s.box("light", 0, edge, d * 0.35, w - 0.02, 0.01, 0.008)
        s.glow((-w / 2, edge + at * 0.01, d * 0.6), (w / 2, edge + at * 0.01, d * 0.6), 1.0, p["glow"] * w, at)
    for at in (-1, 1) if p["halo"] == "sides" else ():
        s.box("light", at * (w / 2 + 0.006), y, d * 0.35, 0.01, h - 0.02, 0.008)
    for i in range(p["strips"]):
        x = ((i + 0.5) / p["strips"] - 0.5) * w * (0.86 if p["strips"] > 1 else 0)
        if p["style"] == "rolls":
            for e in (-0.52, 0.52):
                at = x + e * p["strip_width"]
                s.rod("timber.frame", [at, y - h / 2 + 0.002, d], [at, y + h / 2 - 0.002, d], p["strip_width"] / 2)
            continue
        s.box("timber.frame", x, y, d + 0.001, p["strip_width"], h - 0.002, 0.006, 0.001)
    for i in range(p["joints"]):
        x = ((i + 1) / (p["joints"] + 1) - 0.5) * w
        s.box("joinery.deep", x, y, d, p["joint_width"], h - 0.002, 0.003)
    for i in range(p["rows"]):
        s.box("joinery.deep", 0, y + ((i + 1) / (p["rows"] + 1) - 0.5) * h, d, w - 0.002, p["joint_width"], 0.0032)


@archetype(
    "wall_moulding",
    "Joinery",
    "fixture",
    params=dict(
        width=num(2.4, 0.3, 8),
        height=num(2.1, 0.2, 3),
        bottom=num(0.25, 0, 2.5),
        columns=whole(3, 1, 10, "Frames side by side."),
        gap=num(0.12, 0.03, 0.5, "Wall between two frames."),
        profile=num(0.03, 0.01, 0.08, "Width of the moulding."),
    ),
    slots=dict(body="joinery.white"),
    nominal=lambda p: (p["width"], p["profile"] * 0.7, 0, p["profile"] * 0.35),
    collides=False,
)
def wall_moulding(s, p):
    """Picture-frame mouldings on a painted or papered wall. The wall shows inside them."""
    b, deep, n = p["profile"], p["profile"] * 0.7, p["columns"]
    w, h, y = (p["width"] - p["gap"] * (n - 1)) / n, p["height"], p["bottom"] + p["height"] / 2
    for i in range(n):
        x = (i - (n - 1) / 2) * (w + p["gap"])
        for at, wide, thick in ((0, b, deep), (b * 0.8, b * 0.6, deep * 0.55)):
            # A raised outer bead and a lower one inside it.
            half, tall = w / 2 - at - wide / 2, h / 2 - at - wide / 2
            for e in (-1, 1):
                s.box("joinery.white", x + e * half, y, thick / 2, wide, 2 * tall + wide, thick, 0.003)
                s.box("joinery.white", x, y + e * tall, thick / 2, 2 * half - wide, wide, thick, 0.003)


@archetype(
    "half_wall",
    "Joinery",
    "fixture",
    params=dict(
        width=num(2, 0.3, 6),
        height=num(1.1, 0.4, 1.6),
        depth=num(0.16, 0.08, 0.5),
        ledge=num(0.05, 0, 0.2, "How far the ledge stands out in front."),
        ledge_thickness=num(0.03, 0.01, 0.1),
        joints=whole(0, 0, 8, "Fine upright joints in the front."),
        lit=flag(False, "A light under the ledge."),
        glow=num(0.4, 0.02, 2, "Strength of that light for each metre."),
    ),
    slots=dict(body="joinery.mid", ledge="stone.counter", joint="joinery.deep"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    supports=lambda p: {"ledge": (0, p["height"], 0)},
)
def half_wall(s, p):
    """A low wall with a ledge, as behind a counter or beside a stair."""
    w, h, d, t = p["width"], p["height"], p["depth"], p["ledge_thickness"]
    s.box("joinery.mid", 0, (h - t) / 2, 0, w, h - t, d, 0.002)
    s.box("stone.counter", 0, h - t / 2, p["ledge"] / 2, w, t, d + p["ledge"], 0.004)
    for i in range(p["joints"]):
        s.box("joinery.deep", ((i + 1) / (p["joints"] + 1) - 0.5) * w, (h - t) / 2, d / 2, 0.004, h - t - 0.004, 0.003)
    if p["lit"]:
        s.box("light", 0, h - t - 0.006, d / 2 + 0.008, w - 0.04, 0.008, 0.01)
        s.glow((-w / 2, h - t - 0.02, d / 2 + 0.03), (w / 2, h - t - 0.02, d / 2 + 0.03), 1.4, p["glow"] * w)


@archetype(
    "cupboard_wall",
    "Joinery",
    "fixture",
    params=dict(
        width=num(2.4, 0.8, 6),
        depth=num(0.38, 0.2, 0.7),
        columns=whole(4, 1, 10),
        niche=num(0.6, 0, 1.6, "Width of a mirrored niche beside the cupboards. 0 for none."),
        niche_side=side("left", "End with the niche and the rounded corner."),
        corner=num(0.16, 0, 0.3, "Radius of the cupboards' corner toward the niche."),
        band=num(1.02, 0.6, 1.5, "Underside of the stone band."),
        band_height=num(0.12, 0.02, 0.3),
        lift=num(0.28, 0, 0.6, "Height of the open recess under the cupboards."),
    ),
    slots=dict(fronts="joinery.light", band="stone.counter", recess="joinery.deep"),
    nominal=lambda p: (p["width"], p["depth"], 0, p["depth"] / 2),
    handed=dict(niche=lambda p: sign(p["niche_side"]) if p["niche"] else 0),
    supports=lambda p: {
        "band": (sign(p["niche_side"]) * (p["width"] - p["niche"]) / 2, p["band"] + p["band_height"], 0.15)
    },
    tall=True,
)
def cupboard_wall(s, p):
    """Floating flat cupboards above and below a stone band, with a mirrored niche at one end."""
    w, d, e = p["width"], p["depth"], sign(p["niche_side"])
    r = min(p["corner"], d - 0.02)
    low, high, lift, top = p["band"], p["band"] + p["band_height"], p["lift"], 2.79
    inner = w - p["niche"]
    x = -e * p["niche"] / 2
    radii = (r, 0, 0, 0) if e < 0 else (0, r, 0, 0)
    s.box("joinery.deep", x, lift / 2 + 0.03, d * 0.35, inner - 0.02, lift + 0.05, d * 0.7)
    s.prism("stone.counter", 0, 0.04, d / 2, w, 0.08, d, radii if p["niche"] else (0, 0, 0, 0))
    for a, b in ((lift, low - 0.002), (high + 0.002, top)):
        s.prism("joinery.light", x, (a + b) / 2, d / 2 - 0.004, inner, b - a, d - 0.008, radii)
        for i in range(1, p["columns"]):
            at = x - inner / 2 + inner * i / p["columns"]
            s.box("joinery.deep", at, (a + b) / 2, d - 0.0045, 0.004, b - a - 0.004, 0.003)
    s.prism("stone.counter", x, (low + high) / 2, d / 2, inner, high - low, d, radii)
    if p["niche"]:
        n, c = p["niche"], e * (w - p["niche"]) / 2
        with s.feature("niche"):
            s.box("stone.counter", c, (low + high) / 2, d * 0.42, n, high - low, d * 0.84, 0.004)
            s.box("mirror", c, (0.08 + top) / 2, 0.012, n, top - 0.08, 0.02)
        # One glass behind the shelf, not one above and one below it: only one mirror is live at a time.
        looking_glass(s, c, (0.09 + top) / 2, 0.026, n - 0.01, top - 0.11)


@archetype(
    "low_cabinet",
    "Joinery",
    "fixture",
    styles=dict(drawers={}, doors=dict(rows=1), fluted=dict(rows=1, columns=1)),
    params=dict(
        width=num(0.5, 0.25, 4),
        depth=num(0.4, 0.2, 0.7),
        height=num(0.5, 0.2, 1.3),
        columns=whole(1, 1, 6),
        rows=whole(2, 1, 5),
        open_rows=whole(0, 0, 4, "Rows from the top that are open bays without a front. A box with square corners only."),
        lift=num(0.05, 0, 0.3, "Recess under the box."),
        **ROUNDED,
    ),
    slots=dict(body="joinery.dark", fronts="joinery.light", recess="joinery.deep"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    supports=lambda p: {"top": (0, p["height"], 0)},
    landing=lambda p: (p["height"],) if p["height"] < 1.2 else (),
)
def low_cabinet(s, p):
    """Bedside table, sideboard or media bench: a box round flush drawers, doors or a ribbed front."""
    w, d, h, lift = p["width"], p["depth"], p["height"], p["lift"]
    if lift:
        s.box("joinery.deep", 0, lift / 2, -0.01, w - 0.06, lift, d - 0.05)
    if p["style"] == "fluted":
        s.box("joinery.dark", 0, (lift + h) / 2, -0.008, w, h - lift, d - 0.016, 0.002)
        s.box("joinery.dark", 0, h - 0.01, 0, w, 0.02, d, 0.002)
        flutes(s, "joinery.light", 0, (lift + h - 0.02) / 2, d / 2 - 0.0165, w - 0.004, h - lift - 0.022)
        return
    if p["open_rows"]:
        return open_cabinet(s, p)
    left, right = (corners(p, w, d) if p["rounded"] != "none" else (0, 0))[:2]
    if left or right:
        s.prism("joinery.dark", 0, (lift + h) / 2, -0.006, w, h - lift, d - 0.012, (left, right, 0, 0), 14)
    else:
        s.box("joinery.dark", 0, (lift + h) / 2, -0.006, w, h - lift, d - 0.012, 0.003)
    # The fronts stop where the corner begins to turn.
    a, b = (w - left - right - 0.036) / p["columns"], (h - lift - 0.036) / p["rows"]
    for i in range(p["columns"]) if a > 0.05 else ():
        for j in range(p["rows"]):
            s.box("joinery.light", (i + 0.5) * a - w / 2 + left + 0.018, lift + 0.018 + (j + 0.5) * b, d / 2 - 0.008,
                  a - 0.005, b - (0.018 if p["rows"] > 1 else 0.005), 0.016, 0.002)  # fmt: skip


def open_cabinet(s, p):
    """A box of boards: open bays above, closed rows below."""
    w, d, h, lift, t = p["width"], p["depth"], p["height"], p["lift"], 0.018
    rows, free = p["rows"], min(p["open_rows"], p["rows"])
    a, b = (w - 2 * t) / p["columns"], (h - lift - 2 * t) / rows
    bay = lift + t + (rows - free) * b  # upper face of what is closed
    s.box("joinery.dark", 0, h - t / 2, 0, w, t, d, 0.002)
    if free < rows:
        s.box("joinery.dark", 0, (lift + bay) / 2, -0.006, w, bay - lift, d - 0.012, 0.002)
    else:
        s.box("joinery.dark", 0, lift + t / 2, 0, w, t, d, 0.002)
    s.box("joinery.deep", 0, (bay + h - t) / 2, -d / 2 + 0.005, w - 2 * t, h - t - bay, 0.01)
    for i in range(p["columns"] + 1):
        x = (t - w) / 2 + i * (w - t) / p["columns"]
        s.box("joinery.dark", x, (bay + h - t) / 2, 0, t, h - t - bay, d, 0.001)
    for j in range(1, free):
        s.box("joinery.dark", 0, bay + j * b, -0.004, w - 2 * t, t, d - 0.012, 0.001)
    for i in range(p["columns"]):
        for j in range(rows - free):
            s.box("joinery.light", (i + 0.5) * a - w / 2 + t, lift + t + (j + 0.5) * b - 0.004, d / 2 - 0.008, a - 0.005, b - 0.014, 0.016, 0.002)


@archetype(
    "wall_cabinet",
    "Joinery",
    "fixture",
    styles=dict(doors={}, cubes=dict(columns=2, rows=2), shelf=dict(height=0.03)),
    params=dict(
        width=num(0.8, 0.2, 5),
        height=num(0.6, 0.02, 2.6),
        depth=num(0.3, 0.1, 0.7),
        bottom=num(1.5, 0.3, 2.6, "Underside above the floor."),
        columns=whole(2, 1, 8),
        rows=whole(1, 1, 5),
        **ROUNDED,
    ),
    slots=dict(body="joinery.white", fronts="joinery.light", back="joinery.white"),
    nominal=lambda p: (p["width"], p["depth"], 0, p["depth"] / 2),
    supports=lambda p: {"top": (0, p["bottom"] + p["height"], p["depth"] / 2),
                        "inside": (0, p["bottom"] + 0.018, p["depth"] / 2)},
    collides=False,
)
def wall_cabinet(s, p):
    """Cupboards, open cubes or a single board fixed to a wall above the floor."""
    w, h, d, y = p["width"], p["height"], p["depth"], p["bottom"]
    left, right = (corners(p, w, d) if p["rounded"] != "none" else (0, 0))[:2]
    if p["style"] == "shelf":
        if left or right:
            s.prism("joinery.white", 0, y + h / 2, d / 2, w, h, d, (left, right, 0, 0), 14)
        else:
            s.box("joinery.white", 0, y + h / 2, d / 2, w, h, d, 0.003)
        return
    if p["style"] == "cubes":
        s.box("joinery.white", 0, y + h / 2, 0.006, w - 0.01, h - 0.01, 0.012)
        for e in (-1, 1):
            s.box("joinery.white", e * (w / 2 - 0.009), y + h / 2, d / 2, 0.018, h, d, 0.002)
            s.box("joinery.white", 0, y + h / 2 + e * (h / 2 - 0.009), d / 2, w - 0.036, 0.018, d, 0.002)
        for i in range(1, p["columns"]):
            s.box("joinery.white", w * (i / p["columns"] - 0.5), y + h / 2, d / 2, 0.016, h - 0.036, d - 0.01, 0.002)
        for j in range(1, p["rows"]):
            s.box("joinery.white", 0, y + h * j / p["rows"], d / 2, w - 0.036, 0.016, d - 0.012, 0.002)
        return
    if left or right:
        s.prism("joinery.white", 0, y + h / 2, d / 2 - 0.009, w, h, d - 0.018, (left, right, 0, 0), 14)
    else:
        s.box("joinery.white", 0, y + h / 2, d / 2 - 0.009, w, h, d - 0.018, 0.002)
    a, b = (w - left - right) / p["columns"], h / p["rows"]
    for i in range(p["columns"]) if a > 0.05 else ():
        for j in range(p["rows"]):
            s.box("joinery.light", (i + 0.5) * a - w / 2 + left, y + (j + 0.5) * b, d - 0.009, a - 0.004, b - 0.004, 0.018, 0.002)


@archetype(
    "display_cabinet",
    "Joinery",
    "fixture",
    params=dict(
        width=num(0.8, 0.4, 2.4),
        height=num(2.5, 1, 3),
        depth=num(0.36, 0.2, 0.6),
        base=num(0.5, 0, 1, "Height of a closed or open base in another finish."),
        doors=whole(2, 1, 4),
        shelves=whole(4, 1, 8),
        lit=flag(True, "Thin lights under the boards."),
        glow=num(0.06, 0.005, 1, "Strength of each light for each metre."),
    ),
    slots=dict(frame="metal.black", back="panel.black", base="joinery.white"),
    nominal=lambda p: (p["width"], p["depth"], 0, p["depth"] / 2),
    supports=lambda p: {f"shelf_{i + 1}": (0, y + 0.007, p["depth"] / 2 - 0.01) for i, y in enumerate(_levels(p))},
)
def display_cabinet(s, p):
    """Glazed case with thin frames and boards on a plain base."""
    w, h, d, foot = p["width"], p["height"], p["depth"], p["base"]
    if foot:
        s.box("joinery.white", 0, foot / 2, d / 2, w, foot, d, 0.003)
    mid, tall = (foot + h) / 2, h - foot
    s.box("panel.black", 0, mid, 0.008, w - 0.02, tall - 0.02, 0.014)
    for e in (-1, 1):
        s.box("metal.black", e * (w / 2 - 0.011), mid, d / 2 - 0.012, 0.022, tall, d - 0.024, 0.002)
        s.box("metal.black", 0, mid + e * (tall / 2 - 0.011), d / 2 - 0.012, w - 0.044, 0.022, d - 0.024, 0.002)
    for y in _levels(p)[1:]:
        s.box("metal.black", 0, y, d / 2 - 0.02, w - 0.046, 0.014, d - 0.06, 0.002)
        if p["lit"]:
            s.box("light", 0, y - 0.01, d / 2 - 0.05, w - 0.08, 0.005, 0.008)
            s.glow((-w / 2 + 0.05, y - 0.016, d / 2 - 0.05), (w / 2 - 0.05, y - 0.016, d / 2 - 0.05), 0.6, p["glow"] * w)
    a = w / p["doors"]
    for i in range(p["doors"]):
        x = (i + 0.5) * a - w / 2
        s.box("glass", x, mid, d - 0.012, a - 0.03, tall - 0.03, 0.005)
        for e in (-1, 1):
            s.box("metal.black", x + e * (a / 2 - 0.013), mid, d - 0.011, 0.022, tall - 0.006, 0.02, 0.002)
            s.box("metal.black", x, mid + e * (tall / 2 - 0.014), d - 0.011, a - 0.048, 0.022, 0.02, 0.002)


def _levels(p):
    n = p["shelves"]
    low, high = p["base"] + 0.022, p["height"] - 0.03
    return [low + (high - low) * i / n for i in range(n)]


@archetype(
    "ceiling_panel",
    "Joinery",
    "fixture",
    params=dict(
        width=num(2, 0.3, 8),
        depth=num(1.5, 0.3, 8),
        drop=num(0.12, 0.01, 0.8, "Thickness below the ceiling."),
        corner=num(0, 0, 1.5, "Radius of one front corner."),
        corner_side=side("left", "End with the round corner."),
    ),
    slots=dict(body="joinery.deep"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    handed=dict(corner=lambda p: sign(p["corner_side"]) if p["corner"] else 0),
    ceiling=True,
    collides=False,
)
def ceiling_panel(s, p):
    """A lowered soffit in its own finish, with an optional round corner."""
    kx, kz = stretch(s)
    w, d, r = p["width"] * kx, p["depth"] * kz, p["corner"]
    r = min(r, 0.95 * w, 0.95 * d)
    left = p["corner_side"] == "left"
    with s.frame(scale=(1 / kx, 1, 1 / kz)):
        s.prism("joinery.deep", 0, -p["drop"] / 2, 0, w, p["drop"], d, (r * left, r * (not left), 0, 0))
        if r:
            e = -1 if left else 1
            with s.feature("corner"):
                # A hairline shadow gap marks the round end, and gives the gate a place to look.
                s.disc("joinery.deep", e * (w / 2 - r * 0.6), -p["drop"] - 0.001, d / 2 - r * 0.6, 0.01, 0.002, 12)
