"""Sleeping, storage, seating, tables and media. Fronts face local +Z."""

from math import cos, pi, sin

import numpy as np

from .registry import archetype, flag, num, pick, side, sign, whole

# ---------- sleeping ----------


@archetype(
    "bed",
    "Sleeping",
    "fixture",
    styles=dict(
        platform_dimple=dict(throw=True), upholstered_channel=dict(throw=False),
        panel_box=dict(headboard_top=0.95), floor_slats=dict(headboard_top=0.8),
        channel_box=dict(headboard_top=1.15), thin_frame={}, on_floor={},
    ),
    params=dict(
        headboard_top=num(1.241, 0.7, 1.8, "Upper edge of the headboard."),
        throw=flag(False, "A rolled fleece at the head end."),
        duvet=num(0, 0, 0.5, "How far a quilted cover hangs over the sides and the foot. 0 leaves the mattress bare. "
                             "It takes the finish of `throw`, and its turned back edge that of `topper`."),
        cover=pick("quilted", "quilted", "flat", note="A quilted cover, or a plain sheet of cloth."),
        runner=num(0, 0, 1, "Width of a cloth across the foot half of the bed. Without a `duvet` there is none."),
        runner_at=num(1.55, 0.9, 1.9, "Its middle, from the head of the bed."),
        channels=whole(12, 4, 16, "upholstered_channel: pads across the headboard."),
        rows=whole(1, 1, 3, "upholstered_channel: pads one above the other."),
        drawers=whole(2, 0, 3, "Light fronts along each side of the base."),
    ),
    slots=dict(
        base="joinery.deep",
        inlay="joinery.white",
        mattress="textile.mattress",
        topper="textile.sheet",
        headboard="textile.light",
        throw="textile.throw",
        runner="textile.runner",
        plinth="timber.frame",
        slat_a="accent.cool",
        slat_b="accent.warm",
        slat_c="accent.leaf",
    ),
    nominal=(1.90, 2.17, 0, 1.085),
    supports=lambda p: {"pillows": (0, {"floor_slats": 0.312, "panel_box": 0.562, "channel_box": 0.562, "thin_frame": 0.482, "on_floor": 0.2}.get(p["style"], 0.62), 0.36)},
)
def bed(s, p):
    """Bed with its head at local -Z: a platform, a white box, a thin metal frame, or a mattress on the floor with a headboard of boards or none."""
    s.interaction(
        "lie",
        (0, 0.64, 1.12),
        eye=s.world_point(0, 0.865, 0.46),
        target=s.world_point(0, 1.87, 1.65),
    )
    if p["duvet"]:
        top = {"floor_slats": 0.312, "panel_box": 0.562, "channel_box": 0.562, "thin_frame": 0.482, "on_floor": 0.2}.get(p["style"], 0.62)
        duvet(s, top, 0.92, 2.13, p["duvet"], p["cover"] == "quilted", p["runner"] and (p["runner_at"], p["runner"]))
    if p["style"] in ("panel_box", "channel_box", "floor_slats", "thin_frame", "on_floor"):
        return plain_bed(s, p)
    s.box("joinery.deep", 0, 0.196, 1.09, 1.856, 0.369, 2.153, 0.017)
    n = p["drawers"]
    for e in (-1, 1):
        for i in range(n):
            z = 1.071 + 1.384 * ((i + 0.5) / n - 0.5)
            s.box("joinery.white", e * 0.931, 0.161, z, 0.018, 0.289, 1.384 / n - 0.005, 0.004)
    s.box("textile.mattress", 0, 0.48, 1.122, 1.814, 0.233, 2.024, 0.066, 3)
    s.box("textile.sheet", 0, 0.601, 1.122, 1.818, 0.035, 2.033, 0.017, 3)
    for e in (-1, 1):
        for j in (-1, 1):
            with s.frame(0.816 * e, 0.501, 1.122 + j * 1.016, roll=-j * e * 0.528):
                s.box("textile.light", 0, 0, 0, 0.043, 0.244, 0.012, 0.005)
            with s.frame(0.907 * e, 0.501, 1.122 + j * 0.898, pitch=j * 0.48):
                s.box("textile.light", 0, 0, 0, 0.012, 0.24, 0.041, 0.005)
        s.tube(
            "textile.light", [[e * 0.891, 0.608, z] for z in [0.162, 2.087]], 0.006
        )
    tall = p["headboard_top"] - 0.007
    lift = tall - 1.234
    if p["style"] == "platform_dimple":
        # A framed headboard with rounded top corners, laid out flat and stood on end.
        with s.frame(0, 0.007 + tall / 2, 0.055, pitch=pi / 2):
            s.prism("joinery.deep", 0, 0, 0, 1.902, 0.123, tall, (0, 0, 0.13, 0.13))
        for e in (-1, 1):
            with s.frame(e * 0.453, 0.875 + lift, 0.13, pitch=pi / 2):
                outer = (0.02, 0.1) if e < 0 else (0.1, 0.02)
                s.prism("textile.light", 0, 0, 0, 0.898, 0.127, 0.677, (0.02, 0.02, *outer))
            u, v = np.meshgrid(
                np.linspace(-0.417, 0.417, 89), np.linspace(-0.291, 0.292, 49)
            )
            dz = 0.027 * np.cos(u * 3.7) * np.cos(v * 5.39)
            for t in (-0.174, 0.174):
                dz -= 0.042 * np.exp(-((u - t) ** 2 + v**2) * 484)
                # A button that lies flat in its dimple. Of a ball half would be buried, and its light dark.
                with s.frame(e * 0.453 + t, 0.875 + lift, 0.181, pitch=pi / 2):
                    s.disc("textile.light", 0, 0, 0, 0.0125, 0.012, 16)
            s.patch(
                "textile.light",
                np.stack([u + e * 0.453, v + 0.875 + lift, 0.199 + dz], axis=-1),
            )
    else:
        s.box("joinery.deep", 0, 0.007 + tall / 2, 0.055, 1.902, tall, 0.123, 0.059, 4)
        n, rows = p["channels"], p["rows"]
        for i in range(n):
            for j in range(rows):
                wide, high = 1.825 / n, 0.706 / rows
                s.box("textile.light", (i - (n - 1) / 2) * wide, 0.863 + lift + (j - (rows - 1) / 2) * high, 0.132,
                      wide + 0.001, high + 0.001 * (rows > 1), 0.147, 0.057 if n == 12 and rows == 1 else 0.03, 4 if n * rows < 13 else 2)
    if p["throw"]:
        fleece(s)


def plain_bed(s, p):
    """A flush box or nothing under the mattress, and one of three flat headboards."""
    top = p["headboard_top"]
    if p["style"] == "on_floor":
        # A mattress by itself.
        s.cushion_at("textile.sheet", 0, 0.1, 1.085, 1.88, 0.18, 2.15, 0.05, 0.012)
        return
    if p["style"] == "floor_slats":
        # Rounded boards of uneven height behind a mattress that lies on the floor.
        s.cushion_at("textile.sheet", 0, 0.165, 1.13, 1.82, 0.29, 2.05, 0.06, 0.012)
        s.box("joinery.deep", 0, 0.012, 1.13, 1.78, 0.022, 2.0, 0.008)
        n, rise = 11, (0.93, 0.8, 1.0, 0.74, 0.88)
        wide = 1.88 / n
        for i in range(n):
            high = top * rise[(i * 2) % 5]
            m = ("accent.warm", "accent.cool", "accent.leaf")[i % 3]
            with s.frame(-0.94 + wide * (i + 0.5), high / 2, 0.035, pitch=pi / 2):
                s.prism(m, 0, 0, 0, wide - 0.004, 0.045, high, (0, 0, 0.48 * (wide - 0.004), 0.48 * (wide - 0.004)))
        return
    if p["style"] == "thin_frame":
        # No headboard: it stands against joinery, or folds up into it.
        for e in (-1, 1):
            s.box("timber.frame", e * 0.925, 0.25, 1.085, 0.05, 0.07, 2.17, 0.006)
            s.box("timber.frame", 0, 0.25, 1.085 + e * 1.06, 1.8, 0.07, 0.05, 0.006)
            s.box("timber.frame", e * 0.8, 0.11, 2.0, 0.05, 0.22, 0.05, 0.004)
        s.box("joinery.deep", 0, 0.25, 1.085, 1.8, 0.03, 2.07)
        s.cushion_at("textile.sheet", 0, 0.38, 1.1, 1.8, 0.2, 2.04, 0.05, 0.014)
        return
    s.box("timber.frame", 0, 0.025, 1.1, 1.87, 0.05, 2.12, 0.002)
    s.box("joinery.white", 0, 0.225, 1.1, 1.88, 0.35, 2.13, 0.006)
    s.cushion_at("textile.sheet", 0, 0.46, 1.12, 1.82, 0.2, 2.03, 0.05, 0.014)
    if p["style"] == "panel_box":
        s.box("joinery.white", 0, top / 2, 0.02, 1.9, top, 0.04, 0.004)
        s.box("joinery.deep", 0, top - 0.17, 0.0405, 1.9, 0.004, 0.002)
        return
    n = 11
    s.box("textile.light", 0, top / 2, 0.02, 1.9, top - 0.02, 0.04, 0.01)
    for i in range(n):
        wide = 1.9 / n
        s.box("textile.light", -0.95 + wide * (i + 0.5), top / 2 + 0.16, 0.07, wide, top - 0.32, 0.1, 0.045, 2)


