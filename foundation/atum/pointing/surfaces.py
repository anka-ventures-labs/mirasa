"""Compact triangles for pointing at things: a tap on the floor, a tape, furniture that may fit.

A drawn room has several hundred thousand triangles, mostly to hold light. A finger needs far
fewer. Flat rectangles become two triangles again, flat faces of any other shape stay as they are,
and curved cloth and small parts snap to a 16 mm grid, unless they are too thin for it. So a tape between two walls reads what the
model holds.
"""

import numpy as np

SCHEMA = "anka.surfaces/1"
GRID = 0.016
STEP = 2.0**-13  # 0.12 mm. Rounded floats compress, and stay far inside what a finger can point at.
FLAT = 5e-5  # metres that a corner may lie off the plane of a rectangle.
LARGE = 0.0025  # square metres. The typical triangle of a flat face that is worth its exact place.


def merge(low, high):
    """Fewer rectangles that cover the same cells as many axis-aligned ones."""
    lines = [np.unique(np.round(np.r_[low[:, i], high[:, i]], 5)) for i in (0, 1)]
    at = [np.searchsorted(lines[i], np.round((low[:, i], high[:, i]), 5)) for i in (0, 1)]
    full = np.zeros([len(line) - 1 for line in lines], bool)
    for a, b, c, d in zip(at[0][0], at[0][1], at[1][0], at[1][1]):
        full[a:b, c:d] = True
    found, growing = [], {}
    for i, row in enumerate([*full, np.zeros(full.shape[1], bool)]):
        edge = np.flatnonzero(np.diff(np.r_[False, row, False]))
        now = {(c, d): growing.get((c, d), i) for c, d in edge.reshape(-1, 2).tolist()}
        for (c, d), start in growing.items():
            if (c, d) not in now:
                found.append((lines[0][start], lines[0][i], lines[1][c], lines[1][d]))
        growing = now
    return found


def flatten(t, n):
    """Large rectangles for a coplanar grid of small ones, or None if it is another shape."""
    k = int(np.argmax(abs(n)))
    i, j = (k + 1) % 3, (k + 2) % 3
    level = np.median(t[:, :, k])
    if len(t) % 2 or (abs(t[:, :, k] - level) > FLAT).any():
        return None
    # Half a cell has three corners of its own bounds. The other half has the same bounds, wherever
    # it is in the list, and lacks the corner opposite.
    p = t[:, :, [i, j]]
    low, high = p.min(1), p.max(1)
    upper = abs(p - high[:, None]) < 1e-5
    if not (upper | (abs(p - low[:, None]) < 1e-5)).all():
        return None
    corner = np.sort(upper @ [1, 2], axis=1)
    if (np.diff(corner, axis=1) == 0).any():
        return None
    lacks = 6 - corner.sum(1)
    _, cell = np.unique(np.round(np.c_[low, high], 5), axis=0, return_inverse=True)
    cell = cell.ravel()
    has = np.zeros((cell.max() + 1, 4), bool)
    has[cell, lacks] = True
    if not (has[:, 0] & has[:, 3] | has[:, 1] & has[:, 2]).all():
        return None
    out = []
    for a, b, c, d in merge(low, high):
        q = np.full((4, 3), level)
        q[:, i], q[:, j] = (a, b, b, a), (c, c, d, d)
        out += [q[[0, 1, 2]], q[[0, 2, 3]]]
    return np.array(out)


def areas(t):
    return np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1) / 2


def cluster(t):
    """The triangles between the middles of the cells of a coarse grid that their corners lie in.

    A triangle whose corners share a cell becomes a line or a point. If no other triangle has that
    line or point, the thing is thinner than the grid there and the triangle stays as it was."""
    p = t.reshape(-1, 3)
    _, cell = np.unique(np.floor(p / GRID).astype("i8"), axis=0, return_inverse=True)
    cell = cell.ravel()
    count = cell.max() + 1
    mean = np.stack([np.bincount(cell, p[:, k]) for k in range(3)], axis=1)
    mean /= np.bincount(cell)[:, None]
    tri = np.sort(cell.reshape(-1, 3), axis=1)
    line = lambda a, b: a * count + b  # noqa: E731
    whole = (tri[:, 0] != tri[:, 1]) & (tri[:, 1] != tri[:, 2])
    # In a sorted triangle that has fallen together, the first and the last cell are its ends.
    ends = line(tri[~whole, 0], tri[~whole, 2])
    good = np.unique(tri[whole], axis=0)
    lines = np.concatenate([line(good[:, a], good[:, b]) for a, b in ((0, 1), (1, 2), (0, 2), (0, 0), (1, 1), (2, 2))])
    return np.concatenate([mean[good], t[~whole][~np.isin(ends, lines)]])


def reduce(t):
    """Fewer triangles over the same surface. ``t`` is (n, 3, 3) in metres, and so is the answer."""
    t = np.asarray(t, float).reshape(-1, 3, 3)
    t = t[areas(t) > 1e-12]
    if not len(t):
        return t
    n = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    n /= np.linalg.norm(n, axis=1)[:, None]
    offset = (t.mean(1) * n).sum(1)
    plane = np.c_[np.round(n * 500), np.round(offset / 2e-4)].astype("i8")
    _, group = np.unique(plane, axis=0, return_inverse=True)
    order = np.argsort(group.ravel(), kind="stable")
    cuts = np.flatnonzero(np.diff(group.ravel()[order])) + 1
    out, rest = [], []
    for ids in np.split(order, cuts):
        patch = flatten(t[ids], n[ids[0]])
        if patch is not None:
            out.append(patch)
        elif np.median(areas(t[ids])) > LARGE:
            out.append(t[ids])
        else:
            rest.append(ids)
    if rest:
        out.append(cluster(t[np.concatenate(rest)]))
    return np.concatenate(out)


def pack(parts):
    """The bytes and the index that surfaces.gd reads.

    ``parts``: (node, owner, glass, triangles) as often as you like, each in the space of its drawn
    node. ``owner`` names the thing a visitor points at, or is empty. Glass stops a ray but cannot
    be measured."""
    soups = {}
    for node, owner, glass, triangles in parts:
        soups.setdefault((node, owner, bool(glass)), []).append(reduce(triangles))
    chunks, blob, first = [], [], 0
    for (node, owner, glass), pieces in sorted(soups.items()):
        soup = (np.round(np.concatenate(pieces).reshape(-1, 3) / STEP) * STEP).astype("<f4")
        if not len(soup):
            continue
        chunks.append(
            dict(
                node=node, owner=owner, glass=glass, first=first, count=len(soup),
                min=[round(float(v), 4) for v in soup.min(0)],
                max=[round(float(v), 4) for v in soup.max(0)],
            )
        )  # fmt: skip
        blob.append(soup.tobytes())
        first += len(soup)
    return b"".join(blob), dict(schema=SCHEMA, chunks=chunks)
