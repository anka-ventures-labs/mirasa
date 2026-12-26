"""Gates on the lightmaps of a build: L1 to L7, and its cost, G4.

    L1  every lit triangle that can be seen lies in one chart, and no two charts overlap
    L2  texels per metre on walls, floors and ceilings
    L3  a filled gutter around every chart
    L4  no dark wedge along a chart's edge that nearby things do not explain
    L5  both sides of a seam show the same light, no read crosses into another chart, and the
        eight bits are fine enough for a smooth ceiling
    L6  the lamps still light a room at night, and four periods look different, in a browser
    L7  no vertex light beside the lightmap, and the player decodes it as it was baked
    G4  bake time and peak memory

Everything is read back from the exported scenes and images. ``charts.json`` is the
compiler's private list of which triangles belong to which chart. ``light-check.json``
comes from light_check.mjs and ``light-shader.json`` from light_check.gd.
"""

import json
from hashlib import sha256
from pathlib import Path

import numpy as np
from PIL import Image

GATES = [f"L{i}" for i in range(1, 8)]
DENSITY = {"web": 40.0, "native": 90.0}
GUTTER = {"web": 2, "native": 4}
ATLAS = {"web": 2048, "native": 4096}
PROJECT = {"web": "light/web/unit.glb", "native": "web/unit.glb"}
RENDERERS = ("forward_plus", "gl_compatibility")
# L4: darker than this share of the light within 30 cm on the same plane is suspicious.
DARK, AROUND, EDGE = 0.55, 0.30, 0.15
WEDGE = 0.001  # square metres
# A dark edge must keep this share of what arrives there by the exported pages.
SHADE = 0.6
# A slot: more of the view than a room corner blocks (3/4 at its very point) ends this near.
SLOT = (0.7, 0.25)
# L5: allowed step across a seam, and the light under which eight bits cannot say.
STEP, BLACK = 0.03, 0.01
# Two sides that share less than one native texel, in metres, only touch at a corner.
TOUCH = 0.011
# One code of the image against the light on an ordinary wall. Coarser, and a smooth ceiling
# shows as patches: a glaring texel beside a lamp has taken the whole range for itself.
CODE = 0.08
NIGHT = 20.0
# How much of the picture must change its tone from one hour to the next. A deep corner far
# from its window reaches 0.09 between morning and noon, a player that ignores the hour 0.
PERIOD = 0.05
# L7: a room in Compatibility against the same view in Forward+. Brightness as a ratio, warmth
# as the ratio of red to blue. The middle view, and any single one.
# A lit room reflects off the screen, so two pictures that are both nearly black look the same.
ALIKE = dict(light=(1.12, 1.4), warmth=(1.12, 1.3))
GLARE = 0.004
BAKE_SECONDS, DRAFT_SECONDS, PEAK_MB = 900, 60, 3000


class Pages:
    """The images of one tier, decoded as the player does it."""

    def __init__(self, build, tier, spec):
        self.size, self.light, self.tint = spec["size"], [], []
        self.scales = np.array(spec["scales"], "f8")
        folder = build / "light" / tier
        for k in range(len(self.scales)):
            with Image.open(folder / f"light{k}.png") as im:
                self.light.append(np.asarray(im))
            with Image.open(folder / f"tint{k}.png") as im:
                self.tint.append(np.asarray(im))

    def chart(self, page, x, y, w, h):
        """(sky, lamp, pool, near) of a rectangle of texels."""
        a = self.light[page][y : y + h, x : x + w].astype("f8") / 255
        return np.concatenate([a[..., :3] ** 2 * self.scales[page], a[..., 3:]], -1)

    def read(self, page, at):
        """The same and the tint at positions in texels, filtered like the sampler."""
        from foundation.habitat.pack import sample

        a = sample(self.light[page], at / self.size).astype("f8") / 255
        tint = sample(self.tint[page], at / self.size) / 255
        return np.c_[a[:, :3] ** 2 * self.scales[page], a[:, 3], tint]


