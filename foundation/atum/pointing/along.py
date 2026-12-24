"""What stands along a road, read off an aerial photograph: parked cars, posts, gates, a queue at a lookout.

    python3 -m tools.measuring.along plan.json sheets/          the road pulled straight, with a ruler along it, to look at
    python3 -m tools.measuring.along plan.json cars.json        the marks as places on the ground
    python3 -m tools.measuring.along plan.json sheets/ --marks  the pictures again, with what was marked drawn over them

plan.json, its files named from where the plan lies:
  photo   a plan of aerial.py. Its area is not used, and its step only if there is none here
  step    metres a pixel, 0.3
  line    [[x, z], ...], the middle of the road. Or `map` {"folder", "changes", "road"}: the longest run of the streets with that name or `ref` in the map
  from    [x, z], and it begins at the end nearer to this. A map may turn its streets round from one day to the next
  zero    [x, z], and there its ruler begins, if the line begins before that. So marks stay right when the map gets longer
  wide    metres to be seen on each side, 14
  row     metres of road in one row of a picture, 240
  marks   [{"s": metres from the beginning, "off": metres to the left of whoever goes that way, "turn": degrees to the left, ...}, ...]
          `turn` 0 looks along the line, 180 the other way. Whatever else a mark says goes with it into the file

In the pictures the line runs from left to right, so what is to its left is up. A mark comes out as {"at": [x, z], "yaw": radians about Y, 0 looks
north to -Z, ...}. Needs numpy, scipy, shapely, rasterio and Pillow.
"""
import json
import math
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage
from shapely.geometry import LineString, Point
from shapely.ops import linemerge, substring

FINE = 6        # pixels a metre in the pictures


def line_of(plan, here):
    line = road_of(plan, here)
    if "from" in plan:
        ends = [math.dist(plan["from"], line.coords[k][:2]) for k in (0, -1)]
        if ends[0] > ends[1]: line = line.reverse()
    return substring(line, line.project(Point(plan["zero"])), line.length) if "zero" in plan else line


def road_of(plan, here):
    if "line" in plan: return LineString(plan["line"])
    from tools.streets.town import Map
    of = plan["map"]
    folder = here / of["folder"]
    town = Map(folder / "map.osm", json.loads((here / of["changes"]).read_text()) if "changes" in of else None)
    town.place(json.loads((folder / "map.json").read_text())["box"])
    ways = [town.line(w) for w in town.ways if "highway" in town.tags.get(w, {}) and of["road"] in (town.tags[w].get("name"), town.tags[w].get("ref"))]
    ways = [LineString(w) for w in ways if len(w) > 1]
    if not ways: raise SystemExit(f"The map has no street called {of['road']}")
    # What lies on the map first: the longest part may be somewhere else.
    inside = [part for way in ways for part in lines_in(way.intersection(town.box))]
    if not inside: raise SystemExit(f"{of['road']} does not come into the box of this map")
    return max(lines_in(linemerge(inside)), key=lambda part: part.length)


def lines_in(shape):
    if hasattr(shape, "geoms"): return [line for part in shape.geoms for line in lines_in(part)]
    return [shape] if shape.geom_type == "LineString" and shape.length > 0 else []


def along(line, s, reach=3.0):
    """Points of the line and the unit vectors along it, evened out over twice `reach` so that a corner of the map does not tear the picture."""
    s = np.clip(np.atleast_1d(np.asarray(s, float)), 0, line.length)
    point = lambda v: np.array([line.interpolate(k).coords[0][:2] for k in np.clip(v, 0, line.length)])
    if line.length < 0.1: raise SystemExit("A line without any length leads nowhere")
    way, near = point(s + reach) - point(s - reach), reach
    # Where it doubles back, or goes round something small, a shorter look says which way. At the very turn it is the way it goes on, or came.
    while (lost := np.hypot(*way.T) < 0.2 * near).any() and near > 0.02:
        near /= 2
        way[lost] = (point(s + near) - point(s - near))[lost]
    for a, b in ((0.0, 0.05), (-0.05, 0.0)):
        lost = np.hypot(*way.T) < 1e-3
        if lost.any(): way[lost] = (point(s + b) - point(s + a))[lost]
    if (np.hypot(*way.T) < 1e-3).any(): raise SystemExit("Nobody can tell which way this line goes")
    return point(s), way / np.hypot(*way.T)[:, None]


def left_of(way): return np.stack([way[..., 1], -way[..., 0]], -1)


