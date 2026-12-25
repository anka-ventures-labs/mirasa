"""The picture that invites into the tour: foundation/tools/still.py."""

import tempfile
import unittest
from pathlib import Path

from PIL import Image

from foundation.tools import still


class Still(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_any_shape_becomes_a_clean_wide_picture(self):
        for size in ((1920, 1080), (1920, 1200), (2560, 1080)):
            Image.new("RGB", size, "teal").save(self.root / "a.png")
            with Image.open(still.cut(self.root / "a.png", self.root / "b.jpg")) as made:
                self.assertEqual((made.format, made.size), ("JPEG", (1600, 900)))
                self.assertFalse(made.getexif())

    def test_a_small_picture_or_a_link_is_refused(self):
        Image.new("RGB", (800, 450)).save(self.root / "a.png")
        with self.assertRaises(SystemExit):
            still.cut(self.root / "a.png", self.root / "b.jpg")
        (self.root / "c.jpg").symlink_to(self.root / "a.png")
        with self.assertRaises(SystemExit):
            still.cut(self.root / "a.png", self.root / "c.jpg")


if __name__ == "__main__":
    unittest.main()
