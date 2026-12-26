"""Lightmap charts: unwrapping, packing, seams, gutters and the numbers in the files.

Every lit piece of a scene becomes one chart, a rectangle of texels in metres. A grid keeps
its rows and columns, a fan is projected on its own plane, so the mapping inside a triangle
is exactly the one the player interpolates. The first and last sample of a chart lie on the
texel centres of its edges: ``uv = (x0 + 0.5 + s * (w - 1)) / size``.

Two tiers come from one bake. The Web chart is planned first with ``w`` samples per axis and
the native one takes ``2 w - 1``, so both share their end points and every second native
sample is a Web sample. Each tier is packed on its own page set with its own UV2.

A page is a lossless linear RGBA8 image. RGB is the square root of sky, lamp and pool light
over one scale per channel, alpha is how open the nearest 35 cm are. The tint page holds the
colour of the bounce with a largest channel of one, and sky and lamp are what that channel
receives, so tint times light is the light that was baked. The tint page has half the size, which is safe because every padded chart starts and ends on an even texel.
"""

from collections import defaultdict

import numpy as np

# Texels per metre on the Web, native has twice the intervals. A full page lowers the aim for
# structure down to the floor, and for all other things down to LEAST + 0.55 of the way.
FLOOR = 45.0
AIM = dict(structure=64.0, other=42.0)
LEAST = 12.0
TIERS = dict(web=dict(size=2048, gutter=2), native=dict(size=4096, gutter=4))
DRAFT = dict(size=1024, gutter=2)
# Channels of a baked chart.
SKY, LAMP, POOL, NEAR = 3, 4, 5, 6
CHANNELS = 7
LUMA = np.array([0.2126, 0.7152, 0.0722], "f4")
# Beside a lit strip a few texels are a thousand times brighter than the ceiling above them.
# One scale serves a whole page, so they would leave the ceiling six of its 255 codes, and it
# would show as patches with hard edges. Lamps and pools are taken as they are up to the first
# number and never pass the second, which is white on any screen where lamps shine with 1.
KNEE = {LAMP: (0.6, 1.5), POOL: (1.0, 2.0)}
# Farther out a 32 bit number cannot hold the millimetres that rays start off a surface.
FARTHEST = 2000.0


def norm(v):
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-10)


# ---------- one surface ----------


def same_faces(one, two):
    """Whether two indices list the same triangles, whatever comes first."""
    def order(i):
        i = np.asarray(i).reshape(-1, 3)
        i = np.take_along_axis(i, (i.argmin(1)[:, None] + np.arange(3)) % 3, 1)
        return i[np.lexsort(i.T)]

    return np.array_equal(order(one), order(two))


