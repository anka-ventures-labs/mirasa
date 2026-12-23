import json
import unittest
from pathlib import Path

if __package__:
    from .trace_plan import compile_trace
    from .blueprint import validate_blueprint
else:
    from trace_plan import compile_trace
    from blueprint import validate_blueprint

ROOT = Path(__file__).resolve().parents[1]


class TraceTests(unittest.TestCase):
    def setUp(self):
        self.source = json.loads((ROOT / "data/zr3.trace.json").read_text())
        self.plan = compile_trace(self.source)

    def test_reproducible(self):
        self.assertEqual(
            self.plan,
            json.loads((ROOT / "data/blueprints/zr3-1615.blueprint.json").read_text()),
        )
        self.assertTrue(self.plan["evidence"]["identity_confirmed"])
        self.assertEqual(validate_blueprint(self.plan)["total_sqm"], 74.6)

    def test_doorway_views(self):
        doors = {o["id"]: o for o in self.plan["openings"]}
        fx = {(f["room"], f["type"]): f for f in self.plan["fixtures"]}
        shared = [
            fx["common_wc", k] for k in ("vanity_mirror", "toilet", "rain_shower")
        ]
        self.assertLess(shared[0]["pos"][1], shared[1]["pos"][1])
        self.assertLess(shared[1]["pos"][1], shared[2]["pos"][1])
        self.assertEqual([f["yaw_deg"] for f in shared], [90, 90, 180])
        self.assertLess(
            doors["foyer_common_wc"]["wall_coord"], doors["main_entry"]["center"]
        )
        axis = doors["living_master"]["center"]
        self.assertAlmostEqual(axis, doors["master_to_wc"]["center"])
        sink = fx["master_wc", "vanity_mirror"]
        self.assertLess(abs(sink["pos"][1] - axis), sink["size"][1] / 2)
        shower = fx["master_wc", "rain_shower"]
        self.assertLess(shower["pos"][0], doors["master_to_wc"]["wall_coord"])
        self.assertGreater(shower["pos"][1], axis)
        self.assertEqual(sink["yaw_deg"], -90)

    def test_notch_is_not_floor(self):
        shower = next(
            f
            for f in self.plan["fixtures"]
            if f["room"] == "master_wc" and f["type"] == "rain_shower"
        )
        shower["pos"][1] -= 0.2
        with self.assertRaisesRegex(ValueError, "outside master_wc"):
            validate_blueprint(self.plan)

    def test_disconnected_piece(self):
        room = next(r for r in self.source["rooms"] if r["id"] == "master_wc")
        room["boxes"].append([950, 950, 980, 980])
        with self.assertRaisesRegex(ValueError, "Disconnected pieces"):
            compile_trace(self.source)

    def test_pixel_origin_does_not_change_scale(self):
        self.source["trace"]["origin"] = [0, 0]
        other = compile_trace(self.source)
        self.assertEqual(other["fixtures"][0]["size"], self.plan["fixtures"][0]["size"])
        self.assertEqual(
            other["tour"]["views"][0][1][1], self.plan["tour"]["views"][0][1][1]
        )

    def test_reversed_span(self):
        self.source["openings"][0]["span"].reverse()
        with self.assertRaisesRegex(ValueError, "reversed span"):
            compile_trace(self.source)
