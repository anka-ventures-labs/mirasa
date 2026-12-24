"""Draw what one sees out of the windows of a room that is high up, from plain data: a few planes and one atlas.

Everything is measured in metres from ``anchor``, the middle of where eyes are: x to the right, y up, -z ahead. Nothing here takes part
in the light of the room. ``plan.py`` says what the data may hold.
"""

from math import cos, radians, sin

import numpy as np

from ..solids.piece import Piece, grid_faces
from . import atlas, pictures, town
from .plan import check, local

# From here on a drawn neighbour is brought nearer along the line of sight, so that no camera has to see far
# and the order stays. What stands infinitely far ends up at CLOSE + ROOM, and the far ground right behind it.
CLOSE, ROOM = 110, 26
# The skyline stands well behind them all: it follows the eye almost entirely, and what is nearer does not.
RADIUS = 420
# How far away the painted skyline is, for how little it moves with the eye.
SKYLINE = 4000
# What is drawn: the skyline, what lies on the ground, all that stands on it, the haze below it all, and boxes that only throw shadows.
FAR, NEAR, PLAIN, SHADE = "far", "near", "plain", "shade"
GROUPS = (FAR, town.GROUND, NEAR, PLAIN, SHADE)
GENERIC = {
    "azimuth": [-60, 60], "elevation": [-19, 11],
}  # fmt: skip
TONES = dict(red="roof5", tiles="roof5", blue="roof6", sheet="roof6", grey="roof2", flat="roof2")


