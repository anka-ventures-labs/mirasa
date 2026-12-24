"""Building and judging on a machine without a screen."""

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image

from foundation.acceptance import run
from foundation.tools import headless, shape


class Headless(unittest.TestCase):
    def test_godot_gets_a_screen_only_where_there_is_none(self):
        draw = ["godot", "--path", "x", "--", "--capture", "y"]
        with mock.patch.object(run.shutil, "which", return_value="/usr/bin/xvfb-run"), mock.patch.object(run.sys, "platform", "linux"):
            with mock.patch.dict(os.environ, clear=True):
                self.assertEqual(run.screened(draw)[0], "xvfb-run")
                self.assertEqual(run.screened(draw)[-5:], draw[1:])
                for command in (["godot", "--headless", "--import"], ["node", "x.mjs"]):
                    self.assertEqual(run.screened(command), command)
            with mock.patch.dict(os.environ, DISPLAY=":0"):
                self.assertEqual(run.screened(draw), draw)
        with mock.patch.object(run.sys, "platform", "darwin"), mock.patch.dict(os.environ, clear=True):
            self.assertEqual(run.screened(draw), draw, "nothing changes on the Mac")

    def test_a_draft_is_never_exported(self):
        names = lambda **more: [Path(s[0]).stem for s in headless.plan("u", "o", "m", "p.jpg", **more)]  # noqa: E731
        self.assertEqual(names(), ["compile", "poster", "export_web", "run", "verify"])
        self.assertEqual(names(draft=True), ["compile", "run", "verify"])
        steps = {s.name for s in run.STEPS}
        for listed in (headless.DRAFT, headless.FULL):
            self.assertLessEqual(set(listed.split(",")), steps)

    def test_what_was_not_judged_is_said(self):
        found = headless.verdict("FAIL L4 a gap\nB1 pass\nL4 FAIL (1)\nW6 not run: live\nL7 not run: needs both\nP1 not applicable: no photos")
        self.assertEqual(found, {"pass": ["B1"], "FAIL": ["L4"], "not run": ["W6", "L7"], "not applicable": ["P1"]})

    def test_a_piece_can_be_looked_at(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / "a.png"
            self.assertEqual(shape.main([str(out), '{"type": "coffee_table"}', '{"type": "vase", "yaw": 90}']), 0)
            with Image.open(out) as im:
                self.assertEqual(im.size, (1400, 700))
                self.assertGreater(np.asarray(im.convert("L"), float).std(), 5)


if __name__ == "__main__":
    unittest.main()