class Space:
    """The fixed scene as something to look through, from the exported triangles alone."""

    def __init__(self, nodes, frame):
        from embreex.mesh_construction import TriangleMesh
        from embreex.rtcore_scene import EmbreeScene

        faces = []
        # What daylight comes through, as in the bake.
        self.panes = {"glass", "sheer", *(m for m, known in frame["materials"].items() if known.get("class") == "frosted")}
        for name, prims in nodes.items():
            if name.startswith(("Apartment", "Landing")):
                faces += [q["p"][q["i"]] for m, q in prims.items() if m not in self.panes]
        self.strips = frame.get("strips", [])
        self.scene = EmbreeScene()
        self.mesh = TriangleMesh(self.scene, np.concatenate(faces).astype("f4"))
        top = frame["ceiling_height"]
        spots = np.array([
            [r["min"][0] + (r["max"][0] - r["min"][0]) * u, r["floor_y"] + (top - r["floor_y"]) * v,
             r["min"][1] + (r["max"][1] - r["min"][1]) * w]
            for r in frame["rooms"] for u in (0.1, 0.5, 0.9) for v in (0.1, 0.55, 0.9) for w in (0.1, 0.5, 0.9)
        ], "f4")  # fmt: skip
        # Only where a person can be: in sight of a listed view, or of such a place. The
        # inside of a wardrobe is no viewpoint.
        reached, waiting = [], [np.array(v[1], "f4") for v in frame["views"]]
        while waiting:
            eye = waiting.pop()
            reached.append(eye)
            if len(spots):
                there = self.clear(np.broadcast_to(eye, spots.shape), spots)
                waiting += list(spots[there])
                spots = spots[~there]
        self.eyes = np.array(reached)

    def light_up(self, build, nodes, frame, pages, doc=None):
        """Give every triangle its place on the lightmap and its mean colour."""
        if doc is None:
            raw = (build / "web/unit.glb").read_bytes()
            doc = json.loads(raw[20 : 20 + int.from_bytes(raw[12:16], "little")])
        paint, means = {}, {}
        for m in doc["materials"]:
            p = m["pbrMetallicRoughness"]
            tone = np.array(p["baseColorFactor"][:3]) * (1 - 0.6 * p["metallicFactor"])
            name = frame["materials"].get(m["name"], {}).get("map")
            path = build / "tex" / f"{name}.jpg"
            if name and path.is_file():
                if name not in means:
                    with Image.open(path) as im:
                        small = np.asarray(im.convert("RGB").resize((64, 64)), "f8") / 255
                    means[name] = small.reshape(-1, 3).mean(0) ** 2.2
                tone = tone * means[name]
            paint[m["name"]] = np.clip(tone, 0, 0.9)
        uv, albedo, page = [], [], []
        for name, prims in nodes.items():
            if name.startswith(("Apartment", "Landing")):
                at = frame["lightmap"]["pages"].get(name.rstrip("0123456789"), 0)
                for m, q in prims.items():
                    if m in self.panes:
                        continue
                    lit = q["light"] is not None
                    uv.append(q["light"][q["i"]] if lit else np.zeros((len(q["i"]), 3, 2)))
                    # Lamps, screens and mirrors send nothing back here. That only makes
                    # the reference darker, never the texel look worse.
                    albedo.append(np.broadcast_to(paint[m] if lit else 0, (len(q["i"]), 3)))
                    page.append(np.full(len(q["i"]), at))
        self.uv, self.albedo, self.page = (np.concatenate(v) for v in (uv, albedo, page))
        self.pages = pages

    def gather(self, p, n, rays=512):
        """Sky and lamp light that arrives at some points, by what the exported pages show.

        One more bounce from the finished images: a texel that disagrees with everything it
        faces was made wrong. No offset, filter or fill of the baker is involved."""
        from foundation.habitat.bake import sky

        k = np.arange(rays) + 0.5
        r, turn = np.sqrt(k / rays), k * np.pi * (3 - 5**0.5)
        u = unit(np.cross(n, np.eye(3)[abs(n).argmin()]))
        d = (np.cos(turn) * r)[:, None] * u + (np.sin(turn) * r)[:, None] * np.cross(n, u)
        d = (d + np.sqrt(1 - r**2)[:, None] * n).astype("f4")
        start = np.repeat(np.asarray(p + n * 0.002, "f4"), rays, 0)
        way = np.tile(d, (len(p), 1))
        got = self.scene.run(np.ascontiguousarray(start), np.ascontiguousarray(way), output=1)
        hit = got["primID"].astype("i8")
        out = np.zeros((len(hit), 2, 3))
        miss = hit < 0
        self.slot = (~miss & (got["tfar"] < SLOT[1])).reshape(len(p), rays).mean(1) > SLOT[0]
        out[miss, 0] = sky(way[miss])
        k, a, b = hit[~miss], got["u"][~miss, None], got["v"][~miss, None]
        at = self.uv[k, 0] * (1 - a - b) + self.uv[k, 1] * a + self.uv[k, 2] * b
        seen = np.zeros((len(k), 7))
        for page in np.unique(self.page[k]):
            mine = self.page[k] == page
            seen[mine] = self.pages.read(page, at[mine] * self.pages.size)
        # As the player shows it: sky and lamps share the tint, a pool comes straight from its lamp.
        tint = seen[:, 4:]
        room = np.stack([tint * seen[:, :1], tint * seen[:, 1:2] + seen[:, 2:3]], 1)
        out[~miss] = room * self.albedo[k][:, None]
        # A page keeps the brightest channel of what arrives, and its colour apart from it.
        return out.reshape(len(p), rays, 2, 3).mean(1).max(-1) + np.c_[np.zeros(len(p)), self.strip(p, n)]

    def strip(self, p, n):
        """Direct light of the linear lamps, as foundation/habitat/bake.py defines them."""
        p = np.asarray(p) + n * 0.003
        out = np.zeros(len(p))
        for item in self.strips:
            a, b = np.array(item["from"], float), np.array(item["to"], float)
            for t in (np.arange(8) + 0.5) / 8:
                way = a + (b - a) * t - p
                far = np.linalg.norm(way, axis=1)
                way /= np.maximum(far, 1e-6)[:, None]
                got = np.maximum(way @ n, 0) * np.maximum(-(way @ np.array(item["facing"], float)), 0)
                got *= np.clip(1 - far / item["reach"], 0, 1) / np.maximum(far, 0.08) ** 2 * item["power"] / 8
                lit = np.flatnonzero(got > 0)
                if len(lit):
                    end = p[lit] + way[lit] * np.maximum(far[lit] - 0.03, 1e-3)[:, None]
                    got[lit] *= self.clear(p[lit], end)
                out += got
        return out

    def clear(self, a, b):
        """Whether nothing stands between each pair of points."""
        a, d = np.ascontiguousarray(a, "f4"), np.ascontiguousarray(b - a, "f4")
        # Up to a third of a millimetre before the end, which may lie on a surface.
        far = 1 - 0.0003 / np.maximum(np.linalg.norm(d, axis=1), 0.0006)
        got = self.scene.run(a, d, far.astype("f4"), query="OCCLUDED")
        return np.asarray(got) < 0

    def seen(self, p, n):
        """Whether any eye in any room, at any usual height, sees each point from its front."""
        p = p + n * 0.0008
        out = np.zeros(len(p), bool)
        for eye in self.eyes:
            left = np.flatnonzero(~out)
            left = left[((eye - p[left]) * n[left]).sum(1) > 0.02]
            if len(left):
                out[left] = self.clear(np.broadcast_to(eye, (len(left), 3)), p[left])
        return out


