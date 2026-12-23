"""One smooth surface with explicit topology."""

from functools import lru_cache

import numpy as np

# Thinnest wall a finished vessel may have, in metres.
MIN_WALL = 0.0015


def norm(a):
    return a / np.maximum(np.linalg.norm(a, axis=-1, keepdims=True), 1e-10)


@lru_cache(None)
def grid_faces(h, w, reflected=False):
    j = np.arange(w * h).reshape(h, w)[:-1, :-1].reshape(-1, 1)
    # Reverse winding under reflection. Keep i[2] == w for older consumers.
    order = [1, 0, w, 1 + w, 1, w] if reflected else [0, 1, w, 1, 1 + w, w]
    return (j + order).flatten()


@lru_cache(None)
def fan_faces(rim, last, reflected=False):
    """Triangles from vertex 0 to a rim of ``rim`` points whose ends coincide.

    ``last`` marks a fan that closes a surface, so the centre comes after the rim in
    path order and the winding flips relative to a fan that opens one."""
    j = np.arange(1, rim)
    a, b = (j, j + 1) if last != reflected else (j + 1, j)
    return np.stack([j * 0, a, b], axis=1).flatten()


class Piece(tuple):
    """(points, normals, uvs, indices), plus what a lighting bake needs to know.

    It unpacks like the plain tuple it replaces. ``width`` is the row length of a grid
    and 0 for a fan. ``periodic`` grids repeat their first column in the last one.
    ``wall`` is the local thickness, 0 for ordinary geometry. ``cavity`` is a
    per-vertex display factor for the inside of a vessel. ``body`` is shared by every
    piece of one closed body, and ``role`` names this piece's part in it."""

    def __new__(cls, p, n, uv, i, **meta):
        self = super().__new__(cls, (p, n, uv, i))
        self.width = meta.pop("width", 0)
        self.periodic = meta.pop("periodic", False)
        self.wall = meta.pop("wall", 0.0)
        self.cavity = meta.pop("cavity", None)
        self.body = meta.pop("body", None)
        self.role = meta.pop("role", "skin")
        self.finish = meta.pop("finish", None)
        self.last = meta.pop("last", False)
        if meta:
            raise TypeError(f"Unknown piece fields {sorted(meta)}")
        return self

    def placed(self, T, origin, scale, body):
        """This piece under a linear map and offset, with winding kept outward."""
        p, n, uv, _ = self
        i = self[3]
        if np.linalg.det(T) < 0:
            # Turn the faces it has: it may be mirrored already. Grids keep i[2], fans i[0].
            i = i.reshape(-1, 3)[:, [1, 0, 2] if self.width else [0, 2, 1]].ravel()
        return Piece(
            (p @ T.T + origin).astype("f"),
            norm(n @ np.linalg.inv(T)).astype("f"),
            (uv / scale).astype("f"),
            i,
            width=self.width,
            periodic=self.periodic,
            wall=self.wall * float(np.linalg.svd(T, compute_uv=False).min()),
            cavity=self.cavity,
            body=body,
            role=self.role,
            finish=self.finish,
            last=self.last,
        )
