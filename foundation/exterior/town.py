"""What lies on the ground outside an illustrated view: low houses with roofs, trees, courts and roads.

A city seen from the tenth floor is mostly roofs and tree tops. ``ground`` lists what a home's photos show
there, each a patch of a ``kind`` with its corners. ``land: city`` fills the rest with houses. All of it is
drawn from numbers and a fixed seed, shows no real place and holds no photograph.
"""

from math import cos, hypot, pi, radians, sin

import numpy as np

# Flat kinds are one patch of colour. ``trees``, ``garden`` and ``houses`` also stand up from it.
FLAT = ("basketball", "court", "earth", "lawn", "paving", "pitch", "road", "water", "yard")
# Their pictures. A straight road shows its lanes, and a yard is paving with buses and cars on it.
FLOORS = ("court", "lawn", "road", "earth", "lanes", "pitch", "basketball", "land")
PLAIN = ("paving", "water")
# Those with lines on them, which run along the longer side.
MARKED = ("basketball", "court", "lanes", "pitch")
KINDS = (*FLAT, "garden", "houses", "trees")
# How far houses are drawn, in heights of the eye: to where the painted skyline has its foot.
REACH, NEAREST, FARTHEST = 3.3, 150, 300
# Metres kept free around the home itself, whose own building is not known, and the grounds of a tower.
OWN, GROUNDS = 14, 42
FRONTS, ROOFS, LEAVES = 6, 7, 2
# The open country: how far it goes, the size of its picture on the ground, and where it is drawn. The
# backdrop stands at 140 metres, and whatever stands on the ground is brought to 136 at the most.
HORIZON, TILE, BEHIND = 3120, 260, 137
RED, BLUE = 5, 6
CARS = 5
CELL, WIDE = 128, 256


