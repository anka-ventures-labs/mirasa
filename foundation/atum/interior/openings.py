"""Doors, glazing, rails and curtains.

An opening is drawn in its wall's frame: +X follows increasing centres along the wall and
Y starts at the finished floor. ``hinge``, ``active`` and ``stack`` are signed along that
axis, -1 for the low end and +1 for the high end, so no side depends on where one stands.
"""

from math import pi

import numpy as np

from .registry import archetype, flag, num, pick, whole
from .shell import pelmet

END = [-1, 1]


def lever(s, x, z, smart):
    for side in (-1, 1):
        s.box(
            "panel.black" if smart else "metal.steel",
            x,
            1,
            z + 0.035 * side,
            0.069,
            0.32 if smart else 0.073,
            0.023,
            0.01,
        )
        s.rod("metal.chrome", [x, 1, z], [x, 1, z + side * 0.097], 0.018)
        s.box(
            "metal.chrome", x + 0.06, 1, z + side * 0.09, 0.15, 0.029, 0.025, 0.011, 2
        )
        if smart:
            for j in range(3):
                s.box(
                    "display", x, 1.06 + 0.02 * j, z + side * 0.048, 0.028, 0.003, 0.001
                )


def head(s, p):
    """The wall left over an opening."""
    top, h = p["height"], p["ceiling"]
    if h - top > 0.002:
        s.box("wall.paint", 0, (h + top) / 2, 0, p["width"], h - top, p["wall"])


@archetype(
    "door",
    "Openings",
    "opening",
    styles=dict(flush={}, glazed={}, entry_smart={}),
    params=dict(
        height=num(2.22, 1.9, 3.2, "Clear height under the frame head."),
        hinge=dict(enum=END, default=-1, description="Hinged end along the wall."),
        swing_dir=dict(
            enum=END, default=1, description="Way it opens along the other axis."
        ),
        film=num(0, 0, 3, "Glazed only: height of a frosted film from the foot."),
        folds_back=flag(False, "The leaf opens right round and rests flat against the wall, as doors in rows of flats often do."),
        lines=flag(True, "Two fine lines across a flush leaf."),
        shut=flag(False, "An inner door that should be found shut. It is drawn open all the same, see `rests` in the README. A door to the outside is drawn shut."),
        side_leaf=num(0, 0, 0.7, "Width of a narrow fixed leaf with one tall pane, at the end away from the hinge. 0 for none."),
        threshold=num(0, 0, 0.04, "Height of a stone sill across the foot of the opening, as at bathrooms. 0 for none."),
    ),
    slots=dict(
        film="sheer",
        leaf="joinery.dark",
        line="joinery.deep",
        frame="metal.black",
        plate="metal.steel",
        smart_plate="panel.black",
        lever="metal.chrome",
        wall="wall.paint",
        side_glass="glass",
        threshold="stone.counter",
    ),
    handed=dict(hinge=lambda p: p["hinge"]),
)
def door(s, p):
    """Swing door with frame, leaf, lever and a leaf collider that follows it."""
    head(s, p)
    if p["threshold"]:
        s.box("stone.counter", 0, p["threshold"] / 2 - 0.01, 0, p["width"] - 0.052, p["threshold"] + 0.02, p["wall"] + 0.03, 0.002)
    if p["side_leaf"]:
        # The moving leaf keeps its own frame in the rest of the opening.
        side, narrow = p["hinge"], min(p["side_leaf"], p["width"] - 0.6)
        with s.frame(-side * (p["width"] - narrow) / 2, 0, 0):
            side_panel(s, p, narrow)
        with s.frame(side * narrow / 2, 0, 0):
            swing_leaf(s, dict(p, width=p["width"] - narrow))
        return
    swing_leaf(s, p)


def side_panel(s, p, w):
    """The fixed half of an uneven double door: a frame round one tall pane."""
    top, dark = p["height"], "joinery.dark"
    for e in (-1, 1):
        s.box(dark, e * (w / 2 - 0.045), top / 2, 0, 0.09, top, 0.05, 0.004)
    for y, h in ((0.09, 0.18), (top - 0.06, 0.12)):
        s.box(dark, 0, y, 0, w - 0.18, h, 0.05, 0.004)
    s.box("glass", 0, (top + 0.06) / 2, 0, w - 0.18, top - 0.3, 0.012)
    s.solid(0, 0, w, 0.06, "jamb")