def duvet(s, top, half, foot, hang, quilted=True, runner=None):
    """A quilted cover that lies on the mattress, hangs over three edges and is turned back at the head.

    The cloth is laid out flat and each point is dropped over the nearest edge, so that the
    corners of the foot fall in one soft cone, as cloth does."""
    def lay(a, b, lift, full=1.0 if quilted else 0.0):
        over = np.stack([np.maximum(abs(a) - half, 0) * np.sign(a), np.maximum(b - foot, 0)], -1)
        far = np.linalg.norm(over, axis=-1)
        way = over / np.maximum(far, 1e-6)[..., None]
        bend = 0.07
        turn = np.clip(far / bend, 0, 1) * pi / 2
        out = bend * 0.64 * np.sin(turn) + 0.10 * np.maximum(far - bend, 0)
        out = out + 0.014 * np.sin(9 * a + 7 * b) * np.clip(far / 0.2, 0, 1)
        down = bend * 0.64 * (1 - np.cos(turn)) + 0.99 * np.maximum(far - bend, 0)
        # Stitched seams hold the filling down along two families of slanting lines.
        seams = [abs((k / 0.46 + 0.5) % 1 - 0.5) * 0.46 for k in (a + b, a - b)]
        puff = full * 0.024 * (1 - np.exp(-((np.minimum(*seams) / 0.06) ** 2)))
        puff = puff + 0.004 * np.sin(21 * a + 5 * np.sin(6 * b)) * np.sin(17 * b + 2)
        lift = lift + puff * (1 - 0.55 * np.clip(far / 0.12, 0, 1))
        flat = 1 - np.sin(turn)
        return np.stack([np.clip(a, -half, half) + way[..., 0] * (out + lift * (1 - flat)), top + lift * flat - down,
                         np.minimum(b, foot) + way[..., 1] * (out + lift * (1 - flat))], -1)

    reach = half + hang
    a, b = np.meshgrid(np.linspace(-reach, reach, 65), np.r_[np.linspace(0.8, foot, 34), np.linspace(foot, foot + hang, 11)[1:]])
    a, b = a[::-1], b[::-1]
    s.patch("textile.throw", lay(a, b, 0.024), uv=np.stack([a, b], -1))
    if runner:
        # It rests on the crests of the quilt and sinks at its two edges.
        at, wide = runner
        reach = half + max(0.16, hang * 0.9)
        a, b = np.meshgrid(np.linspace(-reach, reach, 65), np.linspace(-0.5, 0.5, 13))
        edge = 1 - np.clip((abs(b) - 0.42) / 0.08, 0, 1) ** 2
        rest = 0.034 + (0.024 if quilted else 0.004) * edge
        a, b, rest = a[::-1], b[::-1], rest[::-1]
        s.patch("textile.runner", lay(a, at + wide * b, rest, 0.12), uv=np.stack([a, wide * b], -1))
        reach = half + hang
    # The turned back edge starts with a roll and lies on top.
    a, b = np.meshgrid(np.linspace(-reach + 0.03, reach - 0.03, 65), np.linspace(1, 0, 11))
    roll = np.sin(np.clip(b / 0.25, 0, 1) * pi / 2) * 0.04
    s.patch("textile.sheet", lay(a, 0.72 + 0.4 * b, 0.014 + roll - 0.016 * np.clip((b - 0.85) / 0.15, 0, 1)), uv=np.stack([a, b * 0.4], -1))


def fleece(s):
    # Loosely rolled fleece with the tail of the fold lying flat. Girth varies slowly
    # and the wrinkles spiral around the roll as creased valleys: ripples shorter than
    # the cloth is thick read as corrugated sheet.
    for half, depth, rise, x, y, z, yaw, square in [
        (0.66, 0.2, 0.024, 0.08, 0.631, 0.5, 0, 14),
        (0.6, 0.125, 0.07, 0.02, 0.6785, 0.44, 0.05, 6),
    ]:
        with s.frame(x, y, z, yaw):
            u, t = np.meshgrid(np.linspace(-1, 1, 129), np.linspace(0, pi * 2, 65))
            a = np.sin(t)
            b = np.cos(t)
            r = np.maximum(1 - u**square, 0.0009) ** 0.5
            r = r * (
                1
                + 0.14 * np.sin(2.3 * u + 9 * depth)
                + 0.07 * np.cos(5.1 * u + 40 * rise)
            )
            for turns, pitch, deep in [
                (1, 4.6, 0.13),
                (2, -7.3, 0.08),
                (1, -11.9, 0.05),
            ]:
                r = r * (
                    1
                    - deep
                    * (1 - abs(np.sin(turns * t / 2 + pitch * u + 9 * depth))) ** 3
                )
            sheet = np.stack(
                [
                    half * u,
                    np.maximum(rise * r * np.sign(a) * abs(a) ** 0.8, -0.55 * rise),
                    depth * r * np.sign(b) * abs(b) ** 0.72
                    + 0.012 * np.sin(2.3 * u + 9 * depth),
                ],
                axis=-1,
            )
            s.patch(
                "textile.throw", sheet, uv=np.stack([half * u, 0.12 * t], axis=-1)
            )


# ---------- storage ----------

# The top of the base cabinet, two boards, and one level with the rail above the doors.
SHELVES = (0.796, 1.235, 1.69, 2.213)
# The open end bay in the wardrobe's own axes: middle and size, x then z.
BAY = (0.944, 0.3005), (0.3985, 0.595)


def bay_shelves(p):
    if p["shelf_return"] == "none":
        return ()
    given = tuple(sorted(p["shelves"]))
    levels = given + SHELVES[len(given):]
    return levels[:3] if p["shelf_top"] == "cupboard" else levels


@archetype(
    "wardrobe",
    "Storage",
    "fixture",
    styles=dict(
        hinged=dict(doors=3), hinged_short_pull=dict(doors=2), sliding=dict(doors=2),
        hinged_pairs=dict(doors=4),
    ),
    params=dict(
        doors=whole(3, 1, 6),
        uppers=whole(0, 0, 8, "Small doors above the rail. 0 repeats the doors below."),
        full_doors=flag(False, "Doors in one piece from the plinth to the top, without the rail."),
        pull_length=num(1.1, 0.1, 2, "hinged_pairs only: the two bars where a pair of doors meets."),
        shelf_return=pick(
            "quarter_round",
            "none",
            "quarter_round",
            "square",
            note="Shelf bay within the cabinet's depth, open to the front and to the end "
            "that faces an entrance. Its outer corner is round or square.",
        ),
        shelf_top=pick(
            "open",
            "open",
            "cupboard",
            note="What the bay has above its fourth level.",
        ),
        shelves=dict(
            type="array", items=dict(type="number", minimum=0.4, maximum=2.1), maxItems=3, default=[],
            description="Heights of the bay's first three boards, as drawn for a 2.8 m room. Left out, they are at 0.80, 1.24 and 1.69 m.",
        ),
        top=num(0, 0, 3, "How high it stands when it stops short of the ceiling. 0 fills the room's height."),
        shelf_base=pick(
            "cupboard",
            "cupboard",
            "open",
            note="Below its first board. An open bay has boards in the doors' finish down to the floor.",
        ),
    ),
    slots=dict(
        carcass="joinery.dark",
        doors="joinery.light",
        back="joinery.deep",
        pull="metal.black",
    ),
    nominal=(2.29, 0.612, 0, 0.306),
    tall=True,
    handed=dict(shelf=lambda p: 0 if p["shelf_return"] == "none" else 1),
    supports=lambda p: {
        f"shelf_{i + 1}": (BAY[0][0], y + 0.0145, BAY[0][1])
        for i, y in enumerate(bay_shelves(p))
    },
)
def wardrobe(s, p):
    """Full-height wardrobe, flush all along, with an optional shelf bay at one end."""
    n, shelf = p["doors"], p["shelf_return"]
    end = 1.1435 if shelf == "none" else BAY[0][0] - BAY[1][0] / 2
    s.box("joinery.dark", (end - 1.1435) / 2, 1.392, 0.283, end + 1.1435, 2.78, 0.566)
    # Every door lies inside a frame whose face is level with the doors.
    left, right = -1.087, end - (0.0565 if shelf == "none" else 0.036)
    for a, b in ((-1.1435, left), (right, end)):
        s.box("joinery.dark", (a + b) / 2, 1.392, 0.582, b - a, 2.78, 0.032, 0.003)
    span, mid = right - left, (left + right) / 2
    full = p["full_doors"]
    for a, b in ((0.002, 0.051), (2.731, 2.782)) if full else ((0.002, 0.051), (2.187, 2.239), (2.731, 2.782)):
        s.box("joinery.dark", mid, (a + b) / 2, 0.582, span, b - a, 0.032, 0.003)
    sliding = p["style"] == "sliding"
    for i in range(n):
        a, b = left + span * i / n + 0.003, left + span * (i + 1) / n - 0.003
        z = 0.581
        if sliding:
            # Alternate doors run on the front track and lap over their neighbours.
            z = 0.553 + 0.026 * (i % 2)
            if i % 2:
                a, b = a - 0.03, b + (0.03 if i < n - 1 else 0)
        s.box("joinery.light", (a + b) / 2, 1.391 if full else 1.119, z, b - a, 2.674 if full else 2.13, 0.035, 0.004)
        if sliding:
            x = a + 0.045 if i == 0 else b - 0.045
            s.box("metal.black", x, 1.138, z + 0.0175, 0.024, 0.15, 0.004, 0.0015)
        elif p["style"] == "hinged_pairs":
            # The last door of an odd number stands alone and opens like the first of a pair.
            x = a + 0.03 if i % 2 else b - 0.03
            s.box("metal.black", x, 1.15, 0.612, 0.014, p["pull_length"], 0.014, 0.003)
            for e in (-1, 1):
                s.box("metal.black", x, 1.15 + e * (p["pull_length"] / 2 - 0.03), 0.602, 0.012, 0.014, 0.016)
        elif p["style"] == "hinged_short_pull":
            s.box("metal.black", b - 0.0405, 1.138, 0.611, 0.014, 0.207, 0.032, 0.005)
        elif i or n == 1:
            # An edge pull stands on the join, on the door that opens there.
            s.box("metal.black", a + 0.011, 1.138, 0.605, 0.018, 0.516, 0.02, 0.003)
    m = p["uppers"] or n
    for i in range(0 if full else m):
        x = left + span * (i + 0.5) / m
        s.box("joinery.light", x, 2.485, 0.581, span / m - 0.006, 0.486, 0.035, 0.004)
    if shelf != "none":
        shelf_bay(s, p)


