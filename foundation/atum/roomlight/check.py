"""What a visitor would see wrong in a finished lightmap, read back from its pages.

``check`` looks for three faults: a step where two charts of one wall or ceiling meet, light so dim
beside the glare of a page that one code of 255 shows as a step, and a dark edge that nothing near it
explains, as where a thing is sunk a little into a wall. No filter, offset or fill of the baker is used.
"""

import numpy as np

from . import atlas
from .bake import Room, alike, hue, overcast

# Darker than this share of the light within 30 cm on the same plane is suspicious, 15 cm in from an edge.
DARK, AROUND, EDGE = 0.55, 0.30, 0.15
WEDGE = 0.001  # square metres
# A dark edge must keep this share of what arrives there by the finished pages.
SHADE = 0.6
# A slot: more of the view than a room corner blocks (3/4 at its very point) ends this near.
SLOT = (0.7, 0.25)
# The step allowed across a seam, and the light under which eight bits cannot say.
STEP, BLACK = 0.03, 0.01
# Two sides that share less than one texel, in metres, only touch at a corner.
TOUCH = 0.011
# One code of the page against the light on an ordinary wall. Coarser, and a smooth ceiling shows as patches.
CODE = 0.08


class Shown:
    """The fixed surfaces and the light on them, as the player shows it."""

    def __init__(self, made, patches, rho, eyes, strips, sky, tier):
        self.made, self.tier, self.strips = made, tier, strips
        self.room = Room(patches, rho, sky)
        self.scene, _ = self.room.scopes["static"]
        self.eyes = np.array(eyes, float).reshape(-1, 3)
        size = made.tiers[tier]["size"]
        # Where a place on a patch, from 0 to 1 along both sides, lies on its page. None if it has no texels.
        self.place = np.zeros((len(patches), 5))
        self.lit = np.zeros(len(patches), bool)
        for i, q in enumerate(patches):
            c = made.at.get(id(q.piece))
            if c is not None:
                self.lit[i] = True
                self.place[i] = [*((np.array(c.rect[tier]) + 0.5) / size), *((np.array(c.samples(tier)) - 1) / size), c.page]

    def read(self, chart, at):
        """(tint, sky, lamp, pool) at places from 0 to 1 along both sides of a chart."""
        size = self.made.tiers[self.tier]["size"]
        uv = (np.array(chart.rect[self.tier]) + 0.5 + at * (np.array(chart.samples(self.tier)) - 1)) / size
        return self.made.read(chart.page, uv, self.tier).astype("f8")

    def gather(self, p, n, rays=512):
        """Sky and lamp light that arrives at some points, by what the finished pages show.

        One more bounce from the pages: a texel that disagrees with everything it faces was made wrong."""
        k = np.arange(rays) + 0.5
        r, turn = np.sqrt(k / rays), k * np.pi * (3 - 5**0.5)
        u = atlas.norm(np.cross(n, np.eye(3)[abs(n).argmin()]))
        d = (np.cos(turn) * r)[:, None] * u + (np.sin(turn) * r)[:, None] * np.cross(n, u)
        d = (d + np.sqrt(1 - r**2)[:, None] * n).astype("f4")
        way = np.tile(d, (len(p), 1))
        k, far, u, v, _ = self.room.trace("static", np.repeat(np.asarray(p + n * 0.002, "f4"), rays, 0), way)
        out, miss = np.zeros((len(k), 2, 3)), k < 0
        self.slot = (~miss & (far < SLOT[1])).reshape(len(p), rays).mean(1) > SLOT[0]
        out[miss, 0] = self.room.sky(way[miss])
        k, u, v = k[~miss], u[~miss], v[~miss]
        cells, patch = self.room.cells[k], np.searchsorted(self.room.offset, self.room.base[k], "right") - 1
        at = np.stack([(cells[:, 0] + u * cells[:, 2] + v * cells[:, 4]) / self.room.wide[k],
                       (cells[:, 1] + u * cells[:, 3] + v * cells[:, 5]) / self.room.tall[k]], 1)  # fmt: skip
        place = self.place[patch]
        seen = np.zeros((len(k), 6))
        for page in np.unique(place[:, 4]):
            mine = place[:, 4] == page
            seen[mine] = self.made.read(int(page), (place[:, :2] + at * place[:, 2:4])[mine], self.tier)
        # Sky and lamps share the tint, a pool comes straight from its lamp. What has no texels sends nothing,
        # which only makes the reference darker and never a texel look worse.
        shown = np.stack([seen[:, :3] * seen[:, 3:4], seen[:, :3] * seen[:, 4:5] + seen[:, 5:6]], 1)
        out[~miss] = shown * (self.room.rho[patch] * self.lit[patch, None])[:, None]
        total = out.reshape(len(p), rays, 2, 3).mean(1)
        total[:, 1] += self.strip(p, n)
        # A page keeps the brightest channel of what arrives, and its colour apart from it.
        return total.max(-1)

    def strip(self, p, n):
        """Direct light of the lit lines."""
        p = np.asarray(p) + n * 0.003
        out = np.zeros((len(p), 3))
        for item in self.strips:
            a, b = np.array(item["from"], float), np.array(item["to"], float)
            colour = hue(item["hue"]) if "hue" in item else np.ones(3)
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
                out += got[:, None] * colour
        return out

    def clear(self, a, b):
        """Whether nothing stands between each pair of points."""
        a, d = np.ascontiguousarray(a, "f4"), np.ascontiguousarray(b - a, "f4")
        # Up to a third of a millimetre before the end, which may lie on a surface.
        far = 1 - 0.0003 / np.maximum(np.linalg.norm(d, axis=1), 0.0006)
        return np.asarray(self.scene.run(a, d, far.astype("f4"), query="OCCLUDED")) < 0

    def seen(self, p, n):
        """Whether any eye sees each point from its front."""
        p = p + n * 0.0008
        out = np.zeros(len(p), bool)
        for eye in self.eyes:
            left = np.flatnonzero(~out)
            left = left[(eye - p[left]) @ n > 0.02]
            if len(left):
                out[left] = self.clear(np.broadcast_to(eye, (len(left), 3)), p[left])
        return out


