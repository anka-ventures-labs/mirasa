"""What lies on the ground outside: low houses with roofs, trees, courts and pitches, roads with cars, and the land to the horizon.

A city seen from the tenth floor is mostly roofs and tree tops. ``ground`` lists what is known to lie
there, each a patch of a ``kind`` with its corners. ``land: city`` fills the rest with houses. All of it is
drawn from numbers and a fixed seed and shows no real place. What it is made of comes from ``plan.LOCAL``.
"""

from math import cos, hypot, pi, radians, sin

import numpy as np

from .plan import LOCAL, local

# Flat kinds are one patch of colour. ``trees``, ``garden`` and ``houses`` also stand up from it.
FLAT = ("basketball", "court", "earth", "lawn", "paving", "pitch", "road", "water", "yard")
# Their pictures. A straight road shows its lanes, and a yard is paving with buses and cars on it.
FLOORS = ("court", "lawn", "road", "earth", "lanes", "pitch", "basketball", "land")
PLAIN = ("paving", "water")
# Those with lines on them, which run along the longer side.
MARKED = ("basketball", "court", "lanes", "pitch")
KINDS = (*FLAT, "garden", "houses", "trees")
# How far houses are drawn, in heights of the eye, and the least and most metres.
REACH, NEAREST, FARTHEST = 3.3, 150, 300
# Metres kept free around the home itself, whose own building is not known, and the grounds of a tower.
OWN, GROUNDS = 14, 42
# The painted roofs of a city are solid from 16.5 degrees below the horizon on, that many heights of the eye away. The near ground ends at 180 metres.
SKIRT, NEAR_GROUND = 3.38, 180
# A place in the picture of roofs from above that is street.
STREET = 27.5 / 240
FRONTS, ROOFS, LEAVES = 6, 7, 2
# The open country: how far it goes, the size of its picture on the ground, and where it is drawn. Whatever stands
# on the ground is brought to 136 metres at the most.
HORIZON, TILE, BEHIND = 3120, 260, 145
# The group of all that lies flat. The player draws it in the order in which it was made, each piece over the ones before, and
# behind whatever stands. So pieces may lie on each other in one plane.
GROUND = "ground"
RED, BLUE = 5, 6
# Kinds of roof by name, and the pictures they are drawn from. ``mixed`` comes last and is the place's own.
ROOF_KINDS = dict(red=[RED], tiles=[RED], blue=[BLUE], sheet=[BLUE], grey=[0, 1, 2, 3], flat=[0, 1, 2, 3], mixed=None)
CARS = 5
CELL, WIDE = 128, 256
# Below this height of the eye one sees under the crowns of trees.
LOW = 20