def swing_leaf(s, p):
    """The frame, the leaf and its collider."""
    w, top, entry = p["width"], p["height"], p["entry"]
    glazed = p["style"] == "glazed"
    material = "metal.black" if glazed else "joinery.dark"
    for side in (-1, 1):
        s.solid(side * w / 2, 0, 0.052, 0.18, "jamb")
    for i in (0, 1):
        for side in (-1, 1):
            s.box(
                material,
                side * (w / 2 + 0.038 * i),
                top / 2 + 0.01,
                0,
                0.052,
                top + 0.02,
                0.18 - i * 0.033,
                0.004,
            )
        s.box(
            material,
            0,
            top + i * 0.04,
            0,
            w + 0.12,
            0.052,
            0.18 - i * 0.033,
            0.004,
        )
    side = p["hinge"]
    # +X follows increasing centres, so the normal of an X wall points the other way.
    swing = p["swing_dir"] * (-1 if p["axis"] == "x" else 1)
    leaf, tall, middle = w - 0.061, top - 0.04, top / 2 - 0.01
    # A leaf that turns right round hangs on the face of the wall, or it would come to rest inside it.
    back = p["folds_back"] and not entry
    angle = side * swing * (pi if back else pi / 2)
    face = swing * (p["wall"] / 2 + 0.035) if back else 0
    name = s.interaction(
        "door",
        (0, middle, 0),
        pivot=s.world_point(side * leaf / 2, 0, face),
        angle=angle if entry else -angle,
        entry=entry,
        **({"rests": "shut"} if p["shut"] and not entry else {}),
    )
    with s.frame(side * leaf / 2, 0, face, 0 if entry else angle, name=name), s.frame(0, 0, -face):
        x = -side * leaf / 2
        if glazed:
            s.box("glass", x, middle, 0, leaf, tall, 0.009)
            if p["film"]:
                high = min(p["film"], top - 0.1)
                s.box("sheer", x, 0.05 + high / 2, 0, leaf - 0.08, high, 0.013)
            for e in (-1, 1):
                s.box(
                    "metal.black",
                    x + e * (leaf / 2 - 0.02),
                    middle,
                    0,
                    0.04,
                    tall,
                    0.047,
                )
                s.box(
                    "metal.black",
                    x,
                    middle + e * (tall / 2 - 0.02),
                    0,
                    leaf,
                    0.04,
                    0.047,
                )
        else:
            s.box(material, x, middle, 0, leaf, tall, 0.043, 0.006)
            for h in (0.24, top - 0.36) if p["lines"] else ():
                s.box("joinery.deep", x, h, 0, leaf, 0.006, 0.045)
        with s.frame(-side * (leaf - 0.095), 0, 0, 0 if side > 0 else pi):
            lever(s, 0, 0, p["style"] == "entry_smart")
        s.solid(x, 0, leaf, 0.055, "door")
        s.spec["interactions"][-1].update(
            block=s.spec["colliders"][-1]["id"],
            handle=s.world_point(x * 1.8, 1.04, 0),
        )


def frame_bars(s, p, h):
    """The three-track outer frame that sliders and windows share."""
    w, top = p["width"], p["height"]
    for j in range(3):
        for y in (h, top):
            s.box("metal.black", 0, y, j * 0.038 - 0.04, w, 0.055, 0.033, 0.004)
    for i in (-1, 1):
        s.box(
            "metal.black",
            i * (w / 2 - 0.028),
            (top + h) / 2,
            0,
            0.065,
            top - h,
            0.115,
            0.005,
        )


