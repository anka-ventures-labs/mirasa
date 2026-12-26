"""Light of a room that stands still: sky and lamps with every bounce, one value per texel.

``lightmap`` solves a coarse radiosity of all surfaces, then lets every texel of ``atlas``
look around once and read that solution where its rays land. Sky and lamps stay apart, so a
player fades daylight and room lights without a second bake. Values are in units of the
source: a surface shows ``albedo * (sky * sky_light + lamp * lamp_light)``.
"""

import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from embreex.mesh_construction import TriangleMesh
from embreex.rtcore_scene import EmbreeScene

from . import atlas

# Ray origins sit just off the surface and slide toward the vertex's own open faces,
# so a vertex on a junction does not start its rays on another solid's face plane.
LIFT = 0.004
PULL = 0.02
# Share of both offsets for a second try where the first starts inside something.
CLOSE = 0.2
# A rounded rim wider than this is measured where it is. A finer one is only an edge.
ROUND = 0.015
# A front-face hit closer than this is a coplanar seam, not occlusion.
SEAM = 0.003
# Fraction of usable rays below which a vertex borrows light from its patch.
TRUSTED = 0.7
# Lowest share of the next row in that a patch's rim keeps: contact shading, not a blotch.
RIM = 0.72
# Thin walls get offsets of at most this share of their thickness, or a ray could start
# in the cavity behind the wall it belongs to.
THIN = 0.25
LUMA = np.array([0.2126, 0.7152, 0.0722], "f4")
# A downlight: how far it reaches in metres, half its cone in degrees, and how it fades to the rim.
SPOT = dict(range=6.0, angle=62.0, taper=1.0)
NARROWEST = 5.0
# Rays per texel, per proxy point, and per texel of a draft.
GATHER, PROXY, SKETCH = 128, 128, 16
PASSES = 5
CELL = 0.12
# A gather ray reads the proxy on this finer grid, so its cells never show.
LOOK = 0.04
# How far contact shade reaches, metres.
NEAREST = 0.35
# A downlight's opening, for soft shadow edges.
LENS = 0.035
# Looks at a lens: these first, on its rim and centre, and that many where they disagree.
# Every texel uses the same places, so a penumbra is a smooth ramp and has no grain.
LOOKS, CLOSER = 8, 32
TILE = 1 << 17
WORKERS = 6


def spot_falloff(distance, cosine, spot=SPOT):
    reach = np.clip(1 - (distance / spot["range"]) ** 4, 0, 1) ** 2
    rim = np.maximum(1e-4, (1 - cosine) / (1 - np.cos(np.radians(spot["angle"]))))
    cone = np.where(rim < 1, 1 - rim ** spot["taper"], 0)
    return reach * cone / np.maximum(distance, 0.05) ** 2


def hue(colour):
    """A colour as linear light of luminance one, from "#rrggbb" as shown or three linear numbers."""
    if isinstance(colour, str):
        c = np.array([int(colour[i : i + 2], 16) for i in (1, 3, 5)]) / 255
        c = np.where(c > 0.04045, ((c + 0.055) / 1.055) ** 2.4, c / 12.92)
    else:
        c = np.array(colour, float)
    return (c / max(float(c @ LUMA), 1e-6)).astype("f4")


def overcast(d):
    """A cloudy sky after the CIE, white and 1 at the zenith, over a dull green ground."""
    up = d[:, 1:2]
    return np.where(
        up > 0,
        (1 + 2 * up) / 3 * np.array([1, 1, 1], "f"),
        np.array([0.2, 0.22, 0.17], "f") * (1 + 0.5 * up),
    ).astype("f")


class Room:
    """Every opaque surface for the rays, with what each triangle sends back.

    Fixed surfaces form one scene and each moving part its own. A ray from a part sees the
    fixed scene and itself, a ray from a fixed surface never sees a part."""

    def __init__(self, patches, rho, sky=overcast, spot=SPOT):
        self.patches, self.sky, self.spot = patches, sky, spot
        order = sorted(range(len(patches)), key=lambda i: (patches[i].scope != "static", patches[i].group))
        self.scopes = {}
        corners, cells, shape, at = [], [], [], 0
        spans = {}
        for i in order:
            q = patches[i]
            scope = q.scope
            tri = q.faces if q.sign > 0 else q.faces[:, ::-1]
            grid = np.maximum(1, np.ceil(q.size / LOOK).astype(int))
            corners.append(q.p[tri].astype("f4"))
            place = (q.local / q.size * grid)[tri].astype("f4")
            cells.append(np.concatenate([place[:, 0], place[:, 1] - place[:, 0], place[:, 2] - place[:, 0]], 1))
            shape.append(np.broadcast_to(np.array([i, *grid]), (len(tri), 3)))
            low, _ = spans.get(scope, (at, 0))
            at += len(tri)
            spans[scope] = (low, at)
        if "static" not in spans:
            raise ValueError("Nothing here stands still, so there is no room to light")
        corners = np.concatenate(corners)
        self.cells, shape = np.concatenate(cells), np.concatenate(shape)
        grids = np.array([np.maximum(1, np.ceil(q.size / LOOK)) for q in patches], int)
        self.grids = grids
        self.offset = np.r_[0, np.cumsum(grids.prod(1))]
        self.base = self.offset[shape[:, 0]].astype("i4")
        self.wide, self.tall = shape[:, 1].astype("i4"), shape[:, 2].astype("i4")
        self.rho = np.array([rho[q.finish] for q in patches], "f4")
        self.keep = []
        for scope, (low, high) in spans.items():
            scene = EmbreeScene()
            self.keep.append(TriangleMesh(scene, np.ascontiguousarray(corners[low:high])))
            self.scopes[scope] = (scene, low)
            # The first query builds the tree, which must not happen on two threads.
            scene.run(np.zeros((1, 3), "f4"), np.array([[0, 1, 0]], "f4"))
        self.glow = None

    def scenes(self, scope):
        fixed = self.scopes["static"]
        return [fixed] if scope == "static" else [fixed, self.scopes[scope]]

    def trace(self, scope, start, d):
        """Nearest hit: triangle or -1, distance, u, v and whether its back was met."""
        best = None
        for scene, first in self.scenes(scope):
            hit = scene.run(start, d, output=1)
            k = hit["primID"].astype("i4")
            far = np.where(k < 0, np.inf, hit["tfar"]).astype("f4")
            back = np.einsum("ij,ij->i", hit["Ng"], d) * FACING > 0
            found = [np.where(k < 0, -1, k + first), far, hit["u"], hit["v"], back & (k >= 0)]
            if best is None:
                best = found
            else:
                near = found[1] < best[1]
                best = [np.where(near, a, b) for a, b in zip(found, best)]
        return best

    def open(self, scope, start, d, distance):
        """Whether nothing stands between a point and a lamp."""
        clear = np.ones(len(start), bool)
        reach = np.maximum(distance - 0.02, 1e-4).astype("f4")
        for scene, _ in self.scenes(scope):
            clear &= scene.run(start, d, reach, query="OCCLUDED") < 0
        return clear

    def cell(self, k, u, v):
        """Number of the look-up cell that a hit falls in."""
        c = self.cells[k]
        w, h = self.wide[k], self.tall[k]
        x = np.clip((c[:, 0] + u * c[:, 2] + v * c[:, 4]).astype("i4"), 0, w - 1)
        y = np.clip((c[:, 1] + u * c[:, 3] + v * c[:, 5]).astype("i4"), 0, h - 1)
        return self.base[k] + y * w + x


