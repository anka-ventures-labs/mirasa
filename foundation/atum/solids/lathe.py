"""Solids of revolution, including vessels with a real wall, floor and rolled lip."""

from math import pi
from typing import NamedTuple

import numpy as np

from .piece import MIN_WALL, Piece, fan_faces, grid_faces, norm

EPS = 1e-7


class Vessel(NamedTuple):
    """Local facts about a hollow body, for verification and for the bake."""

    mouth: float  # height of the lip
    floor: float  # height of the inner floor
    bore: float  # clear radius at the lip
    neck: float  # narrowest clear radius
    base: float  # material under the inner floor
    ratio: float = 1.0  # depth over width of an oval


def _runs(path, crease, marks):
    """Split a profile into smooth strips of one finish and role, with normals."""
    seg = np.diff(path, axis=0)
    # The solid lies to the left of travel, so outward is to the right.
    facing = norm(np.stack([seg[:, 1], -seg[:, 0]], axis=1))
    turn = (facing[:-1] * facing[1:]).sum(1)
    sharp = {i + 1 for i in np.flatnonzero(turn < np.cos(np.radians(crease)))}
    last = len(path) - 1
    cuts = sorted({0, last} | sharp | {m[0] for m in marks if 0 < m[0] < last})
    for a, b in zip(cuts, cuts[1:]):
        n = np.empty((b - a + 1, 2))
        for j in range(a, b + 1):
            before = facing[j - 1] if j > a or (j > 0 and j not in sharp) else None
            after = facing[j] if j < b or (j < last and j not in sharp) else None
            n[j - a] = (
                after if before is None else before if after is None else before + after
            )
        yield a, b, norm(n), [m for m in marks if m[0] <= a][-1]


def revolve(path, k=28, ratio=1.0, crease=40.0, marks=None, wall=0.0, cavity=None):
    """Revolve a profile that runs from axis to axis into one closed body.

    ``path`` holds (radius, height) with the solid on its left, so it goes out along
    the underside, up the outside and back to the axis. ``marks`` starts a finish and
    role at a point: ``[(index, finish, role), ...]``. ``ratio`` stretches local z."""
    path = np.array(path, dtype=float)
    if abs(path[0, 0]) > EPS or abs(path[-1, 0]) > EPS or (path[1:-1, 0] < EPS).any():
        raise ValueError("A closed profile must touch the axis at both ends only")
    if (np.linalg.norm(np.diff(path, axis=0), axis=1) < EPS).any():
        raise ValueError("Repeated profile point")
    path[0, 0] = path[-1, 0] = 0
    angle = np.linspace(0, -2 * pi, k + 1)
    c, s = np.cos(angle), np.sin(angle)
    c[-1], s[-1] = c[0], s[0] = 1.0, 0.0
    run = np.r_[0, np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))]
    v = 1 - run / run[-1]
    u = np.linspace(0, 1, k + 1)

    def rings(rows, n):
        r, h = path[rows].T
        p = np.stack(
            [r[:, None] * c, np.repeat(h[:, None], k + 1, 1), r[:, None] * s * ratio],
            axis=-1,
        )
        m = np.stack(
            [
                n[:, :1] * c,
                np.repeat(n[:, 1:], k + 1, 1),
                n[:, :1] * s / ratio,
            ],
            axis=-1,
        )
        uv = np.stack(np.meshgrid(u, v[rows]), axis=-1)
        return p, norm(m), uv

    pieces = []
    for a, b, n, (_, finish, role) in _runs(path, crease, marks or [(0, None, "skin")]):
        meta = dict(wall=wall, finish=finish, role=role)

        def shade(rows):
            return None if cavity is None else np.repeat(cavity[rows], k + 1)

        first, end = a + (a == 0), b - (b == len(path) - 1)
        for pole, rim in ((a, first), (b, end)):
            if pole == rim:
                continue
            p, m, uv = rings([rim], n[[rim - a]])
            up = np.sign(n[pole - a, 1]) or 1.0
            pieces.append(
                Piece(
                    np.r_[[[0, path[pole, 1], 0]], p[0]],
                    np.r_[[[0, up, 0]], m[0]],
                    np.r_[[[0.5, v[pole]]], uv[0]],
                    fan_faces(k + 1, pole == b),
                    last=pole == b,
                    cavity=None
                    if cavity is None
                    else np.r_[cavity[pole], shade([rim])],
                    **meta,
                )
            )
        if end > first:
            rows = np.arange(first, end + 1)
            p, m, uv = rings(rows, n[rows - a])
            pieces.append(
                Piece(
                    p.reshape(-1, 3),
                    m.reshape(-1, 3),
                    uv.reshape(-1, 2),
                    grid_faces(len(rows), k + 1),
                    width=k + 1,
                    periodic=True,
                    cavity=shade(rows),
                    **meta,
                )
            )
    return pieces