def places(line, marks):
    out = []
    for i, mark in enumerate(marks):
        if not 0 <= mark["s"] <= line.length: raise SystemExit(f"Mark {i} is at {mark['s']} m of a line of {line.length:.0f} m")
        (at,), (way,) = along(line, mark["s"])
        at = at + left_of(way) * mark["off"]
        yaw = math.atan2(-way[0], -way[1]) + math.radians(mark.get("turn", 0.0))
        out.append({"at": [round(float(v), 2) for v in at], "yaw": round((yaw + math.pi) % math.tau - math.pi, 4)} | {k: v for k, v in mark.items() if k not in ("s", "off", "turn")})
    return out


def straight(photo, corner, step, line, first, row, wide):
    """One row of the picture: the photograph beside the line from `first` on. Black where the line has ended."""
    s = first + (np.arange(round(row * FINE)) + 0.5) / FINE
    off = wide - (np.arange(round(2 * wide * FINE)) + 0.5) / FINE
    at, way = along(line, s)
    p = at[None] + off[:, None, None] * left_of(way)[None]
    back = [(p[..., 1] - corner[1]) / step - 0.5, (p[..., 0] - corner[0]) / step - 0.5]
    out = np.stack([ndimage.map_coordinates(photo[..., b].astype("f4"), back, order=1, mode="nearest") for b in range(3)], -1)
    out[:, s > line.length] = 0
    return np.rint(out).astype("u1")


def taken(plan, here, line, wide):
    """The photograph around the line, the corner it begins at and its metres a pixel."""
    from tools.measuring.aerial import photograph
    shot = json.loads((here / plan["photo"]).read_text())
    x0, z0, x1, z1 = line.bounds
    corner = [math.floor(x0 - wide) - 2, math.floor(z0 - wide) - 2]
    step = plan.get("step", 0.3)
    return photograph(shot | {"area": {"at": corner, "size": [math.ceil(x1 + wide) + 2 - corner[0], math.ceil(z1 + wide) + 2 - corner[1]]}, "step": step, "bands": shot.get("bands", [1, 2, 3])[:3]}), corner, step


def sheets(plan, here, line, folder, marks=()):
    from PIL import Image, ImageDraw
    wide, row = plan.get("wide", 14), plan.get("row", 240)
    photo, corner, step = taken(plan, here, line, wide)
    folder.mkdir(parents=True, exist_ok=True)
    rows, high, made = math.ceil(line.length / row), round(2 * wide * FINE) + 4, []
    for first in range(0, rows, 6):
        some = range(first, min(first + 6, rows))
        sheet = Image.new("RGB", (round(row * FINE), high * len(some)))
        pen = ImageDraw.Draw(sheet)
        for k, n in enumerate(some):
            sheet.paste(Image.fromarray(straight(photo, corner, step, line, n * row, row, wide)), (0, k * high))
            for s in range(0, int(row), 20):
                pen.line([(s * FINE, k * high), (s * FINE, k * high + 6)], fill=(255, 0, 0))
                pen.text((s * FINE + 2, k * high), str(int(n * row + s)), fill=(255, 0, 0))
            for mark in marks:
                if not n * row <= mark["s"] < (n + 1) * row: continue
                turn = math.radians(mark.get("turn", 0.0))
                long, broad = mark.get("size", [4.7, 1.9])
                x, y = (mark["s"] - n * row) * FINE, k * high + (wide - mark["off"]) * FINE
                spot = lambda a, b: (x + (a * math.cos(turn) - b * math.sin(turn)) * FINE, y - (a * math.sin(turn) + b * math.cos(turn)) * FINE)
                a, b = long / 2, broad / 2
                pen.polygon([spot(-a, -b), spot(a, -b), spot(a, b), spot(-a, b)], outline=(255, 230, 0))
                pen.line([spot(0, 0), spot(a, 0)], fill=(255, 230, 0))
        made.append(folder / f"along-{len(made)}.png")
        sheet.save(made[-1])
    return made


if __name__ == "__main__":
    words = [w for w in sys.argv[1:] if w != "--marks"]
    if len(words) != 2: raise SystemExit(__doc__)
    file, out = map(Path, words)
    plan = json.loads(file.read_text())
    road = line_of(plan, file.parent)
    if out.suffix == ".json":
        found = places(road, plan.get("marks", []))
        out.write_text("[\n" + ",\n".join(" " + json.dumps(one, allow_nan=False) for one in found) + "\n]\n")
        print(f"{out}: {len(found)} along {road.length:.0f} m")
    else:
        for one in sheets(plan, file.parent, road, out, plan.get("marks", []) if "--marks" in sys.argv else []): print(one)
        (a, b), (c, d) = road.coords[0][:2], road.coords[-1][:2]
        print(f"{road.length:.0f} m from ({a:.0f}, {b:.0f}) to ({c:.0f}, {d:.0f})")
