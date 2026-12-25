"""Cameras, projections and registration for exterior photos. NumPy only.

Unit axes: metres, X right, Y up, -Z out of the opening. ``azimuth`` turns right from -Z
and ``elevation`` rises from the horizon, both in degrees.
"""

import numpy as np


def turn(yaw, pitch, roll):
    """Camera-to-world rotation from azimuth, elevation and roll in degrees."""
    y, p, r = np.radians([-yaw, pitch, roll])
    c, s = np.cos, np.sin
    z = np.array([[c(r), -s(r), 0], [s(r), c(r), 0], [0, 0, 1]])
    x = np.array([[1, 0, 0], [0, c(p), -s(p)], [0, s(p), c(p)]])
    up = np.array([[c(y), 0, s(y)], [0, 1, 0], [-s(y), 0, c(y)]])
    return up @ x @ z


class Camera:
    """A pinhole with two radial terms, for an image of ``size`` pixels."""

    def __init__(self, size, focal_px, k=(0, 0), yaw_deg=0, pitch_deg=0, roll_deg=0):
        self.size, self.f, self.k = size, focal_px, k
        self.pose = yaw_deg, pitch_deg, roll_deg
        self.R = turn(*self.pose)

    def posed(self, yaw, pitch, roll):
        return Camera(self.size, self.f, self.k, yaw, pitch, roll)

    def pixels(self, d):
        """Pixel positions of world directions, and which of them the image holds."""
        q = d @ self.R
        front = q[..., 2] < -1e-3
        z = np.where(front, -q[..., 2], 1)
        x, y = q[..., 0] / z, -q[..., 1] / z
        r2 = x * x + y * y
        g = 1 + self.k[0] * r2 + self.k[1] * r2 * r2
        w, h = self.size
        u, v = x * g * self.f + w / 2 - 0.5, y * g * self.f + h / 2 - 0.5
        # Past its own corner a radial model folds back, so stop there.
        reach = r2 < 1.1 * ((w / 2) ** 2 + (h / 2) ** 2) / self.f**2
        inside = front & reach & (u >= 1) & (v >= 1) & (u <= w - 2) & (v <= h - 2)
        return u, v, inside


def directions(azimuth, elevation):
    a, e = np.radians(azimuth), np.radians(elevation)
    return np.stack([np.sin(a) * np.cos(e), np.sin(e), -np.cos(a) * np.cos(e)], -1)


def strip(azimuth, elevation, size):
    """Directions at the texel centres of an angular strip, top row first."""
    w, h = size
    a = azimuth[0] + (np.arange(w) + 0.5) / w * (azimuth[1] - azimuth[0])
    e = elevation[1] - (np.arange(h) + 0.5) / h * (elevation[1] - elevation[0])
    return directions(*np.meshgrid(a, e))


def sample(image, u, v):
    """Bilinear lookup. ``image`` is float, height by width by channels."""
    h, w = image.shape[:2]
    u, v = np.clip(u, 0, w - 1.001), np.clip(v, 0, h - 1.001)
    x, y = u.astype(int), v.astype(int)
    a, b = (u - x)[..., None], (v - y)[..., None]
    top = image[y, x] * (1 - a) + image[y, x + 1] * a
    low = image[y + 1, x] * (1 - a) + image[y + 1, x + 1] * a
    return top * (1 - b) + low * b


def blur(a, radius):
    """Separable box blur, three passes, edge-extended."""
    radius = int(radius)
    if radius < 1:
        return a
    n = 2 * radius + 1
    inv = 1.0 / n
    pad0 = [(radius + 1, radius)] + [(0, 0)] * (a.ndim - 1)
    pad1 = [(0, 0), (radius + 1, radius)] + [(0, 0)] * (a.ndim - 2)
    for _ in range(3):
        t = np.cumsum(np.pad(a, pad0, mode="edge"), axis=0, dtype="f8")
        a = ((t[n:] - t[:-n]) * inv).astype("f4")
        t = np.cumsum(np.pad(a, pad1, mode="edge"), axis=1, dtype="f8")
        a = ((t[:, n:] - t[:, :-n]) * inv).astype("f4")
    return a


