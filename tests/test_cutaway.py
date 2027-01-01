"""The plan from above: where its camera goes, what its shaders leave out, and the page around it.

Run: python -m unittest tests.test_cutaway

Two more checks need a finished build and are run by hand (docs/HUD.md, "The plan from above"):
tests/cutaway_check.gd in the native player and tests/cutaway_web.mjs in a browser.
"""

import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from foundation.compile import RUNTIME, draw, placed, project_frame

ROOT = Path(__file__).resolve().parents[1]
TOUR = (ROOT / "foundation/godot/tour.gd").read_text()
HOOKS = (ROOT / "foundation/godot/feel_hooks.gd").read_text()
HOST = (ROOT / "foundation/godot/host_web.gd").read_text()
HUD = (ROOT / "web/godot-hud.html").read_text()
SCRIPT = (ROOT / "web/godot-controls.js").read_text()


def stage(folder):
    for name in RUNTIME:
        (Path(folder) / placed(name)).parent.mkdir(exist_ok=True)
        shutil.copyfile(ROOT / "foundation" / name, Path(folder) / placed(name))
    shutil.copyfile(ROOT / "tests/cutaway_sums.gd", Path(folder) / "cutaway_sums.gd")


def sums(folder, *how):
    command = ["godot", "--path", folder, *how, "--script", "res://cutaway_sums.gd"]
    return subprocess.run(command, capture_output=True, text=True, timeout=100)


@unittest.skipUnless(shutil.which("godot"), "needs Godot")
class PlayerTest(unittest.TestCase):
    def passes(self, run):
        said = run.stdout + run.stderr
        self.assertIn("SUMS_PASS", said, said[-3000:])
        self.assertNotRegex(said, r"SHADER ERROR|SCRIPT ERROR|Parse Error")
        self.assertEqual(0, run.returncode)

    def test_cut_framing_and_way(self):
        with tempfile.TemporaryDirectory() as folder:
            stage(folder)
            self.passes(sums(folder, "--headless"))

    @unittest.skipUnless(sys.platform == "darwin", "needs a display")
    def test_the_shaders_cut_in_both_renderers(self):
        # Each renderer has its own shader compiler, and its own folder for what it compiled.
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b, ThreadPoolExecutor(2) as pool:
            stage(a), stage(b)
            small = ["--resolution", "200x200"]
            runs = pool.map(lambda job: sums(*job), [(a, "--rendering-method", "gl_compatibility", *small), (b, *small)])
            for run in runs:
                self.passes(run)


class ShaderTest(unittest.TestCase):
    def test_lowest_soffit_reaches_the_player(self):
        unit = json.loads((ROOT / "units/_smoke/blueprint.json").read_text())
        room = unit["rooms"][0]
        room["soffits"] = [dict(rect, height=h) for rect, h in zip(room["rects"], [2.3, 1.95])]
        scene, rects, _ = draw(unit, None)
        project_frame(scene, unit, rects)
        self.assertEqual(1.95, scene.spec["plan"]["lowest_soffit"])

    def test_the_rooms_gain_no_sampler(self):
        # A phone has sixteen texture units, and Godot takes some of them for itself.
        code = (ROOT / "foundation/godot/surface.gdshader").read_text()
        for name in ("atum/roomlight_view/roomlight.gdshaderinc", "atum/roomlight_view/boxes.gdshaderinc"):
            code += (ROOT / "foundation" / name).read_text()
        cutaway = TOUR[TOUR.index("class Cutaway") :]
        self.assertLessEqual(len(re.findall(r"^\s*uniform\s+sampler2D", code, re.M)), 12)
        self.assertNotIn("sampler", cutaway.split("const PLAIN")[0])

    def test_below_the_rooms_keep_their_own_shaders(self):
        shader = (ROOT / "foundation/godot/surface.gdshader").read_text()
        self.assertNotIn("plan_cut", shader)
        shut = TOUR[TOUR.index("\tfunc shut():") :].split("\n\tfunc ")[0]
        for name in ("SURFACE_SHADER", "GLAZING_SHADER", "MIRROR_SHADER", "set_surface_override_material"):
            self.assertIn(name, shut)


class PageTest(unittest.TestCase):
    def test_every_part_of_the_plan_is_in_the_page(self):
        for id in ("plan", "plan-mode", "plan-3d", "plan-2d", "plan-tip", "plan-room", "player"):
            self.assertEqual(1, HUD.count(f'id="{id}"'), id)
            if id != "player":
                self.assertIn(f"el('{id}')", SCRIPT)

    def test_both_languages(self):
        tips = re.findall(r"plan: '([^']+)'", SCRIPT)
        self.assertEqual(2, len(tips))
        for text in [*tips, "Floor plan view"]:
            self.assertRegex(SCRIPT, rf"'{re.escape(text)}':\s*'[^']+'", text)

    def test_page_and_player_agree_on_names(self):
        for name in ("planState", "planRoom"):
            self.assertIn(f"window.{name}(", HOST)
            self.assertIn(f"window.{name} =", SCRIPT)
        self.assertIn('"cutaway":true', HOOKS)
        # An older player has no such thing, and its page goes on showing the sheet.
        self.assertIn("feel?.cutaway ? '3d' : '2d'", SCRIPT)
        # The listing page hears of a plan that is open or not, as ever.
        self.assertRegex(SCRIPT, r"map_open:\s*(!|Boolean)")


if __name__ == "__main__":
    unittest.main()
