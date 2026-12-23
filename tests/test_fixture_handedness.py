"""Handedness in a traced plan, and the same rule in the geometry that the kit draws."""

import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from foundation import compile as compiler  # noqa: E402
from foundation.kit import blueprint  # noqa: E402
from foundation.kit.scene import Scene  # noqa: E402
from pipeline.blueprint import validate_blueprint, wardrobe_shelf  # noqa: E402
from pipeline.trace_plan import compile_trace  # noqa: E402


class HandednessTests(unittest.TestCase):
    def setUp(self):
        self.plan = compile_trace(
            json.loads((ROOT / "data/zr3.trace.json").read_text())
        )
        self.wardrobes = {
            f["room"]: f for f in self.plan["fixtures"] if f["type"] == "wardrobe"
        }

    def draw(self, **fixture):
        """One fixture alone in the smoke unit's room, as the compiler draws it."""
        unit = json.loads((ROOT / "units/_smoke/blueprint.json").read_text())
        fixture = dict(dict(id="it", room="studio", yaw_deg=0, mirror_x=False), **fixture)
        fixture.setdefault("size", blueprint.nominal_size(fixture))
        unit.update(openings=[], fixtures=[fixture], props=[])
        s, _, _ = compiler.draw(unit, None)
        return s, {
            part: np.concatenate([q[0] for _, _, q, _ in s.walk() if (q.owner, q.part) == ("it", part)])
            for part in {q.part for _, _, q, _ in s.walk() if q.owner == "it"}
        }

    def test_both_returns_follow_the_observed_entrances(self):
        for room, sign, door in (
            ("bed2", 1, "living_bed2"),
            ("master_bed", -1, "living_master"),
        ):
            fx = self.wardrobes[room]
            self.assertEqual(fx["shelf_door"], door)
            self.assertEqual(fx["yaw_deg"], 180)
            (x, z), _ = wardrobe_shelf(fx)
            self.assertGreater(sign * (x - fx["pos"][0]), 0.6)
            self.assertAlmostEqual(z, fx["pos"][1], delta=0.01)
            fx["mirror_x"] = not fx["mirror_x"]
            with self.assertRaisesRegex(ValueError, door):
                validate_blueprint(self.plan)
            fx["mirror_x"] = not fx["mirror_x"]

    def test_metadata_errors(self):
        fx = self.wardrobes["bed2"]
        for field, bad in (
            ("mirror_x", "false"),
            ("mirror_x", 1),
            ("shelf_door", "unknown"),
            ("shelf_door", "bed2_window"),
            ("shelf_door", "living_master"),
            ("yaw_deg", 45),
            ("drain_side", "left"),
        ):
            with self.subTest(field=field, bad=bad), patch.dict(fx, {field: bad}):
                with self.assertRaises(ValueError):
                    validate_blueprint(self.plan)
        del fx["mirror_x"]
        with self.assertRaisesRegex(ValueError, "explicit"):
            validate_blueprint(self.plan)

    def test_the_shelf_bay_stays_within_the_cabinet(self):
        for fx in self.wardrobes.values():
            (x, z), (w, d) = wardrobe_shelf(fx)
            for at, size, i in ((x, w, 0), (z, d, 1)):
                self.assertLessEqual(abs(at - fx["pos"][i]) + size / 2, fx["size"][i] / 2)

    def test_door_centre_selects_end_along_rotated_cabinet(self):
        fx = self.wardrobes["bed2"]
        fx.update(pos=[-4, -2], size=[0.6, 1.8], yaw_deg=90)
        validate_blueprint(self.plan)
        fx["mirror_x"] = False
        with self.assertRaisesRegex(ValueError, "living_bed2"):
            validate_blueprint(self.plan)

    def test_other_observed_facings(self):
        fixtures = {(f["room"], f["type"]): f for f in self.plan["fixtures"]}
        for room, yaw in (("master_bed", -90), ("bed2", 90)):
            for kind in ("bed", "vanity"):
                self.assertEqual(fixtures[room, kind]["yaw_deg"], yaw)
        for kind in ("fridge", "kitchen_run"):
            fx = fixtures["kitchen", kind]
            self.assertEqual(fx["yaw_deg"], 180)
            self.assertFalse(fx.get("mirror_x"))
        for room, side in (("master_wc", "left"), ("common_wc", "right")):
            shower = fixtures[room, "rain_shower"]
            self.assertEqual(shower["drain_side"], side)
            self.assertFalse(shower.get("mirror_x"))

    def test_the_kit_draws_the_shelf_where_the_plan_says(self):
        for yaw in (0, 90, 180, -90):
            for mirror in (False, True):
                with self.subTest(yaw=yaw, mirror=mirror):
                    fx = dict(type="wardrobe", pos=[13, 22], size=[1.8, 0.7], yaw_deg=yaw, mirror_x=mirror)
                    _, parts = self.draw(**fx)
                    centre, _ = wardrobe_shelf(fx)
                    middle = (parts["shelf"].min(0) + parts["shelf"].max(0))[[0, 2]] / 2
                    along = 0 if yaw % 180 == 0 else 1
                    self.assertAlmostEqual(middle[along], centre[along], delta=0.01)

    def test_reflected_faces_keep_their_normals(self):
        s = Scene()
        s.materials["walnut"] = ([1, 1, 1], 1, 0, "", 1, 1, 0)
        with s.frame(yaw=np.pi / 2, scale=(-2, 1, 0.5)):
            s.box("walnut", 0, 0, 0, 1, 1, 1)
        for _, _, q, _ in s.walk():
            for tri in q[3].reshape(-1, 3):
                a, b, c = q[0][tri]
                self.assertGreater(np.dot(np.cross(b - a, c - a), q[1][tri[0]]), 0)

    def test_a_tap_follows_its_reflected_sink(self):
        across = {}
        for mirror in (False, True):
            s, _ = self.draw(type="kitchen_run", pos=[13, 22], yaw_deg=90, mirror_x=mirror)
            tap = next(a for a in s.spec["interactions"] if a["kind"] == "tap")
            across[mirror] = tap["at"][2] - 22
        self.assertGreater(abs(across[False]), 0.2)
        self.assertAlmostEqual(across[False], -across[True], places=5)

    def test_drain_hose_and_door_are_independent(self):
        for side, sign in (("left", -1), ("right", 1)):
            for hose in ("left", "right"):
                with self.subTest(drain=side, handset=hose):
                    _, parts = self.draw(
                        type="shower", pos=[13, 22], params=dict(drain_side=side, handset_side=hose)
                    )
                    self.assertGreater(sign * (parts["drain"][:, 0].mean() - 13), 0.1)
                    self.assertGreater((1 if hose == "right" else -1) * (parts["handset"][:, 0].mean() - 13), 0)


if __name__ == "__main__":
    unittest.main()