def facing():
    """Sign convention of the tracer's own face normals, measured instead of assumed."""
    scene = EmbreeScene()
    tri = np.array([[[0, 0, 0], [0, 0, 1], [1, 0, 0]]], "f4")  # Faces +Y.
    keep = TriangleMesh(scene, tri)
    hit = scene.run(np.array([[0.2, 1, 0.2]], "f4"), np.array([[0, -1, 0]], "f4"), output=1)
    assert keep is not None and hit["primID"][0] == 0
    return -1.0 if (hit["Ng"][0] @ [0, -1, 0]) > 0 else 1.0


FACING = facing()


def hemisphere(n, rays, rng):
    """Cosine directions: one spiral per point, turned and shifted at random."""
    m = len(n)
    t = np.cross(n, np.where(abs(n[:, :1]) < 0.8, [[1, 0, 0]], [[0, 1, 0]]))
    t /= np.maximum(1e-9, np.linalg.norm(t, axis=1, keepdims=True))
    b = np.cross(n, t)
    k = np.arange(rays, dtype="f4")
    r2 = (k + rng.random((m, 1), "f4")) / rays
    r, up = np.sqrt(r2), np.sqrt(1 - r2)
    turn = rng.random((m, 1), "f4") * 6.2831853
    a = k * 2.399963
    c, s = np.cos(a), np.sin(a)
    x = (r * (c * np.cos(turn) - s * np.sin(turn)))[..., None]
    y = (r * (s * np.cos(turn) + c * np.sin(turn)))[..., None]
    n, t, b = (v.astype("f4")[:, None] for v in (n, t, b))
    return (x * t + y * b + up[..., None] * n).reshape(-1, 3)


def bends(patch):
    """How far the rounding at the rim of a curved patch reaches in, along s and t."""
    n, at = patch.n.reshape(-1, patch.w, 3), patch.local.reshape(-1, patch.w, 2)
    found = []
    for axis in (0, 1):
        way, run = (n.swapaxes(0, 1), at[0, :, 0]) if axis == 0 else (n, at[:, 0, 1])
        still = np.flatnonzero((way[1:] * way[:-1]).sum(-1).min(1) > 0.999)
        # All round, or level at the first and the last step.
        near, far = (still[0], still[-1] + 1) if len(still) else (len(run) - 1, 0)
        found.append(min(abs(run[near] - run[0]), abs(run[-1] - run[far])))
    return found


class Points:
    """Where rays start: a little off the surface, and off the walls it meets."""

    def __init__(self, patch, s, t, grow=1.0):
        a, b = patch.size
        thin = THIN * patch.wall if patch.wall else np.inf
        pull = [min(PULL * grow, 0.25 * v, thin) for v in (a, b)]
        if patch.w:
            # A side that closes on itself has no rim.
            grid = patch.p.reshape(-1, patch.w, 3)
            if abs(grid[:, 0] - grid[:, -1]).max() < 1e-5:
                pull[0] = 0
            if abs(grid[0] - grid[-1]).max() < 1e-5:
                pull[1] = 0
            # A wide rounding leaves the neighbour by itself, and its shading should show.
            pull = [0 if bend > ROUND else v for v, bend in zip(pull, bends(patch))]
            s, t = np.clip(s, pull[0], a - pull[0]), np.clip(t, pull[1], b - pull[1])
        self.p, self.n, self.face, self.inside = patch.at(s, t)
        self.lift = min(LIFT * grow, thin)
        self.start = (self.p + self.lift * self.face).astype("f4")
        self.seam = np.full(len(self.p), min(SEAM, thin), "f4")