def regions(top):
    """Where the pictures of these things lie in an atlas, in a band of 512 rows from ``top``."""
    small = [*(f"front{i}" for i in range(FRONTS)), "side0", "side1", *(f"roof{i}" for i in range(ROOFS)), *(f"leaf{i}" for i in range(LEAVES)),
             *(f"car{i}" for i in range(CARS)), *PLAIN]  # fmt: skip
    found = {name: (i % 16 * CELL, top + i // 16 * CELL, CELL, CELL) for i, name in enumerate(small)}
    return found | {name: (i * WIDE, top + 256, WIDE, WIDE) for i, name in enumerate(FLOORS)}


# ---------- pictures ----------

WALLS = ([0.62, 0.58, 0.48], [0.66, 0.65, 0.62], [0.55, 0.50, 0.40], [0.48, 0.52, 0.54], [0.60, 0.47, 0.36], [0.70, 0.68, 0.60])
TOPS = ([0.40, 0.40, 0.41], [0.50, 0.49, 0.46], [0.33, 0.34, 0.36], [0.45, 0.41, 0.36], [0.30, 0.36, 0.30], [0.42, 0.17, 0.11], [0.20, 0.29, 0.40])


def pictures(rng, noise):
    """Each region's picture in linear light, as (name, rows by columns by RGBA)."""
    n = CELL - 16

    def plain(tone, size=n, rough=0.06):
        return np.array(tone) * np.clip(1 + rough * noise(rng, size, size, (12, 12)), 0.6, 1.4)[..., None]

    def out(im):
        return np.dstack([im, np.zeros(im.shape[:2])]).astype("f4")

    for i, tone in enumerate(WALLS):
        im, storeys = plain(tone, rough=0.03), 3 + i % 2
        step = n / storeys
        for k in range(storeys):
            a, b = int(k * step), int((k + 1) * step)
            im[a : a + 3] *= 0.7
            if k == storeys - 1:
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
        yield f"front{i}", out(im)
    for i, tone in enumerate(([0.55, 0.53, 0.48], [0.42, 0.40, 0.37])):
        im = plain(tone, rough=0.08)
        im *= np.linspace(1.05, 0.8, n)[:, None, None]
        for a, b in ((22, 30), (22, 74), (60, 52)):
            im[a : a + 14, b : b + 10] = [0.13, 0.15, 0.17]
        yield f"side{i}", out(im)
    for i, tone in enumerate(TOPS):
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
    for i, tone in enumerate(([0.105, 0.165, 0.055], [0.075, 0.130, 0.060])):
        # Light from above: a crown is dark at its foot.
        im = plain(tone, rough=0.0) * np.clip(1 + 0.4 * noise(rng, n, n, (16, 16)) + 0.25 * noise(rng, n, n, (40, 40)), 0.35, 2)[..., None]
        yield f"leaf{i}", out(im * np.linspace(1.35, 0.4, n)[:, None, None])
    for i, tone in enumerate(([0.72, 0.72, 0.70], [0.42, 0.43, 0.45], [0.05, 0.05, 0.06], [0.42, 0.06, 0.04], [0.50, 0.40, 0.08])):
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
    # Farmland from far above: parcels of several greens, the rows of trees between them and a few tracks.
    im = np.empty((n, n, 3))
    cuts = lambda k: np.r_[0, np.sort(rng.choice(np.arange(3, 37), k, replace=False)) * 6, n]  # noqa: E731
    rows = cuts(6)
    for a, b in zip(rows[:-1], rows[1:]):
        cols = cuts(4)
        for c, d in zip(cols[:-1], cols[1:]):
            im[a:b, c:d] = np.array([[0.13, 0.20, 0.07], [0.17, 0.22, 0.08], [0.10, 0.16, 0.06], [0.22, 0.22, 0.12], [0.08, 0.13, 0.05]][rng.choice(5, p=[0.3, 0.2, 0.25, 0.08, 0.17])])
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


def beyond(p):
    """Points of the far ground, drawn in the same direction but behind all that stands on it."""
    far = np.linalg.norm(p[..., [0, 2]], axis=-1)
    pulled = BEHIND + 2.6 * (1 - np.exp(-(far - BEHIND) / 400))
    return p * np.where(far > BEHIND, pulled / np.maximum(far, 1e-6), 1)[..., None]


def rectangle(xs, zs):
    return np.array([[xs[0], zs[0]], [xs[1], zs[0]], [xs[1], zs[1]], [xs[0], zs[1]]], float)


class Town:
    """Puts things on the ground at height ``y``, below an anchor at zero. ``seen`` says of each spot
    whether any window looks that way."""

    def __init__(self, draw, texels, group, y, seen):
        self.draw, self.texels, self.group, self.y, self.seen = draw, texels, group, y, seen
        self.rng = np.random.default_rng(20262)

    def quad(self, name, corners, out=None, box=(0, 0, 1, 1)):
        p = np.array(corners, float)
        out = np.cross(p[2] - p[0], p[1] - p[0]) if out is None else np.array(out, float)
        self.draw.quad(self.group, p, self.texels(name, *box), p.mean(0) + out, normal=out)

    def patch(self, name, corners, lift):
        """A flat piece of any convex outline. A court or a pitch turns its picture along its longer side."""
        c, y = np.array(corners, float), self.y + lift
        if name == "road" and len(c) == 4 and np.divide(*width_and_depth(c)) > 3:
            name = "lanes"
        if len(c) == 4:
            if name in MARKED and np.linalg.norm(c[1] - c[0]) < np.linalg.norm(c[2] - c[1]):
                c = np.roll(c, 1, 0)
            cells = 6
            a, b = np.meshgrid(np.linspace(0, 1, cells + 1), np.linspace(0, 1, cells + 1))
            p = c[0] * ((1 - a) * (1 - b))[..., None] + c[1] * (a * (1 - b))[..., None] + c[2] * (a * b)[..., None] + c[3] * ((1 - a) * b)[..., None]
            u0, v0, u1, v1 = self.texels(name, 0, 0, 1, 1)
            self.draw.grid(self.group, np.stack([p[..., 0], 0 * a + y, p[..., 1]], -1), np.stack([u0 + a * (u1 - u0), v0 + b * (v1 - v0)], -1),
                           (0, 0, 0), normal=(0, 1, 0))  # fmt: skip
            return
        low, size = c.min(0), np.maximum(np.ptp(c, 0), 1e-6)
        u0, v0, u1, v1 = self.texels(name, 0, 0, 1, 1)
        for b, d in zip(c[1:-1], c[2:]):
            tri = np.array([c[0], b, (b + d) / 2, d])[[0, 1, 3, 2]]
            t = (tri - low) / size
            self.draw.grid(self.group, np.stack([tri[:, 0], 0 * t[:, 0] + y, tri[:, 1]], 1).reshape(2, 2, 3),
                           np.stack([u0 + t[:, 0] * (u1 - u0), v0 + t[:, 1] * (v1 - v0)], 1).reshape(2, 2, 2), (0, 0, 0), normal=(0, 1, 0))  # fmt: skip

    def vehicle(self, x, y, z, turn, long=False):
        """A car or a bus as a plain box, its picture on top and round its sides."""
        c, s = cos(turn), sin(turn)
        a, b, h = (5.5, 1.25, 3.1) if long else (2.2, 0.9, 1.45)
        at = lambda u, v, up: [x + c * u - s * v, y + up, z + s * u + c * v]  # noqa: E731
        name = f"car{self.rng.choice(CARS, p=[0.4, 0.2, 0.2, 0.12, 0.08])}"
        self.quad(name, [at(-a, -b, h), at(a, -b, h), at(-a, b, h), at(a, b, h)], (0, 1, 0), (0, 0, 1, 0.5))
        for u, v in ((0, 1), (0, -1), (1, 0), (-1, 0)):
            way = [c * u - s * v, 0, s * u + c * v]
            if x * way[0] + z * way[2] < 0:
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

    def traffic(self, corners, lift, blocked):
        """Cars in the lanes of a straight road, on the right."""
        a, way, length, width = self.middle_line(corners)
        lanes, over = max(1, min(4, int(width / 7))), np.array([-way[1], way[0]])
        for k in range(-lanes, lanes):
            u = self.rng.uniform(4, 30)
            while u < length - 4:
                p = a + way * u + over * (k + 0.5) * width / (2 * lanes + 0.4)
                if self.seen(p[None])[0] and not blocked(p[None], 2.5)[0]:
                    self.vehicle(p[0], self.y + lift, p[1], np.arctan2(way[1], way[0]) + (pi if k < 0 else 0), self.rng.random() < 0.08)
                u += 9 + self.rng.exponential(24)

    def parked(self, corners, lift, blocked):
        """Rows of buses and cars with lanes between them."""
        a, way, length, width = self.middle_line(corners)
        c, over, long = np.array(corners, float), np.array([-way[1], way[0]]), True
        v = -width / 2 + 8
        while v < width / 2 - 4:
            for u in np.arange(4, length - 3, 3.6 if long else 2.7):
                p = a + way * u + over * v
                if self.rng.random() < 0.6 and within(p[None], c)[0] and self.seen(p[None])[0] and not blocked(p[None], 3)[0]:
                    self.vehicle(p[0], self.y + lift, p[1], np.arctan2(over[1], over[0]), long)
            v, long = v + (20 if long else 12), not long

    def viaduct(self, corners, lift, height):
        """A road on piers: its deck, the two long sides of it, and what holds it up."""
        a, way, length, width = self.middle_line(corners)
        over, top = np.array([-way[1], way[0]]), self.y + lift + height
        for e in (-1, 1):
            p, q = (a + over * e * width / 2 + way * u for u in (0, length))
            if (p + q) @ over * e < 0:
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
        """A crown of rounded heaps, up to three where it is near. Its trunk is out of sight from above."""
        rng = self.rng
        name = f"leaf{rng.integers(LEAVES)}"
        first = rng.uniform(0, 2 * pi)
        far = hypot(x, z)
        for k in range(1 if far > 120 else 2 if size < 2.6 or far > 60 else 3):
            # Heaps stand round the trunk, the later ones smaller and higher.
            r, turn = size * (0.72 - 0.1 * k), first + 2.2 * k
            at = np.array([x + cos(turn) * size * 0.32, self.y + size * (1.15 + 0.25 * k), z + sin(turn) * size * 0.32])
            around, down = (6, 3) if far > 250 else (8, 5)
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
            # Nobody in the home sees a wall that turns away from it. A visitor walks a few metres.
            if x * way[0] + z * way[2] < 10:
                self.quad(name, [at(u0, tall, v0), at(u1, tall, v1), at(u0, 0, v0), at(u1, 0, v1)], way)
        roof = roofs[rng.integers(len(roofs))]
        if roof in (RED, BLUE):
            rise, eave = wide * rng.uniform(0.22, 0.36), 0.4
            for e in (-1, 1):
                slope = [at(0, tall + rise, -e * b), at(0, tall + rise, e * b), at(e * (a + eave), tall - 0.1, -e * b), at(e * (a + eave), tall - 0.1, e * b)]
                self.quad(f"roof{roof}", slope, [e * c * rise, a, e * s * rise])
            for e in (-1, 1):
                if (z * c - x * s) * e < 10:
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
                if x * way[0] + z * way[2] < 10:
                    self.quad(side, [at(-u, tall + h, w + f), at(u, tall + h, w + f), at(-u, tall, w + f), at(u, tall, w + f)], way, (0, 0, 1, 0.15))

    def houses(self, corners, clear, roofs, turn=None, storeys=(2, 5)):
        """Terraces back to back between streets with trees, inside a polygon."""
        rng, c = self.rng, np.array(corners, float)
        # From half a kilometre one sees roofs, not houses: far quarters are drawn from fewer, larger ones.
        coarse = min(2.5, max(1.0, np.linalg.norm(c, axis=1).min() / 200))
        turn = radians(rng.uniform(-14, 14)) if turn is None else turn
        ahead, over = np.array([cos(turn), sin(turn)]), np.array([-sin(turn), cos(turn)])
        u0, u1, v0, v1 = (c @ ahead).min(), (c @ ahead).max(), (c @ over).min(), (c @ over).max()
        spots, trees, v = [], [], v0 + rng.uniform(2, 6)
        while v < v1:
            deep, street = rng.uniform(11, 15) * coarse, rng.uniform(5, 8) * coarse
            for back in (0, 1):
                u, lane = u0 + rng.uniform(0, 6), rng.integers(7, 14)
                while u < u1:
                    wide, lane = rng.uniform(4.2, 7.0) * coarse, lane - 1
                    if lane < 0:
                        u, lane = u + rng.uniform(4, 7), rng.integers(7, 14)
                        trees.append((u - 2.5, v + deep, rng.uniform(1.6, 2.6)))
                    own = deep * rng.uniform(0.82, 1)
                    # Each front stands at its street, whatever is behind the house.
                    mid = v + own / 2 if not back else v + 2 * deep - own / 2
                    spots.append((u + wide / 2, mid, wide - 0.05, own, 3.3 * rng.integers(storeys[0], storeys[1] + 1) + rng.uniform(0, 1.2)))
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
        every *= max(1.0, np.linalg.norm(c, axis=1).min() / 160)
        low, high = c.min(0), c.max(0)
        a, b = np.meshgrid(np.arange(low[0], high[0] + every, every), np.arange(low[1], high[1] + every, every))
        at = np.stack([a.ravel(), b.ravel()], 1) + rng.uniform(-0.4, 0.4, (a.size, 2)) * every
        for x, z in at[within(at, c) & self.seen(at) & ~clear(at, 3.5)]:
            self.tree(x, z, min(max(4.0, 0.55 * every), max(1.8, every * rng.uniform(0.45, 0.65))))

    def country(self, clear):
        """Farmland from where the near ground ends to where the painted hills begin, with rows of trees.

        Everything far off stands on it. It is drawn behind whatever stands there, see ``beyond``."""
        u0, v0, u1, v1 = self.texels("land", 0, 0, 1, 1)
        # Fine tiles near by, and beyond a kilometre larger ones around them.
        tiles = [(TILE, i, j) for i in range(-4, 4) for j in range(-4, 4)]
        tiles += [(4 * TILE, i, j) for i in range(-3, 3) for j in range(-3, 3) if max(abs(i + 0.5), abs(j + 0.5)) > 1]
        for size, i, j in tiles:
            cells = 10 if size == TILE and max(abs(i + 0.5), abs(j + 0.5)) < 1 else 5
            a, b = np.meshgrid(np.linspace(0, 1, cells + 1), np.linspace(0, 1, cells + 1))
            x, z = (i + a) * size, (j + b) * size
            far = np.hypot(x, z)
            if far.min() > HORIZON or far.max() < 100:
                continue
            if not self.seen(np.stack([x.ravel(), z.ravel()], 1)).any():
                continue
            # Every other tile is mirrored, so that the parcels run on across the seams.
            s, t = (1 - a if i % 2 else a), (1 - b if j % 2 else b)
            p = beyond(np.stack([x, 0 * x + self.y - 0.6, z], -1))
            self.draw.grid(self.group, p, np.stack([u0 + s * (u1 - u0), v0 + t * (v1 - v0)], -1), (0, 0, 0), normal=(0, 1, 0), pull=False)
        rng = self.rng
        for _ in range(420):
            far, turn = 210 * 8 ** rng.random(), rng.uniform(0, 2 * pi)
            at, across = far * np.array([cos(turn), sin(turn)]), np.array([-sin(turn), cos(turn)])
            wide, tall = rng.uniform(0.1, 0.35) * far, rng.uniform(5, 9)
            ends = np.array([at - across * wide / 2, at, at + across * wide / 2])
            if self.seen(ends).all() and not clear(ends, 6).any():
                self.row_of_trees(at, across, wide, tall)

    def row_of_trees(self, at, across, wide, tall):
        """The tops of a wood or a hedge seen from far off: a strip that faces the home."""
        rng, n = self.rng, 17
        s = np.linspace(-0.5, 0.5, n)
        top = tall * np.clip(0.85 + 0.1 * rng.normal(size=n), 0.65, 1.1) * np.clip(12 * (0.5 - abs(s)), 0.3, 1)
        u0, v0, u1, v1 = self.texels(f"leaf{rng.integers(LEAVES)}", 0, 0, 1, 1)
        foot = at + across * (wide * s)[:, None]
        p = np.stack([np.stack([foot[:, 0], self.y + h, foot[:, 1]], 1) for h in (top, 0 * top)])
        u, v = np.meshgrid(u0 + (s + 0.5) * (u1 - u0), [v0, v1])
        self.draw.grid(self.group, p, np.stack([u, v], -1), (0, 0, 0), normal=(-at[0], hypot(*at), -at[1]))


def lay(draw, spec, texels, group, y, seen, home, country=False):
    """Everything on the ground of one view. ``home`` is the footprint that stays free, and ``country``
    carries the open land on to the horizon."""
    town, items = Town(draw, texels, group, y, seen), spec.get("ground", [])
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

    flats = [item["corners"] for item in items if item["kind"] in FLAT]
    for i, item in enumerate(items):
        kind, corners, lift = item["kind"], item["corners"], 0.2 + 0.12 * i
        raised = item.get("height", 0) if kind == "road" and len(corners) == 4 else 0
        town.patch({"garden": "lawn", "trees": "lawn", "houses": "road", "yard": "paving"}.get(kind, kind), corners, lift + raised)
        if raised:
            town.viaduct(corners, lift, raised)
        if kind == "road" and len(corners) == 4 and np.divide(*width_and_depth(corners)) > 3:
            town.traffic(corners, lift + raised, clear([]))
        elif kind == "yard" and len(corners) == 4:
            town.parked(corners, lift, clear([]))
        if kind == "houses":
            roofs = dict(red=[RED], blue=[BLUE], grey=[0, 1, 2, 3], mixed=MIXED)[item.get("roofs", "mixed")]
            town.houses(corners, clear(flats), roofs, storeys=item.get("storeys", (2, 5)))
        elif kind in ("trees", "garden"):
            town.wood(corners, clear(flats), 5.0 if kind == "trees" else 10.0)
    if country and spec.get("land") != "city":
        town.country(clear([item["corners"] for item in items]))
    if spec.get("land") == "city":
        taken, grounds = [item["corners"] for item in items], []
        if y < -25:
            # A tower stands in a garden of its own, not among the houses.
            (a, b), (c, d) = np.array(home).min(0) - GROUNDS, np.array(home).max(0) + GROUNDS
            grounds = [rectangle((a, c), (b, d))]
            town.patch("lawn", grounds[0], 0.1)
            town.wood(grounds[0], clear(taken), 9.0)
        a = np.arange(12) * pi / 6
        everywhere = np.stack([np.cos(a), np.sin(a)], 1) * np.clip(-y * REACH, NEAREST, FARTHEST)
        town.houses(everywhere, clear(taken + grounds), MIXED)


# Flat roofs are the rule, and about a third are red tiles or blue sheet.
MIXED = [0, 1, 1, 2, 3, 4, RED, RED, RED, BLUE]


def width_and_depth(corners):
    """Mean lengths of the two pairs of sides of a four-cornered patch, long one first."""
    c = np.array(corners, float)
    a, b, d, e = (hypot(*(c[(i + 1) % 4] - c[i])) for i in range(4))
    return tuple(sorted(((a + d) / 2, (b + e) / 2), reverse=True))
