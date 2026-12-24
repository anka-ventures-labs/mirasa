"""Compose a unit's real view from its own media, with neighbours' openings painted out.

One 2048 by 1024 RGBA atlas holds four regions (``REGIONS``):

- ``far``: the skyline as an azimuth and elevation strip. Alpha is the sky matte.
- ``near`` and ``field``: the ground seen from above, rectified on its own plane.
- ``wing0`` and ``wing1``: flanking facades, redrawn on the photo's measured grid. Alpha
  marks a window lit at night.

A unit that also looks out to another side has one more band of 512 rows for each entry in
``sides``: ``side0`` holds its strip, stored on its side, and ``facade0`` the opposite wall.
A ``wide`` side, a whole front, is stored upright and takes 1024 rows from edge to edge. A side
that is ``like`` another shows that side's strip and takes none.

An illustrated view adds a band for its third and fourth facade, and one for what lies on its ground and for the roofs of its neighbours.

Everything is measured from ``anchor``, the eye that took the still. The atlas is private
until its pixels match a review in the unit's exterior.json (see ``privacy``).
"""

import io
import math
import subprocess
import tempfile
import unicodedata
from hashlib import sha256
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageOps

from . import project, town
from .project import Camera, blur, sample

ATLAS = (2048, 1024)
# x, y, width, height. Each region is inset by PAD, and its edge texels fill the pad.
REGIONS = {
    "far": (0, 0, 1024, 512),
    "wing1": (0, 512, 1024, 512),
    "near": (1024, 0, 512, 1024),
    "field": (1536, 0, 512, 512),
    "wing0": (1536, 512, 512, 512),
}
PAD = 8
GREY = np.array([0.2126, 0.7152, 0.0722], "f4")
# Share of a wing's rows given to its upper part, which is close to the eye.
UPPER = 0.75


def regions(spec):
    """Where everything lies in the atlas of this spec, and the atlas's width and height.

    Without a front view the bands of the sides start at the top."""
    found, y = (dict(REGIONS), ATLAS[1]) if not spec or spec.get("mode") != "strips" else ({}, 0)
    for i, side in enumerate((spec or {}).get("sides", [])):
        if "like" in side:
            continue
        if side.get("wide"):
            found[f"side{i}"] = (0, y, 2048, 1024)
        else:
            found[f"side{i}"], found[f"facade{i}"] = (0, y, 1024, 512), (1024, y, 1024, 512)
        y += found[f"side{i}"][3]
    if spec and spec.get("mode", "generic") in ("massing", "generic"):
        if len(spec.get("faces", [])) > 2:
            found["wing2"], found["wing3"] = (0, y, 1024, 512), (1024, y, 1024, 512)
            y += 512
        if spec.get("mode") == "massing" or spec.get("ground") or spec.get("land") == "city":
            found |= town.regions(y)
            y += 512
    return found, (ATLAS[0], y)


def like(spec):
    """The sides, each one that is ``like`` another with that side's picture filled in."""
    sides = spec.get("sides", [])
    return [dict(sides[side["like"]], **side) if "like" in side else side for side in sides]


def linear(c):
    c = np.clip(c, 0, 255) / 255
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4).astype("f4")


def encoded(c):
    c = np.clip(c, 0, 1)
    return 255 * np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


def digest(path):
    return sha256(Path(path).read_bytes()).hexdigest()


def found_in(media, name):
    """A media file by name, however the disk composes its accents."""
    plain = lambda t: unicodedata.normalize("NFC", t)  # noqa: E731
    for path in Path(media).iterdir():
        if plain(path.name) == plain(name) and path.is_file():
            return path
    raise ValueError("The unit's exterior media is not in this folder")


def pixel_digest(rgba):
    """Of the decoded pixels, so a new PNG encoder does not void a review."""
    h, w = rgba.shape[:2]
    return sha256(f"{w}x{h}:RGBA8:".encode() + rgba.tobytes()).hexdigest()


