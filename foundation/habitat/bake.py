"""Sky and lamp irradiance with diffuse interreflection, per texel or per vertex.

The result separates the two sources so a player can fade daylight and room
lights independently. Values are radiosity in units of the source: a surface
shows ``albedo * (sky * sky_radiance + lamp * lamp_energy)``.

``lightmap`` is the bake. It solves a coarse radiosity proxy, then lets every texel of
foundation/habitat/pack.py look around once and read the proxy where its rays land.
``daylight`` is the vertex bake that came before it, kept to compare the two.
"""

import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from embreex.mesh_construction import TriangleMesh
from embreex.rtcore_scene import EmbreeScene

from foundation.habitat import pack

RAYS = 96
BOUNCES = 6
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
CLEAR = ("glass", "sheer")
LUMA = np.array([0.2126, 0.7152, 0.0722], "f")
# Cone and distance falloff shared with the realtime downlights (see foundation/godot/tour.gd).
SPOT = dict(range=6.0, angle=62.0, taper=1.0)


def static(group):
    """Fixed surfaces: the interior, whole or as ``Apartment_<room>`` batches, and the landing."""
    return group.split("_")[0] in ("Apartment", "Landing")


def lit(group):
    return static(group) or group.startswith("Part")


def spot_falloff(distance, cosine):
    reach = np.clip(1 - (distance / SPOT["range"]) ** 4, 0, 1) ** 2
    rim = np.maximum(1e-4, (1 - cosine) / (1 - np.cos(np.radians(SPOT["angle"]))))
    cone = np.where(rim < 1, 1 - rim ** SPOT["taper"], 0)
    return reach * cone / np.maximum(distance, 0.05) ** 2


def sky(d):
    # CIE overcast above the horizon. Below it the court, lawn and lower floors
    # return a little green-grey light.
    up = d[:, 1:2]
    return np.where(
        up > 0,
        (1 + 2 * up) / 3 * np.array([1, 1, 1], "f"),
        np.array([0.2, 0.22, 0.17], "f") * (1 + 0.5 * up),
    ).astype("f")


def smooth_seams(energy, bodies):
    """Average coincident vertices of one body that share a normal, so neither the seam
    of a lathe nor a change of finish shows as a step in the light."""
    for p, n, index in bodies:
        key = np.round(np.c_[(p - p.min(0)) / 1e-5, n * 100]).astype("i8")
        _, group = np.unique(key, axis=0, return_inverse=True)
        group = group.ravel()
        total = np.zeros((group.max() + 1, energy.shape[1]))
        np.add.at(total, group, energy[index])
        energy[index] = (total / np.bincount(group)[:, None])[group]


