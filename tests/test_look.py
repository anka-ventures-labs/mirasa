"""The exposure and white balance that foundation/tools/look.py reads off pairs of pictures."""

import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from foundation.tools import look


def save(path, linear):
    shown = np.where(linear > 0.0031308, 1.055 * np.clip(linear, 0, 1) ** (1 / 2.4) - 0.055, linear * 12.92)
    Image.fromarray(np.uint8(np.clip(shown, 0, 1) * 255 + 0.5)).save(path)


class Look(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.room = np.random.default_rng(3).uniform(0.05, 0.3, (12, 16, 3)).repeat(20, 0).repeat(20, 1)

    def pair(self, photo, picture):
        save(self.root / "a.png", photo)
        save(self.root / "b.png", picture)
        return look.compare(self.root / "a.png", self.root / "b.png")

    def test_equal_pictures_change_nothing(self):
        found = self.pair(self.room, self.room)
        self.assertEqual(look.advise([found] * 3), dict(exposure=1.0, warmth=1.0))
        now = dict(exposure=1.3, warmth=0.9)
        self.assertEqual(look.advise([found] * 3, now), now)

    def test_a_brighter_whiter_photo(self):
        lift, warm = self.pair(self.room * 2 * [0.9, 1, 1.2], self.room)
        self.assertAlmostEqual(lift, 2, delta=0.12)
        self.assertAlmostEqual(warm, 0.75, delta=0.03)
        got = look.advise([(lift, warm)] * 3)
        self.assertGreater(got["exposure"], 1.3)
        self.assertLess(got["warmth"], 0.9)

    def test_one_odd_pair_does_not_decide_and_the_schema_allows_it(self):
        got = look.advise([(1.1, 1.0), (1.1, 1.0), (30.0, 9.0)])
        self.assertLess(got["exposure"], 1.1)
        got = look.advise([(30.0, 9.0)] * 3)
        self.assertEqual(got, dict(exposure=look.EXPOSURE[1], warmth=look.WARMTH[1]))

    def test_a_blown_out_window_is_left_out(self):
        photo = self.room.copy()
        photo[:100] = 1
        lift, _ = self.pair(photo, self.room)
        self.assertAlmostEqual(lift, 1, delta=0.15)

    def test_the_unit_says_with_which_look_it_was_drawn(self):
        (self.root / "blueprint.json").write_text('{"tour": {"look": {"exposure": 1.3}}}')
        got = look.drawn_with(["photos", "--unit", str(self.root), "pictures"])
        self.assertEqual(got, ["photos", "pictures", "--exposure", "1.3", "--warmth", "1"])


if __name__ == "__main__":
    unittest.main()