def inner(region):
    x, y, w, h = REGIONS[region] if isinstance(region, str) else region
    return x + PAD, y + PAD, w - 2 * PAD, h - 2 * PAD


# ---------- sources ----------


def stills(source, path):
    """[(linear image, camera)] of a photo or of the listed frames of a clip."""
    if "camera" in source:
        with Image.open(path) as im:
            upright = ImageOps.exif_transpose(im)
            if list(upright.size) != list(source["camera"]["size"]):
                raise ValueError(f"The upright still is {upright.size}, expected {source['camera']['size']}")
            image = linear(np.asarray(upright.convert("RGB"), "f4"))
        return [(image, Camera(**source["camera"]))]
    size = tuple(source["size"])
    last = max(f[0] for f in source["frames"]) + 1
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run(
            ["ffmpeg", "-v", "error", "-ss", str(source["start_s"]), "-i", str(path)]
            + ["-vf", f"fps={source['rate']}", "-frames:v", str(last)]
            + [f"{folder}/%04d.png"],
            check=True,
        )
        found = []
        for index, *pose in source["frames"]:
            with Image.open(f"{folder}/{index + 1:04d}.png") as im:
                if im.size != size:
                    raise ValueError(f"The clip decodes at {im.size}, expected {size}")
                image = linear(np.asarray(im.convert("RGB"), "f4"))
            for a, b, c, d, *between in source.get("mask", []):
                # A stamp or a reflection that stays put in the frame, or in the frames from one
                # index to another. Black counts as a bar.
                if between and not between[0] <= index <= between[1]:
                    continue
                w, h = size
                image[int(b * h) : int(np.ceil(d * h)), int(a * w) : int(np.ceil(c * w))] = 0
            found.append((image, Camera(size, source["focal_px"], (0, 0), *pose)))
    return found


def seen(shots, d):
    """Every shot resampled along ``d``: colours, and NaN where a shot saw nothing."""
    out = []
    for image, camera in shots:
        u, v, ok = camera.pixels(d)
        out.append(np.where(ok[..., None], sample(image, u, v), np.nan))
    return np.array(out, "f4")


def quantile(stack, q):
    """Per-pixel quantile over the shots that saw it. NaN where none did."""
    ranked = np.sort(stack, axis=0)
    count = np.isfinite(ranked[..., 0]).sum(0)
    at = np.clip(np.round((count - 1) * q), 0, None).astype(int)
    return np.take_along_axis(ranked, at[None, ..., None], 0)[0]


def gain(layer, base):
    """The exposure step between two shots of the same view, channel by channel."""
    both = np.isfinite(layer[..., 0]) & np.isfinite(base[..., 0])
    if both.sum() < 500:
        return np.ones(3, "f4")
    return np.median(base[both], 0) / np.maximum(np.median(layer[both], 0), 1e-4)


def inpaint(rgb, hole):
    """Fill holes from their surroundings, coarse to fine, so nothing leaves a mark."""
    known = np.where(hole[..., None], 0, np.nan_to_num(rgb)).astype("f4")
    weight = (~hole).astype("f4")[..., None]
    out, need = known.copy(), hole.copy()
    for radius in (2, 5, 12, 30, 80, 200):
        if not need.any():
            break
        w = blur(weight, radius)
        good = need & (w[..., 0] > 0.02)
        out[good] = (blur(known, radius) / np.maximum(w, 1e-6))[good]
        need &= ~good
    return out


# ---------- skyline ----------


