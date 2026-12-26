"""What lies and stands about on plain ground, read off an aerial photograph: a beach on a summer's day, a market place, a camp.

    python3 -m tools.measuring.scattered plan.json marks.json          everything found, as marks for along.py
    python3 -m tools.measuring.scattered plan.json marks.json sheets/  and pictures with what was found drawn over it

plan.json is one of along.py, with its photo, step, line, from and zero, and besides:
  ground  outlines of plain ground, each [[s, off], ...], metres along the line and to the left of it. Leave out bushes, water, wet sand and wrack
  shade   [x, z], the shadow on the ground, in metres of the place, of something one metre high. Measure one thing whose height you know: the sun is
          the same for all of a photograph. A mosaic of several flights may want one plan each
  bright  what share of light the ground gives back, [red, green, blue], for colours. Dry quartz sand is [0.42, 0.36, 0.27]
  drop    [[s, off], ...], found things that are none, each by a point within 1 m of it
  add     marks that the tool did not find, as they are to be. Without a `colour` they get that of the photograph. What was found in their place goes
  say     [{"near": [s, off], ...}], what you know better about the found thing within 1 m

Every mark has `kind`, a guess by size and shadow, and no more than that:
  parasol  something round with a shadow of its own size apart from it. `size` is how wide it is, twice
  board    long and narrow, a surfboard        towel   flat, without a shadow
  stands   the shadow of somebody upright. `s` and `off` are the feet, `tall` follows from the shadow
  low      something small of many colours with a small shadow: people who sit or lie, bags
`colour` is the share of light that it gives back against `bright`, as sRGB, so that the light of the day is taken out.

The photograph wants 0.3 m a pixel or finer. A person there is six pixels: that it is one follows from size, shadow and place.
"""
import json
import math
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage
from shapely.geometry import Point, Polygon

from tools.measuring import along

FINE = 8        # pixels a metre while looking


def light(a):
    a = np.asarray(a, float) / 255
    return np.where(a <= 0.04045, a / 12.92, ((a + 0.055) / 1.055) ** 2.4)


def srgb(share):
    v = np.clip(share, 0, 1)
    v = np.where(v <= 0.0031308, v * 12.92, 1.055 * v ** (1 / 2.4) - 0.055)
    return "#" + "".join(f"{round(float(k) * 255):02x}" for k in v)


