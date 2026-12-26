"""Single stones in a laser survey: where each lies, how large it is and which way it points.

    python3 stones.py plan.json points.npz out.json

plan.json, all in the place's own metres, z to the south:
  frame   {"at": [lon, lat], "is": [x, z], "metres": [per degree east, per degree north]}
  zones   {name: {"outline": [[x, z], ...], "least": 0.5, "rise": 0.25, "soft": 0.2, "heap": false}}
          traced around the stones on an aerial photograph
          {"rows": [...]}  for stones that only a photograph shows, read off by eye and passed on as they are

Draw the outlines with care: whatever stands out of the ground inside one is taken for a stone, a person as well.
`least` is the smallest breadth to keep and `rise` how far a stone has to stand out of the ground. Foam and wet sand look 0.2 m rough, so ask for
more near the water. `soft` is how much detail is blurred away, in metres: less of it parts the stones of a heap, more of it steadies single ones.
In a `heap` stones touch, and each reaches to where the next begins.
A survey with ten points on a square metre shows stones from about 0.7 m.

out.json: {"stones": {name: [[x, z, length, breadth, height, turn, foot], ...]}}
`turn` is the way its length points, in radians from x towards z. `foot` is the height of the ground beside it, in the survey's own datum, and
`height` is how far it rises out of that ground: what is buried is unknown.
"""
import argparse
import json

import numpy as np
from scipy import ndimage
from scipy.interpolate import griddata

STEP = 0.2
NOT_GROUND = (7, 9, 18)  # noise and water


def place(points, frame):
    (lon, lat), (x, z), (east, north) = frame["at"], frame["is"], frame["metres"]
    return np.c_[x + (points["lon"] - lon) * east, z - (points["lat"] - lat) * north]


def inside(outline, x, z):
    """Which of the points lie in a closed line."""
    o = np.asarray(outline, float)
    hit = np.zeros(np.shape(x), bool)
    for (ax, az), (bx, bz) in zip(o, np.roll(o, -1, 0)):
        if az != bz:
            hit ^= ((az > z) != (bz > z)) & (x < ax + (z - az) * (bx - ax) / (bz - az))
    return hit


def surface(at, height, low, high, step=STEP):
    """Heights on a grid whose first cell is at `low`."""
    nx, nz = (int(np.ceil((b - a) / step)) + 1 for a, b in zip(low, high))
    gx, gz = low[0] + np.arange(nx) * step, low[1] + np.arange(nz) * step
    grid = griddata(at, height, tuple(np.meshgrid(gx, gz)), "linear")
    hole = np.isnan(grid)
    if hole.any():
        grid[hole] = griddata(at, height, np.stack(np.meshgrid(gx, gz), -1)[hole], "nearest")
    return grid


def peaks(rise, least):
    """Each cell's stone, 0 for none: it belongs to the top that a drop of water would come from."""
    n, m = rise.shape
    wide = np.pad(rise, 1, constant_values=-np.inf)
    around = np.stack([wide[1 + a : n + 1 + a, 1 + b : m + 1 + b] for a in (-1, 0, 1) for b in (-1, 0, 1)])
    up = around.argmax(0)
    to = (np.arange(n)[:, None] + up // 3 - 1) * m + np.arange(m) + up % 3 - 1
    to = to.ravel()
    while (to[to] != to).any():
        to = to[to]
    label = np.where(rise.ravel() > least, to + 1, 0)
    return np.unique(label, return_inverse=True)[1].reshape(n, m) if (label == 0).any() else label.reshape(n, m)


def measure(at, height, outline, least=0.5, rise=0.25, soft=0.2, heap=False, step=STEP, reach=1.6):
    """The stones inside an outline. `reach` is half the breadth of the widest one. None where the survey has too few points to say."""
    outline = np.asarray(outline, float)
    if outline.ndim != 2 or outline.shape[1] != 2 or len(outline) < 3:
        raise ValueError("an outline needs three corners or more, each [x, z]")
    low, high = np.min(outline, 0) - 6, np.max(outline, 0) + 6
    keep = ((at >= low - 2) & (at <= high + 2)).all(1)
    if keep.sum() < 10 or np.linalg.matrix_rank(at[keep] - at[keep].mean(0), 0.1) < 2:
        return None
    h = surface(at[keep], height[keep], low, high, step)
    # A bank slopes, and its stones stand out from the slope.
    slope = ndimage.gaussian_filter(h, 3.0 / step)
    r = int(reach / step)
    disc = np.hypot(*np.mgrid[-r : r + 1, -r : r + 1]) <= r
    flat = h - slope
    foot = ndimage.gaussian_filter(ndimage.grey_opening(flat, footprint=disc), 0.6 / step)
    out = ndimage.gaussian_filter(flat - foot, soft / step)
    label = peaks(out, rise / 2)
    rows = []
    for k, box in enumerate(ndimage.find_objects(label), 1):
        if box is None:
            continue
        mine = label[box] == k
        # The edge of a single one is where it has lost two thirds of its height: blurring has drawn its foot out.
        if not heap:
            mine &= out[box] > out[box][mine].max() * 0.35
        zz, xx = np.nonzero(mine)
        x = low[0] + (xx + box[1].start) * step
        z = low[1] + (zz + box[0].start) * step
        if len(x) < 4 or not inside(outline, x.mean(), z.mean()):
            continue
        p = np.c_[x - x.mean(), z - z.mean()]
        spread, way = np.linalg.eigh(p.T @ p / len(p) + np.eye(2) * step**2 / 12)
        # A filled ellipse spreads by a quarter of each half axis.
        breadth, length = 4 * np.sqrt(spread)
        if breadth < least:
            continue
        i = np.argmax(np.where(mine, h[box] - slope[box], -np.inf))
        j = np.unravel_index(i, mine.shape)
        ground = (foot + slope)[box][j]
        # Walls, posts and people are taller than wide.
        if not rise <= h[box][j] - ground <= 1.5 * breadth:
            continue
        turn = np.arctan2(way[1, 1], way[0, 1]) % np.pi
        rows.append([x.mean(), z.mean(), length, breadth, h[box][j] - ground, turn, ground])
    return [[round(float(v), 2) for v in row] for row in rows]


if __name__ == "__main__":
    ask = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ("plan", "points", "out"):
        ask.add_argument(name)
    a = ask.parse_args()
    with open(a.plan) as f:
        plan = json.load(f)
    points = dict(np.load(a.points))
    solid = ~np.isin(points["kind"], NOT_GROUND)
    at, height = place(points, plan["frame"])[solid], points["z"][solid]
    found = {}
    for name, zone in plan["zones"].items():
        try:
            rows = zone["rows"] if "rows" in zone else measure(at, height, **zone)
        except ValueError as wrong:
            raise SystemExit(f"{name}: {wrong}")
        if rows is None:
            print(f"{name}: the survey has too few points here, so nothing is known about its stones")
        found[name] = rows or []
    with open(a.out, "w") as f:
        kept = {k: plan[k] for k in ("survey", "rights") if k in plan}
        lines = ",\n".join(f"  {json.dumps(k)}: [\n   " + ",\n   ".join(map(json.dumps, v)) + "\n  ]" for k, v in found.items())
        head = "".join(f" {json.dumps(k)}: {json.dumps(v)},\n" for k, v in kept.items())
        f.write("{\n" + head + ' "row": ["x", "z", "length", "breadth", "height", "turn", "foot"],\n "stones": {\n' + lines + "\n }\n}\n")
    print({k: len(v) for k, v in found.items()})