class Flat:
    """Where the texels of a flat chart are in the room."""

    def __init__(self, nodes, chart, tier, size):
        prim, tri = spans(nodes, chart)
        used = np.unique(tri)
        at = np.c_[prim["light"][used].astype("f8") * size, np.ones(len(used))]
        self.map = np.linalg.lstsq(at, prim["p"][used], rcond=None)[0]
        self.n = prim["n"][used[0]]

    def __call__(self, at):
        return np.c_[at, np.ones(len(at))] @ self.map


def spans(nodes, chart):
    prim = nodes[chart["node"]][chart["finish"]]
    tri = prim["i"][chart["first"] : chart["first"] + chart["count"]]
    return prim, tri


def l1(kept, nodes, tier, frame, problems, report):
    """Coverage, from the scene file's own triangles and UV2."""
    size = frame["lightmap"]["tiers"][tier]["size"]
    owned = {}
    for name, entries in (("charts", kept["charts"]), ("unseen", kept["unseen"])):
        for c in entries:
            key = c["node"], c["finish"]
            mask = owned.setdefault(key, np.zeros(len(nodes[c["node"]][c["finish"]]["i"]), "i4"))
            mask[c["first"] : c["first"] + c["count"]] += 1
    glowing = {"light", "film", "glass", "sheer", "mirror"}
    for name, prims in nodes.items():
        if not name.startswith(("Apartment", "Part", "Landing")):
            continue
        for finish, prim in prims.items():
            if prim["light"] is None:
                known = frame["materials"].get(finish, {})
                kind = known.get("class")
                if finish not in glowing and kind not in ("glazing", "mirror", *glowing) and not known.get("glow"):
                    problems.append(("L1", f"{tier}: {name} {finish} has no UV2"))
                continue
            mask = owned.get((name, finish))
            if mask is None or (mask != 1).any():
                problems.append(("L1", f"{tier}: {name} {finish} has triangles outside a single chart"))
    # The claim that nobody can see a face is checked again from the rooms themselves.
    top = frame["ceiling_height"]
    rooms = [(np.array([r["min"][0], r["floor_y"], r["min"][1]]), np.array([r["max"][0], top, r["max"][1]]))
             for r in frame["rooms"]]  # fmt: skip
    for c in kept["unseen"]:
        prim, tri = spans(nodes, c)
        n, p = prim["n"][tri[0, 0]], prim["p"][tri]
        if any(np.where(n > 0, high, low) @ n > (p @ n).max() + 1e-4 for low, high in rooms):
            problems.append(("L1", f"{c['node']} {c['finish']}: a face without texels can be seen"))
    pages = len(frame["lightmap"]["tiers"][tier]["scales"])
    used = np.zeros((pages, size, size), "u1")
    gutter = GUTTER[tier]
    worst = 0.0
    for c in kept["charts"]:
        x, y, w, h = c["rects"][tier]
        g = gutter
        block = used[c["page"], y - g : y + h + g, x - g : x + w + g]
        if x < g or y < g or block.shape != (h + 2 * g, w + 2 * g) or block.any():
            problems.append(("L3", f"{tier}: a chart of {c['node']} {c['finish']} has no gutter of its own"))
        block[...] = 1
        prim, tri = spans(nodes, c)
        at = prim["light"][np.unique(tri)].astype("f8") * size - 0.5 - [x, y]
        out = max(-at.min(), (at - [w - 1, h - 1]).max(), 0)
        worst = max(worst, float(out))
        if out > 0.01:
            problems.append(("L1", f"{tier}: {c['node']} {c['finish']} reads {out:.2f} texels outside its chart"))
    report[tier]["fill"] = round(float(used.mean()), 3)
    report[tier]["overshoot_texels"] = round(worst, 4)