def plain(photo, inside, reach=4.5):
    """The ground without what lies on it, the middle value of what is near and inside, and where that can be trusted."""
    thin = max(1, FINE // 2)
    small, on = photo[::thin, ::thin].astype("f4"), inside[::thin, ::thin]
    wide = 2 * round(reach * FINE / thin / 2) + 1
    # Outside counts as the nearest inside, or water and bushes would colour the edge.
    near = ndimage.distance_transform_edt(~on, return_distances=False, return_indices=True)
    out = [ndimage.zoom(ndimage.median_filter(small[..., b][tuple(near)], wide), thin, order=1, grid_mode=True, mode="nearest") for b in range(3)]
    pad = [(0, max(0, n - m)) for n, m in zip(photo.shape[:2], out[0].shape)]
    out = np.stack([np.pad(o, pad, mode="edge")[: photo.shape[0], : photo.shape[1]] for o in out], -1)
    # Where one ground becomes another, as at the edge of wet sand, the middle value is of neither.
    even, wide = out.mean(-1)[::thin, ::thin], 2 * round(FINE / thin) + 1
    step = ndimage.maximum_filter(even, wide) / np.maximum(ndimage.minimum_filter(even, wide), 1) > 1.13
    step = ndimage.zoom(step.astype("u1"), thin, order=0, grid_mode=True, mode="nearest") > 0
    return out, inside & ~np.pad(step, pad, mode="edge")[: photo.shape[0], : photo.shape[1]]


def shape(rows, cols):
    """Middle, length, breadth and direction (degrees to the left of the line) of some pixels."""
    x, y = (cols + 0.5) / FINE, -(rows + 0.5) / FINE
    middle = np.array([x.mean(), y.mean()])
    # A pixel is itself so and so wide.
    spread, way = np.linalg.eigh(np.cov(np.stack([x, y])) + np.eye(2) / 12 / FINE**2 if len(x) > 1 else np.eye(2) / 12 / FINE**2)
    long = way[:, 1] * (1 if way[0, 1] >= 0 else -1)
    # A full ellipse has a quarter of its half axis as spread, a rectangle a third. In between is within a tenth of both.
    return middle, 3.7 * math.sqrt(spread[1]), 3.7 * math.sqrt(spread[0]), math.degrees(math.atan2(long[1], long[0]))


def coloured(ratio, bright):
    """The colour of some pixels: that of their most coloured or lightest third, since the rest is mixed with what is beside it."""
    even = ratio.mean(-1)
    most = np.argsort(-(np.abs(ratio - even[:, None]).max(-1) / np.maximum(even, 0.25) + np.abs(even - 1)))[: max(4, len(ratio) // 3)]
    return srgb(np.median(ratio[most], 0) * np.array(bright))


def look(photo, inside, shade, bright=(0.42, 0.36, 0.27)):
    """Everything on the ground as (x to the right, y up, ...) in metres from the upper left corner."""
    under, inside = plain(photo, inside)
    ratio = light(photo) / np.maximum(light(under), 1e-3)
    even = ratio.mean(-1)
    tint = np.abs(ratio - even[..., None]).max(-1) / np.maximum(even, 0.25)
    dark = inside & (even < 0.45) & (tint < 0.75)
    lit = inside & ~dark & ((even > 1.22) | (tint > 0.24))
    lit = ndimage.binary_opening(lit, np.ones((2, 2)))
    shade = np.asarray(shade, float)
    away = shade / np.hypot(*shade)
    out = []
    shadows, count = ndimage.label(dark, np.ones((3, 3)))
    spots = {}
    for k, at in enumerate(ndimage.find_objects(shadows), 1):
        rows, cols = np.nonzero(shadows[at] == k)
        rows, cols = rows + at[0].start, cols + at[1].start
        if len(rows) / FINE**2 < 0.12: continue
        middle, long, broad, turn = shape(rows, cols)
        spots[k] = dict(at=middle, long=long, broad=broad, turn=turn, area=len(rows) / FINE**2, of=(rows, cols), free=True)
    bright_, count = ndimage.label(lit, np.ones((3, 3)))
    for k, at in enumerate(ndimage.find_objects(bright_), 1):
        rows, cols = np.nonzero(bright_[at] == k)
        rows, cols = rows + at[0].start, cols + at[1].start
        area = len(rows) / FINE**2
        if area < 0.18: continue
        middle, long, broad, turn = shape(rows, cols)
        colour = coloured(ratio[rows, cols], bright)
        own = None
        for spot in spots.values():
            gap = spot["at"] - middle
            ahead, aside = gap @ away, abs(gap[0] * away[1] - gap[1] * away[0])
            if spot["area"] > 1.1 and 0.5 < ahead < 3.6 and aside < 0.8 and (own is None or ahead < own[0]): own = ahead, spot
        row = dict(x=middle[0], y=middle[1], size=[round(long, 2), round(broad, 2)], turn=round(turn), colour=colour)
        if own and area > 0.9 and own[1]["free"]:
            wide = 2 * math.sqrt(max(area, own[1]["area"]) / math.pi)
            own[1]["free"] = False
            out.append(row | dict(kind="parasol", size=[round(wide, 1)] * 2, turn=0))
        elif 1.9 < long < 4.5 and long > 2.6 * broad and broad < 1.2: out.append(row | dict(kind="board"))
        elif 0.9 < area < 16 and long > 1.2 and not any(np.hypot(*(s["at"] - middle)) < 0.9 for s in spots.values()): out.append(row | dict(kind="towel"))
        else: out.append(row | dict(kind="low"))
    for spot in spots.values():
        if not spot["free"]: continue
        # Along the shadow or not?
        way = np.array([math.cos(math.radians(spot["turn"])), math.sin(math.radians(spot["turn"]))])
        rows, cols = spot["of"]
        reach = np.stack([(cols + 0.5) / FINE, -(rows + 0.5) / FINE], 1) @ away
        feet = spot["at"] + away * (np.quantile(reach, 0.04) - spot["at"] @ away + 0.15)
        if abs(way @ away) > 0.8 and spot["long"] > 0.9 and spot["long"] > 1.6 * spot["broad"] and spot["area"] < 1.8:
            out.append(dict(x=feet[0], y=feet[1], kind="stands", tall=round(float(np.quantile(reach, 0.96) - np.quantile(reach, 0.04)) / np.hypot(*shade), 2)))
        elif spot["area"] < 6: out.append(dict(x=spot["at"][0], y=spot["at"][1], kind="low", size=[round(spot["long"], 2), round(spot["broad"], 2)], turn=round(spot["turn"])))
    # What lies together is one: several colours of one group, and the shadows in it.
    out.sort(key=lambda one: ["parasol", "board", "towel", "stands", "low"].index(one["kind"]))
    kept = []
    for one in out:
        near = [o for o in kept if math.dist((o["x"], o["y"]), (one["x"], one["y"])) < (0.6 * o["size"][0] if o["kind"] in ("parasol", "towel") else 0.9)]
        if near and (one["kind"] == "low" or any(o["kind"] == one["kind"] for o in near)): continue
        kept.append(one)
    return kept, ratio


def found(plan, here, photo=None):
    """The marks, and for each outline (first metre, uppermost metre, the picture)."""
    from tools.measuring.aerial import photograph
    line = along.line_of(plan, here)
    marks, sheets, added = [], [], [dict(one) for one in plan.get("add", [])]
    for n, ring in enumerate(plan["ground"]):
        area = Polygon(ring)
        if not area.is_valid: raise SystemExit(f"Outline {n} crosses itself")
        s0, o0, s1, o1 = area.bounds
        s0, o0, s1, o1 = math.floor(s0) - 1, math.floor(o0) - 1, math.ceil(s1) + 1, math.ceil(o1) + 1
        s, off = np.arange((s1 - s0) * FINE) / FINE + s0 + 0.5 / FINE, o1 - np.arange((o1 - o0) * FINE) / FINE - 0.5 / FINE
        at, way = along.along(line, s)
        p = at[None] + off[:, None, None] * along.left_of(way)[None]
        step = plan.get("step", 0.3)
        low, high = np.floor(p.min((0, 1))) - 2, np.ceil(p.max((0, 1))) + 2
        shot = json.loads((here / plan["photo"]).read_text()) if photo is None else {}
        whole = (photo or photograph)(shot | {"area": {"at": low.tolist(), "size": (high - low).tolist()}, "step": step, "bands": shot.get("bands", [1, 2, 3])[:3]})
        back = [(p[..., 1] - low[1]) / step - 0.5, (p[..., 0] - low[0]) / step - 0.5]
        view = np.stack([ndimage.map_coordinates(whole[..., b].astype("f4"), back, order=1, mode="nearest") for b in range(3)], -1)
        from PIL import Image, ImageDraw
        mask = Image.new("1", (len(s), len(off)))
        ImageDraw.Draw(mask).polygon([((a - s0) * FINE, (o1 - b) * FINE) for a, b in ring], fill=1)
        # The shadow seen from here: to the right along the line, up to the left of it.
        ahead = way.mean(0) / np.hypot(*way.mean(0))
        shade = np.array(plan["shade"]) @ ahead, np.array(plan["shade"]) @ along.left_of(ahead)
        bright = plan.get("bright", (0.42, 0.36, 0.27))
        rows, ratio = look(view, np.array(mask), shade, bright)
        for one in added:
            if "colour" in one or one["kind"] == "stands" or not area.contains(Point(one["s"], one["off"])): continue
            x, y, r = (one["s"] - s0) * FINE, (o1 - one["off"]) * FINE, 0.3 * min(one.get("size", [1, 1])) * FINE
            gy, gx = np.mgrid[: ratio.shape[0], : ratio.shape[1]]
            one["colour"] = coloured(ratio[np.hypot(gx + 0.5 - x, gy + 0.5 - y) < max(r, 1.5)], bright)
        for one in rows: marks.append(dict(s=round(float(one.pop("x")) + s0, 2), off=round(o1 + float(one.pop("y")), 2)) | one)
        sheets.append((s0, o1, np.rint(view).astype("u1")))
    near = lambda one, at: math.dist((one["s"], one["off"]), at) < 1
    for at in plan.get("drop", []):
        if not any(near(one, at) for one in marks): raise SystemExit(f"Nothing was found at {at} to drop")
        marks = [one for one in marks if not near(one, at)]
    for row in plan.get("say", []):
        of = [one for one in marks if near(one, row["near"])]
        if not of: raise SystemExit(f"Nothing was found at {row['near']} to say something about")
        min(of, key=lambda one: math.dist((one["s"], one["off"]), row["near"])).update({k: v for k, v in row.items() if k != "near"})
    # What somebody saw there is right about the place it takes up.
    marks = [one for one in marks if not any(math.dist((one["s"], one["off"]), (new["s"], new["off"])) < max(0.8, 0.6 * new.get("size", [0])[0]) for new in added)]
    marks += added
    return sorted(marks, key=lambda one: (one["s"], one["off"])), sheets


def draw(marks, sheets, folder, big=2):
    from PIL import Image, ImageDraw
    folder.mkdir(parents=True, exist_ok=True)
    ink = {"parasol": "red", "board": "blue", "towel": "magenta", "stands": "yellow", "low": "cyan"}
    for n, (s0, o1, view) in enumerate(sheets):
        k = FINE * big
        plain_ = Image.fromarray(view).resize((view.shape[1] * big, view.shape[0] * big), Image.LANCZOS)
        both = Image.new("RGB", (plain_.width, plain_.height * 2 + 4))
        both.paste(plain_, (0, 0)), both.paste(plain_, (0, plain_.height + 4))
        pen = ImageDraw.Draw(both)
        for s in range(math.ceil(s0 / 5) * 5, s0 + view.shape[1] // FINE, 5): pen.line([((s - s0) * k, 0), ((s - s0) * k, 8)], fill="red"), pen.text(((s - s0) * k + 2, 0), str(s), fill="red")
        for o in range(o1 - view.shape[0] // FINE, o1, 5): pen.text((0, (o1 - o) * k - 5), str(o), fill="blue")
        for one in marks:
            x, y = (one["s"] - s0) * k, (o1 - one["off"]) * k
            if not (0 <= x < plain_.width and 0 <= y < plain_.height): continue
            r, y = max(one.get("size", [1, 1])[0] / 2 * k, 6), y + plain_.height + 4
            pen.ellipse([x - r, y - r, x + r, y + r], outline=ink.get(one["kind"], "white"), width=2)
        both.save(folder / f"scattered-{n}.png")


if __name__ == "__main__":
    if len(sys.argv) not in (3, 4): raise SystemExit(__doc__)
    file = Path(sys.argv[1])
    marks, sheets = found(json.loads(file.read_text()), file.parent)
    Path(sys.argv[2]).write_text("[\n" + ",\n".join(" " + json.dumps(one, allow_nan=False) for one in marks) + "\n]\n")
    if len(sys.argv) > 3: draw(marks, sheets, Path(sys.argv[3]))
    kinds = [one["kind"] for one in marks]
    print(f"{len(marks)} found:", ", ".join(f"{kinds.count(k)} {k}" for k in sorted(set(kinds))))