class Patch:
    """One piece of the scene, parametrised in metres.

    ``piece`` is (corners, normals, anything, triangle index): a grid of ``width`` corners per
    row, or a fan round its first corner, which has width 0. It may carry ``width``, ``wall``,
    the thickness behind it, and ``body``, shared by the pieces of one solid. ``group`` is the
    mesh it will be part of, ``finish`` names its colour. ``moving`` marks a group that can
    leave its place, so nothing else may keep its shadow."""

    def __init__(self, piece, group, finish, moving=False):
        self.piece, self.group, self.finish = piece, group, finish
        # A tuple, so that no name of a group can be taken for the room itself.
        self.scope = ("moving", group) if moving else "static"
        p, n, _, i = piece
        self.p, self.n, i = np.array(p, "f8"), np.array(n, "f8"), np.array(i).ravel()
        self.wall = getattr(piece, "wall", 0.0)
        self.w = getattr(piece, "width", int(i[2]) if len(i) > 2 else 0)
        self._accept(i)
        self.faces = i.reshape(-1, 3)
        a, b, c = (self.p[self.faces[:, k]] for k in range(3))
        face = np.cross(b - a, c - a)
        self.area = float(np.linalg.norm(face, axis=1).sum() / 2)
        self.sign = 1.0 if (face * self.n[self.faces].sum(1)).sum() >= 0 else -1.0
        if self.w:
            grid = self.p.reshape(-1, self.w, 3)
            self.s, self.t = self._run(grid, 1), self._run(grid, 0)
            t, s = np.meshgrid(self.t, self.s, indexing="ij")
            self.local = np.stack([s.ravel(), t.ravel()], 1)
        else:
            axis = norm(face.sum(0)) * self.sign
            u = np.eye(3)[np.argmin(abs(axis))]
            u = norm(u - axis * (u @ axis))
            q = (self.p - self.p[0]) @ np.stack([u, np.cross(axis, u)], 1)
            self.middle = -q.min(0)
            self.local = q + self.middle
            turn = np.arctan2(*(self.local[1:] - self.middle).T[::-1])
            # The rim runs once round the centre, and its two ends coincide.
            step = np.sign(np.sin(np.diff(turn)).sum()) or 1.0
            self.turn = np.unwrap(turn * step)
            self.step = step
        self.size = np.maximum(self.local.max(0), 1e-6)
        spread = self.n - self.n[0]
        height = (self.p - self.p[0]) @ self.n[0]
        self.flat = bool(abs(spread).max() < 1e-3 and abs(height).max() < 1e-5)

    def _accept(self, i):
        """Refuse what would bake to a wrong light instead of failing."""
        def no(why):
            raise ValueError(f"{self.group} {self.finish}: {why}")

        count, w = len(self.p), self.w
        if self.p.shape != (count, 3) or self.n.shape != (count, 3) or count < 3:
            no("corners and normals must be two (n, 3) arrays")
        if not (np.isfinite(self.p).all() and np.isfinite(self.n).all()):
            no("a corner or normal is not a number")
        if np.linalg.norm(self.p, axis=1).max() > FARTHEST:
            no(f"farther than {FARTHEST:.0f} m from the origin. Bake the room near it and place the result")
        if abs(np.linalg.norm(self.n, axis=1) - 1).max() > 0.01:
            no("normals must have length one")
        if len(i) % 3 or not len(i) or i.min() < 0 or i.max() >= count:
            no("the triangle index does not fit the corners")
        if w:
            if w < 2 or count % w or count < 2 * w:
                no(f"{count} corners are no grid of {w} per row")
            j = np.arange(count).reshape(-1, w)[:-1, :-1].reshape(-1, 1)
            if not any(same_faces(i, j + o) for o in ([0, 1, w, 1, 1 + w, w], [1, 0, w, 1 + w, 1, w])):
                no("its triangles are not those of a grid, see the README")
        else:
            j = np.arange(1, count - 1)
            if not any(same_faces(i, np.stack([j * 0, a, b], 1)) for a, b in ((j, j + 1), (j + 1, j))):
                no("its triangles are not those of a fan, see the README")
            if np.linalg.norm(self.p[1] - self.p[-1]) > 1e-4:
                no("the rim of a fan must end where it begins")

    @staticmethod
    def _run(grid, axis):
        """Cumulative length along one axis, taking the longest row so none is starved."""
        steps = np.linalg.norm(np.diff(grid, axis=axis), axis=2).max(1 - axis)
        return np.r_[0, np.cumsum(np.maximum(steps, 1e-7))]

    def at(self, s, t):
        """Position, shading normal, face normal and validity at local metres."""
        if self.w:
            j = np.clip(np.searchsorted(self.s, s, "right") - 1, 0, len(self.s) - 2)
            i = np.clip(np.searchsorted(self.t, t, "right") - 1, 0, len(self.t) - 2)
            x = (s - self.s[j]) / (self.s[j + 1] - self.s[j])
            y = (t - self.t[i]) / (self.t[i + 1] - self.t[i])
            # Grid faces share the diagonal from (0, 1) to (1, 0), reflected or not.
            far = x + y > 1
            first = i * self.w + j
            k = np.stack([np.where(far, first + 1 + self.w, first), first + 1, first + self.w], 1)
            w = np.where(far[:, None], np.stack([x + y - 1, 1 - y, 1 - x], 1),
                         np.stack([1 - x - y, x, y], 1))  # fmt: skip
            # Corner order of the near triangle is (0, 1, w), of the far one (1+w, w, 1).
            flip = np.where(far, -1.0, 1.0)
            inside = np.ones(len(s), bool)
        else:
            q = np.stack([s, t], 1)
            rim = self.local[1:]
            angle = np.arctan2(q[:, 1] - self.middle[1], q[:, 0] - self.middle[0]) * self.step
            angle = self.turn[0] + (angle - self.turn[0]) % (2 * np.pi)
            j = np.clip(np.searchsorted(self.turn, angle, "right") - 1, 0, len(rim) - 2)
            a, b = rim[j] - self.middle, rim[j + 1] - self.middle
            d = q - self.middle
            det = a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]
            det = np.where(abs(det) < 1e-14, 1e-14, det)
            x = (d[:, 0] * b[:, 1] - d[:, 1] * b[:, 0]) / det
            y = (a[:, 0] * d[:, 1] - a[:, 1] * d[:, 0]) / det
            inside = (x >= -1e-4) & (y >= -1e-4) & (x + y <= 1 + 1e-4)
            k = np.stack([j * 0, j + 1, j + 2], 1)
            w = np.stack([1 - x - y, x, y], 1)
            flip = np.ones(len(s))
        corners = self.p[k]
        face = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
        n = norm((self.n[k] * w[..., None]).sum(1))
        face = norm(face * flip[:, None])
        face *= np.where((face * n).sum(1, keepdims=True) < 0, -1, 1)
        return (corners * w[..., None]).sum(1), n, face, inside

    def edges(self):
        """The four sides as (number, vertices in order, parameter 0 to 1)."""
        if not self.w:
            return
        index = np.arange(len(self.p)).reshape(-1, self.w)
        for number, row, run in ((0, index[0], self.s), (1, index[-1], self.s),
                                 (2, index[:, 0], self.t), (3, index[:, -1], self.t)):  # fmt: skip
            yield number, row, run / run[-1]