def l2(kept, nodes, tier, frame, problems, report):
    """Texels per metre in the direction where a triangle has the fewest."""
    size = frame["lightmap"]["tiers"][tier]["size"]
    least, where = np.inf, None
    for c in kept["charts"]:
        if not c["structure"]:
            continue
        prim, tri = spans(nodes, c)
        p, uv = prim["p"][tri], prim["light"][tri].astype("f8") * size
        e1, e2 = p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]
        n = np.cross(e1, e2)
        area = np.linalg.norm(n, axis=1)
        big = area > 1e-8
        if not big.any():
            continue
        x = e1[big] / np.linalg.norm(e1[big], axis=1, keepdims=True)
        y = np.cross(n[big] / area[big, None], x)
        flat = np.stack([np.stack([(e * a).sum(1) for a in (x, y)], 1) for e in (e1[big], e2[big])], 1)
        there = np.stack([uv[big, 1] - uv[big, 0], uv[big, 2] - uv[big, 0]], 1)
        # Rows of J map metres to texels. Its least singular value is the poorest direction.
        poorest = np.linalg.svd(np.linalg.solve(flat, there), compute_uv=False)[:, -1].min()
        if poorest < least:
            least, where = float(poorest), c
    if where is None:
        problems.append(("L2", f"{tier}: no structural chart"))
        return
    report[tier]["density"] = dict(least=round(least, 1), node=where["node"], finish=where["finish"],
                                   metres=where["metres"])  # fmt: skip
    if least < DENSITY[tier]:
        problems.append(("L2", f"{tier}: {least:.1f} texels/m on {where['node']} {where['finish']}, floor {DENSITY[tier]:.0f}"))


def l3(kept, tier, pages, problems):
    """The gutter repeats the edge, corners included."""
    g, bad = GUTTER[tier], 0
    for c in kept["charts"]:
        x, y, w, h = c["rects"][tier]
        whole = pages.light[c["page"]][y - g : y + h + g, x - g : x + w + g]
        inner = whole[g : g + h, g : g + w]
        bad += not np.array_equal(whole, np.pad(inner, ((g, g), (g, g), (0, 0)), mode="edge"))
    if bad:
        problems.append(("L3", f"{tier}: {bad} charts have an unfilled gutter"))


def middle(values, reach):
    """Median of all texels of a flat chart in square windows, on a coarse lattice."""
    h, w = values.shape[:2]
    ys, xs = (np.unique(np.linspace(0, v - 1, max(2, int(v / reach * 2) + 1)).astype(int)) for v in (h, w))
    out = np.empty((len(ys), len(xs), values.shape[2]))
    for i, y in enumerate(ys):
        for j, x in enumerate(xs):
            part = values[max(0, y - reach) : y + reach + 1, max(0, x - reach) : x + reach + 1]
            out[i, j] = np.median(part.reshape(-1, values.shape[2]), axis=0)
    near = lambda grid, n: abs(np.arange(n)[:, None] - grid).argmin(1)  # noqa: E731
    return out[near(ys, h)][:, near(xs, w)]


def beside(owners, nodes, at):
    """The things nearest to a point, by the boxes round their parts, for a message."""
    near = {}
    for name, parts in owners.items():
        for part in (p for group in parts.values() for p in group):
            prim = nodes.get(part["node"], {}).get(part["finish"])
            if prim is None or not part["count"]:
                continue
            box = prim["p"][prim["i"][part["first"] : part["first"] + part["count"]].reshape(-1)]
            gap = np.linalg.norm(np.maximum(0, np.maximum(box.min(0) - at, at - box.max(0))))
            near[name] = min(near.get(name, 9), float(gap))
    found = sorted((gap, name) for name, gap in near.items() if gap < 0.3)[:3]
    return ", ".join(f"{name} {gap * 100:.0f} cm" for gap, name in found) or "nothing listed"