def merged(points):
    """Several point sets as one batch."""
    one = object.__new__(Points)
    for name in ("p", "n", "face", "inside", "start", "seam"):
        setattr(one, name, np.concatenate([getattr(q, name) for q in points]))
    return one


def lens(count):
    """Places on a downlight's lens, as offsets from its middle."""
    if count == LOOKS:
        r, turn = np.r_[0, np.full(count - 1, 0.92)], np.arange(count) * 2 * np.pi / (count - 1)
    else:
        k = np.arange(count) + 0.5
        r, turn = np.sqrt(k / count), k * np.pi * (3 - 5**0.5)
    return (LENS * r[:, None] * np.stack([np.cos(turn), turn * 0, np.sin(turn)], 1)).astype("f4")


def visible(room, scope, start, at, soft):
    """Share of a lens that each point sees."""

    def look(p, offsets):
        way = (at + offsets[:, None] - p).astype("f4").reshape(-1, 3)
        far = np.linalg.norm(way, axis=1)
        clear = room.open(scope, np.tile(p, (len(offsets), 1)), way / np.maximum(far, 1e-6)[:, None], far)
        return clear.reshape(len(offsets), -1).mean(0)

    if not soft:
        return look(start, np.zeros((1, 3), "f4"))
    share = look(start, lens(LOOKS))
    part = np.flatnonzero((share > 0) & (share < 1))
    if len(part):
        share[part] = look(start[part], lens(CLOSER))
    return share


