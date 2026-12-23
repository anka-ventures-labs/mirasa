import json
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from foundation.compile import stage_photos as stage


def listed(file, view):
    return {"file": file, "label": {"vi": "Lối vào", "en": "Entrance"}, "view": view}


class GalleryTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.media = self.root / "media"
        self.media.mkdir()
        self.web = self.root / "web"
        self.web.mkdir()
        (self.root / "MirasaAAA").mkdir()
        self.frame = self.web / "unit_frame.json"
        self.frame.write_text(
            json.dumps({"site": {"id": "home"}, "views": [["entry"]]})
        )
        self.photo = self.media / "Café.jpg"
        Image.new("RGB", (50, 70), "blue").save(self.photo)
        Image.new("RGB", (80, 60), "red").save(self.media / "private.jpg")
        self.manifest = {
            "site": "home",
            "photos": [listed("Cafe\u0301.jpg", "entry")],
        }

    def test_allowlisted_original_only(self):
        stage(self.root, self.manifest, self.media)
        (photo,) = json.loads(self.frame.read_text())["photos"]
        self.assertEqual(photo["view"], "entry")
        self.assertEqual((photo["label"], photo["label_vi"]), ("Entrance", "Lối vào"))
        self.assertEqual(
            [self.web / photo["src"]], list((self.web / "photos").iterdir())
        )
        self.assertEqual(
            self.photo.read_bytes(), (self.web / photo["src"]).read_bytes()
        )
        self.assertEqual(
            self.frame.read_bytes(),
            (self.root / "MirasaAAA/unit_frame.json").read_bytes(),
        )

    def test_cross_listing(self):
        with self.assertRaises(ValueError):
            stage(self.root, dict(self.manifest, site="other"), self.media)

    def test_bad_source_or_target(self):
        (self.media / "alias.jpg").symlink_to(self.photo)
        for name, view in [
            ("alias.jpg", "entry"),
            ("../secret.jpg", "entry"),
            ("Café.jpg", "unknown"),
        ]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                stage(
                    self.root,
                    {"site": "home", "photos": [listed(name, view)]},
                    self.media,
                )
        self.assertFalse((self.web / "photos").exists())
