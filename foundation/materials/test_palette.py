"""Colours sampled from a photo must survive its light, and reach the finish unchanged.

Run: python -m unittest discover -s foundation/materials -t .
"""

import unittest

import numpy as np
from PIL import Image

from foundation.assets import fetch
from foundation.materials import palette, surface

LEFT = [[0.05, 0.05], [0.45, 0.05], [0.45, 0.95], [0.05, 0.95]]
RIGHT = [[0.55, 0.05], [0.95, 0.05], [0.95, 0.95], [0.55, 0.95]]


def photo(surface, light):
    """A surface beside a white one, both under a coloured light."""
    a = np.zeros((100, 200, 3))
    a[:, :100] = palette.linear(surface)
    a[:, 100:] = 0.85
    return Image.fromarray(palette.display(a * light).astype("u1"))


class Recipes(unittest.TestCase):
    def draw(self, **spec):
        files = {}
        if "source" in spec:
            files = fetch.ensure([spec["source"] + end for end in ("_diff", "_nor_gl")])
        c = surface.Canvas("it", spec, files.__getitem__)
        return surface.RECIPES[spec.pop("recipe")](c, **spec)

    def test_herringbone_is_whole_boards_that_repeat(self):
        got = self.draw(recipe="herringbone", source="oak_wood_planks", tone=[120, 110, 100], gain=[1, 1, 1])
        grey = got["a"].mean(2)
        # Twelve board widths across a tile: a seam starts at each one, and across the edge.
        step = surface.N / 12
        seams = got["ao"] < 240
        self.assertTrue(seams[:, 0].any() and seams[0].any())
        for k in range(12):
            row = seams[int((k + 0.5) * step)]
            runs = np.flatnonzero(np.diff(np.r_[False, row, row[0]].astype(int)) == 1)
            # One lying board of six widths and six standing ones: seven seams in a row.
            self.assertEqual(len(runs), 7 + int(row[0]))
        self.assertAlmostEqual(float(np.median(grey)) / 110, 1, delta=0.12)

    def test_stripes_run_along_the_boards_and_keep_the_tone(self):
        spec = dict(recipe="plank", source="oak_wood_planks", tone=[110, 90, 72], gain=[1, 1, 1])
        plain, striped = self.draw(**spec)["a"].mean(2), self.draw(**spec, stripe=0.25)["a"].mean(2)
        change = striped / plain
        self.assertAlmostEqual(striped.mean() / plain.mean(), 1, delta=0.05)
        self.assertGreater(change.std(), 0.08)
        near = surface.N // 64
        self.assertLess(abs(np.diff(change[:, ::near], axis=1)).mean() * 3, abs(np.diff(change[::near], axis=0)).mean())

    def test_a_polished_stone_can_do_without_relief(self):
        spec = dict(recipe="stone", base=[220, 220, 220], figure="vein", tiles=0)
        full, plain = self.draw(**spec), self.draw(**spec, relief=False)
        self.assertEqual({"a"}, set(plain))
        self.assertTrue((full["a"] == plain["a"]).all())

    def test_every_stone_figure_repeats_and_strength_pales_it(self):
        for figure in ("vein", "band", "cloud", "trowel", "breccia", "sweep", "pietra"):
            with self.subTest(figure):
                spec = dict(recipe="stone", base=[140, 140, 140], figure=figure, tiles=0, relief=False)
                a, pale = self.draw(**spec)["a"].mean(2), self.draw(**spec, strength=0.2)["a"].mean(2)
                self.assertGreater(a.std(), 2 * pale.std())
                self.assertAlmostEqual(a.mean(), 140, delta=25)
                # The step across the edge of the tile is no larger than the ones inside it.
                self.assertLess(abs(a[0] - a[-1]).mean(), 2 * abs(np.diff(a, axis=0)).mean() + 2)
                self.assertLess(abs(a[:, 0] - a[:, -1]).mean(), 2 * abs(np.diff(a, axis=1)).mean() + 2)

    def test_combed_veneer_runs_one_way(self):
        a = self.draw(recipe="combed", base=[150, 120, 90])["a"].mean(2)
        self.assertGreater(abs(np.diff(a, axis=0)).mean(), 3 * abs(np.diff(a, axis=1)).mean())

    def test_pictures_are_fixed_and_every_motif_draws(self):
        for motif in ("flowers", "leaves", "strokes", "hills", "dashes", "towers", "mane", "cables", "houndstooth"):
            spec = dict(recipe="picture", motif=motif, ground=[200, 200, 200], colours=[[240, 90, 60], [40, 60, 120]])
            with self.subTest(motif):
                a, b = self.draw(**spec)["a"], self.draw(**spec)["a"]
                self.assertTrue((a == b).all())
                self.assertGreater(a.std(), 10)
                self.assertEqual({"a"}, set(self.draw(**spec)))
        with self.assertRaisesRegex(ValueError, "no motif"):
            self.draw(recipe="picture", motif="portrait", ground=[0, 0, 0], colours=[[1, 1, 1]])


class Sampling(unittest.TestCase):
    def test_marked_neutral_removes_the_light(self):
        surface = (120, 110, 96)
        for light in ((1, 1, 1), (1, 0.8, 0.55), (0.6, 0.75, 1)):
            with self.subTest(light):
                got, balanced = palette.sample(photo(surface, light), LEFT, RIGHT)
                self.assertTrue(balanced)
                np.testing.assert_allclose(got, surface, atol=4)

    def test_unmarked_is_reported(self):
        self.assertFalse(palette.sample(photo((120, 110, 96), (1, 1, 1)), LEFT)[1])

    def test_small_region(self):
        with self.assertRaisesRegex(ValueError, "64 pixels"):
            palette.sample(photo((9, 9, 9), (1, 1, 1)), [[0, 0], [0.01, 0], [0, 0.01]])

    def test_grain(self):
        y, x = np.mgrid[0:256, 0:256]
        for angle in (0, 30, -60):
            t = np.radians(angle)
            wave = 128 + 90 * np.sin((x * -np.sin(t) + y * np.cos(t)) / 4)
            image = Image.fromarray(wave.astype("u1")).convert("RGB")
            with self.subTest(angle):
                got, strength = palette.grain(image, [[0, 0], [1, 0], [1, 1], [0, 1]])
                self.assertLess(abs((got - angle + 90) % 180 - 90), 3)
                self.assertGreater(strength, 0.8)

    def test_a_map_with_a_wrong_setting_is_refused_before_it_is_drawn(self):
        palette.known("pale", dict(recipe="stone", base=[230, 230, 228], figure="vein", tiles=0, strength=0.3))
        for spec in (dict(recipe="stone", base=[1, 1, 1], tone=True), dict(recipe="stone"), dict(recipe="granite")):
            with self.assertRaises(ValueError):
                palette.known("odd", spec)

    def test_unknown_role(self):
        chosen = dict(schema=palette.SCHEMA, roles={"wall.lava": dict(same_as="wall.paint")})
        with self.assertRaisesRegex(ValueError, "wall.lava"):
            palette.merge(chosen)

    def test_veneer_mean(self):
        """The gain that tones a veneer divides by the scan's real mean."""
        name = "natural_walnut_veneer_diff"
        try:
            path = fetch.ensure([name], offline=True)[name]
        except fetch.MissingAsset as problem:
            self.skipTest(str(problem))
        mean = np.asarray(Image.open(path).convert("RGB")).mean((0, 1))
        np.testing.assert_allclose(palette.VENEER, mean, atol=0.1)


if __name__ == "__main__":
    unittest.main()