def relief(grey, valid):
    """Edges only, so exposure and haze do not steer a registration."""
    fill = np.where(valid, grey, grey[valid].mean() if valid.any() else 0)
    y, x = np.gradient(blur(fill, 1))
    edge = np.hypot(x, y)
    keep = blur(valid.astype("f4"), 3) > 0.98
    limit = np.quantile(edge[keep], 0.97) if keep.any() else 1
    return np.where(keep, np.minimum(edge, limit) / max(limit, 1e-6), 0)


def shift(a, b, reach=None):
    """Phase correlation: the (dx, dy) that moves ``b`` onto ``a``, and its peak score.

    The score is the peak over the noise of the surface, so it can be compared."""
    window = np.outer(np.hanning(a.shape[0]), np.hanning(a.shape[1]))
    fa, fb = (np.fft.rfft2((m - m.mean()) * window) for m in (a, b))
    cross = fa * np.conj(fb)
    cross /= np.maximum(abs(cross), 1e-9)
    # A little smoothing makes the peak wide enough for a sub-pixel fit.
    fy = np.fft.fftfreq(a.shape[0])[:, None]
    fx = np.fft.rfftfreq(a.shape[1])[None]
    cross *= np.exp(-((fx**2 + fy**2) * 2 * (np.pi * 1.1) ** 2))
    c = np.fft.irfft2(cross, s=a.shape)
    seen = c
    if reach:
        dy = np.minimum(np.arange(a.shape[0]), a.shape[0] - np.arange(a.shape[0]))
        dx = np.minimum(np.arange(a.shape[1]), a.shape[1] - np.arange(a.shape[1]))
        seen = np.where((dy[:, None] <= reach) & (dx[None] <= reach), c, -np.inf)
    y, x = np.unravel_index(seen.argmax(), c.shape)
    found = []
    for at, axis in ((x, 1), (y, 0)):
        n = c.shape[axis]
        line = c[y] if axis else c[:, x]
        lo, mid, hi = line[(at - 1) % n], line[at], line[(at + 1) % n]
        bend = lo - 2 * mid + hi
        at = at + (0.5 * (lo - hi) / bend if bend else 0)
        found.append(at - n if at > n / 2 else at)
    return found[0], found[1], float((c[y, x] - c.mean()) / c.std())


def register(image, camera, reference, known, azimuth, elevation, steps=6, reach=60, dirs=None):
    """Refine a camera's pose until its image lies on a reference strip.

    Pure rotation, which holds for a far field. Return the camera and its score."""
    h, w = reference.shape
    if dirs is None:
        dirs = strip(azimuth, elevation, (w, h))
    per_x, per_y = (azimuth[1] - azimuth[0]) / w, (elevation[1] - elevation[0]) / h
    grey = image.mean(2, keepdims=True)
    score = 0
    for step in range(steps):
        u, v, inside = camera.pixels(dirs)
        both = inside & known
        if both.mean() < 0.04:
            return camera, 0
        ys, xs = np.nonzero(both)
        y0, y1, x0, x1 = int(ys.min()), int(ys.max()) + 1, int(xs.min()), int(xs.max()) + 1
        # Pad by 10 px so the 3-pass box blur matches the full strip inside [y0:y1, x0:x1].
        py0, py1 = max(0, y0 - 10), min(h, y1 + 10)
        px0, px1 = max(0, x0 - 10), min(w, x1 + 10)
        pbox = np.s_[py0:py1, px0:px1]
        seen = sample(grey, u[pbox], v[pbox])[..., 0]
        mask = both[pbox]
        inner = np.s_[y0 - py0 : y1 - py0, x0 - px0 : x1 - px0]
        a, b = relief(reference[pbox], mask)[inner], relief(seen, mask)[inner]
        dx, dy, score = shift(a, b, reach if step == 0 else 12)
        yaw, pitch, roll = camera.pose
        lean = 0
        if step >= 2:
            # Roll shows as opposite vertical shifts at the two ends.
            half = a.shape[1] // 2
            left = shift(a[:, :half], b[:, :half], 10)
            right = shift(a[:, half:], b[:, half:], 10)
            if min(left[2], right[2]) > 5:
                lean = np.degrees(np.arctan2(right[1] - left[1], half))
        camera = camera.posed(yaw + dx * per_x, pitch - dy * per_y, roll - 0.7 * lean)
        reach = 12
    return camera, score
