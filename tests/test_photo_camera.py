"""The camera behind a photo, found again from marks in an invented room."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from foundation.tools import camera as tool
from foundation.tools.camera import Home, Photo, fraction, project

SIZE = (1200, 800)
BOX = np.array([[0.0, 0.0], [4.0, 6.0]])
# A room of 4 by 6 m: a window, a table, a shelf and a door on three walls and the floor.
THINGS = [
    [0.8, 2.3, 0], [2.9, 2.3, 0], [2.9, 0.9, 0], [0.8, 0.9, 0],
    [1.5, 0.75, 2.2], [2.6, 0.75, 2.2], [2.6, 0.0, 3.0], [0, 1.6, 1.2], [4, 2.1, 1.0], [4, 0, 1.9],
]


def camera(eye=(2.7, 1.5, 5.2), look=(1.7, 1.1, 0), fov=62, roll=0.01):
    d = np.subtract(look, eye)
    focal = SIZE[1] / 2 / np.tan(np.radians(fov) / 2)
    return np.array([*eye, np.arctan2(d[0], -d[2]), np.arctan2(d[1], np.hypot(d[0], d[2])), roll, np.log(focal)])


def marked(q, noise=0.0, seed=4):
    at = project(q, np.array(THINGS, float), SIZE) + np.random.default_rng(seed).normal(0, noise, (len(THINGS), 2))
    return [(list(p), (m / SIZE).tolist()) for p, m in zip(THINGS, at)]


class PhotoCameraTest(unittest.TestCase):
    def test_finds_the_camera_without_a_guess(self):
        for eye, look, fov in (((2.7, 1.5, 5.2), (1.7, 1.1, 0), 62), ((0.6, 1.3, 5.6), (2.4, 1.0, 0), 50)):
            q = camera(eye, look, fov)
            for box in (BOX, None):
                got = Photo(SIZE, marked(q, 1.5), box=box).solve()
                self.assertLess(np.linalg.norm(np.subtract(got["eye"], eye)), 0.12, (eye, box, got))
                self.assertLess(abs(got["fov"] - fov), 2)
                self.assertEqual(got["notes"], [])

    def test_finds_an_unknown_height_and_measures(self):
        points = marked(camera(), 1.0)
        points[7][0][1] = "shelf"
        photo = Photo(SIZE, points, {"shelf": [1.2, 0.4]}, BOX)
        value, doubt = photo.solve()["unknown"]["shelf"]
        self.assertLess(abs(value - 1.6), 0.05)
        self.assertLess(doubt, 0.1)
        at, doubt = photo.measure(points[6][1], 1, 0.0)
        self.assertLess(np.linalg.norm(at - THINGS[6]), 0.08)
        self.assertLess(doubt.max(), 0.15)
        with self.assertRaisesRegex(ValueError, "in front"):
            photo.measure([0.5, 0.05], 1, 0.0)

    def test_doubt_covers_the_real_error(self):
        inside = 0
        for seed in range(12):
            got = Photo(SIZE, marked(camera(), 4, seed), box=BOX).solve()
            inside += bool((abs(np.subtract(got["eye"], camera()[:3])) < 3 * np.array(got["eye_doubt"])).all())
        self.assertGreaterEqual(inside, 11)

    def test_names_the_wrong_mark(self):
        for wrong in (1, 5, 8):
            points = marked(camera(), 1.0)
            points[wrong][1][0] += 0.12
            notes = " ".join(Photo(SIZE, points, box=BOX).solve()["notes"])
            self.assertIn(f"mark {wrong + 1} contradicts", notes)

    def test_says_when_the_marks_do_not_settle_it(self):
        far = [p for p in marked(camera(), 1.0) if p[0][2] == 0]
        got = Photo(SIZE, far).solve()
        self.assertTrue(got["notes"] or max(got["eye_doubt"]) < 0.25, got)
        points = marked(camera())
        points[7] = (["free", 1.6, 1.2], [None, points[7][1][1]])
        with self.assertRaisesRegex(ValueError, "at least four"):
            Photo(SIZE, points[:3])
        with self.assertRaisesRegex(ValueError, "disagree"):
            Photo(SIZE, points)
        with self.assertRaisesRegex(ValueError, "measurements for"):
            Photo(SIZE, [(["a", "b", "c"], p[1]) for p in points[:4]], dict(a=[1, 1], b=[1, 1], c=[1, 1]))

    def test_marks_are_shares_of_the_picture(self):
        for bad in ([640, 300], [0.5], [None, None], [None, 0.5]):
            with self.assertRaises(ValueError):
                fraction(bad)
        self.assertEqual(fraction([None, 0.5], blank=True), [None, 0.5])

    def test_places_by_name(self):
        home = Home.__new__(Home)
        home.frame = {"ceiling_height": 2.7, "rooms": [dict(id="living", min=[0, 0], max=[4, 2], floor_y=0.0),
                                                       dict(id="living", min=[1, 2], max=[3, 6], floor_y=0.0)]}
        home.openings = {"window": dict(wall_axis="z", center=2, width=1.5)}
        home.features = {"window": {"": []}, "vanity": {"": [], "basin": []}}
        clouds = {("window", ""): [[0, 0.6, 0], [4, 2.2, 0.1]], ("vanity", ""): [[1, 0, 1], [2, 0.9, 1.5]], ("vanity", "basin"): [[1.2, 0.8, 1], [1.6, 0.9, 1.4]]}
        home.points = lambda name, feature: np.array(clouds[name, feature], float)
        self.assertEqual(home.place(["living.max", "living.max", "living.mid"], {}), [4, 2.7, 3])
        # A curtain widens the drawn window, but not its frame.
        self.assertEqual(home.place(["window.min", "window.max", 0], {}), [1.25, 2.2, 0])
        self.assertEqual(home.place(["vanity/basin.max", "height", 1.0], {"height": [1, 1]}), [1.6, "height", 1.0])
        for bad in ("sofa.max", "vanity/tap.max", "vanity", "vanity.top"):
            with self.assertRaises(ValueError):
                home.place([bad, 0, 0], {})

    def test_from_marks_to_a_standpoint_for_the_player(self):
        home = Home.__new__(Home)
        home.frame = {"ceiling_height": 2.7, "rooms": [dict(id="living", min=[0, 0], max=[4, 6], floor_y=0.0)]}
        points = [dict(at=at, mark=mark) for at, mark in marked(camera(), 1.0)]
        points[9]["at"] = ["living.max", "living.min", 1.9]
        photo = dict(name="living", file="room.jpg", room="living", points=points,
                     measure=[dict(what="table foot", mark=points[6]["mark"], on=dict(y="living.min"))])
        with tempfile.TemporaryDirectory() as folder, patch.object(tool, "Home", lambda build: home):
            root = Path(folder)
            Image.new("RGB", SIZE, "grey").save(root / "room.jpg")
            report = tool.run(dict(photos=[photo]), None, root, root / "out")
            (name, eye, target, fov), = json.loads((root / "out/poses.json").read_text())
            self.assertEqual((name, eye), ("living", report["living"]["eye"]))
            self.assertLess(np.linalg.norm(np.subtract(eye, camera()[:3])), 0.1)
            self.assertLess(abs(fov - 62), 2)
            self.assertLess(np.linalg.norm(np.subtract(report["living"]["measured"][0]["at"], THINGS[6])), 0.08)
            with Image.open(root / "out/living.jpg") as rendered:
                self.assertEqual(rendered.size, SIZE)
            photo["points"][0]["mark"] = [640, 300]
            with self.assertRaisesRegex(ValueError, "living: a mark is a share"):
                tool.run(dict(photos=[photo]), None, root, root / "out")


if __name__ == "__main__":
    unittest.main()