def on(chart, at):
    """Points in the room at places from 0 to 1 along both sides of a flat chart, and which lie on it."""
    s, t = np.clip(at, 0, 1).T * chart.patch.size[:, None]
    p, _, _, inside = chart.patch.at(s, t)
    return p, inside


def judged(chart):
    return chart.structure and chart.patch.flat and chart.patch.scope == "static"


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


def texels(made, chart, tier):
    """(sky, lamp, pool) of a chart as they lie on its page."""
    (x, y), (w, h), page = chart.rect[tier], chart.samples(tier), made.pages[tier][chart.page]
    return (page["light"][y : y + h, x : x + w, :3].astype("f8") / 255) ** 2 * np.array(page["scale"], "f8")


def wedges(shown, problems):
    """Edges far darker than their surroundings, for no reason that a person could see.

    A ceiling runs on into the wall that carries it, so the edge is a band of 15 cm, and its hidden part
    drops out. Most dark edges are real: a foot, a reveal, a gap behind a cupboard. So each is compared with
    the light that arrives there by the rest of the pages. A wedge is far darker than all that it faces."""
    found, why = [], dict(flagged=0, hidden=0, shadow=0, slot=0)
    for c in filter(judged, shown.made.charts):
        w, h = c.samples(shown.tier)
        if min(w, h) < 8:
            continue
        a = texels(shown.made, c, shown.tier)[..., :2]
        n = c.patch.n[0]
        density = (w - 1) / c.patch.size[0]
        around = middle(a[1:-1, 1:-1], max(2, int(AROUND * density)))
        around = np.pad(around, ((1, 1), (1, 1), (0, 0)), mode="edge")
        band = max(1, int(EDGE * density))
        edge = np.ones((h, w), bool)
        edge[band:-band, band:-band] = False
        # A light that hardly reaches this place says nothing.
        weak = around < BLACK
        spots = np.argwhere(((a < DARK * around) | weak).all(-1) & ~weak.all(-1) & edge)
        why["flagged"] += len(spots)

        def where(spots):
            # The very edge lies on the neighbour's face, so look half a centimetre in.
            p, inside = on(c, spots[:, ::-1] / [w - 1, h - 1])
            return p + 0.005 * atlas.norm(on(c, np.array([[0.5, 0.5]]))[0] - p), inside

        p, inside = where(spots)
        sight = shown.seen(p, n) & inside
        why["hidden"] += int((~sight).sum())
        spots, p = spots[sight], p[sight]
        if not len(spots):
            continue
        # A few places tell whether to look at all, and many tell how large it is. Shares of a few would
        # make a wedge of one noisy sample beside a long, real shadow.
        for count in (32, 512):
            pick = np.unique(np.linspace(0, len(spots) - 1, count).astype(int))
            ref, at = shown.gather(p[pick], n), tuple(spots[pick].T)
            real = (weak[at] | (a[at] > SHADE * ref)).all(1)
            # Behind a pan or above a cupboard the neighbours are the cause. There the reference, one bounce
            # between faces a few centimetres apart, is too coarse to judge by.
            slot = shown.slot & ~real
            real |= slot
            # The last visible millimetres before a corner blend with a texel behind it. A wedge is wider
            # than that: three of the places 15 mm around it must be too dark as well.
            for k in np.flatnonzero(~real):
                near = spots[pick[k]] + np.array([[0, 1], [0, -1], [1, 0], [-1, 0]]) * max(1, round(0.015 * density))
                near = near[((near >= 0) & (near < [h, w])).all(1)]
                q, inside = where(near)
                sight = shown.seen(q, n) & inside
                near, q = near[sight], q[sight]
                level, spot = shown.gather(q, n) if len(near) else 0, tuple(near.T)
                real[k] = not len(near) or (~weak[spot] & (a[spot] <= SHADE * level)).any(1).sum() < 3
            if real.all() or len(pick) == len(spots):
                break
        area = (1 - real.mean()) * len(spots) / density**2
        why["slot"] += int(round(slot.mean() * len(spots)))
        why["shadow"] += int(round((real & ~slot).mean() * len(spots)))
        # A few texels at the foot of a real shadow are its soft end, not a wedge.
        if area > WEDGE:
            found.append((area, c, p[pick[~real]].mean(0)))
    for area, c, at in sorted(found, key=lambda v: -v[0])[:8]:
        problems.append(("wedge", f"{area * 1e4:.0f} cm2 of dark edge on {c.patch.group} {c.patch.finish} near {np.round(at, 2).tolist()} without a cause. "
                                  "A thing closer than 3 cm that does not touch, or one sunk a little into the wall, does this: close the gap or widen it"))  # fmt: skip
    return dict(why, wedges=len(found))


