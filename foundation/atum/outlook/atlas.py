"""Where the pictures of a view lie in its one atlas, and a house front drawn on a grid of bays and storeys.

``far`` holds the skyline as a strip of azimuth and elevation, alpha being where it is not sky. ``near`` holds open
ground from above. ``wing0`` to ``wing3`` hold the fronts of neighbours, alpha being the windows that glow at night. A band of 512
rows below them holds what stands and lies on the ground, see ``town.regions``. Each region is inset by PAD, and its edge fills the pad.
"""

import math

import numpy as np
from PIL import Image, ImageDraw

from . import town

ATLAS = (2048, 1024)
# x, y, width, height.
REGIONS = {
    "far": (0, 0, 1024, 512),
    "wing1": (0, 512, 1024, 512),
    "near": (1024, 0, 512, 1024),
    "wing0": (1536, 512, 512, 512),
}
PAD = 8
# Share of a front's rows given to four typical storeys. The rest is its podium.
UPPER = 0.75


def regions(plan):
    """Where everything lies in the atlas of this plan, and the atlas's width and height."""
    found, y = dict(REGIONS), ATLAS[1]
    if len(plan.get("faces", [])) > 2:
        found["wing2"], found["wing3"] = (0, y, 1024, 512), (1024, y, 1024, 512)
        y += 512
    found |= town.regions(y)
    return found, (ATLAS[0], y + 512)


def linear(c):
    c = np.clip(c, 0, 255) / 255
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4).astype("f4")


def encoded(c):
    c = np.clip(c, 0, 1)
    return 255 * np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


def inner(region):
    x, y, w, h = REGIONS[region] if isinstance(region, str) else region
    return x + PAD, y + PAD, w - 2 * PAD, h - 2 * PAD


def elevation(spec, name):
    """An opaque elevation of a flank: four typical storeys, then its podium.

    The grid of bays, slabs and frames is measured from the photo. No photographed opening
    is reused. Panes are flat glass, and alpha marks the ones that glow at night."""
    _, _, w, h = inner(name)
    big = 3
    upper = round(h * UPPER)
    z0, z1 = spec["z"]
    storey = spec["storey_m"]
    paint = {k: tuple(v) for k, v in spec["paint"].items()}
    X = lambda z: (z - z0) / (z1 - z0) * w * big  # noqa: E731
    parts = []
    for rows, storeys, low in ((upper, 4, False), (h - upper, spec["podium_storeys"], True)):
        im = Image.new("RGB", (w * big, rows * big), paint["podium" if low else "wall"])
        glow = Image.new("L", im.size, 0)
        pen, lamp = ImageDraw.Draw(im), ImageDraw.Draw(glow)
        Y = lambda up: rows * big - up / (storeys * storey) * rows * big  # noqa: E731, B023
        box = lambda d, za, zb, ua, ub, c: d.rectangle(  # noqa: E731
            [X(za), Y(ub), X(zb) - 1, Y(ua) - 1], fill=c  # noqa: B023
        )
        for bay in spec["bays"]:
            za, zb = bay["z"]
            kind = bay["kind"]
            if kind == "panel":
                box(pen, za, zb, 0, storeys * storey, paint["podium" if low else "panel"])
            for k in range(storeys):
                up = k * storey
                if kind == "window":
                    pane = (za, zb, up + 1.05, up + 2.45)
                    box(pen, za - 0.06, zb + 0.06, up + 0.99, up + 2.51, paint["frame"])
                elif kind in ("balcony", "recess"):
                    pane = (za, zb, up + 0.2, up + 2.75)
                else:
                    continue
                box(pen, *pane, paint["glass"])
                left, right, foot, head = pane
                mix = lambda c, d, t: tuple(  # noqa: E731
                    round(x * (1 - t) + y * t) for x, y in zip(paint[c], paint[d])
                )
                count = max(1, round((zb - za) / 1.6))
                if kind == "window":
                    # A pane greys a little toward the top, where it mirrors the sky.
                    box(pen, left, right, foot + 0.7, head, mix("glass", "frame", 0.35))
                    box(pen, (left + right) / 2 - 0.03, (left + right) / 2 + 0.03, foot, head,
                        paint["frame"])  # fmt: skip
                    glows = [(left + 0.06, right - 0.06, foot + 0.06, head - 0.06)]
                else:
                    # A recess: shaded wall, glazed doors in it, the slab's shadow, a railing.
                    box(pen, left, right, foot, head, mix("rail", "wall", 0.22))
                    step = (right - left) / count
                    glows = []
                    for part in range(count):
                        a = left + step * (part + 0.14)
                        door = (a, a + step * 0.72, foot + 0.05, head - 0.35)
                        box(pen, *door, paint["glass"])
                        box(pen, a + step * 0.34, a + step * 0.38, *door[2:], paint["frame"])
                        glows.append((door[0], door[1], foot + 1.1, door[3]))
                    box(pen, left, right, head - 0.4, head, mix("glass", "rail", 0.5))
                    box(pen, left, right, foot, foot + 1.02, paint["rail"])
                    box(pen, left, right, foot + 1.02, foot + 1.08, paint["frame"])
                    slab = paint["slab" if kind == "balcony" else "cream"]
                    slab = paint["podium_slab"] if low else slab
                    box(pen, za, zb, up + 2.75, up + storey, slab)
                    box(pen, za, zb, up, up + 0.2, slab)
                for part, lit in enumerate(glows):
                    seed = math.sin(k * 127.1 + (za + part) * 311.7 + low * 74.7) * 43758.5453
                    seed -= math.floor(seed)
                    if seed > 0.8:
                        box(lamp, *lit, 70 + int(700 * (seed - 0.8)))
        if not low:
            for za, zb in spec["bands"]:
                for k in range(storeys):
                    box(pen, za, zb, k * storey - 0.2, k * storey + 0.2, paint["slab"])
                box(pen, za, zb, 4 * storey - 0.2, 4 * storey, paint["slab"])
            for za, zb in spec["fins"]:
                box(pen, za, zb, 0, storeys * storey, paint["slab"])
            for za, zb in spec["boxes"]:
                # Every fourth storey wears a projecting white frame.
                for a in (za, zb - 0.45):
                    box(pen, a, a + 0.45, 3 * storey, 4 * storey, paint["white"])
                for u in (3 * storey - 0.05, 4 * storey - 0.45):
                    box(pen, za, zb, u, u + 0.45, paint["white"])
        size = (w, rows)
        rgb = np.asarray(im.resize(size, Image.Resampling.BOX), "f4")
        lit = np.asarray(glow.resize(size, Image.Resampling.BOX), "f4")
        parts.append(np.dstack([linear(rgb), lit / 255]))
    out = np.vstack(parts)
    return out


def place(atlas, at, region):
    x, y, w, h = at
    pad = [(PAD, PAD), (PAD, PAD), (0, 0)]
    atlas[y : y + h, x : x + w] = np.pad(region, pad, mode="edge")


def finish(atlas):
    rgb = encoded(atlas[..., :3])
    return np.dstack([rgb, np.clip(atlas[..., 3:], 0, 1) * 255]).round().astype("u1")
