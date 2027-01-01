"""Where a body can stand on one storey, and what it can reach from a start, as run lengths.

A cell is walkable when the body fits there among the blocks that never move, on a floor, and a
way without high steps joins it to the start. Doors and panels that move are left out. The player
draws those as they stand.

``mask`` alternates blocked and walkable run lengths, row by row (Z, then X), starting with
blocked. ``clearance`` and ``floor`` hold value, count pairs over the same cells: whole cells to
the nearest blocked one, capped, and the index into ``floors`` plus one.
"""

import math

import numpy as np

SCHEMA = "anka.walkgrid/1"
HAIR = 1e-4  # metres. More than any rounding, here or in the player.
FAR = 1000  # metres. Beyond it the player's numbers are coarser than a hair.
REACH = 15  # cells. More room than this does not make a better path.


def local(floor, x, z):
    turn = floor.get("rotation", 0)
    if not turn: return x, z
    a, b = ((low + high) / 2 for low, high in zip(floor["min"], floor["max"]))
    c, s = math.cos(turn), math.sin(turn)
    return a + c * (x - a) - s * (z - b), b + s * (x - a) + c * (z - b)


def corners(floor):
    back = dict(floor, rotation=-floor.get("rotation", 0))
    for x in (floor["min"][0], floor["max"][0]):
        for z in (floor["min"][1], floor["max"][1]):
            yield local(back, x, z)


def over(floor, x, z):
    """The points above a floor. Its edge belongs to it, however it was rounded."""
    (a, c), (b, d) = floor["min"], floor["max"]
    x, z = local(floor, x, z)
    return (x >= a - HAIR) & (x <= b + HAIR) & (z >= c - HAIR) & (z <= d + HAIR)


def free(x, z, floors, blocks, radius):
    """Where a body fits: the same rule as the player's, a hair farther from every block."""
    out = np.zeros(np.shape(x), bool)
    for f in floors:
        out |= over(f, x, z)
    for b in blocks:
        dx, dz, turn = x - b["at"][0], z - b["at"][2], b.get("rotation", 0.0)
        # About Y, a positive turn takes +Z to +X. This is its inverse.
        along = math.cos(turn) * dx - math.sin(turn) * dz
        across = math.sin(turn) * dx + math.cos(turn) * dz
        out &= ~((abs(along) < b["size"][0] / 2 + radius + HAIR) & (abs(across) < b["size"][2] / 2 + radius + HAIR))
    return out


def ground(floors, x, z):
    """The height of the floor, or NaN beside it. Where two overlap the first one counts."""
    out = np.full(np.shape(x), np.nan)
    for f in reversed(floors):
        out[over(f, x, z)] = f.get("y", 0.0)
    return out


def level(floors, along, other, axis, step):
    """Which neighbours along X (0) or Z (1) have floor all the way between them and no high edge.

    Looks once between every two edges, like the player, so no crack or kerb is too thin."""
    if any(f.get("rotation") for f in floors):
        # An oblique edge cuts each row in a different place. Only those steps need another look.
        x, z = np.meshgrid(along, other, indexing="ij")
        height = ground(floors, x, z) if axis == 0 else ground(floors, z, x)
        fine = abs(np.diff(height, axis=0)) <= step + HAIR
        for j, at in enumerate(other):
            point = lambda s: (s, at) if axis == 0 else (at, s)
            cuts = edges(floors, point(along[0]), point(along[-1]))
            for i in set(np.searchsorted(along, along[0] + np.array(cuts) * (along[-1] - along[0])) - 1):
                if 0 <= i < len(along) - 1:
                    fine[i, j] = straight(floors, (), point(along[i]), point(along[i + 1]), 0, step)
        return fine
    cuts = sorted({v for f in floors for v in (f["min"][axis] - HAIR, f["max"][axis] + HAIR)})
    spots, first = [], []
    for a, b in zip(along, along[1:]):
        ends = [a, *(c for c in cuts if a < c < b), b]
        first.append(len(spots))
        spots += [a, *((p + q) / 2 for p, q in zip(ends, ends[1:])), b]
    s, o = np.meshgrid(spots, other, indexing="ij")
    height = ground(floors, *((s, o) if axis == 0 else (o, s)))
    fine = np.ones(height.shape, bool)
    fine[:-1] = abs(np.diff(height, axis=0)) <= step + HAIR
    fine[np.array(first[1:], int) - 1] = True  # from one pair to the next
    return np.logical_and.reduceat(fine, first, axis=0)


def crosses(b, x, z, dx, dz, radius):
    """Whether the way from (x, z) by (dx, dz) touches a block that the body's radius has grown."""
    turn = b.get("rotation", 0.0)
    c, s = math.cos(turn), math.sin(turn)
    px, pz = x - b["at"][0], z - b["at"][2]
    low, high = np.zeros(np.shape(x)), np.ones(np.shape(x))
    for size, p, d in ((b["size"][0], c * px - s * pz, c * dx - s * dz), (b["size"][2], s * px + c * pz, s * dx + c * dz)):
        half = size / 2 + radius + HAIR
        if abs(d) < 1e-9:
            high = np.where(abs(p) < half, high, -1)
            continue
        ends = (-half - p) / d, (half - p) / d
        low, high = np.maximum(low, np.minimum(*ends)), np.minimum(high, np.maximum(*ends))
    return low < high


