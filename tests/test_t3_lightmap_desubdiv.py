"""Texel lightmaps, plain boxes, hidden faces, and the gates that watch them.

Nothing here needs private media. One test starts Godot and skips without it.
"""

import copy
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from hashlib import sha256
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from embreex.mesh_construction import TriangleMesh  # noqa: E402
from embreex.rtcore_scene import EmbreeScene  # noqa: E402

from foundation import compile as compiler  # noqa: E402
from foundation import verify  # noqa: E402
from foundation.habitat import bake, pack  # noqa: E402
from foundation.atum.interior import batch  # noqa: E402
from foundation.kit import blueprint, light  # noqa: E402
from foundation.kit.scene import Scene  # noqa: E402

SMOKE = ROOT / "units/_smoke"
NOWHERE = Path("/nonexistent")


def scene(carrier):
    s = Scene()
    s.paint({"wall": ([0.8, 0.8, 0.8], 0.9, 0, "", 1, 1, 0), "wood": ([0.4, 0.3, 0.2], 0.6, 0, "", 1, 1, 0),
             "door": ([0.8, 0.8, 0.7], 0.5, 0, "", 1, 1, 0)}, {})
    s.carrier = carrier
    s.spec.update(spots=[], ceiling_height=2.8)
    return s


def outline(pieces):
    """What a viewer can tell about some pieces: bounds, area, volume and mean UV gradient."""
    p = np.concatenate([q[0][q[3]] for q in pieces]).astype("f8").reshape(-1, 3, 3)
    uv = np.concatenate([q[2][q[3]] for q in pieces]).astype("f8").reshape(-1, 3, 2)
    n = np.concatenate([q[1][q[3]] for q in pieces]).astype("f8").reshape(-1, 3, 3)
    face = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]) / 2
    return dict(
        low=p.min((0, 1)), high=p.max((0, 1)), area=np.linalg.norm(face, axis=1).sum(),
        volume=(face * p[:, 0]).sum() / 3, upright=(face * n.sum(1)).sum(1).min(),
        uv=abs((uv[:, 1, 0] - uv[:, 0, 0]) * (uv[:, 2, 1] - uv[:, 0, 1])
               - (uv[:, 2, 0] - uv[:, 0, 0]) * (uv[:, 1, 1] - uv[:, 0, 1])).sum(),
    )  # fmt: skip


