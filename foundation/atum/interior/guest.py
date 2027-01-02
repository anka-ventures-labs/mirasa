"""A guest room in an American house: a queen bed of boards on steel, bedding that has fallen, slatted
blinds, sliding closet doors, a chest of drawers, a plain table with a task chair, and its lamps.

Sizes are those of common goods, read off photographs of such a room (see README.md, "Guest rooms").
"""

from math import cos, pi, sin

import numpy as np

from . import cloth
from .bath import looking_glass
from .kitchen import tap
from .registry import archetype, flag, num, pick, side, sign, whole


def bend(points, n=10):
    """A smooth way through ``points``."""
    p = np.array(points, float)
    q = np.r_[[2 * p[0] - p[1]], p, [2 * p[-1] - p[-2]]]
    out = []
    for i in range(1, len(q) - 2):
        t = np.linspace(0, 1, n, endpoint=i == len(q) - 3)[:, None]
        a, b, c, d = q[i - 1 : i + 3]
        out.append(0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t**2 + (3 * b - a - 3 * c + d) * t**3))
    return np.concatenate(out)


# ---------- sleeping ----------


@archetype(
    "board_bed",
    "Sleeping",
    "fixture",
    params=dict(
        width=num(1.67, 0.9, 2.1, "Across the frame."),
        length=num(2.15, 1.9, 2.3),
        rail=num(0.33, 0.2, 0.5, "Upper edge of the side boards."),
        mattress=num(0.24, 0.12, 0.4, "Its thickness."),
        headboard_top=num(1.0, 0.6, 1.5),
        dressed=flag(True, "Duvet and pillows, let down by ``cloth.drape``."),
        hang=num(0.27, 0.05, 0.6, "Cloth over each side."),
        shift=num(0, -0.3, 0.3, "How far the duvet has slipped to the right, facing the foot."),
        turned=num(0.21, 0, 0.5, "Width of the duvet's edge that is turned back and shows its other face."),
        pillows=whole(2, 0, 2),
        seed=whole(3, 0, 999),
    ),
    slots=dict(boards="joinery.deep", slats="joinery.light", frame="metal.black", mattress="textile.sheet", duvet="textile.light", lining="textile.runner", piping="accent.warm"),
    # A duvet stands out over the frame, 15 cm at the sides and 13 at the foot.
    nominal=lambda p: (p["width"] + 0.2 * p["dressed"], p["length"] + 0.1 * p["dressed"], 0, p["length"] / 2 + 0.05 * p["dressed"]),
    supports=lambda p: {"pillows": (0, p["rail"] + p["mattress"] - 0.03, 0.36)},
    loose=True,
)
def board_bed(s, p):
    """A bed with its head at local -Z: dark boards in a frame of square black tube, two leaning boards at the head, and a duvet that hangs in its own folds."""
    w, d, rail, top = p["width"], p["length"], p["rail"], p["headboard_top"]
    t, m, b = 0.028, "metal.black", "joinery.deep"
    s.interaction("lie", (0, rail + 0.3, 1.1), eye=s.world_point(0, rail + 0.52, 0.42), target=s.world_point(0, 1.6, 2.4))
    # The foot is one loop of tube down to the floor, the head two posts that lean back.
    for e in (-1, 1):
        s.box(m, e * (w / 2 - t / 2), (rail + 0.02) / 2, d - t / 2, t, rail + 0.02, t, 0.002)
        s.beam(m, [[e * (w / 2 - t / 2), 0, 0.10], [e * (w / 2 - t / 2), rail, 0.095], [e * (w / 2 - t / 2), top, 0.02]], t, t, up=(0, 0, 1), k=12)
        s.box(b, e * (w / 2 - 0.011), rail - 0.075, d / 2 + 0.02, 0.02, 0.15, d - 0.12, 0.002)
        s.box(m, e * (w / 2 - 0.045), rail - 0.13, d / 2, 0.03, 0.03, d - 0.14)
    s.box(m, 0, t / 2, d - t / 2, w - 2 * t, t, t, 0.002)
    s.box(b, 0, rail - 0.075, d - t / 2, w - 2 * t, 0.15, 0.02, 0.002)
    lean = 0.075 / (top - rail)
    for low, high in ((rail + 0.17, rail + 0.38), (top - 0.215, top - 0.005)):
        y = (low + high) / 2
        with s.frame(0, y, 0.095 - (y - rail) * lean + 0.008, pitch=-np.arctan(lean)):
            s.box(b, 0, 0, 0, w - 2 * t, high - low, 0.02, 0.002)
    for i in range(12):
        s.box("joinery.light", 0, rail - 0.108, 0.2 + i * (d - 0.36) / 11, w - 0.1, 0.012, 0.07)
    # The mattress in its fitted sheet.
    bed = rail - 0.05 + p["mattress"]
    mw, near, far = w - 0.09, 0.13, d - 0.045
    s.box("textile.sheet", 0, rail - 0.1 + (bed - rail + 0.1) / 2, (near + far) / 2, mw, bed - rail + 0.1, far - near, 0.05, 4)
    if not p["dressed"]:
        return
    start = near + 0.42
    size = (mw + 2 * p["hang"], far - start + p["hang"] * 0.8)
    # The filling keeps the cloth off the mattress, and it falls outside the boards, not between them.
    lie_on = [((-mw / 2 - 0.02, 0.05, near), (mw / 2 + 0.02, bed + 0.022, far + 0.02)), ((-w / 2 - 0.022, 0, near), (w / 2 + 0.022, rail + 0.035, d + 0.022), 0.02)]
    q = cloth.drape(size, (p["shift"], start + size[1] / 2), lie_on, bed + 0.07, step=0.022, slack=0.03, stiff=0.6, steps=240, seed=p["seed"], r=0.05)
    q = q[:, ::-1] * 1.0
    h, n = q.shape[:2]
    # Filling lifts the middle; a duvet is never as flat as the mattress.
    lie = np.clip((q[..., 1] - bed + 0.03) / 0.04, 0, 1)
    u, v = np.meshgrid(np.linspace(-1, 1, n), np.linspace(-1, 1, h))
    rng = np.random.default_rng(p["seed"])
    swell = sum(np.sin(u * a + v * b2 + c) for a, b2, c in zip(rng.normal(0, 3.4, 9), rng.normal(0, 4, 9), rng.uniform(0, 7, 9))) / 9
    q[..., 1] += lie * (0.018 + 0.016 * swell) * np.clip((1 - np.abs(u)) * 7, 0, 1) * np.clip((1 - v) * 7, 0, 1)
    rows = int(round(p["turned"] / size[1] * (h - 1)))
    if rows:
        ridge = np.sin(np.clip(np.arange(h) / rows, 0, 1) * pi) ** 0.5
        q[..., 1] += 0.012 * ridge[:, None] * np.clip(lie, 0.2, 1)
    full = cloth.hemmed(q, 0.02, 0.05)
    a, bb = np.meshgrid(np.arange(full.shape[1]) * size[0] / (n - 1), np.arange(full.shape[0]) * size[1] / (h - 1))
    uv = np.stack([a, bb], -1)
    dv, du = np.gradient(full, axis=(0, 1))
    normal = np.cross(dv, du)
    if normal[h // 2, n // 2, 1] < 0:
        normal = -normal
    normal /= np.maximum(np.linalg.norm(normal, axis=-1, keepdims=True), 1e-9)
    cut = 3 + rows

    def lay(m, part):
        g, k, c = full[part], normal[part], uv[part]
        mid = tuple(x // 2 for x in g.shape[:2])
        face = np.cross(g[mid[0], mid[1] + 1] - g[mid], g[mid[0] + 1, mid[1]] - g[mid])
        if face @ k[mid] < 0:
            g, k, c = g[:, ::-1], k[:, ::-1], c[:, ::-1]
        s.patch(m, g, k, c)

    if rows:
        lay("textile.runner", np.s_[: cut + 1])
    lay("textile.light", np.s_[cut:] if rows else np.s_[:])
    # Pillows lie half on one another's edge and lean on the boards.
    for i in range(p["pillows"]):
        e = (-1, 1)[i] if p["pillows"] == 2 else 0
        with s.frame(e * w * 0.245, bed + 0.05 + 0.012 * i, near + 0.235, yaw=(0.05, -0.035)[i], pitch=(0.17, 0.21)[i]):
            face, under, seam = cloth.pillow(0.76, 0.5, 0.17, p["seed"] + 11 + i)
            c = np.stack(np.meshgrid(np.linspace(0, 0.76, face.shape[1]), np.linspace(0, 0.5, face.shape[0])), -1)
            s.patch("textile.light", face[::-1], None, c[::-1])
            s.patch("textile.light", under, None, c)
            s.tube("accent.warm", np.r_[seam, seam[:1]][::3] if len(seam) % 3 else np.r_[seam[::3], seam[:1]], 0.0035, 6)


# ---------- windows and doors ----------


def slats_at(p):
    """Heights of the slats' middles, from the lower edge of the blind."""
    drop = p["height"] - 0.075
    count = max(2, int(round((drop - 0.03) / p["pitch"])))
    return 0.035 + (np.arange(count) + 0.4) * (drop - 0.035) / count


@archetype(
    "slat_blind",
    "Decor",
    "fixture",
    params=dict(
        width=num(1.02, 0.3, 3),
        height=num(1.25, 0.3, 2.6, "With its valance."),
        bottom=num(0.82, 0, 2.4, "Lower edge above the floor."),
        slat=num(0.05, 0.024, 0.09, "Depth of a slat."),
        pitch=num(0.043, 0.018, 0.08),
        tilt=num(22, -80, 80, "Degrees. Positive tips the room edge down."),
        slats=flag(True, "Off leaves them to a game that turns them."),
        wand=side("left", "End with the tilt wand."),
    ),
    slots=dict(slats="joinery.white", valance="joinery.white", cord="textile.sheet"),
    nominal=lambda p: (p["width"], p["slat"] + 0.03, 0, p["slat"] / 2 + 0.01),
    handed=dict(wand=lambda p: sign(p["wand"])),
    collides=False,
)
def slat_blind(s, p):
    """A blind of flat painted slats on ladder cords, under a moulded valance."""
    w, h, d, m = p["width"], p["height"], p["slat"], "joinery.white"
    z = d / 2 + 0.008
    with s.frame(0, p["bottom"], 0):
        s.box(m, 0, h - 0.0375, d + 0.022, w, 0.075, 0.012, 0.004, 2)
        s.box(m, 0, h - 0.006, d + 0.026, w, 0.012, 0.018, 0.004, 2)
        for e in (-1, 1):
            s.box(m, e * (w / 2 - 0.005), h - 0.0375, d / 2 + 0.01, 0.01, 0.075, d + 0.012, 0.002)
        s.box(m, 0, h - 0.045, z, w - 0.03, 0.045, d * 0.9, 0.003)
        s.box(m, 0, 0.012, z, w - 0.024, 0.02, d, 0.004, 2)
        if p["slats"]:
            for y in slats_at(p):
                with s.frame(0, y, z, pitch=p["tilt"] * pi / 180):
                    s.box(m, 0, 0, 0, w - 0.024, 0.003, d, 0.001)
        n = max(2, int(round(w / 0.55)) + 1)
        for x in np.linspace(-w / 2 + 0.13, w / 2 - 0.13, n):
            for e in (-1, 1):
                s.box("textile.sheet", x, (h - 0.07) / 2 + 0.01, z + e * (d / 2 + 0.0015), 0.0035, h - 0.09, 0.0015)
        with s.feature("wand"):
            x = sign(p["wand"]) * (w / 2 - 0.09)
            s.rod(m, [x, h - 0.09 - min(0.6, h * 0.5), d + 0.034], [x + 0.004, h - 0.08, d + 0.03], 0.0045, k=8)


@archetype(
    "bypass_doors",
    "Storage",
    "fixture",
    params=dict(
        width=num(1.78, 1.0, 3.2),
        height=num(2.04, 1.8, 2.6),
        open=num(0.49, 0, 0.5, "Share of the opening that is free."),
        front=side("right", "End at which the outer leaf stands."),
        fascia=num(0.075, 0.03, 0.2),
    ),
    slots=dict(leaves="joinery.white", track="metal.steel", pull="metal.steel"),
    nominal=lambda p: (p["width"], 0.1, 0, -0.05),
    handed=dict(front=lambda p: sign(p["front"])),
)
def bypass_doors(s, p):
    """Two flush doors that slide past one another across a closet. The face of the wall is at local z = 0 and the doors stand behind it."""
    w, h, e = p["width"], p["height"], sign(p["front"])
    leaf = w / 2 + 0.02
    s.box("joinery.white", 0, h - p["fascia"] / 2, -0.008, w, p["fascia"], 0.016, 0.002)
    s.box("metal.steel", 0, h - 0.012, -0.055, w - 0.004, 0.02, 0.07, 0.001)
    s.box("metal.steel", 0, 0.004, -0.055, w * 0.12, 0.008, 0.075, 0.002)
    x = e * (w / 2 - leaf / 2)
    other = x * (4 * p["open"] - 1)
    with s.feature("front"):
        for at, z in ((x, -0.036), (other, -0.077)):
            s.box("joinery.white", at, (h - 0.035) / 2 + 0.008, z, leaf, h - 0.035, 0.032, 0.0015)
        px = e * (w / 2 - 0.06)
        s.ring("metal.steel", px, 0.92, -0.0195, 0.027, 0.0028, axis=2, k=32)
        with s.frame(px, 0.92, -0.0197, pitch=pi / 2):
            s.disc("metal.steel", 0, 0, 0, 0.026, 0.001, 28)


@archetype(
    "flush_door",
    "Openings",
    "fixture",
    params=dict(
        width=num(0.76, 0.5, 1.1),
        height=num(2.03, 1.8, 2.4),
        hinge=side("left", "End with the hinges."),
        angle=num(0, 0, 175, "How far it stands open, towards the viewer."),
        lock=flag(True, "A keyhole in the lever."),
        hook=flag(False, "Hooks over its upper edge."),
    ),
    slots=dict(leaf="joinery.white", metal="metal.steel", dark="metal.graphite"),
    nominal=lambda p: (p["width"], 0.12, 0, 0),
    handed=dict(hinge=lambda p: sign(p["hinge"])),
)
def flush_door(s, p):
    """The leaf of a plain painted door on three butt hinges, with a lever on a round rose on both sides. Its casing belongs to the wall."""
    w, h, e, t = p["width"], p["height"], sign(p["hinge"]), 0.035
    with s.frame(e * w / 2, 0, 0, yaw=e * p["angle"] * pi / 180):
        s.box("joinery.white", -e * w / 2, h / 2 + 0.004, -t / 2, w - 0.006, h - 0.008, t, 0.0015)
        with s.feature("hinge"):
            for y in (0.2, h / 2, h - 0.2):
                s.rod("metal.steel", [0, y - 0.045, 0.006], [0, y + 0.045, 0.006], 0.0065, k=12)
                s.box("metal.steel", -e * 0.012, y, 0.0008, 0.018, 0.089, 0.0016)
        x = -e * (w - 0.066)
        for f, z in ((1, 0.0), (-1, -t)):
            with s.frame(x, 0.96, z, pitch=f * pi / 2):
                s.disc("metal.steel", 0, 0.0045, 0, 0.033, 0.009, 32)
                s.disc("metal.steel", 0, 0.013, 0, 0.024, 0.01, 28)
                s.disc("metal.steel", 0, 0.032, 0, 0.0125, 0.034, 20)
                if p["lock"] and f > 0:
                    s.disc("metal.graphite", 0, 0.0505, 0, 0.006, 0.003, 14)
            path = bend([[x, 0.96, z + f * 0.045], [x + e * 0.03, 0.961, z + f * 0.05], [x + e * 0.075, 0.965, z + f * 0.05], [x + e * 0.118, 0.955, z + f * 0.046]], 7)
            s.tube("metal.steel", path, np.linspace(0.0105, 0.0065, len(path)), 12)
        s.box("metal.steel", -e * (w - 0.004), 0.96, -t / 2, 0.003, 0.057, 0.026, 0.0005)
        if p["hook"]:
            c = -e * w * 0.4
            s.box("metal.steel", c, h - 0.035, 0.0025, 0.2, 0.07, 0.003, 0.001)
            s.box("metal.steel", c, h + 0.003, -t / 2, 0.05, 0.002, t + 0.006)
            for i in range(4):
                hx = c + (i - 1.5) * 0.052
                s.tube("metal.steel", bend([[hx, h - 0.05, 0.004], [hx, h - 0.09, 0.012], [hx, h - 0.1, 0.035], [hx, h - 0.075, 0.05]], 5), 0.0035, 8)


# ---------- furniture ----------


@archetype(
    "drawer_chest",
    "Storage",
    "fixture",
    params=dict(
        width=num(0.82, 0.35, 1.8), depth=num(0.5, 0.3, 0.7), height=num(1.04, 0.4, 1.5),
        drawers=whole(4, 1, 7), frame=num(0.05, 0, 0.1, "Width of the raised frame round each front. 0 is plain."),
    ),
    slots=dict(body="joinery.deep", pulls="metal.graphite"),
    nominal=lambda p: (p["width"], p["depth"], 0, p["depth"] / 2),
    supports=lambda p: {"top": (0, p["height"], p["depth"] / 2)},
    landing=lambda p: (p["height"],),
    loose=True,
)  # fmt: skip
def drawer_chest(s, p):
    """A chest of drawers with framed fronts and slim bowed pulls."""
    w, d, h, n, f, m = p["width"], p["depth"], p["height"], p["drawers"], p["frame"], "joinery.deep"
    s.box(m, 0, h - 0.011, d / 2, w, 0.022, d, 0.003, 2)
    for e in (-1, 1):
        s.box(m, e * (w / 2 - 0.019), (h - 0.022) / 2, d / 2 - 0.006, 0.022, h - 0.022, d - 0.014, 0.0015)
    s.box(m, 0, (h + 0.04) / 2, 0.012, w - 0.06, h - 0.09, 0.012)
    s.box(m, 0, 0.035, d - 0.035, w - 0.06, 0.07, 0.016, 0.001)
    low, room = 0.075, h - 0.022 - 0.079
    each = room / n
    for i in range(n):
        y, a, fw = low + (i + 0.5) * each, each - 0.005, w - 0.066
        s.box(m, 0, y, d - 0.025, fw, a, 0.014, 0.001)
        if f:
            for e in (-1, 1):
                s.box(m, e * (fw - f) / 2, y, d - 0.0145, f, a, 0.012, 0.0015)
                s.box(m, 0, y + e * (a - f) / 2, d - 0.0145, fw - 2 * f, f, 0.012, 0.0015)
        s.box(m, 0, y, d * 0.5, fw - 0.02, a - 0.03, d - 0.1)
        grip, z = y + (a - f) / 2 if f else y + a * 0.2, d - 0.0085
        arc = [[x, grip - 0.006 + 0.007 * cos(x / 0.075 * pi / 2), z + 0.026 * (1 - (abs(x) / 0.075) ** 3.5)] for x in np.linspace(-0.075, 0.075, 15)]
        s.beam("metal.graphite", arc, 0.007, 0.006, k=10)


@archetype(
    "leg_table",
    "Tables",
    "fixture",
    params=dict(width=num(1.0, 0.5, 2.2), depth=num(0.6, 0.4, 1.0), height=num(0.73, 0.4, 1.1), top=num(0.034, 0.012, 0.06), leg=num(0.04, 0.02, 0.08, "Diameter.")),
    slots=dict(top="joinery.white", legs="joinery.white", feet="metal.graphite"),
    nominal=lambda p: (p["width"], p["depth"], 0, p["depth"] / 2),
    supports=lambda p: {"top": (0, p["height"], p["depth"] / 2)},
    landing=lambda p: (p["height"],),
    loose=True,
)
def leg_table(s, p):
    """A plain top on four round legs with screw plates."""
    w, d, h, t, r = p["width"], p["depth"], p["height"], p["top"], p["leg"] / 2
    s.box("joinery.white", 0, h - t / 2, d / 2, w, t, d, 0.003, 2)
    for x in (-w / 2 + 0.065, w / 2 - 0.065):
        for z in (0.065, d - 0.065):
            s.rod("joinery.white", [x, 0.012, z], [x, h - t - 0.004, z], r, k=20)
            s.disc("metal.graphite", x, 0.006, z, r * 0.92, 0.012, 18)
            s.disc("joinery.white", x, h - t - 0.003, z, r * 2.1, 0.004, 20)


@archetype(
    "task_chair",
    "Seating",
    "fixture",
    params=dict(seat=num(0.46, 0.38, 0.56), back=num(0.98, 0.8, 1.3, "Upper edge of the back."), arms=flag(True)),
    slots=dict(cover="panel.black", shell="metal.graphite", frame="metal.black", post="metal.steel"),
    nominal=(0.62, 0.62, 0, 0),
    loose=True,
)
def task_chair(s, p):
    """A black office chair: a padded back on a curved bar, loop arms, a gas post and five castors."""
    seat, top, k, c = p["seat"], p["back"], "metal.black", "panel.black"
    s.interaction("sit", (0, seat, 0), eye=s.world_point(0, seat + 0.72, 0.02), target=s.world_point(0, seat + 0.6, 2))
    for i in range(5):
        a = i * 2 * pi / 5 + 0.35
        x, z = sin(a), cos(a)
        s.beam(k, [[0.02 * x, 0.105, 0.02 * z], [0.15 * x, 0.1, 0.15 * z], [0.29 * x, 0.072, 0.29 * z]], [0.05, 0.044, 0.03], [0.05, 0.036, 0.02], k=12)
        with s.frame(0.29 * x, 0, 0.29 * z, yaw=a + 0.9 * i):
            s.rod(k, [0, 0.045, 0], [0, 0.075, 0], 0.006, k=10)
            for e in (-1, 1):
                with s.frame(e * 0.0145, 0.026, 0.012, roll=pi / 2):
                    s.disc(k, 0, 0, 0, 0.026, 0.018, 24)
            s.box(k, 0, 0.043, 0.01, 0.012, 0.022, 0.04, 0.005, 2)
    s.rod("metal.graphite", [0, 0.09, 0], [0, 0.23, 0], 0.028, k=20)
    s.rod("metal.steel", [0, 0.23, 0], [0, seat - 0.09, 0], 0.014, k=16)
    s.box(k, 0, seat - 0.085, 0, 0.16, 0.03, 0.24, 0.008, 2)
    with s.frame(0, seat - 0.035, 0.02, pitch=-0.02):
        s.cushion(c, 0.49, 0.075, 0.47, 0.034, 0.02, 3, 0.002)
    # A back that is narrower at its foot and bowed round the sitter.
    low = seat + 0.1
    n, r = 22, 26
    v, u = np.meshgrid(np.linspace(0, 1, r), np.linspace(-1, 1, n), indexing="ij")
    wide = 0.205 + 0.03 * np.sin(v * pi * 0.75)
    corner = np.clip((np.abs(u) ** 5 * 0.10), 0, 1)
    round_ = 1 - 0.16 * np.clip((v - 0.84) / 0.16, 0, 1) ** 2 - 0.12 * np.clip((0.12 - v) / 0.12, 0, 1) ** 2
    x = u * wide * round_
    y = low + (top - low) * (v - corner * np.sign(v - 0.5) * np.clip(np.abs(v - 0.5) * 2, 0, 1) ** 3)
    z0 = -0.235 - 0.11 * (v - 0.25) + 0.055 * u**2 - 0.025 * np.cos((v - 0.3) * pi * 1.2)
    edge = np.clip(np.minimum((1 - np.abs(u)) * 5, np.minimum(v, 1 - v) * 9), 0, 1) ** 0.5
    front, rear = np.stack([x, y, z0 + 0.024 * edge], -1), np.stack([x, y, z0 - 0.022 * edge], -1)
    s.patch(c, front, None, np.stack([x, y], -1))
    s.patch("metal.graphite", rear[:, ::-1], None, np.stack([x, y], -1)[:, ::-1])
    s.beam(k, bend([[0, seat - 0.095, -0.06], [0, seat - 0.09, -0.24], [0, seat + 0.0, -0.31], [0, seat + 0.2, -0.29]], 7), 0.06, 0.012, up=(0, 0.6, -1), k=12)
    if p["arms"]:
        for e in (-1, 1):
            loop = bend([[e * 0.2, seat - 0.075, 0.06], [e * 0.285, seat - 0.05, 0.07], [e * 0.31, seat + 0.1, 0.11], [e * 0.3, seat + 0.205, 0.09], [e * 0.295, seat + 0.215, -0.06], [e * 0.29, seat + 0.13, -0.14], [e * 0.27, seat - 0.02, -0.06], [e * 0.2, seat - 0.075, -0.04]], 7)
            s.beam(k, loop, 0.03, 0.02, up=(e, 0.05, 0), k=12)


# ---------- lamps ----------


@archetype(
    "dome_light",
    "Lighting",
    "fixture",
    params=dict(width=num(0.33, 0.2, 0.6, "Diameter."), glow=num(0.55, 0, 3, "Strength in a bake.")),
    slots=dict(ring="metal.steel", bowl="light"),
    nominal=lambda p: (p["width"], p["width"], 0, 0),
    ceiling=True,
    collides=False,
)
def dome_light(s, p):
    """The flush lamp of American bedrooms: a bowl of opal glass in a stepped metal ring."""
    r = p["width"] / 2
    profile = [(0, 0.99), (0.018, 1.0), (0.03, 0.985), (0.036, 0.94), (0.052, 0.925), (0.056, 0.89)]
    s.tube("metal.steel", [[0, -y, 0] for y, _ in profile], [r * k for _, k in profile], 48)
    a = np.linspace(0, pi / 2, 9)
    bowl_ = [(0.05 + 0.062 * sin(t), 0.875 * cos(t)) for t in a[:-1]] + [(0.1125, 0.05)]
    s.tube("light", [[0, -y, 0] for y, _ in bowl_], [r * k for _, k in bowl_], 40)
    if p["glow"]:
        s.glow((-r * 0.3, -0.13, 0), (r * 0.3, -0.13, 0), 3.2, p["glow"], -1, "#ffe2b8")


@archetype(
    "gooseneck_lamp",
    "Lighting",
    "prop",
    params=dict(height=num(0.4, 0.25, 0.7), reach=num(0.2, 0.08, 0.4, "From the foot to the shade.")),
    slots=dict(metal="metal.steel", bulb="light"),
    nominal=lambda p: (0.15, 0.15 + p["reach"], 0, p["reach"] / 2),
    loose=True,
)
def gooseneck_lamp(s, p):
    """A desk lamp with a heavy round foot, a bent neck and a small spun shade. It looks towards local +Z."""
    h, f, m = p["height"], p["reach"], "metal.steel"
    s.tube(m, [[0, y, 0] for y in (0, 0.004, 0.012, 0.02, 0.026)], [0.074, 0.075, 0.074, 0.055, 0.016], 40)
    neck = bend([[0, 0.02, 0], [0, h * 0.4, -0.022], [0, h * 0.78, -0.015], [0, h * 0.98, f * 0.25], [0, h, f * 0.6], [0, h * 0.95, f * 0.8]], 9)
    s.tube(m, neck, 0.0062, 12)
    a, b = np.array([0, h * 0.965, f * 0.72]), np.array([0, h * 0.965 - 0.115, f * 0.72 + 0.085])
    way = [(0, 0.018), (0.1, 0.03), (0.3, 0.038), (0.45, 0.045), (0.62, 0.062), (0.85, 0.073), (1, 0.076)]
    s.tube(m, [a + (b - a) * t for t, _ in way], [r for _, r in way], 36)
    n = (b - a) / np.linalg.norm(b - a)
    s.tube("light", [b + n * 0.0005, b + n * 0.002], [0.068, 0.066], 32)


@archetype(
    "vanity_bar",
    "Lighting",
    "fixture",
    params=dict(width=num(0.62, 0.3, 1.6), centre=num(2.12, 1.6, 2.6), glow=num(0.7, 0, 3)),
    slots=dict(metal="metal.chrome", shade="light"),
    nominal=lambda p: (p["width"], 0.11, 0, 0.055),
    collides=False,
)
def vanity_bar(s, p):
    """A long shade of opal glass over a bathroom mirror, in slim metal bands."""
    w, y = p["width"], p["centre"]
    s.box("metal.chrome", 0, y, 0.012, w * 0.55, 0.1, 0.022, 0.003)
    s.box("light", 0, y, 0.068, w - 0.02, 0.105, 0.075, 0.016, 4)
    for x in np.linspace(-w / 2 + 0.006, w / 2 - 0.006, 5):
        s.box("metal.chrome", x, y, 0.068, 0.007, 0.111, 0.082, 0.002)
    if p["glow"]:
        s.glow((-w / 2, y - 0.02, 0.13), (w / 2, y - 0.02, 0.13), 2.4, p["glow"], -1, "#ffd9a4")


# ---------- bath ----------


@archetype(
    "slab_vanity",
    "Bath",
    "fixture",
    params=dict(
        width=num(1.18, 0.6, 2.4), depth=num(0.53, 0.42, 0.65), height=num(0.84, 0.76, 0.95),
        drawer_side=side("right", "End with the drawers."), drawer_width=num(0.36, 0, 0.8), mirror_top=num(2.05, 1.4, 2.5),
    ),
    slots=dict(counter="stone.counter", bowl="ceramic.white", tap="metal.chrome", fronts="joinery.white", pulls="metal.steel", dark="metal.graphite", glass="mirror"),
    nominal=lambda p: (p["width"], p["depth"], 0, p["depth"] / 2),
    supports=lambda p: {"top": (0, p["height"], p["depth"] / 2)},
    handed=dict(drawers=lambda p: sign(p["drawer_side"]) if p["drawer_width"] else 0),
    inventory=lambda p: {"basin": 1},
)  # fmt: skip
def slab_vanity(s, p):
    """A bathroom cabinet with flush white fronts on bar pulls: two doors under the basin, a stack of drawers, a stone top with an oval basin, and a frameless mirror."""
    w, d, top, t, e = p["width"], p["depth"], p["height"], 0.03, sign(p["drawer_side"])
    white, dw = "joinery.white", p["drawer_width"]
    x0 = -e * dw / 2
    z = d / 2 + 0.02
    wide, deep = min(0.46, w - dw - 0.12), 0.33
    oval_basin(s, "stone.counter", "ceramic.white", w, d, top, t, x0, z, wide, deep, 0.13)
    s.box("stone.counter", 0, top + 0.05, 0.01, w, 0.1, 0.02, 0.002)
    with s.frame(x0, top, z - deep / 2 - 0.05):
        tap(s, dict(height=0.13))
    h, kick, f = top - t, 0.09, d - 0.03
    for a in (-w / 2 + 0.01, w / 2 - 0.01):
        s.box(white, a, (h + kick) / 2, f / 2, 0.018, h - kick, f, 0.001)
    s.box(white, 0, kick + 0.01, f / 2, w - 0.04, 0.018, f - 0.02)
    s.box("metal.graphite", 0, kick / 2, f - 0.07, w - 0.02, kick, 0.016)
    s.box("metal.graphite", 0, (h + kick) / 2, f - 0.004, w - 0.04, h - kick - 0.004, 0.004)
    room = w - 0.004 - dw
    rows = [(0.155, 1), (h - kick - 0.155, 2)]
    y = h
    for tall, count in rows:
        y -= tall
        each = room / count
        for i in range(count):
            x = x0 - room / 2 + each * (i + 0.5)
            s.box(white, x, y + tall / 2, f + 0.009, each - 0.004, tall - 0.004, 0.018, 0.0015)
            if count == 2:
                pull(s, x + (1 if i == 0 else -1) * (each / 2 - 0.045), y + tall - 0.12, f + 0.018, 0.13, True)
    if dw:
        with s.feature("drawers"):
            x, y = e * (w / 2 - dw / 2 - 0.002), h
            for tall in np.array([0.2, 0.27, 0.27, 0.26]) * (h - kick):
                y -= tall
                s.box(white, x, y + tall / 2, f + 0.009, dw - 0.004, tall - 0.004, 0.018, 0.0015)
                pull(s, x, y + tall / 2, f + 0.018, 0.13)
    y0, y1 = top + 0.13, p["mirror_top"]
    s.box("mirror", 0, (y0 + y1) / 2, 0.004, w - 0.03, y1 - y0, 0.006, 0.001)
    looking_glass(s, 0, (y0 + y1) / 2, 0.0075, w - 0.034, y1 - y0 - 0.004)


def oval_basin(s, stone, ceramic, w, d, top, thick, x, z, wide, deep, depth):
    """A slab from z = 0 to its depth with an oval hole, and an undermounted oval bowl that is a little wider than the hole."""
    y, m = top - thick / 2, 0.03
    x0, x1, z0, z1 = x - wide / 2 - m, x + wide / 2 + m, z - deep / 2 - m, z + deep / 2 + m
    for a, b, c, e in ((-w / 2, x0, 0, d), (x1, w / 2, 0, d), (x0, x1, 0, z0), (x0, x1, z1, d)):
        s.box(stone, (a + b) / 2, y, (c + e) / 2, b - a, thick, e - c)
    corner = [np.arctan2(e * (z1 - z), f * (x1 - x)) % (2 * pi) for e, f in ((1, 1), (1, -1), (-1, -1), (-1, 1))]
    a = np.unique(np.r_[np.linspace(0, 2 * pi, 49), corner])
    c, n = np.cos(a), np.sin(a)
    out = 1 / np.maximum(abs(c) / (x1 - x), abs(n) / (z1 - z))

    def rim(rx, rz, h):
        return np.stack([x + rx * c, np.full(len(a), h), z + rz * n], 1)

    flat = np.stack([rim(wide / 2, deep / 2, top), np.stack([x + out * c, np.full(len(a), top), z + out * n], 1)])
    s.patch(stone, flat, np.broadcast_to([0.0, 1, 0], flat.shape), flat[..., [0, 2]])
    edge = np.stack([rim(wide / 2, deep / 2, top - thick), rim(wide / 2, deep / 2, top)])
    inward = np.stack([-c / wide, 0 * c, -n / deep], 1)
    s.patch(stone, edge, np.stack([inward] * 2) / np.linalg.norm(inward, axis=1)[None, :, None], np.stack([np.stack([a * 0.2, a * 0 + h], 1) for h in (0, thick)]))
    # Under the slab, with its rim behind the stone.
    r, y0 = wide / 2 + 0.018, top - thick - depth
    outer = [(0.3 * r, 0), (0.62 * r, 0.12 * depth), (0.86 * r, 0.42 * depth), (0.97 * r, 0.75 * depth), (r, depth - 0.0005)]
    s.vessel("basin", ceramic, x, y0, z, outer, ratio=deep / wide, wall=0.009, k=48)
    s.disc("metal.chrome", x, y0 + 0.0105, z, 0.024, 0.003)


def pull(s, x, y, z, long, upright=False):
    """A round bar on two short posts."""
    with s.frame(x, y, z, roll=pi / 2 if upright else 0):
        s.rod("metal.steel", [-long / 2, 0, 0.028], [long / 2, 0, 0.028], 0.005, k=12)
        for e in (-1, 1):
            s.rod("metal.steel", [e * long * 0.36, 0, 0], [e * long * 0.36, 0, 0.028], 0.004, k=8)