# ---------- what can be seen ----------


class Hidden:
    """Proofs that no eye, mirror or probe inside the unit can see a face.

    ``blocks`` are fixed, opaque, closed boxes as (low, high, owner). ``eyes`` are the
    boxes that hold every possible viewpoint. Only certainty counts: a face that is partly
    covered, or covered by something that can move or be hidden, stays."""

    GAP = 1e-4

    def __init__(self, blocks, eyes, loose=()):
        self.loose = set(loose)
        self.low = np.array([b[0] for b in blocks]).reshape(-1, 3)
        self.high = np.array([b[1] for b in blocks]).reshape(-1, 3)
        self.owner = np.array([b[2] or "" for b in blocks], object)
        self.fixed = np.array([o not in self.loose for o in self.owner], bool)
        self.eyes = np.array(eyes, float).reshape(-1, 2, 3)

    def usable(self, owner):
        """Furniture that the visitor may hide only covers its own parts."""
        return self.fixed | (self.owner == (owner or ""))

    def buried(self, p, n, owner):
        """Whether a piece lies wholly inside other solids."""
        ok = self.usable(owner)
        low, high = p.min(0), p.max(0)
        out = n[0] if abs(n - n[0]).max() < 1e-3 else None
        # Something just outside the face: inside one box, hence with all of its hull.
        if out is None:
            return bool((ok & (self.low < low - self.GAP).all(1) & (self.high > high + self.GAP).all(1)).any())
        axis = int(np.argmax(abs(out)))
        if abs(out[axis]) < 1 - 1e-6 or high[axis] - low[axis] > 1e-5 or len(p) != 4:
            shift = out * self.GAP
            return bool((ok & (self.low <= low + shift - 1e-6).all(1) & (self.high >= high + shift + 1e-6).all(1)).any())
        plane = p[0, axis] + np.sign(out[axis]) * self.GAP
        ok = ok & (self.low[:, axis] < plane) & (self.high[:, axis] > plane)
        others = [k for k in range(3) if k != axis]
        a, b = low[others], high[others]
        ok &= (self.low[:, others] < b).all(1) & (self.high[:, others] > a).all(1)
        lows, highs = self.low[ok][:, others], self.high[ok][:, others]
        if not len(lows):
            return False
        # Every cell between the covering boxes' own edges must be covered.
        lines = [np.unique(np.clip(np.r_[a[k], b[k], lows[:, k], highs[:, k]], a[k], b[k])) for k in (0, 1)]
        u, v = (((x[1:] + x[:-1]) / 2)[np.diff(x) > 2e-5] for x in lines)
        cover = (lows[:, None, 0] < u) & (highs[:, None, 0] > u)
        above = (lows[:, None, 1] < v) & (highs[:, None, 1] > v)
        return bool((cover[:, :, None] & above[:, None, :]).any(0).all())

    def behind(self, p, n):
        """Whether every viewpoint is on the back of a flat piece."""
        if not len(self.eyes) or abs(n - n[0]).max() > 1e-3 or abs((p - p[0]) @ n[0]).max() > 1e-5:
            return False
        corners = np.where(n[0] > 0, self.eyes[:, 1], self.eyes[:, 0])
        return bool((corners @ n[0] <= (p @ n[0]).max() + 1e-6).all())


# ---------- charts ----------