def edges(floors, a, b):
    """Where the line from a to b meets each floor's edges, as fractions of the way."""
    cuts = set()
    for f in floors:
        start, end = local(f, *a), local(f, *b)
        for k in (0, 1):
            d = end[k] - start[k]
            ends = (f["min"][k] - HAIR, f["max"][k] + HAIR) if abs(d) > 1e-9 else ()
            cuts |= {t for t in ((edge - start[k]) / d for edge in ends) if 0 < t < 1}
    return sorted(cuts)


def straight(floors, blocks, a, b, radius, step):
    """Whether a body can go straight from one point to another."""
    dx, dz = b[0] - a[0], b[1] - a[1]
    cuts = [0.0, *edges(floors, a, b), 1.0]
    t = np.array([0, *((p + q) / 2 for p, q in zip(cuts, cuts[1:])), 1])
    height = ground(floors, a[0] + t * dx, a[1] + t * dz)
    if not (abs(np.diff(height)) <= step + HAIR).all():
        return False
    return not any(crosses(block, a[0], a[1], dx, dz, radius) for block in blocks)


def flood(open_cells, right, down, seed):
    """Cells joined to the seed by steps that a foot can take."""
    seen = np.zeros(open_cells.shape, bool)
    seen[seed] = open_cells[seed]
    while True:
        grown = seen.copy()
        grown[1:] |= seen[:-1] & down
        grown[:-1] |= seen[1:] & down
        grown[:, 1:] |= seen[:, :-1] & right
        grown[:, :-1] |= seen[:, 1:] & right
        grown &= open_cells
        if (grown == seen).all():
            return seen
        seen = grown


def runs(values):
    """[value, count, value, count ...] of a flat array."""
    starts = np.r_[0, np.flatnonzero(np.diff(values)) + 1]
    counts = np.diff(np.r_[starts, len(values)])
    return np.stack([values[starts], counts], axis=1).ravel().astype(int).tolist()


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


def walk_grid(floors, blocks, start, moving=(), radius=0.184, step=0.2, cell=0.05):
    """The grid of one storey.

    ``floors``: dicts with ``id``, ``min`` and ``max`` as (x, z), and ``y``. Where two overlap
    the first one counts. ``blocks``: dicts with ``id``, ``at`` (x, y, z), ``size`` and maybe
    ``rotation`` about Y in radians. ``moving`` names the ones the player moves. ``start`` is an
    (x, z) where a visitor begins."""
    if not 0 < len(floors) < 256:
        raise ValueError(f"A storey has 1 to 255 floors, not {len(floors)}")
    unknown = set(moving) - {b["id"] for b in blocks}
    if unknown:
        raise ValueError(f"No such block: {', '.join(sorted(unknown))}")
    if not (cell > 0 and radius >= cell and step >= 0):
        raise ValueError("The cell must be positive and no larger than the body's radius")
    bounds = [p for f in floors for p in corners(f)]
    if any(abs(v) > FAR for p in bounds for v in p):
        raise ValueError(f"Keep a storey within {FAR} m of the origin of its own node")
    low = [math.floor(min(p[i] for p in bounds) / cell) - 1 for i in (0, 1)]
    high = [math.ceil(max(p[i] for p in bounds) / cell) + 1 for i in (0, 1)]
    across, along = (np.arange(low[i], high[i] + 1) * cell for i in (0, 1))
    x, z = np.meshgrid(across, along)
    still = [b for b in blocks if b["id"] not in set(moving)]
    fits = free(x, z, floors, still, radius)
    which = np.zeros(fits.shape, int)
    for i, f in reversed(list(enumerate(floors))):
        which[over(f, x, z)] = i + 1
    # The nearest cell that a body gets to from the start, which itself lies between cells.
    if not free(np.array(start[0]), np.array(start[1]), floors, still, radius):
        raise ValueError(f"Nobody can stand at the start {tuple(start)}")
    away = np.where(fits, np.hypot(x - start[0], z - start[1]), np.inf)
    near = (np.unravel_index(i, away.shape) for i in np.argsort(away, axis=None)[:40])
    seed = next((c for c in near if away[c] <= 2 * cell and straight(floors, still, start, (x[c], z[c]), radius, step)), None)
    if seed is None:
        raise ValueError(f"The start {tuple(start)} is too narrow for cells of {cell} m")
    right = level(floors, across, along, 0, step).T
    down = level(floors, along, across, 1, step)
    for b in (b for b in still if b.get("rotation", 0.0)):
        right &= ~crosses(b, x[:, :-1], z[:, :-1], cell, 0, radius)
        down &= ~crosses(b, x[:-1], z[:-1], 0, cell, radius)
    walkable = flood(fits, right, down, seed)
    which[~walkable] = 0
    mask = runs(walkable.ravel().astype(int))
    return dict(
        schema=SCHEMA, cell=cell, radius=radius, step=step,
        origin=[round(v * cell, 6) for v in low],
        dims=[x.shape[1], x.shape[0]],
        floors=[dict(id=f["id"], y=f.get("y", 0.0)) for f in floors],
        # The rim is never walkable, so the first run is a blocked one.
        mask=mask[1::2],
        clearance=runs(clearances(walkable).ravel()),
        floor=runs(which.ravel()),
    )  # fmt: skip


def decode(grid):
    """The three arrays of a grid, (z, x): walkable, clearance and floor number."""
    w, h = grid["dims"]
    mask = np.repeat(np.arange(len(grid["mask"])) % 2 == 1, grid["mask"])
    pairs = (np.array(grid[k]).reshape(-1, 2) for k in ("clearance", "floor"))
    return mask.reshape(h, w), *(np.repeat(p[:, 0], p[:, 1]).reshape(h, w) for p in pairs)