def disc(r, h, k=24, ratio=1.0):
    """A solid cylinder with a slight bevel, standing on y = 0."""
    path = [(0, 0), (r * 0.99, 0), (r, h * 0.04), (r, h * 0.96), (r * 0.99, h), (0, h)]
    return revolve(path, k, ratio, crease=15)


def ball(r, h, d, k=18):
    """A solid ellipsoid with half extents (r, h, d) around the origin."""
    a = np.linspace(-pi / 2, pi / 2, k // 2 + 1)
    path = np.c_[r * np.cos(a), h * np.sin(a)]
    path[[0, -1], 0] = 0
    return revolve(path, k, d / r, crease=80)


# ---------- hollow vessels ----------


def _smooth(points, steps):
    """Centripetal Catmull-Rom through every point, so stated sizes are kept."""
    if steps < 2 or len(points) < 3:
        return points
    p = np.r_[[2 * points[0] - points[1]], points, [2 * points[-1] - points[-2]]]
    out = [points[:1]]
    for a, b, c, d in zip(p, p[1:], p[2:], p[3:]):
        t = np.cumsum(
            [0] + [np.linalg.norm(y - x) ** 0.5 for x, y in ((a, b), (b, c), (c, d))]
        )
        s = np.linspace(t[1], t[2], steps + 1)[1:, None]

        def mix(x, y, i, j):
            return x + (y - x) * (s - t[i]) / (t[j] - t[i])

        ab, bc, cd = mix(a, b, 0, 1), mix(b, c, 1, 2), mix(c, d, 2, 3)
        curve = mix(mix(ab, bc, 0, 2), mix(bc, cd, 1, 3), 1, 2)
        curve[-1] = c
        out.append(curve)
    curve = np.concatenate(out)
    curve[:, 1] = np.clip(curve[:, 1], points[0, 1], points[-1, 1])
    return curve


def _inward(points):
    seg = np.diff(points, axis=0)
    return norm(np.stack([-seg[:, 1], seg[:, 0]], axis=1))


def _offset(points, wall):
    """Move an open polyline toward the axis by ``wall``, intersecting neighbours."""
    n = _inward(points)
    joint = np.r_[n[:1], norm(n[:-1] + n[1:]), n[-1:]]
    stretch = (joint * np.r_[n[:1], n]).sum(1)
    if (stretch < 0.5).any():
        raise ValueError("Profile turns too sharply for its wall")
    return points + joint * (wall / stretch)[:, None]


def _lip(end, n, wall, r):
    """Rolled lip from the outer edge over the top to the inner edge."""
    up = np.array([n[1], -n[0]])
    if up[1] < 0:
        up = -up
    turn = np.linspace(0, pi / 2, 4)[:, None]
    outer = end + n * r - n * r * np.cos(turn) + up * r * np.sin(turn)
    inner = end + n * (wall - r) + n * r * np.sin(turn) + up * r * np.cos(turn)
    return np.r_[outer, inner[1:] if np.allclose(outer[-1], inner[0]) else inner]


def _cut(points, length):
    """The part of a polyline within ``length`` of its start."""
    run = np.r_[0, np.cumsum(np.linalg.norm(np.diff(points, axis=0), axis=1))]
    keep = run < length - EPS
    j = int(keep.sum())
    a, b = points[j - 1], points[j]
    return np.r_[
        points[:j], [a + (b - a) * (length - run[j - 1]) / (run[j] - run[j - 1])]
    ]


def _crosses(path):
    """Whether any two separate segments of a profile meet."""
    a, b = path[:-1], path[1:]

    def side(p, q, r):
        return (q[..., 0] - p[..., 0]) * (r[..., 1] - p[..., 1]) - (
            q[..., 1] - p[..., 1]
        ) * (r[..., 0] - p[..., 0])

    A, B, C, D = a[:, None], b[:, None], a[None], b[None]
    hit = (side(A, B, C) * side(A, B, D) < 0) & (side(C, D, A) * side(C, D, B) < 0)
    return bool(hit.any())


def hollow_lathe(
    m,
    outer,
    *,
    wall=0.004,
    rim=None,
    floor=None,
    liner=None,
    inner=None,
    foot=0.0,
    k=28,
    ratio=1.0,
    detail=1,
):
    """An open vessel as one closed body. Returns ``(pieces, Vessel)``.

    ``outer`` is the outside profile from the base edge up to the lip, as (radius,
    height) from 0. ``m`` is a finish, or ``[(finish, top), ...]`` for bands. ``wall``
    is measured along the profile's normal and the lip is rolled within the stated
    height: ``rim`` rounds its edges, by half the wall unless given. ``floor`` is the
    thickness under the cavity and ``foot`` a recess inside a foot ring. ``inner``
    replaces the offset cavity with a profile from the lip down to the floor.
    ``detail`` subdivides the profile smoothly through its own points."""
    outer = np.array(outer, dtype=float)
    floor = max(1.5 * wall, 0.003) if floor is None else floor
    rim = wall / 2 if rim is None else rim
    if wall < MIN_WALL or floor < MIN_WALL or not 0 < rim <= wall / 2 + EPS:
        raise ValueError("Wall, floor or lip is too thin")
    if len(outer) < 2 or abs(outer[0, 1]) > EPS or (outer[:, 0] <= 0).any():
        raise ValueError("The outside must rise from height 0, clear of the axis")
    bands = [(m, None)] if isinstance(m, str) else list(m)
    height = outer[-1, 1]
    outer = _smooth(outer, detail)
    level = foot + floor

    if inner is None:
        # Shorten the outside until the rolled lip reaches exactly the stated height.
        length = np.linalg.norm(np.diff(outer, axis=0), axis=1).sum()
        low, high = 0.5 * length, length
        for _ in range(60):
            middle = (low + high) / 2
            body = _cut(outer, middle)
            lip = _lip(body[-1], _inward(body[-2:])[0], wall, rim)
            low, high = (middle, high) if lip[:, 1].max() < height else (low, middle)
        body = _cut(outer, low)
        n = _inward(body[-2:])[0]
        lip = _lip(body[-1], n, wall, rim)
        cavity = _offset(body, wall)[::-1]
        below = np.flatnonzero(cavity[:, 1] <= level + EPS)
        if not len(below) or below[0] == 0:
            raise ValueError("No cavity above the floor")
        a, b = cavity[below[0] - 1], cavity[below[0]]
        last = a + (b - a) * (a[1] - level) / (a[1] - b[1])
        cavity = np.r_[cavity[1 : below[0]], [last]]
        lip = lip[1:]
    else:
        body = outer
        cavity = np.array(inner, dtype=float)
        level = cavity[-1, 1]
        if level - foot < floor - EPS:
            raise ValueError("The given cavity cuts into the floor")
        lip = cavity[:1]
        cavity = cavity[1:-1] if cavity[-1, 0] < EPS else cavity[1:]
        if not len(cavity):
            raise ValueError("The given cavity needs a wall between the lip and the middle of its floor")
    if (cavity[:, 0] < MIN_WALL).any() or (lip[:, 0] < MIN_WALL).any():
        raise ValueError("The cavity collapses onto the axis")
    # A profile point just above the floor would leave a sliver row.
    if len(cavity) > 1 and np.linalg.norm(cavity[-1] - cavity[-2]) < 1e-5:
        cavity = np.delete(cavity, -2, axis=0)

    edge = body[0, 0]
    if foot:
        inside = edge - max(wall, 0.003)
        base = [(0, foot), (inside * 0.5, foot), (inside, foot), (inside, 0)]
    else:
        base = [(0, 0), (edge * 0.5, 0)]
    # Material bands split the outside exactly at their own height.
    for _, top in bands[:-1]:
        j = int(np.searchsorted(body[:, 1], top))
        if not 0 < j < len(body) or (np.diff(body[: j + 1, 1]) <= 0).any():
            raise ValueError("A finish must end on the rising outside")
        if abs(body[j, 1] - top) > EPS:
            a, b = body[j - 1], body[j]
            body = np.insert(body, j, a + (b - a) * (top - a[1]) / (b[1] - a[1]), 0)
    end = cavity[-1, 0]
    shelf = [(end * 0.5, level), (0, level)]
    path = np.array([*base, *body, *lip, *cavity, *shelf])
    first = len(base)
    marks = [(0, bands[0][0], "base"), (first, bands[0][0], "outer")]
    for (_, top), (finish, _) in zip(bands, bands[1:]):
        marks.append((first + int(np.argmin(abs(body[:, 1] - top))), finish, "outer"))
    lining = liner or bands[0][0]
    turn = first + len(body) - 1
    marks.append((turn, bands[-1][0], "rim"))
    marks.append((turn + len(lip), lining, "liner"))
    marks.append((len(path) - 3, lining, "floor"))
    if _crosses(path):
        raise ValueError("The wall crosses itself")

    # Without a bake, a point at depth d under a mouth of radius r sees this much sky.
    bore = float(lip[-1, 0])
    depth = np.maximum(height - path[:, 1], 0)
    factor = np.maximum(0.06, 1 - depth / np.sqrt(depth**2 + bore**2))
    factor[: turn + len(lip)] = 1
    vessel = Vessel(
        mouth=float(max(height, lip[:, 1].max())),
        floor=float(level),
        bore=bore,
        neck=float(min(lip[-1, 0], cavity[:, 0].min())),
        # A pedestal can be narrower than the cavity, so a given one promises the minimum.
        base=float(level - foot if inner is None else floor),
        ratio=float(ratio),
    )
    return revolve(path, k, ratio, 40, marks, wall, factor), vessel