@archetype(
    "slider",
    "Openings",
    "opening",
    styles=dict(balcony_2panel={}, balcony_3panel={}, balcony_4panel={}),
    params=dict(
        height=num(2.42, 1.9, 3.2),
        active=dict(enum=END, default=1, description="End left open when parked."),
    ),
    slots=dict(frame="metal.black", wall="wall.paint"),
    handed=dict(active=lambda p: p["active"]),
)
def slider(s, p):
    """Balcony door of two, three or four panels. The moving panel rests behind a fixed one."""
    head(s, p)
    w, top = p["width"], p["height"]
    frame_bars(s, p, 0)
    if p["style"] != "balcony_2panel":
        return more_panels(s, p, int(p["style"][8]))
    with s.frame(scale=(p["active"], 1, 1)):
        shift = w * 0.5 - 0.08
        slide = s.interaction(
            "slider",
            (0.08, 1.2, 0),
            delta=(
                np.array(s.world_point(shift, 0, 0)) - s.world_point(0, 0, 0)
            ).tolist(),
            width=w / 2,
        )
        for j in range(2):
            with s.frame(
                -w * 0.25 + 0.08 * j,
                top / 2,
                0.06 * j - 0.03,
                name=slide if j else None,
            ):
                s.box("glass", 0, 0, 0, w * 0.5, top - 0.06, 0.007)
                for e in (-1, 1):
                    s.box(
                        "metal.black",
                        e * (w * 0.25 - 0.03),
                        0,
                        0,
                        0.056,
                        top - 0.03,
                        0.041,
                        0.005,
                    )
                s.box(
                    "metal.black",
                    w * 0.25 - 0.06,
                    -0.12,
                    0.045,
                    0.02,
                    0.24,
                    0.028,
                    0.008,
                )
        s.solid(-w * 0.25, 0, w / 2 + 0.15, 0.12, "fixed glass")


def more_panels(s, p, count):
    """All panes but one are fixed. Of four, the one beside the middle, on the active side, slides over its
    neighbour. Of three, the last one on the active side does."""
    w, top = p["width"] / count, p["height"]
    still, moves = ((-1.5, -0.5, 1.5), 0.5) if count == 4 else ((-1, 0), 1)

    def pane(x, z, pull=0):
        with s.frame(x, top / 2, z):
            s.box("glass", 0, 0, 0, w, top - 0.06, 0.007)
            for e in (-1, 1):
                s.box("metal.black", e * (w / 2 - 0.03), 0, 0, 0.056, top - 0.03, 0.041, 0.005)
            if pull:
                s.box("metal.black", w / 2 - 0.06, -0.12, 0.045, 0.02, 0.24, 0.028, 0.008)

    with s.frame(scale=(p["active"], 1, 1)):
        for i in still:
            pane(i * w, -0.03)
        slide = s.interaction(
            "slider", (0.08, 1.2, 0),
            delta=(np.array(s.world_point(w - 0.08, 0, 0)) - s.world_point(0, 0, 0)).tolist(),
            width=w,
        )
        with s.frame(name=slide):
            pane((moves - 1) * w + 0.08, 0.03, 1)
        s.solid((moves - 1.5) * w, 0, 2 * w + 0.12, 0.12, "fixed glass")
        if count == 4:
            s.solid(1.5 * w, 0, w, 0.12, "fixed glass")