def far_view(spec, shots):
    """The strip above the horizon and a little below it, with its sky removed."""
    x, y, w, h = inner("far")
    az, el = spec["azimuth"], spec["elevation"]
    d = project.strip(az, el, (w, h))
    a = az[0] + (np.arange(w) + 0.5) / w * (az[1] - az[0])
    e = (el[1] - (np.arange(h) + 0.5) / h * (el[1] - el[0]))[:, None]
    A, E = np.broadcast_arrays(a[None], e)
    out = np.full((h, w, 3), np.nan, "f4")
    layers, exposure = [], {}
    for layer in spec["layers"]:
        # Work only on the part this layer may fill. The stacks are large.
        lo, hi = layer.get("azimuth", az)
        cut = np.s_[(e[:, 0] >= layer.get("above", -90)), :][0].nonzero()[0]
        cols = np.flatnonzero((a >= lo) & (a <= hi))
        box = np.s_[cut[0] : cut[-1] + 1, cols[0] : cols[-1] + 1]
        stack = seen(shots[layer["source"]], d[box])
        count = np.isfinite(stack[..., 0]).sum(0)
        # A median drops drops and reflections. A high quantile also drops a dark rail.
        part = quantile(stack, layer.get("quantile", 0.5))
        part[count < min(len(stack), layer.get("least", 1))] = np.nan
        got = np.full((h, w, 3), np.nan, "f4")
        got[box] = part
        layers.append((layer, got))
    base = next(got for layer, got in layers if layer.get("tone"))
    for layer, got in layers:
        step = gain(got, base)
        exposure[layer["source"]] = step
        got = got * step
        have = np.isfinite(got[..., 0])
        # Feather into what is already there, and simply add where nothing is.
        soft = blur(have.astype("f4"), 5)
        t = np.where(np.isfinite(out[..., 0]), np.clip(soft * 2 - 1, 0, 1), 1)[..., None]
        out = np.where(have[..., None], np.nan_to_num(out) * (1 - t) + got * t, out)

    column = lambda v: int(round((v - az[0]) / (az[1] - az[0]) * w))  # noqa: E731
    row = lambda v: int(round((el[1] - v) / (el[1] - el[0]) * h))  # noqa: E731
    for patch in spec.get("continue", []):
        # Beyond the footage: neighbouring imagery carried on. Listed in the record.
        (a0, a1), to = patch["from"], patch["to"]
        cut = out[: row(patch["above"]), column(a0) : column(a1)]
        if patch.get("mirror"):
            cut = cut[:, ::-1]
        x0 = column(to)
        x1 = min(w, x0 + cut.shape[1])
        sink = row(patch["above"] - patch.get("lower_deg", 0)) - row(patch["above"])
        cut = np.roll(cut, sink, 0)
        cut = cut[:, : x1 - x0]
        fade = np.clip((row(patch["above"]) - np.arange(len(cut))) / 10, 0, 1)[:, None, None]
        old = out[: len(cut), x0:x1]
        out[: len(cut), x0:x1] = np.where(
            np.isfinite(old), old * (1 - fade) + cut * fade, cut
        )
    for patch in spec.get("clone", []):
        # A drop on the pane, covered with the same storey of the view beside it.
        (a0, e0, a1, e1), dx = patch["box"], column(patch["from"]) - column(patch["box"][0])
        t = np.minimum.reduce([(A - a0), (a1 - A), (E - e0), (e1 - E)]) / 0.7
        t = np.clip(t, 0, 1)[..., None]
        out = out * (1 - t) + np.nan_to_num(np.roll(out, -dx, 1)) * t
    line = np.array(spec["skyline"], "f4")
    edge = np.interp(a, line[:, 0], line[:, 1])[None]
    # The line is drawn by hand to a few texels. Within that band the picture decides.
    band = spec.get("band_deg", 0.35)
    grey = np.nan_to_num(out @ GREY)
    above = E > edge + band
    sky = inpaint(np.where(above, grey, np.nan)[..., None], ~above)[..., 0]
    drop = np.clip((sky - grey) / np.maximum(sky * 0.22, 1e-3), 0, 1)
    alpha = np.where(above, 0, np.where(E < edge - band, 1, drop))
    for a0, a1, low, high in spec.get("haze", []):
        # Between towers the far city thins out into the sky without an edge.
        thin = np.clip((high - E) / (high - low), 0, 1) ** 1.5
        inside = np.clip(np.minimum(A - a0, a1 - A) / 0.15, 0, 1)
        alpha = np.where(E > low, np.minimum(alpha, 1 - inside * (1 - thin)), alpha)
    hole = ~np.isfinite(out[..., 0]) | (alpha < 0.6)
    out = inpaint(out, hole)
    out = np.dstack([out, alpha])
    # The flanking walls are real planes in the scene, so they may not appear here too.
    # Behind them the open part of the view is carried on by reflection.
    for a0, a1 in spec["behind_wings"]:
        x0, x1 = max(0, column(a0)), min(w, column(a1))
        n = x1 - x0
        out[:, x0:x1] = (out[:, x1 : x1 + n] if x0 == 0 else out[:, x0 - n : x0])[:, ::-1]
    # The foot of the strip dissolves into the ground plane behind it.
    out[..., 3] *= np.clip((E - el[0]) / spec.get("foot_deg", 2.0), 0, 1)
    return out, exposure


