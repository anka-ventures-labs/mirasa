"""Draw the library's illustrative atlas: a hazy treeline, open ground, a plain facade.

A unit whose photos show what is outside asks for more: ``faces`` are the neighbours' own storeys,
bays and colours, and ``land: city`` puts roofs and towers where the fields were. ``illustration``
draws those over the library's atlas, from numbers alone. No photograph is in it.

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


def city_far(rng):
    """Roofs up to the horizon and towers in the haze, drawn in rows from far to near."""
    _, _, w, h = pano.inner("far")
    e = 11 - (np.arange(h) + 0.5)[:, None] / h * 30
    a = (np.arange(w) + 0.5)[None] / w * 120 - 60
    haze = np.array([0.44, 0.47, 0.50])
    rgb, alpha = np.ones((h, w, 3)) * haze, np.zeros((h, w))

    def block(left, wide, foot, top, tone, near, storey):
        x = (a[0] > left) & (a[0] < left + wide)
        y = (e[:, 0] < top) & (e[:, 0] > foot)
        rows = 0.82 + 0.3 * ((e[y, 0] / storey) % 1 > 0.45)
        cols = 0.92 + 0.16 * (((a[0, x] - left) / (storey * 1.3)) % 1 > 0.5)
        paint = np.array(tone) * (rows[:, None] * cols[None])[..., None]
        rgb[np.ix_(y, x)] = paint * near + haze * (1 - near)
        alpha[np.ix_(y, x)] = 1

    ground_tone = np.array([0.24, 0.26, 0.24])
    down = np.clip((0.3 - e) / 19, 0, 1)
    low = (e < 0.3).ravel()
    rgb[low] = (ground_tone * down[..., None] ** 0.5 + haze * (1 - down[..., None] ** 0.5))[low]
    alpha[low] = 1
    tones = ([0.42, 0.40, 0.38], [0.36, 0.37, 0.40], [0.47, 0.45, 0.41], [0.30, 0.31, 0.33])
    # Towers that stand far off, then lower blocks and roofs that come closer below the horizon.
    for near, count, tall, foot, wide, storey in ((0.25, 26, (0.8, 3.4), 0, (0.7, 1.8), 0.16),
                                                  (0.45, 16, (1.0, 5.5), -1.5, (1.0, 2.6), 0.24)):
        for left in rng.uniform(-60, 60, count):
            block(left, rng.uniform(*wide), foot, rng.uniform(*tall), tones[rng.integers(4)], near, storey)
    for level, near in zip(np.linspace(-0.6, -18, 34), np.linspace(0.3, 0.95, 34)):
        size = 0.35 + 0.11 * abs(level)
        for left in np.arange(-60, 60, size * 1.5) + rng.uniform(0, size):
            if rng.random() < 0.72:
                roof = np.array(ROOFS[rng.choice(len(ROOFS), p=OFTEN)]) * rng.uniform(0.85, 1.15)
                block(left, size * rng.uniform(0.7, 1.4), level - size * 0.5, level + size * rng.uniform(0, 0.35), roof, near, size)
            elif rng.random() < 0.6:
                block(left, size, level - size * 0.4, level + size * 0.15, [0.12, 0.18, 0.10], near, size * 9)
    alpha = alpha * np.clip((e + 19) / 2, 0, 1)
    return np.dstack([rgb, alpha]).astype("f4")


ROOFS = [[0.40, 0.40, 0.41], [0.47, 0.46, 0.43], [0.33, 0.34, 0.36], [0.44, 0.41, 0.36], [0.38, 0.25, 0.21], [0.25, 0.30, 0.36]]
OFTEN = [0.27, 0.24, 0.19, 0.14, 0.11, 0.05]


def city_ground(rng, name, rows):
    """Terraces back to back between streets with trees, from above."""
    _, _, w, h = pano.inner(name)
    out = np.ones((h, w, 3)) * np.array([0.21, 0.21, 0.22])
    deep = h / rows
    for row in range(rows):
        # Two terraces share a yard wall. A street runs before and behind the pair.
        top = int(row * deep + (0.16 if row % 2 == 0 else 0.02) * deep)
        end = int((row + 1) * deep - (0.02 if row % 2 == 0 else 0.16) * deep)
        x, lane = 0.0, rng.uniform(5, 14)
        while x < w:
            wide = deep * rng.uniform(0.22, 0.6)
            lane -= 1
            if lane < 0:
                x, lane = x + deep * 0.25, rng.uniform(5, 14)
                continue
            back = int((end - top) * rng.uniform(0, 0.22))
            c, d = (top, end - back) if row % 2 else (top + back, end)
            left, right = int(x), max(int(x) + 1, int(x + wide - 0.5))
            paint = np.array(ROOFS[rng.choice(len(ROOFS), p=OFTEN)]) * rng.uniform(0.75, 1.15)
            out[c:d, left:right] = paint
            if rng.random() < 0.5:
                # A stair head or a water tank, and its shade.
                m, n = (c + d) // 2, max(2, (d - c) // 5)
                out[m : m + n, left:right] = paint * 0.72
            x += wide
    trees = noise(rng, h, w, (rows * 3, rows * 3)) + 0.6 * noise(rng, h, w, (rows // 2 + 2, rows // 2 + 2))
    cover = np.clip((trees - 0.8) * 4, 0, 1)[..., None]
    leaf = np.array([0.13, 0.19, 0.10]) * np.clip(1 + 0.3 * noise(rng, h, w, (h // 4, w // 4)), 0.5, 1.6)[..., None]
    return np.dstack([out * (1 - cover) + leaf * cover, np.zeros((h, w))]).astype("f4")


def face(spec):
    """The full facade of one neighbour, with whatever its photo did not say filled in."""
    return dict(x=0, z=[0, spec["width_m"]], storey_m=spec["storey_m"], podium_storeys=4, paint=PAINT | spec.get("paint", {}),
                bays=[dict(kind=b["kind"], z=b["x"]) for b in spec["bays"]], bands=[[0, spec["width_m"]]] if spec.get("bands", True) else [],
                fins=spec.get("fins", []), boxes=[])  # fmt: skip


# The player lights the view for each time of day. At noon this brings a colour read from a photo
# back to about what the photo showed.
NOON = 0.45


def illustration(spec):
    """The atlas of an illustrated view as eight-bit pixels: the library's, with this unit's own parts."""
    with Image.open(LIBRARY / "generic.webp") as im:
        base = np.asarray(im.convert("RGBA"))
    faces, city = (spec or {}).get("faces", []), (spec or {}).get("land") == "city"
    if not faces and not city:
        return base
    out = np.zeros((*base.shape[:2], 4), "f4")
    names = [f"wing{i}" for i in range(len(faces))]
    for name, item in zip(names, faces):
        pano.place(out, pano.REGIONS[name], pano.elevation(face(item), name) * [NOON, NOON, NOON, 1])
    if city:
        rng = np.random.default_rng(20261)
        pano.place(out, pano.REGIONS["far"], city_far(rng) * [0.8, 0.8, 0.8, 1])
        pano.place(out, pano.REGIONS["near"], city_ground(rng, "near", 14) * [NOON, NOON, NOON, 1])
        pano.place(out, pano.REGIONS["field"], city_ground(rng, "field", 30) * [NOON, NOON, NOON, 1])
        names += ["far", "near", "field"]
    drawn, result = pano.finish(out), base.copy()
    for name in names:
        x, y, w, h = pano.REGIONS[name]
        result[y : y + h, x : x + w] = drawn[y : y + h, x : x + w]
    return result


def atlas():
    rng = np.random.default_rng(20260)
    out = np.zeros((pano.ATLAS[1], pano.ATLAS[0], 4), "f4")
    pano.place(out, pano.REGIONS["far"], far(rng))
    pano.place(out, pano.REGIONS["near"], ground(rng, "near", 1))
    pano.place(out, pano.REGIONS["field"], ground(rng, "field", 2))
    for name in ("wing0", "wing1"):
        pano.place(out, pano.REGIONS[name], pano.elevation(FACADE, name))
    return pano.finish(out)


if __name__ == "__main__":
    LIBRARY.mkdir(exist_ok=True)
    Image.fromarray(atlas(), "RGBA").save(LIBRARY / "generic.webp", quality=82, method=6, exact=True)
    print("GENERIC", (LIBRARY / "generic.webp").stat().st_size)
