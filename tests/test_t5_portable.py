"""The same home under another name, somewhere else, larger and mirrored, must pass alike.

A search for names cannot prove that the engine is free of one home's facts. This moves
everything such a fact could lean on: ids, words, origin, sizes, order and hand.

Run: python -m unittest tests.test_t5_portable
"""

import json
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path

import numpy as np

from foundation.kit import blueprint, gates
from foundation.kit.test_kit import ROOT, lay_out

SOURCE = ROOT / "units/demo-studio-a"
OTHER = {"left": "right", "right": "left", "low": "high", "high": "low"}
NAMES = {"main": "sala", "bath": "banho", "east_window": "west_window", "entry": "front_door",
         "bath_door": "wash_door", "kitchenette": "galley", "bed": "sleeper", "sofa": "lounge",
         "dining": "supper", "low_table": "side_table", "wardrobe": "closet"}  # fmt: skip
STRETCH, SHIFT, CEILING = 1.07, np.array([-31.0, 12.5]), 2.9


def moved(point):
    """The plan mirrored left to right, then enlarged, then shifted."""
    return [round(float(v), 5) for v in np.array(point) * [-STRETCH, STRETCH] + SHIFT]


def rect(box):
    a, b = moved(box["min"]), moved(box["max"])
    return dict(min=[b[0], a[1]], max=[a[0], b[1]])


def rename(value):
    if isinstance(value, str):
        head, dot, tail = value.partition(".")
        return NAMES.get(head, head) + dot + tail
    return value


def variant(unit):
    unit = deepcopy(unit)
    across = {op["id"]: op["wall_axis"] == "z" for op in unit["openings"]}
    unit["unit"].update(id="harbour-house-9", title=dict(vi="Nhà bên cảng", en="Harbour house"))
    unit["shell"]["ceiling_height"] = CEILING
    for row in unit["evidence"]["handedness"]:
        # An end of a wall along z stays where it is when x is mirrored.
        if "fixture" in row or across[row["opening"]]:
            row["side"] = OTHER[row["side"]]
        for key in ("fixture", "opening", "anchor"):
            if key in row:
                row[key] = rename(row[key])
    for room in unit["rooms"]:
        for box in room.get("rects", [room]):
            box.update(rect(box))
        room["name"] = dict(vi="Phòng " + room["id"][0], en="Room " + room["id"][0])
        room["label_pos"] = moved(room["label_pos"])
        light = room.get("lighting", {})
        if isinstance(light.get("downlights"), list):
            light["downlights"] = [moved(p) for p in light["downlights"]]
        for strip in light.get("strips", []):
            for end in ("from", "to"):
                x, y, z = strip[end]
                strip[end] = [moved([x, z])[0], y, moved([x, z])[1]]
    for op in unit["openings"]:
        along_x = op["wall_axis"] == "z"
        spot = [op["center"], op["wall_coord"]] if along_x else [op["wall_coord"], op["center"]]
        spot = moved(spot)
        op["center"], op["wall_coord"] = spot if along_x else spot[::-1]
        op["width"] = round(op["width"] * STRETCH, 5)
        for key in ("hinge", "active") if along_x else ("swing_dir",):
            if key in op:
                op[key] = -op[key]
    for item in [*unit["fixtures"], *unit["props"]]:
        if "pos" in item:
            item["pos"] = moved(item["pos"])
        if "size" in item:
            item["size"] = [round(v * STRETCH, 5) for v in item["size"]]
        if item.get("yaw_deg", 0) % 180:
            item["yaw_deg"] = -item["yaw_deg"]
        if "mirror_x" in item:
            item["mirror_x"] = not item["mirror_x"]
        for anchor in item.get("anchors", []):
            if "side" in anchor:
                anchor["side"] = OTHER[anchor["side"]]
            for key in ("near", "far"):
                if key in anchor:
                    anchor[key] = rename(anchor[key])
    for group in ("rooms", "openings", "fixtures", "props"):
        for item in unit[group]:
            for key in ("id", "room", "from_room", "to_room", "on"):
                if key in item:
                    item[key] = rename(item[key])
        unit[group].reverse()
    unit["tour"]["walks"] = [[moved(p) for p in walk] for walk in unit["tour"]["walks"]]
    for n, view in enumerate(unit["tour"]["views"]):
        view["id"] = f"seen{n}"
        view["label"] = {"vi": f"Góc {n}", "en": f"Corner {n}"}
        for end in ("eye", "target"):
            x, y, z = view[end]
            x, z = moved([x, z])
            view[end] = [x, y, z]
    return unit


