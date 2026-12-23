"""Draw the library's illustrative atlas: a hazy treeline, open ground, a plain facade.

    python -m foundation.exterior.generic

It is procedural from a fixed seed, shows no real place and is dedicated to the public
domain (CC0-1.0). It has the regions of a photographed atlas, so the player cannot tell
the two apart and needs no second path.
"""

import numpy as np
from PIL import Image

from . import pano
from .build import LIBRARY

PAINT = {
    "wall": [170, 170, 172], "panel": [150, 150, 156], "slab": [200, 200, 200],
    "white": [208, 208, 206], "cream": [192, 186, 172], "frame": [110, 112, 116],
    "glass": [70, 80, 88], "rail": [86, 90, 94], "podium": [120, 120, 122],
    "podium_slab": [140, 140, 142],
}  # fmt: skip
FACADE = {
    "x": -20, "z": [-26, 0], "storey_m": 3.2, "podium_storeys": 4, "paint": PAINT,
    "bays": [{"kind": "window", "z": [z, z + 1.8]} for z in (-24.4, -18.0, -11.6, -5.2)]
    + [{"kind": "balcony", "z": [z, z + 3.2]} for z in (-22.0, -15.6, -9.2)],
    "bands": [[-26, 0]], "fins": [], "boxes": [],
}  # fmt: skip


def noise(rng, h, w, cells, wrap=False):
    """Smooth value noise, optionally seamless from left to right."""
    a = rng.normal(size=(cells[0] + 3, cells[1] + 3)).astype("f4")
    if wrap:
        a[:, -3:] = a[:, :3]
    im = Image.fromarray(a).resize(
        (w * (cells[1] + 3) // cells[1], h * (cells[0] + 3) // cells[0]), Image.Resampling.BICUBIC
    )
    return np.asarray(im)[:h, :w]


def far(rng):
    _, _, w, h = pano.inner("far")
    e = 11 - (np.arange(h) + 0.5)[:, None] / h * 30
    haze = np.array([0.40, 0.43, 0.46])
    rgb = np.ones((h, w, 3)) * haze
    alpha = np.zeros((h, w))
    # From the horizon down: pale hills, then three rows of trees that gain contrast.
    rows = [(0.7, 0.5, 4, 0.12, [0.33, 0.38, 0.40]), (-1.2, 0.5, 18, 0.35, [0.22, 0.28, 0.22]),
            (-4.0, 0.9, 40, 0.6, [0.14, 0.20, 0.12]), (-8.5, 1.3, 64, 0.85, [0.09, 0.15, 0.07])]  # fmt: skip
    for level, rough, cells, near, tone in rows:
        top = level + rough * 0.6 * noise(rng, 1, w, (1, cells))[0]
        top = top + rough * 0.25 * noise(rng, 1, w, (1, cells * 4))[0]
        cover = np.clip((top - e) / 0.12, 0, 1)
        leaf = 1 + 0.35 * near * noise(rng, h, w, (cells, cells * 2))
        leaf = leaf + 0.25 * near * noise(rng, h, w, (cells * 3, cells * 6))
        paint = np.array(tone) * np.clip(leaf, 0.45, 1.7)[..., None]
        paint = paint * near + haze * (1 - near)
        rgb = rgb * (1 - cover[..., None]) + paint * cover[..., None]
        alpha = np.maximum(alpha, cover)
    alpha = alpha * np.clip((e + 19) / 2, 0, 1)
    return np.dstack([rgb, alpha]).astype("f4")


def ground(rng, name, scale):
    _, _, w, h = pano.inner(name)
    cloud = noise(rng, h, w, (6 * scale, 6 * scale)) + 0.5 * noise(rng, h, w, (24, 24))
    fine = noise(rng, h, w, (h // 5, w // 5))
    grass = np.array([0.13, 0.19, 0.08]) * np.clip(1 + 0.16 * cloud + 0.14 * fine, 0.5, 1.6)[..., None]
    soil = np.array([0.30, 0.27, 0.21]) * np.clip(1 + 0.1 * fine, 0.6, 1.4)[..., None]
    bare = np.clip(cloud - 1.1, 0, 0.6)[..., None]
    return np.dstack([grass * (1 - bare) + soil * bare, np.zeros((h, w))]).astype("f4")


def atlas():
    rng = np.random.default_rng(20260)
    out = np.zeros((pano.ATLAS[1], pano.ATLAS[0], 4), "f4")
    pano.place(out, "far", far(rng))
    pano.place(out, "near", ground(rng, "near", 1))
    pano.place(out, "field", ground(rng, "field", 2))
    for name in ("wing0", "wing1"):
        pano.place(out, name, pano.elevation(FACADE, name))
    return pano.finish(out)


if __name__ == "__main__":
    LIBRARY.mkdir(exist_ok=True)
    Image.fromarray(atlas(), "RGBA").save(LIBRARY / "generic.webp", quality=82, method=6, exact=True)
    print("GENERIC", (LIBRARY / "generic.webp").stat().st_size)
