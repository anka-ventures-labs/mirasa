"""One unit under construction: metre-space patches batched by assembly and finish.

A ``Scene`` holds everything a build needs, so two units never share state. Kit builders
receive it as ``s`` and draw in the current local frame: metres, Y up, fronts on +Z.
Facing a front, local +X is on the right.
"""

import json
from collections import defaultdict
from contextlib import contextmanager
from functools import lru_cache
from hashlib import sha256
from math import cos, pi, sin

import numpy as np

from foundation import mesh as solid_mesh
from foundation.mesh import MIN_WALL, Piece, fan_faces, grid_faces, norm

from . import gltf

V = np.array
INTERIOR = "Apartment"
# Floor finishes darken near furniture in an unbaked preview.
CLEAR = ("glass", "sheer")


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


def interior(name):
    # The unit's fixed surfaces, whole or as the room batches of kit/batch.py.
    return name.split("_")[0] == INTERIOR


def lit(name):
    # Assemblies that carry baked irradiance: the unit, its landing and moving parts.
    return interior(name) or name == "Landing" or name.startswith("Part")


def role_of(group):
    if group.startswith("Part"):
        return "part"
    if group.startswith("Curtain"):
        return "curtain"
    if interior(group):
        return "interior"
    return {"Landing": "landing"}.get(group, "exterior")