def l4(kept, nodes, space, tier, pages, problems, report, owners=None):
    """Edges far darker than their surroundings, for no reason that a person could see.

    A ceiling runs on into the wall that carries it, so the edge is a band of 15 cm, and
    its hidden part drops out. Most dark edges are real: a foot, a reveal, a gap behind a
    cupboard. So each is compared with the light that arrives there by the rest of the
    exported pages (Space.gather). A wedge is far darker than all that it faces."""
    flagged, edges, wedges = 0, 0, []
    why = dict(hidden=0, shadow=0, slot=0)
    for c in kept["charts"]:
        if not c["structure"]:
            continue
        x, y, w, h = c["rects"][tier]
        if min(w, h) < 8:
            continue
        a = pages.chart(c["page"], x, y, w, h)
        density = (w - 1) / c["metres"][0]
        reach = max(2, int(AROUND * density))
        around = middle(a[1:-1, 1:-1, :2], reach)
        around = np.pad(around, ((1, 1), (1, 1), (0, 0)), mode="edge")
        band = max(1, int(EDGE * density))
        edge = np.ones((h, w), bool)
        edge[band:-band, band:-band] = False
        # A light that hardly reaches this place says nothing.
        weak = around < BLACK
        dark = ((a[..., :2] < DARK * around) | weak).all(-1) & ~weak.all(-1) & edge
        edges += int(edge.sum())
        if not dark.any():
            continue
        spots = np.argwhere(dark)
        flagged += len(spots)
        where = Flat(nodes, c, tier, pages.size)
        p = where(spots[:, ::-1] + [x + 0.5, y + 0.5])
        # The very edge lies on the neighbour's face, so look half a centimetre in.
        p += 0.005 * unit(where(np.array([[x + w / 2, y + h / 2]])) - p)
        shown = space.seen(p, np.broadcast_to(where.n, p.shape))
        why["hidden"] += int((~shown).sum())
        spots, p = spots[shown], p[shown]
        if not len(spots):
            continue
        # A few places tell whether to look at all, and many tell how large it is. Shares of
        # a few would make a wedge of one noisy sample beside a long, real shadow.
        for count in (32, 512):
            pick = np.unique(np.linspace(0, len(spots) - 1, count).astype(int))
            ref = space.gather(p[pick], where.n)
            at = tuple(spots[pick].T)
            real = (weak[at] | (a[..., :2][at] > SHADE * ref)).all(1)
            # Behind a pan or above a cupboard the neighbours are the cause. There the reference,
            # one bounce between faces a few centimetres apart, is too coarse to judge by.
            slot = space.slot & ~real
            real |= slot
            # The last visible millimetres before a corner blend with a texel behind it. A wedge
            # is wider than that: three of the places 15 mm around it must be too dark as well.
            for k in np.flatnonzero(~real):
                near = spots[pick[k]] + np.array([[0, 1], [0, -1], [1, 0], [-1, 0]]) * max(1, round(0.015 * density))
                near = near[((near >= 0) & (near < [h, w])).all(1)]
                q = where(near[:, ::-1] + [x + 0.5, y + 0.5])
                near, q = (v[space.seen(q, np.broadcast_to(where.n, q.shape))] for v in (near, q))
                if len(near):
                    level, spot = space.gather(q, where.n), tuple(near.T)
                    real[k] = (~weak[spot] & (a[..., :2][spot] <= SHADE * level)).any(1).sum() < 3
                else:
                    real[k] = True
            if real.all() or len(pick) == len(spots):
                break
        area = (1 - real.mean()) * len(spots) / density**2
        why["slot"] += int(round(slot.mean() * len(spots)))
        why["shadow"] += int(round((real & ~slot).mean() * len(spots)))
        # A few texels at the foot of a real shadow are its soft end, not a wedge.
        if area > WEDGE:
            left = pick[~real]
            wedges.append((area, c, a[tuple(spots[left].T)].mean(0), p[left].mean(0)))
    report[tier]["dark_edges"] = dict(texels=edges, flagged=flagged, **why, wedges=len(wedges))
    for area, c, light, at in sorted(wedges, key=lambda v: -v[0])[:8]:
        problems.append(("L4", f"{tier}: {area * 1e4:.0f} cm2 of dark edge on {c['node']} {c['finish']} near "
                               f"{np.round(at, 2).tolist()} without a cause {np.round(light, 4).tolist()}. "
                               f"Nearest: {beside(owners or {}, nodes, at)}. Furniture closer than 3 cm but not "
                               "touching, or a floor step over 3 cm, does this: close the gap or widen it"))  # fmt: skip


def side(rect, number, t):
    x, y, w, h = rect
    run = np.asarray(t)
    if number < 2:
        return np.c_[x + 0.5 + run * (w - 1), np.full(len(run), y + 0.5 + (h - 1) * (number == 1))]
    return np.c_[np.full(len(run), x + 0.5 + (w - 1) * (number == 3)), y + 0.5 + run * (h - 1)]


def unit(v):
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)


