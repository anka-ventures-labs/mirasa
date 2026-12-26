"""One home under construction: Atum World's Scene, and what this engine's bake, export and checks need of it.

How things are drawn is in foundation/atum/interior/scene.py. Here is what nobody else has: proofs of
what never shows, the light page, the maps beside the export, and light in vertices for comparison.
"""

import json
from collections import defaultdict
from functools import lru_cache
from hashlib import sha256

import numpy as np

from foundation.atum.interior import scene as shared
from foundation.atum.interior.gltf import Writer
from foundation.atum.interior.scene import CLEAR

V = np.array
INTERIOR = "Apartment"


def interior(name):
    # The unit's fixed surfaces, whole or as the room batches of atum/interior/batch.py.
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


class Scene(shared.Scene):
    INTERIOR = INTERIOR

    def __init__(self):
        super().__init__()
        # The room batch that each loose fixture's own batch came from (nav/loose.py).
        self.batches = {}
        # What brings the light to the player: "atlas" (texels), "vertex" (the old carrier,
        # only for comparison) or None for an unlit preview.
        self.carrier = None
        self.light, self.atlas = {}, None
        # Fixed closed boxes, faces proven to be inside others, and faces nobody can see.
        self.blocks, self.buried, self.unseen = [], [], set()

    @property
    def floor_grid(self):
        # Only light that lives in vertices needs corners on a flat floor.
        return 0 if self.carrier == "atlas" else 13

    def lit(self, group):
        return lit(group)

    # ---------- boxes ----------

    def boxed(self, m, x, y, z, w, h, d, r):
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

    def refine(self, m, p, n, uv):
        # Only the vertex carrier needs vertices for light. Texels hold their own.
        if self.carrier == "vertex" and lit(self.group) and m not in CLEAR:
            return self._refine(p, n, uv, self.look(m).get("cell", 0.15))
        return p, n, uv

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

    # ---------- light ----------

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
        strips = [dict(item, hue=item["color"]) if "color" in item else item for item in spec.get("strips", [])]
        atlas, checks = bake.lightmap(
            patches, lit_, structure, self.tones(cache), spec["spots"], strips, draft, knee=pack.KNEE, **options
        )
        return atlas, checks

    # ---------- output ----------

    def solids(self, digest):
        """The private triangle map that foundation/verify.py checks. Never exported."""
        listed = [body for body, _ in self.bodies()]
        for i, body in enumerate(listed):
            body["id"] = i
        return dict(schema="mirasa.solids/1", glb_sha256=digest, bodies=listed)

    def semantics(self, digest):
        """Triangle spans by owner and handed feature. Private, like the solids map."""
        return dict(schema="mirasa.semantics/1", glb_sha256=digest, owners=self.owners())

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

    def feature_centres(self):
        """{(owner, feature): middle of bounds} in one pass, where ``centre`` walks the scene for each."""
        boxes = {}
        for _, _, piece, _ in self.walk():
            if piece.owner and piece.part:
                key = (piece.owner, piece.part)
                low, high = piece[0].min(0), piece[0].max(0)
                if key in boxes:
                    boxes[key] = np.minimum(boxes[key][0], low), np.maximum(boxes[key][1], high)
                else:
                    boxes[key] = low, high
        return {k: (lo + hi).astype(float) / 2 for k, (lo, hi) in boxes.items()}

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
        out = Writer("Mirasa")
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