class Chart:
    """Texel counts and places of one patch, per tier."""

    def __init__(self, patch, structure):
        self.patch, self.structure = patch, structure
        self.web = self.fine = None
        self.rect, self.page = {}, 0

    def plan(self, density, fine):
        """Samples along s and t for a density in texels per metre."""
        least = 2 if self.structure else 1
        self.web = tuple(
            1 if v * density < 0.4 and least == 1 else max(2, int(np.ceil(v * density - 1e-9)) + 1)
            for v in self.patch.size
        )
        if fine:
            self.fine = tuple(2 * v - 1 if v > 1 else 2 for v in self.web)
        else:
            # An odd count lets the bake start with every second sample here too.
            self.fine = self.web = tuple(v | 1 if v > 16 else v for v in self.web)

    def samples(self, tier):
        return self.fine if tier == "native" else self.web

    def uv(self, tier, size):
        """UV2 of every vertex."""
        w, h = self.samples(tier)
        x, y = self.rect[tier]
        k = self.patch.local / self.patch.size
        return ((np.array([x, y]) + 0.5 + k * [w - 1, h - 1]) / size).astype("f4")


def padded(count, gutter):
    """Cell length of a chart: its gutters, rounded up to an even number of texels."""
    return (count + 2 * gutter + 1) // 2 * 2


def skyline(sizes, width, height):
    """Bottom-left packing of cells, tallest first. Return their places, or None."""
    order = sorted(range(len(sizes)), key=lambda i: (-sizes[i][1], -sizes[i][0], i))
    places = [None] * len(sizes)
    line = [(0, 0, width)]  # x, top, length
    for i in order:
        w, h = sizes[i]
        best = None
        for k, (x, _, _) in enumerate(line):
            if x + w > width:
                break
            top, reach, j = 0, 0, k
            while reach < w:
                top = max(top, line[j][1])
                reach += line[j][2]
                j += 1
                if best is not None and top + h > best[0]:
                    break
            if top + h <= height and (best is None or top + h < best[0]):
                best = (top + h, x, top, k)
        if best is None:
            return None
        end, x, top, k = best
        places[i] = (x, top)
        fresh = [*line[:k], (x, end, w)]
        for sx, sy, sw in line[k:]:
            over = max(0, x + w - sx)
            if over < sw:
                fresh.append((sx + over, sy, sw - over))
        line = []
        for seg in fresh:
            if line and line[-1][1] == seg[1]:
                line[-1] = (line[-1][0], seg[1], line[-1][2] + seg[2])
            else:
                line.append(seg)
    return places


def arrange(charts, tiers, aim=AIM, floor=FLOOR, fine=True):
    """Give every chart a size and a place. Whole groups move to another page if one is full.

    Density drops evenly from the aim to the floor before a second page is opened."""
    if not charts:
        raise ValueError("Nothing to light")
    groups = sorted({c.patch.group for c in charts})
    for pages in range(1, 9):
        for share in np.linspace(1, 0, 7):
            wall = floor + (aim["structure"] - floor) * share
            rest = LEAST + (aim["other"] - LEAST) * (0.55 + 0.45 * share)
            for c in charts:
                c.plan(wall if c.structure else rest, fine)
            found = place(charts, groups, tiers, pages)
            if found:
                return dict(structure=round(float(wall), 2), other=round(float(rest), 2), pages=pages)
    worst = sorted(charts, key=lambda c: -np.prod(c.web))[:5]
    raise ValueError("The light does not fit: " + ", ".join(f"{c.patch.group} {c.patch.finish} {c.web}" for c in worst))


