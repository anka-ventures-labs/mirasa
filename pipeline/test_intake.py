import tempfile
import unittest
from pathlib import Path

if __package__:
    from .intake import prepare
else:
    from intake import prepare


class IntakeTests(unittest.TestCase):
    def test_inventory_and_missing_location(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "interior.JPG").touch()
            (root / "tour.MOV").touch()
            result = prepare({}, root)
            self.assertEqual(result["step"], "collect_location")
            self.assertEqual(
                result["missing"], ["address", "building", "floor", "unit"]
            )
            self.assertEqual(result["request_if_available"], ["floor plan"])
            self.assertIsNone(result["plan_query"])

    def test_identity_before_trace(self):
        listing = {
            "site": dict(address="Ocean Park", building="ZR3", floor=16, unit="1615")
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            result = prepare(listing, root)
            self.assertEqual(result["step"], "lookup_plan")
            self.assertNotIn("1615", result["plan_query"])
            listing["trace"] = dict(source="sheet", stack="CH15", video_unit="1613")
            self.assertEqual(prepare(listing, root)["step"], "resolve_identity")
            listing["trace"]["video_unit"] = "1615"
            self.assertEqual(prepare(listing, root)["step"], "verify_layout")