def across(space, nodes, one, two, at, other, tier, size):
    """Points of a seam that show, and where the surface really runs on to the other side."""
    maps = [Flat(nodes, c, tier, size) for c in (one, two)]
    n = np.broadcast_to(maps[0].n, (len(at), 3))
    points = []
    for m, c, where in zip(maps, (one, two), (at, other)):
        x, y, w, h = c["rects"][tier]
        # Step straight away from the seam: along the axis on which all its texels agree.
        level = int(np.ptp(where[:, 0]) >= np.ptp(where[:, 1]))
        mid = where.copy()
        mid[:, level] = ([x, y][level]) + [w, h][level] / 2
        p = m(where)
        points.append(p + 0.012 * unit(m(mid) - p) + 0.003 * n)
    return space.clear(*points) & space.clear(*points[::-1]) & space.seen(points[0], n) & space.seen(points[1], n)


def l5(kept, nodes, space, tier, pages, problems, report):
    """Read both sides of every seam at the same points of the room, less one code of 255."""
    charts = kept["charts"]
    steps, colours, spots, shown = [], [], [], 0
    for i, a, ka, j, b, kb in kept["seams"]:
        one, two = charts[i], charts[j]
        if not (one["structure"] and two["structure"]):
            continue
        if abs(ka[-1] - ka[0]) * one["metres"][a > 1] < TOUCH:
            continue
        t = np.linspace(0, 1, 9)[1:-1]
        ends = [np.interp(t, np.linspace(0, 1, len(k)), k) for k in (ka, kb)]
        at = side(one["rects"][tier], a, ends[0]), side(two["rects"][tier], b, ends[1])
        first, other = pages.read(one["page"], at[0]), pages.read(two["page"], at[1])
        # What a visitor sees at once: daylight, and the lamps with their pools.
        seen = [np.c_[v[:, 0], v[:, 1] + v[:, 2]] for v in (first, other)]
        level = np.maximum(*seen)
        step = abs(seen[0] - seen[1]) / np.maximum(level, 1e-9)
        # A wall between two rooms may end on the seam. Then the two sides rightly differ.
        clear = across(space, nodes, one, two, *at, tier, pages.size)[:, None]
        if not clear.any():
            continue
        shown += 1
        # Eight bits cannot match two values more closely than one code.
        code = 2 * np.sqrt(level * np.c_[pages.scales[one["page"]][:1], pages.scales[one["page"]][1:].max()]) / 255
        step = np.where((level > BLACK) & clear, np.maximum(step - code / np.maximum(level, 1e-9), 0), 0)
        steps.append(step.max(0))
        colours.append(float(np.where(clear[:, 0] & (level.max(1) > BLACK), np.maximum(abs(first[:, 4:] - other[:, 4:]).max(1) - 1 / 255, 0), 0).max()))
        spots.append((float(step.max()), one, two))
    if not steps:
        return
    steps = np.array(steps)
    worst = max(spots, key=lambda v: v[0])
    report[tier]["seams"] = dict(
        count=len(kept["seams"]), structural=shown, median=round(float(np.median(steps.max(1))), 4), worst=round(worst[0], 4),
        tint=round(max(colours), 4),
        over=int((steps.max(1) > STEP).sum()),
    )  # fmt: skip
    if worst[0] > STEP:
        problems.append(("L5", f"{tier}: {int((steps.max(1) > STEP).sum())} seams step by more than {STEP:.0%}, the worst by "
                               f"{worst[0]:.1%} on {worst[1]['node']} {worst[1]['finish']}"))  # fmt: skip
    if max(colours) > STEP:
        problems.append(("L5", f"{tier}: the tint steps by {max(colours):.1%} across a seam"))


def codes(kept, tier, pages, problems, report):
    """How much one code of 255 changes the light where walls and ceilings really are."""
    coarse = {}
    for page in range(len(pages.scales)):
        flat = [pages.chart(page, *c["rects"][tier]).reshape(-1, 4)[::7, :3]
                for c in kept["charts"] if c["structure"] and c["page"] == page]  # fmt: skip
        if not flat:
            continue
        flat = np.concatenate(flat)
        for k, name in enumerate(("sky", "lamp", "pool")):
            lit = flat[:, k][flat[:, k] > BLACK]
            if len(lit) > 100:
                step = 2 / 255 * float(np.sqrt(pages.scales[page][k] / np.median(lit)))
                coarse[name] = round(max(coarse.get(name, 0), step), 4)
    report[tier]["code"] = coarse
    for name, step in coarse.items():
        if step > CODE:
            problems.append(("L5", f"{tier}: one code of the {name} light is {step:.0%} on an ordinary wall, at most {CODE:.0%}: "
                                   "a glaring spot has taken the range"))  # fmt: skip