def regions(top):
    """Where the pictures of these things lie in an atlas, in a band of 512 rows from ``top``."""
    small = [*(f"front{i}" for i in range(FRONTS)), "side0", "side1", *(f"roof{i}" for i in range(ROOFS)), *(f"leaf{i}" for i in range(LEAVES)),
             *(f"car{i}" for i in range(CARS)), *PLAIN]  # fmt: skip
    found = {name: (i % 16 * CELL, top + i // 16 * CELL, CELL, CELL) for i, name in enumerate(small)}
    return found | {name: (i * WIDE, top + 256, WIDE, WIDE) for i, name in enumerate(FLOORS)}


# ---------- pictures ----------

def pictures(rng, noise, place=LOCAL, city=False):
    """Each region's picture in linear light, as (name, rows by columns by RGBA). ``place`` is what ``plan.local`` found,
    and in a ``city`` the far ground is roofs in place of fields."""
    pick = lambda name, i: place[name][i % len(place[name])]  # noqa: E731
    n = CELL - 16

    def plain(tone, size=n, rough=0.06):
        return np.array(tone) * np.clip(1 + rough * noise(rng, size, size, (12, 12)), 0.6, 1.4)[..., None]

    def out(im):
        return np.dstack([im, np.zeros(im.shape[:2])]).astype("f4")

    for i in range(FRONTS):
        tone = pick("walls", i)
        im, storeys = plain(tone, rough=0.03), 3 + i % 2
        glow, step = np.zeros((n, n)), n / storeys
        for k in range(storeys):
            a, b = int(k * step), int((k + 1) * step)
            im[a : a + 3] *= 0.7
            if k == storeys - 1 and place["shops"]:
                # The shop or garage at the foot.
                im[a + 8 : b, 10:-10] = [0.16, 0.17, 0.18]
                im[a + 5 : a + 12, 4:-4] = [[0.34, 0.16, 0.12], [0.16, 0.26, 0.20], [0.40, 0.38, 0.33]][i % 3]
            elif (i + k) % 3 == 0:
                im[a + 7 : b - 4, 8:-8] = [0.13, 0.14, 0.15]
                im[b - 14 : b - 3, 8:-8] = [0.34, 0.34, 0.33]
            else:
                for left in (12, n // 2 + 6):
                    im[a + 9 : b - 9, left : left + n // 2 - 18] = [0.12, 0.15, 0.18]
                    im[a + 9 : b - 9, left + n // 4 - 10 : left + n // 4 - 8] = [0.4, 0.4, 0.4]
                    # One in three has its lamps on at night.
                    if (5 * i + 3 * k + (left > 12)) % 7 < 2:
                        glow[a + 10 : b - 10, left + 1 : left + n // 2 - 19] = 0.5 + 0.1 * (i % 4)
        yield f"front{i}", np.dstack([im, glow]).astype("f4")
    for i, tone in enumerate(([0.55, 0.53, 0.48], [0.42, 0.40, 0.37])):
        im = plain(tone, rough=0.08)
        im *= np.linspace(1.05, 0.8, n)[:, None, None]
        for a, b in ((22, 30), (22, 74), (60, 52)):
            im[a : a + 14, b : b + 10] = [0.13, 0.15, 0.17]
        yield f"side{i}", out(im)
    for i in range(ROOFS):
        tone = place["tiles"] if i == RED else place["sheet"] if i == BLUE else pick("flat_roofs", i)
        im = plain(tone, rough=0.1)
        if i in (RED, BLUE):
            # Courses of tiles or the folds of sheet metal, down the slope.
            im *= (0.86 + 0.24 * (np.arange(n) / 7 % 1))[:, None, None] if i == RED else (0.86 + 0.24 * (np.arange(n) / 6 % 1))[None, :, None]
        else:
            # A parapet and the shade it throws.
            im[:5] = im[-5:] = np.array(tone) * 1.35
            im[:, :5] = im[:, -5:] = np.array(tone) * 1.35
            im[5:11, 5:-5] *= 0.6
        yield f"roof{i}", out(im)
    for i in range(LEAVES):
        tone = pick("leaves", i)
        # Light from above: a crown is dark at its foot.
        im = plain(tone, rough=0.0) * np.clip(1 + 0.4 * noise(rng, n, n, (16, 16)) + 0.25 * noise(rng, n, n, (40, 40)), 0.35, 2)[..., None]
        yield f"leaf{i}", out(im * np.linspace(1.35, 0.4, n)[:, None, None])
    for i in range(CARS):
        tone = pick("cars", i)[:3]
        # Seen from above: a roof between two screens. The lower half is its side.
        im = np.empty((n, n, 3))
        im[:] = tone
        for a, b in ((int(0.16 * n), int(0.30 * n)), (int(0.76 * n), int(0.86 * n))):
            im[: n // 2, a:b] = [0.05, 0.06, 0.07]
        im[n // 2 : int(0.72 * n), int(0.1 * n) : int(0.9 * n)] = [0.05, 0.06, 0.07]
        im[int(0.92 * n) :] *= 0.3
        yield f"car{i}", out(im)
    n = WIDE - 16
    # A building site: bare soil with darker wet places and the tracks of lorries.
    im = plain([0.33, 0.265, 0.195], n, 0.05) * np.clip(1 + 0.14 * noise(rng, n, n, (30, 30)) + 0.12 * noise(rng, n, n, (9, 9)), 0.5, 1.5)[..., None]
    v, u = np.mgrid[:n, :n] / n
    for at, bend in ((0.3, 0.12), (0.62, -0.1), (0.8, 0.05)):
        for side in (-0.008, 0.008):
            im[abs(v - at - side - bend * np.sin(3 * u + 9 * at)) < 0.004] *= 0.7
    yield "earth", out(im)
    im = plain([0.17, 0.17, 0.18], n, 0.04)
    along = np.arange(n)
    for at, dashed in ((0.04, False), (0.27, True), (0.5, False), (0.73, True), (0.96, False)):
        row = int(at * n)
        im[row - 1 : row + 1, along % 14 < 6 if dashed else slice(None)] = [0.55, 0.54, 0.50]
    yield "lanes", out(im)
    for name, tone, rough in (("lawn", [0.13, 0.20, 0.07], 0.14), ("paving", [0.42, 0.39, 0.34], 0.05),
                              ("road", [0.17, 0.17, 0.18], 0.05), ("water", [0.10, 0.17, 0.18], 0.05)):
        im = plain(tone, CELL - 16 if name in PLAIN else n, rough)
        if name == "lawn":
            im *= np.clip(1 + 0.2 * noise(rng, n, n, (70, 70)), 0.6, 1.5)[..., None]
        yield name, out(im)
    # A tennis court in its fence, 36 by 18 metres with 23.8 by 11 of play.
    im = plain([0.12, 0.27, 0.12], n, 0.03)
    u = (np.arange(n) + 0.5) / n * 36.6 - 18.3
    v = (np.arange(n) + 0.5) / n * 18.3 - 9.15
    V, U = np.meshgrid(v, u, indexing="ij")
    im[(abs(U) < 11.9) & (abs(V) < 5.5)] = [0.10, 0.17, 0.33]
    line = (abs(abs(U) - 11.9) < 0.13) & (abs(V) < 5.5) | (abs(abs(V) - 5.45) < 0.09) & (abs(U) < 11.9)
    line |= (abs(abs(V) - 4.1) < 0.09) & (abs(U) < 11.9) | (abs(abs(U) - 6.4) < 0.1) & (abs(V) < 4.1) | (abs(V) < 0.07) & (abs(U) < 6.4)
    im[line] = [0.6, 0.62, 0.6]
    im[(abs(U) < 0.1) & (abs(V) < 5.9)] = [0.05, 0.05, 0.05]
    yield "court", out(im)
    # A football pitch of artificial grass, mown in stripes, with its lines. 44 by 24 metres to the fence.
    im = plain([0.10, 0.21, 0.05], n, 0.05)
    u = (np.arange(n) + 0.5) / n * 44 - 22
    v = (np.arange(n) + 0.5) / n * 24 - 12
    V, U = np.meshgrid(v, u, indexing="ij")
    im[(np.floor((U + 22) / 4.4) % 2 == 0)] *= [1.75, 1.5, 1.7]
    out_to = hypot_of(U, V)
    line = (abs(abs(U) - 20.3) < 0.16) & (abs(V) < 10.6) | (abs(abs(V) - 10.5) < 0.13) & (abs(U) < 20.4) | (abs(U) < 0.15) & (abs(V) < 10.5)
    line |= abs(out_to - 3) < 0.15
    for e in (-1, 1):
        line |= (abs(hypot_of(U - e * 20.3, V) - 6.2) < 0.15) & (abs(U) < 20.3)
    im[line] = [0.62, 0.66, 0.6]
    yield "pitch", out(im)
    # A basketball court, 32 by 19 metres with 28 by 15 of play.
    im = plain([0.10, 0.20, 0.13], n, 0.03)
    u = (np.arange(n) + 0.5) / n * 32 - 16
    v = (np.arange(n) + 0.5) / n * 19 - 9.5
    V, U = np.meshgrid(v, u, indexing="ij")
    im[(abs(U) < 14) & (abs(V) < 7.5)] = [0.07, 0.20, 0.42]
    im[(abs(U) > 8.2) & (abs(U) < 14) & (abs(V) < 2.45)] = [0.30, 0.13, 0.08]
    line = (abs(abs(U) - 14) < 0.1) & (abs(V) < 7.5) | (abs(abs(V) - 7.45) < 0.08) & (abs(U) < 14) | (abs(U) < 0.09) & (abs(V) < 7.5)
    line |= abs(hypot_of(U, V) - 1.8) < 0.09
    line |= (abs(abs(V) - 2.45) < 0.08) & (abs(U) > 8.2) & (abs(U) < 14) | (abs(abs(U) - 8.2) < 0.09) & (abs(V) < 2.45)
    line |= (abs(hypot_of(abs(U) - 12.4, V) - 6.75) < 0.09) & (abs(U) < 14)
    im[line] = [0.62, 0.62, 0.6]
    yield "basketball", out(im)
    im = np.empty((n, n, 3))
    if city:
        # Roofs from far above, a pixel to the metre: rows back to back, streets between them and a few trees.
        im[:] = [0.2, 0.2, 0.2]
        kinds = mix(place["mixed"])
        for a in range(2, n - 20, 30):
            for back in (0, 12):
                b = 2
                while b < n - 12:
                    wide = rng.integers(5, 10)
                    if rng.random() < 0.9:
                        roof = kinds[rng.integers(len(kinds))]
                        tone = place["tiles"] if roof == RED else place["sheet"] if roof == BLUE else pick("flat_roofs", roof)
                        im[a + back : a + back + 11, b : b + wide - 1] = np.array(tone) * rng.uniform(0.75, 1.15)
                    else:
                        im[a + back + 2 : a + back + 9, b : b + wide - 1] = pick("leaves", 0)
                    b += wide
        yield "land", out(im)
        return
    # Farmland from far above: parcels of several greens, the rows of trees between them and a few tracks.
    cuts = lambda k: np.r_[0, np.sort(rng.choice(np.arange(3, 37), k, replace=False)) * 6, n]  # noqa: E731
    rows = cuts(6)
    for a, b in zip(rows[:-1], rows[1:]):
        cols = cuts(4)
        for c, d in zip(cols[:-1], cols[1:]):
            im[a:b, c:d] = pick("fields", rng.choice(5, p=[0.3, 0.2, 0.25, 0.08, 0.17]))
            if rng.random() < 0.55:
                im[a:b, max(0, c - 2) : c + 2] = [0.06, 0.10, 0.045]
        im[max(0, a - 2) : a + 2] = [0.06, 0.10, 0.045] if rng.random() < 0.7 else [0.30, 0.28, 0.23]
    yield "land", out(im * np.clip(1 + 0.16 * noise(rng, n, n, (50, 50)) + 0.12 * noise(rng, n, n, (12, 12)), 0.5, 1.6)[..., None])


def hypot_of(u, v):
    return np.sqrt(u * u + v * v)


# ---------- places ----------


def within(points, corners):
    """Whether points lie in a polygon, by crossings."""
    x, z = np.asarray(points, float).T
    inside = np.zeros(len(x), bool)
    for (a, b), (c, d) in zip(corners, np.roll(corners, -1, 0)):
        if b != d:
            inside ^= ((b > z) != (d > z)) & (x < (c - a) * (z - b) / (d - b) + a)
    return inside


def reaches(points, corners, margin):
    """Within a polygon or nearer to its outline than ``margin``."""
    p, near = np.asarray(points, float), within(points, corners)
    for a, b in zip(np.asarray(corners, float), np.roll(corners, -1, 0)):
        t = np.clip((p - a) @ (b - a) / max((b - a) @ (b - a), 1e-9), 0, 1)
        near |= np.linalg.norm(p - a - t[:, None] * (b - a), axis=1) < margin
    return near


def nearest(corners):
    """How near to the anchor a patch comes."""
    if within([[0, 0]], corners)[0]:
        return 0.0
    a = np.asarray(corners, float)
    way = np.roll(a, -1, 0) - a
    t = np.clip(-(a * way).sum(1) / np.maximum((way**2).sum(1), 1e-9), 0, 1)
    return float(np.linalg.norm(a + way * t[:, None], axis=1).min())


def beyond(p):
    """Points of the ground, from BEHIND on drawn there in the same direction: behind all that stands on it."""
    far = np.linalg.norm(p[..., [0, 2]], axis=-1)
    return p * np.minimum(1, BEHIND / np.maximum(far, 1e-6))[..., None]


def rectangle(xs, zs):
    return np.array([[xs[0], zs[0]], [xs[1], zs[0]], [xs[1], zs[1]], [xs[0], zs[1]]], float)


class Town:
    """Puts things on the ground at height ``y``, below an anchor at zero. ``seen`` says of each spot
    whether any window looks that way."""

    def __init__(self, draw, texels, group, y, seen, place=LOCAL, reach=10.0):
        """``reach`` is how far from the anchor eyes may be. Walls that nobody there can see are left out."""
        self.reach = reach
        self.draw, self.texels, self.group, self.y, self.seen = draw, texels, group, y, seen
        self.place, often = place, np.array([c[3] for c in place["cars"]] + [0] * (CARS - len(place["cars"])), float)
        self.often = often / often.sum()
        self.rng = np.random.default_rng(20262)

    def quad(self, name, corners, out=None, box=(0, 0, 1, 1)):
        p = np.array(corners, float)
        out = np.cross(p[2] - p[0], p[1] - p[0]) if out is None else np.array(out, float)
        self.draw.quad(self.group, p, self.texels(name, *box), p.mean(0) + out, normal=out)

    def patch(self, name, corners, raised=0):
        """A flat piece of any outline without a bend inwards. A court or a pitch turns its picture along its longer side.
        A ``raised`` one stands on piers and is no part of the ground."""
        c, y = np.array(corners, float), self.y + raised
        if name == "road" and len(c) == 4 and np.divide(*width_and_depth(c)) > 3:
            name = "lanes"
        if name in MARKED and len(c) == 4 and np.linalg.norm(c[1] - c[0]) < np.linalg.norm(c[2] - c[1]):
            c = np.roll(c, 1, 0)
        # A road of one lane each way is half of the picture: an edge, dashes in the middle, and an edge.
        u0, v0, u1, v1 = self.texels(name, 0, 0, 1, 0.54 if name == "lanes" and width_and_depth(c)[1] < 14 else 1)
        low, size = c.min(0), np.maximum(np.ptp(c, 0), 1e-6)
        # Small enough that no cell bulges on its way round the eye.
        cell = 6 if raised else max(15, 0.12 * nearest(c))
        for q in [c] if len(c) == 4 else [np.array([c[0], b, (b + d) / 2, d]) for b, d in zip(c[1:-1], c[2:])]:
            wide, deep = (max(1, int(np.ceil(max(np.linalg.norm(q[k + 1] - q[k]), np.linalg.norm(q[k - 2] - q[k - 1])) / cell))) for k in (0, 1))
            a, b = np.meshgrid(np.linspace(0, 1, wide + 1), np.linspace(0, 1, deep + 1))
            p = q[0] * ((1 - a) * (1 - b))[..., None] + q[1] * (a * (1 - b))[..., None] + q[2] * (a * b)[..., None] + q[3] * ((1 - a) * b)[..., None]
            s, v = (a, b) if len(c) == 4 else np.moveaxis((p - low) / size, -1, 0)
            at = np.stack([p[..., 0], 0 * a + y, p[..., 1]], -1)
            self.draw.grid(self.group if raised else GROUND, at if raised else beyond(at), np.stack([u0 + s * (u1 - u0), v0 + v * (v1 - v0)], -1),
                           (0, 0, 0), normal=(0, 1, 0), pull=bool(raised))  # fmt: skip

    def vehicle(self, x, y, z, turn, long=False):
        """A car or a bus as a plain box, its picture on top and round its sides."""
        c, s = cos(turn), sin(turn)
        a, b, h = (5.5, 1.25, 3.1) if long else (2.2, 0.9, 1.45)
        at = lambda u, v, up: [x + c * u - s * v, y + up, z + s * u + c * v]  # noqa: E731
        name = f"car{self.rng.choice(CARS, p=self.often)}"
        self.quad(name, [at(-a, -b, h), at(a, -b, h), at(-a, b, h), at(a, b, h)], (0, 1, 0), (0, 0, 1, 0.5))
        for u, v in ((0, 1), (0, -1), (1, 0), (-1, 0)):
            way = [c * u - s * v, 0, s * u + c * v]
            if x * way[0] + z * way[2] < self.reach:
                p, q = ((-a, v * b), (a, v * b)) if v else ((u * a, -b), (u * a, b))
                self.quad(name, [at(*p, h), at(*q, h), at(*p, 0.1), at(*q, 0.1)], way, (0, 0.5, 1, 1) if v else (0, 0.5, 0.35, 1))

    def middle_line(self, corners):
        """(one end, direction, length, width) of a patch with four corners, along its longer way."""
        c = np.array(corners, float)
        if np.linalg.norm(c[1] - c[0]) + np.linalg.norm(c[3] - c[2]) < np.linalg.norm(c[2] - c[1]) + np.linalg.norm(c[0] - c[3]):
            c = np.roll(c, -1, 0)
        a, b = (c[0] + c[3]) / 2, (c[1] + c[2]) / 2
        length, width = np.linalg.norm(b - a), (np.linalg.norm(c[3] - c[0]) + np.linalg.norm(c[2] - c[1])) / 2
        return a, (b - a) / max(length, 1e-6), length, width

    def traffic(self, corners, blocked, raised=0):
        """Cars in the lanes of a straight road, each on its side."""
        a, way, length, width = self.middle_line(corners)
        lanes, over = max(1, min(4, int(width / 7))), np.array([-way[1], way[0]])
        for k in range(-lanes, lanes):
            u = self.rng.uniform(4, 30)
            while u < length - 4:
                p = a + way * u + over * (k + 0.5) * width / (2 * lanes + 0.4)
                if self.seen(p[None])[0] and not blocked(p[None], 2.5)[0]:
                    self.vehicle(p[0], self.y + raised, p[1], np.arctan2(way[1], way[0]) + (pi if (k < 0) == (self.place["drives"] == "right") else 0), self.rng.random() < self.place["buses"])
                u += 9 + self.rng.exponential(24)

    def parked(self, corners, blocked):
        """Rows of buses and cars with lanes between them."""
        a, way, length, width = self.middle_line(corners)
        c, over, long = np.array(corners, float), np.array([-way[1], way[0]]), True
        v = -width / 2 + 8
        while v < width / 2 - 4:
            for u in np.arange(4, length - 3, 3.6 if long else 2.7):
                p = a + way * u + over * v
                if self.rng.random() < 0.6 and within(p[None], c)[0] and self.seen(p[None])[0] and not blocked(p[None], 3)[0]:
                    self.vehicle(p[0], self.y, p[1], np.arctan2(over[1], over[0]), long)
            v, long = v + (20 if long else 12), not long

    def viaduct(self, corners, height):
        """A road on piers: its deck, the two long sides of it, and what holds it up."""
        a, way, length, width = self.middle_line(corners)
        over, top = np.array([-way[1], way[0]]), self.y + height
        for e in (-1, 1):
            p, q = (a + over * e * width / 2 + way * u for u in (0, length))
            if (p + q) @ over * e < 2 * self.reach:
                self.quad("paving", [[p[0], top + 0.9, p[1]], [q[0], top + 0.9, q[1]], [p[0], top - 1.8, p[1]], [q[0], top - 1.8, q[1]]],
                          [e * over[0], 0, e * over[1]], (0, 0, 1, 0.1))  # fmt: skip
        for u in np.arange(15, length, 32):
            m = a + way * u
            if not self.seen(m[None])[0]:
                continue
            for d, w in ((over, way), (way, over)):
                e = -np.sign(m @ d) or 1
                p, q = m + d * e * 1.5 - w * 1.5, m + d * e * 1.5 + w * 1.5
                self.quad("paving", [[p[0], top - 1.8, p[1]], [q[0], top - 1.8, q[1]], [p[0], self.y, p[1]], [q[0], self.y, q[1]]],
                          [e * d[0], 0, e * d[1]], (0, 0, 0.2, 1))  # fmt: skip

    def tree(self, x, z, size):
        """A crown of rounded heaps, up to three where it is near. Its trunk is out of sight from above, but not from a low floor."""
        rng = self.rng
        name = f"leaf{rng.integers(LEAVES)}"
        first = rng.uniform(0, 2 * pi)
        far = hypot(x, z)
        if self.y > -LOW and far < 120:
            for a, b in ((0.12, 0), (0, 0.12)):
                self.quad("earth", [[x - a, self.y + size, z - b], [x + a, self.y + size, z + b], [x - a, self.y, z - b], [x + a, self.y, z + b]], (b, 0, a), (0, 0, 0.1, 0.1))
        for k in range(1 if far > 120 else 2 if size < 2.6 or far > 60 else 3):
            # Heaps stand round the trunk, the later ones smaller and higher.
            r, turn = size * (0.72 - 0.1 * k), first + 2.2 * k
            at = np.array([x + cos(turn) * size * 0.32, self.y + size * (1.15 + 0.25 * k), z + sin(turn) * size * 0.32])
            around, down = (6, 3) if far > 170 else (8, 5)
            a, b = np.meshgrid(np.linspace(0, 2 * pi, around), np.linspace(pi / 2, -pi / 5, down))
            n = np.stack([np.cos(a) * np.cos(b), np.sin(b), np.sin(a) * np.cos(b)], -1)
            bump = 1 + 0.16 * np.sin(3 * a + k * 2 + x) * np.cos(b)
            u0, v0, u1, v1 = self.texels(name, 0, 0, 1, 1)
            uv = np.stack([u0 + a / (2 * pi) * (u1 - u0), v0 + np.linspace(0, 1, down)[:, None] * np.ones(around) * (v1 - v0)], -1)
            self.draw.grid(self.group, at + n * bump[..., None] * [r, r * 0.8, r], uv, at + [0, 50, 0], normal=n)

    def house(self, x, z, turn, wide, deep, tall, roofs):
        """A narrow town house: its front and back, its party walls, and a flat or a pitched roof."""
        rng, y = self.rng, self.y
        c, s = cos(turn), sin(turn)
        at = lambda u, h, v: [x + c * u - s * v, y + h, z + s * u + c * v]  # noqa: E731
        a, b = wide / 2, deep / 2
        front, side = f"front{rng.integers(FRONTS)}", f"side{rng.integers(2)}"
        for name, u0, v0, u1, v1, out in ((front, -a, b, a, b, (0, 1)), (front, a, -b, -a, -b, (0, -1)),
                                          (side, a, b, a, -b, (1, 0)), (side, -a, -b, -a, b, (-1, 0))):  # fmt: skip
            way = [c * out[0] - s * out[1], 0, s * out[0] + c * out[1]]
            # Nobody in the home sees a wall that turns away from it.
            if x * way[0] + z * way[2] < self.reach:
                self.quad(name, [at(u0, tall, v0), at(u1, tall, v1), at(u0, 0, v0), at(u1, 0, v1)], way)
        roof = roofs[rng.integers(len(roofs))]
        if roof in (RED, BLUE):
            rise, eave = wide * rng.uniform(0.22, 0.36), 0.4
            for e in (-1, 1):
                slope = [at(0, tall + rise, -e * b), at(0, tall + rise, e * b), at(e * (a + eave), tall - 0.1, -e * b), at(e * (a + eave), tall - 0.1, e * b)]
                self.quad(f"roof{roof}", slope, [e * c * rise, a, e * s * rise])
            for e in (-1, 1):
                if (z * c - x * s) * e < self.reach:
                    self.quad(side, [at(0, tall + rise, e * b), at(0, tall + rise, e * b), at(-a, tall, e * b), at(a, tall, e * b)],
                              [-s * e, 0, c * e], (0.4, 0, 0.6, 0.1))  # fmt: skip
            return
        self.quad(f"roof{roof}", [at(-a, tall, -b), at(a, tall, -b), at(-a, tall, b), at(a, tall, b)], (0, 1, 0))
        if rng.random() < 0.6:
            # A stair head or a sheet over the terrace.
            u, v, h = a * rng.uniform(0.45, 0.95), b * rng.uniform(0.2, 0.4), rng.uniform(1.8, 2.8)
            w = b - v if rng.random() < 0.5 else v - b
            lid = f"roof{[RED, BLUE, 1][rng.integers(3)]}"
            self.quad(lid, [at(-u, tall + h, w - v), at(u, tall + h, w - v), at(-u, tall + h, w + v), at(u, tall + h, w + v)], (0, 1, 0))
            for f, out in ((v, (0, 1)), (-v, (0, -1))):
                way = [-s * out[1], 0, c * out[1]]
                if x * way[0] + z * way[2] < self.reach:
                    self.quad(side, [at(-u, tall + h, w + f), at(u, tall + h, w + f), at(-u, tall, w + f), at(u, tall, w + f)], way, (0, 0, 1, 0.15))

    def houses(self, corners, clear, roofs, turn=None, storeys=None):
        """Terraces back to back between streets with trees, inside a polygon."""
        rng, c, house = self.rng, np.array(corners, float), self.place["house"]
        storeys = storeys or house["storeys"]
        # From half a kilometre one sees roofs, not houses: far quarters are drawn from fewer, larger ones.
        coarse = min(3.2, max(1.0, np.linalg.norm(c, axis=1).min() / 150))
        turn = radians(rng.uniform(-14, 14)) if turn is None else turn
        ahead, over = np.array([cos(turn), sin(turn)]), np.array([-sin(turn), cos(turn)])
        u0, u1, v0, v1 = (c @ ahead).min(), (c @ ahead).max(), (c @ over).min(), (c @ over).max()
        spots, trees, v = [], [], v0 + rng.uniform(2, 6)
        while v < v1:
            deep, street = rng.uniform(*house["deep"]) * coarse, rng.uniform(*house["street"]) * coarse
            for back in (0, 1):
                u, lane = u0 + rng.uniform(0, 6), rng.integers(7, 14)
                while u < u1:
                    wide, lane = rng.uniform(*house["wide"]) * coarse, lane - 1
                    if lane < 0:
                        u, lane = u + rng.uniform(4, 7), rng.integers(7, 14)
                        trees.append((u - 2.5, v + deep, rng.uniform(1.6, 2.6)))
                    own = deep * rng.uniform(0.82, 1)
                    # Each front stands at its street, whatever is behind the house.
                    mid = v + own / 2 if not back else v + 2 * deep - own / 2
                    spots.append((u + wide / 2, mid, wide - 0.05, own, house["storey_m"] * rng.integers(storeys[0], storeys[1] + 1) + rng.uniform(0, 1.2)))
                    if rng.random() < 0.22:
                        trees.append((u, v - street / 2 if not back else v + 2 * deep + street / 2, rng.uniform(1.5, 2.7)))
                    u += wide
            v += 2 * deep + street
        place = lambda items: np.array([i[0] * ahead + i[1] * over for i in items]).reshape(-1, 2)  # noqa: E731
        for items, build, gap in ((spots, lambda p, i: self.house(*p, turn, *i[2:], roofs), 7.0), (trees, lambda p, i: self.tree(*p, i[2]), 2.0)):
            at = place(items)
            if not len(at):
                continue
            good = within(at, c) & self.seen(at) & ~clear(at, gap)
            if items is spots:
                # A town house never stands alone between a court and a garden.
                near = np.linalg.norm(at[:, None] - at[None, good], axis=2) < 17 * coarse
                good &= near.sum(1) > 4
            for p, item, ok in zip(at, items, good):
                if ok:
                    build(p, item)

    def wood(self, corners, clear, every):
        """Trees over a patch, about ``every`` metres apart."""
        c, rng = np.array(corners, float), self.rng
        every *= max(1.0, np.linalg.norm(c, axis=1).min() / 110)
        low, high = c.min(0), c.max(0)
        a, b = np.meshgrid(np.arange(low[0], high[0] + every, every), np.arange(low[1], high[1] + every, every))
        at = np.stack([a.ravel(), b.ravel()], 1) + rng.uniform(-0.4, 0.4, (a.size, 2)) * every
        for x, z in at[within(at, c) & self.seen(at) & ~clear(at, 3.5)]:
            self.tree(x, z, min(max(4.0, 0.55 * every), max(1.8, every * rng.uniform(0.45, 0.65))))

    def floor(self):
        """The ground around the home: nine tiles, every other one mirrored, so that no seam shows."""
        u0, v0, u1, v1 = self.texels("near", 0, 0, 1, 1)
        wide = 2 * NEAR_GROUND / 3
        for i in range(3):
            for j in range(3):
                (a, b), (c, d) = ([(k + t - 1.5) * wide for t in (0, 1)] for k in (i, j))
                u, v = ((u0, u1) if i % 2 == 0 else (u1, u0)), ((v0, v1) if j % 2 == 0 else (v1, v0))
                self.draw.quad(GROUND, [[a, self.y, c], [b, self.y, c], [a, self.y, d], [b, self.y, d]], (u[0], v[0], u[1], v[1]), (0, 0, 0), (0, 1, 0), False)

    def land(self, until=None, start=0):
        """Farmland to where the painted hills begin. In a city the roofs far below, from ``start``, where houses end, ``until`` where
        the painted ones begin."""
        u0, v0, u1, v1 = self.texels("land", 0, 0, 1, 1)
        # Fine tiles near by, and beyond a kilometre larger ones around them.
        tiles = [(TILE, i, j) for i in range(-4, 4) for j in range(-4, 4)]
        tiles += [(4 * TILE, i, j) for i in range(-3, 3) for j in range(-3, 3) if max(abs(i + 0.5), abs(j + 0.5)) > 1]
        for size, i, j in tiles:
            cells = 10 if size == TILE and max(abs(i + 0.5), abs(j + 0.5)) < 1 else 5
            a, b = np.meshgrid(np.linspace(0, 1, cells + 1), np.linspace(0, 1, cells + 1))
            x, z = (i + a) * size, (j + b) * size
            far = np.hypot(x, z)
            if far.min() > (until or HORIZON) or far.max() < 100:
                continue
            if until:
                x, z, far = (v * np.minimum(1, until / np.maximum(far, 1e-6)) for v in (x, z, far))
            if not self.seen(np.stack([x.ravel(), z.ravel()], 1)).any():
                continue
            # Every other tile is mirrored, so that the parcels run on across the seams.
            s, t = (1 - a if i % 2 else a), (1 - b if j % 2 else b)
            if until:
                # Between houses that stand there it is a street.
                s, t = np.where(far < start, 0.5, s), np.where(far < start, STREET, t)
            p = beyond(np.stack([x, 0 * x + self.y, z], -1))
            self.draw.grid(GROUND, p, np.stack([u0 + s * (u1 - u0), v0 + t * (v1 - v0)], -1), (0, 0, 0), normal=(0, 1, 0), pull=False)

    def hedges(self, clear):
        """Rows of trees all over the farmland."""
        rng = self.rng
        for _ in range(280):
            far, turn = 210 * 8 ** rng.random(), rng.uniform(0, 2 * pi)
            at, across = far * np.array([cos(turn), sin(turn)]), np.array([-sin(turn), cos(turn)])
            wide, tall = rng.uniform(0.1, 0.35) * far, rng.uniform(5, 9)
            ends = np.array([at - across * wide / 2, at, at + across * wide / 2])
            if self.seen(ends).all() and not clear(ends, 6).any():
                self.row_of_trees(at, across, wide, tall)

    def row_of_trees(self, at, across, wide, tall):
        """The tops of a wood or a hedge seen from far off: a strip that faces the home."""
        rng, n = self.rng, 9
        s = np.linspace(-0.5, 0.5, n)
        top = tall * np.clip(0.85 + 0.1 * rng.normal(size=n), 0.65, 1.1) * np.clip(8 * (0.5 - abs(s)), 0.3, 1)
        u0, v0, u1, v1 = self.texels(f"leaf{rng.integers(LEAVES)}", 0, 0, 1, 1)
        foot = at + across * (wide * s)[:, None]
        p = np.stack([np.stack([foot[:, 0], self.y + h, foot[:, 1]], 1) for h in (top, 0 * top)])
        u, v = np.meshgrid(u0 + (s + 0.5) * (u1 - u0), [v0, v1])
        self.draw.grid(self.group, p, np.stack([u, v], -1), (0, 0, 0), normal=(-at[0], hypot(*at), -at[1]))


def lay(draw, spec, texels, group, y, seen, home, country=False, reach=10.0):
    """Everything on the ground of one view, what lies there from the bottom up. ``home`` is the footprint that stays free,
    ``country`` carries the land on to the horizon, and ``reach`` is how far from the anchor eyes may be."""
    place = local(spec)[0]
    town, items, mixed = Town(draw, texels, group, y, seen, place, reach), spec.get("ground", []), mix(place["mixed"])
    walls = [reach for reach in (rectangle(b["x"], b["z"]) for b in spec.get("boxes", []))]

    def clear(others):
        def test(points, margin):
            taken = reaches(points, home, OWN + margin)
            for shape in walls:
                taken |= reaches(points, shape, margin)
            for shape in others:
                taken |= reaches(points, shape, margin)
            return taken
        return test

    flats, grounds = [item["corners"] for item in items if item["kind"] in FLAT], []
    city, out_to = spec.get("land") == "city", np.clip(-y * REACH, NEAREST, FARTHEST)
    if country:
        # A field ends at the land, and the ground of a city goes on between its houses.
        if not city:
            town.land()
        town.floor()
        if city and -y * SKIRT > NEAR_GROUND:
            town.land(-y * SKIRT, out_to)
    if city and y < -25:
        # A tower stands in a garden of its own, not among the houses.
        (a, b), (c, d) = np.array(home).min(0) - GROUNDS, np.array(home).max(0) + GROUNDS
        grounds = [rectangle((a, c), (b, d))]
        town.patch("lawn", grounds[0])
    for item in items:
        kind, corners = item["kind"], item["corners"]
        raised = item.get("height", 0) if kind == "road" and len(corners) == 4 else 0
        town.patch({"garden": "lawn", "trees": "lawn", "houses": "road", "yard": "paving"}.get(kind, kind), corners, raised)
        if raised:
            town.viaduct(corners, raised)
        if kind == "road" and len(corners) == 4 and np.divide(*width_and_depth(corners)) > 3:
            town.traffic(corners, clear([]), raised)
        elif kind == "yard" and len(corners) == 4:
            town.parked(corners, clear([]))
        if kind == "houses":
            town.houses(corners, clear(flats), ROOF_KINDS[item.get("roofs", "mixed")] or mixed, storeys=item.get("storeys"))
        elif kind in ("trees", "garden"):
            town.wood(corners, clear(flats), 5.0 if kind == "trees" else 10.0)
    taken = [item["corners"] for item in items]
    if country and not city:
        town.hedges(clear(taken))
    if city:
        for ground in grounds:
            town.wood(ground, clear(taken), 9.0)
        a = np.arange(12) * pi / 6
        town.houses(np.stack([np.cos(a), np.sin(a)], 1) * out_to, clear(taken + grounds), mixed)


def mix(counts):
    """One roof to draw from for each that is counted."""
    flat = [0, 1, 1, 2, 3, 4]
    return [flat[i % 6] for i in range(counts.get("flat", 0))] + [RED] * counts.get("tiles", 0) + [BLUE] * counts.get("sheet", 0)


def width_and_depth(corners):
    """Mean lengths of the two pairs of sides of a four-cornered patch, long one first."""
    c = np.array(corners, float)
    a, b, d, e = (hypot(*(c[(i + 1) % 4] - c[i])) for i in range(4))
    return tuple(sorted(((a + d) / 2, (b + e) / 2), reverse=True))