def place(charts, groups, tiers, pages):
    cells = {t: [tuple(padded(v, spec["gutter"]) for v in c.samples(t)) for c in charts] for t, spec in tiers.items()}
    weight = defaultdict(int)
    for tier, spec in tiers.items():
        total = sum(w * h for w, h in cells[tier])
        if total > 0.98 * pages * spec["size"] ** 2:
            return False
    first = next(iter(tiers))
    for c, (w, h) in zip(charts, cells[first]):
        weight[c.patch.group] += w * h
    load, home = [0] * pages, {}
    for g in sorted(groups, key=lambda g: (-weight[g], g)):
        k = int(np.argmin(load))
        home[g] = k
        load[k] += weight[g]
    found = {}
    for tier, spec in tiers.items():
        for page in range(pages):
            mine = [i for i, c in enumerate(charts) if home[c.patch.group] == page]
            half = spec["size"] // 2
            spots = skyline([tuple(v // 2 for v in cells[tier][i]) for i in mine], half, half)
            if spots is None:
                return False
            for i, (x, y) in zip(mine, spots):
                found[tier, i] = (2 * x + spec["gutter"], 2 * y + spec["gutter"])
    for (tier, i), at in found.items():
        charts[i].rect[tier] = at
    for c in charts:
        c.page = home[c.patch.group]
    return True


# ---------- seams ----------


def _keys(value, step):
    """Two shifted roundings, so that near-equal values share at least one of them."""
    return tuple(np.floor(value / step).astype("i8")), tuple(np.floor(value / step + 0.5).astype("i8"))


def straight(run, k):
    """Whether a chart's parameter grows evenly along its edge."""
    return abs((run - run[0]) / (run[-1] - run[0]) - k).max() < 1e-6


def along_edge(at, run, k):
    """Chart parameters of places along an edge, whichever way it runs."""
    order = slice(None) if run[-1] > run[0] else slice(None, None, -1)
    return np.interp(at, run[order], k[order])


def seams(charts):
    """Pairs of chart sides that are one line in the room, with their matching parameters.

    Yields (chart a, side, knots, chart b, side, knots). Two flat charts on one plane match
    wherever their sides overlap, however they are divided. Curved ones match when their
    outlines coincide and their normals agree, such as a tube's own seam."""
    found, seen = [], set()
    lines, outlines = defaultdict(list), defaultdict(list)
    for i, c in enumerate(charts):
        q = c.patch
        scope = q.scope
        middle = q.p.mean(0)
        for side, row, k in q.edges():
            p, n = q.p[row], q.n[row]
            if np.linalg.norm(p[-1] - p[0]) < 1e-5 and np.linalg.norm(np.diff(p, axis=0), axis=1).sum() < 1e-4:
                continue
            if q.flat:
                along = norm(p[-1] - p[0])
                along = along * (1 if along[np.argmax(abs(along))] > 0 else -1)
                foot = p[0] - along * (p[0] @ along)
                run = p @ along
                inner = np.sign(np.cross(q.n[0], along) @ (middle - p[0]))
                item = (i, side, run, k, inner)
                for shift, key in enumerate(_keys(np.r_[q.n[0] * 0.01, along * 0.01, foot], 1e-3)):
                    lines[scope, shift, key].append(item)
            ends = sorted([tuple(np.round(p[0], 6)), tuple(np.round(p[-1], 6))])
            for shift, key in enumerate(_keys(np.array(ends).ravel(), 2e-4)):
                outlines[scope, shift, key].append((i, side, p, n, k, q.flat))
    for items in lines.values():
        for x in range(len(items)):
            for y in range(x + 1, len(items)):
                i, side, a, k, inner = items[x]
                j, other, b, l, facing = items[y]
                if inner == facing or i == j:
                    continue
                a0, a1, b0, b1 = a[0], a[-1], b[0], b[-1]
                low, high = max(min(a0, a1), min(b0, b1)), min(max(a0, a1), max(b0, b1))
                if high - low < 1e-3 or (i, side, j, other) in seen:
                    continue
                seen.update({(i, side, j, other), (j, other, i, side)})
                span = np.array([low, high])
                if not (straight(a, k) and straight(b, l)):
                    # A chart follows its longest row, so on this side it may run unevenly.
                    between = np.r_[a, b]
                    span = np.unique(np.r_[span, between[(between > low) & (between < high)]])
                    found.append((i, side, along_edge(span, a, k), j, other, along_edge(span, b, l)))
                    continue
                found.append((i, side, (span - a0) / (a1 - a0), j, other, (span - b0) / (b1 - b0)))
    for items in outlines.values():
        for x in range(len(items)):
            for y in range(x + 1, len(items)):
                i, side, p, n, k, flat = items[x]
                j, other, q, m, l, level = items[y]
                if len(p) != len(q) or (i, side) == (j, other) or (i, side, j, other) in seen:
                    continue
                for order in (slice(None), slice(None, None, -1)):
                    if abs(p - q[order]).max() < 2e-4 and (n * m[order]).sum(1).min() > 0.94:
                        seen.update({(i, side, j, other), (j, other, i, side)})
                        found.append((i, side, k, j, other, l[order]))
                        break
    return found


def side_index(shape, side):
    """Flat texel numbers of one side of an (h, w) chart."""
    h, w = shape
    return {0: np.arange(w), 1: np.arange(w) + (h - 1) * w,
            2: np.arange(h) * w, 3: np.arange(h) * w + w - 1}[side]  # fmt: skip


def links(pairs, shapes, starts, trusted, guess=False):
    """Turn seams into flat reads: texel, its two sources on the other side and their mix.

    A texel takes part only where light was really measured on both sides, so a wall
    between two charts on one plane is never bridged. One texel more takes part where the
    measured ones end, behind the edge of a door frame for example: a reader blends it into
    the last centimetre that shows, so two guesses must not differ there. With ``guess``
    return the reads of unmeasured texels from measured ones instead."""
    out = []
    for i, side, k, j, other, l in pairs:
        for a, sa, ka, b, sb, kb in ((i, side, k, j, other, l), (j, other, l, i, side, k)):
            mine, theirs = side_index(shapes[a], sa), side_index(shapes[b], sb)
            order = slice(None) if ka[-1] >= ka[0] else slice(None, None, -1)
            t = np.linspace(0, 1, len(mine)) if len(mine) > 1 else np.array([0.5])
            keep = (t >= min(ka[0], ka[-1]) - 1e-6) & (t <= max(ka[0], ka[-1]) + 1e-6)
            at = np.interp(t[keep], ka[order], kb[order]) * (len(theirs) - 1)
            low = np.clip(np.floor(at + 1e-6).astype(int), 0, max(0, len(theirs) - 2))
            mix = np.clip(at - low, 0, 1) if len(theirs) > 1 else at * 0
            high = np.minimum(low + 1, len(theirs) - 1)
            dst, s0, s1 = mine[keep] + starts[a], theirs[low] + starts[b], theirs[high] + starts[b]
            # Beside the last measured texel its one good neighbour speaks for both.
            known = trusted[s0] | trusted[s1]
            good = (trusted[dst] != guess) & known
            mix = np.where(trusted[s0], np.where(trusted[s1], mix, 0), np.where(trusted[s1], 1, mix))
            if not guess:
                beside = good.copy()
                beside[1:] |= good[:-1]
                beside[:-1] |= good[1:]
                good |= beside & ~trusted[dst]
            out.append((dst[good], s0[good], s1[good], mix[good]))
    if not out:
        return [np.zeros(0, int)] * 3 + [np.zeros(0)]
    return [np.concatenate(x) for x in zip(*out)]


def borrow(light, pairs, shapes, starts, trusted):
    """Give texels that were never measured the light across the seam, where there is some.

    The far end of a wall chart may lie behind a door frame, while the panel above the door
    was measured right up to it. The first is only a guess and the second is not."""
    joined = links(pairs, shapes, starts, trusted, guess=True)
    dst, s0, s1, mix = joined
    if not len(dst):
        return
    total = np.zeros((len(light), light.shape[1]), "f4")
    np.add.at(total, dst, light[s0] * (1 - mix[:, None]) + light[s1] * mix[:, None])
    count = np.bincount(dst, minlength=len(light))
    edge = np.flatnonzero(count)
    light[edge] = total[edge] / count[edge, None]


def stitch(light, joined, shapes, starts, reach=8, normals=lambda i, shape: None, rounds=24):
    """Make both sides of every seam agree, and ease the change over the nearest texels.

    On a curved chart it reaches only those that face the way its seam does."""
    dst, s0, s1, mix = joined
    if not len(dst):
        return
    total = len(light)
    count = 1 + np.bincount(dst, minlength=total)
    edge = np.unique(dst)
    before = light[edge].copy()
    kept = light[edge].astype("f8")
    where = np.full(total, -1)
    where[edge] = np.arange(len(edge))
    source = light.astype("f8", copy=False) if light.dtype == np.float64 else light
    at = where[dst]
    a, b = where[s0], where[s1]
    for _ in range(rounds):
        # Sources off the seam keep their value, sources on it follow.
        left = np.where((a >= 0)[:, None], kept[a], source[s0])
        right = np.where((b >= 0)[:, None], kept[b], source[s1])
        seen = left * (1 - mix[:, None]) + right * mix[:, None]
        fresh = kept.copy() * 0
        for c in range(light.shape[1]):
            fresh[:, c] = np.bincount(at, seen[:, c], len(edge))
        fresh = (kept + fresh) / count[edge][:, None]
        moved = abs(fresh - kept).max()
        kept = fresh
        if moved < 1e-6:
            break
    light[edge] = kept
    change = (kept - before).astype("f4")
    fixed = where >= 0
    chart = np.searchsorted(starts, edge, "right") - 1
    for i in np.unique(chart):
        h, w = shapes[i]
        mine = chart == i
        delta = np.zeros((h * w, light.shape[1]), "f4")
        delta[edge[mine] - starts[i]] = change[mine]
        delta = delta.reshape(h, w, -1)
        view = light[starts[i] : starts[i] + h * w].reshape(h, w, -1)
        held = fixed[starts[i] : starts[i] + h * w].reshape(h, w)
        way = normals(i, (h, w))
        for axis, end in ((0, 0), (0, 1), (1, 0), (1, 1)):
            size = (h, w)[axis]
            line = np.take(delta, -end * 1 if end else 0, axis=axis)
            depth = min(reach, (size - 1) // 2)
            if depth < 1 or not line.any():
                continue
            for d in range(1, depth + 1):
                row = size - 1 - d if end else d
                spot = (row, slice(None)) if axis == 0 else (slice(None), row)
                share = ~held[spot] * (1 - d / (depth + 1)) ** 2
                if way is not None:
                    rim = np.take(way, -end, axis=axis)
                    share = share * np.maximum((rim * way[spot]).sum(-1), 0) ** 16
                view[spot] += line * share[:, None].astype("f4")
    np.maximum(light, 0, out=light)


# ---------- images ----------


def fill(values, good):
    """Give every texel without a measurement the light of its nearest measured neighbours."""
    if good.all() or not good.any():
        return values
    h, w = good.shape
    share = good.astype("f4")
    levels = [(values * share[..., None], share)]
    while min(levels[-1][1].shape) >= 1 and max(levels[-1][1].shape) > 1:
        v, s = levels[-1]
        v = np.pad(v, ((0, v.shape[0] % 2), (0, v.shape[1] % 2), (0, 0)))
        s = np.pad(s, ((0, s.shape[0] % 2), (0, s.shape[1] % 2)))
        v = v[::2, ::2] + v[1::2, ::2] + v[::2, 1::2] + v[1::2, 1::2]
        s = s[::2, ::2] + s[1::2, ::2] + s[::2, 1::2] + s[1::2, 1::2]
        # Presence counts more than amount, so a full block does not drown a near one.
        k = np.minimum(1, 1 / np.maximum(s, 1e-9))
        levels.append((v * k[..., None], s * k))
    v, s = levels[-1]
    full = v / np.maximum(s, 1e-9)[..., None]
    for v, s in levels[-2::-1]:
        up = full.repeat(2, 0).repeat(2, 1)[: v.shape[0], : v.shape[1]]
        if min(up.shape[:2]) > 2:
            soft = np.pad(up, ((1, 1), (1, 1), (0, 0)), mode="edge")
            up = (soft[:-2, 1:-1] + soft[2:, 1:-1] + soft[1:-1, :-2] + soft[1:-1, 2:] + 2 * up) / 6
        full = v + up * (1 - s)[..., None]
    out = values.copy()
    out[~good] = full[~good]
    return out


def halve(values, w, h):
    """The Web samples of a native chart: a small tent filter with the end points kept."""
    a = values
    for axis, count in ((0, h), (1, w)):
        a = np.moveaxis(a, axis, 0)
        if count == 1:
            b = a.mean(0, keepdims=True)
        else:
            b = a[::2].copy()
            b[1:-1] = 0.5 * a[2:-2:2] + 0.25 * (a[1:-3:2] + a[3:-1:2])
        a = np.moveaxis(b, 0, axis)
    return a


def pad(values, gutter, cell):
    """Extend a chart over its whole cell, corners included."""
    h, w = values.shape[:2]
    return np.pad(values, ((gutter, cell[1] - h - gutter), (gutter, cell[0] - w - gutter), (0, 0)), mode="edge")


def scales(light):
    """The largest value of each light. An unused one still decodes."""
    top = light[:, [SKY, LAMP, POOL]].max(0).astype("f8")
    return [float(np.float32(v * (1 + 1e-6))) if v > 1e-6 else 1.0 for v in top]


def encode(values, scale):
    """Eight bits per channel. Values beyond the scale are a mistake, not a colour."""
    raw = values[..., [SKY, LAMP, POOL]] / np.array(scale, "f8")
    if not np.isfinite(values).all() or raw.max() > 1.0001 or raw.min() < 0:
        raise ValueError("Light outside its encoded range")
    out = np.empty((*values.shape[:-1], 4), "u1")
    out[..., :3] = np.sqrt(np.minimum(raw, 1)) * 255 + 0.5
    # Never zero: a lossless codec may drop the colour of a transparent texel.
    out[..., 3] = np.clip(values[..., NEAR] * 255 + 0.5, 1, 255)
    return out


def tone(rgb):
    """Bounce colour, scaled so that its largest channel is one."""
    top = rgb.max(-1, keepdims=True)
    return np.where(top > 1e-5, np.clip(rgb / np.maximum(top, 1e-5), 0, 1), 1)


def brightest(light):
    """Sky and lamp as the brightest channel of their mixed colour, instead of as luminance."""
    out = light.copy()
    out[:, [SKY, LAMP]] /= np.maximum(tone(light[:, :3]) @ LUMA, 1e-3)[:, None]
    return out


def decode(light, tint, scale):
    """(tint RGB, sky, lamp, pool, near) as the shader reads them."""
    a = light.astype("f4") / 255
    return np.concatenate(
        [tint.astype("f4") / 255, a[..., :3] ** 2 * np.array(scale, "f4"), a[..., 3:]], -1
    )


def paint(charts, light, starts, tier, spec, pages):
    """All pages of one tier: light and tint images, and the light scales of each page."""
    size, gutter = spec["size"], spec["gutter"]
    peak = brightest(light)
    made = []
    for page in range(pages):
        mine = [i for i, c in enumerate(charts) if c.page == page]
        flat = [slice(starts[i], starts[i] + int(np.prod(charts[i].samples(tier)))) for i in mine]
        scale = scales(np.concatenate([peak[s] for s in flat])) if mine else [1.0] * 3
        image = np.zeros((size, size, 4), "u1")
        image[..., 3] = 255
        colour = np.full((size // 2, size // 2, 3), 255, "u1")
        for i, span in zip(mine, flat):
            c = charts[i]
            w, h = c.samples(tier)
            x, y = (v - gutter for v in c.rect[tier])
            cell = padded(w, gutter), padded(h, gutter)
            values = pad(light[span].reshape(h, w, -1), gutter, cell)
            whole = pad(peak[span].reshape(h, w, -1), gutter, cell)
            image[y : y + cell[1], x : x + cell[0]] = encode(whole, scale)
            rgb = values[..., :3]
            rgb = (rgb[::2, ::2] + rgb[1::2, ::2] + rgb[::2, 1::2] + rgb[1::2, 1::2]) / 4
            colour[y // 2 : (y + cell[1]) // 2, x // 2 : (x + cell[0]) // 2] = tone(rgb) * 255 + 0.5
        made.append(dict(light=image, tint=colour, scale=scale))
    return made


def tame(light, knee=KNEE):
    """The same light, its glare bent under the limit of its channel.

    A page holds the brightest colour of a mixed light, so amber counts for more than white."""
    out, peak = light.copy(), brightest(light)
    for channel, (start, limit) in knee.items():
        shown = peak[:, channel]
        over, room = np.maximum(shown - start, 0), limit - start
        bent = np.minimum(shown, start) + room * over / (over + room)
        out[:, channel] *= bent / np.maximum(shown, 1e-9)
    return out


def grain(w, h):
    """An even spread of thresholds between 0 and 1 (interleaved gradient noise), three of them."""
    y, x = np.mgrid[:h, :w].astype("f8")
    lift = np.array([0.0, 5.588238, 11.176476])
    x, y = x[..., None] + lift, y[..., None] + lift
    return (52.9829189 * ((0.06711056 * x + 0.00583715 * y) % 1)) % 1


def repaint(charts, light, starts, tier, spec, pages, knee=KNEE):
    """The pages of one tier with their glare bent, and between two codes a mix of both.

    A chart's outer texels are rounded, because they must equal those across the seam."""
    light = tame(light, knee)
    made = paint(charts, light, starts, tier, spec, pages)
    peak = brightest(light)[:, [SKY, LAMP, POOL]]
    for i, c in enumerate(charts):
        w, h = c.samples(tier)
        if min(w, h) < 5:
            continue
        x, y = c.rect[tier]
        page = made[c.page]
        raw = peak[starts[i] : starts[i] + w * h].reshape(h, w, 3) / np.array(page["scale"])
        code = np.sqrt(np.clip(raw, 0, 1)) * 255
        # Exact values, black above all, stay as they are.
        mixed = np.minimum(np.floor(code + np.clip(grain(w, h), 0.02, 0.98)), 255).astype("u1")
        page["light"][y + 1 : y + h - 1, x + 1 : x + w - 1, :3] = mixed[1:-1, 1:-1]
    return made


def sample(image, uv):
    """Bilinear read without repeat, as the shader's sampler does it."""
    h, w = image.shape[:2]
    x, y = uv[:, 0] * w - 0.5, uv[:, 1] * h - 0.5
    i, j = np.floor(x).astype(int), np.floor(y).astype(int)
    fx, fy = (x - i)[:, None], (y - j)[:, None]
    x0, x1 = np.clip(i, 0, w - 1), np.clip(i + 1, 0, w - 1)
    y0, y1 = np.clip(j, 0, h - 1), np.clip(j + 1, 0, h - 1)
    read = lambda a, b: image[a, b].astype("f4")  # noqa: E731
    return (read(y0, x0) * (1 - fx) + read(y0, x1) * fx) * (1 - fy) + (
        read(y1, x0) * (1 - fx) + read(y1, x1) * fx
    ) * fy