@archetype(
    "window",
    "Openings",
    "opening",
    styles=dict(slide_sill={}, fixed={}, sash_over_fixed={}),
    params=dict(
        height=num(2.42, 1, 3.2, "Head above the floor."),
        sill=num(0.64, 0, 2),
        pelmet=flag(True),
        active=dict(enum=[-1, 0, 1], default=1, description="End with the moving sash. 0 for sash_over_fixed in one single column."),
        split=num(0.38, 0.15, 0.6, "sash_over_fixed: width of the column with the sash."),
        transom=num(0.5, 0.25, 0.8, "sash_over_fixed: height of the bar under the sash, as a share."),
        wires=flag(False, "sash_over_fixed: thin safety wires behind the sash."),
        across=flag(False, "sash_over_fixed: the bar, and the wires if there are any, run on over the fixed pane beside the sash."),
        frosted=flag(False, "Obscured glass, as in a bathroom. It glows by day, lets daylight in and goes dark at night."),
    ),
    slots=dict(frame="metal.black", pelmet="joinery.trim", wall="wall.paint", frost="frosted"),
    handed=dict(active=lambda p: 0 if p["style"] == "fixed" else p["active"]),
)
def window(s, p):
    """Window over a sill: fixed, with a sliding sash, or with a top-hung sash over a fixed pane."""
    head(s, p)
    w, top, h = p["width"], p["height"], p["sill"]
    if h:
        s.box("wall.paint", 0, h / 2, 0, w, h, p["wall"])
    frame_bars(s, p, h)
    middle = (top + h) / 2
    if p["frosted"]:
        # Two panes this close fight for the same pixels from across a room, so a fixed one is frosted through.
        fixed = p["style"] == "fixed"
        s.box("frosted", 0, middle, 0 if fixed else -p["inward"] * 0.03, w - 0.06, top - 0.01 - h, 0.009 if fixed else 0.004)
    if p["style"] == "fixed" and p["frosted"]:
        pass
    elif p["style"] == "fixed":
        s.box("glass", 0, middle, 0, w - 0.06, top - 0.01 - h, 0.009)
    elif p["style"] == "sash_over_fixed":
        sash_window(s, p, w, h, top)
    else:
        with s.frame(scale=(p["active"], 1, 1)):
            span = w * 0.5 - 0.18
            s.box("glass", -span / 2, middle, 0, w - span, top - 0.01 - h, 0.009)
            name = s.interaction(
                "window",
                (0.18, h + 0.86, 0.035),
                delta=(
                    np.array(s.world_point(-span + 0.06, 0, 0))
                    - s.world_point(0, 0, 0)
                ).tolist(),
            )
            with s.frame(name=name):
                s.box(
                    "glass",
                    w / 2 - span / 2,
                    middle,
                    0.034,
                    span,
                    top - 0.01 - h,
                    0.009,
                )
                with s.feature("active"):
                    for edge in (0.18, w / 2 - 0.03):
                        s.box(
                            "metal.black",
                            edge,
                            middle,
                            0.045,
                            0.033,
                            top - 0.02 - h,
                            0.035,
                        )
                s.box("metal.black", w * 0.25 + 0.09, h + 0.92, 0.045, span, 0.043, 0.035)
    if p["pelmet"]:
        pelmet(
            s,
            dict(
                y=top + 0.01, z=p["inward"] * 0.095, width=w, height=0.095, depth=0.12
            ),
        )
    s.solid(0, 0, w, 0.15, "window")


def sash_window(s, p, w, h, top):
    """One fixed pane, and beside it a column with a closed top-hung sash over a fixed pane."""
    s.box("glass", 0, (top + h) / 2, 0, w - 0.06, top - 0.01 - h, 0.009)
    narrow = not p["active"]
    wide = w - 0.05 if narrow else w * p["split"]
    e = p["active"]
    x = 0 if narrow else e * (w / 2 - wide / 2 - 0.01)
    bar = h + (top - h) * p["transom"]
    if not narrow:
        s.box("metal.black", x - e * wide / 2, (top + h) / 2, 0, 0.062, top - h, 0.075, 0.004)
    s.box("metal.black", x, bar, 0, wide, 0.062, 0.075, 0.004)
    # The sash stands proud of the frame on the room's side, with its handle at the foot.
    z, low, high = p["inward"] * 0.045, bar + 0.02, top - 0.02
    with s.feature("active"):
        for y in (low + 0.025, high - 0.025):
            s.box("metal.black", x, y, z, wide - 0.05, 0.055, 0.045, 0.004)
        for k in (-1, 1):
            s.box("metal.black", x + k * (wide / 2 - 0.05), (low + high) / 2, z, 0.055, high - low, 0.045, 0.004)
        s.box("metal.black", x, low + 0.03, z + p["inward"] * 0.035, 0.12, 0.014, 0.02, 0.004)
    spans = [(x - wide / 2, x + wide / 2, low)]
    if p["across"] and not narrow:
        a, b = sorted((x - e * wide / 2, -e * w / 2))
        s.box("metal.black", (a + b) / 2, bar, 0, b - a, 0.062, 0.075, 0.004)
        spans = [(x - wide / 2, x + wide / 2, h + 0.03), (a, b, h + 0.03)]
    for a, b, foot in spans if p["wires"] else ():
        n = max(2, round((b - a) / 0.075))
        for k in range(1, n):
            s.rod("metal.steel", [a + (b - a) * k / n, foot, -z], [a + (b - a) * k / n, high, -z], 0.0016, k=5)