def shelf_bay(s, p):
    """Boards between the wall and the open corner, over a cupboard entered from the end."""
    (x, z), (w, d) = BAY
    r = 0.12 if p["shelf_return"] == "quarter_round" else 0
    edge = x + w / 2
    shelves = bay_shelves(p)
    s.box("joinery.deep", x, 1.787, 0.013, w, 1.985, 0.02)
    board = "joinery.light" if p["shelf_base"] == "open" else "joinery.dark"
    with s.feature("shelf"):
        for y in (*shelves[1:], 2.767):
            s.prism(board, x, y, z, w, 0.029, d, (0, r, 0, 0))
    if p["shelf_base"] == "open":
        s.box("joinery.deep", x, 0.42, 0.013, w, 0.76, 0.02)
        s.prism("joinery.dark", x, 0.03, z, w, 0.056, d, (0, r, 0, 0))
        for y in (0.4, *shelves[:1]):
            s.prism("joinery.light", x, y, z, w, 0.029, d, (0, r, 0, 0))
    closed = [] if p["shelf_base"] == "open" else [(0.002, shelves[0] + 0.0145)]
    if len(shelves) < len(SHELVES):
        closed.append((SHELVES[3] - 0.0145, 2.7525))
    for a, b in closed:
        # The door covers the end as far as the rounded corner and stands just proud of it.
        s.prism("joinery.dark", x - 0.0025, (a + b) / 2, z, w - 0.005, b - a, d, (0, r, 0, 0))
        front = z + d / 2 - max(r, 0.03) - 0.004
        top, foot = b - 0.032, max(a + 0.032, 0.05)
        s.box("joinery.light", edge - 0.009, (foot + top) / 2, (front + 0.02) / 2,
              0.018, top - foot, front - 0.02, 0.003)


@archetype(
    "console",
    "Storage",
    "fixture",
    styles=dict(moulded_doors={}, slat_arch={}),
    params=dict(
        doors=whole(2, 1, 4),
        frames=whole(4, 1, 4, "moulded_doors: mouldings one inside the other on each door. Four make steps, fewer lie apart on a flat front."),
        legs=pick("splayed", "splayed", "sabre", note="moulded_doors: four round legs, or an apron on legs that curve outward."),
    ),
    slots=dict(body="joinery.white", legs="metal.black", pulls="metal.brass"),
    nominal=(0.94, 0.4, 0, 0),
    supports=dict(top=(0, 0.887, 0)),
    landing=(0.887,),
    loose=True,
)
def console(s, p):
    """Entry cabinet with stepped mouldings and ring pulls, or a slab on a fan of bent slats."""
    if p["style"] == "slat_arch":
        s.box("joinery.white", 0, 0.875, 0, 0.94, 0.024, 0.392, 0.008, 2)
        s.box("metal.black", 0, 0.02, 0, 0.52, 0.04, 0.3, 0.01)
        for e in (-1, 1):
            for i in range(5):
                x = 0.1 + 0.075 * i
                path = [[e * (0.06 + 0.02 * i), 0.04, 0], [e * (0.05 + 0.03 * i), 0.3, 0], [e * x, 0.62, 0], [e * (x + 0.03), 0.863, 0]]
                s.beam("metal.black", bent(path), 0.01, 0.24, (0, 0, 1), k=8)
        return
    s.box("joinery.white", 0, 0.55, 0, 0.91, 0.62, 0.36, 0.008)
    s.box("joinery.white", 0, 0.87, 0, 0.94, 0.034, 0.392, 0.007)
    n = p["doors"]
    pitch = 0.442 * 2 / n
    stepped = p["frames"] == 4
    for j in range(n):
        x = (j - (n - 1) / 2) * pitch
        if not stepped:
            s.box("joinery.white", x, 0.55, 0.186, pitch - 0.004, 0.6, 0.016, 0.002)
            for inset in np.linspace(0.05, 0.12, p["frames"]) if p["frames"] > 1 else (0.06,):
                a, b = pitch / 2 - inset * 2 / n, 0.3 - 1.35 * inset
                for e in (-1, 1):
                    s.box("joinery.white", x + e * a, 0.55, 0.197, 0.017, 2 * b + 0.017, 0.012, 0.004, 2)
                    s.box("joinery.white", x, 0.55 + e * b, 0.197, 2 * a - 0.017, 0.017, 0.012, 0.004, 2)
        for i in range(4 if stepped else 0):
            for e in [-1, 1]:
                s.box(
                    "joinery.white",
                    x + e * (pitch / 2 - 0.01 - 0.036 * i * 2 / n),
                    0.55,
                    0.194 + i * 0.006,
                    0.019,
                    0.604 - 0.074 * i,
                    0.017,
                    0.006,
                )
                s.box(
                    "joinery.white",
                    x,
                    0.55 + e * (0.294 - 0.037 * i),
                    0.194 + i * 0.006,
                    pitch - 0.008 - 0.073 * i * 2 / n,
                    0.019,
                    0.017,
                    0.006,
                )
        out = 0.249 if stepped else 0.212
        for e in (-1, 1):
            s.ring("metal.brass", x + e * 0.026, 0.54, out, 0.035, 0.006, 2)
            s.ball("metal.brass", x + e * 0.026, 0.573, out - 0.01, 0.009, 0.009, 0.017)
    if p["legs"] == "sabre":
        s.box("metal.black", 0, 0.215, 0, 0.8, 0.056, 0.335, 0.004)
        for j in (-1, 1):
            for e in (-1, 1):
                t = np.linspace(0, 1, 9)
                path = np.stack([j * (0.385 + 0.045 * t**2.2), 0.242 * (1 - t), e * (0.138 + 0.02 * t**2.2)], -1)
                s.beam("metal.black", path, 0.034, 0.042, (1, 0, 0), k=8)
        return
    for j in (-1, 1):
        for e in (-1, 1):
            s.rod(
                "metal.black",
                [j * 0.412, 0, e * 0.156],
                [j * 0.38, 0.252, e * 0.14],
                0.017,
                0.032,
            )