def sentinel(kept, tier, frame, problems):
    """Give every chart its own colour and read each at its corners, in both images."""
    from foundation.habitat.pack import sample

    spec = frame["lightmap"]["tiers"][tier]
    size, g = spec["size"], GUTTER[tier]
    for page in range(len(spec["scales"])):
        mine = [c for c in kept["charts"] if c["page"] == page]
        marks = np.zeros((size, size, 1), "f4")
        for number, c in enumerate(mine, 1):
            x, y, w, h = c["rects"][tier]
            marks[y - g : y + h + g, x - g : x + w + g] = number
        small = marks.reshape(size // 2, 2, size // 2, 2, 1)
        # A tint texel that mixes two charts has no colour of its own.
        mixed = np.where(np.ptp(small, axis=(1, 3)) > 0, -1, small.max((1, 3)))
        corners = np.array([[0, 0], [1, 0], [0, 1], [1, 1]], float)
        at = np.concatenate([(np.array(c["rects"][tier][:2]) + 0.5 + corners * (np.array(c["rects"][tier][2:]) - 1)) / size
                             for c in mine])  # fmt: skip
        want = np.repeat(np.arange(1, len(mine) + 1), 4)
        for what, image in (("light", marks), ("tint", mixed)):
            foreign = abs(sample(image, at)[:, 0] - want) > 0.01
            if foreign.any():
                problems.append(("L5", f"{tier}: {int(foreign.sum())} corners read {what} from another chart"))


def l6(browser, problems, report):
    """What light_check.mjs measured in the running export."""
    ratio, back = browser["night_ratio"], browser["restored"]
    report["night"] = dict(view=browser["view"], ratio=ratio, restored=back)
    # light_check.mjs explains a weak one itself.
    if ratio < NIGHT and not any(t.startswith("the lamps") for t in browser.get("problems", [])):
        problems.append(("L6", f"the lamps change the {browser['view']} patch {ratio:.1f} times at night, floor {NIGHT:.0f}"))
    if abs(back - 1) > 0.03:
        problems.append(("L6", f"switching back restores {back:.0%} of the light"))
    # Share of the picture that changes its tone between two periods. The daylight alone has
    # to follow the hour. By lamplight a deep room changes little, but more than by chance.
    far = browser["distances"]
    report["periods"] = {k: round(min(far[k].values()), 3) for k in ("daylight", "lit")}
    for kind, floor in (("daylight", PERIOD), ("lit", max(0.01, 10 * far["repeat"]))):
        for pair, distance in far[kind].items():
            if distance < floor:
                problems.append(("L6", f"{pair} look alike, {kind}: histogram distance {distance:.3f}, floor {floor:.2f}"))
    units = browser["units"]
    report["texture_units"] = units
    if units["fragment"] > 16:
        problems.append(("L6", f"{units['program']} samples {units['fragment']} textures, WebGL2 promises 16"))
    for text in browser.get("problems", []):
        problems.append(("L6", text))


def l7(nodes, shaders, digests, problems, report):
    for name, prims in nodes.items():
        for finish, prim in prims.items():
            if prim["light"] is not None and prim["color"] is not None:
                problems.append(("L7", f"{name} {finish} still carries COLOR_0"))
    waiting = None
    for renderer in RENDERERS:
        got = shaders.get(renderer)
        if not got:
            waiting = "needs light_check.gd on both renderers"
            continue
        if got["glb"] not in digests:
            problems.append(("L7", f"{renderer}: light-shader.json is about another scene"))
        report.setdefault("shader", {})[renderer] = {k: got[k] for k in ("uv_texels", "decode_error")}
        if got["uv_texels"] >= 0.25:
            problems.append(("L7", f"{renderer}: UV2 moves {got['uv_texels']:.2f} texels on import"))
        for text in got["problems"]:
            problems.append(("L7", f"{renderer}: {text}"))
    return waiting


def alike(build, problems, report):
    """L7: what a browser shows is as bright and as warm as the native picture of the view."""

    def shades(path):
        with Image.open(path) as im:
            c = np.asarray(im.convert("RGB").resize((320, 180), Image.BOX)).astype("f8") / 255
        c = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4).reshape(-1, 3).mean(0) + GLARE
        return c.mean(), c[0] / c[2]

    views = [p for p in sorted((build / "shots").glob("*.png")) if (build / "compat" / p.name).is_file()]
    views = [p for p in views if not p.name.startswith("mirror_")]
    if not views:
        return "needs shots and compat"
    pairs = np.array([np.divide(shades(build / "compat" / p.name), shades(p)) for p in views])
    for k, (what, (middle, single)) in enumerate(ALIKE.items()):
        found = pairs[:, k]
        report.setdefault("alike", {})[what] = dict(
            middle=round(float(np.median(found)), 3),
            least=round(float(found.min()), 3), most=round(float(found.max()), 3))  # fmt: skip
        if abs(np.log(np.median(found))) > np.log(middle):
            problems.append(("L7", f"{what} in the browser's renderer is {np.median(found):.2f} times the native one over all views"))
        for p, value in zip(views, found):
            if abs(np.log(value)) > np.log(single):
                problems.append(("L7", f"{p.stem}: {what} in the browser's renderer is {value:.2f} times the native one"))
    return None


def same_scene(native, web, problems):
    """Both tiers must be one scene that differs in UV2 only."""
    for name in native.keys() | web.keys():
        one, two = native.get(name), web.get(name)
        if one is None or two is None or one.keys() != two.keys():
            problems.append(("L1", f"{name} differs between the tiers"))
            continue
        for finish in one:
            if not all(np.array_equal(one[finish][k], two[finish][k]) for k in ("p", "n", "i")):
                problems.append(("L1", f"{name} {finish} differs between the tiers"))


