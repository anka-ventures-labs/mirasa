"""A place under construction: surfaces in metres, sorted by the part they belong to and their finish.

A ``Scene`` holds everything a build needs, so two places never share state. Builders receive it as
``s`` and draw in the current local frame: metres, Y up, fronts on +Z. Facing a front, local +X is on
the right.

Extend it for a renderer or a bake of your own: ``boxed`` hears of every box, ``refine`` may cut a
face finer, and ``pieces``, ``walk`` and ``bodies`` hand over what was drawn.
"""

from collections import defaultdict
from contextlib import contextmanager
from functools import lru_cache
from math import cos, pi, sin

import numpy as np

from .. import solids as solid_mesh
from ..solids import MIN_WALL, Piece, fan_faces, grid_faces, norm

from . import gltf

V = np.array
# Finishes that one sees through.
CLEAR = ("glass", "sheer")
# What the shell of a room is made of. It gets the most texels.
STRUCTURE = ("emulsion", "honed_tile", "plank", "herringbone")


def rot(axis, a):
    m = np.eye(3)
    i, j = (axis + 1) % 3, (axis + 2) % 3
    m[i, i] = m[j, j] = cos(a)
    m[i, j] = -sin(a)
    m[j, i] = sin(a)
    return m


@lru_cache(512)
def rounded(w, h, d, r, k):
    half = V([w, h, d]) / 2
    r = min(r, min(half) * 0.98)

    def axis(a):
        if not r:
            return [-a, a]
        end = a - r * np.linspace(1, 0, k + 1)
        return np.r_[-end[::-1], end]

    planes = []
    for i in range(3):
        j, other = (i + 1) % 3, (i + 2) % 3
        for s in (-1, 1):
            u, v = np.meshgrid(axis(half[j]), axis(half[other]))
            p = np.zeros((*u.shape, 3))
            p[:, :, i], p[:, :, j], p[:, :, other] = s * half[i], s * u, v
            if r:
                q = np.clip(p, r - half, half - r)
                n = norm(p - q)
                p = q + r * n
            else:
                n = p * 0
                n[:, :, i] = s
            planes.append((p, n, np.stack([u, -v], axis=-1)))
    return planes


