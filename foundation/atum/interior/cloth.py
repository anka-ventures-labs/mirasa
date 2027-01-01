"""Cloth that has fallen: a sheet or a duvet let down over boxes, and filled pillows.

A bed made of rounded boxes looks like a bed made of rounded boxes. ``drape`` drops a square net of points onto what
lies below, holds each thread at its length and keeps what friction holds. Folds, corners and hems come out by
themselves. It takes numpy and seconds, and the same numbers give the same cloth.
"""

import numpy as np


def _pairs(h, w):
    """Neighbours that must keep their distance, in sets in which no point occurs twice."""
    sets = []
    for di, dj, soft in ((1, 0, 1.0), (0, 1, 1.0), (1, 1, 0.35), (1, -1, 0.35), (3, 0, 0.12), (0, 3, 0.12)):
        i, j = np.mgrid[0 : h - di, max(0, -dj) : w - max(0, dj)]
        for turn in (0, 1):
            step = i // di if di else j // dj
            pick = step % 2 == turn
            a = (i * w + j)[pick]
            sets.append((a, a + di * w + dj, soft))
    return sets


def _outside(p, box, r):
    """Push points out of a box with rounded edges. Returns the moved points and which were inside."""
    low, high = np.asarray(box[0], float) + r, np.asarray(box[1], float) - r
    near = np.clip(p, low, high)
    away = p - near
    far = np.linalg.norm(away, axis=1)
    inside = far < r
    out = p.copy()
    skin = inside & (far > 1e-9)
    out[skin] = near[skin] + away[skin] * (r / far[skin])[:, None]
    deep = inside & (far <= 1e-9)
    if deep.any():
        q = p[deep]
        gaps = np.concatenate([q - low, high - q], 1)
        side = gaps[:, [0, 2, 3, 4, 5]].argmin(1)  # never through the underside
        k = np.array([0, 2, 3, 4, 5])[side]
        at = np.where(k < 3, low[k % 3] - r, high[k % 3] + r)
        q[np.arange(len(q)), k % 3] = at
        out[deep] = q
    return out, inside


def drape(size, centre, boxes, height, step=0.02, slack=0.02, stiff=0.5, floor=0.004, steps=320, seed=0, r=0.035, hold=0.55):
    """A sheet of ``size`` (along x, along z) let down round ``centre`` (x, z) from ``height`` onto ``boxes``.

    A box is ``((x, y, z) low, (x, y, z) high)``, and a third entry is the radius of its edges if not ``r``. ``slack`` is how much more cloth there is than its size: that is what
    wrinkles. ``stiff`` 1 bends like a duvet, 0 like a sheet. ``hold`` is friction. Returns points ``(rows, columns, 3)``, rows along z."""
    w, h = (max(4, int(round(s / step)) + 1) for s in size)
    rng = np.random.default_rng(seed)
    x = np.linspace(-size[0] / 2, size[0] / 2, w) + centre[0]
    z = np.linspace(-size[1] / 2, size[1] / 2, h) + centre[1]
    X, Z = np.meshgrid(x, z)
    # Long, uneven swells to begin with, or a flat net never buckles.
    ripple = sum(np.sin(X * kx + Z * kz + f) * a for kx, kz, f, a in
                 zip(rng.normal(0, 14, 14), rng.normal(0, 14, 14), rng.uniform(0, 7, 14), rng.uniform(0.001, 0.004, 14)))
    p = np.stack([X, height + ripple + rng.normal(0, 0.0008, X.shape), Z], -1).reshape(-1, 3)
    rest = np.array([size[0] / (w - 1), size[1] / (h - 1)]) * (1 + slack)
    sets = []
    for a, b, soft in _pairs(h, w):
        di, dj = divmod(b[0] - a[0], w)
        if dj > w // 2:
            di, dj = di + 1, dj - w
        long = np.hypot(dj * rest[0], di * rest[1])
        sets.append((a, b, long, soft * (0.2 + 1.6 * stiff) if soft < 0.2 else soft))
    last = p.copy()
    for t in range(steps):
        go = (p - last) * 0.965
        # Light enough that nine rounds hold the threads: a heavier pull would only stretch them.
        go[:, 1] -= 0.0009 if t < steps - 40 else 0.0002
        last, p = p, p + np.clip(go, -0.02, 0.02)
        for _ in range(9):
            for a, b, long, soft in sets:
                d = p[b] - p[a]
                n = np.maximum(np.sqrt((d * d).sum(1)), 1e-9)
                gap = (n - long) / n * 0.5 * soft
                if soft < 0.3 and long > rest.max() * 2:
                    gap = np.minimum(gap, 0)  # threads three apart only keep each other from folding shut
                move = d * gap[:, None]
                p[a] += move
                p[b] -= move
        touch = p[:, 1] < floor
        p[touch, 1] = floor
        for box in boxes:
            p, inside = _outside(p, box, box[2] if len(box) > 2 else r)
            touch |= inside
        p[touch] -= (p[touch] - last[touch]) * [hold, 0, hold]
    return p.reshape(h, w, 3)


