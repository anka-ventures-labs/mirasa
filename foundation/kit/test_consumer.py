"""Two units in one building, in a host project without the tour player or a browser.

It needs Godot on PATH and the pinned assets, and says so when it cannot run.

Run: python -m unittest foundation.kit.test_consumer
"""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from foundation import compile as compiler
from foundation.assets import fetch
from foundation.tools import new_unit

ROOT = Path(__file__).resolve().parents[2]
ENGINE = ["godot/unit_frame.gd", "godot/consumer_check.gd", "habitat/habitat.gd",
          "atum/handling/handling.gd", "atum/handling/cloth.gdshaderinc",
          "atum/handling/drape.gdshader", "atum/handling/sheer.gdshader"]  # fmt: skip
CONFIG = 'config_version=5\n[application]\nconfig/name="Host"\n'


@unittest.skipUnless(shutil.which("godot"), "Godot is not on PATH")
class Consumer(unittest.TestCase):
    def test_two_units(self):
        try:
            fetch.ensure(offline=True)
        except fetch.MissingAsset as problem:
            self.skipTest(str(problem))
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            cache = Path(os.environ.get("MIRASA_TEST_PBR", tmp / "pbr"))
            units = [ROOT / "units/_smoke", new_unit.create("home-1", tmp / "units")]
            host = tmp / "host"
            # A folder of the host's own choosing: nothing may rely on res:// itself.
            engine = host / "vendor/mirasa"
            engine.mkdir(parents=True)
            (host / "project.godot").write_text(CONFIG)
            for name in ENGINE:
                shutil.copy(ROOT / "foundation" / name, engine)
            for i, unit in enumerate(units):
                compiler.build(unit, tmp / f"build{i}", cache=cache, offline=True)
                home = host / f"homes/{i}"
                home.mkdir(parents=True)
                for name in ("unit_frame.json", "unit.bin"):
                    shutil.copy(tmp / f"build{i}/MirasaAAA" / name, home)
            godot = ["godot", "--headless", "--path", host]
            subprocess.run([*godot, "--import"], capture_output=True, timeout=120, check=True)
            script = "res://vendor/mirasa/consumer_check.gd"
            run = subprocess.run(
                [*godot, "--script", script, "--", "res://homes/0", "res://homes/1"],
                capture_output=True, text=True, timeout=120,
            )  # fmt: skip
        text = run.stdout + run.stderr
        self.assertEqual(run.returncode, 0, text)
        self.assertIn("CONSUMER_PASS", text)
        self.assertNotIn("ERROR", text)
        print(next(line for line in text.splitlines() if "CONSUMER_PASS" in line))


if __name__ == "__main__":
    unittest.main()