class Scene:
    # The node of whatever stands still and belongs to no room yet.
    INTERIOR = "Interior"
    # Corners for each metre of a floor's finish. At 0 two triangles carry it.
    floor_grid = 0

    def __init__(self):
        self.T, self.origin, self.group = np.eye(3), np.zeros(3), self.INTERIOR
        self.owner, self.part = None, None
        # Node to finish to pieces.
        self.parts = defaultdict(lambda: defaultdict(list))
        # Where a node stands, if not at zero.
        self.copies = {}
        self.materials = {}
        self.classes = {}
        # Names of the movable props by node.
        self.props = {}
        self.receptacles = []
        self.spec = dict(rooms=[], colliders=[], spots=[], views=[], mirrors=[])
        self.finish = {}
        self.floors = set()
        # Where each placed fixture put its own local frame, for the props it carries.
        self.placed = {}

    # ---------- finishes ----------

    def paint(self, finishes, classes):
        self.materials.update(finishes)
        self.classes.update(classes)

    def resolve(self, m):
        """The role that a finish slot stands for in the current placement."""
        return self.finish.get(m, m)

    def look(self, m):
        return self.classes.get(m, {})

    # ---------- frames ----------

    @contextmanager
    def frame(self, x=0, y=0, z=0, yaw=0, name=None, pitch=0, roll=0, scale=None):
        state = self.origin, self.T, self.group
        self.origin = self.T @ [x, y, z] + self.origin
        self.T = self.T @ rot(1, yaw) @ rot(0, pitch) @ rot(2, roll)
        if scale is not None:
            self.T = self.T @ np.diag(scale)
        if name:
            self.group = name
        try:
            yield
        finally:
            self.origin, self.T, self.group = state

    @contextmanager
    def at(self, state):
        """Draw in a frame that an earlier placement recorded."""
        kept = self.origin, self.T
        self.origin, self.T = state
        try:
            yield
        finally:
            self.origin, self.T = kept

    @contextmanager
    def owned(self, owner, finish=None):
        """Everything drawn inside belongs to one opening, fixture or prop."""
        kept = self.owner, self.finish
        self.owner, self.finish = owner, finish or {}
        try:
            yield
        finally:
            self.owner, self.finish = kept

    @contextmanager
    def feature(self, name):
        """Mark a feature that sits on one side, so that its corners can be found again."""
        kept, self.part = self.part, name
        try:
            yield
        finally:
            self.part = kept

    def world_point(self, x, y, z):
        return (self.origin + self.T @ [x, y, z]).tolist()

    # ---------- bindings ----------

    def solid(self, x, z, w, d, kind="furniture"):
        blocks = self.spec["colliders"]
        blocks.append(
            dict(
                id=kind + str(len(blocks)),
                at=self.world_point(x, 1, z),
                size=(abs(self.T) @ [w, 2, d]).tolist(),
                kind=kind,
            )
        )
        if self.owner:
            blocks[-1]["owner"] = self.owner

    def interaction(self, kind, point, **options):
        items = self.spec.setdefault("interactions", [])
        name = f"Part{len(items)}_"
        items.append(
            dict(kind=kind, at=self.world_point(*point), node=name + "0", **options)
        )
        if self.owner:
            items[-1]["owner"] = self.owner
        return name

    def movable(self, label, point, base):
        # Everything drawn in the returned group moves together and must be solid.
        name = self.interaction("move", point, base=base)
        self.props[name] = label
        return name

    def glow(self, a, b, reach, power, up=-1, color="#ffffff"):
        # A lit strip for the bake. A game would have to add a light of its own.
        self.spec.setdefault("strips", []).append(
            {
                "from": self.world_point(*a),
                "to": self.world_point(*b),
                "facing": [0, up, 0],
                "reach": reach,
                "power": round(power, 4),
                **({"color": color} if color.lower() != "#ffffff" else {}),
            }
        )

    # ---------- surfaces ----------

    def add(self, m, piece):
        piece.owner, piece.part = self.owner, self.part
        self.parts[self.group][m].append(piece)
        for basin in self.receptacles:
            if basin["open"]:
                basin["pieces"].append((self.group, m, piece))

    def lay(self, m, uv):
        """Map coordinates in metres to a finish's own tile, along its grain."""
        grain = self.look(m).get("grain")
        if grain:
            c, s = cos(grain * pi / 180), sin(grain * pi / 180)
            uv = uv @ V([[c, -s], [s, c]])
        return uv / self.materials[m][4]

    def patch(self, m, p, n=None, uv=None, body=None):
        self._patch(self.resolve(m), p, n, uv, body)

    def _patch(self, m, p, n=None, uv=None, body=None):
        h, w = p.shape[:2]
        if n is None:
            v, u = np.gradient(p, axis=(0, 1))
            n = norm(np.cross(u, v))
        if uv is None:
            uv = np.stack(
                np.meshgrid(np.linspace(0, 1, w), np.linspace(1, 0, h)), axis=2
            )
        T = self.T
        self.add(
            m,
            Piece(
                (p.reshape(-1, 3) @ T.T + self.origin).astype("f"),
                norm(n.reshape(-1, 3) @ np.linalg.inv(T)).astype("f"),
                self.lay(m, uv.reshape(-1, 2)).astype("f"),
                grid_faces(h, w, bool(np.linalg.det(T) < 0)),
                width=w,
                body=body,
            ),
        )

    def fan(self, m, p, n, uv):
        """A flat face of any outline: a point that sees all of the rim, then the rim, closed, either way round."""
        rim = np.arange(1, len(p) - 1)
        T, m = self.T, self.resolve(m)
        q = p @ T.T + self.origin
        n = norm(np.asarray(n, float) @ np.linalg.inv(T))
        turn = np.cross(q[1:-1] - q[0], q[2:] - q[0]) @ n
        pair = (rim, rim + 1) if turn.sum() > 0 else (rim + 1, rim)
        self.add(m, Piece(q.astype("f"), np.tile(n, (len(p), 1)).astype("f"), self.lay(m, uv).astype("f"),
                          np.stack([rim * 0, *pair], 1).ravel(), width=0))  # fmt: skip

    def place(self, m, pieces, at, **body):
        """Put one closed body from tools/solids into the current frame."""
        body.setdefault("kind", "solid")
        offset = self.T @ V(at, dtype=float) + self.origin
        for piece in pieces:
            finish = self.resolve(piece.finish or m)
            self.add(
                finish, piece.placed(self.T, offset, self.materials[finish][4], body)
            )

    def box(self, m, x, y, z, w, h, d, r=0, k=1):
        m = self.resolve(m)
        look = self.look(m)
        upright = look.get("uv") == "upright" and h > max(w, d)
        body = dict(kind="solid")
        self.boxed(m, x, y, z, w, h, d, min(r, 0.49 * min(w, h, d)))
        for i, (p, n, uv) in enumerate(rounded(w, h, d, r, k)):
            # The first two planes face X and map U to height: right for the grain of a
            # standing board, but it would stand tile banding on end.
            turn = (i >= 2 and upright) or (i < 2 and look.get("uv") == "tile")
            p, n, uv = self.refine(m, p, n, uv)
            self._patch(m, p + [x, y, z], n, uv[:, :, ::-1] if turn else uv, body)

    def boxed(self, m, x, y, z, w, h, d, r):
        """Hears of every box in the current frame, before it is drawn. For proofs of what it hides."""

    def refine(self, m, p, n, uv):
        """A face of a box as it will be drawn. For light that is kept in corners."""
        return p, n, uv

    def cap(self, m, centre, rim, normal, uv, last):
        """Close the start or the end of a swept skin with a flat fan. The rim ends where it begins."""
        if np.linalg.norm(rim[0] - rim[-1]) > 1e-4:
            raise ValueError("the rim of a cap must end where it begins, or its light cannot be baked")
        p = np.r_[centre[None], rim]
        piece = Piece(
            p,
            np.broadcast_to(normal, p.shape),
            np.r_[[[0, 0]], uv],
            fan_faces(len(rim), last),
            last=last,
        )
        self.place(m, [piece], (0, 0, 0))

    def tube(self, m, path, r, k=10):
        self.place(m, solid_mesh.tube(path, r, k), (0, 0, 0))

    def rod(self, m, a, b, r, r2=None, k=12):
        self.tube(m, [a, b], [r, r if r2 is None else r2], k)

    def ring(self, m, x, y, z, r, t, axis=1, k=36, ratio=1):
        p = np.zeros((k + 1, 3))
        a = np.linspace(0, 2 * pi, k + 1)
        p[:, (axis + 1) % 3] = r * np.cos(a)
        p[:, (axis + 2) % 3] = r * np.sin(a) * ratio
        self.tube(m, p + [x, y, z], t, 8)

    def prism(self, m, x, y, z, w, h, d, radii, steps=10):
        """A box with rounded upright edges, corners from (-x, +z) round past (+x, +z)."""
        m = self.resolve(m)
        upright = self.look(m).get("uv") == "upright" and h > max(w, d)
        self.place(m, solid_mesh.prism(w, h, d, radii, steps, upright), (x, y, z))

    def disc(self, m, x, y, z, r, h, k=24, ratio=1):
        self.place(m, solid_mesh.disc(r, h, k, ratio), (x, y, z))

    def ball(self, m, x, y, z, r, h, d, k=18):
        self.place(m, solid_mesh.ball(r, h, d, k), (x, y, z))

    def vessel(
        self, label, m, x, y, z, outer, ratio=1.0, wall=0.004, clear=True, **shape
    ):
        """The only way to make something open at the top. ``wall`` is in local metres.
        ``clear`` says that nothing else may show inside, so not for a cup of tea."""
        # A strongly squeezed fixture would thin the wall, so hold the minimum after
        # scale, with room for the rounded lip.
        thinnest = float(np.linalg.svd(self.T, compute_uv=False).min())
        wall = max(wall, 1.4 * MIN_WALL / thinnest)
        pieces, facts = solid_mesh.hollow_lathe(
            m, outer, ratio=ratio, wall=wall, **shape
        )
        T = self.T
        self.place(
            None,
            pieces,
            (x, y, z),
            kind="vessel",
            label=label,
            clear=clear,
            mouth=self.world_point(x, y + facts.mouth, z),
            floor=self.world_point(x, y + facts.floor, z),
            along=(T @ [facts.bore, 0, 0]).tolist(),
            across=(T @ [0, 0, facts.bore * ratio]).tolist(),
            base=facts.base * float(np.linalg.norm(T[:, 1])),
        )

    @contextmanager
    def receptacle(self, label, x, y, z, w, d, depth):
        """Record the closed solids that together form an open basin."""
        basin = dict(
            kind="receptacle",
            label=label,
            mouth=self.world_point(x, y, z),
            floor=self.world_point(x, y - depth, z),
            along=(self.T @ [w / 2, 0, 0]).tolist(),
            across=(self.T @ [0, 0, d / 2]).tolist(),
            pieces=[],
            open=True,
        )
        self.receptacles.append(basin)
        try:
            yield
        finally:
            basin["open"] = False

    def beam(self, m, path, w, h, up=(0, 1, 0), k=20):
        # Timber member with an eased rectangular section. `h` runs along `up`, `w`
        # across it.
        a = V(path, dtype=float)
        t = np.gradient(a, axis=0)
        t /= np.linalg.norm(t, axis=1, keepdims=True)
        up = V(up, dtype=float) - t * (t @ V(up, dtype=float))[:, None]
        up /= np.linalg.norm(up, axis=1, keepdims=True)
        side = np.cross(up, t)
        w = np.broadcast_to(V(w, dtype=float), len(a))[:, None, None] / 2
        h = np.broadcast_to(V(h, dtype=float), len(a))[:, None, None] / 2
        turn = np.linspace(0, 2 * pi, k + 1)[None, :, None]
        c, d = np.cos(turn), np.sin(turn)
        # A squircle keeps flat faces and soft arrises without separate edge strips.
        x, y = np.sign(c) * abs(c) ** 0.4, np.sign(d) * abs(d) ** 0.4
        skin = a[:, None] + side[:, None] * w * x + up[:, None] * h * y
        n = (
            side[:, None] * np.sign(c) * abs(c) ** 1.6 / w
            + up[:, None] * np.sign(d) * abs(d) ** 1.6 / h
        )
        run = np.r_[0, np.cumsum(np.linalg.norm(np.diff(a, axis=0), axis=1))]
        girth = np.linspace(0, 1, k + 1) * float((w.mean() + h.mean()) * 4)
        uv = np.stack(np.broadcast_arrays(run[:, None], girth[None, :]), axis=-1)
        self.patch(m, skin, n / np.linalg.norm(n, axis=-1, keepdims=True), uv)
        for i, sign in [(0, -1), (-1, 1)]:
            self.cap(m, a[i], skin[i], t[i] * sign, (skin[i] - a[i])[:, :2], i == -1)

    def cushion(self, m, w, h, d, r=0.045, crown=0.014, seed=0, welt=0.0055):
        # Boxed cushion centred on the current frame: filled faces crown outward, the
        # cover puckers slightly and a welt follows the top and bottom edges.
        half = V([w, h, d]) / 2
        r = min(r, min(half) * 0.9)
        phase = np.random.default_rng(seed).uniform(0, 2 * pi, 8)

        def line(a):
            end = a - r * np.linspace(1, 0, 5)
            return np.r_[
                -end[::-1],
                np.linspace(r - a, a - r, max(3, int((a - r) / 0.022)))[1:-1],
                end,
            ]

        for i in range(3):
            j, o = (i + 1) % 3, (i + 2) % 3
            for s in (-1, 1):
                u, v = np.meshgrid(line(half[j]), line(half[o]))
                p = np.zeros((*u.shape, 3))
                p[:, :, i], p[:, :, j], p[:, :, o] = s * half[i], s * u, v
                q = np.clip(p, r - half, half - r)
                n = p - q
                n /= np.linalg.norm(n, axis=-1, keepdims=True)
                p = q + r * n
                f = 1 - (p / half) ** 2
                swell = sum(
                    n[..., a] ** 2
                    * (crown if a == 1 else crown * 0.55)
                    * np.maximum(f[..., (a + 1) % 3] * f[..., (a + 2) % 3], 0) ** 0.6
                    for a in range(3)
                )
                x, y, z = p[..., 0], p[..., 1], p[..., 2]
                pucker = 0.0028 * np.sin(
                    9 * x + phase[0] + 1.6 * np.sin(13 * z + 7 * y + phase[1])
                ) * np.cos(11 * z + 5 * y + phase[2]) + 0.0016 * np.sin(
                    31 * x + phase[3] + 2 * np.sin(8 * z + phase[4])
                ) * np.sin(27 * (z + y) + phase[5])
                # Seams pull the cover in toward every welt.
                tuck = 1 - np.exp(-np.minimum(f[..., j], f[..., o]) * 9)
                p = p + n * (swell + pucker * tuck)[..., None]
                a, b = np.gradient(p, axis=(0, 1))
                shade = np.cross(b, a)
                shade /= np.linalg.norm(shade, axis=-1, keepdims=True)
                for edge in (0, -1):
                    shade[edge], shade[:, edge] = n[edge], n[:, edge]
                self.patch(m, p, shade, np.stack([s * u, v], axis=-1))
        lift = half[1] - r + r * 0.707
        turn = np.linspace(0, pi / 2, 7)
        loop = [
            [
                sx * (half[0] - r)
                + sx * r * 0.707 * (np.cos(t) if sx * sz > 0 else np.sin(t)),
                0,
                sz * (half[2] - r)
                + sz * r * 0.707 * (np.sin(t) if sx * sz > 0 else np.cos(t)),
            ]
            for sx, sz in [(1, 1), (-1, 1), (-1, -1), (1, -1)]
            for t in turn
        ]
        for y in (-lift, lift):
            self.tube(m, V(loop + loop[:1]) + [0, y, 0], welt, 6)

    def cushion_at(self, m, x, y, z, w, h, d, r=0.045, crown=0.014, seed=0):
        with self.frame(x, y, z):
            self.cushion(m, w, h, d, r, crown, seed)


    # ---------- light ----------

    def shaded(self, m):
        """Whether a finish shows baked light. Glass, lamps, screens and mirrors do not."""
        glazing = self.look(m).get("name") in ("glazing", "mirror")
        return m not in CLEAR and m != "mirror" and self.materials[m][5] >= 1 and not self.materials[m][6] and not glazing

    def passes(self, m):
        """Whether daylight comes through a finish. Nobody sees through obscured glass, but the light does."""
        return m in CLEAR or self.look(m).get("name") == "frosted"

    def lit(self, group):
        """Whether a node carries baked light: all but cloth that is drawn along a rail."""
        return not group.startswith("Curtain")

    def patches(self):
        """What ``roomlight.lightmap`` asks for: patches, which are lit, and which are walls and floors."""
        from ..roomlight import Patch

        found, lit, structure = [], [], []
        for group, m, piece, _ in self.walk():
            if self.lit(group) and not self.passes(m):
                moving = group.startswith("Part")
                found.append(Patch(piece, group, m, moving=moving))
                lit.append(self.shaded(m))
                shell = m in self.floors or self.look(m).get("name") in STRUCTURE or not piece.owner
                structure.append(shell and not moving and found[-1].flat)
        return found, lit, structure

    def tones(self, folder=None):
        """Mean diffuse reflectance of each finish, which drives the colour of bounced light.

        ``folder`` holds the drawn maps. A map that is not there counts as white."""
        from PIL import Image

        tone, means = {}, {}
        for m, (c, _, metal, t, _, _, glow) in self.materials.items():
            c = V(c)
            if t and folder and (folder / (t + ".jpg")).exists():
                if t not in means:
                    with Image.open(folder / (t + ".jpg")) as im:
                        means[t] = ((V(im.convert("RGB").resize((64, 64))) / 255.0).reshape(-1, 3).mean(0) ** 2.2)
                c = c * means[t]
            tone[m] = np.clip(c * (0 if glow else 1 - 0.6 * metal), 0, 0.9)
        return tone

    # ---------- what was drawn ----------

    def walk(self):
        """Every piece with its node, its finish and its triangles in the final file."""
        for group, mats in self.parts.items():
            for m, pieces in mats.items():
                first = 0
                for piece in pieces:
                    count = len(piece[3]) // 3
                    yield group, m, piece, dict(finish=m, first=first, count=count)
                    first += count

    def bodies(self):
        """Everything open at the top and everything that can be picked up, as ``solids.check`` takes it.

        Yields the body, with its ``node`` and the ``spans`` of its triangles in the file, and its pieces."""
        at, found = {}, {}
        for group, _, piece, span in self.walk():
            span["role"] = getattr(piece, "role", "skin")
            at[id(piece)] = span
            body = getattr(piece, "body", None)
            if body is None or (body["kind"] == "solid" and group not in self.props):
                continue
            known, pieces = found.setdefault(id(body), (dict(dict(label=self.props.get(group)), **body, node=group + "0", spans=[]), []))
            known["spans"].append(span)
            pieces.append(piece)
        yield from found.values()
        for basin in self.receptacles:
            pieces = basin["pieces"]
            if not pieces or len({g for g, _, _ in pieces}) > 1:
                raise ValueError(f"{basin['label']}: expected solids in one node")
            entry = {k: v for k, v in basin.items() if k not in ("pieces", "open")}
            entry.update(node=pieces[0][0] + "0", spans=[at[id(piece)] for _, _, piece in pieces])
            yield entry, [piece for _, _, piece in pieces]

    def owners(self):
        """Spans of triangles by owner and by the features that ``feature`` marked. "" is the rest."""
        found = {}
        for group, m, piece, span in self.walk():
            owner = getattr(piece, "owner", None)
            if not owner:
                continue
            kept = found.setdefault(owner, {}).setdefault(piece.part or "", [])
            last = kept[-1] if kept else None
            if last and last["node"] == group + "0" and last["finish"] == m and last["first"] + last["count"] == span["first"]:
                last["count"] += span["count"]
            else:
                kept.append(dict(node=group + "0", **span))
        return found

    def centre(self, owner, feature):
        """Middle of the bounds of one feature, straight from the geometry."""
        points = [piece[0] for _, _, piece, _ in self.walk() if piece.owner == owner and piece.part == feature]
        if not points:
            return None
        points = np.concatenate(points)
        return (points.min(0) + points.max(0)).astype(float) / 2

    # ---------- output ----------

    def write(self, path, light=None, tier="web", maps=None):
        """Write a GLB: a mesh for each node, a surface for each finish. Return its digest.

        ``light`` is what ``roomlight.lightmap`` made of ``patches()``. Its places go into the second UV
        set. ``maps`` is a folder with the pictures of the finishes, which then go into the file."""
        out = gltf.Writer()

        @lru_cache(None)
        def material(m):
            c, rough, metal, t, _, opacity, glow = self.materials[m]
            looks = dict(baseColorFactor=list(c) + [opacity], metallicFactor=metal, roughnessFactor=rough)
            o = dict(name=m, pbrMetallicRoughness=looks)
            kind = self.look(m).get("name")
            if kind:
                o["extras"] = {"class": kind}
            if opacity < 1:
                o.update(alphaMode="BLEND", doubleSided=True)
            if glow:
                o.update(emissiveFactor=[min(1, glow * v) for v in c])
            if t and maps and (maps / (t + ".jpg")).exists():
                colour = dict(index=out.picture(maps / (t + ".jpg")))
                looks["baseColorTexture"] = colour
                if glow:
                    o["emissiveTexture"] = colour
                if (maps / (t + "N.jpg")).exists():
                    o["normalTexture"] = dict(index=out.picture(maps / (t + "N.jpg")))
                if (maps / (t + "ORM.jpg")).exists():
                    packed = dict(index=out.picture(maps / (t + "ORM.jpg")))
                    looks["metallicRoughnessTexture"] = o["occlusionTexture"] = packed
            return out.material(o)

        for name, mats in self.parts.items():
            prims = []
            for m, pieces in mats.items():
                p, n, u, i = zip(*pieces)
                offsets = np.cumsum([0] + list(map(len, p)))
                attributes = dict(POSITION=np.concatenate(p), NORMAL=np.concatenate(n), TEXCOORD_0=np.concatenate(u))
                if light and self.lit(name) and self.shaded(m):
                    attributes["TEXCOORD_1"] = np.concatenate([light.uv(tier, q) for q in pieces])
                index = np.concatenate([a + b for a, b in zip(i, offsets)]).astype("I")
                prims.append(out.primitive(material(m), index, attributes))
            out.mesh(name, prims, self.copies.get(name, [[0, 0, 0]]))
        return out.save(path)
