"""The 5 cm reachability lattice that tap-to-walk searches, as run lengths in the frame.

    python -m foundation.nav.lattice <unit_frame.json>     print a summary
    python -m foundation.nav.lattice --write <file> ...    add ``nav`` to each frame

A cell is walkable when the walker's body (radius 0.184 m) fits there among the permanent
blockers, inside the floors, and a flood from the first view reaches it. Door leaves and
sliding panels move, so they are left out and drawn at run time by pathfind.gd.

``mask`` alternates blocked and walkable run lengths, row by row (Z, then X), starting with
blocked. ``clearance`` and ``floor`` hold value, count pairs over the same cells: the whole
cells to the nearest blocked one, capped, and the index into ``floors`` plus one.
"""

import argparse
import json
import math
from pathlib import Path

import numpy as np

from foundation.kit.gates import RADIUS, flood, free

SCHEMA = "mirasa.nav/1"
CELL = 0.05
REACH = 15  # cells. Beyond 0.75 m more room does not make a better path.


def permanent(frame):
    """The colliders that never move."""
    moving = {a["block"] for a in frame.get("interactions", []) if "block" in a}
    return [b for b in frame["colliders"] if b["id"] not in moving]


def runs(values):
    """[value, count, value, count ...] of a flat array."""
    edges = np.flatnonzero(np.diff(values)) + 1
    starts = np.r_[0, edges]
    counts = np.diff(np.r_[starts, len(values)])
    return np.stack([values[starts], counts], axis=1).ravel().astype(int).tolist()


def unruns(pairs):
    pairs = np.array(pairs).reshape(-1, 2)
    return np.repeat(pairs[:, 0], pairs[:, 1])


def mask_runs(mask):
    pairs = np.array(runs(mask.astype(int))).reshape(-1, 2)
    counts = pairs[:, 1].tolist()
    return ([0] if pairs[0, 0] else []) + counts


def clearances(walkable, reach=REACH):
    """Whole cells from each open cell to the nearest closed one, by exact distance."""
    wide = np.pad(~walkable, reach, constant_values=True)
    best = np.full(walkable.shape, reach, float)
    h, w = walkable.shape
    for dz in range(-reach, reach + 1):
        for dx in range(-reach, reach + 1):
            d = math.hypot(dx, dz)
            if 0 < d < reach:
                hit = wide[reach + dz : reach + dz + h, reach + dx : reach + dx + w]
                best[hit & (best > d)] = d
    return np.where(walkable, np.maximum(1, np.floor(best)), 0).astype(int)


def lattice(frame, cell=CELL, radius=RADIUS):
    rooms = frame["rooms"]
    low = [math.floor(min(r["min"][i] for r in rooms) / cell) for i in (0, 1)]
    high = [math.ceil(max(r["max"][i] for r in rooms) / cell) for i in (0, 1)]
    x, z = (np.arange(low[i], high[i] + 1) * cell for i in (0, 1))
    points = np.stack(np.meshgrid(x, z), axis=-1)
    fits = free(points, dict(frame, colliders=permanent(frame)))

    eye = frame["views"][0][1]
    seed = np.zeros(fits.shape, bool)
    seed[round(eye[2] / cell) - low[1], round(eye[0] / cell) - low[0]] = True
    walkable = flood(fits, seed)
    if not walkable.any():
        raise ValueError("The first view does not stand on the lattice")

    ids = list(dict.fromkeys(r["id"] for r in rooms))
    floor = np.zeros(fits.shape, int)
    for r in reversed(rooms):
        (a, c), (b, d) = r["min"], r["max"]
        inside = (points[..., 0] >= a) & (points[..., 0] <= b)
        inside &= (points[..., 1] >= c) & (points[..., 1] <= d)
        floor[inside] = ids.index(r["id"]) + 1
    floor[~walkable] = 0
    return dict(
        schema=SCHEMA,
        cell=cell,
        radius=radius,
        origin=[round(v * cell, 6) for v in low],
        dims=[len(x), len(z)],
        floors=ids,
        mask=mask_runs(walkable.ravel()),
        clearance=runs(clearances(walkable).ravel()),
        floor=runs(floor.ravel()),
    )


def decode(nav):
    """The three grids of a lattice, for tests and tools."""
    w, h = nav["dims"]
    counts = np.array(nav["mask"])
    mask = np.repeat(np.arange(len(counts)) % 2 == 1, counts).reshape(h, w)
    return mask, *(unruns(nav[k]).reshape(h, w) for k in ("clearance", "floor"))


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("frames", type=Path, nargs="+")
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()
    for path in args.frames:
        frame = json.loads(path.read_text())
        nav = lattice(frame)
        mask, _, floor = decode(nav)
        reached = [r for i, r in enumerate(nav["floors"]) if (floor == i + 1).any()]
        size = len(json.dumps(nav, separators=(",", ":")))
        print(f"{path}: {nav['dims']} cells, {mask.sum()} walkable, {size} bytes,",
              f"rooms {len(reached)}/{len(nav['floors'])}")  # fmt: skip
        if args.write:
            frame["nav"] = nav
            path.write_text(json.dumps(frame, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main()