def g4(record, problems, report):
    cost = record.get("cost")
    if not cost:
        return "this build recorded no cost"
    report["cost"] = dict(mode=record["mode"], **cost)
    if record["mode"] == "bake" and cost["light_seconds"] > BAKE_SECONDS:
        problems.append(("G4", f"the bake took {cost['light_seconds']:.0f} s, budget {BAKE_SECONDS}"))
    if record["mode"] == "draft" and cost["seconds"] > DRAFT_SECONDS:
        problems.append(("G4", f"the draft took {cost['seconds']:.0f} s, budget {DRAFT_SECONDS}"))
    if cost["peak_mb"] > PEAK_MB:
        problems.append(("G4", f"the compiler used {cost['peak_mb']} MB, budget {PEAK_MB}"))
    return None


def loaded(path):
    return json.loads(path.read_text()) if path.is_file() else None


def built(build, nodes, frame, digest=None, glb_doc=None, cached_pages=None):
    """Run every light gate that this build has material for."""
    from foundation.verify import load_glb

    build = Path(build)
    problems, skipped, report = [], {}, {}
    record = loaded(build / "compile.json") or {}
    reason = g4(record, problems, report)
    if reason:
        skipped["G4"] = reason
    kept = loaded(build / "charts.json")
    if "lightmap" not in frame or kept is None:
        carrier = (record.get("light") or {}).get("carrier")
        if frame.get("baked_daylight"):
            # The vertex carrier is there to compare with. It is never a finished build.
            problems.append(("L1", f"no lightmap: this build carries its light per {carrier or 'vertex'}"))
        skipped.update({g: "this build has no lightmap" for g in GATES})
        return dict(problems=problems, skipped=skipped, report=report)
    tiers = frame["lightmap"]["tiers"]
    for tier, size in ATLAS.items():
        if tier not in tiers or tiers[tier]["size"] != size or tiers[tier]["gutter"] < GUTTER[tier]:
            problems.append(("L2", f"{tier}: a finished build has pages of {size} texels"))
    if digest is None:
        digest = sha256((build / "web/unit.glb").read_bytes()).hexdigest()
    if kept.get("glb_sha256") != digest:
        problems.append(("L1", "charts.json does not describe this scene"))
        return dict(problems=problems, skipped=skipped, report=report)
    web_digest = digest
    if "native" in tiers and "web" in tiers:
        web_nodes, web_digest = load_glb(build / PROJECT["web"])
        scenes = {"native": nodes, "web": web_nodes}
    else:
        scenes = {t: nodes for t in tiers}
    if len(scenes) == 2:
        same_scene(scenes["native"], scenes["web"], problems)
    space = Space(nodes, frame)
    owners = (loaded(build / "semantics.json") or {}).get("owners", {})
    for tier in tiers:
        report[tier] = {}
        pages = cached_pages.get(tier) if cached_pages else None
        if pages is None:
            pages = Pages(build, tier, tiers[tier])
        l1(kept, scenes[tier], tier, frame, problems, report)
        l2(kept, scenes[tier], tier, frame, problems, report)
        l3(kept, tier, pages, problems)
        space.light_up(build, scenes[tier], frame, pages, doc=glb_doc)
        # The owners' triangles are numbered as in the native scene.
        l4(kept, scenes[tier], space, tier, pages, problems, report, owners if scenes[tier] is nodes else {})
        if record.get("mode") != "draft":
            l5(kept, scenes[tier], space, tier, pages, problems, report)
            codes(kept, tier, pages, problems, report)
        sentinel(kept, tier, frame, problems)
    if record.get("mode") == "draft":
        # Its few texels step where the finished light does not.
        skipped["L5"] = "a draft is too coarse to judge steps in the light"
    # Every image a project loads is the one that was checked.
    for kind in ("light", "tint"):
        for path in (build / "MirasaAAA/tex").glob(f"{kind}[0-9]*.png"):
            source = build / "light" / ("native" if "native" in tiers else "web") / path.name
            if path.read_bytes() != source.read_bytes():
                problems.append(("L3", f"the project has another {path.name}"))
    browser = loaded(build / "light-check.json")
    if browser is None:
        skipped["L6"] = "needs light_check.mjs"
    elif browser["pack"] != sha256((build / "godot" / browser["file"]).read_bytes()).hexdigest():
        problems.append(("L6", "light-check.json is about another export"))
    else:
        l6(browser, problems, report)
    digests = {digest, web_digest}
    waits = l7(nodes, loaded(build / "light-shader.json") or {}, digests, problems, report)
    waits = waits or alike(build, problems, report)
    if waits:
        skipped["L7"] = waits
    return dict(problems=problems, skipped=skipped, report=report)