# ---------- planes ----------


def reflected(rgb, hole):
    """Carry the open ground on past what hides it, by reflection along each row."""
    h, w = hole.shape
    out = rgb.copy()
    at = np.arange(w)
    for y in range(h):
        free = np.flatnonzero(~hole[y])
        if len(free) < 16:
            continue
        a, b = free[0], free[-1]
        n = b - a
        t = np.abs((at - a) % (2 * n))
        out[y] = np.where(hole[y][:, None], rgb[y][a + np.where(t > n, 2 * n - t, t)], rgb[y])
    left = ~np.isfinite(out[..., 0])
    left |= ((~hole).sum(1) < 16)[:, None] & hole
    return inpaint(out, left)


def ground(rect, drop, shots, name, exposure):
    _, _, w, h = inner(name)
    x0, x1 = rect["x"]
    z0, z1 = rect["z"]
    x = x0 + (np.arange(w) + 0.5) / w * (x1 - x0)
    z = z0 + (np.arange(h) + 0.5) / h * (z1 - z0)
    x, z = np.meshgrid(x, z)
    got = seen(shots, np.stack([x, np.full_like(x, -drop), z], -1))[0] * exposure
    hole = ~np.isfinite(got[..., 0])
    for line in rect.get("walls", []):
        # A flank leans over the ground in the picture. Keep the open side of its foot.
        foot = np.interp(z, *np.array(line["line"], "f4").T[::-1])
        hole |= (x - foot) * line["side"] > 0
    out = reflected(got, hole)
    for a, b, c, d in rect.get("cover", []):
        # Lettering and anything else that names the place: flat paint, not a blur.
        sign = (x > a) & (x < b) & (z > c) & (z < d)
        out[sign] = np.median(out[sign], 0)
    # Alpha is the night glow of the near planes, and the ground has none.
    return np.dstack([out, np.zeros((h, w), "f4")])


def tones(spec, shots):
    """Paint brightness along a wing, measured where the photo shows bare wall.

    One number per metre, averaged over every storey: no opening can survive in it."""
    z0, z1 = spec["z"]
    z, y = np.meshgrid(np.arange(z0, z1, 0.1), np.arange(spec["podium_y"], -1, 0.1))
    got = seen(shots, np.stack([np.full_like(z, spec["x"]), y, z], -1))[0] @ GREY
    got = np.where(got > np.nanquantile(got, 0.35), got, np.nan)
    count = np.isfinite(got).sum(0)
    level = np.where(count > 20, np.nansum(got, 0) / np.maximum(count, 1), np.nan)
    known = np.isfinite(level)
    at = np.arange(len(level))
    level = np.interp(at, at[known], level[known])
    level = blur(np.repeat(level[None].astype("f4"), 3, 0), 12)[1]
    return np.clip(level / np.median(level), 0.75, 1.1)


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