class Scene:
    def __init__(self):
        self.T, self.origin, self.group = np.eye(3), np.zeros(3), INTERIOR
        self.owner, self.part = None, None
        self.parts = defaultdict(lambda: defaultdict(list))
        self.copies = {}
        # The room batch that each loose fixture's own batch came from (nav/loose.py).
        self.batches = {}
        self.materials = {}
        self.classes = {}
        # Names of the movable props by node, for the verification map only.
        self.props = {}
        self.receptacles = []
        self.spec = dict(rooms=[], colliders=[], spots=[], views=[], mirrors=[])
        # What brings the light to the player: "atlas" (texels), "vertex" (the old carrier,
        # only for comparison) or None for an unlit preview.
        self.carrier = None
        self.light, self.atlas = {}, None
        # Fixed closed boxes, faces proven to be inside others, and faces nobody can see.
        self.blocks, self.buried, self.unseen = [], [], set()
        self.finish = {}
        self.floors = set()
        # Where each placed fixture put its own local frame, for the props it carries.
        self.placed = {}

    # ---------- finishes ----------

    def paint(self, finishes, classes):
        self.materials.update(finishes)
        self.classes.update(classes)

    def resolve(self, m):
        """The palette role that a finish slot stands for in the current placement."""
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
        """Mark a handed feature, so the gate can find its exported vertices."""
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
        # A lit strip with no realtime light of its own: the bake stores its direct pool.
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
        """Put one closed body from foundation.mesh into the current frame."""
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
        # Only the vertex carrier needs vertices for light. Texels hold their own.
        fine = self.carrier == "vertex" and lit(self.group) and m not in CLEAR
        self._block(m, x, y, z, w, h, d, min(r, 0.49 * min(w, h, d)))
        for i, (p, n, uv) in enumerate(rounded(w, h, d, r, k)):
            # The first two planes face X and map U to height: right for the grain of a
            # standing board, but it would stand tile banding on end.
            turn = (i >= 2 and upright) or (i < 2 and look.get("uv") == "tile")
            if fine:
                p, n, uv = self._refine(p, n, uv, look.get("cell", 0.15))
            self._patch(m, p + [x, y, z], n, uv[:, :, ::-1] if turn else uv, body)

    def _block(self, m, x, y, z, w, h, d, r):
        """Remember a fixed opaque box, as proof of what it hides. See ``settle``."""
        fixed = interior(self.group) or self.group == "Landing"
        turn = abs(self.T) / np.maximum(abs(self.T).max(0), 1e-12)
        if not fixed or self.materials[m][5] < 1 or m in CLEAR or (np.sort(turn, 0)[:2] > 1e-9).any():
            return
        centre = self.T @ [x, y, z] + self.origin
        # A rounded box still holds three plain ones, each full length along one axis.
        for keep in range(3) if r else (None,):
            half = V([w, h, d]) / 2 - [0 if keep in (None, k) else r for k in range(3)]
            half = abs(self.T) @ half
            self.blocks.append((centre - half, centre + half, self.owner))

    @staticmethod
    def _refine(p, n, uv, cell):
        # Walls carry the visible light gradients; joinery and cloth can be coarser.
        for axis in (0, 1):
            line = p[:, 0] if axis == 0 else p[0]
            steps = np.linalg.norm(np.diff(line, axis=0), axis=1)
            if steps.max() < cell * 1.5:
                continue
            vals = np.r_[
                np.concatenate(
                    [
                        np.linspace(
                            i, i + 1, max(1, int(np.ceil(d / cell))), endpoint=False
                        )
                        for i, d in enumerate(steps)
                    ]
                ),
                len(steps),
            ]

            def interp(a):
                b = np.swapaxes(a, 0, axis)
                k = np.minimum(vals.astype(int), len(b) - 2)
                return np.swapaxes(
                    b[k] + (b[k + 1] - b[k]) * (vals - k)[:, None, None], 0, axis
                )

            p, n, uv = interp(p), interp(n), interp(uv)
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

    def settle(self, rects, loose=()):
        """Set aside faces that provably never show. They still stop and return light.

        A face inside another fixed solid leaves the export. One that only turns its back on
        every viewpoint stays, because it throws shadows, but gets no texels of its own."""
        from foundation.habitat.pack import Hidden

        top = self.spec["ceiling_height"]
        eyes = [((r["min"][0], r["floor_y"], r["min"][1]), (r["max"][0], top, r["max"][1])) for r in rects]
        for rail in self.spec.get("rails", []):
            # The visitor may lean out over a rail.
            at, out, half = V(rail["at"]), V(rail["outward"]), rail["width"] / 2
            ends = [at + V(out[::-1]) * half * k + out * far for k in (-1, 1) for far in (0, 0.3)]
            low, high = np.min(ends, 0), np.max(ends, 0)
            eyes.append(((low[0], 0, low[1]), (high[0], top, high[1])))
        proof = Hidden(self.blocks, eyes, loose)
        joint = {id(piece) for basin in self.receptacles for _, _, piece in basin["pieces"]}
        for group, mats in self.parts.items():
            if not (interior(group) or group == "Landing"):
                continue
            for m, pieces in mats.items():
                kept = []
                for piece in pieces:
                    body = getattr(piece, "body", None)
                    # Vessels, basins and handed features are checked whole.
                    whole = piece.part or id(piece) in joint or (body and body["kind"] != "solid")
                    p, n = piece[0].astype("f8"), piece[1].astype("f8")
                    if not whole and proof.buried(p, n, piece.owner):
                        self.buried.append((group, m, piece))
                        continue
                    if proof.behind(p, n):
                        self.unseen.add(id(piece))
                    kept.append(piece)
                mats[m] = kept
        for group, mats in list(self.parts.items()):
            for m in [m for m, pieces in mats.items() if not pieces]:
                del mats[m]

    def lightmap(self, cache, draft=False, **options):
        """Texel light for every baked assembly."""
        from foundation.habitat import bake, pack

        patches, lit_, structure = [], [], []
        def take(group, m, piece, seen):
            patches.append(pack.Patch(piece, group, m, moving=group.startswith("Part")))
            lit_.append(seen and self.shaded(m) and id(piece) not in self.unseen)
            shell = m in self.floors or self.look(m).get("name") in pack.STRUCTURE or not piece.owner
            structure.append(shell and not group.startswith("Part") and patches[-1].flat)

        for group, mats in self.parts.items():
            for m, pieces in mats.items():
                if lit(group) and not self.passes(m):
                    for piece in pieces:
                        take(group, m, piece, True)
        for group, m, piece in self.buried:
            if not self.passes(m):
                take(group, m, piece, False)
        spec = self.spec
        atlas, checks = bake.lightmap(
            patches, lit_, structure, self.tones(cache), spec["spots"], spec.get("strips", []), draft, **options
        )
        bake.colour(atlas, checks[0], checks[1], patches, self.tones(cache), spec.get("strips", []))
        for tier, (values, _, starts, _) in checks[0].items():
            atlas.pages[tier] = pack.repaint(atlas.charts, values, starts, tier, atlas.tiers[tier], atlas.plan["pages"])
        return atlas, checks

    # ---------- output ----------

    def walk(self):
        """Every piece with its assembly, finish and triangle span in the final file."""
        for group, mats in self.parts.items():
            for m, pieces in mats.items():
                first = 0
                for piece in pieces:
                    count = len(piece[3]) // 3
                    yield group, m, piece, dict(finish=m, first=first, count=count)
                    first += count

    def solids(self, digest):
        """The private triangle map that foundation/verify.py checks. Never exported."""
        at, bodies = {}, {}
        for group, _, piece, span in self.walk():
            span["role"] = getattr(piece, "role", "skin")
            at[id(piece)] = span
            body = getattr(piece, "body", None)
            if body is None or (body["kind"] == "solid" and group not in self.props):
                continue
            known = bodies.setdefault(
                id(body),
                dict(
                    dict(label=self.props.get(group)),
                    **body,
                    node=group + "0",
                    spans=[],
                ),
            )
            known["spans"].append(span)
        listed = list(bodies.values())
        for basin in self.receptacles:
            pieces = basin["pieces"]
            if not pieces or len({g for g, _, _ in pieces}) > 1:
                raise ValueError(f"{basin['label']}: expected solids in one assembly")
            entry = {k: v for k, v in basin.items() if k not in ("pieces", "open")}
            spans = [at[id(piece)] for _, _, piece in pieces]
            listed.append(dict(entry, node=pieces[0][0] + "0", spans=spans))
        for i, body in enumerate(listed):
            body["id"] = i
        return dict(schema="mirasa.solids/1", glb_sha256=digest, bodies=listed)

    def semantics(self, digest):
        """Triangle spans by owner and handed feature. Private, like the solids map."""
        owners = {}
        for group, m, piece, span in self.walk():
            owner = getattr(piece, "owner", None)
            if not owner:
                continue
            kept = owners.setdefault(owner, {}).setdefault(piece.part or "", [])
            last = kept[-1] if kept else None
            if (
                last
                and last["node"] == group + "0"
                and last["finish"] == m
                and last["first"] + last["count"] == span["first"]
            ):
                last["count"] += span["count"]
            else:
                kept.append(dict(node=group + "0", **span))
        return dict(schema="mirasa.semantics/1", glb_sha256=digest, owners=owners)

    def charts(self, digest):
        """The private lightmap plan that foundation/kit/light.py checks. Never exported."""
        from foundation.habitat import pack

        at = {id(piece): (group + "0", span) for group, _, piece, span in self.walk()}
        listed, unseen = [], []
        for c in self.atlas.charts:
            node, span = at[id(c.patch.piece)]
            listed.append(
                dict(
                    node=node, **span, page=c.page, structure=c.structure, flat=c.patch.flat,
                    metres=[round(float(v), 5) for v in c.patch.size],
                    rects={t: [*c.rect[t], *c.samples(t)] for t in self.atlas.tiers},
                )
            )  # fmt: skip
        for key, (node, span) in at.items():
            if key in self.unseen:
                unseen.append(dict(node=node, **span))
        seams = [
            [i, side, [round(float(v), 6) for v in k], j, other, [round(float(v), 6) for v in l]]
            for i, side, k, j, other, l in pack.seams(self.atlas.charts)
        ]
        return dict(schema="mirasa.charts/1", glb_sha256=digest, charts=listed, unseen=unseen, seams=seams)

    def centre(self, owner, feature):
        """Middle of the bounds of one feature, straight from the geometry."""
        points = [
            piece[0]
            for _, _, piece, _ in self.walk()
            if piece.owner == owner and piece.part == feature
        ]
        if not points:
            return None
        points = np.concatenate(points)
        return (points.min(0) + points.max(0)).astype(float) / 2

    def groups(self):
        listed = {
            name: dict(role=role_of(name), nodes=len(self.copies.get(name, [0])))
            for name in self.parts
        }
        for name, room in self.batches.items():
            if name in listed:
                listed[name]["batch"] = room
        return listed

    def finishes_used(self):
        """What the runtime needs to know about each exported finish."""
        used = dict.fromkeys(m for mats in self.parts.values() for m in mats)
        listed = {m: {"class": self.look(m).get("name", m)} for m in used}
        for m in used:
            family = self.look(m).get("family")
            if family:
                listed[m]["family"] = family
            if self.materials[m][3]:
                listed[m]["map"] = self.materials[m][3]
            if self.materials[m][6]:
                # It gives light and shows none, so the lightmap has no place for it.
                listed[m]["glow"] = True
        return listed

    def tones(self, cache):
        """Mean diffuse reflectance per finish, which drives the colour of bounced light."""
        from PIL import Image

        tone, means = {}, {}
        for m, (c, _, metal, t, _, _, glow) in self.materials.items():
            c = V(c)
            if t and (cache / (t + ".jpg")).exists():
                if t not in means:
                    with Image.open(cache / (t + ".jpg")) as im:
                        means[t] = (
                            (V(im.convert("RGB").resize((64, 64))) / 255.0)
                            .reshape(-1, 3)
                            .mean(0)
                            ** 2.2
                        )
                c = c * means[t]
            tone[m] = np.clip(c * (0 if glow else 1 - 0.6 * metal), 0, 0.9)
        return tone

    def radiosity(self, cache):
        """Per-vertex light for every baked assembly."""
        from foundation.habitat.bake import RAYS, daylight

        spec = self.spec
        rays = spec.get("_rays") or RAYS
        return daylight(
            self.parts, self.tones(cache), spec["spots"], spec.get("strips", []), rays
        )

    def heroes(self, count=3):
        """The maps that cover most of the floors and joinery. They keep more detail."""
        area = self.covered(("emulsion", "film"))
        return sorted(area, key=area.get, reverse=True)[:count]

    def covered(self, but=()):
        """Square metres that each map covers indoors, without the finishes of some kinds."""
        area = defaultdict(float)
        for group, mats in self.parts.items():
            for m, pieces in mats.items():
                t = self.materials[m][3]
                if not t or not lit(group) or self.look(m).get("name") in but:
                    continue
                for piece in pieces:
                    a, b, c = (piece[0][piece[3][k::3]] for k in range(3))
                    area[t] += float(np.linalg.norm(np.cross(b - a, c - a), axis=1).sum()) / 2
        return area

    def preview(self, m, pieces):
        """Vertex shade for a build without a bake, or None."""
        if m in self.floors:
            points = np.concatenate([q[0] for q in pieces])
            ao = np.ones(len(points))
            for obj in self.spec["colliders"]:
                a, _, c = obj["at"]
                w, _, d = obj["size"]
                distance = np.hypot(
                    np.maximum(abs(points[:, 0] - a) - 0.4 * w, 0),
                    np.maximum(abs(points[:, 2] - c) - 0.4 * d, 0),
                )
                ao = np.minimum(ao, 1 - 0.47 * np.exp(-distance * 7))
            ao[abs(points[:, 1]) > 0.04] = 1
            return ao
        if any(getattr(q, "cavity", None) is not None for q in pieces):
            # An unbaked preview has no occlusion, so vessels carry their own.
            return np.concatenate(
                [
                    np.ones(len(q[0]))
                    if getattr(q, "cavity", None) is None
                    else q.cavity
                    for q in pieces
                ]
            )
        return None

    def write(self, path, cache, tier="native"):
        """Write the GLB and return its digest. Tiers differ in their atlas places only."""
        out = gltf.Writer()
        if self.carrier == "vertex" and not self.light:
            self.light = self.radiosity(cache)
        baked, atlas = self.light, self.atlas

        @lru_cache(None)
        def material(m):
            c, r, b, t, _, a, e = self.materials[m]
            p = dict(baseColorFactor=list(c) + [a], metallicFactor=b, roughnessFactor=r)
            o = dict(name=m, pbrMetallicRoughness=p)
            kind = self.look(m).get("name")
            if kind:
                o["extras"] = {"class": kind}
            # Geometry only. The player binds maps by material name from its own project,
            # where each device gets them in a format it can sample (frame.materials).
            if a < 1:
                o.update(alphaMode="BLEND", doubleSided=True)
            if e:
                o.update(emissiveFactor=[e * v for v in c])
            return out.material(o)

        for name, mats in self.parts.items():
            prims = []
            for m, pieces in mats.items():
                p, n, u, i = zip(*pieces)
                offsets = np.cumsum([0] + list(map(len, p)))
                attributes = dict(
                    POSITION=np.concatenate(p),
                    NORMAL=np.concatenate(n),
                    TEXCOORD_0=np.concatenate(u),
                )
                light = baked.get(name, {}).get(m)
                if atlas and lit(name) and self.shaded(m):
                    # Where each vertex finds its light on the page, at full precision.
                    attributes["TEXCOORD_1"] = np.concatenate([atlas.uv(tier, q) for q in pieces])
                elif light is not None:
                    # UV2 holds sky and lamp radiosity at full precision. COLOR_0 carries
                    # the bounce tint, dimmed by a display shade for viewers without the
                    # shader, and in alpha the root of the direct pools (up to 4).
                    shade = np.clip(
                        0.2 + np.sqrt(light[:, 3] + 0.5 * light[:, 4]), 0.2, 1
                    )
                    attributes["COLOR_0"] = np.c_[
                        light[:, :3] * shade[:, None],
                        np.sqrt(np.clip(light[:, 5], 0, 4) / 4),
                    ].astype("f")
                    attributes["TEXCOORD_1"] = np.ascontiguousarray(light[:, 3:5])
                else:
                    shade = self.preview(m, pieces)
                    if shade is not None:
                        attributes["COLOR_0"] = np.repeat(
                            shade[:, None], 3, axis=1
                        ).astype("f")
                index = np.concatenate([a + b for a, b in zip(i, offsets)]).astype("I")
                prims.append(out.primitive(material(m), index, attributes))
            out.mesh(name, prims, self.copies.get(name, [[0, 0, 0]]))
        return out.save(path)

    def export(self, web, cache, name="unit.glb"):
        """Write the scene, its public frame and the private maps beside ``web``."""
        return self.describe(web, self.write(web / name, cache))

    def describe(self, web, digest):
        """Write the public frame and the private maps of a scene that is already saved."""
        frame = {k: v for k, v in self.spec.items() if not k.startswith("_")}
        (web / "unit_frame.json").write_text(
            json.dumps(frame, indent=1, ensure_ascii=False)
        )
        for kind in ("solids", "semantics"):
            (web.parent / (kind + ".json")).write_text(
                json.dumps(getattr(self, kind)(digest), separators=(",", ":"))
            )
        return digest


def digest(path):
    return sha256(path.read_bytes()).hexdigest()