@archetype(
    "louver",
    "Openings",
    "opening",
    styles=dict(blades={}, framed_bars=dict(kerb=0.2, posts=1)),
    params=dict(
        pitch=num(0.138, 0.05, 0.4, "Height from one blade to the next."),
        kerb=num(0, 0, 1.2, "Height of a tiled upstand under the blades."),
        posts=whole(0, 0, 6, "Thin uprights that divide the width evenly."),
    ),
    slots=dict(blade="metal.black", kerb="tile.floor"),
)
def louver(s, p):
    """Fixed ventilation blades: tilted, or flat bars in a frame with a view between them."""
    w, foot, top = p["width"], p["kerb"], p["ceiling"]
    if foot:
        s.box("tile.floor", 0, foot / 2, 0, w, foot, 0.12, 0.003)
    for i in range(p["posts"]):
        x = w * ((i + 1) / (p["posts"] + 1) - 0.5)
        s.box("metal.black", x, (foot + top) / 2, -0.035 * p["inward"], 0.022, top - foot, 0.022)
    if p["style"] == "blades":
        for y in np.arange(foot + 0.04, top, p["pitch"]):
            with s.frame(0, y, 0, pitch=-0.52):
                s.box("metal.black", 0, 0, 0, w, 0.023, 0.134)
    else:
        for e in END:
            s.box("metal.black", e * (w / 2 - 0.025), (foot + top) / 2, 0, 0.05, top - foot, 0.07)
        s.box("metal.black", 0, foot + 0.03, 0, w - 0.1, 0.06, 0.07)
        for y in np.arange(foot + 0.06 + p["pitch"] - 0.03, top, p["pitch"]):
            s.box("metal.black", 0, y, 0, w - 0.1, 0.05, 0.034, 0.004)
            # The ledge along each bar catches the light and draws its fine double line.
            s.box("metal.black", 0, y - 0.012, 0.021 * p["inward"], w - 0.1, 0.012, 0.012, 0.003)
    s.solid(0, 0, w, 0.1, "louver")


