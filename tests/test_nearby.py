"""A view outside that agrees with the listing's photos: measuring neighbours, drawing and refusing.

Every number here is invented."""

import unittest
from math import atan2, degrees

import numpy as np

from foundation.atum.outlook import atlas, nearby, town
from foundation.atum.outlook import build as drawing
from foundation.exterior import build as outside
from foundation.kit import Scene, blueprint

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

    def test_a_court_on_the_ground_is_measured(self):
        """The camera must look down for this. A court of the wrong size says which elevation would be right."""
        eye, target = [4.0, 1.5, 5.0], [0.0, -20.0, -30.0]
        camera = nearby.Camera(eye, target, 60, SIZE)
        court = [(-20, -60), (-1.7, -60), (-1.7, -23.4), (-20, -23.4)]
        marks = dict(ground=[dict(kind="court", photo="a", at=[mark([x, -40, z], camera) for x, z in court])])
        poses = [["a", eye, target, 60]]
        (item,), (line,) = nearby.ground(marks, poses, {"a": SIZE}, 40, eye)
        np.testing.assert_allclose(np.array(item["corners"]) + [4, 5], court, atol=0.1)
        self.assertEqual(line["guessed"], [])
        _, (line,) = nearby.ground(marks, poses, {"a": SIZE}, 60, eye)
        self.assertIn("floor 40 m above", line["guessed"][0])
        marks["ground"][0]["at"][0] = [0.5, -0.2]
        with self.assertRaisesRegex(ValueError, "below the horizon"):
            nearby.ground(marks, poses, {"a": SIZE}, 40, eye)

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
        return [dict(opening="window", shows=window, photo="p1.jpg"), dict(opening="rail", shows=rail, photo="p2.jpg", below=[])]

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

    def test_what_lies_below_a_rail_is_named_and_drawn(self):
        seen = self.seen("open", "open")
        del seen[1]["below"]
        self.assertIn("under below", self.said(seen=seen))
        seen[1]["below"] = ["court", "houses"]
        court = dict(kind="court", corners=[[0, 0], [9, 0], [9, 20], [0, 20]])
        self.assertIn("shows court below rail", self.said(seen=seen))
        self.assertIn("shows houses below rail", self.said(seen=seen, ground=[court]))
        self.assertEqual(self.said(seen=seen, ground=[court], land="city"), "")

    def test_a_photographed_view_answers_for_itself(self):
        self.assertEqual(list(outside.contradicted(self.unit, dict(mode="pano"), True)), [])

    def test_faces_and_land_change_only_their_own_parts(self):
        plain = outside.picture(None)
        dressed = outside.picture(dict(faces=[FACE]))
        city = outside.picture(dict(faces=[FACE], land="city"))
        self.assertTrue(np.array_equal(city, outside.picture(dict(faces=[FACE], land="city"))), "drawn the same each time")
        for name, (x, y, w, h) in atlas.REGIONS.items():
            part = np.s_[y : y + h, x : x + w]
            self.assertEqual(np.array_equal(plain[part], dressed[part]), name != "wing0", name)
            self.assertEqual(np.array_equal(dressed[part], city[part]), name in ("wing0", "wing1"), name)
        self.assertEqual((dressed.shape[0], city.shape[0]), (1536, 1536))
        many = outside.picture(dict(faces=[FACE, FACE, FACE], land="city"))
        self.assertEqual(many.shape[0], 2048)
        self.assertTrue(np.array_equal(many[1536:], city[1024:]), "what lies on the ground looks the same in any atlas")
        x, y, w, h = atlas.REGIONS["wing0"]
        r, g, b = np.median(dressed[y : y + h // 2, x : x + w, :3].reshape(-1, 3), 0)
        self.assertGreater(b, r)

    def test_the_schema_takes_them(self):
        spec = dict(schema="mirasa.unit-exterior/1", mode="massing", anchor=EYE, land="city", faces=[FACE], seen=self.seen("buildings", "city"),
                    boxes=[dict(x=[-5, 5], z=[-40, -30], y=[-50, 20], face=0)])  # fmt: skip
        blueprint.schema.check(spec, blueprint.schema.exterior_schema())


class Ground(unittest.TestCase):
    """What a visitor sees on looking down."""

    def lay(self, **spec):
        drawn = []

        class Draw:
            def grid(self, group, p, uv, toward, normal=None, pull=True):
                drawn.append((np.asarray(p, float).reshape(-1, 3), np.asarray(normal, float)))

            quad = lambda self, group, p, box, toward, normal=None, pull=True: self.grid(group, p, None, toward, normal)  # noqa: E731

        home = town.rectangle((-5, 5), (0, 12))
        town.lay(Draw(), spec, lambda name, *box: (0, 0, 1, 1), "near", -50, lambda p: p[:, 1] < 0, home)
        return drawn

    def standing(self, drawn):
        return [p for p, _ in drawn if p[:, 1].max() > -48]

    def test_houses_keep_clear_of_what_the_photos_show(self):
        court = [[-40, -110], [-20, -110], [-20, -74], [-40, -74]]
        box = dict(x=[10, 40], z=[-90, -60], y=[-50, 30])
        drawn = self.standing(self.lay(land="city", boxes=[box], ground=[dict(kind="court", corners=court)]))
        self.assertGreater(len(drawn), 500)
        middles = np.array([p.mean(0)[[0, 2]] for p in drawn])
        for shape in (court, town.rectangle(box["x"], box["z"])):
            self.assertFalse(town.within(middles, np.array(shape, float)).any())
        self.assertGreater(np.linalg.norm(middles, axis=1).min(), 14)
        self.assertLess(middles[:, 1].max(), 8, "nothing behind the home")

    def test_a_road_has_cars_and_may_stand_on_piers(self):
        road = [[-30, -150], [70, -150], [70, -136], [-30, -136]]
        flat = self.lay(ground=[dict(kind="road", corners=road)])
        cars = [p for p, _ in flat if p[:, 1].min() > -49.7 and np.ptp(p[:, 0]) < 13]
        self.assertGreater(len(cars), 4)
        for p in cars:
            self.assertTrue(town.within(p[:, [0, 2]], np.array(road, float) * [1.02, 1]).all(), p)
        high = self.lay(ground=[dict(kind="road", corners=road, height=9)])
        self.assertLess(np.concatenate([p for p, _ in high])[:, 1].min(), -49.9, "piers reach the ground")
        self.assertAlmostEqual(max(p[:, 1].max() for p, _ in high), -50 + 0.2 + 9 + 1.45, delta=1.7)

    def test_a_yard_is_full_of_vehicles_inside_its_fence(self):
        yard = [[-60, -140], [0, -140], [0, -80], [-60, -80]]
        drawn = self.lay(ground=[dict(kind="yard", corners=yard)])
        parked = [p for p, _ in drawn if np.ptp(p[:, 0]) < 12 and np.ptp(p[:, 2]) < 12]
        self.assertGreater(len(parked), 60)
        self.assertGreater(np.concatenate(parked)[:, 0].min(), -66)

    def test_the_same_town_each_time(self):
        one, two = (self.lay(land="city") for _ in range(2))
        self.assertEqual(len(one), len(two))
        self.assertTrue(all(np.array_equal(a[0], b[0]) for a, b in zip(one, two)))

    def test_nothing_is_drawn_that_nobody_asked_for(self):
        self.assertEqual(self.lay(), [])
        self.assertFalse(self.standing(self.lay(ground=[dict(kind="water", corners=[[0, -20], [30, -20], [30, -90]])])))
        self.assertTrue(self.standing(self.lay(ground=[dict(kind="trees", corners=[[0, -20], [40, -20], [40, -90]])])))

    def test_the_country_reaches_the_hills_behind_whatever_stands_on_it(self):
        drawn = []

        class Draw:
            def grid(self, group, p, uv, toward, normal=None, pull=True):
                p = np.asarray(p, float).reshape(-1, 3)
                drawn.append((p, pull))

            quad = lambda self, group, p, box, toward, normal=None, pull=True: self.grid(group, p, None, toward, normal, pull)  # noqa: E731

        town.lay(Draw(), {}, lambda name, *box: (0, 0, 1, 1), "near", -50, lambda p: p[:, 1] < 0, town.rectangle((-5, 5), (0, 12)), country=True)
        land = np.concatenate([p for p, pull in drawn if not pull])
        flat = np.hypot(land[:, 0], land[:, 2])
        self.assertLess(flat[flat > town.BEHIND].max(), drawing.RADIUS)
        # The lowest angle under which land is still seen is nearly level.
        self.assertGreater((land[flat > 1, 1] / flat[flat > 1]).max(), -50 / 2800)
        rows = [p for p, pull in drawn if pull]
        self.assertGreater(len(rows), 60)
        self.assertLess(max(np.hypot(*drawing.nearer(p)[:, [0, 2]].T).max() for p in rows), town.BEHIND)
        away = np.array([town.BEHIND + 1, 300, 1000, 3000.0])
        p = town.beyond(np.stack([away, -0 * away - 50, 0 * away], -1))
        # One wall of ground behind all that stands. What lies on it is painted in order.
        np.testing.assert_allclose(p[:, 0], town.BEHIND)
        np.testing.assert_allclose(p[:, 1] / p[:, 0], -50 / away)

    def test_a_low_neighbour_has_a_roof_and_its_own_number_of_storeys(self):
        def draw(**more):
            quads = []

            class Draw(drawing.Planes):
                def __init__(self):
                    self.atlas = atlas.regions({})

                def quad(self, group, corners, box, toward, normal=None, pull=True):
                    if group == drawing.NEAR:
                        quads.append((np.array(corners, float).reshape(4, 3), box, normal))

            box = dict(x=[-60, -20], z=[-80, -60], y=[-60, -20], face=0) | more
            drawing.massing(Draw(), dict(boxes=[box], faces=[dict(FACE, storey_m=4)]), 50)
            return quads

        flat = draw()
        points = np.concatenate([p for p, *_ in flat])
        self.assertAlmostEqual(points[:, 1].min(), -50, msg="no foot below the ground")
        self.assertAlmostEqual(points[:, 1].max(), -20 + 2.6)
        self.assertTrue(any(np.ptp(p[:, 1]) == 0 and abs(p[0, 1] + 20) < 1e-9 for p, *_ in flat), "a roof")
        # 30 metres are eight storeys of 4: two whole pictures, one after the other.
        self.assertEqual(len({round(p[:, 1].min(), 3) for p, *_ in flat if abs(np.ptp(p[:, 1]) - 15) < 1e-6}), 2)
        self.assertFalse(any(np.ptp(p[:, 1]) == 0 for p, *_ in draw(y=[-50, 60])), "nobody sees the roof of a tower")
        for ridges in (1, 3):
            folded = np.concatenate([p for p, *_ in draw(roof=dict(rise=5, ridges=ridges))])
            top = folded[folded[:, 1] > -15.01]
            self.assertAlmostEqual(top[:, 1].max(), -15)
            self.assertEqual(len({round(v, 3) for v in top[:, 2 if ridges == 1 else 0]}), ridges)

    def test_pitches_turn_with_their_longer_side(self):
        for kind in ("pitch", "basketball"):
            for corners in ([[0, -20], [40, -20], [40, -42], [0, -42]], [[0, -20], [22, -20], [22, -60], [0, -60]]):
                drawn = []

                class Draw:
                    def grid(self, group, p, uv, toward, normal=None, pull=True):
                        drawn.append((p, uv))

                town.lay(Draw(), dict(ground=[dict(kind=kind, corners=corners)]), lambda name, *box: (0, 0, 1, 1), "near", -50, lambda p: p[:, 1] < 0, town.rectangle((-5, 5), (0, 12)))
                (p, uv), = drawn
                along = p[0, -1] - p[0, 0]
                self.assertAlmostEqual(np.linalg.norm(along), 40)
                self.assertEqual(uv[0, -1, 0] - uv[0, 0, 0], 1)

    def test_far_neighbours_stay_in_order_inside_the_backdrop(self):
        away = np.array([20, 109, 111, 150, 300, 900.0])
        p = drawing.nearer(np.stack([away * 0.6, away * 0.1, -away * 0.8], 1))
        far = np.linalg.norm(p[:, [0, 2]], axis=1)
        self.assertTrue((np.diff(far) > 0).all() and far[-1] < drawing.RADIUS)
        np.testing.assert_allclose(p[:, 0] / p[:, 2], -0.75)
        np.testing.assert_allclose(p[:, 1] / far, 0.1)
        np.testing.assert_allclose(far[:2], away[:2])


class Handed(unittest.TestCase):
    """What Mirasa hands to Atum World's outlook, and what it does with the answer."""

    unit = dict(unit=dict(elevation_m=48), rooms=[dict(id="living", min=[2, -3], max=[8, 3])],
                openings=[dict(id="window", kind="window", wall_axis="z", wall_coord=-3, center=5, from_room="living", to_room="exterior")])  # fmt: skip
    bounds = dict(min=[2, -3], max=[8, 3])

    def scene(self):
        s = Scene()
        s.spec["bounds"] = self.bounds
        return s

    def test_the_plan_is_measured_from_the_eye(self):
        got = outside.plan(self.scene(), self.unit, dict(mode="massing", anchor=[5, 1.5, -2], land="city", note="private", seen=[]))
        self.assertEqual((got["anchor"], got["height"], got["land"]), ([5, 1.5, -2], 49.5, "city"))
        self.assertEqual(got["home"], [[-3, -1], [3, -1], [3, 5], [-3, 5]])
        self.assertEqual(got["windows"], [dict(at=[0, -1], way=[0, -1])])
        self.assertFalse({"note", "seen", "mode"} & set(got), "nothing about the listing goes into the view")

    def test_the_ground_keeps_its_order_in_the_file(self):
        """Its pieces share one plane, so each must come after the ones it covers."""
        s, said = self.scene(), []
        spec = dict(mode="generic", anchor=[5, 1.5, -2], ground=[dict(kind="lawn", corners=[[-30, -90], [30, -90], [30, -40], [-30, -40]]),
                                                                   dict(kind="court", corners=[[-9, -80], [9, -80], [9, -44], [-9, -44]])])  # fmt: skip
        view = outside.drawn(s, self.unit, spec, said.append)
        kept = [p for g, m, p, _ in s.walk() if m == "exterior.ground"]
        self.assertEqual([id(p) for p in kept], [id(p) for p in view.parts["ground"]])
        self.assertEqual({g for g in s.parts if g.startswith("Exterior")}, {"ExteriorFar", "ExteriorGround", "ExteriorNear", "ExteriorPlain"})
        self.assertTrue(np.array_equal(view.picture, outside.picture(spec)), "gate P4 draws the same picture")

    def test_a_view_that_cannot_be_is_refused_in_words(self):
        spec = dict(mode="massing", anchor=[5, 1.5, -2], boxes=[dict(x=[-4, 4], z=[-4, 4], y=[-49, 20])])
        with self.assertRaisesRegex(ValueError, "exterior.json: .*stands around the anchor"):
            outside.drawn(self.scene(), self.unit, spec, print)


if __name__ == "__main__":
    unittest.main()