def hemmed(p, thick=0.014, turn=0.03):
    """A sheet with its edge turned under, so that one sees a duvet's thickness and never its back. Same rows and columns, six more of each."""
    dv, du = np.gradient(p, axis=(0, 1))
    n = np.cross(dv, du)
    n /= np.maximum(np.linalg.norm(n, axis=-1, keepdims=True), 1e-9)
    flip = -1 if n[..., 1].mean() < 0 else 1
    n = n * flip

    def edge(q, m):
        """Three rows beyond row 0: round the hem and back below it."""
        out = q[0] - q[1]
        out /= np.maximum(np.linalg.norm(out, axis=-1, keepdims=True), 1e-9)
        rows = [q[0] - m[0] * thick - out * turn, q[0] - m[0] * thick * 0.95 + out * 0.002, q[0] - m[0] * thick * 0.45 + out * thick * 0.5]
        return np.concatenate([np.stack(rows), q]), np.concatenate([np.repeat(m[:1], 3, 0), m])

    for turned in range(4):
        p, n = edge(p, n)
        p, n = np.rot90(p, 1, (0, 1)), np.rot90(n, 1, (0, 1))
    return p


def pillow(w, d, h, seed=0, rows=44, columns=60):
    """A filled pillow round the origin, lying flat: (upper face, lower face, seam). The corners stay thin, as the case is flat there."""
    rng = np.random.default_rng(seed)
    u, v = np.meshgrid(np.linspace(-1, 1, columns), np.linspace(-1, 1, rows))
    fill = np.clip((1 - np.abs(u) ** 2.6) * (1 - np.abs(v) ** 2.4), 0, 1) ** 0.52
    # A full middle draws the sides in, so the corners stand out as ears.
    x = u * w / 2 * (1 - 0.055 * (1 - v**2) * u**2)
    z = v * d / 2 * (1 - 0.075 * (1 - u**2) * v**2)
    rim = 1 - np.maximum(abs(u), abs(v))
    pull = np.zeros_like(u)
    for corner in ((-1, -1), (1, -1), (1, 1), (-1, 1)):  # creases run in from every corner
        a = np.arctan2((v - corner[1]) * d, (u - corner[0]) * w)
        far = np.hypot((v - corner[1]) * d / 2, (u - corner[0]) * w / 2)
        pull += np.sin(a * rng.integers(9, 14) + rng.uniform(0, 6)) * np.exp(-far / 0.13) * np.clip(far / 0.05, 0, 1)
    broad = sum(np.sin(u * a + v * b + c) for a, b, c in rng.normal(0, 2.4, (5, 3))) / 5
    fine = sum(np.sin(u * a + v * b + c) for a, b, c in rng.normal(0, 8, (7, 3))) / 7
    top = fill * h * (0.62 + 0.10 * broad) + (pull * 0.005 + fine * 0.004) * np.clip(rim * 6, 0, 1)
    under = -fill * h * 0.38
    seam = np.concatenate([np.stack([x, 0 * x, z], -1)[0], np.stack([x, 0 * x, z], -1)[1:, -1], np.stack([x, 0 * x, z], -1)[-1, -2::-1], np.stack([x, 0 * x, z], -1)[-2::-1, 0]])
    return np.stack([x, top, z], -1), np.stack([x, under, z], -1), seam