@archetype(
    "balcony_rail",
    "Openings",
    "opening",
    styles=dict(bars={}, glass={}),
    params=dict(
        height=num(1.27, 0.9, 1.6), baluster_pitch=num(0.11, 0.06, 0.12),
        handrail=num(0.032, 0.02, 0.08, "Height of the handrail's profile, as seen from the room."),
        baluster=num(0.013, 0.008, 0.03, "Width of an upright bar."),
        top_gap=num(0, 0, 0.3, "Height of an open band under the handrail, closed by a second bar."),
        foot_gap=num(0, 0, 0.2, "Height of an open band over the kerb, closed by a bottom bar."),
        wires=num(0, 0, 0.2, "Distance between thin safety wires from the rail to the ceiling. 0 for none."),
    ),
    slots=dict(kerb="tile.floor", rail="metal.black", wires="metal.steel", pane="glass"),
)
def balcony_rail(s, p):
    """Kerb, balusters or glass, and a handrail. One may lean out over it."""
    w, top, thick, kerb = p["width"], p["height"], p["baluster"], 0.169
    s.box("tile.floor", 0, 0.074, 0, w, 0.19, 0.10)
    s.box("metal.black", 0, top, 0, w, p["handrail"], 0.057, p["handrail"] * 0.25)
    # The balusters end in the handrail and the kerb, or in the bar that closes a band.
    head, foot = top - p["top_gap"], kerb + p["foot_gap"]
    for gap, y in ((p["top_gap"], head), (p["foot_gap"], foot)):
        if gap:
            s.box("metal.black", 0, y, 0, w, 0.018, 0.04, 0.004)
    foot -= 0 if p["foot_gap"] else 0.05
    count = round(w / p["baluster_pitch"]) + 1
    if p["style"] == "glass":
        # Clear panes of about a metre between slim posts.
        count = 0
        n = max(1, round(w / 1.05))
        for i, a in enumerate(np.linspace(-w / 2 + 0.02, w / 2 - 0.02, n + 1)):
            s.box("metal.black", a, (top + kerb) / 2 - 0.02, 0, 0.032, top - kerb + 0.02, 0.045, 0.004)
            if i:
                s.box("glass", a - (w - 0.04) / n / 2, (head + foot) / 2 + 0.02, 0, (w - 0.04) / n - 0.06, head - foot - 0.1, 0.012)
    for i, a in enumerate(np.linspace(-w / 2, w / 2, count)):
        s.box("metal.black", a, (head + foot) / 2, 0, thick, head - foot, 0.023)
        # A few of them are posts and cross the open bands.
        if i % 8 == 0 or i == count - 1:
            if p["top_gap"]:
                s.box("metal.black", a, (top + head) / 2, 0, thick * 2, top - head, 0.03)
            if p["foot_gap"]:
                s.box("metal.black", a, (foot + kerb - 0.05) / 2, 0, thick * 2, foot - kerb + 0.05, 0.03)
    if p["wires"]:
        n = max(1, round(w / p["wires"]))
        for a in (np.arange(n) + 0.5) * w / n - w / 2:
            s.rod("metal.steel", [a, top, 0], [a, p["ceiling"], 0], 0.0015, k=5)
    s.solid(0, 0, w, 0.1, "rail")
    # Local -Z times the inward side points out of the place.
    outward = np.round(-p["inward"] * s.T[:, 2]).astype(int) + 0
    s.spec["rails"].append(
        dict(
            at=[float(s.origin[0]), float(s.origin[2])],
            outward=[int(outward[0]), int(outward[2])],
            width=w,
        )
    )


@archetype("arch", "Openings", "opening", slots=dict(wall="wall.paint", casing="timber.frame"),
           params=dict(height=num(6, 1.9, 6, "Clear height. Full height by default."),
                       casing=num(0, 0, 0.2, "Width of a flat casing round the passage, as for a pocket door. 0 for none."),
                       passage=flag(True, "False where a counter or a sofa stands across it: seen through, not walked.")))
def arch(s, p):
    """An open passage, full height unless a head is given."""
    if p["height"] < p["ceiling"]:
        head(s, p)
    if p["casing"]:
        w, top, b = p["width"], min(p["height"], p["ceiling"]), p["casing"]
        deep = p["wall"] + 0.04
        for e in (-1, 1):
            s.box("timber.frame", e * (w / 2 - 0.009), top / 2, 0, 0.018, top, deep, 0.002)
            for f in (-1, 1):
                s.box("timber.frame", e * (w / 2 + b / 2 - 0.018), (top + b) / 2, f * (deep / 2 - 0.006), b, top + b, 0.014, 0.002)
        s.box("timber.frame", 0, top - 0.009, 0, w - 0.036, 0.018, deep, 0.002)
        for f in (-1, 1):
            s.box("timber.frame", 0, top + b / 2 - 0.009, f * (deep / 2 - 0.006), w - 0.036, b + 0.018, 0.014, 0.002)


@archetype(
    "landing",
    "Openings",
    "part",
    params=dict(
        width=num(4, 1.5, 12),
        depth=num(2.3, 1, 6),
        neighbours=whole(2, 0, 2, "Doors drawn on the far wall."),
    ),
    slots=dict(
        floor="tile.floor",
        wall="wall.paint",
        far_wall="joinery.light",
        door="joinery.dark",
        plate="metal.brass",
    ),
)
def landing(s, p):
    """A short illustrative corridor outside the entrance, beyond the walkable rooms."""
    w, d, h = p["width"], p["depth"], p["ceiling"]
    s.box("tile.floor", 0, -0.05, d / 2, w, 0.10, d)
    s.box("wall.paint", 0, h, d / 2, w, 0.1, d)
    s.box("joinery.light", 0, h / 2, d - 0.02, w, h, 0.1)
    s.box("joinery.dark", 0, 0.14, d - 0.09, w, 0.28, 0.03)
    for side in (-1, 1):
        s.box("wall.paint", side * w / 2, h / 2, d / 2, 0.1, h, d)
        if p["neighbours"] == 2 or (p["neighbours"] == 1 and side < 0):
            s.box("joinery.dark", side * 0.3 * w, 1.1, d - 0.1, 0.94, 2.2, 0.065)
            s.box("metal.brass", side * 0.235 * w, 1.1, d - 0.16, 0.14, 0.04, 0.06)
    s.box("light", 0, h - 0.08, 1.2, 1.5, 0.03, 0.11)
    s.glow((-0.75, h - 0.1, 1.2), (0.75, h - 0.1, 1.2), 4.5, 0.9)


