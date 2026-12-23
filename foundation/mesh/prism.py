"""Upright boards and carcasses with one or more rounded corners."""

from math import pi

import numpy as np

from .piece import Piece, fan_faces, grid_faces


def _strips(w, d, radii, steps):
    """The outline in smooth strips of (points, normals), anticlockwise from above.

    ``radii`` rounds the corners (-x, +z), (+x, +z), (+x, -z), (-x, -z) in that order.
    A strip ends at a square corner and runs on through a rounded one.
    """
    a, b = w / 2, d / 2
    corners = ((-a, b), (a, b), (a, -b), (-a, -b))
    # The outward normal of the side that leads to each corner.
    facing = ((-1, 0), (0, 1), (1, 0), (0, -1))
    strips, points, normals = [], [], []
    for i, ((x, z), r) in enumerate(zip(corners, radii)):
        n, m = np.array(facing[i], float), np.array(facing[(i + 1) % 4], float)
        if r <= 0:
            strips.append((points + [(x, z)], normals + [n]))
            points, normals = [(x, z)], [m]
            continue
        centre = np.array([x, z]) - r * (n + m)
        for t in np.linspace(0, pi / 2, steps + 1):
            out = np.cos(t) * n + np.sin(t) * m
            points.append(tuple(centre + r * out))
            normals.append(out)
    # The first strip opened in the middle of a side, so the last one completes it.
    if strips:
        first = strips.pop(0)
        strips.append((points + first[0], normals + first[1]))
    else:
        strips.append((points + points[:1], normals + normals[:1]))
    return [(np.array(p), np.array(n)) for p, n in strips]


def prism(w, h, d, radii, steps=10, upright=False):
    """A closed board of w by h by d around the origin with rounded upright edges."""
    if max(radii) > 0.98 * min(w, d) / (2 if sum(r > 0 for r in radii) > 1 else 1):
        raise ValueError("A corner radius must fit the board")
    pieces, rim, run = [], [], 0.0
    y = np.array([-h / 2, h / 2])
    for points, normals in _strips(w, d, radii, steps):
        along = run + np.r_[0, np.cumsum(np.linalg.norm(np.diff(points, axis=0), axis=1))]
        run = along[-1]
        k = len(points)
        p = np.stack([np.tile(points[:, 0], 2), np.repeat(y, k), np.tile(points[:, 1], 2)], 1)
        n = np.stack([np.tile(normals[:, 0], 2), 0 * p[:, 0], np.tile(normals[:, 1], 2)], 1)
        uv = np.stack([np.tile(along, 2), -np.repeat(y, k)], 1)
        pieces.append(Piece(p, n, uv[:, ::-1] if upright else uv, grid_faces(2, k), width=k))
        rim.append(points[:-1])
    rim = np.concatenate(rim)
    rim = np.r_[rim, rim[:1]]
    flat = np.r_[[rim[:-1].mean(0)], rim]
    for top in (False, True):
        p = np.stack([flat[:, 0], np.full(len(flat), y[int(top)]), flat[:, 1]], 1)
        n = np.zeros_like(p)
        n[:, 1] = 1 if top else -1
        pieces.append(
            Piece(p, n, np.stack([flat[:, 1], -flat[:, 0]], 1), fan_faces(len(rim), top), last=top)
        )
    return pieces