class Geometry(unittest.TestCase):
    def boxes(self, carrier, **frame):
        s = scene(carrier)
        with s.frame(**frame):
            s.box("wall", 0, 1, 0, 3, 2, 0.12)
            s.box("wood", 1, 0.4, 1, 0.8, 0.5, 0.6, r=0.02, k=2)
        return s

    def test_boxes_lose_only_their_cuts(self):
        for frame in ({}, dict(x=2, yaw=0.7), dict(scale=(-1, 1, 1)), dict(x=1, z=-2, yaw=2.1, scale=(1, 1, -1.3))):
            with self.subTest(frame):
                old, new = (self.boxes(c, **frame).parts["Apartment"] for c in ("vertex", "atlas"))
                for m in ("wall", "wood"):
                    a, b = outline(old[m]), outline(new[m])
                    for key in a:
                        if key != "upright":
                            np.testing.assert_allclose(a[key], b[key], rtol=1e-5, atol=1e-5, err_msg=f"{m} {key}")
                    self.assertGreater(b["upright"], 0)
                count = lambda pieces: sum(len(q[3]) // 3 for q in pieces)  # noqa: E731
                self.assertEqual(count(new["wall"]), 12)
                self.assertGreater(count(old["wall"]), 500)
                # The rounded edge is shape, not a cut for light.
                self.assertGreater(count(new["wood"]), 100)

    def test_curves_and_cloth_keep_every_vertex(self):
        for draw in (
            lambda s: s.cushion("wood", 0.6, 0.15, 0.5),
            lambda s: s.tube("wood", np.array([[0, 0, 0], [0, 1, 0], [0.4, 1.2, 0]]), 0.02),
            lambda s: s.ball("wood", 0, 0, 0, 0.1, 0.1, 0.1),
        ):
            old, new = scene("vertex"), scene("atlas")
            draw(old), draw(new)
            for a, b in zip(old.parts["Apartment"]["wood"], new.parts["Apartment"]["wood"], strict=True):
                np.testing.assert_array_equal(a[0], b[0])
                np.testing.assert_array_equal(a[3], b[3])


class Hiding(unittest.TestCase):
    EYES = [((-2, 0, -2), (2, 2.8, 2))]

    def quad(self, x0, x1, y0, y1, z):
        p = np.array([[x0, y0, z], [x1, y0, z], [x0, y1, z], [x1, y1, z]], float)
        return p, np.tile([0, 0, 1.0], (4, 1))

    def test_only_full_cover_counts(self):
        blocks = [((-1, 0, 0), (0, 1, 0.2), "a"), ((0, 0, 0), (1, 1, 0.3), "b")]
        proof = pack.Hidden(blocks, self.EYES)
        self.assertTrue(proof.buried(*self.quad(-0.9, 0.9, 0.1, 0.9, 0.1), None), "two solids share the cover")
        self.assertFalse(proof.buried(*self.quad(-0.9, 1.1, 0.1, 0.9, 0.1), None), "one end sticks out")
        self.assertFalse(proof.buried(*self.quad(-0.9, 0.9, 0.1, 0.9, 0.25), None), "half of it shows")
        self.assertFalse(proof.buried(*self.quad(-0.9, -0.1, 0.1, 0.9, 0.2), None), "on the surface")

    def test_what_moves_hides_nothing_else(self):
        blocks = [((-1, 0, 0), (1, 1, 0.2), "chair")]
        proof = pack.Hidden(blocks, self.EYES, loose={"chair"})
        face = self.quad(-0.5, 0.5, 0.2, 0.8, 0.1)
        self.assertFalse(proof.buried(*face, "wall"))
        self.assertTrue(proof.buried(*face, "chair"))

    def test_backs_face_every_eye(self):
        proof = pack.Hidden([], self.EYES)
        self.assertTrue(proof.behind(*self.quad(-1, 1, 0, 1, 2.0)))
        self.assertFalse(proof.behind(*self.quad(-1, 1, 0, 1, 1.9)))


class Charts(unittest.TestCase):
    def charts(self, sizes, structure=True):
        s = scene("atlas")
        for k, (w, h) in enumerate(sizes):
            s.box("wall", 5 * k, h / 2, 0, w, h, 0.1)
        pieces = s.parts["Apartment"]["wall"]
        return [pack.Chart(pack.Patch(q, "Apartment", "wall"), structure) for q in pieces]

    def test_places_never_overlap(self):
        charts = self.charts([(3, 2.8), (1, 0.4), (0.02, 2), (4, 0.1)])
        pack.arrange(charts, pack.TIERS)
        for tier, spec in pack.TIERS.items():
            used = np.zeros((spec["size"],) * 2, int)
            for c in charts:
                (x, y), (w, h), g = c.rect[tier], c.samples(tier), spec["gutter"]
                self.assertGreaterEqual(min(x, y), g)
                used[y - g : y + h + g, x - g : x + w + g] += 1
                at = c.uv(tier, spec["size"]) * spec["size"] - 0.5 - [x, y]
                np.testing.assert_allclose([at.min(0), at.max(0)], [[0, 0], [w - 1, h - 1]], atol=1e-3)
                least = min((n - 1) / m for n, m in zip((w, h), c.patch.size))
                self.assertGreaterEqual(least, light.DENSITY[tier])
            self.assertEqual(used.max(), 1)
        for c in charts:
            self.assertTrue(all(b == 2 * a - 1 for a, b in zip(c.web, c.fine)))

    def test_a_scene_that_cannot_fit_says_so(self):
        charts = self.charts([(400, 100)])
        with self.assertRaisesRegex(ValueError, "does not fit"):
            pack.arrange(charts, dict(web=dict(size=256, gutter=2)), fine=False)

    def test_web_keeps_the_ends_and_the_mean(self):
        fine = np.linspace(1, 3, 33)[:, None, None] * np.ones((1, 17, 2))
        web = pack.halve(fine, 9, 17)
        self.assertEqual(web.shape, (17, 9, 2))
        np.testing.assert_allclose(web[[0, -1], 0, 0], [1, 3])
        np.testing.assert_allclose(np.diff(web[:, 0, 0]), 0.125)

    def test_encoding(self):
        rng = np.random.default_rng(3)
        values = np.c_[rng.random((4000, 3)), rng.random((4000, 1)) * 1.4, rng.random((4000, 1)), rng.random((4000, 1)) ** 4 * 9,
                       rng.random((4000, 1))].astype("f4")  # fmt: skip
        scale = pack.scales(values)
        self.assertGreater(scale[2], 4, "a pool above four must keep its value")
        code = pack.encode(values, scale)
        back = (code[:, :3] / 255.0) ** 2 * scale
        half = np.sqrt(values[:, 3:6] / scale) * 255
        self.assertLessEqual(abs(np.sqrt(back / scale) * 255 - half).max(), 0.501)
        self.assertGreater(code[:, 3].min(), 0)
        self.assertEqual(pack.scales(np.zeros((4, 7), "f4")), [1.0, 1.0, 1.0])
        for spoil in (np.nan, np.inf, 99.0, -1.0):
            wrong = values.copy()
            wrong[7, 4] = spoil
            with self.assertRaises(ValueError):
                pack.encode(wrong, scale)

    def test_a_wall_cut_at_a_door_has_no_step(self):
        """One long chart beside two short ones, with unequal sample counts."""
        s = scene("atlas")
        s.box("wall", 0.5, 1.4, 0, 1, 2.8, 0.1)
        s.box("wall", 1.5, 0.5, 0, 1, 1.0, 0.1)
        s.box("wall", 1.5, 2.4, 0, 1, 0.8, 0.1)
        front = [q for q in s.parts["Apartment"]["wall"] if q[1][0][2] > 0.9]
        charts = [pack.Chart(pack.Patch(q, "Apartment", "wall"), True) for q in front]
        for c, density in zip(charts, (40, 31, 57)):
            c.plan(density, False)
        shapes = [c.web[::-1] for c in charts]
        starts = np.r_[0, np.cumsum([h * w for h, w in shapes])]
        values = np.concatenate([np.full((h * w, 7), v, "f4") for (h, w), v in zip(shapes, (1.0, 0.5, 2.0))])
        good = np.ones(len(values), bool)
        pairs = pack.seams(charts)
        self.assertEqual(len(pairs), 2)
        joined = pack.links(pairs, shapes, starts, good)
        pack.stitch(values, joined, shapes, starts)
        self.assertLess(self.step(charts, values, starts, shapes, pairs), 0.03)

    def test_a_seam_that_starts_behind_a_door_frame(self):
        """Hidden texels are guesses. The one that a reader blends into the first visible
        centimetre must be the same guess on both sides, and no more than that one."""
        shapes, starts = [(9, 4), (9, 4)], np.array([0, 36, 72])
        pairs = [(0, 3, [0.0, 1.0], 1, 2, [0.0, 1.0])]
        good = np.ones((2, 9, 4), bool)
        good[:, :4] = False
        values = np.full((2, 9, 4, 7), 1.0, "f4")
        values[0, :4], values[1, :4] = 0.7, 1.3
        values = values.reshape(-1, 7)
        joined = pack.links(pairs, shapes, starts, good.ravel())
        pack.stitch(values, joined, shapes, starts)
        one, two = values.reshape(2, 9, 4, 7)[0, :, 3, 0], values.reshape(2, 9, 4, 7)[1, :, 0, 0]
        self.assertAlmostEqual(one[3], two[3], places=4)
        np.testing.assert_allclose(one[4:], 1, atol=1e-5)
        np.testing.assert_allclose((one[:3], two[:3]), ([0.7] * 3, [1.3] * 3), atol=1e-5)
        # A wall along the whole seam: nothing was measured there, so nothing is joined.
        self.assertEqual(len(pack.links(pairs, shapes, starts, np.zeros(72, bool))[0]), 0)

    def step(self, charts, values, starts, shapes, pairs):
        worst = 0
        for i, side, k, j, other, l in pairs:
            t = np.linspace(0.05, 0.95, 50)
            ends = []
            for c, edge, knots in ((i, side, k), (j, other, l)):
                line = values[starts[c] + pack.side_index(shapes[c], edge), 3]
                ends.append(np.interp(np.interp(t, np.linspace(0, 1, len(knots)), knots), np.linspace(0, 1, len(line)), line))
            worst = max(worst, float((abs(ends[0] - ends[1]) / np.maximum(*ends)).max()))
        return worst


class Baking(unittest.TestCase):
    """A closed room with a window, a downlight and a table, small enough to bake here."""

    @classmethod
    def setUpClass(cls):
        s = scene("atlas")
        for y in (-0.05, 2.85):
            s.box("wall", 0, y, 0, 4, 0.1, 4)
        for x in (-2.05, 2.05):
            s.box("wall", x, 1.4, 0, 0.1, 2.8, 4)
        s.box("wall", 0, 1.4, -2.05, 4, 2.8, 0.1)
        s.box("wall", 0, 0.4, 2.05, 4, 0.8, 0.1)
        s.box("wall", 0, 2.5, 2.05, 4, 0.6, 0.1)
        s.box("wood", 1, 0.725, -1, 1, 0.05, 1)
        for x, z in ((0.55, -1.45), (1.45, -1.45), (0.55, -0.55), (1.45, -0.55)):
            s.box("wood", x, 0.35, z, 0.04, 0.7, 0.04)
        for x in (-1.253, -0.747):
            s.box("door", x, 1.2, -1.98, 0.5, 2.2, 0.035, 0.005)
        s.spec["spots"] = [[-1, 2.77, 0]]
        cls.s = s
        cls.map, (cls.made, _, _) = s.lightmap(NOWHERE, True, say=lambda text: None)

    def floor(self, x, z):
        """Light on the floor's upper face at some places, read as the player reads it."""
        c = next(c for c in self.map.charts if c.patch.flat and c.patch.n[0][1] > 0.9 and abs(c.patch.p[0][1]) < 1e-6)
        q = c.patch
        room = np.linalg.lstsq(np.c_[q.p[:, [0, 2]], np.ones(4)], c.uv("web", 1024).astype("f8"), rcond=None)[0]
        at = np.c_[x, z, np.ones(len(x))] @ room
        return self.map.read(c.page, at, "web"), pack.sample(self.map.pages["web"][c.page]["light"], at)[:, 3] / 255

    def test_table_leaves_a_contact_shadow(self):
        got, near = self.floor([1.0, 1.0, 0.0, 0.55], [-1.7, -0.3, 0.0, -1.45])
        self.assertLess(got[0, 3], got[1, 3], "sky behind the table and before it")
        self.assertLess(near[3], near[2] - 0.1, "openness at a leg")

    def test_doors_are_flat_up_to_the_gap(self):
        # Their rounded edge must not carry the darkness of the gap onto the front.
        fronts = [i for i, c in enumerate(self.map.charts) if not c.patch.flat and c.patch.size.min() > 0.4
                  and c.patch.at(c.patch.size[:1] / 2, c.patch.size[1:] / 2)[1][0, 2] > 0.9]  # fmt: skip
        self.assertEqual(len(fronts), 2)
        values, _, starts, shapes = self.made["web"]
        for i in fronts:
            v = values[starts[i] : starts[i + 1]].reshape(*shapes[i], -1)[..., 3:5].sum(-1)
            v = v if v.shape[0] > v.shape[1] else v.T
            v = v[len(v) // 3 : 2 * len(v) // 3].mean(0)
            self.assertGreater(min(v[0], v[-1]), 0.85 * v[len(v) // 2], v)

    def test_wide_roundings_are_seams_and_fine_ones_edges(self):
        for r, joined in ((0.03, True), (0.005, False)):
            s = scene("atlas")
            s.box("wall", 0, -0.05, 0, 3, 0.1, 3)
            s.box("wood", 0, 0.5, 0, 1, 0.4, 1, r, 3)
            made, ((values, _, starts, shapes),) = (lambda m, rest: (m, rest[0].values()))(
                *s.lightmap(NOWHERE, True, say=lambda text: None))  # fmt: skip
            charts = made.charts
            pairs = [p for p in pack.seams(charts) if not charts[p[0]].patch.flat]
            self.assertEqual(len(pairs), 12)
            self.assertEqual({bake.alike(charts, p) for p in pairs}, {joined}, r)
            if joined:
                for i, side, _, j, other, _ in pairs:
                    a, b = (values[pack.side_index(shapes[k], e) + starts[k]][:, 3].mean() for k, e in ((i, side), (j, other)))
                    self.assertAlmostEqual(a, b, delta=0.02 * max(a, b))

    def test_pool_is_kept_apart(self):
        # The table stands between the lamp and the second place.
        got, _ = self.floor([-1.0, 1.7], [0.0, -1.35])
        self.assertGreater(got[0, 5], 0.05, "under the lamp")
        self.assertLess(got[1, 5], 0.02 * got[0, 5], "the table top stops the direct light")
        self.assertGreater(got[1, 4], 0.0005, "its bounce still arrives")

    def test_penumbra_is_a_ramp(self):
        # Along lines from the lit floor into the shadow of the table, in steps of 2 mm.
        room = bake.Room([c.patch for c in self.map.charts], dict(wall=[0.8] * 3, wood=[0.4, 0.3, 0.2], door=[0.8, 0.8, 0.7]))
        for z in (-1.2, -1.0, -0.8):
            x = np.arange(0.9, 1.4, 0.002)
            start = np.c_[x, x * 0 + 0.004, x * 0 + z].astype("f4")
            share = bake.visible(room, "static", start, np.array([-1, 2.74, 0.0]), True)
            self.assertEqual((share[0], share[-1]), (1, 0))
            self.assertLessEqual(np.diff(share).max(), 1e-6, "light comes back inside the edge")
            self.assertGreaterEqual(len(np.unique(share)), 8, "the edge is a step")

    def test_numbers_are_sane(self):
        light_, good, _, _ = self.made["web"]
        self.assertTrue(np.isfinite(light_).all())
        self.assertGreaterEqual(light_.min(), 0)
        self.assertGreater(good.mean(), 0.6)

    def test_a_glaring_texel_leaves_the_ceiling_its_codes(self):
        """Fifty times white beside a strip, and an ordinary wall still has fine steps."""
        values, _, starts, _ = self.made["web"]
        glare = values.copy()
        glare[starts[0], [pack.LAMP, pack.POOL]] = 50
        spec = self.map.tiers["web"]
        plain, bent = (paint(self.map.charts, glare, starts, "web", spec, self.map.plan["pages"])[0]
                       for paint in (pack.paint, pack.repaint))  # fmt: skip
        self.assertGreater(plain["scale"][1], 40)
        self.assertLess(bent["scale"][1], 1.51)
        # Ordinary light comes back as it was, on average and at each texel within one code.
        i = max(range(len(self.map.charts)), key=lambda i: starts[i + 1] - starts[i])
        c = self.map.charts[i]
        (x, y), (w, h) = c.rect["web"], c.samples("web")
        got = (bent["light"][y : y + h, x : x + w, 0] / 255.0) ** 2 * bent["scale"][0]
        want = pack.brightest(values)[starts[i] : starts[i + 1], pack.SKY].reshape(h, w)
        self.assertAlmostEqual(got.mean() / want.mean(), 1, 2)
        code = abs(np.sqrt(got / bent["scale"][0]) - np.sqrt(want / bent["scale"][0])) * 255
        self.assertLess(code.max(), 1.01)
        self.assertLess(code[[0, -1]].max(), 0.51, "an edge must equal the one across its seam")

    def test_a_coloured_strip_tints_what_it_shines_on(self):
        s = scene("atlas")
        for y in (-0.05, 2.85):
            s.box("wall", 0, y, 0, 3, 0.1, 3)
        s.box("wall", 0, 1.4, -1.55, 3, 2.8, 0.1)
        s.glow((-1, 2.6, -1.3), (1, 2.6, -1.3), 1.0, 0.5, 1, "#ffb040")
        made, (tiers, _, pairs) = s.lightmap(NOWHERE, True, say=lambda text: None)
        i = next(i for i, c in enumerate(made.charts) if c.patch.flat and c.patch.n[0][1] < -0.9 and c.patch.p[0][1] > 2)
        values, _, starts, _ = tiers["web"]
        part = values[starts[i] : starts[i + 1]]
        lit = part[part[:, pack.LAMP].argmax()]
        self.assertGreater(lit[0], 2 * lit[2], "amber beside the strip")
        far = part[part[:, pack.LAMP].argmin()]
        self.assertLess(far[0], 1.3 * far[2] + 1e-6, "and white away from it")
        self.assertLess(made.pages["web"][0]["scale"][1], 1.51, "amber keeps to the range too")
        for a, side, _, b, other, _ in pairs:
            _, _, _, shapes = tiers["web"]
            one, two = (values[starts[k] + pack.side_index(shapes[k], e)] for k, e in ((a, side), (b, other)))
            if len(one) == len(two):
                np.testing.assert_allclose(one[:, :3], two[:, :3], atol=0.02)

    def test_same_input_same_pages(self):
        again, _ = self.s.lightmap(NOWHERE, True, say=lambda text: None)
        for one, two in zip(self.map.pages["web"], again.pages["web"]):
            np.testing.assert_array_equal(one["light"], two["light"])
            np.testing.assert_array_equal(one["tint"], two["tint"])


class Build(unittest.TestCase):
    """A draft of the smoke unit on disk, as the compiler leaves it, and the gates on it."""

    @classmethod
    def setUpClass(cls):
        cls.folder = tempfile.TemporaryDirectory()
        cls.root = root = Path(cls.folder.name)
        unit, chosen, _ = blueprint.load(SMOKE)
        s, rects, _ = compiler.draw(unit, chosen, "draft")
        batch.split(s, rects, {item["id"] for item in [*unit["fixtures"], *unit.get("props", [])]})
        s.settle(rects, compiler.movable(unit))
        compiler.project_frame(s, unit, rects)
        cls.s = s
        s.shown = compiler.lighten(root, s, NOWHERE, True)
        (root / "web").mkdir()
        digest = s.write(root / "web/unit.glb", NOWHERE, "web")
        s.describe(root / "web", digest)
        (root / "charts.json").write_text(json.dumps(s.charts(digest)))
        cost = dict(light_seconds=3.0, seconds=9.0, peak_mb=700)
        (root / "compile.json").write_text(json.dumps(dict(mode="draft", light=dict(carrier="atlas"), cost=cost)))
        cls.frame = json.loads((root / "web/unit_frame.json").read_text())
        cls.nodes, _ = verify.load_glb(root / "web/unit.glb")
        cls.kept = json.loads((root / "charts.json").read_text())

    @classmethod
    def tearDownClass(cls):
        cls.folder.cleanup()

    def pages(self):
        return light.Pages(self.root, "web", self.frame["lightmap"]["tiers"]["web"])

    def report(self):
        return dict(web={})

    def test_draft_fails_on_detail_alone(self):
        found = light.built(self.root, self.nodes, self.frame)
        self.assertEqual({gate for gate, _ in found["problems"]}, {"L2"}, found["problems"])
        self.assertEqual(set(found["skipped"]), {"L5", "L6", "L7"})

    def test_lit_geometry_has_no_vertex_light(self):
        for name, prims in self.nodes.items():
            for finish, prim in prims.items():
                self.assertFalse(prim["light"] is not None and prim["color"] is not None, (name, finish))
        wrong = copy.copy(self.nodes)
        name = next(n for n in wrong if n.startswith("Apartment"))
        finish = next(m for m, q in wrong[name].items() if q["light"] is not None)
        wrong[name] = {**wrong[name], finish: {**wrong[name][finish], "color": np.ones((3, 4))}}
        problems = []
        light.l7(wrong, {}, set(), problems, {})
        self.assertEqual([gate for gate, _ in problems], ["L7"])

    def test_hidden_faces_are_never_met(self):
        """Look around from everywhere in the rooms. No set aside face may come first."""
        fixed = []
        for group, mats in self.s.parts.items():
            if bake.static(group):
                for m, pieces in mats.items():
                    fixed += [q[0][q[3]] for q in pieces if m not in bake.CLEAR]
        gone = [q[0][q[3]] for _, _, q in self.s.buried]
        self.assertGreater(len(gone), 20)
        fixed, gone = (np.concatenate(v).reshape(-1, 3, 3).astype("f4") for v in (fixed, gone))
        world = EmbreeScene()
        keep = TriangleMesh(world, np.concatenate([fixed, gone]))
        eyes = light.Space(self.nodes, self.frame).eyes
        rng = np.random.default_rng(1)
        d = rng.normal(size=(200_000, 3)).astype("f4")
        hit = np.asarray(world.run(eyes[rng.integers(0, len(eyes), len(d))].copy(), d))
        self.assertIsNotNone(keep)
        self.assertEqual(int((hit >= len(fixed)).sum()), 0)

    def test_gates_see_planted_faults(self):
        wall = next(c for c in self.kept["charts"] if c["structure"] and min(c["rects"]["web"][2:]) > 20
                    and c["node"].startswith("Apartment"))  # fmt: skip
        x, y, w, h = wall["rects"]["web"]

        with self.subTest("UV2 beside its chart"):
            nodes = {n: {m: dict(q) for m, q in prims.items()} for n, prims in self.nodes.items()}
            prim = nodes[wall["node"]][wall["finish"]]
            prim["light"] = prim["light"].copy()
            prim["light"][prim["i"][wall["first"]]] += 3 / 1024
            problems = []
            light.l1(self.kept, nodes, "web", self.frame, problems, self.report())
            self.assertTrue(any("outside its chart" in text for _, text in problems))

        with self.subTest("a triangle nobody listed"):
            kept = copy.deepcopy(self.kept)
            kept["charts"].pop(self.kept["charts"].index(wall))
            problems = []
            light.l1(kept, self.nodes, "web", self.frame, problems, self.report())
            self.assertTrue(any("outside a single chart" in text for _, text in problems))

        with self.subTest("an unfilled gutter"):
            pages = self.pages()
            image = pages.light[wall["page"]] = pages.light[wall["page"]].copy()
            image[y - 1, x + 3, 0] ^= 9
            problems = []
            light.l3(self.kept, "web", pages, problems)
            self.assertEqual([gate for gate, _ in problems], ["L3"])

        with self.subTest("a dark wedge on an open ceiling"):
            space = light.Space(self.nodes, self.frame)
            top = max((c for c in self.kept["charts"] if c["structure"] and self.nodes[c["node"]][c["finish"]]["n"][
                self.nodes[c["node"]][c["finish"]]["i"][c["first"], 0], 1] < -0.9), key=lambda c: c["metres"][0] * c["metres"][1])  # fmt: skip
            x, y, w, h = top["rects"]["web"]
            pages = self.pages()
            space.light_up(self.root, self.nodes, self.frame, pages)
            image = pages.light[top["page"]] = pages.light[top["page"]].copy()
            before = []
            light.l4(self.kept, self.nodes, space, "web", pages, before, self.report())
            # Ten centimetres along the wall, inside what the eye can see.
            edge = image[y + 2 : y + 5, x + w // 4 : x + 3 * w // 4]
            edge[..., :3] = edge[..., :3] // 2
            after = []
            light.l4(self.kept, self.nodes, space, "web", pages, after, self.report())
            self.assertEqual(before, [])
            self.assertEqual([gate for gate, _ in after], ["L4"])

        with self.subTest("a step across a seam"):
            space, pages = light.Space(self.nodes, self.frame), self.pages()
            before = []
            light.l5(self.kept, self.nodes, space, "web", pages, before, self.report())
            for c in {c["node"]: c for c in (self.kept["charts"][s[0]] for s in self.kept["seams"]) if c["structure"]}.values():
                x, y, w, h = c["rects"]["web"]
                page = pages.light[c["page"]] = pages.light[c["page"]].copy()
                page[y : y + h, x : x + w, :3] = page[y : y + h, x : x + w, :3] * 0.8
            after = []
            light.l5(self.kept, self.nodes, space, "web", pages, after, self.report())
            self.assertEqual(before, [])
            self.assertIn("L5", [gate for gate, _ in after])

        with self.subTest("charts without a gutter between them"):
            kept = copy.deepcopy(self.kept)
            first = kept["charts"][0]["rects"]["web"]
            kept["charts"][1]["rects"]["web"][:2] = [first[0] + first[2], first[1]]
            problems = []
            light.sentinel(kept, "web", self.frame, problems)
            self.assertTrue(problems)

    def test_vertex_light_is_never_a_finished_build(self):
        frame = {k: v for k, v in self.frame.items() if k != "lightmap"}
        found = light.built(self.root, self.nodes, frame)
        self.assertEqual([gate for gate, _ in found["problems"]], ["L1"])

    def test_cost(self):
        for mode, change, bad in (
            ("bake", {}, False), ("bake", dict(light_seconds=901), True), ("draft", dict(seconds=61), True),
            ("bake", dict(seconds=2000), False), ("bake", dict(peak_mb=3001), True),
        ):  # fmt: skip
            cost = dict(light_seconds=60, seconds=50, peak_mb=900) | change
            problems = []
            light.g4(dict(mode=mode, cost=cost), problems, {})
            self.assertEqual(bool(problems), bad, (mode, change))

    def test_night_and_units(self):
        good = dict(view="kitchen", night_ratio=40.0, restored=1.0, problems=[],
                    distances=dict(repeat=0.0, lit={"morning-day": 0.03}, daylight={"morning-day": 0.15}),
                    units=dict(fragment=12, program="a"))  # fmt: skip
        for change, bad in (({}, 0), (dict(night_ratio=19), 1), (dict(restored=0.9), 1), (dict(distances=good["distances"] | dict(daylight={"morning-day": 0.04})), 1),
                            (dict(distances=good["distances"] | dict(lit={"morning-day": 0.0})), 1),
                            (dict(units=dict(fragment=17, program="a")), 1)):  # fmt: skip
            problems = []
            light.l6(good | change, problems, {})
            self.assertEqual(len(problems), bad, change)

    def test_reflections_read_the_same_light(self):
        from foundation.materials import probes

        world = probes.World(self.s, NOWHERE)
        at, clear = world.free(self.s.spec["probes"][0])
        rng = np.random.default_rng(2)
        d = rng.normal(size=(4000, 3)).astype("f4")
        d /= np.linalg.norm(d, axis=1, keepdims=True)
        seen = world.radiance(np.broadcast_to(np.array(at, "f4"), d.shape), d)
        self.assertTrue(np.isfinite(seen).all())
        self.assertGreater(seen[:, 0].mean(), 1e-3)
        self.assertGreater(seen[:, 1].mean(), 1e-3)
        self.assertGreater(clear, 0.1)

    def test_deep_vessels_on_the_stage(self):
        from concurrent.futures import ThreadPoolExecutor

        digest = sha256((self.root / "web/unit.glb").read_bytes()).hexdigest()
        solids = json.loads((self.root / "solids.json").read_text())
        self.assertEqual(solids["glb_sha256"], digest)
        nodes = {n: {m: dict(q) for m, q in prims.items()} for n, prims in self.nodes.items()}
        verify.baked_light(self.root, self.frame, nodes)
        vessels = [b for b in solids["bodies"] if b["kind"] == "vessel"]
        with ThreadPoolExecutor(min(4, len(vessels))) as pool:
            results = list(pool.map(lambda b: (b, verify.check_body(b, verify.gather(nodes[b["node"]], b["spans"]))), vessels))
        deep = 0
        for body, (problems, seen) in results:
            self.assertEqual(problems, [], body["label"])
            self.assertGreater(seen["staged_sky"], 0)
            deep += not verify.opening(body, verify.GREY)[1]
        self.assertGreater(deep, 0)

    def test_an_open_dish_is_no_deep_vessel(self):
        """The stage must refuse a floor that lies in the open, whatever the bake says."""
        body = next(b for b in json.loads((self.root / "solids.json").read_text())["bodies"]
                    if b["kind"] == "vessel" and not verify.opening(b, verify.GREY)[1])  # fmt: skip
        m = verify.gather(self.nodes[body["node"]], body["spans"])
        m["light"] = np.ones((len(m["p"]), 2))
        m["light"][np.unique(m["tri"][m["role"] == "floor"])] = 0.1
        # Turn the outside into the floor: it is as bright as itself.
        m["role"] = np.where(m["role"] == "floor", "inner", m["role"])
        outer = np.flatnonzero(m["role"] == "outer")
        m["role"][outer[::2]] = "floor"
        found = []
        verify.check_dark(body, m, lambda gate, text: found.append(text), {})
        self.assertTrue(any("alone under" in text for text in found))


class Contract(unittest.TestCase):
    def test_shader_adds_light_once(self):
        text = (ROOT / "foundation/godot/surface.gdshader").read_text()
        text += (ROOT / "foundation/atum/roomlight_view/roomlight.gdshaderinc").read_text()
        for needed in (
            '#include "roomlight.gdshaderinc"',
            "room_light(light_map,tint_map,UV2,light_scale)",
            "code.rgb*code.rgb*page_scale",
            "tone*((baked.x+fill*near*smoothstep(0.,.03,baked.x))*sky_light+baked.y*lamp_light)+pooled*baked.z*lamp_light",
            "if (OUTPUT_IS_SRGB)",
            "uniform sampler2D light_map : hint_default_black, filter_linear, repeat_disable;",
            "uniform sampler2D tint_map : hint_default_white, filter_linear, repeat_disable;",
        ):
            self.assertIn(needed, text)
        self.assertEqual(text.count("to_emission(light)"), 1)

    def test_pages_are_imported_as_plain_numbers(self):
        with tempfile.TemporaryDirectory() as name:
            source, target = Path(name) / "a", Path(name) / "b"
            source.mkdir()
            (source / "light0.png").write_bytes(b"x")
            self.assertEqual(set(pack.stage(source, target)), {"light0.png"})
            recipe = (target / "light0.png.import").read_text()
            for line in ("compress/mode=0", "mipmaps/generate=false", "process/fix_alpha_border=false",
                         "process/premult_alpha=false", "detect_3d/compress_to=0"):  # fmt: skip
                self.assertIn(line, recipe)

    @unittest.skipUnless(shutil.which("node"), "needs Node")
    def test_browser_check_parses(self):
        subprocess.run(["node", "--check", str(ROOT / "foundation/kit/light_check.mjs")], check=True)


if __name__ == "__main__":
    unittest.main()