# The cassette of a zebra blind hangs on the wall and hides the head of the frame.
CASSETTE = 0.09, 0.075


def zebra(s, p):
    """Blinds of two layers, each cloth and sheer in turn, that hang from one cassette for each panel."""
    high, deep = CASSETTE
    inward, top = p["inward"], p["height"] + high / 2
    low, foot = top - high, p["sill"] + 0.03
    a, b = (e * min(p["width"] / 2 + 0.03, reach) for e, reach in zip((-1, 1), p["reach"]))
    n = p["panels"]
    joints = [a + (b - a) * i / n for i in range(1, n)]
    if n == 2 and p.get("pane") == "sash_over_fixed" and p["active"]:
        joints = [p["active"] * p["width"] * (0.5 - p["split"])]
    ends = [a, *joints, b]
    z = inward * (p["wall"] / 2 + 0.001 + deep / 2)
    end = low - (low - foot) * p["drop"]
    cloth = p["pitch"] * (0.53 + 0.47 * p["overlap"])
    for i, (left, right) in enumerate(zip(ends, ends[1:])):
        x, wide = (left + right) / 2, right - left
        s.box("joinery.trim", x, top - high / 2, z, wide - 0.002, high, deep, 0.012, 2)
        s.box("joinery.trim", x, end + 0.014, z, wide - 0.03, 0.028, 0.014, 0.004)
        if low - end > 0.05:
            # The sheer hangs behind the stripes all the way down. No lamp lights it, so it glows with the day behind it.
            s.box("textile.voile", x, (low + end + 0.028) / 2, z - inward * 0.004, wide - 0.036, low - end - 0.028, 0.0012)
        y, closed = end + 0.028, p["overlap"] >= 1
        while y < low - 0.02:
            stripe = low - y if closed else min(cloth, low - y)
            s.box("textile.curtain", x, y + stripe / 2, z, wide - 0.036, stripe, 0.0024)
            y += max(stripe, p["pitch"])
        # Each blind has its chain at the end away from its neighbour.
        out = left + 0.012 if i < n / 2 else right - 0.012
        s.rod("joinery.white", [out, foot + 0.12, z], [out, low, z], 0.0018, k=5)
        s.box("joinery.white", out, foot + 0.1, z, 0.014, 0.05, 0.012, 0.003)


def held(v):
    """How wide a tied drape is at a height from 0 to 1, for a shader that lets it go."""
    above = 0.46 + 0.54 * np.clip((v - 0.42) / 0.58, 0, 1) ** 0.65
    t = np.clip((0.42 - v) / 0.26, 0, 1)
    return np.where(v > 0.42, above, 0.46 + 0.29 * t * t * (3 - 2 * t))