def wing(spec, shots, name, exposure):
    """The elevation under the photo's own light: brighter toward the open end."""
    out = elevation(spec, name)
    w = out.shape[1]
    level = tones(spec, shots)
    out[..., :3] *= exposure * np.interp(np.arange(w) / w, np.linspace(0, 1, len(level)), level)[None, :, None]
    return out


# ---------- another side ----------


def past_bars(image, dark):
    """What a frame shows beyond louvres, rails and frames: everything clearly brighter."""
    grey = encoded(image) @ GREY
    return grey, blur((grey < dark).astype("f4"), 2) < 0.02


def side_view(side, shots):
    """The strip that a moving camera saw between bars, as if they were not there.

    A bar hides another part of the view in every frame. The middle of all clear samples
    therefore holds neither bars nor passers-by. Stored turned, long side upright, or as it
    is when it is wide."""
    x, y, w, h = inner(regions(dict(mode="strips", sides=[side]))[0]["side0"])
    if not side.get("wide"):
        w, h = h, w
    az, el = side["azimuth"], side["elevation"]
    d = project.strip(az, el, (w, h))
    dark = side["source"].get("bars_below", 70)
    stacks = []
    for limit in (dark, 0.6 * dark):
        # Dark leaves fail the first limit too. The second one lets them back in.
        stack = []
        for image, camera in shots:
            clear = past_bars(image, limit)[1].astype("f4")
            u, v, ok = camera.pixels(d)
            ok &= sample(blur(clear, 1)[..., None], u, v)[..., 0] > 0.99
            stack.append(np.where(ok[..., None], sample(image, u, v), np.nan).astype("f2"))
        stacks.append(np.array(stack))
    # Phones change exposure as they turn. Bring every frame to the common middle.
    few = stacks[0][:, ::4, ::4].astype("f4")
    step = np.ones((len(few), 3), "f4")
    for _ in range(4):
        middle = quantile(few * step[:, None, None], 0.5)
        for i, seen_ in enumerate(few):
            both = np.isfinite(seen_[..., 0]) & np.isfinite(middle[..., 0])
            if both.sum() > 60:
                step[i] = np.median(middle[both] / np.maximum(seen_[both], 1e-4), 0)
    out = np.full((h, w, 3), np.nan, "f4")
    for stack, q in zip(stacks, (0.5, 0.65)):
        for k in range(0, h, 64):
            part = quantile(stack[:, k : k + 64].astype("f4") * step[:, None, None], q)
            out[k : k + 64] = np.where(np.isfinite(out[k : k + 64]), out[k : k + 64], part)
    hole = ~np.isfinite(out[..., 0])
    out = inpaint(out, hole)
    e = el[1] - (np.arange(h) + 0.5) / h * (el[1] - el[0])
    if side.get("foot_deg"):
        out = foot(out, e - el[0], w / (az[1] - az[0]), side["foot_deg"])
    a = az[0] + (np.arange(w) + 0.5) / w * (az[1] - az[0])
    for a0, e0, a1, e1 in side.get("cover", []):
        # Lettering and anything else that names the place: flat paint, not a blur.
        sign = np.ix_((e > e0) & (e < e1), (a > a0) & (a < a1))
        if out[sign].size:
            out[sign] = np.median(out[sign].reshape(-1, 3), 0)
    # Land thins out into the live sky over the hazy band that the footage shows.
    low, high = side["haze"]
    alpha = np.clip((high - e) / (high - low), 0, 1)
    alpha = np.repeat((alpha * alpha * (3 - 2 * alpha))[:, None], w, 1)
    if side.get("skyline"):
        # A tower that stands up into the sky keeps its hard edge.
        roof = np.interp(a, *np.array(side["skyline"], "f4").T, left=-90, right=-90)
        alpha = np.maximum(alpha, np.clip((roof[None] - e[:, None]) / 0.2, 0, 1))
    out = np.dstack([out * side.get("exposure", 1), alpha])
    return out if side.get("wide") else np.swapaxes(out, 0, 1), float(hole.mean())


