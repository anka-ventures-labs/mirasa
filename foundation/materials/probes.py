"""Bake each room's reflections offline, from the same light that its surfaces carry.

One atlas per floor rectangle holds two linear unit responses, sky and lamps, as cube
maps at four roughness levels. The player adds them with the live strengths of both
sources, so a period or the switch never needs a new capture. Nothing here is a
screenshot: there is no exposure, tonemapping, sun, fog or other reflection inside.

Atlas of face size N, for each response in turn (sky first):

    row 0        six faces of level 0, each N + 2 PAD wide
    row 1        six faces each of levels 1, 2 and 3 (N/2, N/4, N/8, padded too)

Faces run +X -X +Y -Y +Z -Z. A texel stores ``sqrt(radiance / scale)`` per colour channel
and, as alpha, the distance to what it shows. The player compares that with the distance
to the room's box: a shorter one means that furniture hid the spot from the probe. The
pad continues each face past its edge with real directions, so bilinear reads never see a
neighbour and seams match across faces.
"""

import numpy as np
from embreex.mesh_construction import TriangleMesh
from embreex.rtcore_scene import EmbreeScene
from PIL import Image

from foundation.habitat.bake import CLEAR, lit, sky

SIZES = (64, 128)
# The light that every reflection shows, at the detail that a phone also has.
TIER = "web"
PAD = 2
LEVELS = 4
# Rays along each side of a texel beside something lit.
FINE = 8
# Perceptual roughness each level stands for. surface.gdshader has the same row.
ROUGH = (0.04, 0.28, 0.55, 0.9)
# Radiance of a lit downlight in units of the lamps' own strength.
FITTING = 0.5
# A chrome tap shows little of its own diffuse light, so a mirror image of metal borrows
# the light that falls on it.
SHINE = 0.75
CLEARANCE = 0.3
# Metres that a full alpha stands for. surface.gdshader has the same number.
REACH = 8.0
# Right, up and forward of each face, as seen from inside the cube.
FACES = np.array(
    [
        [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
        [[0, 0, 1], [0, 1, 0], [-1, 0, 0]],
        [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
        [[1, 0, 0], [0, 0, 1], [0, -1, 0]],
        [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        [[-1, 0, 0], [0, 1, 0], [0, 0, -1]],
    ],
    "f4",
)


def sizes(n):
    return [n >> k for k in range(LEVELS)]


def layout(n):
    """(level, face) -> x, y of the padded square, and the atlas size of both responses."""
    at = {}
    x = 0
    for level, size in enumerate(sizes(n)):
        step = size + 2 * PAD
        if level == 1:
            x = 0
        for face in range(6):
            at[level, face] = (x, 0 if level == 0 else n + 2 * PAD)
            x += step
    width = max(6 * (n + 2 * PAD), x)
    block = (n + 2 * PAD) + (n // 2 + 2 * PAD)
    return at, width, block


def aim(face, u, v):
    """Unit directions through face coordinates in -1 to 1, v upward."""
    right, up, front = FACES[face]
    d = front + u[..., None] * right + v[..., None] * up
    return d / np.linalg.norm(d, axis=-1, keepdims=True)


def square(face, size, pad=PAD, split=1):
    """Directions of every texel of a padded face, each split into sub-samples."""
    k = (np.arange((size + 2 * pad) * split) + 0.5) / split - pad
    u, v = np.meshgrid(2 * k / size - 1, 1 - 2 * k / size)
    return aim(face, u.astype("f4"), v.astype("f4"))


class World:
    """Everything a room can reflect, lit by the same texels or vertices as the player."""

    def __init__(self, s, cache):
        points, corners, light, uvs, paint, page = [], [], [], [], [], []
        self.atlas = s.atlas
        self.maps = []
        at = 0
        kinds = {}
        for group, mats in s.parts.items():
            if not lit(group):
                continue
            for m, pieces in mats.items():
                if m in CLEAR or not (s.atlas or m in s.light.get(group, {})):
                    continue
                tint, _, metal, t, _, _, glow = s.materials[m]
                kinds[m] = kinds.get(m, len(kinds))
                if kinds[m] == len(self.maps):
                    self.maps.append(self.texture(cache, t))
                name = s.look(m).get("name")
                if s.atlas and not (s.shaded(m) or glow or name == "mirror"):
                    # Shower glass and window panes let the ray through.
                    continue
                p = np.concatenate([q[0] for q in pieces])
                offsets = np.cumsum([0] + [len(q[0]) for q in pieces])
                tri = np.concatenate([q[3].reshape(-1, 3) + o for q, o in zip(pieces, offsets)])
                points.append(p)
                corners.append(tri + at)
                uvs.append(np.concatenate([q[2] for q in pieces]))
                if s.atlas:
                    light.append(np.concatenate([s.atlas.uv(TIER, q) for q in pieces]))
                    page.append(np.full(len(tri), s.atlas.page.get(group, 0)))
                else:
                    light.append(s.light[group][m])
                share = 1 - metal * (1 - SHINE)
                row = [*(np.array(tint) * share), kinds[m], glow, name == "mirror"]
                paint.append(np.broadcast_to(np.array(row, "f4"), (len(tri), 6)))
                at += len(p)
        self.p = np.concatenate(points).astype("f4")
        self.tri = np.concatenate(corners)
        self.uv = np.concatenate(uvs)
        self.light = np.concatenate(light)
        self.paint = np.concatenate(paint)
        self.page = np.concatenate(page) if page else None
        a, b, c = (self.p[self.tri[:, k]] for k in range(3))
        n = np.cross(b - a, c - a)
        self.n = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
        self.glows = self.paint[:, 4] > 0
        self.scene = EmbreeScene()
        self.mesh = TriangleMesh(self.scene, np.ascontiguousarray(self.p[self.tri]))

    @staticmethod
    def texture(cache, name):
        """A small linear copy of a map. A reflection never shows more of it."""
        if not name or not (cache / f"{name}.jpg").exists():
            return np.ones((1, 1, 3), "f4")
        with Image.open(cache / f"{name}.jpg") as im:
            small = im.convert("RGB").resize((64, 64), Image.Resampling.BOX)
        return (np.asarray(small, "f4") / 255) ** 2.2

    def hit(self, start, d):
        got = self.scene.run(np.ascontiguousarray(start, "f4"), np.ascontiguousarray(d, "f4"), output=1)
        return got["primID"].astype("i8"), got["tfar"], got["u"], got["v"]

    def radiance(self, start, d, bounce=1, hit=None):
        """(rays, 2, 3): the sky and the lamp response seen along each ray."""
        k, far, u, v = self.hit(start, d) if hit is None else hit
        out = np.zeros((len(d), 2, 3), "f4")
        miss = k < 0
        out[miss, 0] = sky(d[miss])
        if (~miss).any():
            k, u, v = k[~miss], u[~miss, None], v[~miss, None]
            w = np.stack([1 - u - v, u, v], 1)
            light = (self.light[self.tri[k]] * w).sum(1)
            if self.atlas:
                at, light = light, np.empty((len(k), 6), "f4")
                for i in np.unique(self.page[k]):
                    mine = self.page[k] == i
                    light[mine] = self.atlas.read(i, at[mine], TIER)
            uv = (self.uv[self.tri[k]] * w).sum(1) % 1
            paint = self.paint[k]
            albedo = paint[:, :3].copy()
            for i in np.unique(paint[:, 3]).astype(int):
                mine = paint[:, 3] == i
                m = self.maps[i]
                # An imported map has its first row at V = 0.
                y, x = ((uv[mine][:, c] * m.shape[1 - c]).astype(int) for c in (1, 0))
                albedo[mine] *= m[np.minimum(y, m.shape[0] - 1), np.minimum(x, m.shape[1] - 1)]
            # The tint is the colour of bounced light. A pool comes straight from its lamp.
            lamp = light[:, :3] * light[:, 4:5] + light[:, 5:6]
            seen = np.stack([light[:, :3] * light[:, 3:4], lamp], 1) * albedo[:, None]
            glow = paint[:, 4] > 0
            seen[glow] = 0
            seen[glow, 1] = paint[glow, :3] * FITTING
            glass = paint[:, 5] > 0
            if glass.any() and bounce:
                at = start[~miss][glass] + d[~miss][glass] * far[~miss][glass, None]
                n = self.n[k[glass]]
                r = d[~miss][glass]
                r = r - 2 * (r * n).sum(1, keepdims=True) * n
                seen[glass] = 0.88 * self.radiance((at + r * 2e-3).astype("f4"), r, bounce - 1)
            out[~miss] = seen
        return out

    def free(self, probe):
        """The clearest spot near the middle of a room at eye height, never inside anything."""
        (x, y, z), (w, h, l) = probe["pos"], probe["size"]
        floor = y - h / 2
        t = np.linspace(-0.3, 0.3, 7)
        # Only the Embree inputs are single precision. Score and round the original positions.
        grid = np.array([(x + a * w, floor + e, z + b * l) for e in (1.55, 1.3) for a in t for b in t])
        spread = np.arange(256) + 0.5
        polar, turn = np.arccos(1 - 2 * spread / 256), np.pi * (1 + 5**0.5) * spread
        d = np.stack([np.cos(turn) * np.sin(polar), np.cos(polar), np.sin(turn) * np.sin(polar)], 1)
        m = len(grid)
        k, far, _, _ = self.hit(np.repeat(grid.astype("f4"), 256, 0), np.tile(d.astype("f4"), (m, 1)))
        k, far = k.reshape(m, 256), far.reshape(m, 256)
        known = k >= 0
        inside = (known & ((self.n[np.maximum(k, 0)] * d[None]).sum(2) > 0)).mean(1)
        near = np.where(known, far, np.inf).min(1)
        near = np.where(known.any(1), near, 9.0).astype(float)
        away = np.hypot((grid[:, 0] - x) / w, (grid[:, 2] - z) / l)
        values = np.minimum(near, 0.7) - 0.5 * away - 20 * (inside > 0.2)
        best = int(np.argmax(values))
        clear = float(near[best])
        if clear < CLEARANCE / 3:
            raise ValueError(f"No free reflection point in {probe.get('group', 'a room')}")
        return [round(float(v), 4) for v in grid[best]], clear


def lobes(source, weight, d, rough):
    """Filter a sampled sphere for one roughness around each direction in ``d``."""
    dirs, value = source
    alpha = max(rough, 0.05) ** 2
    power = max(0.5 / alpha**2 - 0.5, 1.0)
    out = np.empty((len(d), *value.shape[1:]), "f4")
    flat = np.ascontiguousarray(value.reshape(len(value), -1), "f4")
    cutoff = 0.0 if power <= 1.0 else float((1e-10) ** (1.0 / power))
    for j in range(0, len(d), 2048):
        cos = d[j : j + 2048] @ dirs.T
        if power <= 1.0:
            w = np.maximum(cos, 0.0)
        else:
            w = np.zeros_like(cos)
            mask = cos > cutoff
            if mask.any():
                w[mask] = np.power(cos[mask], power, dtype="f4")
        w *= weight
        out[j : j + 2048] = ((w @ flat) / np.maximum(w.sum(1, keepdims=True), 1e-9)).reshape(
            -1, *value.shape[1:]
        )
    return out


def _source_grid():
    dirs, solid = [], []
    k = (np.arange(32) + 0.5) / 16 - 1
    u, v = np.meshgrid(k, -k)
    w = ((1 + u * u + v * v) ** -1.5).ravel()
    for face in range(6):
        dirs.append(aim(face, u, v).reshape(-1, 3))
        solid.append(w)
    return np.concatenate(dirs).astype("f4"), np.concatenate(solid).astype("f4")


_SOURCE_DIRS, _SOURCE_WEIGHT = _source_grid()


def _paste(atlas, place, block, n, level, face, value):
    x, y = place[level, face]
    size = (n >> level) + 2 * PAD
    for response in range(2):
        part = atlas[y + response * block : y + response * block + size, x : x + size]
        part[..., :3] = value[..., 3 * response : 3 * response + 3]
        part[..., 3] = value[..., 6]


def _level0(world, at, n, place, width, block):
    atlas = np.zeros((2 * block, width, 4), "f4")
    start = np.array(at, "f4")
    split = 2 if n >= 128 else 3
    values = []
    for face in range(6):
        d = square(face, n, split=split)
        shape = d.shape[:2]
        rays = np.broadcast_to(start, (d[..., 0].size, 3)), d.reshape(-1, 3)
        hit = world.hit(*rays)
        k, far = hit[0], hit[1]
        away = np.where(k < 0, REACH, np.minimum(far, REACH)) / REACH
        rad = world.radiance(*rays, hit=hit) if isinstance(world, World) else world.radiance(*rays)
        got = np.concatenate([rad.reshape(-1, 6), away[:, None]], 1)
        got = got.reshape(shape[0] // split, split, shape[1] // split, split, 7).mean((1, 3))
        # A lit line thinner than the rays are apart would come out as a row of dots.
        lamp = np.where(k < 0, False, world.glows[np.maximum(k, 0)])
        lamp = lamp.reshape(shape[0] // split, split, shape[1] // split, split).any((1, 3))
        near = np.pad(lamp, 2)
        near = np.max([np.roll(near, (y, x), (0, 1)) for y in range(-2, 3) for x in range(-2, 3)], 0)[2:-2, 2:-2]
        if near.any():
            fine = square(face, n, split=FINE)
            fine = fine.reshape(n + 2 * PAD, FINE, n + 2 * PAD, FINE, 3).swapaxes(1, 2)[near].reshape(-1, 3)
            seen = world.radiance(np.broadcast_to(start, fine.shape), fine).reshape(-1, FINE * FINE, 6)
            got[near, :6] = seen.mean(1)
        _paste(atlas, place, block, n, 0, face, got)
        # A 32 pixel cube, by area, is plenty of source for the rough levels.
        inner = got[PAD:-PAD, PAD:-PAD]
        step = n // 32
        values.append(inner.reshape(32, step, 32, step, 7).mean((1, 3)).reshape(-1, 7))
    return atlas, np.concatenate(values)


def cube(world, at, n):
    """Both responses as one atlas of linear radiance and distance, sky block first."""
    place, width, block = layout(n)
    atlas, values = _level0(world, at, n, place, width, block)
    source = _SOURCE_DIRS, values
    for level in range(1, LEVELS):
        for face in range(6):
            d = square(face, n >> level)
            got = lobes(source, _SOURCE_WEIGHT, d.reshape(-1, 3), ROUGH[level])
            _paste(atlas, place, block, n, level, face, got.reshape(*d.shape[:2], 7))
    return atlas, block


def encode(atlas, block):
    """Eight bits per channel, colour square root coded with one scale per response."""
    scales, out = [], np.empty(atlas.shape, "u1")
    for k in range(2):
        part = atlas[k * block : (k + 1) * block, :, :3]
        # Only a lit fitting or the open sky is brighter, and those may clip.
        top = float(np.clip(np.quantile(part.max(-1), 0.995), 1e-3, 2.0))
        scales.append(round(top, 5))
        out[k * block : (k + 1) * block, :, :3] = np.round(255 * np.sqrt(np.clip(part / top, 0, 1)))
    out[..., 3] = np.round(255 * np.clip(atlas[..., 3], 0, 1))
    return out, scales


def render(s, cache, folder):
    """Write every room's atlas in both sizes and describe them in ``s.spec["probes"]``."""
    world = World(s, cache)
    probes = s.spec["probes"]
    for n in SIZES:
        (folder / f"probe{n}").mkdir(parents=True, exist_ok=True)
    for i, probe in enumerate(probes):
        probe["capture"], probe["clearance"] = world.free(probe)
        probe["clearance"] = round(probe["clearance"], 3)
        probe["atlas"] = f"probe{i}"
    if not probes:
        return 0
    for n in SIZES:
        place, width, block = layout(n)
        atlases, sources = zip(*(_level0(world, p["capture"], n, place, width, block) for p in probes))
        stacked = np.stack(sources, axis=1)
        for level in range(1, LEVELS):
            for face in range(6):
                d = square(face, n >> level)
                got = lobes((_SOURCE_DIRS, stacked), _SOURCE_WEIGHT, d.reshape(-1, 3), ROUGH[level])
                got = got.reshape(*d.shape[:2], len(probes), 7)
                for i, atlas in enumerate(atlases):
                    _paste(atlas, place, block, n, level, face, got[:, :, i])
        for i, (probe, atlas) in enumerate(zip(probes, atlases)):
            image, scales = encode(atlas, block)
            probe[f"scale{n}"] = scales
            Image.fromarray(image).save(folder / f"probe{n}/probe{i}.png")
    return len(probes)
