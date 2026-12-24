"""A view outside that agrees with the listing's photos: measuring neighbours, drawing and refusing.

Every number here is invented."""

import unittest
from math import atan2, degrees

import numpy as np

from foundation.exterior import build as outside
from foundation.exterior import generic, nearby, pano
from foundation.kit import blueprint

SIZE = (672, 504)
EYE, TARGET, FOV = [4.0, 1.5, 5.0], [3.2, 1.4, 1.0], 86.0
FACE = dict(storey_m=3.0, width_m=20, bays=[dict(kind="window", x=[2, 4]), dict(kind="recess", x=[8, 12])],
            paint=dict(wall=[90, 110, 150]))  # fmt: skip


def mark(point, camera):
    """Where a point of the world stands in the picture, as shares of its width and height."""
    d = np.array(point, float) - camera.eye
    z = d @ camera.forward
    return [0.5 + (d @ camera.side) / z / camera.wide / 2, 0.5 - (d @ camera.up) / z / camera.tall / 2]


def tower(camera, front=-30.0, storey=3.1, spread=(-14, 6), **more):
    runs = [{"photo": "a", "from": mark([x, 0, front], camera), "to": mark([x, 4 * storey, front], camera), "storeys": 4}
            for x in spread]  # fmt: skip
    return dict(name="tower", runs=runs, **more)


class Nearby(unittest.TestCase):
    def setUp(self):
        self.camera = nearby.Camera(EYE, TARGET, FOV, SIZE)

    def run_marks(self, *buildings, drop=50, **more):
        poses = [["a", EYE, TARGET, FOV], ["unused", EYE, TARGET, FOV]]
        return nearby.run(dict(buildings=list(buildings), **more), poses, {"a": SIZE}, drop)

    def test_a_storey_tells_the_distance(self):
        ends = dict(low=dict(photo="a", at=mark([-20, 3, -30], self.camera)), high=dict(photo="a", at=mark([9, 3, -30], self.camera)),
                    top=dict(photo="a", at=mark([0, 22, -30], self.camera)))
        anchor, (box,), (line,) = self.run_marks(tower(self.camera, face=1, **ends))
        self.assertEqual(anchor, EYE)
        self.assertAlmostEqual(line["distance_m"], 35, 0)
        self.assertEqual(line["guessed"], [])
        self.assertAlmostEqual(box["z"][1], -35, 0)
        np.testing.assert_allclose(box["x"], [-24, 5], atol=0.2)
        np.testing.assert_allclose(box["y"], [-51.5, 20.5], atol=0.2)
        self.assertEqual(box["face"], 1)

    def test_a_guess_is_called_one(self):
        _, (box,), (line,) = self.run_marks(tower(self.camera))
        self.assertEqual(len(line["guessed"]), 3)
        self.assertLess(box["x"][0], -14 - 4 - 10)
        self.assertGreater(box["x"][1], 6 - 4 + 10)

    def test_the_storey_sets_the_scale(self):
        _, _, (near,) = self.run_marks(tower(self.camera), storey_m=3.1)
        _, _, (far,) = self.run_marks(tower(self.camera), storey_m=3.41)
        self.assertAlmostEqual(far["distance_m"] / near["distance_m"], 1.1, 2)

    def test_a_front_that_stands_askew_is_mentioned(self):
        runs = [{"photo": "a", "from": mark([x, 0, z], self.camera), "to": mark([x, 12.4, z], self.camera), "storeys": 4}
                for x, z in ((-14, -20), (-2, -35))]
        _, _, (line,) = self.run_marks(dict(name="tower", runs=runs))
        self.assertIn("askew", " ".join(line["guessed"]))
        self.assertGreater(degrees(atan2(15, 12)), nearby.SKEW)

    def test_bad_marks_are_refused(self):
        slanted = tower(self.camera)
        slanted["runs"][0]["to"] = mark([4, 12.4, -30], self.camera)
        flat = tower(self.camera)
        flat["runs"][0]["to"] = flat["runs"][0]["from"]
        lost = tower(self.camera)
        lost["runs"][0]["photo"] = "b"
        lost["runs"].reverse()
        for wrong, text in ((slanted, "straight up"), (flat, "coincide"), (lost, "no pose")):
            with self.subTest(text), self.assertRaisesRegex(ValueError, text):
                self.run_marks(wrong)


class Outlook(unittest.TestCase):
    unit = dict(openings=[dict(id="window", kind="window", to_room="exterior"), dict(id="rail", kind="balcony_rail"),
                          dict(id="entry", kind="door", to_room="exterior"), dict(id="slider", kind="slider", to_room="balcony")])

    def said(self, photographed=True, **spec):
        base = dict(schema="mirasa.unit-exterior/1", mode="generic", **spec)
        return " ".join(outside.contradicted(self.unit, base, photographed))

    def seen(self, window, rail="unseen"):
        return [dict(opening="window", shows=window, photo="p1.jpg"), dict(opening="rail", shows=rail, photo="p2.jpg")]

    def test_every_opening_needs_a_word(self):
        self.assertIn("window, rail", self.said())
        self.assertEqual(self.said(photographed=False), "")
        self.assertEqual(self.said(seen=self.seen("open")), "")
        self.assertIn("does not look outside", self.said(seen=[*self.seen("open"), dict(opening="entry", shows="open", photo="x")]))
        self.assertIn("name the photo", self.said(seen=[dict(opening="window", shows="open"), dict(opening="rail", shows="unseen")]))

    def test_fields_cannot_stand_where_a_photo_shows_a_tower(self):
        self.assertIn("foundation.exterior.nearby", self.said(seen=self.seen("buildings")))
        self.assertEqual(self.said(seen=self.seen("buildings"), boxes=[dict(x=[0, 1], y=[0, 1], z=[0, 1])]), "")
        self.assertIn('"land": "city"', self.said(seen=self.seen("open", "city")))
        self.assertEqual(self.said(seen=self.seen("open", "city"), land="city"), "")

    def test_a_photographed_view_answers_for_itself(self):
        self.assertEqual(list(outside.contradicted(self.unit, dict(mode="pano"), True)), [])

    def test_faces_and_land_change_only_their_own_parts(self):
        plain = generic.illustration(None)
        dressed = generic.illustration(dict(faces=[FACE]))
        city = generic.illustration(dict(faces=[FACE], land="city"))
        self.assertTrue(np.array_equal(city, generic.illustration(dict(faces=[FACE], land="city"))), "drawn the same each time")
        for name, (x, y, w, h) in pano.REGIONS.items():
            part = np.s_[y : y + h, x : x + w]
            self.assertEqual(np.array_equal(plain[part], dressed[part]), name != "wing0", name)
            self.assertEqual(np.array_equal(dressed[part], city[part]), name in ("wing0", "wing1"), name)
        x, y, w, h = pano.REGIONS["wing0"]
        r, g, b = np.median(dressed[y : y + h // 2, x : x + w, :3].reshape(-1, 3), 0)
        self.assertGreater(b, r)

    def test_the_schema_takes_them(self):
        spec = dict(schema="mirasa.unit-exterior/1", mode="massing", anchor=EYE, land="city", faces=[FACE], seen=self.seen("buildings", "city"),
                    boxes=[dict(x=[-5, 5], z=[-40, -30], y=[-50, 20], face=0)])  # fmt: skip
        blueprint.schema.check(spec, blueprint.schema.exterior_schema())


if __name__ == "__main__":
    unittest.main()