@archetype(
    "shoe_cabinet",
    "Storage",
    "fixture",
    styles=dict(tilt_out={}, full_height=dict(height=2.4, tiers=5)),
    params=dict(
        width=num(0.9, 0.4, 2.4),
        height=num(1.1, 0.4, 2.8),
        depth=num(0.24, 0.16, 0.45),
        columns=whole(2, 1, 5),
        tiers=whole(3, 1, 6),
    ),
    slots=dict(body="joinery.dark", fronts="joinery.light", pulls="metal.black"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    supports=lambda p: {"top": (0, p["height"], 0)},
    landing=lambda p: (p["height"],) if p["height"] < 1.5 else (),
)
def shoe_cabinet(s, p):
    """Shallow entry cabinet with tilting fronts."""
    w, h, d = p["width"], p["height"], p["depth"]
    s.box("joinery.dark", 0, h / 2 + 0.03, -0.01, w, h - 0.06, d - 0.02, 0.004)
    s.box("metal.black", 0, 0.03, -0.02, w - 0.04, 0.06, d - 0.06)
    a, b = w / p["columns"], (h - 0.09) / p["tiers"]
    for i in range(p["columns"]):
        for j in range(p["tiers"]):
            x, y = (i + 0.5) * a - w / 2, 0.07 + (j + 0.5) * b
            s.box("joinery.light", x, y, d / 2 - 0.01, a - 0.005, b - 0.005, 0.02, 0.003)
            s.box(
                "metal.black", x, y + b / 2 - 0.022, d / 2 + 0.002, 0.12, 0.008, 0.012
            )


@archetype(
    "bookshelf",
    "Storage",
    "fixture",
    styles=dict(open_back={}, closed_base=dict(base_doors=True)),
    params=dict(
        width=num(0.9, 0.3, 3),
        height=num(1.9, 0.6, 2.8),
        depth=num(0.3, 0.18, 0.5),
        shelves=whole(5, 2, 9),
        base_doors=flag(False),
        lit=flag(False, "A thin light under each board, near the back."),
        glow=num(0.06, 0.005, 1, "Strength of each light for each metre."),
    ),
    slots=dict(body="joinery.dark", back="joinery.deep", doors="joinery.light",
               pulls="metal.black"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    supports=lambda p: {
        f"shelf_{i + 1}": (0, y + 0.011, 0.01) for i, y in enumerate(_boards(p)[:-1])
    },
)
def bookshelf(s, p):
    """Upright case with evenly spaced boards and optional doors below."""
    w, h, d = p["width"], p["height"], p["depth"]
    for e in (-1, 1):
        s.box("joinery.dark", e * (w / 2 - 0.011), h / 2, 0, 0.022, h, d, 0.002)
    for y in _boards(p):
        s.box("joinery.dark", 0, y, 0, w - 0.044, 0.022, d, 0.002)
        if p["lit"] and y > 0.3:
            s.box("light", 0, y - 0.014, -d / 2 + 0.04, w - 0.08, 0.005, 0.01)
            s.glow((-w / 2 + 0.05, y - 0.02, -d / 2 + 0.06), (w / 2 - 0.05, y - 0.02, -d / 2 + 0.06), 0.6, p["glow"] * w)
    s.box("joinery.deep", 0, h / 2, -d / 2 + 0.005, w - 0.044, h - 0.03, 0.008)
    if p["base_doors"]:
        low, top = _boards(p)[0], _boards(p)[1]
        for e in (-1, 1):
            s.box("joinery.light", e * w / 4, (low + top) / 2, d / 2 + 0.01,
                  w / 2 - 0.004, top - low, 0.019, 0.003)
            s.box("metal.black", e * 0.03, (low + top) / 2, d / 2 + 0.026, 0.01,
                  0.12, 0.014, 0.003)


def _boards(p):
    n, h = p["shelves"], p["height"]
    return [0.06 + (h - 0.071) * i / n for i in range(n + 1)]


@archetype(
    "storage_rack",
    "Storage",
    "fixture",
    params=dict(
        width=num(1.2, 0.4, 3),
        depth=num(0.4, 0.2, 0.8),
        height=num(2, 0.6, 2.8),
        shelves=whole(5, 2, 9),
    ),
    slots=dict(posts="metal.black", boards="joinery.white"),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    supports=lambda p: {f"shelf_{i + 1}": (0, y + 0.02, 0) for i, y in enumerate(_tiers(p))},
)
def storage_rack(s, p):
    """An open rack of slim angle posts and boards, for a store room."""
    w, d, h = p["width"], p["depth"], p["height"]
    for a in (-1, 1):
        for b in (-1, 1):
            s.box("metal.black", a * (w / 2 - 0.018), h / 2, b * (d / 2 - 0.002), 0.036, h, 0.004)
            s.box("metal.black", a * (w / 2 - 0.002), h / 2, b * (d / 2 - 0.018), 0.004, h, 0.036)
    for y in _tiers(p):
        s.box("joinery.white", 0, y + 0.01, 0, w - 0.01, 0.02, d - 0.01, 0.002)
        for b in (-1, 1):
            s.box("metal.black", 0, y - 0.015, b * (d / 2 - 0.006), w - 0.01, 0.034, 0.003)


def _tiers(p):
    return [0.12 + (p["height"] - 0.15) * i / (p["shelves"] - 1) for i in range(p["shelves"])]


# ---------- seating ----------


def seat(s, x, y, eye, target):
    s.interaction(
        "sit", (x, y, 0), eye=s.world_point(*eye), target=s.world_point(*target)
    )


def _seats(p):
    if p["style"] == "daybed_timber":
        return 2.18, 0.88
    width = p["seats"] * p["seat_width"] + 2 * p["arm"]
    return width, {"box_3seat": 0.92, "slim": 0.86}.get(p["style"], p["chaise_depth"])


@archetype(
    "sofa",
    "Seating",
    "fixture",
    styles=dict(
        daybed_timber=dict(seats=2), box_3seat={}, l_chaise=dict(seats=3), slim=dict(arm=0.08, seat_width=0.72)
    ),
    params=dict(
        seats=whole(3, 1, 5),
        seat_width=num(0.66, 0.5, 1.1),
        arm=num(0.16, 0.05, 0.35),
        chaise_side=side("right", "End with the long seat."),
        chaise_depth=num(1.56, 1.2, 2),
        feet=pick("rod", "rod", "block", note="Thin steel legs, or low blocks under the arms."),
    ),
    slots=dict(cover="textile.seat", shell="textile.light", frame="timber.frame", legs="metal.black"),
    nominal=lambda p: (*_seats(p), 0, 0),
    handed=dict(
        chaise=lambda p: sign(p["chaise_side"]) if p["style"] == "l_chaise" else 0
    ),
    supports=lambda p: {"seat": (0, 0.5, 0.1)}
    if p["style"] == "daybed_timber"
    else {"seat": (0, 0.455, 0.1 if p["style"] == "slim" else 0.08 - (_seats(p)[1] - 0.92) / 2)},
    loose=True,
)
def sofa(s, p):
    """Timber daybed, boxed sofa, sofa with a chaise, or a slim shell on splayed feet. One sit point per seat."""
    if p["style"] == "daybed_timber":
        return daybed(s, p)
    if p["style"] == "slim":
        return slim_sofa(s, p)
    n, pitch, arm = p["seats"], p["seat_width"], p["arm"]
    w, depth = _seats(p)
    back = -depth / 2
    # Everything but the chaise keeps the ordinary 0.92 m depth, from the back edge.
    middle = back + 0.46
    s.box("textile.seat", 0, 0.18, middle, w, 0.2, 0.88, 0.03, 2)
    s.box("textile.seat", 0, 0.43, back + 0.1, w, 0.62, 0.18, 0.05, 3)
    long = sign(p["chaise_side"]) if p["style"] == "l_chaise" else 0
    for e in (-1, 1):
        x = e * (w / 2 - arm / 2)
        if e == long:
            continue
        s.box("textile.seat", x, 0.34, middle, arm, 0.52, 0.9, 0.045, 3)
        for z in (back + 0.09, back + 0.83):
            if p["feet"] == "block":
                s.box("metal.black", x, 0.045, z, max(0.08, arm - 0.03), 0.09, 0.1, 0.004)
            else:
                s.rod("metal.black", [x, 0, z], [x, 0.09, z], 0.016)
    for i in range(n):
        x = (i - (n - 1) / 2) * pitch
        last = long and i == (n - 1 if long > 0 else 0)
        width = pitch + (arm if last else 0) - 0.012
        shift = long * arm / 2 if last else 0
        deep = depth - 0.2 if last else 0.7
        with s.feature("chaise" if last else None):
            if last:
                s.box(
                    "textile.seat",
                    x + shift,
                    0.18,
                    back + depth / 2,
                    width,
                    0.198,
                    depth - 0.02,
                    0.03,
                    2,
                )
                for z in (back + 0.09, back + depth - 0.09):
                    s.rod("metal.black", [x + shift, 0, z], [x + shift, 0.09, z], 0.016)
            with s.frame(x + shift, 0.365, back + 0.19 + deep / 2):
                s.cushion("textile.seat", width, 0.17, deep, 0.045, 0.014, i)
        with s.frame(x + shift, 0.62, back + 0.27, pitch=-0.17):
            s.cushion("textile.seat", width, 0.4, 0.17, 0.05, 0.02, 10 + i)
        at = middle + 0.1
        with s.frame(0, 0, at):
            seat(s, x + shift, 0.5, (x + shift, 1.16, 0), (x + shift, 1.2, 2))


def slim_sofa(s, p):
    """Loose cushions in a thin shell with narrow arms, often in two colours."""
    n, pitch, arm = p["seats"], p["seat_width"], p["arm"]
    w, d = _seats(p)
    m = "textile.light"
    s.box(m, 0, 0.215, 0.01, w - 0.02, 0.11, d - 0.06, 0.03, 3)
    with s.frame(0, 0.47, -d / 2 + 0.085, pitch=-0.12):
        s.box(m, 0, 0, 0, w - 0.01, 0.6, 0.075, 0.034, 3)
    for e in (-1, 1):
        with s.frame(e * (w / 2 - arm / 2), 0.37, 0.02, roll=-e * 0.05):
            s.box(m, 0, 0, 0, arm, 0.38, d - 0.1, min(0.034, arm * 0.45), 3)
        for z in (-1, 1):
            x = e * (w / 2 - 0.13)
            s.rod("metal.black", [x + e * 0.045, 0.004, z * (d / 2 - 0.07)], [x, 0.17, z * (d / 2 - 0.12)], 0.009, 0.014)
    for i in range(n):
        x = (i - (n - 1) / 2) * pitch
        with s.frame(x, 0.345, 0.055):
            s.cushion("textile.seat", pitch - 0.012, 0.16, d - 0.2, 0.05, 0.016, i)
        with s.frame(x, 0.575, -d / 2 + 0.215, pitch=-0.2):
            s.cushion("textile.seat", pitch - 0.02, 0.36, 0.14, 0.05, 0.024, 10 + i)
        with s.frame(0, 0, 0.1):
            seat(s, x, 0.5, (x, 1.14, 0), (x, 1.18, 2))


def daybed(s, p):
    # Raked legs, paddle arms and a boxed canvas mattress under a thinner seat pad and
    # one long back cushion.
    for e in (-1, 1):
        x = e * 1.035
        s.beam(
            "timber.frame",
            [[x, 0, 0.405], [x, 0.607, 0.3]],
            0.036,
            [0.047, 0.064],
            (0, 0, 1),
        )
        s.beam(
            "timber.frame",
            [[x, 0, -0.4], [x, 0.4, -0.385], [x, 0.62, -0.392], [x, 0.83, -0.44]],
            0.036,
            [0.047, 0.062, 0.058, 0.04],
            (0, 0, 1),
        )
        s.beam("timber.frame", [[x, 0.165, -0.385], [x, 0.165, 0.37]], 0.028, 0.05)
        arm = np.linspace(-1, 1, 28)
        s.beam(
            "timber.frame",
            [[x, 0.622 + 0.03 * a * a + 0.012 * a, a * 0.47 + 0.01] for a in arm],
            0.052 + 0.026 * (1 - arm**2) ** 0.6,
            0.029,
        )
    for y, z, depth, tall in [
        (0.212, 0.372, 0.03, 0.078),
        (0.212, -0.378, 0.03, 0.078),
        (0.8, -0.432, 0.03, 0.062),
        (0.52, -0.4, 0.024, 0.05),
    ]:
        s.beam("timber.frame", [[-1.035, y, z], [1.035, y, z]], depth, tall)
    s.box("timber.frame", 0, 0.243, 0, 2.04, 0.018, 0.74)
    with s.frame(0, 0.319, 0.004):
        s.cushion("textile.seat", 1.985, 0.134, 0.765, 0.04, 0.006, 3)
    with s.frame(0, 0.438, 0.012):
        s.cushion("textile.seat", 1.97, 0.105, 0.755, 0.046, 0.013, 5)
    with s.frame(0, 0.712, -0.292, pitch=-0.2):
        s.cushion("textile.seat", 1.96, 0.5, 0.125, 0.05, 0.016, 7)
    n = p["seats"]
    for i in range(n):
        x = (i - (n - 1) / 2) * 0.976 * 2 / n
        seat(s, x, 0.55, (x, 1.19, -0.03), (x, 1.27, 2))


@archetype(
    "chair",
    "Tables",
    "fixture",
    styles=dict(spindle={}, upholstered={}, shell={}, tub={}, wing={}, lounge={}, bucket={}),
    slots=dict(frame="joinery.white", cover="textile.light", tips="metal.brass", outside="textile.seat", metal="metal.black"),
    nominal=lambda p: dict(tub=(0.6, 0.58, 0, 0), wing=(0.56, 0.6, 0, 0), lounge=(0.76, 0.8, 0, 0), bucket=(0.5, 0.56, 0, 0)).get(p["style"], (0.47, 0.5, 0, 0)),
    loose=True,
)
def chair(s, p):
    """Dining chair with a spindle, padded, rounded shell or two-coloured wing back, a low quilted bucket, a low tub chair, or a high lounge chair on a star foot. The sitter faces local +Z."""
    # The model backs onto +Z, as it does around a table, so turn it to the front.
    with s.frame(yaw=pi):
        s.interaction(
            "sit",
            (0, 0.49, 0),
            eye=s.world_point(0, 1.15, 0.06),
            target=s.world_point(0, 0.92, -1),
        )
        dict(spindle=spindle_chair, upholstered=padded_chair, shell=shell_chair, tub=tub_chair,
             wing=wing_chair, lounge=lounge_chair, bucket=bucket_chair)[p["style"]](s)


def tub_chair(s):
    """A round seat in a low padded wrap that falls toward the front, on four slim legs."""
    m = "joinery.white"
    for a in (-1, 1):
        for b in (-1, 1):
            foot, knee = [a * 0.21, 0.09, b * 0.2], [a * 0.18, 0.36, b * 0.17]
            s.rod(m, foot, knee, 0.011, 0.016)
            s.rod("metal.brass", [a * 0.216, 0, b * 0.206], foot, 0.009, 0.0115)
    s.disc("textile.seat", 0, 0.34, 0, 0.255, 0.05, 40)
    s.ball("textile.light", 0, 0.42, -0.01, 0.255, 0.065, 0.255, 32)
    # The wrap is one closed skin swept round the back. Angle 0 is the middle of the back (+Z here).
    reach = 1.95
    t = np.linspace(-reach, reach, 45)
    share = np.clip((reach - abs(t)) / (reach - 0.9), 0, 1)
    rise = 0.13 + 0.25 * share * share * (3 - 2 * share)
    ribs = 0.006 * abs(np.sin(t * 11))
    inner, outer, foot = 0.225, 0.288, 0.35

    def ring(r, y):
        return np.stack([r * np.sin(t), y, r * np.cos(t)], -1)

    wrap = np.stack([ring(outer - 0.03, 0 * t + foot), ring(outer + ribs * 0.3, foot + 0.03 + 0 * t), ring(outer + ribs + 0.008, foot + rise * 0.55),
                     ring(outer + ribs + 0.012, foot + rise * 0.9), ring(outer - 0.004, foot + rise)])
    s.patch("textile.seat", wrap, uv=np.stack(np.broadcast_arrays(t[None] * outer, np.linspace(0, 0.4, 5)[:, None]), -1))
    lining = np.stack([ring(outer - 0.004, foot + rise), ring((inner + outer) / 2, foot + rise + 0.014), ring(inner + 0.006, foot + rise - 0.008),
                       ring(inner, foot + rise * 0.6), ring(inner, 0 * t + foot + 0.03)])
    s.patch("textile.light", lining, uv=np.stack(np.broadcast_arrays(t[None] * inner, np.linspace(0, 0.4, 5)[:, None]), -1))
    for k in (0, -1):
        rim = np.concatenate([wrap[:, k], lining[1:, k], wrap[:1, k]])
        out = np.array([np.cos(t[k]), 0, -np.sin(t[k])]) * np.sign(t[k])
        s.cap("textile.light", rim.mean(0), rim, out, rim[:, :2], k == 0)


def wing_back(s, foot, back, arm, wide, deep, thick, lean, flutes=0.0, reach=1.9, straight=0.55, quilt=0.0):
    """One closed skin swept round the sitter: ``back`` high behind, falling to ``arm`` at the
    ends of its wings. The outside takes the slot outside, the lining the cover. ``quilt`` is how
    deep slanting seams divide both into diamonds."""
    t = np.linspace(-reach, reach, 73 if quilt else 61)
    middle = len(t) // 2
    share = np.clip((reach - abs(t)) / (reach - straight), 0, 1)
    rise = arm + (back - arm) * share * share * (3 - 2 * share)

    def ring(inset, up):
        # The back leans away from the sitter, its wings hardly.
        y = up * rise
        tilt = lean * y * np.maximum(np.cos(t), 0)
        # A high back closes in at the top like a shoulder.
        taper = 1 - 0.22 * np.maximum(y - 0.3, 0)
        return np.stack([(wide - inset) * np.sin(t) * taper, foot + y, (deep - inset) * np.cos(t) + tilt], -1)

    rib = flutes * abs(np.sin(t * wide / 0.055 * pi / 2))
    # Two families of seams, 9 cm apart, hold the filling down where they cross the cloth.
    puff = lambda v: quilt * np.minimum(*(abs(np.sin((t * wide + e * v * rise) / 0.09 * pi)) for e in (-1, 1)))  # noqa: E731
    fine = 15 if quilt else 8
    outer = np.stack([ring(thick * 0.8, 0.0), *(ring(-puff(v), v) for v in np.linspace(0.06, 0.93, fine)), ring(thick * 0.3, 1.0)])
    inner = np.stack([ring(thick * 0.3, 1.0), ring(thick * 0.7, 0.995), *(ring(thick - rib + puff(v), v) for v in np.linspace(0.93, 0.08, fine)),
                      ring(thick * 0.8, 0.0)])
    for m, skin, r in (("textile.seat", outer, wide), ("textile.light", inner, wide - thick)):
        run = np.r_[0, np.cumsum(np.linalg.norm(np.diff(skin[:, middle], axis=0), axis=1))]
        s.patch(m, skin, uv=np.stack(np.broadcast_arrays(t[None] * r, run[:, None]), -1))
    for k in (0, -1):
        rim = np.concatenate([outer[:, k], inner[1:, k]])
        rim[-1] = rim[0]
        out = np.array([np.cos(t[k]), 0, -np.sin(t[k])]) * np.sign(t[k])
        s.cap("textile.light", rim.mean(0), rim, out, rim[:, [2, 1]], k == 0)


def wing_chair(s):
    """A dining chair whose back wraps the sitter: plain outside, upright flutes inside."""
    for a in (-1, 1):
        for b in (-1, 1):
            s.rod("metal.black", [a * 0.225, 0, b * 0.215], [a * 0.165, 0.4, b * 0.16], 0.009, 0.016)
    # Its rounded back corners stay inside the shell.
    s.prism("textile.seat", 0, 0.405, -0.02, 0.45, 0.05, 0.47, (0.19, 0.19, 0.1, 0.1), 8)
    s.prism("textile.light", 0, 0.455, -0.025, 0.42, 0.06, 0.45, (0.19, 0.19, 0.09, 0.09), 8)
    s.prism("textile.light", 0, 0.491, -0.025, 0.4, 0.012, 0.43, (0.185, 0.185, 0.085, 0.085), 8)
    wing_back(s, 0.4, 0.46, 0.13, 0.265, 0.25, 0.045, 0.16, 0.007)


def bucket_chair(s):
    """A low quilted bucket on splayed legs with metal tips, its sides falling to the seat."""
    for a in (-1, 1):
        for b in (-1, 1):
            foot = [a * 0.222, 0.1, b * 0.232]
            s.rod("metal.black", foot, [a * 0.15, 0.42, b * 0.15], 0.009, 0.015)
            s.rod("metal.brass", [a * 0.2445, 0, b * 0.258], foot, 0.0075, 0.0095)
    s.prism("textile.seat", 0, 0.425, -0.025, 0.43, 0.05, 0.45, (0.18, 0.18, 0.11, 0.11), 8)
    s.prism("textile.light", 0, 0.468, -0.03, 0.4, 0.05, 0.44, (0.17, 0.17, 0.1, 0.1), 8)
    s.prism("textile.light", 0, 0.498, -0.03, 0.375, 0.012, 0.415, (0.16, 0.16, 0.095, 0.095), 8)
    wing_back(s, 0.415, 0.42, 0.085, 0.24, 0.235, 0.04, 0.3, reach=1.8, straight=0.35, quilt=0.005)


def lounge_chair(s):
    """A high-backed swivel chair on four flat steel arms."""
    for i in range(4):
        a = pi / 4 + i * pi / 2
        s.beam("metal.black", [[0.03 * sin(a), 0.05, 0.03 * cos(a)], [0.33 * sin(a), 0.014, 0.33 * cos(a)]], 0.034, 0.018, k=8)
    s.rod("metal.black", [0, 0.03, 0], [0, 0.3, 0], 0.022)
    s.prism("textile.seat", 0, 0.325, -0.02, 0.6, 0.07, 0.58, (0.25, 0.25, 0.12, 0.12), 8)
    s.prism("textile.light", 0, 0.405, -0.04, 0.56, 0.09, 0.58, (0.24, 0.24, 0.1, 0.1), 8)
    s.prism("textile.light", 0, 0.457, -0.04, 0.53, 0.014, 0.55, (0.23, 0.23, 0.09, 0.09), 8)
    wing_back(s, 0.31, 0.69, 0.24, 0.37, 0.33, 0.06, 0.2, reach=2.05, straight=0.35)
    with s.frame(0, 0.6, 0.2, pitch=0.2):
        s.cushion("textile.light", 0.42, 0.3, 0.12, 0.05, 0.03, 5)


def spindle_chair(s):
    m = "joinery.white"
    s.box(m, 0, 0.454, 0, 0.445, 0.04, 0.435, 0.019, 3)
    for a in (-1, 1):
        for b in (-1, 1):
            s.rod(
                m,
                [a * 0.204, 0.01, b * 0.21],
                [a * 0.166, 0.444, b * 0.163],
                0.014,
                0.023,
            )
        s.rod(m, [a * 0.185, 0.19, -0.18], [a * 0.185, 0.19, 0.18], 0.014)
    for a in np.linspace(-1, 1, 7):
        s.rod(
            m,
            [a * 0.185, 0.45, 0.192 - 0.069 * a * a],
            [a * 0.208, 0.897, 0.24 - 0.076 * a * a],
            0.012,
            0.014,
        )
    s.tube(m, [[a * 0.227, 0.49, 0.243 - 0.093 * a * a] for a in np.linspace(-1, 1, 18)], 0.016)
    # The rail on top is one bent board.
    s.beam(m, [[a * 0.232, 0.876, 0.243 - 0.093 * a * a] for a in np.linspace(-1, 1, 18)], 0.024, 0.062)


def padded_chair(s):
    for a in (-1, 1):
        for b in (-1, 1):
            s.rod(
                "joinery.white",
                [a * 0.2, 0, b * 0.2],
                [a * 0.18, 0.42, b * 0.17],
                0.012,
                0.019,
            )
    with s.frame(0, 0.45, 0):
        s.cushion("textile.light", 0.45, 0.08, 0.44, 0.03, 0.01, 1)
    with s.frame(0, 0.71, 0.2, pitch=0.14):
        s.cushion("textile.light", 0.43, 0.42, 0.07, 0.03, 0.008, 2)


def bent(path, k=16):
    """A smooth curve through a few points."""
    p = np.asarray(path, dtype=float)
    t = np.r_[0, np.cumsum(np.linalg.norm(np.diff(p, axis=0), axis=1))]
    slope = np.gradient(p, t, axis=0)
    u = np.linspace(0, t[-1], k)
    i = np.clip(np.searchsorted(t, u, "right") - 1, 0, len(t) - 2)
    h = (t[i + 1] - t[i])[:, None]
    v = (u - t[i])[:, None] / h
    return ((2 * v**3 - 3 * v**2 + 1) * p[i] + (v**3 - 2 * v**2 + v) * h * slope[i]
            + (3 * v**2 - 2 * v**3) * p[i + 1] + (v**3 - v**2) * h * slope[i + 1])


def shell_chair(s):
    """A closed upholstered back with round shoulders over tapered timber legs."""
    m = "joinery.white"
    for a in (-1, 1):
        for b in (-1, 1):
            foot, knee = [a * 0.2, 0.05, b * 0.215], [a * 0.17, 0.43, b * 0.165]
            s.rod(m, foot, knee, 0.01, 0.02)
            s.rod("metal.brass", [a * 0.203, 0, b * 0.22], foot, 0.008, 0.0105)
        s.beam(m, [[a * 0.175, 0.405, -0.17], [a * 0.175, 0.405, 0.17]], 0.022, 0.05, k=8)
    for b in (-1, 1):
        s.beam(m, [[-0.17, 0.405, b * 0.17], [0.17, 0.405, b * 0.17]], 0.022, 0.05, k=8)
    s.cushion_at("textile.light", 0, 0.462, -0.01, 0.46, 0.075, 0.45, 0.034, 0.012)
    # The back is one closed skin, bowed round the sitter and narrower at its foot.
    v = np.linspace(0, 1, 15)
    u = np.linspace(2 * pi, 0, 33)
    v, u = np.meshgrid(v, u, indexing="ij")
    wide = (0.2 + 0.035 * np.sin(v * pi / 2)) * np.maximum(1 - np.maximum(v - 0.6, 0) ** 2.6 / 0.4**2.6, 0.0004) ** 0.5
    x = wide * np.sign(np.cos(u)) * abs(np.cos(u)) ** 0.75
    thick = 0.026 * np.minimum(1, 12 * (1.004 - v)) * np.sign(np.sin(u)) * abs(np.sin(u)) ** 0.6
    skin = np.stack([x, 0.45 + 0.43 * v, 0.195 + 0.075 * v - 0.9 * x * x + thick], -1)
    s.patch("textile.light", skin, uv=np.stack([0.06 * u, 0.43 * v], -1))
    s.cap("textile.light", skin[0].mean(0), skin[0], np.array([0, -1.0, 0]), skin[0][:, [0, 2]], False)


@archetype(
    "rocking_chair",
    "Seating",
    "fixture",
    slots=dict(cover="textile.light", frame="timber.frame"),
    nominal=(0.68, 0.94, 0, 0),
    loose=True,
)
def rocking_chair(s, p):
    """Bent-wood rocker with one long pad. The sitter faces local +Z."""
    s.interaction("sit", (0, 0.42, 0), eye=s.world_point(0, 1.1, -0.12), target=s.world_point(0, 1.0, 2))
    m = "timber.frame"
    for e in (-1, 1):
        x = e * 0.31
        # The runner climbs in front, turns back as the arm and drops to the seat's rear.
        runner = bent([[x, 0.09, -0.45], [x, 0.018, -0.15], [x, 0.03, 0.15], [x, 0.16, 0.4], [x, 0.4, 0.43],
                       [x, 0.565, 0.28], [x, 0.585, 0], [x, 0.55, -0.25]], 34)
        s.beam(m, runner, 0.024, 0.055, (1, 0, 0), k=10)
        s.beam(m, bent([[x * 0.9, 0.36, 0.33], [x * 0.9, 0.3, -0.12], [x * 0.9, 0.62, -0.33], [x * 0.9, 1.0, -0.45]], 18), 0.022, 0.045, (1, 0, 0), k=10)
        s.rod(m, [x, 0.05, -0.28], [x * 0.93, 0.43, -0.23], 0.014)
    for y, z in ((0.34, 0.3), (0.3, -0.1), (0.62, -0.345), (0.95, -0.45)):
        s.beam(m, [[-0.29, y, z], [0.29, y, z]], 0.03, 0.018, k=8)
    with s.frame(0, 0.375, 0.1, pitch=-0.12):
        s.cushion("textile.light", 0.52, 0.085, 0.52, 0.035, 0.014, 2)
    with s.frame(0, 0.71, -0.285, pitch=-0.32):
        s.cushion("textile.light", 0.52, 0.68, 0.085, 0.035, 0.014, 3)


@archetype(
    "stool",
    "Seating",
    "fixture",
    styles=dict(cube={}, round=dict(height=0.46), pouf=dict(height=0.46)),
    params=dict(height=num(0.42, 0.25, 0.8)),
    slots=dict(cover="textile.seat", feet="metal.black", pad="textile.light"),
    nominal=lambda p: {"cube": (0.62, 0.62, 0, 0), "pouf": (0.44, 0.44, 0, 0)}.get(p["style"], (0.34, 0.34, 0, 0)),
    loose=True,
)
def stool(s, p):
    """An upholstered footstool, a tapered pouf with a pad on top, or a round seat on four bent legs."""
    h = p["height"]
    s.interaction("sit", (0, h, 0), eye=s.world_point(0, h + 0.7, 0), target=s.world_point(0, h + 0.65, 2))
    if p["style"] == "cube":
        s.box("textile.seat", 0, 0.06 + (h - 0.2) / 2, 0, 0.6, h - 0.2, 0.6, 0.02, 2)
        s.cushion_at("textile.seat", 0, h - 0.07, 0, 0.62, 0.14, 0.62, 0.035, 0.012)
        for a in (-1, 1):
            for b in (-1, 1):
                s.box("metal.black", a * 0.25, 0.03, b * 0.25, 0.08, 0.06, 0.08, 0.004)
        return
    if p["style"] == "pouf":
        t = np.linspace(0, 2 * pi, 49)
        round_ = (abs(np.cos(t)) ** 5 + abs(np.sin(t)) ** 5) ** -0.2

        def loop(r, y):
            return np.stack([r * round_ * np.sin(t), 0 * t + y, r * round_ * np.cos(t)], -1)

        side = [(0.15, 0.002), (0.168, 0.02), (0.186, h * 0.4), (0.203, h * 0.8), (0.204, h - 0.045), (0.192, h - 0.022)]
        s.patch("textile.seat", np.stack([loop(*k) for k in side]), uv=np.stack(np.broadcast_arrays(t * 0.2, np.array([k[1] for k in side])[:, None]), -1))
        pad = [(0.192, h - 0.022), (0.18, h - 0.006), (0.11, h), (0.0005, h)]
        s.patch("textile.light", np.stack([loop(*k) for k in pad]), uv=np.stack([loop(*k)[:, [0, 2]] for k in pad]))
        return
    s.disc("textile.seat", 0, h - 0.025, 0, 0.155, 0.025, 32)
    for a in (-1, 1):
        for b in (-1, 1):
            s.rod("metal.black", [a * 0.12, 0, b * 0.12], [a * 0.09, h - 0.02, b * 0.09], 0.01)
    s.ring("metal.black", 0, 0.16, 0, 0.155, 0.006, k=24)


# ---------- tables ----------

# Chairs around each table: (x, z, yaw), and the footprint that holds them.
SETS = {
    "rect_4": (
        [(j * 0.305, e * 0.501, 0 if e == 1 else pi) for e in (-1, 1) for j in (-1, 1)],
        (1.28, 1.54),
    ),
    "rect_6": (
        [
            (j * 0.54, e * 0.501, 0 if e == 1 else pi)
            for e in (-1, 1)
            for j in (-1, 0, 1)
        ],
        (1.78, 1.54),
    ),
    "round_4": (
        [(0.62 * sin(a), 0.62 * cos(a), a) for a in np.arange(4) * pi / 2],
        (1.72, 1.72),
    ),
}


def set_height(p):
    return 0.781 if p["style"] == "round_4" else p["height"]


@archetype(
    "dining_set",
    "Tables",
    "fixture",
    styles=dict(rect_4={}, rect_6={}, round_4={}),
    params=dict(
        height=num(0.781, 0.68, 0.8, "Upper face of a rectangular table."),
        thickness=num(0.051, 0.015, 0.06, "Of its top."),
        tuck=num(0, 0, 0.22, "How far the chairs of a rectangular table are pushed in under it."),
    ),
    slots=dict(body="joinery.white"),
    nominal=lambda p: (SETS[p["style"]][1][0], SETS[p["style"]][1][1] - (2 * p["tuck"] if p["style"] != "round_4" else 0), 0, 0),
    supports=lambda p: {"top": (0, set_height(p), 0)},
    landing=lambda p: (set_height(p),),
    loose=True,
)
def dining_set(s, p):
    """Table with its chairs. Each chair can be sat on."""
    m, style = "joinery.white", p["style"]
    chairs, (w, _) = SETS[style]
    if style == "round_4":
        s.disc(m, 0, 0.7285, 0, 0.5, 0.051, 64)
        s.rod(m, [0, 0.03, 0], [0, 0.735, 0], 0.07, 0.045, 24)
        s.disc(m, 0, 0, 0, 0.29, 0.03, 48)
    else:
        # Two millimetres are left of the drawn rise over the frame.
        h, t = p["height"], p["thickness"]
        s.box(m, 0, h - 0.0015 - t / 2, 0, w, t, 0.79, min(0.025, 0.49 * t), 3)
        s.box(m, 0, h - t - 0.035, 0, w - 0.16, 0.068, 0.67, 0.012)
    for x, z, yaw in chairs:
        # A leg is drawn before the chair next to it.
        if style != "round_4" and x:
            e, j = np.sign(z), np.sign(x)
            s.rod(
                m,
                [j * (w / 2 - 0.028), 0.001, e * 0.365],
                [j * (w / 2 - 0.105), p["height"] - 0.041, e * 0.31],
                0.023,
                0.039,
            )
        with s.frame(x, 0, z - (np.sign(z) * p["tuck"] if style != "round_4" else 0), yaw):
            s.interaction(
                "sit",
                (0, 0.49, 0),
                eye=s.world_point(0, 1.15, 0.06),
                target=s.world_point(0, 0.92, -1),
            )
            spindle_chair(s)


@archetype(
    "dining_table",
    "Tables",
    "fixture",
    styles=dict(slat_trestle={}, four_leg={}, slab_frame={}),
    params=dict(
        length=num(1.6, 0.8, 3),
        width=num(0.85, 0.6, 1.3),
        corner=num(0.12, 0, 0.4, "Radius of the top's corners."),
    ),
    slots=dict(top="stone.counter", legs="metal.brass"),
    nominal=lambda p: (p["length"], p["width"], 0, 0),
    supports=dict(top=(0, 0.761, 0)),
    landing=(0.761,),
    loose=True,
)
def dining_table(s, p):
    """A slab with round corners, on two fans of slats, on four legs or on stone slabs in metal frames. Chairs are placed on their own."""
    w, d, r = p["length"], p["width"], p["corner"]
    m = "metal.brass"
    s.prism("stone.counter", 0, 0.7485, 0, w, 0.025, d, (r, r, r, r))
    if p["style"] == "slab_frame":
        for e in (-1, 1):
            x, deep = e * w * 0.31, d * 0.62
            s.box("stone.counter", x, 0.37, 0, 0.04, 0.72, deep * 0.6, 0.004)
            for b in (-1, 1):
                s.box(m, x, 0.368, b * deep / 2, 0.045, 0.735, 0.022, 0.003)
            for y in (0.011, 0.725):
                s.box(m, x, y, 0, 0.045, 0.022, deep, 0.003)
        s.box(m, 0, 0.725, 0, w * 0.6, 0.02, 0.04, 0.003)
        return
    if p["style"] == "four_leg":
        for a in (-1, 1):
            for b in (-1, 1):
                s.rod(m, [a * (w / 2 - 0.08), 0, b * (d / 2 - 0.08)], [a * (w / 2 - 0.12), 0.737, b * (d / 2 - 0.12)], 0.018, 0.028)
        return
    for e in (-1, 1):
        # Each trestle is a V on plan: two frames of slats that meet toward the middle.
        inner, outer = e * w * 0.2, e * w * 0.34
        for j in (-1, 1):
            a, b = [inner, 0, 0], [outer, 0, j * d * 0.33]
            along = lambda t, y: [a[0] + (b[0] - a[0]) * t, y, b[2] * t * (0.85 + 0.2 * y)]  # noqa: E731, B023
            for y in (0.012, 0.722):
                s.beam(m, [along(0, y), along(1, y)], 0.03, 0.024, k=8)
            for t in np.linspace(0, 1, 7):
                s.beam(m, [along(t, 0.02), along(t, 0.715)], 0.034 if t == 1 else 0.012, 0.034 if t == 1 else 0.02, (1, 0, 0), k=6)


# Heights of the low tables that differ from the common one.
def low(p):
    """The height of a coffee table's top."""
    if p["style"] == "slab" and p["height"]:
        return max(p["height"], 0.2)
    return {"oval_glass": 0.42, "drum": 0.37, "nest_round": 0.52}.get(p["style"], 0.486)


@archetype(
    "coffee_table",
    "Tables",
    "fixture",
    styles=dict(box_hairpin={}, slab={}, nest_round={}, oval_glass={}, drum={}),
    params=dict(
        height=num(0, 0, 0.6, "Slab only: its top above the floor. 0 keeps the drawn 0.486 m."),
        thickness=num(0.056, 0.012, 0.2, "Slab only."),
        through=flag(False, "box_hairpin only: two bays that are open from side to side, in place of a drawer."),
        legs=pick("trestles", "trestles", "corners", "plinth", note="Slab only: two upright boards, an angle under each corner, or one block."),
    ),
    slots=dict(
        body="joinery.deep", top="joinery.dark", metal="metal.black", glass="glass", edge="metal.steel"
    ),
    nominal=lambda p: {"nest_round": (0.72, 0.86, 0, 0), "oval_glass": (1.2, 0.66, 0, 0), "drum": (0.6, 0.6, 0, 0)}.get(p["style"], (1.22, 0.62, 0, 0)),
    supports=lambda p: {"top": (0, low(p), -0.07 if p["style"] == "nest_round" else 0)},
    landing=lambda p: (low(p),),
    loose=True,
)
def coffee_table(s, p):
    """Low table: a drawer box on hairpin legs, a slab on two trestles, two round nesting tables, an oval glass on a bent panel, or a drum."""
    s_ = s.box
    if p["style"] == "drum":
        s.disc("joinery.deep", 0, 0.012, 0, 0.27, 0.33, 48)
        s.disc("joinery.dark", 0, 0.342, 0, 0.3, 0.028, 56)
        s.disc("metal.black", 0, 0, 0, 0.25, 0.013, 40)
        return
    if p["style"] == "oval_glass":
        s.disc("glass", 0, 0.408, 0, 0.6, 0.012, 64, 0.55)
        # Clear glass shows by its edge.
        a = np.linspace(0, 2 * pi, 65)
        s.tube("metal.steel", np.stack([0.598 * np.cos(a), 0 * a + 0.414, 0.329 * np.sin(a)], -1), 0.0065, 6)
        # An upright panel bent like an S carries the glass from end to end.
        x = np.linspace(-0.42, 0.42, 29)
        s.beam("joinery.deep", np.stack([x, 0 * x + 0.205, 0.17 * np.sin(x * 5.2)], -1), 0.03, 0.405, k=6)
        s.disc("metal.black", 0, 0.402, 0, 0.03, 0.006, 16)
        return
    if p["style"] == "nest_round":
        # The drum slides half under the tall table, toward the front.
        s.disc("joinery.dark", 0, 0.495, -0.07, 0.36, 0.025, 56)
        s.disc("joinery.dark", 0, 0.24, 0.15, 0.255, 0.17, 48)
        for z, r, top in ((-0.07, 0.33, 0.495), (0.15, 0.24, 0.24)):
            s.ring("metal.black", 0, 0.012, z, r, 0.011, k=48)
            for a in (0.35, 0.65, 2.5, 2.8, 4.6, 4.85):
                x, y = r * cos(a), r * sin(a)
                s.rod("metal.black", [x, 0.012, z - y], [x, top, z - y], 0.009, k=8)
        return
    if p["style"] == "slab":
        h, thick = low(p), p["thickness"]
        under = h - thick
        s_("joinery.dark", 0, h - thick / 2, 0, 1.22, thick, 0.611, min(0.012, thick / 5), 2)
        if p["legs"] == "plinth":
            s_("joinery.deep", 0, under / 2, 0, 0.8, under, 0.36, 0.006)
        for e in (-1, 1) if p["legs"] == "trestles" else ():
            s_("joinery.deep", e * 0.42, under / 2, 0, 0.05, under, 0.5, 0.006)
        for e in (-1, 1) if p["legs"] == "corners" else ():
            for j in (-1, 1):
                # Two boards that meet under the corner.
                s_("joinery.deep", e * 0.45, under / 2, j * 0.24, 0.2, under, 0.024, 0.003)
                s_("joinery.deep", e * 0.538, under / 2, j * 0.186, 0.024, under, 0.084, 0.003)
        return
    if p["through"]:
        s_("joinery.dark", 0, 0.475, 0, 1.22, 0.022, 0.611, 0.003)
        s_("joinery.dark", 0, 0.256, 0, 1.22, 0.022, 0.611, 0.003)
        for x in (-0.599, 0, 0.599):
            s_("joinery.dark", x, 0.3655, 0, 0.022, 0.197, 0.6 if x else 0.58, 0.002)
    else:
        s_("joinery.deep", 0, 0.356, 0, 1.2, 0.222, 0.6, 0.012)
        s_("joinery.dark", 0, 0.469, 0, 1.22, 0.034, 0.611, 0.009)
        s_("metal.black", 0, 0.353, 0.301, 1.163, 0.18, 0.004)
        s_("joinery.deep", 0, 0.353, 0.305, 1.144, 0.162, 0.012, 0.004)
        s_("metal.black", 0, 0.413, 0.312, 0.17, 0.009, 0.012, 0.004)
    for e in (-1, 1):
        for j in (-1, 1):
            s.tube(
                "metal.black",
                [
                    [e * 0.45, 0.257, j * 0.196],
                    [e * 0.55, 0.012, j * 0.27],
                    [e * 0.574, 0.012, j * 0.27],
                    [e * 0.542, 0.257, j * 0.186],
                ],
                0.007,
            )


@archetype(
    "desk",
    "Tables",
    "fixture",
    styles=dict(trestle={}, drawer_pedestal=dict(pedestal=True)),
    params=dict(
        width=num(1.2, 0.6, 2.4),
        depth=num(0.6, 0.4, 0.9),
        height=num(0.74, 0.65, 0.8),
        pedestal=flag(False),
        pedestal_side=side("right", "End with the drawers."),
    ),
    slots=dict(
        top="joinery.dark", body="joinery.light", legs="metal.black"
    ),
    nominal=lambda p: (p["width"], p["depth"], 0, 0),
    supports=lambda p: {"top": (0, p["height"], 0)},
    landing=lambda p: (p["height"],),
    handed=dict(
        pedestal=lambda p: sign(p["pedestal_side"]) if p["pedestal"] else 0
    ),
    loose=True,
)
def desk(s, p):
    """Work desk, open or with a drawer pedestal under one end."""
    w, d, h = p["width"], p["depth"], p["height"]
    s.box("joinery.dark", 0, h - 0.0125, 0, w, 0.025, d, 0.004)
    drawers = sign(p["pedestal_side"]) if p["pedestal"] else 0
    for e in (-1, 1):
        if e == drawers:
            with s.feature("pedestal"):
                x = e * (w / 2 - 0.21)
                s.box("joinery.light", x, (h - 0.025) / 2, 0, 0.4, h - 0.03, d - 0.06)
                for i in range(3):
                    y = (h - 0.05) * (i + 0.5) / 3 + 0.01
                    s.box(
                        "joinery.light",
                        x,
                        y,
                        d / 2 - 0.022,
                        0.39,
                        (h - 0.05) / 3 - 0.006,
                        0.018,
                        0.003,
                    )
                    s.box("metal.black", x, y + 0.07, d / 2 - 0.008, 0.12, 0.009, 0.012)
            continue
        for z in (-d / 2 + 0.06, d / 2 - 0.06):
            s.rod(
                "metal.black",
                [e * (w / 2 - 0.05), 0, z],
                [e * (w / 2 - 0.08), h - 0.025, z],
                0.013,
            )


# ---------- media ----------


@archetype(
    "tv",
    "Media",
    "fixture",
    styles=dict(wall={}, stand=dict(centre=0.94)),
    params=dict(
        centre=num(1.46, 0.4, 2.2, "Height of the screen's middle."),
        diagonal=num(65, 24, 100, "Inches."),
    ),
    slots=dict(body="panel.black", cabinet="joinery.dark", foot="metal.black"),
    nominal=lambda p: (
        1.45 * p["diagonal"] / 65,
        0.1 if p["style"] == "wall" else 0.42,
        0,
        0,
    ),
)
def tv(s, p):
    """A television with a moving picture, on the wall or on a low cabinet."""
    k = p["diagonal"] / 65
    with s.frame(0, p["centre"], 0):
        s.interaction("tv", (0, 0, 0.025))
        s.box("panel.black", 0, 0, 0, 1.453 * k, 0.827 * k, 0.038, 0.009)
        u, v = np.meshgrid([-0.715 * k, 0.715 * k], [-0.401 * k, 0.401 * k])
        s.patch("film", np.stack([u, v, 0 * u + 0.021], axis=-1))
        s.box("display", 0, -0.411 * k, 0.02, 0.014, 0.002, 0.002)
    if p["style"] == "stand":
        foot = p["centre"] - 0.4135 * k
        s.box("joinery.dark", 0, 0.24, 0, 1.45 * k, 0.4, 0.4, 0.006)
        for e in (-1, 1):
            s.box("metal.black", e * 0.4 * k, (foot + 0.44) / 2, 0, 0.03,
                  foot - 0.44 + 0.01, 0.2, 0.004)
