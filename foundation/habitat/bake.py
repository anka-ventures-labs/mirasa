"""The light of a home: the shared bake (foundation/atum/roomlight), and the one before it.

``lightmap`` lights texels and comes from Atum World. ``daylight`` lights vertices and is kept
to compare the two. Both keep sky and lamps apart, so a player can fade daylight and room
lights independently: a surface shows ``albedo * (sky * sky_radiance + lamp * lamp_energy)``.
"""

import numpy as np
from embreex.mesh_construction import TriangleMesh
from embreex.rtcore_scene import EmbreeScene

# SPOT is the cone that foundation/godot/tour.gd gives its live downlights too.
from foundation.atum.roomlight import atlas as shared
from foundation.atum.roomlight.bake import (  # noqa: F401
    LIFT, LUMA, PULL, RIM, SEAM, SPOT, THIN, TRUSTED, Points, Room, alike, lamplight, lightmap, spot_falloff, turned, visible,
)  # fmt: skip
from foundation.atum.roomlight.bake import overcast as sky

RAYS = 96
BOUNCES = 6
CLEAR = ("glass", "sheer")


def hue(color):
    """A display colour as linear light of luminance one."""
    c = np.array([int(color[i : i + 2], 16) for i in (1, 3, 5)]) / 255
    c = np.where(c > 0.04045, ((c + 0.055) / 1.055) ** 2.4, c / 12.92)
    return (c / max(float(c @ LUMA), 1e-6)).astype("f4")


def colour(light, made, joints, patches, rho, strips):
    """Give coloured strips their colour, in place, on what they shine on directly.

    The shared bake knows white strips only. Their brightness is right, and the tint of a
    texel is the colour of all its light, so the white share is exchanged for a coloured one."""
    strips = [item for item in strips if "color" in item]
    if not strips:
        return
    room = Room(patches, rho)
    top = "native" if "native" in made else "web"
    for i, c in enumerate(light.charts):
        w, h = c.fine
        near = []
        low, high = c.patch.p.min(0), c.patch.p.max(0)
        for item in strips:
            a, b = np.array(item["from"]), np.array(item["to"])
            gap = np.maximum(np.maximum(low - np.maximum(a, b), np.minimum(a, b) - high), 0)
            if np.linalg.norm(gap) < item["reach"]:
                near.append(item)
        if not near:
            continue
        s, t = ((np.linspace(0, 1, n) if n > 1 else np.array([0.5])) * v for n, v in zip((w, h), c.patch.size))
        x, y = np.meshgrid(s, t)
        points = Points(c.patch, x.ravel(), y.ravel())
        change = np.zeros((h, w, 3), "f4")
        for item in near:
            _, white = lamplight(room, c.patch.scope, points, (), [item])
            change += (white[:, None] * (hue(item["color"]) - 1)).reshape(h, w, 3)
        for tier, (values, _, starts, shapes) in made.items():
            less = change if tier == top else shared.halve(change, *shapes[i][::-1])
            span = slice(starts[i], starts[i + 1])
            values[span, :3] = np.maximum(values[span, :3] + less.reshape(-1, 3), 0)
    # Each side was coloured by itself. Join them again as the shared bake did.
    for tier, (values, _, starts, shapes) in made.items():
        shared.stitch(values, joints[tier], shapes, starts, 8 if tier == "native" else 5,
                      lambda i, shape: turned(light.charts[i].patch, shape))  # fmt: skip


def static(group):
    """Fixed surfaces: the interior, whole or as ``Apartment_<room>`` batches, and the landing."""
    return group.split("_")[0] in ("Apartment", "Landing")


def lit(group):
    return static(group) or group.startswith("Part")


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
    # With a tint whose brightest channel is 1, the light beside it is that channel too.
    whole = (chroma @ LUMA)[:, None]
    packed = np.concatenate(
        [
            chroma,
            (energy[:, :3] @ LUMA)[:, None] / whole,
            (energy[:, 3:6] @ LUMA)[:, None] / whole,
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