def foot(rgb, above, density, fade, spread=4):
    """Soften the picture's lowest ``fade`` degrees along the horizon, the very last ones most.

    The scene runs the last row on down to the ground at the visitor's feet. A sharp row would
    turn into stripes there, a soft one into plain ground. ``above`` is each row's height over
    the foot and ``density`` the pixels in a degree."""
    kernels = []
    for wide in (spread, 5 * spread):
        reach = min(max(1, round(3 * wide * density)), rgb.shape[1])
        kernel = np.exp(-0.5 * (np.arange(-reach, reach + 1) / (wide * density)) ** 2)
        kernels.append((reach, kernel / kernel.sum()))
    out = rgb.copy()
    for k in np.nonzero(above < fade)[0]:
        # Half way down the narrow blur is complete, and at the foot the wide one is.
        for (reach, kernel), start in zip(kernels, (fade, fade / 2)):
            t = np.clip((start - above[k]) / (fade / 2), 0, 1)
            # Reflected ends, as the strip itself goes on beyond the footage.
            row = np.pad(out[k], ((reach, reach), (0, 0)), mode="symmetric")
            soft = np.stack([np.convolve(row[:, c], kernel, "valid") for c in range(3)], -1)
            out[k] = out[k] * (1 - t * t * (3 - 2 * t)) + soft * t * t * (3 - 2 * t)
    return out


def facade(spec, name):
    """The wall opposite, redrawn on its measured grid as the wings are."""
    turned = dict(spec, z=spec["x"], bays=[dict(kind=b["kind"], z=b["x"]) for b in spec["bays"]])
    return elevation(turned, name)


# ---------- the atlas ----------


def place(atlas, at, region):
    x, y, w, h = at
    pad = [(PAD, PAD), (PAD, PAD), (0, 0)]
    atlas[y : y + h, x : x + w] = np.pad(region, pad, mode="edge")


def finish(atlas):
    rgb = encoded(atlas[..., :3])
    return np.dstack([rgb, np.clip(atlas[..., 3:], 0, 1) * 255]).round().astype("u1")


def compose(spec, media):
    """The sanitised atlas of a unit, from the media its spec was measured on."""
    at, (width, height) = regions(spec)
    atlas = np.zeros((height, width, 4), "f4")
    if spec["mode"] == "pano":
        front(spec, media, atlas)
    for i, side in enumerate(spec.get("sides", [])):
        if "like" in side:
            continue
        path = found_in(media, side["source"]["file"])
        if digest(path) != side["source"]["sha256"]:
            raise ValueError(f"The media behind side {i} has changed since it was measured")
        place(atlas, at[f"side{i}"], side_view(side, stills(side["source"], path))[0])
        if side.get("facade"):
            place(atlas, at[f"facade{i}"], facade(side["facade"], at[f"facade{i}"]))
    return finish(atlas)


def front(spec, media, atlas):
    """The five regions of the view that a still from the rail measures."""
    shots = {}
    for name, source in spec["sources"].items():
        path = found_in(media, source["file"])
        if digest(path) != source["sha256"]:
            raise ValueError(f"The media behind '{name}' has changed since it was measured")
        shots[name] = stills(source, path)
    strip, exposure = far_view(spec["far"], shots)
    # The step was measured on the hazy far field. Close by, half of it is veil, not light.
    exposure = {name: np.sqrt(step) for name, step in exposure.items()}
    place(atlas, REGIONS["far"], strip)
    for name in ("near", "field"):
        rect = spec["ground"][name]
        place(atlas, REGIONS[name], ground(rect, spec["drop_m"], shots["still"], name, exposure["still"]))
    for i, flank in enumerate(spec["wings"]):
        place(atlas, REGIONS[f"wing{i}"], wing(flank, shots["still"], f"wing{i}", exposure["still"]))


def png(rgba):
    """The atlas as a PNG with no metadata of any kind."""
    out = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(out, "PNG", compress_level=6)
    return out.getvalue()