@archetype(
    "curtain",
    "Soft",
    "part",
    styles=dict(pleat_sheer={}, blackout={}, roller={}, zebra=dict(drop=1)),
    params=dict(
        stack=pick(
            "split",
            "split",
            "low",
            "high",
            note="Where the panels gather, along the wall axis.",
        ),
        drop=num(0.35, 0.02, 1, "Roller and zebra: share of the opening that is covered. At 0.02 only the foot of a raised blind shows."),
        overlap=num(0, 0, 1, "Zebra only: how far the two layers of stripes are shifted against each other. At 0 they leave clear bands, at 1 the cloth is closed."),
        pitch=num(0.145, 0.06, 0.3, "Zebra only: height from one stripe to the next."),
        panels=whole(1, 1, 4, "Zebra only: blinds side by side. Two in front of a sash_over_fixed window meet at its upright, others are equally wide."),
        drapes=flag(True, "Off: only the sheers draw, and the drapes stay gathered at the sides."),
        rail=num(0, 0, 6, "Height of the rail on the wall. At 0 the curtain hangs from the ceiling."),
        beyond=num(0.16, 0, 1.2, "How far the rail runs past the opening on each side. A gathered panel is 0.42 m wide, so from "
                                 "0.45 on it hangs beside the glass. It ends at the wall of the room."),
        tied=flag(False, "Open drapes are tied back to the side, 1.1 m above the floor."),
        parted=num(0, 0, 0.8, "Share of the opening that the sheers leave free when they are drawn, where the panels would meet."),
        detail=num(1, 0.4, 1, "Fineness of the folds. Unless given, a place with more than two curtained openings takes coarser ones."),
    ),
    slots=dict(curtain="textile.curtain", voile="textile.voile", cassette="joinery.trim", chain="joinery.white"),
    handed=dict(stack=lambda p: {"split": 0, "low": -1, "high": 1}[p["stack"]]),
)
def curtain(s, p):
    """Pleated panels that draw along a rail, a fixed roller blind, or a zebra blind of cloth and sheer stripes under a slim cassette."""
    w, h, inward = p["width"], p["ceiling"], p["inward"]
    if p["style"] == "zebra":
        return zebra(s, p)
    if p["style"] == "roller":
        length = (p["height"] - p["sill"]) * p["drop"]
        z = inward * 0.11
        s.rod(
            "metal.steel", [-w / 2, p["height"], z], [w / 2, p["height"], z], 0.022
        )
        s.box(
            "textile.curtain", 0, p["height"] - length / 2, z, w - 0.03, length, 0.002
        )
        s.box(
            "metal.steel", 0, p["height"] - length, z, w - 0.03, 0.024, 0.012, 0.004
        )
        return
    layers = (
        [("textile.curtain", 0.42, 0.226), ("sheer", 0.56, 0.131)]
        if p["style"] == "pleat_sheer"
        else [("textile.curtain", 0.56, 0.17)]
    )
    ends = {"split": (-1, 1), "low": (-1,), "high": (1,)}[p["stack"]]
    # Each pleated panel hangs from its own rail endpoint, in a node of its own.
    for side in ends:
        name = "Curtain" + str(len(s.spec["curtains"])) + "_"
        low, high = p["reach"]
        span = (low if side < 0 else high) if len(ends) == 2 else low + high
        s.copies[name] = [s.world_point(side * (low if side < 0 else high), 0, 0)]
        s.spec["curtains"].append(
            dict(
                name=name + "0",
                axis="z" if p["axis"] == "x" else "x",
                stretch=span / 0.56,
                side=side,
                inward=inward,
                span=span,
                height=h,
                weave=s.resolve("textile.curtain"),
                drapes=p["drapes"],
                parted=p["parted"],
                tied=p["tied"],
            )
        )
        kept = s.origin
        s.origin = np.zeros(3)
        with s.frame(name=name):
            for m, width, depth in layers:
                u, v = np.meshgrid(
                    np.linspace(0, 1, round(104 * p["detail"]) + 1), np.linspace(0, 1, round(33 * p["detail"]) + 1)
                )
                tie = np.exp(-(((v - 0.45) / 0.27) ** 2))
                xx = -side * u * width * (1 - 0.14 * tie + 0.18 * (1 - v) ** 3)
                if p["tied"] and m != "sheer":
                    xx = xx * held(v)
                zz = inward * (
                    depth
                    + (0.043 - 0.022 * tie)
                    * np.sin(40 * u + v * 0.95 + 0.44 * np.cos(13 * u))
                )
                sheet = np.stack(
                    [xx, 0.028 + v * (h - 0.05) + 0.011 * np.cos(30 * u), zz], axis=-1
                )
                s.patch(m, sheet)
                s.patch(m, sheet[:, ::-1])
        s.origin = kept