def daylight(parts, albedo, spots=(), strips=(), rays=RAYS):
    """Return {group: {material: (n, 6) array}}: bounce tint RGB, sky radiosity, lamp
    radiosity without the downlights' direct pools, and those pools on their own.

    Static geometry is lit by itself. A moving part is lit at rest by the static scene
    and by its own surfaces, and never casts light or shade on anything else. Pieces are
    (points, normals, uvs, indices) tuples. ``foundation.mesh.Piece`` adds the topology
    and wall thickness that fans and vessels need."""
    order = []
    # Tracing needs every fixed surface in one block at the front, however it is batched.
    fixed = [g for g in parts if static(g)]
    for name in fixed + sorted(g for g in parts if g.startswith("Part")):
        for m, pieces in parts[name].items():
            if m not in CLEAR:
                order.append((name, m, pieces))
    points, normals, corners, bounce, grids, walls = [], [], [], [], [], []
    vessels = {}
    # Contiguous (vertices, triangles) per scene: static first, then one per part.
    ranges = []
    at = drawn = 0
    for name, m, pieces in order:
        scope = "static" if static(name) else name
        if not ranges or ranges[-1][0] != scope:
            ranges.append([scope, at, at, drawn, drawn])
        for piece in pieces:
            p, n, _, i = piece
            wall = getattr(piece, "wall", 0.0)
            corners.append(i.reshape(-1, 3) + at)
            bounce.append(np.broadcast_to(albedo[m], (len(i) // 3, 3)))
            grids.append((at, len(p), getattr(piece, "width", int(i[2])), wall > 0))
            if wall > 0:
                vessels.setdefault(id(piece.body), []).append((p, n, at))
            walls.append(np.full(len(p), wall or np.inf, "f"))
            points.append(p)
            normals.append(n)
            at += len(p)
            drawn += len(i) // 3
        ranges[-1][2], ranges[-1][4] = at, drawn
    P = np.concatenate(points).astype("f")
    N = np.concatenate(normals).astype("f")
    tri = np.concatenate(corners)
    rho = np.concatenate(bounce).astype("f")
    thin = THIN * np.concatenate(walls)
    assert ranges[0][0] == "static" and tri[: ranges[0][4]].max() < ranges[0][2]
    front = np.cross(P[tri[:, 1]] - P[tri[:, 0]], P[tri[:, 2]] - P[tri[:, 0]])
    front *= np.sign((front * N[tri].sum(1)).sum(1, keepdims=True))
    rng = np.random.default_rng(42)

    # Embree numbers triangles per scene, so each scene keeps its offset into ``tri``.
    keep = []

    def tracer(first, last):
        scene = EmbreeScene()
        keep.append(TriangleMesh(scene, np.ascontiguousarray(P[tri[first:last]])))
        return scene, first

    world = tracer(*ranges[0][3:])
    spans = [
        (a, b, [world] if scope == "static" else [world, tracer(c, d)])
        for scope, a, b, c, d in ranges
    ]

    def trace(scenes, start, d):
        """Nearest hit over the scenes: triangle (-1 for none), distance, barycentrics."""
        best = None
        for scene, first in scenes:
            hit = scene.run(start, d, output=1)
            k = hit["primID"].astype("i8")
            k = np.where(k < 0, -1, k + first)
            found = [k, np.where(k < 0, np.inf, hit["tfar"]), hit["u"], hit["v"]]
            if best is None:
                best = found
            else:
                nearer = found[1] < best[1]
                best = [np.where(nearer, a, b) for a, b in zip(found, best)]
        return best

    # Each vertex's rays start beside it, moved toward the centroids of its own
    # triangles. Inside a patch those cancel out; on a rim they lead away from the
    # wall, slab or frame the patch meets, by at most PULL.
    own = tri
    centre = P[own].mean(1)
    toward = np.zeros_like(P)
    count = np.zeros(len(P), "f")
    for c in range(3):
        np.add.at(toward, own[:, c], centre)
        np.add.at(count, own[:, c], 1)
    toward = toward / np.maximum(count, 1)[:, None] - P
    toward -= N * (toward * N).sum(1, keepdims=True)
    reach = np.linalg.norm(toward, axis=1, keepdims=True)
    slide = np.minimum(np.minimum(PULL, thin[:, None]), 0.4 * reach)
    toward *= slide / np.maximum(reach, 1e-9)
    S = (P + np.minimum(LIFT, thin)[:, None] * N + toward).astype("f")
    seam = np.minimum(SEAM, thin)

    def fan(n):
        n = n[:, None, :]
        t = np.cross(n, np.where(abs(n[:, :, :1]) < 0.8, [1, 0, 0], [0, 1, 0]))
        t /= np.maximum(1e-9, np.linalg.norm(t, axis=2, keepdims=True))
        k = np.arange(rays)[None, :, None]
        r = np.sqrt((k + rng.uniform(0, 1, (len(n), 1, 1))) / rays)
        a = k * 2.399963 + rng.uniform(0, 6.283, (len(n), 1, 1))
        return (
            (n * np.sqrt(1 - r * r) + r * (np.cos(a) * t + np.sin(a) * np.cross(n, t)))
            .reshape(-1, 3)
            .astype("f")
        )

    # One hemisphere of hits per vertex, reused by every bounce and both sources.
    total = len(P)
    prim = np.empty((total, rays), "i4")
    bary = np.empty((total, rays, 2), "u1")
    direct = np.zeros((total, 6), "f")
    trust = np.ones(total, "f")
    usable = np.ones(total, "f")
    step = 4096
    for a, b, scenes in spans:
        for j in range(a, b, step):
            at = slice(j, min(j + step, b))
            d = fan(N[at])
            start = np.repeat(S[at], rays, axis=0)
            k, far, u, v = trace(scenes, start, d)
            miss = k < 0
            inside = ~miss & ((front[np.maximum(k, 0)] * d).sum(1) > 0)
            # Rays that start inside another solid see back faces, and rays leaving along
            # a face plane graze it at once. Neither path exists in the room, so both are
            # dropped from the average instead of counting as darkness.
            void = inside | (~miss & (far < np.repeat(seam[at], rays)))
            curved = np.repeat(np.isfinite(thin[at]), rays) & ~miss
            if curved.any():
                # A thin wall's lift is tiny, so also refuse hits on the start's own faces.
                near = (
                    tri[k[curved]]
                    == np.repeat(np.arange(at.start, at.stop), rays)[curved, None]
                )
                void[curved] |= near.any(1)
            k[void] = -1
            prim[at] = k.reshape(-1, rays)
            bary[at] = (np.clip(np.stack([u, v], 1), 0, 1) * 255 + 0.5).reshape(
                -1, rays, 2
            )
            share = 1 - void.reshape(-1, rays).mean(1)
            usable[at] = np.maximum(share, 1 / rays)
            direct[at, :3] = (sky(d) * miss[:, None]).reshape(-1, rays, 3).mean(
                1
            ) / usable[at, None]
            # Hidden or junction vertices with too few real paths take their light from
            # their neighbours on the same patch.
            trust[at] = share >= TRUSTED

    def shadowed(index, source, limit):
        start = S[index]
        offset = source - start
        distance = np.linalg.norm(offset, axis=1)
        d = (offset / np.maximum(distance[:, None], 1e-6)).astype("f")
        open_ = np.ones(len(index), bool)
        for a, b, scenes in spans:
            low, high = np.searchsorted(index, [a, b])
            for j in range(low, high, 1 << 18):
                at = slice(j, min(j + (1 << 18), high))
                far = trace(scenes, start[at], d[at])[1]
                open_[at] = far > distance[at] - 0.02
        return open_, d, distance

    spot_only = np.zeros(total, "f")
    for at in spots:
        at = np.array(at, "f") - [0, 0.03, 0]
        index = np.flatnonzero(
            (np.linalg.norm(P - at, axis=1) < SPOT["range"]) & (P[:, 1] < at[1])
        )
        open_, d, distance = shadowed(index, at, SPOT["range"])
        spot_only[index] += (
            open_
            * np.maximum((N[index] * d).sum(1), 0)
            * spot_falloff(distance, d[:, 1])
        )
    strip_only = np.zeros(total, "f")
    for item in strips:
        a, b = np.array(item["from"], "f"), np.array(item["to"], "f")
        axis = np.array(item["facing"], "f")
        count = max(2, int(np.linalg.norm(b - a) / 0.15))
        for t in (np.arange(count) + 0.5) / count:
            at = a + (b - a) * t
            index = np.flatnonzero(np.linalg.norm(P - at, axis=1) < item["reach"])
            open_, d, distance = shadowed(index, at, item["reach"])
            strip_only[index] += (
                open_
                * np.maximum((N[index] * d).sum(1), 0)
                * np.maximum(-(d @ axis), 0)
                * np.clip(1 - distance / item["reach"], 0, 1)
                / np.maximum(distance, 0.08) ** 2
                * (item["power"] / count)
            )
    direct[:, 3:] = (spot_only + strip_only)[:, None]

    weight = trust[tri]  # (triangles, 3)
    energy = direct.copy()
    for _ in range(BOUNCES):
        gathered = np.empty_like(energy)
        for j in range(0, total, 8192):
            k = prim[j : j + 8192]
            seen = k >= 0
            k = np.maximum(k, 0)
            u = bary[j : j + 8192, :, 0].astype("f") / 255
            v = bary[j : j + 8192, :, 1].astype("f") / 255
            w = np.stack([1 - u - v, u, v], -1) * weight[k]
            w /= np.maximum(w.sum(-1, keepdims=True), 1e-6)
            at_hit = (energy[tri[k]] * w[..., None]).sum(2)
            at_hit = at_hit * np.tile(rho[k], 2) * seen[..., None]
            gathered[j : j + 8192] = at_hit.mean(1) / usable[j : j + 8192, None]
        energy = direct + gathered
    # Downlights stay realtime where the renderer can afford them, so their direct
    # pools travel separately from the bounce they cause.
    energy[:, 3:] -= spot_only[:, None]
    energy = np.concatenate([energy, spot_only[:, None]], 1)

    # Fill and smooth on each patch, never across disconnected surfaces.
    for at, count, w, hollow in grids:
        if not w:
            # A fan has no rows. Its few vertices are all neighbours of the centre.
            fan_, good = energy[at : at + count], trust[at : at + count] > 0
            if good.any():
                fan_[~good] = fan_[good].mean(0)
            continue
        grid = energy[at : at + count].reshape(-1, w, 7)
        good = trust[at : at + count].reshape(-1, w).copy()
        if 0 < good.sum() < good.size:
            for _ in range(max(grid.shape[:2])):
                pad = np.pad(grid * good[..., None], ((1, 1), (1, 1), (0, 0)))
                near = np.pad(good, 1)
                acc = pad[:-2, 1:-1] + pad[2:, 1:-1] + pad[1:-1, :-2] + pad[1:-1, 2:]
                hits = (
                    near[:-2, 1:-1] + near[2:, 1:-1] + near[1:-1, :-2] + near[1:-1, 2:]
                )
                fill = (good == 0) & (hits > 0)
                if not fill.any():
                    break
                grid[fill] = acc[fill] / hits[fill, None]
                good[fill] = 1
        # A rim vertex meets another surface. Let it shade toward the corner, but no
        # deeper than RIM of the row beside it, so the seam cannot bleed a dark wedge
        # across the cell. Spot pools (last channel) keep their real cut-off.
        # The darkness deep in a vessel is real, so it is exempt.
        for axis in () if hollow else (0, 1):
            if grid.shape[axis] > 3:
                g = grid.swapaxes(0, axis)
                for rim, inner in ((0, 1), (-1, -2)):
                    g[rim, :, :6] = np.maximum(g[rim, :, :6], RIM * g[inner, :, :6])
        for axis in (0, 1):
            if grid.shape[axis] > 5:
                g = grid.swapaxes(0, axis)
                g[1:-1] = 0.25 * (g[:-2] + 2 * g[1:-1] + g[2:])
    energy = np.maximum(energy, 0)
    smooth_seams(
        energy,
        [
            (
                np.concatenate([p for p, _, _ in body]),
                np.concatenate([n for _, n, _ in body]),
                np.concatenate([np.arange(at, at + len(p)) for p, _, at in body]),
            )
            for body in vessels.values()
        ],
    )
    both = energy[:, :3] + energy[:, 3:6]
    chroma = both / np.maximum(both @ LUMA, 1e-5)[:, None]
    chroma = np.where(both.max(1, keepdims=True) > 1e-5, chroma, 1)
    chroma = np.clip(chroma / chroma.max(1, keepdims=True), 0, 1)
    packed = np.concatenate(
        [
            chroma,
            (energy[:, :3] @ LUMA)[:, None],
            (energy[:, 3:6] @ LUMA)[:, None],
            energy[:, 6:],
        ],
        1,
    ).astype("f")
    result = {}
    at = 0
    for name, m, pieces in order:
        count = sum(len(p[0]) for p in pieces)
        result.setdefault(name, {})[m] = packed[at : at + count]
        at += count
    return result


# ---------- texel light ----------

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


class Room:
    """Every opaque surface for the rays, with what each triangle sends back.

    Fixed surfaces form one scene and each moving part its own. A ray from a part sees the
    fixed scene and itself, a ray from a fixed surface never sees a part."""

    def __init__(self, patches, rho):
        self.patches = patches
        order = sorted(range(len(patches)), key=lambda i: (patches[i].group.startswith("Part"), patches[i].group))
        self.scopes, self.first = {}, np.zeros(len(patches), int)
        corners, cells, shape, at = [], [], [], 0
        self.start = np.zeros(len(patches) + 1, int)
        spans = {}
        for i in order:
            q = patches[i]
            scope = q.group if q.group.startswith("Part") else "static"
            tri = q.faces if q.sign > 0 else q.faces[:, ::-1]
            grid = np.maximum(1, np.ceil(q.size / LOOK).astype(int))
            corners.append(q.p[tri].astype("f4"))
            place = (q.local / q.size * grid)[tri].astype("f4")
            cells.append(np.concatenate([place[:, 0], place[:, 1] - place[:, 0], place[:, 2] - place[:, 0]], 1))
            shape.append(np.broadcast_to(np.array([i, *grid]), (len(tri), 3)))
            low, _ = spans.get(scope, (at, 0))
            at += len(tri)
            spans[scope] = (low, at)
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


def lamplight(room, scope, points, spots, strips, soft=True):
    """Direct light of the downlights' pools and of the lit strips."""
    pool, strip = np.zeros(len(points.p), "f4"), np.zeros(len(points.p), "f4")
    start, n = points.start, points.n
    for at in spots:
        at = np.array(at) - [0, 0.03, 0]
        d = at - start
        index = np.flatnonzero((d[:, 1] > 0) & ((d * n).sum(1) > 0) & ((d * d).sum(1) < SPOT["range"] ** 2))
        for j in range(0, len(index), TILE // CLOSER):
            k = index[j : j + TILE // CLOSER]
            way = (at - start[k]).astype("f4")
            far = np.linalg.norm(way, axis=1)
            gain = np.maximum((n[k] * way).sum(1), 0) / far * spot_falloff(far, way[:, 1] / far)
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
                strip[near[k]] += (gain[k] * clear).astype("f4")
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
        shade = sky(d) * (miss & ~void)[:, None]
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
        by_scope.setdefault(q.group if q.group.startswith("Part") else "static", []).append(i)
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
        lamps = lamplight(room, scope, points, spots, strips, False)
        hits[where] = mine
        direct[where, :3] = got[:, :3]
        direct[where, 3:] = (lamps[0] + lamps[1])[:, None]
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
            energy[part] = pack.fill(energy[part].reshape(h, w, -1), good).reshape(-1, 6) if good.any() else 0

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
    rgb, lights, shade = light[..., :3], light[..., 3:5], light[..., pack.NEAR :]
    pool = light[..., pack.POOL : pack.POOL + 1]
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
        lamps = lamplight(room, scope, points, spots, strips)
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
        values, good = values.reshape(h, w, -1), good.reshape(h, w)
        if not good.any():
            made.append((i, None, good))
            continue
        values = pack.fill(values, good)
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
        light = pack.sample(made["light"], uv) / 255
        tint = pack.sample(made["tint"], uv) / 255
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


def lightmap(patches, lit_, structure, rho, spots=(), strips=(), draft=False, say=print, adaptive=True,
             tiers=None):  # fmt: skip
    """Bake a scene into texels.

    ``patches`` is every opaque surface, hidden ones included, because all of them stop and
    return light. ``lit_`` marks those that get a chart, ``structure`` the walls, floors and
    ceilings. ``rho`` maps a finish to its mean reflectance."""
    clock = time.time()
    rays = SKETCH if draft else GATHER
    tiers = tiers or (dict(web=pack.DRAFT) if draft else pack.TIERS)
    charts = [pack.Chart(q, bool(b)) for q, a, b in zip(patches, lit_, structure) if a]
    aim, floor = (dict(structure=26.0, other=16.0), 8.0) if draft else (pack.AIM, pack.FLOOR)
    plan = pack.arrange(charts, tiers, aim, floor, not draft)
    marks = dict(plan=time.time() - clock)
    room = Room(patches, rho)
    top = "web" if draft else "native"
    shapes = [c.fine[::-1] for c in charts]
    sizes = np.array([h * w for h, w in shapes])
    starts = np.r_[0, np.cumsum(sizes)]
    light = np.zeros((starts[-1], pack.CHANNELS), "f4")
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
                    light[starts[i] : starts[i + 1]] = values.reshape(-1, pack.CHANNELS)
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
    pairs = [pair for pair in pack.seams(charts) if alike(charts, pair)]
    pages, joints = {}, {}
    made = {top: (light, good, starts, shapes)}
    if not draft:
        small = [c.web[::-1] for c in charts]
        begin = np.r_[0, np.cumsum([h * w for h, w in small])]
        less = np.empty((begin[-1], pack.CHANNELS), "f4")
        sure = np.empty(begin[-1], bool)
        for i, c in enumerate(charts):
            (w, h), whole = c.web, light[starts[i] : starts[i + 1]].reshape(*shapes[i], -1)
            less[begin[i] : begin[i + 1]] = pack.halve(whole, w, h).reshape(-1, pack.CHANNELS)
            mark = good[starts[i] : starts[i + 1]].reshape(shapes[i])
            mark = mark[:: 2 if h > 1 else 1, :: 2 if w > 1 else 1][:h, :w]
            sure[begin[i] : begin[i + 1]] = mark.ravel()
        made["web"] = (less, sure, begin, small)
    for tier, (values, sure, begin, shape) in made.items():
        pack.borrow(values, pairs, shape, begin, sure)
        joined = pack.links(pairs, shape, begin, sure)
        pack.stitch(values, joined, shape, begin, 8 if tier == "native" else 5, lambda i, hw: turned(charts[i].patch, hw))
        joints[tier] = joined
        pages[tier] = pack.paint(charts, values, begin, tier, tiers[tier], plan["pages"])
    facts = dict(
        charts=len(charts),
        texels=int(starts[-1]),
        traced=int(traced),
        rays=rays,
        proxy=proxy,
        sealed=len(sealed),
        seams=len(pairs),
        fill={t: round(sum(np.prod([pack.padded(v, tiers[t]["gutter"]) for v in c.samples(t)]) for c in charts)
                       / (plan["pages"] * tiers[t]["size"] ** 2), 4) for t in tiers},
        top={t: [m["scale"] for m in pages[t]] for t in pages},
    )  # fmt: skip
    marks["finish"] = time.time() - clock
    facts["seconds"] = {k: round(v, 1) for k, v in marks.items()}
    say(f"Light: {facts['charts']} charts, {traced:,} of {starts[-1]:,} texels traced in {marks['finish']:.0f} s")
    return Lightmap(charts, tiers, pages, plan, facts), (made, joints, pairs)
