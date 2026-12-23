"""The open vessels this repository shipped through v10, kept as a negative control.

``lathe`` and ``tube_ends`` reproduce the original single-sided grid and the collapsed
end caps vertex for vertex. Nothing but the tests may import this module: the gate must
keep failing on every shape below.
"""

import numpy as np

from .piece import Piece, grid_faces, norm

CONSOLE = [
    (0.059, 0),
    (0.081, 0.059),
    (0.094, 0.167),
    (0.086, 0.237),
    (0.068, 0.27),
    (0.061, 0.27),
    (0.059, 0.235),
]
# Two patches of different finish, overlapping on one ring.
DINING = [
    (0.053, 0),
    (0.079, 0.014),
    (0.108, 0.058),
    (0.112, 0.094),
    (0.105, 0.124),
    (0.063, 0.158),
    (0.035, 0.18),
    (0.033, 0.25),
    (0.044, 0.268),
    (0.035, 0.272),
    (0.03, 0.26),
    (0.029, 0.207),
]
BOTTLE = [(0.04, 0), (0.047, 0.132), (0.04, 0.166), (0.018, 0.19), (0.018, 0.214)]


def lathe(profile, k=28, role="outer"):
    a = np.linspace(0, -2 * np.pi, k + 1)[None, :]
    r, h = np.array(profile, dtype=float).T
    p = np.stack(
        [r[:, None] * np.cos(a), h[:, None] + a * 0, r[:, None] * np.sin(a)], axis=-1
    )
    v, u = np.gradient(p, axis=(0, 1))
    n = norm(np.cross(u, v))
    uv = np.zeros((p.size // 3, 2))
    return [
        Piece(
            p.reshape(-1, 3),
            n.reshape(-1, 3),
            uv,
            grid_faces(len(r), k + 1),
            width=k + 1,
            role=role,
        )
    ]


def console():
    return lathe(CONSOLE)


def dining():
    return lathe(DINING[:5], 42) + lathe(DINING[4:], 42)


def bottle():
    return lathe(BOTTLE)


def tube_ends(k=12):
    """The teapot spout's old caps: 24 of their 48 triangles have no area."""
    a = np.array([[0.05, 0.573, 0], [0.114, 0.631, 0]])
    t = norm(a[1] - a[0])
    b = norm(np.eye(3)[2] - t * t[2])
    u = np.linspace(0, 2 * np.pi, k + 1)[:, None]
    ring = np.cos(u) * b + np.sin(u) * np.cross(t, b)
    out = []
    for at, r, sign in ((a[0], 0.023, -1), (a[1], 0.011, 1)):
        p = np.stack([at + ring * r, ring * 0 + at])[:, ::sign]
        out.append(
            Piece(
                p.reshape(-1, 3),
                np.broadcast_to(t * sign, (2 * (k + 1), 3)),
                np.zeros((2 * (k + 1), 2)),
                grid_faces(2, k + 1),
                width=k + 1,
            )
        )
    return out