class View:
    """What ``outlook`` made: ``parts``, lists of pieces by group, ``picture``, the atlas as rows by columns by RGBA,
    and ``about``, what the player must know."""

    def __init__(self, parts, picture, about):
        self.parts, self.picture, self.about = parts, picture, about

    @property
    def triangles(self):
        return {group: sum(len(p[3]) // 3 for p in pieces) for group, pieces in self.parts.items()}


class Planes:
    """Draws textured quads around the anchor. ``turn`` degrees turn all of them from -z to the right."""

    def __init__(self, at, regions, turn=0):
        self.parts = {group: [] for group in GROUPS}
        self.at, self.atlas = np.array(at, float), regions
        a = radians(turn)
        self.turn = np.array([[cos(a), 0, -sin(a)], [0, 1, 0], [sin(a), 0, cos(a)]])

    def grid(self, group, p, uv, toward, normal=None, pull=True):
        """A patch of points relative to the anchor. ``toward`` is what it faces. A ``normal``, one or one
        for each point, lets the player shade it by the sun."""
        h, w = p.shape[:2]
        p = nearer(p.reshape(-1, 3)) if normal is not None and pull else p.reshape(-1, 3)
        i = grid_faces(h, w)
        a, b, c = (p[i[k::3]] for k in range(3))
        face = np.cross(b - a, c - a)
        if (face * (np.asarray(toward) - a)).sum() < 0:
            i = grid_faces(h, w, True)
        n = np.asarray(toward, float) - p
        if normal is not None:
            n = np.broadcast_to(np.asarray(normal, float).reshape(-1, 3), p.shape)
        n = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-6)
        self.parts[group].append(Piece((p @ self.turn.T + self.at).astype("f"), (n @ self.turn.T).astype("f"),
                                       uv.reshape(-1, 2).astype("f"), i, width=w, finish=f"outlook.{group}"))  # fmt: skip

    def quad(self, group, corners, box, toward, normal=None, pull=True):
        """Corners run top left, top right, bottom left, bottom right in the texture."""
        u0, v0, u1, v1 = box
        self.grid(
            group,
            np.array(corners, float).reshape(2, 2, 3),
            np.array([[[u0, v0], [u1, v0]], [[u0, v1], [u1, v1]]], float),
            toward,
            normal,
            pull,
        )


def nearer(p):
    """Points beyond CLOSE, drawn in the same direction but inside the backdrop."""
    far = np.linalg.norm(p[:, [0, 2]], axis=1)
    pulled = CLOSE + ROOM * (1 - np.exp(-(far - CLOSE) / 160))
    return p * np.where(far > CLOSE, pulled / np.maximum(far, 1e-6), 1)[:, None]


def texels(name, u0=0.0, v0=0.0, u1=1.0, v1=1.0, regions=None):
    """Atlas coordinates of a part of one region."""
    at, (W, H) = regions
    x, y, w, h = atlas.inner(at[name])
    return (x + u0 * w) / W, (y + v0 * h) / H, (x + u1 * w) / W, (y + v1 * h) / H


def backdrop(draw, azimuth, elevation, reach=90):
    """The skyline strip on a cylinder, carried on by reflection past its two ends."""
    a = np.linspace(-reach, reach, 61)
    e = np.linspace(elevation[1], elevation[0], 7)
    span = azimuth[1] - azimuth[0]
    t = np.abs(((a - azimuth[0]) / span) % 2)
    t = np.where(t > 1, 2 - t, t)
    u0, v0, u1, v1 = texels("far", regions=draw.atlas)
    A, E = np.radians(np.meshgrid(a, e))
    p = np.stack([np.sin(A), np.tan(E), -np.cos(A)], -1) * RADIUS
    v = np.linspace(v0, v1, len(e))[:, None] * np.ones(len(a))
    draw.grid(FAR, p, np.stack([u0 + t * (u1 - u0) + v * 0, v], -1), (0, 0, 0))


def ground_haze(draw, drop):
    """Below and beside the picture there is only haze, never a hole."""
    y, r = -drop - 12, 700
    draw.quad(PLAIN, [[-r, y, -r], [r, y, -r], [-r, y, r], [r, y, r]], (0, 0, 1, 1), (0, 0, 0))


def solid(draw, group, xs, zs, ys, boxes=None, lit=False):
    """The four sides and the roof of a box. ``lit`` when the player shades it by the sun."""
    (a, b), (c, d), (l, h) = xs, zs, ys
    out = np.array([(a + b) / 2, (l + h) / 2, (c + d) / 2])
    box = boxes or (0, 0, 1, 1)
    sides = [
        [[a, h, d], [b, h, d], [a, l, d], [b, l, d]],
        [[a, h, c], [b, h, c], [a, l, c], [b, l, c]],
        [[a, h, c], [a, h, d], [a, l, c], [a, l, d]],
        [[b, h, c], [b, h, d], [b, l, c], [b, l, d]],
        [[a, h, c], [b, h, c], [a, h, d], [b, h, d]],
    ]
    for side in sides:
        side = np.array(side, float)
        draw.quad(group, side, box, side.mean(0) * 2 - out, side.mean(0) - out if lit else None)


def massing(draw, spec, drop=1e9):
    """Neighbours as boxes, each clad in one of the plan's own ``faces`` or a plain one.

    A facade shows as many storeys as the box is high, and whoever looks down on a box sees its roof.
    The ground is flat, so no foot is drawn below it: a far one would hang in front of the land."""
    faces = spec.get("faces", [])
    for item in spec.get("boxes", []):
        low, high = max(item["y"][0], min(-drop, item["y"][1] - 1)), item["y"][1]
        which = item.get("face", 0)
        storey, wide = (faces[which]["storey_m"], faces[which]["width_m"]) if faces else (3.2, 26.0)
        (a, b), (c, d) = item["x"], item["z"]
        corners = [(a, d), (b, d), (b, c), (a, c)]
        middle = np.array([(a + b) / 2, 0, (c + d) / 2])
        for (x0, z0), (x1, z1) in zip(corners, corners[1:] + corners[:1]):
            run = np.hypot(x1 - x0, z1 - z0)
            across = max(1, round(run / wide))
            storeys = max(1, round((high - low) / storey))
            # From the top down, four storeys of the picture at a time and what is left at the foot.
            cuts = [*range(0, storeys, 4), storeys]
            for i in range(across):
                for upper, lower in zip(cuts[:-1], cuts[1:]):
                    f, g = i / across, (i + 1) / across
                    y0, y1 = high - (high - low) * lower / storeys, high - (high - low) * upper / storeys
                    p = [[x0 + (x1 - x0) * t, y, z0 + (z1 - z0) * t]
                         for y in (y1, y0) for t in (f, g)]  # fmt: skip
                    out = (np.array([(x0 + x1) / 2, 0, (z0 + z1) / 2]) - middle) * [abs(z1 - z0) < 1e-9, 0, abs(x1 - x0) < 1e-9]
                    draw.quad(NEAR, p, texels(f"wing{which}", 0, 0.004, 1, atlas.UPPER * (lower - upper) / 4 - 0.004, draw.atlas), np.mean(p, 0) + out, normal=out)
        solid(draw, SHADE, (a, b), (c, d), (low, high))
        cover(draw, item, f"wing{which}")


def cover(draw, item, wall):
    """The roof of a neighbour: flat with what stands on such roofs, or folded into ``ridges``."""
    (a, b), (c, d), high = item["x"], item["z"], item["y"][1]
    shape, long = item.get("roof", {}), b - a >= d - c
    name, rise, ridges = TONES[shape.get("tone", "grey")], shape.get("rise", 0), shape.get("ridges", 1)
    at = lambda u, y, v: [u, y, v] if long else [v, y, u]  # noqa: E731
    (u0, u1), (v0, v1) = ((a, b), (c, d)) if long else ((c, d), (a, b))
    tile = lambda *box: texels(name, *box, regions=draw.atlas)  # noqa: E731
    if not rise:
        if high > 6:
            return
        cells = [np.linspace(p, q, 1 + max(1, min(8, round((q - p) / 25)))) for p, q in ((u0, u1), (v0, v1))]
        for p, q in zip(cells[0][:-1], cells[0][1:]):
            for e, f in zip(cells[1][:-1], cells[1][1:]):
                draw.quad(NEAR, [at(p, high, e), at(q, high, e), at(p, high, f), at(q, high, f)], tile(0.12, 0.12, 0.88, 0.88), (0, high + 50, 0), (0, 1, 0))
        # Stair heads and machine rooms, one for each 500 square metres, never the same twice nor by chance.
        for k in range(min(8, int((b - a) * (d - c) / 500))):
            u, v = u0 + (u1 - u0) * (0.13 + 0.618 * k % 0.78), v0 + (v1 - v0) * (0.2 + 0.382 * (k + 1) % 0.6)
            x, _, z = at(u, 0, v)
            solid(draw, NEAR, (x - 2.4, x + 2.4), (z - 1.8, z + 1.8), (high, high + 2.6), texels("side0", 0.6, 0, 1, 0.15, draw.atlas), True)
        return
    # One ridge runs along the building. Several run across it, side by side.
    if ridges == 1:
        at = lambda u, y, v: [v, y, u] if long else [u, y, v]  # noqa: E731
        (u0, u1), (v0, v1) = (v0, v1), (u0, u1)
    step = (u1 - u0) / ridges
    for k in range(ridges):
        left, top, right = (u0 + step * (k + t) for t in (0, 0.5, 1))
        for foot, e in ((left, -1), (right, 1)):
            way = at(e * rise, step / 2, 0)
            draw.quad(NEAR, [at(top, high + rise, v0), at(top, high + rise, v1), at(foot, high, v0), at(foot, high, v1)], tile(), np.array(at(top, high, (v0 + v1) / 2)) + way, way)
        for v, e in ((v0, -1), (v1, 1)):
            p = [at(top, high + rise, v), at(top, high + rise, v), at(left, high, v), at(right, high, v)]
            draw.quad(NEAR, p, texels(wall, 0.02, 0.01, 0.1, 0.03, draw.atlas), np.mean(p, 0) + at(0, 0, e), at(0, 0, e))


def outlook(plan):
    """The view that a plan describes, as a View."""
    odd = check(plan)
    drop, turn = float(plan["height"]), float(plan.get("turn", 0))
    draw = Planes(plan["anchor"], atlas.regions(plan), turn)
    backdrop(draw, GENERIC["azimuth"], GENERIC["elevation"], 180)
    ground_haze(draw, drop)
    massing(draw, plan, drop)
    # Windows and the home are given in the room's own axes, what stands outside in the outside's.
    room = draw.turn[np.ix_([0, 2], [0, 2])]
    views = [(np.array(w["at"], float), np.array(w["way"], float) / np.hypot(*w["way"])) for w in plan.get("windows", [])]

    def seen(points):
        # Whoever leans out over a rail sees a little behind it too.
        if not views:
            return np.ones(len(points), bool)
        return np.any([(np.asarray(points) @ room.T - at) @ way > -25 for at, way in views], 0)

    reach = max([10.0] + [float(np.hypot(*at)) + 2 for at, _ in views])
    home = np.array(plan.get("home", town.rectangle((-5, 5), (-5, 5))), float) @ room
    town.lay(draw, plan, lambda name, *box: texels(name, *box, regions=draw.atlas), NEAR, -drop, seen, home, True, reach)
    about = dict(schema="anka.outlook/1", anchor=[float(v) for v in draw.at], radius=RADIUS, close=CLOSE, room=ROOM, drop=drop, skyline=SKYLINE,
                 land=plan.get("land", "country"), invented=local(plan)[1], remarks=odd)  # fmt: skip
    return View(draw.parts, pictures.illustration(plan), about)
