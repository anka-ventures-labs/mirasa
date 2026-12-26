"""Swept round tubes with real end caps."""

from math import pi

import numpy as np

from .piece import Piece, fan_faces, grid_faces, norm


def through(points, radii, step=0.012):
    """A path and radii for `tube` that go smoothly through a few points, for a hose or a cable."""
    from scipy.interpolate import CubicSpline

    p, r = np.array(points, float), np.array(radii, float)
    s = np.r_[0, np.cumsum(np.linalg.norm(np.diff(p, axis=0), axis=1))]
    t = np.linspace(0, s[-1], int(s[-1] / step) + 2)
    return CubicSpline(s, p)(t), np.interp(t, s, r)


def tube(path, r, k=10):
    """A closed tube along ``path``. Equal end points make a seamless loop."""
    a = np.array(path, dtype=float)
    loop = np.allclose(a[0], a[-1])
    tangent = np.gradient(a, axis=0)
    if loop:
        a[-1] = a[0]
        tangent[0] = tangent[-1] = a[1] - a[-2]
    if (np.linalg.norm(tangent, axis=1) < 1e-9).any():
        raise ValueError("The path stops or turns straight back")
    tangent = norm(tangent)
    b = np.eye(3)[np.argmin(abs(tangent[0]))]
    side, before = [], tangent[0]
    for t in tangent:
        across = b - t * (t @ b)
        if np.linalg.norm(across) < 0.05:
            # The path turned into its own side. Carry the side round the bend with it.
            across = -np.sign(t @ b) * (before - t * (t @ before))
        b, before = norm(across), t
        side.append(b)
    side = np.array(side)
    if loop:
        # Carrying the frame round a loop can twist it. Spread the difference evenly.
        up = np.cross(tangent[0], side[0])
        twist = np.arctan2(side[-1] @ up, side[-1] @ side[0])
        turn = -twist * np.linspace(0, 1, len(a))[:, None]
        side = np.cos(turn) * side + np.sin(turn) * np.cross(tangent, side)
    u = np.linspace(0, pi * 2, k + 1)
    c, s = np.cos(u), np.sin(u)
    c[-1], s[-1] = c[0], s[0] = 1.0, 0.0
    n = (
        c[None, :, None] * side[:, None]
        + s[None, :, None] * np.cross(tangent, side)[:, None]
    )
    skin = a[:, None] + n * np.array(r, dtype=float).reshape(-1, 1, 1)
    if loop:
        skin[-1], n[-1] = skin[0], n[0]
    uv = np.stack(
        np.meshgrid(np.linspace(0, 1, k + 1), np.linspace(1, 0, len(a))), axis=2
    )
    pieces = [
        Piece(
            skin.reshape(-1, 3),
            n.reshape(-1, 3),
            uv.reshape(-1, 2),
            grid_faces(len(a), k + 1),
            width=k + 1,
            periodic=True,
        )
    ]
    if not loop:
        disk = np.r_[[[0.5, 0.5]], np.c_[0.5 + 0.5 * c, 0.5 + 0.5 * s]]
        for i, sign in ((0, -1), (-1, 1)):
            p = np.r_[a[i][None], skin[i]]
            pieces.append(
                Piece(
                    p,
                    np.broadcast_to(tangent[i] * sign, p.shape),
                    disk,
                    fan_faces(k + 1, i == -1),
                    last=i == -1,
                )
            )
    return pieces


def cable(points, radius, k=14, step=0.012):
    """[(points, directions, triangles)] of a closed tube that goes smoothly through `points`. One radius, or one for each point."""
    path, r = through(points, np.broadcast_to(radius, len(points)), step)
    return [(p, np.asarray(n), np.asarray(i).reshape(-1, 3)) for p, n, _, i in tube(path, r, k)]
