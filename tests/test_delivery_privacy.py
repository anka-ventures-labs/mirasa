"""Regressions from checking the final public files against private review inputs."""

import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import numpy as np

from foundation.exterior import review
from foundation.kit import gates, privacy
from foundation.tools import gallery, poster


class PublicEvidence(unittest.TestCase):
    def test_splash_is_off_in_the_mac_application_and_every_web_pack(self):
        with tempfile.TemporaryDirectory() as folder:
            build = Path(folder)
            (build / "blueprint.json").write_text('{"fixtures":[]}')
            mac = build / "MirasaAAA/project.godot"
            mac.parent.mkdir()
            mac.write_text((privacy.ROOT / "foundation/godot/project.godot").read_text())
            player = build / "godot"
            player.mkdir()
            page = player / "index.html"
            page.write_text("<canvas></canvas>")
            packs = ["index.pck", "unit.mobile.pck", "unit.desktop.pck"]
            for name in packs:
                (player / name).touch()
            off = b"application/boot_splash/show_image" + privacy.OFF
            with patch.object(privacy.pack, "read", return_value=off) as read:
                self.assertEqual([], privacy.built(build, build, {}, glb_json="{}")["problems"])
                self.assertCountEqual([call.args for call in read.call_args_list], [(player / n, "project.binary") for n in packs])
                mac.write_text("[application]\nboot_splash/show_image=true\n[display]\nboot_splash/show_image=false\n")
                page.write_text('<img src="index.png">')
                read.return_value = b""
                problems = privacy.built(build, build, {}, glb_json="{}")["problems"]
                self.assertEqual(5, sum(gate == "P6" for gate, _ in problems))

    def test_review_cannot_stamp_an_unseen_change_or_corrupt_compact_json(self):
        with tempfile.TemporaryDirectory() as folder, redirect_stderr(io.StringIO()), redirect_stdout(io.StringIO()):
            spec = Path(folder) / "exterior.json"
            spec.write_text('{"mode":"pano","nested":{"keep":1}}')
            args = ["review", "--unit", folder, "--out", folder, "--media", folder]
            approve = args + ["--reviewer", "checker", "--note", "checked masks"]
            pixels = np.zeros((4, 8, 4), dtype=np.uint8)
            with patch.object(review.pano, "compose", return_value=pixels), patch.object(review, "sheets", return_value=[]):
                with patch.object(sys, "argv", args):
                    review.main()
                with patch.object(sys, "argv", approve):
                    pixels[0, 0, 0] = 20
                    with self.assertRaises(SystemExit):
                        review.main()
                    self.assertNotIn("review", json.loads(spec.read_text()))
                    pixels[0, 0, 0] = 0
                    review.main()
                    self.assertEqual(json.loads(spec.read_text())["nested"], {"keep": 1})

    def test_gallery_does_not_write_through_links(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "photos.json").write_text('{"photos":[{"file":"copy.jpg"}]}')
            (root / "original.jpg").write_bytes(b"private")
            (root / "copy.jpg").symlink_to(root / "original.jpg")
            with self.assertRaisesRegex(ValueError, "Not in"):
                gallery.fit(root, root)

    def test_private_strings_are_not_geometry_or_digests(self):
        unit = {"unit": {"unit": "713B"}}
        for label in ("Tower · 713B", "flat-713b", "scan_713B", "/Users/person/photo.jpg"):
            self.assertTrue(list(gates.private_text(unit, {"label": label})))
        self.assertFalse(list(gates.private_text(unit, {"src": "photos/c713bf.jpg", "eye": [713, 0, 0]})))

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg required")
    def test_video_frame_is_reproduced_and_invalid_seeks_never_reuse_an_old_still(self):
        with tempfile.TemporaryDirectory() as folder:
            build = Path(folder)
            clip = build / "input.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                            "testsrc2=size=640x360:duration=1", "-c:v", "mpeg4", clip], check=True)
            subprocess.run([sys.executable, poster.__file__, build, "--video", clip, "--at", "0.1"],
                           check=True, capture_output=True)
            problems = []
            privacy.p3(build, {}, problems, {})
            self.assertEqual(problems, [])
            record = build / "poster.json"
            changed = json.loads(record.read_text())
            changed["source"]["seconds"] = 0.8
            record.write_text(json.dumps(changed))
            privacy.p3(build, {}, problems, {})
            self.assertIn("not the recorded video frame", problems[0][1])
            with self.assertRaises(ValueError):
                poster.video_frame(clip, 20)
            with self.assertRaisesRegex(ValueError, "more than one"):
                poster.video_frame(build / "poster-source.png", 0)