def ground(frame):
    """Every collider's place and footprint, without its name."""
    return sorted((round(b["at"][0], 2), round(b["at"][2], 2), b["kind"]) for b in frame["colliders"])


class Portable(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.unit = json.loads((SOURCE / "blueprint.json").read_text())
        cls.other = variant(cls.unit)
        cls.frame, _ = lay_out(cls.unit)
        cls.moved, points = lay_out(cls.other)
        cls.points = staticmethod(points)

    def test_the_variant_is_a_valid_unit(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "harbour-house-9"
            home.mkdir()
            for name in ("palette.json", "exterior.json"):
                (home / name).write_text((SOURCE / name).read_text())
            photos = dict(schema="mirasa.photos/2", site="harbour-house-9", photos=[])
            (home / "photos.json").write_text(json.dumps(photos))
            (home / "blueprint.json").write_text(json.dumps(self.other))
            unit, _, problems = gates.data_gate(home)
            self.assertEqual(problems, [])
            self.assertEqual(unit["unit"]["id"], "harbour-house-9")

    def test_it_passes_the_same_gates(self):
        problems = []
        gates.layout(self.other, None, self.moved, self.points, problems)
        self.assertEqual(problems, [])

    def test_every_side_is_the_other_one(self):
        def ends(unit):
            return {(rename(item["id"]), name): (op["wall_axis"] if op else "z", at)
                    for kind, item, name, at in blueprint.handed(unit)
                    for op in [item if kind == "opening" else None]}  # fmt: skip

        before, after = ends(self.unit), ends(self.other)
        self.assertEqual(before.keys(), after.keys())
        self.assertGreaterEqual(len(before), 12)
        for key, (axis, at) in before.items():
            self.assertEqual(after[key][1], -at if axis == "z" else at, key)

    def test_the_plan_is_the_same_plan(self):
        """Furniture that keeps its real size moves with its place, so centres match."""
        seated = ("bed", "wardrobe", "vanity", "basin_mirror", "toilet", "shower", "fridge",
                  "sofa", "coffee_table", "dining_set")  # fmt: skip
        want = sorted(
            (*(round(v, 2) for v in moved([x, z])), kind)
            for x, z, kind in ground(self.frame)
            if kind in seated
        )
        got = [g for g in ground(self.moved) if g[2] in seated]
        self.assertGreaterEqual(len(got), 10)
        for (x, z, kind), (u, v, other) in zip(want, sorted(got), strict=True):
            self.assertEqual(kind, other)
            self.assertLess(abs(x - u) + abs(z - v), 0.03, kind)

    def test_nothing_of_the_first_home_is_left(self):
        # What a room is for stays. What it is called does not.
        frame = dict(self.moved, rooms=[{k: v for k, v in r.items() if k != "kind"} for r in self.moved["rooms"]])
        text = json.dumps(frame, ensure_ascii=False).lower()
        for word in (self.unit["unit"]["id"], *(self.unit["unit"]["title"].values()),
                     *(n for r in self.unit["rooms"] for n in r["name"].values())):  # fmt: skip
            self.assertNotIn(word.lower(), text, word)
        owners = {b.get("owner") for b in self.moved["colliders"]}
        self.assertFalse(owners & {"kitchenette", "wardrobe", "sofa", "bed", "dining"})


if __name__ == "__main__":
    unittest.main()