def lamplight(room, scope, points, spots, strips, soft=True, extra=None):
    """Direct light of the downlights' pools and of the lit strips, as luminance.

    ``extra`` is an (n, 3) array. A strip with a ``hue`` adds there what its light has beside white."""
    pool, strip = np.zeros(len(points.p), "f4"), np.zeros(len(points.p), "f4")
    start, n = points.start, points.n
    for at in spots:
        at = np.array(at) - [0, 0.03, 0]
        d = at - start
        index = np.flatnonzero((d[:, 1] > 0) & ((d * n).sum(1) > 0) & ((d * d).sum(1) < room.spot["range"] ** 2))
        for j in range(0, len(index), TILE // CLOSER):
            k = index[j : j + TILE // CLOSER]
            way = (at - start[k]).astype("f4")
            far = np.linalg.norm(way, axis=1)
            gain = np.maximum((n[k] * way).sum(1), 0) / far * spot_falloff(far, way[:, 1] / far, room.spot)
            k, gain = k[gain > 0], gain[gain > 0]
            if len(k):
                pool[k] += gain * visible(room, scope, start[k], at, soft)
    for item in strips:
        a, b = np.array(item["from"], "f4"), np.array(item["to"], "f4")
        axis = np.array(item["facing"], "f4")
        count = max(2, int(np.linalg.norm(b - a) / 0.15))
        middle = (a + b) / 2
        reach = item["reach"] + np.linalg.norm(b - a) / 2
        near = np.flatnonzero(((start - middle) ** 2).sum(1) < reach**2)
        for t in (np.arange(count) + 0.5) / count if len(near) else ():
            way = a + (b - a) * t - start[near]
            far = np.linalg.norm(way, axis=1)
            way /= np.maximum(far, 1e-6)[:, None]
            gain = (
                np.maximum((n[near] * way).sum(1), 0)
                * np.maximum(-(way @ axis), 0)
                * np.clip(1 - far / item["reach"], 0, 1)
                / np.maximum(far, 0.08) ** 2
                * (item["power"] / count)
            )
            lit_ = np.flatnonzero(gain > 0)
            for j in range(0, len(lit_), TILE):
                k = lit_[j : j + TILE]
                clear = room.open(scope, start[near[k]], way[k].astype("f4"), far[k])
                seen = (gain[k] * clear).astype("f4")
                strip[near[k]] += seen
                if extra is not None and "hue" in item:
                    extra[near[k]] += seen[:, None] * (hue(item["hue"]) - 1)
    return pool, strip


def look_around(room, scope, points, rays, rng, hits=None):
    """One hemisphere per point. Return its light, its contact shade, noise and trust.

    With ``hits`` keep the cell that each ray met instead of reading the proxy's light."""
    total = len(points.p)
    # RGB of everything, sky, lamp, near, and the variance of the mean of the last three.
    out = np.zeros((total, 9), "f4")
    share = np.zeros(total, "f4")
    step = max(1, TILE // rays)
    for j in range(0, total, step):
        at = slice(j, min(j + step, total))
        d = hemisphere(points.n[at], rays, rng)
        k, far, u, v, back = room.trace(scope, np.repeat(points.start[at], rays, axis=0), d)
        miss = k < 0
        # Paths that do not exist in the room: from inside a solid, along a joint, or
        # through the flat triangle that a smooth normal leans over.
        void = back | (~miss & (far < np.repeat(points.seam[at], rays)))
        void |= np.einsum("ijk,ik->ij", d.reshape(-1, rays, 3), points.face[at].astype("f4")).ravel() <= 0
        m = at.stop - at.start
        use = np.maximum((~void).reshape(m, rays).sum(1), 1)
        share[at] = 1 - void.reshape(m, rays).mean(1)
        seen = ~miss & ~void
        shade = room.sky(d) * (miss & ~void)[:, None]
        cell = np.zeros(len(k), "i4")
        cell[seen] = room.cell(k[seen], u[seen], v[seen])
        if hits is not None:
            hits[at] = np.where(seen, cell, -1).reshape(m, rays)
            out[at, :3] = shade.reshape(m, rays, 3).sum(1) / use[:, None]
            continue
        value = np.empty((len(k), 6), "f4")
        value[:, :5] = room.glow[cell] * seen[:, None]
        value[:, :3] += shade
        value[:, 3] += shade @ LUMA
        value[:, 5] = seen * np.maximum(1 - far / NEAREST, 0)
        value = value.reshape(m, rays, 6)
        mean = value.sum(1) / use[:, None]
        out[at, :6] = mean
        last = value[:, :, 3:]
        spread = np.einsum("ijk,ijk->ik", last, last) / use[:, None] - mean[:, 3:] ** 2
        out[at, 6:] = np.maximum(spread, 0) / use[:, None]
    out[:, 5] = np.clip(1 - out[:, 5], 0, 1)
    return out, share


def grouped(patches, sizes, limit):
    """Jobs of whole patches from one scope, largest first."""
    by_scope = {}
    for i, q in enumerate(patches):
        by_scope.setdefault(q.scope, []).append(i)
    jobs = []
    for scope, items in by_scope.items():
        held, count = [], 0
        for i in sorted(items, key=lambda i: (-sizes[i], i)):
            if held and count + sizes[i] > limit:
                jobs.append((scope, held, count))
                held, count = [], 0
            held.append(i)
            count += sizes[i]
        jobs.append((scope, held, count))
    return sorted(jobs, key=lambda job: -job[2])


def solve(room, spots, strips, pool, rays=PROXY):
    """Coarse radiosity of every surface, direct downlights included.

    Leaves in ``room.glow`` what each look-up cell sends out: RGB of both sources, and the
    luminance of the sky's and of the lamps' share."""
    patches = room.patches
    shape = [np.maximum(1, np.ceil(q.size / CELL).astype(int)) for q in patches]
    count = np.array([w * h for w, h in shape])
    first = np.r_[0, np.cumsum(count)]
    total = first[-1]
    direct = np.zeros((total, 6), "f4")
    hits = np.empty((total, rays), "i4")
    trust = np.zeros(total, "f4")

    def shoot(job):
        scope, items, _ = job
        rng = np.random.default_rng([42, 1, items[0]])
        sets = []
        for i in items:
            (w, h), (a, b) = shape[i], patches[i].size
            t, s = np.meshgrid((np.arange(h) + 0.5) / h * b, (np.arange(w) + 0.5) / w * a, indexing="ij")
            sets.append(Points(patches[i], s.ravel(), t.ravel()))
        points = merged(sets)
        where = np.concatenate([np.arange(first[i], first[i + 1]) for i in items])
        mine = np.empty((len(where), rays), "i4")
        got, share = look_around(room, scope, points, rays, rng, mine)
        extra = np.zeros((len(where), 3), "f4") if any("hue" in item for item in strips) else None
        lamps = lamplight(room, scope, points, spots, strips, False, extra)
        hits[where] = mine
        direct[where, :3] = got[:, :3]
        direct[where, 3:] = (lamps[0] + lamps[1])[:, None]
        if extra is not None:
            direct[where, 3:] += extra
        trust[where] = (share >= TRUSTED) & points.inside
        # A mean over usable rays only.
        scale[where] = 1 / np.maximum(share, 1 / rays) / rays

    scale = np.ones(total, "f4")
    list(pool.map(shoot, grouped(patches, count, 4000)))

    grids, offset = room.grids, room.offset
    source = np.empty(offset[-1], "i4")
    for i, q in enumerate(patches):
        (w, h), (a, b) = shape[i], grids[i]
        x = np.minimum((np.arange(a) + 0.5) / a * w, w - 1).astype(int)
        y = np.minimum((np.arange(b) + 0.5) / b * h, h - 1).astype(int)
        source[offset[i] : offset[i + 1]] = (first[i] + y[:, None] * w + x).ravel()
    rho = np.repeat(room.rho, count, axis=0)
    small = np.where(hits >= 0, source[hits], -1).astype("i4")
    hits = None

    def fix(energy):
        # A point inside another solid takes the light of its own surface.
        for i in np.flatnonzero(np.add.reduceat(trust < 1, first[:-1]) > 0):
            part = slice(first[i], first[i + 1])
            w, h = shape[i]
            good = trust[part].reshape(h, w) > 0
            energy[part] = atlas.fill(energy[part].reshape(h, w, -1), good).reshape(-1, 6) if good.any() else 0

    fix(direct)
    energy = direct.copy()
    blocks = range(0, total, 8192)
    for _ in range(PASSES):
        send = np.r_[energy * np.tile(rho, 2), np.zeros((1, 6), "f4")]
        fresh = np.empty_like(energy)

        def gather(j):
            fresh[j : j + 8192] = send[small[j : j + 8192]].sum(1) * scale[j : j + 8192, None]

        list(pool.map(gather, blocks))
        fix(fresh)
        energy = direct + fresh
    send = energy * np.tile(rho, 2)
    glow = np.empty((offset[-1], 5), "f4")
    for i in range(len(patches)):
        (w, h), (a, b) = shape[i], grids[i]
        # Between cell centres the light runs straight.
        part = send[first[i] : first[i + 1]].reshape(h, w, 6)
        for axis, n, m in ((0, h, b), (1, w, a)):
            x = np.clip((np.arange(m) + 0.5) / m * n - 0.5, 0, n - 1)
            k = np.minimum(x.astype(int), max(n - 2, 0))
            f = (x - k).astype("f4").reshape((-1, 1, 1) if axis == 0 else (1, -1, 1))
            part = np.take(part, k, axis) * (1 - f) + np.take(part, np.minimum(k + 1, n - 1), axis) * f
        part = part.reshape(-1, 6)
        glow[offset[i] : offset[i + 1]] = np.c_[part[:, :3] + part[:, 3:], part[:, :3] @ LUMA, part[:, 3:] @ LUMA]
    room.glow = glow.astype("f4")
    return dict(cells=int(total), blind=int((np.add.reduceat(trust, first[:-1]) == 0).sum()))


def smooth(light, noise, normals):
    """Edge-aware à-trous filter in three passes. Noise decides what counts as an edge.

    The pool keeps half the radius, so the rim of a cone stays crisp."""
    rgb, lights, shade = light[..., :3], light[..., 3:5], light[..., atlas.NEAR :]
    pool = light[..., atlas.POOL : atlas.POOL + 1]
    kernel = {1: 0.25, 2: 0.0625}
    noise = noise.copy()

    def shifted(a, axis, k):
        """``a`` moved by ``k`` along an axis, and the slices where it exists."""
        there, here = [slice(None)] * a.ndim, [slice(None)] * a.ndim
        there[axis], here[axis] = (slice(k, None), slice(None, -k)) if k > 0 else (slice(None, k), slice(-k, None))
        return tuple(there), tuple(here)

    for size in (1, 2, 4):
        for axis in (0, 1):
            length = light.shape[axis]
            if length < 2:
                continue
            guide = np.concatenate([lights, shade], -1)
            # Smoothed noise is a steadier judge than the noise of one texel.
            sigma = np.sqrt(noise) * 2.2 + guide * [0.012, 0.012, 0.004] + 1e-5
            total = np.full_like(guide, 0.375)
            value = guide * 0.375
            tinted = rgb * 0.375
            tint = np.full((*rgb.shape[:2], 1), 0.375, "f4")
            still = noise * 0.375**2
            thin, thick = pool * 0.5, np.full_like(pool, 0.5)
            for k in (-2, -1, 1, 2):
                if abs(k) * size >= length:
                    continue
                there, here = shifted(guide, axis, k * size)
                gap = (guide[there] - guide[here]) / (sigma[there] + sigma[here])
                w = np.exp(-2 * gap * gap) * kernel[abs(k)]
                if normals is not None:
                    dot = np.maximum((normals[there] * normals[here]).sum(-1, keepdims=True), 0)
                    w = w * dot**16
                value[here] += w * guide[there]
                total[here] += w
                still[here] += w * w * noise[there]
                both = np.minimum(w[..., :1], w[..., 1:2])
                tinted[here] += both * rgb[there]
                tint[here] += both
                if abs(k) == 1:
                    gap = (pool[there] - pool[here]) / (0.05 * (pool[there] + pool[here]) + 0.004)
                    p = np.exp(-gap * gap) * 0.25
                    thin[here] += p * pool[there]
                    thick[here] += p
            value /= total
            noise = still / total**2
            rgb = tinted / tint
            pool = thin / thick
            lights, shade = value[..., :2], value[..., 2:]
    return np.concatenate([rgb, lights, pool, shade], -1).astype("f4")


def expose(room, scope, items, charts, spots, strips, rays, adaptive):
    """Light every texel of some charts.

    Return [(chart number, values, trusted)] and how many texels were really traced. Large
    flat charts start with every second sample and look closer only where that is not
    enough. The rest lies on straight lines between measured neighbours."""
    rng = np.random.default_rng([42, 2, items[0]])

    def measure(sets):
        points = merged(sets)
        got, share = look_around(room, scope, points, rays, rng)
        extra = np.zeros((len(got), 3), "f4") if any("hue" in item for item in strips) else None
        lamps = lamplight(room, scope, points, spots, strips, True, extra)
        if extra is not None:
            got[:, :3] += extra
        got = np.c_[got[:, :3] + lamps[1][:, None], got[:, 3], got[:, 4] + lamps[1], lamps[0], got[:, 5:]]
        return got.astype("f4"), (share >= TRUSTED) & points.inside

    grids, sets, coarse = {}, [], {}
    for i in items:
        q = charts[i].patch
        w, h = charts[i].fine
        s, t = ((np.linspace(0, 1, n) if n > 1 else np.array([0.5])) * v for n, v in zip((w, h), q.size))
        half = adaptive and q.flat and min(w, h) > 16
        coarse[i] = half
        a, b = (s[::2], t[::2]) if half else (s, t)
        grids[i] = (s, t)
        y, x = np.meshgrid(b, a, indexing="ij")
        sets.append(Points(q, x.ravel(), y.ravel()))
    got, good = measure(sets)
    at, second, asked = 0, [], []
    held = {}
    for i, points in zip(items, sets):
        n = len(points.p)
        held[i] = [got[at : at + n], good[at : at + n], points]
        at += n
    traced = at
    for i in items:
        if not coarse[i]:
            continue
        (s, t), (values, fine_, _) = grids[i], held[i]
        shape = (len(t) + 1) // 2, (len(s) + 1) // 2
        v, g = values.reshape(*shape, -1), fine_.reshape(shape)
        # Look closer wherever the light changes by more than its noise, and near a joint.
        busy = np.zeros((shape[0] - 1, shape[1] - 1), bool)
        four = [v[:-1, :-1], v[1:, :-1], v[:-1, 1:], v[1:, 1:]]
        top, low = np.maximum.reduce(four), np.minimum.reduce(four)
        noise = np.sqrt(np.maximum.reduce(four)[..., 7:])
        gap, mean = (top - low)[..., 3:7], (top + low)[..., 3:7] / 2
        busy |= (gap[..., 0] > 0.05 * mean[..., 0] + 4 * noise[..., 0] + 2e-4)
        busy |= (gap[..., 1] > 0.05 * mean[..., 1] + 4 * noise[..., 1] + 2e-4)
        busy |= gap[..., 2] > 0.03 * mean[..., 2] + 2e-4
        busy |= gap[..., 3] > 0.03 + 4 * noise[..., 2]
        busy |= ~(g[:-1, :-1] & g[1:, :-1] & g[:-1, 1:] & g[1:, 1:])
        busy |= beams(held[i][2].p.reshape(*shape, 3), s[2] + t[2], spots, room.spot)
        pad = np.pad(busy, 1)
        busy = pad[1:-1, 1:-1] | pad[:-2, 1:-1] | pad[2:, 1:-1] | pad[1:-1, :-2] | pad[1:-1, 2:]
        busy[[0, -1]], busy[:, [0, -1]] = True, True
        want = np.zeros((len(t), len(s)), bool)
        for dy in range(3):
            for dx in range(3):
                want[dy : dy + 2 * busy.shape[0] : 2, dx : dx + 2 * busy.shape[1] : 2] |= busy
        want[::2, ::2] = False
        row, column = np.nonzero(want)
        second.append((i, row, column))
        if len(row):
            asked.append(Points(charts[i].patch, s[column], t[row]))
            traced += len(row)
    extra, sure = measure(asked) if asked else (None, None)
    at = 0
    for i, row, column in second:
        (s, t), (values, fine_, _) = grids[i], held[i]
        shape = (len(t) + 1) // 2, (len(s) + 1) // 2
        full = np.empty((len(t), len(s), values.shape[1]), "f4")
        full[::2, ::2] = values.reshape(*shape, -1)
        full[1::2, ::2] = (full[:-1:2, ::2] + full[2::2, ::2]) / 2
        full[:, 1::2] = (full[:, :-1:2] + full[:, 2::2]) / 2
        mark = np.ones((len(t), len(s)), bool)
        mark[::2, ::2] = fine_.reshape(shape)
        if len(row):
            full[row, column] = extra[at : at + len(row)]
            mark[row, column] = sure[at : at + len(row)]
        at += len(row)
        held[i][:2] = full.reshape(-1, full.shape[-1]), mark.ravel()
    made = []
    for i in items:
        q, (values, good, _) = charts[i].patch, held[i]
        w, h = charts[i].fine
        s, t = grids[i]
        lost = np.flatnonzero(~good)
        if len(lost):
            # Once more from close by. Often only a narrow strip of a face shows, and the
            # usual offsets step past it into the next solid. What sees only backs even
            # from here is inside something.
            row, column = np.divmod(lost, w)
            values[lost], good[lost] = measure([Points(q, s[column], t[row], CLOSE)])
            traced += len(lost)
        if not q.w and not good.any():
            # On a tiny cap every sample may lie beside the rim. Its middle speaks for it.
            one, sure = measure([Points(q, q.middle[:1], q.middle[1:], CLOSE)])
            traced += 1
            if sure[0]:
                values[:], good[:] = one, True
        values, good = values.reshape(h, w, -1), good.reshape(h, w)
        if not good.any():
            made.append((i, None, good))
            continue
        values = atlas.fill(values, good)
        light, noise = values[..., :7], values[..., 7:]
        if charts[i].structure and q.flat:
            rims(light, [(n - 1) / v if n > 1 else 0 for n, v in zip((h, w), q.size[::-1])])
        if max(w, h) > 2:
            normals = None
            if not q.flat:
                y, x = np.meshgrid(t, s, indexing="ij")
                normals = q.at(x.ravel(), y.ravel())[1].reshape(h, w, 3).astype("f4")
            light = smooth(light, noise, normals)
        made.append((i, light, good))
    return made, traced


def beams(p, step, spots, spot):
    """Cells between coarse samples that a lamp could light while all four corners miss it.

    ``p`` are the samples in the room, (rows, columns, 3). No point of a cell is farther than
    ``step`` from its first corner, however the piece is divided or leans."""
    p = p[:-1, :-1]
    found = np.zeros(p.shape[:2], bool)
    if not len(spots):
        return found
    at = np.array(spots, "f8") - [0, 0.03, 0]
    slack = step + LENS + PULL + LIFT
    spread = np.tan(np.radians(min(spot["angle"], 80)))
    # Lamps under or far beside the whole piece need no closer look.
    low, high = p.min((0, 1)), p.max((0, 1))
    beside = np.linalg.norm(np.maximum(np.maximum(low - at, at - high), 0)[:, [0, 2]], axis=1)
    for x, y, z in at[(at[:, 1] > low[1] - slack) & (beside < 4 * slack)]:
        # The beam falls straight down. How wide is it at the lowest place of the cell?
        wide = (y - p[..., 1] + slack) * spread
        found |= (wide > 0) & (wide < 3 * slack) & (np.hypot(p[..., 0] - x, p[..., 2] - z) < wide + slack)
    return found


def rims(light, density):
    """Let a joint shade its corner, but no deeper than RIM of the light 10 cm in."""
    for axis in (0, 1):
        k = int(round(0.1 * density[axis]))
        if light.shape[axis] <= 4 * k or k < 2:
            continue
        g = light.swapaxes(0, axis)
        edge = max(1, int(np.ceil(PULL * density[axis])) + 1)
        for rows, inner in ((range(edge), k), (range(-edge, 0), -1 - k)):
            for row in rows:
                g[row, :, 3:5] = np.maximum(g[row, :, 3:5], RIM * g[inner, :, 3:5])


def alike(charts, pair):
    """Whether both sides of a seam were measured facing about the same way.

    The front of a door and its side share a rounded edge of 5 mm, but both were measured
    2 cm in, one before the door and one in the dark gap. That is an edge, not a seam."""
    i, side, k, j, other, l = pair
    facing = []
    for q, end, run in ((charts[i].patch, side, k), (charts[j].patch, other, l)):
        run, (a, b) = np.asarray(run, "f8"), q.size
        far = np.full(len(run), end % 2)
        facing.append(Points(q, *((run * a, far * b) if end < 2 else (far * a, run * b))).n)
    return (facing[0] * facing[1]).sum(1).min() > 0.5


def turned(patch, shape):
    """Which way every texel of a curved chart was measured. None for a flat one."""
    if patch.flat:
        return None
    t, s = ((np.linspace(0, 1, n) if n > 1 else np.array([0.5])) * v for n, v in zip(shape, patch.size[::-1]))
    y, x = np.meshgrid(t, s, indexing="ij")
    return Points(patch, x.ravel(), y.ravel()).n.reshape(*shape, 3)


class Lightmap:
    """The finished light: one UV2 set and one set of pages per tier."""

    def __init__(self, charts, tiers, pages, plan, facts):
        self.charts, self.tiers, self.pages = charts, tiers, pages
        self.plan, self.facts = plan, facts
        self.at = {id(c.patch.piece): c for c in charts}
        self.page = {c.patch.group: c.page for c in charts}

    def uv(self, tier, piece):
        """UV2 of a piece. One that nobody can see points at one plain texel."""
        size = self.tiers[tier]["size"]
        c = self.at.get(id(piece))
        if c is None:
            return np.full((len(piece[0]), 2), 0.5 / size, "f4")
        return c.uv(tier, size)

    def read(self, page, uv, tier="web"):
        """(tint, sky, lamp, pool) at UV2 of one page, exactly as the player decodes it."""
        made = self.pages[tier][page]
        light = atlas.sample(made["light"], uv) / 255
        tint = atlas.sample(made["tint"], uv) / 255
        return np.c_[tint, light[:, :3] ** 2 * np.array(made["scale"], "f4")]

    def save(self, folder, tier):
        """Write the pages of one tier as plain images. Their numbers are linear."""
        from PIL import Image

        folder.mkdir(parents=True, exist_ok=True)
        for k, made in enumerate(self.pages[tier]):
            for kind in ("light", "tint"):
                Image.fromarray(made[kind]).save(folder / f"{kind}{k}.png")

    def public(self):
        """What the player needs: a page per assembly, and how to decode each page."""
        tiers = {
            tier: dict(size=spec["size"], gutter=spec["gutter"], scales=[m["scale"] for m in self.pages[tier]])
            for tier, spec in self.tiers.items()
        }
        return dict(pages=dict(sorted(self.page.items())), tiers=tiers)


def accept(patches, lit_, structure, rho, spots, strips, draft, tiers, spot, knee=None):
    """Refuse what would bake to a wrong light instead of failing."""
    if not len(patches) == len(lit_) == len(structure):
        raise ValueError(f"{len(patches)} patches need as many entries in lit_ ({len(lit_)}) and structure ({len(structure)})")
    for finish in {q.finish for q in patches}:
        colour = np.array(rho.get(finish, ()), float)
        if colour.shape != (3,) or not ((colour >= 0) & (colour <= 1)).all():
            raise ValueError(f"rho of {finish} must be three numbers from 0 to 1")
    if set(tiers) != ({"web"} if draft else {"web", "native"}):
        raise ValueError("A draft has the tier web alone, a full bake has web and native")
    for tier, spec in tiers.items():
        if spec["size"] % 2 or spec["gutter"] < 1:
            raise ValueError(f"{tier}: a page needs an even size, and a gutter of 1 or more between its charts")
    if not (NARROWEST <= spot["angle"] <= 90 and 0 < spot["range"] < np.inf and 0 < spot["taper"] < np.inf):
        raise ValueError(f"A downlight needs an angle from {NARROWEST} to 90 degrees, a range and a taper")
    places = [*spots, *(x for item in strips for x in (item["from"], item["to"], item["facing"]))]
    if places and not (np.array(places, float).shape[1:] == (3,) and np.isfinite(np.array(places, float)).all()):
        raise ValueError("Lamps need three finite numbers for every place")
    for item in strips:
        if not (abs(np.linalg.norm(item["facing"]) - 1) < 0.01 and 0 < item["reach"] < np.inf and 0 <= item["power"] < np.inf):
            raise ValueError("A strip needs a facing of length one, a reach, and a power that is not negative")
        if "hue" in item:
            colour = hue(item["hue"])
            if colour.shape != (3,) or not (np.isfinite(colour).all() and colour.min() >= 0 and colour.max() > 0):
                raise ValueError("The hue of a strip is #rrggbb or three linear numbers, not all of them 0")
    for channel, (start, limit) in (knee or {}).items():
        if channel not in (atlas.SKY, atlas.LAMP, atlas.POOL) or not 0 < start < limit < np.inf:
            raise ValueError("A knee maps SKY, LAMP or POOL to where it starts and a limit above that")


def lightmap(patches, lit_, structure, rho, spots=(), strips=(), draft=False, say=print, adaptive=True,
             tiers=None, sky=overcast, spot=SPOT, knee=None):  # fmt: skip
    """Bake a scene into texels.

    ``patches`` is every opaque surface, hidden ones included, because all of them stop and
    return light. ``lit_`` marks those that get a chart, ``structure`` the walls, floors and
    ceilings, which get more texels. ``rho`` maps a finish to its mean reflectance, three numbers.

    ``spots`` are places of downlights that shine straight down with the cone ``spot``.
    ``strips`` are dicts of ``from``, ``to``, ``facing``, ``reach`` and ``power``, and ``hue`` if they are
    not white. ``sky`` gives the colour that arrives from unit directions, an (n, 3) array each.

    With a ``knee``, such as ``atlas.KNEE``, glare is bent under a limit, so that a few texels beside a lamp
    do not take the range of the whole page, and between two codes a page mixes both. ``{}`` only mixes.

    Return the ``Lightmap`` and, for checks, (values per tier, seams per tier, pairs)."""
    clock = time.time()
    rays = SKETCH if draft else GATHER
    tiers = tiers or (dict(web=atlas.DRAFT) if draft else atlas.TIERS)
    accept(patches, lit_, structure, rho, spots, strips, draft, tiers, spot, knee)
    charts = [atlas.Chart(q, bool(b)) for q, a, b in zip(patches, lit_, structure) if a]
    aim, floor = (dict(structure=26.0, other=16.0), 8.0) if draft else (atlas.AIM, atlas.FLOOR)
    plan = atlas.arrange(charts, tiers, aim, floor, not draft)
    marks = dict(plan=time.time() - clock)
    room = Room(patches, rho, sky, spot)
    top = "web" if draft else "native"
    shapes = [c.fine[::-1] for c in charts]
    sizes = np.array([h * w for h, w in shapes])
    starts = np.r_[0, np.cumsum(sizes)]
    light = np.zeros((starts[-1], atlas.CHANNELS), "f4")
    good = np.zeros(starts[-1], bool)
    sealed, traced = [], 0
    with ThreadPoolExecutor(WORKERS) as pool:
        proxy = solve(room, spots, strips, pool, 64 if draft else PROXY)
        marks["proxy"] = time.time() - clock

        def work(job):
            scope, items, _ = job
            told, count = expose(room, scope, items, charts, spots, strips, rays, adaptive)
            for i, values, sure in told:
                if values is not None:
                    light[starts[i] : starts[i + 1]] = values.reshape(-1, atlas.CHANNELS)
                good[starts[i] : starts[i + 1]] = sure.ravel()
            return [i for i, values, _ in told if values is None], count

        jobs = grouped([c.patch for c in charts], sizes, 24000)
        for blind, count in pool.map(work, jobs):
            sealed += blind
            traced += count
    marks["gather"] = time.time() - clock
    room.glow = None
    # A face inside another solid has no light of its own. It borrows its body's mean.
    if sealed:
        bodies, shut = {}, set(sealed)
        for i, c in enumerate(charts):
            if i not in shut:
                bodies.setdefault((c.patch.group, id(getattr(c.patch.piece, "body", None))), []).append(i)
        for i in sealed:
            q = charts[i].patch
            kin = bodies.get((q.group, id(getattr(q.piece, "body", None))), [])
            if kin:
                light[starts[i] : starts[i + 1]] = np.mean([light[starts[k] : starts[k + 1]].mean(0) for k in kin], 0)
    if not np.isfinite(light).all():
        raise ValueError("The bake made a value that is not a number")
    pairs = [pair for pair in atlas.seams(charts) if alike(charts, pair)]
    pages, joints = {}, {}
    made = {top: (light, good, starts, shapes)}
    if not draft:
        small = [c.web[::-1] for c in charts]
        begin = np.r_[0, np.cumsum([h * w for h, w in small])]
        less = np.empty((begin[-1], atlas.CHANNELS), "f4")
        sure = np.empty(begin[-1], bool)
        for i, c in enumerate(charts):
            (w, h), whole = c.web, light[starts[i] : starts[i + 1]].reshape(*shapes[i], -1)
            less[begin[i] : begin[i + 1]] = atlas.halve(whole, w, h).reshape(-1, atlas.CHANNELS)
            mark = good[starts[i] : starts[i + 1]].reshape(shapes[i])
            mark = mark[:: 2 if h > 1 else 1, :: 2 if w > 1 else 1][:h, :w]
            sure[begin[i] : begin[i + 1]] = mark.ravel()
        made["web"] = (less, sure, begin, small)
    for tier, (values, sure, begin, shape) in made.items():
        atlas.borrow(values, pairs, shape, begin, sure)
        joined = atlas.links(pairs, shape, begin, sure)
        atlas.stitch(values, joined, shape, begin, 8 if tier == "native" else 5, lambda i, hw: turned(charts[i].patch, hw))
        joints[tier] = joined
        if knee is None:
            pages[tier] = atlas.paint(charts, values, begin, tier, tiers[tier], plan["pages"])
        else:
            pages[tier] = atlas.repaint(charts, values, begin, tier, tiers[tier], plan["pages"], knee)
    facts = dict(
        charts=len(charts),
        texels=int(starts[-1]),
        traced=int(traced),
        rays=rays,
        proxy=proxy,
        sealed=len(sealed),
        seams=len(pairs),
        fill={t: round(sum(np.prod([atlas.padded(v, tiers[t]["gutter"]) for v in c.samples(t)]) for c in charts)
                       / (plan["pages"] * tiers[t]["size"] ** 2), 4) for t in tiers},
        top={t: [m["scale"] for m in pages[t]] for t in pages},
    )  # fmt: skip
    marks["finish"] = time.time() - clock
    facts["seconds"] = {k: round(v, 1) for k, v in marks.items()}
    say(f"Light: {facts['charts']} charts, {traced:,} of {starts[-1]:,} texels traced in {marks['finish']:.0f} s")
    return Lightmap(charts, tiers, pages, plan, facts), (made, joints, pairs)