def seams(shown, pairs, problems):
    """Read both sides of every seam at the same points of the room, less one code of 255."""
    steps, worst, skipped = [], (0.0, None), 0
    tints = [0.0]
    t = np.linspace(0, 1, 9)[1:-1]
    for i, a, ka, j, b, kb in pairs:
        sides = [(shown.made.charts[i], a, ka), (shown.made.charts[j], b, kb)]
        if not all(c.structure for c, _, _ in sides):
            continue
        if not all(judged(c) for c, _, _ in sides):
            skipped += 1
            continue
        one = sides[0][0]
        if abs(ka[-1] - ka[0]) * one.patch.size[int(a > 1)] < TOUCH:
            continue
        reads, points, n = [], [], one.patch.n[0]
        for c, side, knots in sides:
            run, along = np.interp(t, np.linspace(0, 1, len(knots)), knots), int(side > 1)
            at = np.empty((len(t), 2))
            at[:, along], at[:, 1 - along] = run, side % 2
            reads.append(shown.read(c, at))
            # Step straight away from the seam.
            size = c.patch.size[1 - along]
            at[:, 1 - along] += (1 - 2 * (side % 2)) * min(0.012 / size, 0.5)
            points.append(on(c, at)[0] + 0.003 * n)
        # A wall between two rooms may end on the seam. Then the two sides rightly differ.
        clear = shown.clear(*points) & shown.clear(*points[::-1]) & shown.seen(points[0], n) & shown.seen(points[1], n)
        if not clear.any():
            continue
        # What a visitor sees at once: daylight, and the lamps with their pools.
        light = [np.c_[v[:, 3], v[:, 4] + v[:, 5]] for v in reads]
        level = np.maximum(*light)
        scale = np.array(shown.made.pages[shown.tier][one.page]["scale"], "f8")
        # Eight bits cannot match two values more closely than one code.
        code = 2 * np.sqrt(level * [scale[0], scale[1:].max()]) / 255
        step = np.where((level > BLACK) & clear[:, None], np.maximum(abs(light[0] - light[1]) - code, 0) / np.maximum(level, 1e-9), 0).max()
        tint = np.maximum(abs(reads[0][:, :3] - reads[1][:, :3]).max(1) - 1 / 255, 0)
        tints.append(float(tint[clear & (level.max(1) > BLACK)].max(initial=0)))
        steps.append(step)
        if step > worst[0]:
            worst = float(step), one
    over = int((np.array(steps) > STEP).sum())
    if over:
        problems.append(("seam", f"{over} seams step by more than {STEP:.0%}, the worst by {worst[0]:.1%} on {worst[1].patch.group} {worst[1].patch.finish}"))
    if max(tints) > STEP:
        problems.append(("seam", f"the tint steps by {max(tints):.1%} across a seam"))
    return dict(seen=len(steps), skipped=skipped, worst=round(worst[0], 4), tint=round(max(tints), 4))


