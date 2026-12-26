"""Measures of a thing from photographs of it, together with where each was taken.

Mark the same corners in two or more pictures, say in a function where they are for given measures, and give a first guess. The cameras and
the measures are then solved at once, and every measure comes with how well the pictures hold it.

    points = lambda m: {"top left": (m["half"], m["high"], -m["deep"]), ...}
    got = solve(photographs, points, start, held={"high": (1.683, .001)})
    print(got.report())

photographs: {name: {"size": [w, h], "focal": pixels, "from": [x, y, z], "at": [x, y, z], "marks": {point: [u, v]}, "slack": 1}}
`from` and `at` need be right to a metre or so. `focal` is held to `free` of itself: a phone's main camera is 26 or 27 mm of a 36 mm wide
frame, so 0.73 times the picture's long side. With the focal length free, few marks fit just as well from the wrong place.
Y is up and the front looks to -Z, so what is on the left in a picture of the front has x above 0. One length must be known: hold it.
A held measure that is really a guess bends everything else to it. Mark something at both ends of whatever you want to know.
"""

import json
import sys
from pathlib import Path

import numpy as np
from scipy.optimize import least_squares

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vehicles.photos import Camera


class Solved:
    def __init__(self, cameras, measures, spread, misses):
        self.cameras, self.measures, self.spread, self.misses = cameras, measures, spread, misses

    def report(self):
        lines = [f"{k:12s}{v:8.4f} ± {self.spread[k]:.4f}" for k, v in self.measures.items()]
        for n, c in self.cameras.items():
            lines.append(f"{n}: from {np.round(c.place, 2).tolist()} m, focal {c.focal:.0f} px, misses {dict((k, round(e, 1)) for k, e in self.misses[n].items())}")
        return "\n".join(lines)

    def save(self, path):
        cams = {n: c.save() for n, c in self.cameras.items()}
        Path(path).write_text(json.dumps(dict(measures=self.measures, spread=self.spread, cameras=cams, misses=self.misses), indent=1))


def solve(photographs, points, start, held={}, free=0.02, loose=0.3, high=(1.5, 0.35)):
    """loose: how far a measure may be from its first guess, softly. high: the height of the lens and how sure that is."""
    names, views = list(start), list(photographs)
    first = {v: Camera.rough(p["from"], p["at"], p["focal"], p["size"]) for v, p in photographs.items()}
    n = 9 * len(views)

    def unpack(x):
        return {v: Camera(x[9 * i : 9 * i + 9], photographs[v]["size"]) for i, v in enumerate(views)}, dict(zip(names, x[n:]))

    def off(x):
        cams, m = unpack(x)
        where, r = points(m), []
        for v in views:
            p, c = photographs[v], cams[v]
            uv, z = c.project([where[k] for k in p["marks"]])
            e = (uv - np.array(list(p["marks"].values()))) / p.get("slack", 1)
            # A mark on the wrong corner must not pull the rest.
            r += [np.sign(e) * np.sqrt(np.log1p(e**2 / 9) * 9), np.minimum(z - 0.05, 0) * 100]
            r.append([(c.c[6] - np.log(p["focal"])) / free, c.c[7] / 0.02, c.c[8] / 0.01, (c.place[1] - high[0]) / high[1]])
        r.append([(m[k] - start[k]) / loose for k in names])
        r.append([(m[k] - at) / sure for k, (at, sure) in held.items()])
        return np.concatenate([np.ravel(q) for q in r])

    x = np.r_[np.concatenate([first[v].c for v in views]), list(start.values())]
    for i in range(len(views)):
        part = slice(9 * i, 9 * i + 9)

        def one(c):
            y = x.copy()
            y[part] = c
            return off(y)

        x[part] = least_squares(one, x[part], x_scale="jac", max_nfev=200).x
    s = least_squares(off, x, x_scale="jac", max_nfev=600)
    cams, m = unpack(s.x)
    spread = np.sqrt(np.diag(np.linalg.pinv(s.jac.T @ s.jac)))[n:]
    where = points(m)
    misses = {v: dict(zip(p["marks"], np.linalg.norm(cams[v].project([where[k] for k in p["marks"]])[0] - np.array(list(p["marks"].values())), axis=1).tolist())) for v, p in photographs.items()}
    return Solved(cams, {k: float(q) for k, q in m.items()}, dict(zip(names, spread.tolist())), misses)


def flat(picture, camera, right, up, at, box, scale):
    """The picture of a flat face as a drawing: `box` [left, bottom, right, top] in metres along `right` and `up` from `at`, `scale` pixels a
    metre. Reads off what is on it, and shows at once what is not where it was thought to be."""
    from scipy.ndimage import map_coordinates

    x = np.arange(box[0], box[2], 1 / scale)
    y = np.arange(box[3], box[1], -1 / scale)
    X, Y = np.meshgrid(x, y)
    p = np.asarray(at, float) + X[..., None] * np.asarray(right, float) + Y[..., None] * np.asarray(up, float)
    uv, _ = camera.project(p.reshape(-1, 3))
    a = np.asarray(picture)[..., :3]
    wide, high = camera.size
    if abs(a.shape[1] / a.shape[0] * high / wide - 1) > 0.002:
        raise ValueError(f"The picture is {a.shape[1]} x {a.shape[0]}, and its marks were made on one of {wide} x {high}: another crop")
    # Marks may come from a smaller copy of the photograph.
    uv = (uv + 0.5) * [a.shape[1] / wide, a.shape[0] / high] - 0.5
    return np.stack([map_coordinates(a[..., k].astype(np.float32), [uv[:, 1], uv[:, 0]], order=1) for k in range(3)], 1).reshape(*X.shape, 3).clip(0, 255).astype(np.uint8)
