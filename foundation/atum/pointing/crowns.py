"""How the tall trees of a place are built, out of a public laser survey: python3 -m tools.measuring.crowns POINTS.npz... [--over 30] [--apart 10]

    crowns.py a.npz b.npz        # a hundred metres square of wood each, as lidar.py saves them

For trees that stand over `--over` metres high it tells height, distance to the next, and for every twentieth of the height how far the crown reaches and what share of the
echoes comes from there. That is what a sheet of tools/planting wants: `height`, `clear`, `reach` and the `profile` of its `tiers`. It says what it is sure of: with `--apart` only trees count that have
nobody of more than 0.6 of their height that near, since in a thick wood the reach of a crown is half the way to the next.

  reach    0.5 and 0.85 of the echoes at that height lie within so many metres of the stem's place. Leaves, not the tips of twigs
  share    of all echoes of the tree. Few come from below a thick crown, so a low share there is no proof that nothing grows. Where the share has stopped falling the crown begins

The stem itself is not seen: what is thick and how thick wants another source. Bushes and small trees below count to the tree above them.
Needs numpy and scipy.
"""
import argparse

import numpy as np
from scipy import ndimage
from scipy.spatial import cKDTree

EARTH = 6371008.8


def heights(points):
    """Metres east and north of a corner, and above the ground that the survey knows."""
    turn = np.pi / 180 * EARTH
    lat = points["lat"].mean()
    x, y = (points["lon"] - points["lon"].min()) * turn * np.cos(np.radians(lat)), (points["lat"] - points["lat"].min()) * turn
    kind, z = points["kind"], points["z"]
    ground, noise = kind == 2, np.isin(kind, (7, 18))
    if ground.sum() < 4: raise SystemExit("The survey names no ground there")
    far, near = cKDTree(np.c_[x[ground], y[ground]]).query(np.c_[x, y], k=4)
    weigh = 1 / np.maximum(far, 0.3)
    up = z - (z[ground][near] * weigh).sum(1) / weigh.sum(1)
    return x[~noise], y[~noise], up[~noise]


def trees(x, y, up, over=30.0, apart=0.0):
    """For each tall tree: height, metres to the next top, and rows of [middle of the slice, half of it within, 0.85 within, share]."""
    cell = 0.5
    i, j = (x / cell).astype(int), (y / cell).astype(int)
    roof = np.zeros((i.max() + 1, j.max() + 1))
    np.maximum.at(roof, (i, j), up)
    soft = ndimage.gaussian_filter(ndimage.maximum_filter(roof, 3), 1.4)
    disc = np.hypot(*np.mgrid[-5:6, -5:6]) <= 5.3
    tops = np.argwhere((soft == ndimage.maximum_filter(soft, footprint=disc)) & (soft > 5)) * cell + cell / 2
    if len(tops) < 2: return []
    book = cKDTree(tops)
    away, whose = book.query(np.c_[x, y])
    tall = np.zeros(len(tops))
    np.maximum.at(tall, whose[away < 2], up[away < 2])
    out = []
    for k in np.flatnonzero(tall > over):
        if any(tall[n] > 0.6 * tall[k] for n in book.query_ball_point(tops[k], apart) if n != k): continue
        mine = whose == k
        at, high = np.c_[x[mine], y[mine]], up[mine] / tall[k]
        if (high > 0.6).sum() < 30: continue
        # The highest twig is seldom over the stem. The middle of the upper crown is.
        off = np.linalg.norm(at - np.median(at[high > 0.6], axis=0), axis=1)
        rows = []
        for s in range(20):
            here = off[(high >= s / 20) & (high < (s + 1) / 20)]
            if len(here) > 4: rows.append([s / 20 + 0.025, *np.quantile(here, (0.5, 0.85)), len(here) / mine.sum()])
        if not rows: continue
        out.append((float(tall[k]), float(book.query(tops[k], k=2)[0][1]), np.array(rows)))
    return out


def told(found):
    """The middle of all of them, slice by slice from the top: [middle, half within, 0.85 within, share, how many trees]."""
    if not found: return np.zeros((0, 5))
    rows = np.concatenate([r for _, _, r in found])
    out = []
    for s in np.unique(rows[:, 0].round(3))[::-1]:
        here = rows[np.abs(rows[:, 0] - s) < 0.01]
        if len(here) >= max(3, 0.2 * len(found)): out.append([s, *np.median(here[:, 1:3], axis=0), here[:, 3].sum() / len(found), len(here)])
    return np.array(out).reshape(-1, 5)


if __name__ == "__main__":
    ask = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ask.add_argument("points", nargs="+")
    ask.add_argument("--over", type=float, default=30.0)
    ask.add_argument("--apart", type=float, default=0.0)
    a = ask.parse_args()
    found = [t for name in a.points for t in trees(*heights(dict(np.load(name))), a.over, a.apart)]
    if len(found) < 3: raise SystemExit("Fewer than three such trees. Take more ground, or a smaller --over or --apart")
    print(f"{len(found)} trees, {np.median([t[0] for t in found]):.1f} m high (0.1 below {np.quantile([t[0] for t in found], 0.1):.1f}, 0.9 below {np.quantile([t[0] for t in found], 0.9):.1f}), {np.median([t[1] for t in found]):.1f} m to the next")
    print("height   half   0.85   share  trees")
    for s, half, most, share, many in told(found): print(f"{s:6.3f} {half:6.2f} {most:6.2f} {share:7.3f} {many:6.0f}")
