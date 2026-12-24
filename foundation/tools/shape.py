"""Look at one piece of the kit without a build or the player: a plain picture in a few seconds.

    python foundation/tools/shape.py OUT.png '{"type": "chair", "style": "bucket"}' '{"type": "flowers", "yaw": 200}'

Each piece is a fixture or a prop as in blueprint.json, without its place. `yaw` turns the viewer, 35 degrees by default. Colours are those of the
default palette and the light is made up, so it shows shape, not finish. It prints the triangles of each.
"""

import json
import sys
from math import cos, radians, sin
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from foundation.atum.interior import assemble  # noqa: E402
from foundation.kit import get  # noqa: E402
from foundation.kit.scene import Scene  # noqa: E402
from foundation.materials import palette  # noqa: E402

LIGHT = np.array([0.4, 0.75, 0.55]) / np.linalg.norm([0.4, 0.75, 0.55])


def triangles(piece, ceiling=2.8):
    """Corners and colour of every triangle that one piece draws."""
    s = Scene()
    s.paint(*palette.resolve(palette.merge(None)[0])[:2])
    s.spec.update(interactions=[], surfaces=[])
    piece = dict(dict(id="it", pos=[0, 0]), **piece)
    if get(piece["type"]).kind == "prop":
        assemble.prop(s, dict(piece, floor_y=0))
    else:
        assemble.fixture(s, piece, 0, ceiling)
    corners, colours = [], []
    for _, m, q, _ in s.walk():
        faces = np.asarray(q[3]).reshape(-1, 3)
        corners.append(np.asarray(q[0], float)[faces])
        colours.append(np.tile(np.array(s.materials[m][0], float)[:3], (len(faces), 1)))
    return np.concatenate(corners), np.concatenate(colours)


def picture(corners, colours, yaw=35, pitch=20, size=700):
    """Seen from far away, front faces only, nearest first."""
    a, b = radians(yaw), radians(pitch)
    turn = np.array([[1, 0, 0], [0, cos(b), -sin(b)], [0, sin(b), cos(b)]]) @ np.array([[cos(a), 0, sin(a)], [0, 1, 0], [-sin(a), 0, cos(a)]])
    p = corners @ turn.T
    low, high = p.reshape(-1, 3).min(0), p.reshape(-1, 3).max(0)
    scale = (size - 40) / max(high[0] - low[0], high[1] - low[1])
    x, y = (p[..., 0] - (low[0] + high[0]) / 2) * scale + size / 2, size / 2 - (p[..., 1] - (low[1] + high[1]) / 2) * scale
    n = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0])
    n /= np.maximum(np.linalg.norm(n, axis=1), 1e-12)[:, None]
    image, depth = np.full((size, size, 3), 0.92), np.full((size, size), -1e9)
    for i in np.flatnonzero(n[:, 2] > 0):
        left, right = int(max(0, x[i].min())), int(min(size - 1, x[i].max() + 1))
        top, foot = int(max(0, y[i].min())), int(min(size - 1, y[i].max() + 1))
        whole = (y[i, 1] - y[i, 2]) * (x[i, 0] - x[i, 2]) + (x[i, 2] - x[i, 1]) * (y[i, 0] - y[i, 2])
        if abs(whole) < 1e-9:
            continue
        g, h = np.meshgrid(np.arange(left, right + 1) - x[i, 2], np.arange(top, foot + 1) - y[i, 2])
        u = ((y[i, 1] - y[i, 2]) * g + (x[i, 2] - x[i, 1]) * h) / whole
        v = ((y[i, 2] - y[i, 0]) * g + (x[i, 0] - x[i, 2]) * h) / whole
        z = u * p[i, 0, 2] + v * p[i, 1, 2] + (1 - u - v) * p[i, 2, 2]
        spot = np.s_[top : foot + 1, left : right + 1]
        seen = (u >= -0.01) & (v >= -0.01) & (u + v <= 1.01) & (z > depth[spot])
        depth[spot][seen] = z[seen]
        image[spot][seen] = colours[i] * (0.35 + 0.75 * max(0, n[i] @ LIGHT))
    return Image.fromarray((np.clip(image, 0, 1) ** (1 / 2.2) * 255).astype("u1"))


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    drawn = []
    for text in argv[1:]:
        piece = json.loads(text)
        yaw = piece.pop("yaw", 35)
        corners, colours = triangles(piece)
        print(f"{piece['type']} {piece.get('style', '')}: {len(corners):,} triangles")
        drawn.append(picture(corners, colours, yaw))
    sheet = Image.new("RGB", (sum(d.width for d in drawn), drawn[0].height))
    for i, one in enumerate(drawn):
        sheet.paste(one, (i * one.width, 0))
    sheet.save(argv[0])
    print("SHAPE_OK", argv[0])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