def codes(shown, problems):
    """How much one code of 255 changes the light where walls and ceilings really are."""
    coarse = {}
    for page, held in enumerate(shown.made.pages[shown.tier]):
        flat = [texels(shown.made, c, shown.tier).reshape(-1, 3)[::7] for c in shown.made.charts if judged(c) and c.page == page]
        if not flat:
            continue
        flat = np.concatenate(flat)
        for k, name in enumerate(("sky", "lamp", "pool")):
            lit = flat[:, k][flat[:, k] > BLACK]
            if len(lit) > 100:
                step = 2 / 255 * float(np.sqrt(held["scale"][k] / np.median(lit)))
                coarse[name] = round(max(coarse.get(name, 0), step), 4)
    for name, step in coarse.items():
        if step > CODE:
            problems.append(("code", f"one code of the {name} light is {step:.0%} on an ordinary wall, at most {CODE:.0%}: a glaring spot has taken "
                                     "the range. Bake with a knee"))  # fmt: skip
    return coarse


def check(made, patches, rho, eyes, pairs=None, strips=(), sky=overcast, tier="web"):
    """Look at a finished ``Lightmap`` from ``eyes``, points where a person can be. What none of them sees is not judged.

    ``patches``, ``rho``, ``strips`` and ``sky`` as they were baked. ``pairs`` is the last of what ``lightmap``
    returns for checks, and is found again without it. A draft has too few texels to judge steps, so only its
    edges are looked at. Return the problems, as (kind, sentence), and what was measured."""
    problems, report = [], {}
    shown = Shown(made, patches, rho, eyes, strips, sky, tier)
    if "native" in made.tiers:
        report["seams"] = seams(shown, [p for p in atlas.seams(made.charts) if alike(made.charts, p)] if pairs is None else pairs, problems)
        report["code"] = codes(shown, problems)
    report["edges"] = wedges(shown, problems)
    return problems, report
