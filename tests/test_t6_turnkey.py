"""What a new home needs beyond the first one: the trace, and tools that say what is wrong.

Run: python -m unittest tests.test_t6_turnkey
"""

import json
import re
import subprocess
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from foundation.acceptance import run
from foundation.exterior import align, pano, project
from foundation.exterior import build as outside
from foundation.kit import blueprint, light
from foundation.atum.interior.registry import ARCHETYPES
from foundation.kit.scene import Scene
from foundation.materials import palette
from pipeline import doorway_clips
from pipeline.blueprint import _free_spot
from pipeline.unit_trace import convert

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / "skills/mirasa-apartment-reconstruction"


def example():
    return json.loads((SKILL / "templates/trace.json").read_text())


def traced(unit, scale=0.02, origin=(40, 30)):
    """The trace that a blueprint would have come from."""
    unit = deepcopy(unit)
    px = lambda v, axis: v / scale + origin[axis]  # noqa: E731
    point = lambda p: [px(p[0], 0), px(p[1], 1)]  # noqa: E731
    eye = lambda p: [px(p[0], 0), p[1], px(p[2], 1)]  # noqa: E731
    unit["schema"] = "mirasa.unit-trace/1"
    unit["trace"] = dict(origin=list(origin), scale=dict(metres_per_pixel=scale))
    for room in unit["rooms"]:
        rects = room.pop("rects", None) or [dict(min=room.pop("min"), max=room.pop("max"))]
        room["boxes"] = [[*point(r["min"]), *point(r["max"])] for r in rects]
        if "label_pos" in room:
            room["label_pos"] = point(room["label_pos"])
        for part in room.get("soffits", []):
            part.update(min=point(part["min"]), max=point(part["max"]))
        light = room.get("lighting", {})
        if isinstance(light.get("downlights"), list):
            light["downlights"] = [point(p) for p in light["downlights"]]
        for strip in light.get("strips", []):
            strip.update({"from": eye(strip["from"]), "to": eye(strip["to"])})
    for op in unit["openings"]:
        i = "xz".index(op["wall_axis"])
        c, w = op.pop("center"), op.pop("width")
        op["span"] = [px(c - w / 2, 1 - i), px(c + w / 2, 1 - i)]
        op["wall_coord"] = px(op["wall_coord"], i)
    for item in [*unit["fixtures"], *unit.get("props", [])]:
        if "pos" in item:
            item["at"] = point(item.pop("pos"))
    for view in unit["tour"]["views"]:
        view.update(eye=eye(view["eye"]), target=eye(view["target"]))
    unit["tour"]["walks"] = [[point(p) for p in walk] for walk in unit["tour"].get("walks", [])]
    return unit


class Trace(unittest.TestCase):
    def close(self, a, b, at=""):
        if isinstance(a, dict) and isinstance(b, dict):
            self.assertEqual(set(a), set(b), at)
            for k in a:
                self.close(a[k], b[k], f"{at}.{k}")
        elif isinstance(a, list) and isinstance(b, list):
            self.assertEqual(len(a), len(b), at)
            for i, pair in enumerate(zip(a, b)):
                self.close(*pair, f"{at}[{i}]")
        elif isinstance(a, float) or isinstance(b, float):
            self.assertAlmostEqual(a, b, 4, at)
        else:
            self.assertEqual(a, b, at)

    def test_the_example_is_a_valid_home(self):
        unit, assumed = convert(example())
        self.assertEqual(4, blueprint.validate(unit)["rooms"])
        self.assertNotIn("bath_door", {r.get("opening") for r in assumed})
        self.assertIn("entry", {r.get("opening") for r in assumed})
        self.assertEqual({"assumed"}, {r["confidence"] for r in assumed})

    def test_a_trace_can_say_all_that_a_blueprint_can(self):
        for name in ("demo-studio-a", "zr3-1615"):
            with self.subTest(name):
                unit = json.loads((ROOT / f"units/{name}/blueprint.json").read_text())
                again, assumed = convert(traced(unit))
                self.assertEqual([], assumed)
                for part in ("unit", "shell", "rooms", "openings", "fixtures", "props", "tour"):
                    self.close(unit[part], again[part], part)
                self.assertEqual(unit["evidence"]["handedness"], again["evidence"]["handedness"])

    def test_nothing_is_implied(self):
        source = example()
        unit, _ = convert(source)
        for part in ("fixtures", "props", "openings", "rooms"):
            self.assertEqual([i["id"] for i in source[part]], [i["id"] for i in unit[part]])

    def test_a_soffit_is_traced_in_pixels(self):
        source = example()
        room = source["rooms"][0]
        left, top, right, bottom = room["boxes"][0]
        room["soffits"] = [dict(min=[left, top], max=[right, (top + bottom) / 2], height=2.4)]
        made = convert(source)[0]["rooms"][0]
        rect = made.get("rects", [made])[0]
        part = made["soffits"][0]
        self.assertEqual(part["min"], rect["min"])
        self.assertEqual(part["max"][0], rect["max"][0])
        self.assertEqual(part["height"], 2.4)

    def test_scales(self):
        source = example()
        source["trace"]["scale"]["dimensions"] = "measured"
        self.assertEqual("measured", convert(source)[0]["evidence"]["scale"]["method"])
        wide = convert(source)[0]["rooms"][0]["max"][0]
        area = sum((b[2] - b[0]) * (b[3] - b[1]) for r in source["rooms"] for b in r["boxes"]) * 0.02**2
        for scale in (dict(area_m2=area), dict(metres_per_pixel=0.02)):
            source["trace"]["scale"] = scale
            self.assertAlmostEqual(wide, convert(source)[0]["rooms"][0]["max"][0], 4)
        source["trace"]["scale"] = dict(area_m2=area, metres_per_pixel=0.02)
        with self.assertRaisesRegex(ValueError, "needs one of"):
            convert(source)
        source["trace"]["scale"] = dict(area_m2=area, dimensions="measured")
        with self.assertRaisesRegex(ValueError, "measured line"):
            convert(source)

    def test_keep_retains_size_and_takes_proof_for_a_new_opening(self):
        source = example()
        kept, _ = convert(source)
        kept["openings"] = [op for op in kept["openings"] if op["id"] != "bath_door"]
        kept["evidence"]["handedness"] = [r for r in kept["evidence"]["handedness"] if r.get("opening") != "bath_door"]
        del source["fixtures"][1]["size"]
        unit, missing = convert(source, kept)
        blueprint.validate(unit)
        self.assertEqual([], missing)
        self.assertEqual([0.1, 1.23], unit["fixtures"][1]["size"])
        self.assertIn(source["evidence"]["handedness"][0], unit["evidence"]["handedness"])

    def test_keep_moves_walls_and_leaves_the_review(self):
        source = example()
        kept, _ = convert(source)
        kept["fixtures"][0]["label"] = "Reviewed"
        kept["evidence"]["handedness"][0]["sources"] = [dict(photo="Bath.jpg")]
        source["fixtures"][0]["box"][1] += 10
        source["fixtures"][0]["label"] = "Traced"
        unit, assumed = convert(source, kept)
        self.assertEqual("Reviewed", unit["fixtures"][0]["label"])
        self.assertAlmostEqual(kept["fixtures"][0]["pos"][1] + 0.1, unit["fixtures"][0]["pos"][1])
        self.assertEqual([dict(photo="Bath.jpg")], unit["evidence"]["handedness"][0]["sources"])
        self.assertEqual([], assumed)

    def test_mistakes_are_named(self):
        def broken(change, message):
            source = example()
            change(source)
            with self.assertRaisesRegex(ValueError, message):
                convert(source)

        broken(lambda s: s["openings"][0]["span"].reverse(), "entry: span")
        broken(lambda s: s["rooms"][1]["boxes"][0].reverse(), "bedroom: a box")
        broken(lambda s: s["fixtures"][0].pop("box"), "sofa: give box")
        broken(lambda s: s.update(ceiling_height=2.8), "no \\['ceiling_height'\\]")


class View(unittest.TestCase):
    camera = project.Camera((1280, 960), 640, yaw_deg=-7, pitch_deg=-36, roll_deg=1.5)

    def edge(self, a, b):
        u, v, ok = self.camera.pixels(np.array([a, b], float))
        self.assertTrue(ok.all(), (a, b))
        return [u[0], v[0], u[1], v[1]]

    def test_a_camera_is_found_from_straight_edges(self):
        lines = dict(
            vertical=[self.edge((x, -20, z), (x, -40, z)) for x, z in [(-15, -30), (-15, -45), (14, -30), (14, -50)]],
            out=[self.edge((x, -49, -30), (x, -49, -60)) for x in (-10, -3, 6)],
        )
        found, errors = align.solve((1280, 960), lines)
        self.assertLess(abs(errors).max(), 0.1)
        self.assertAlmostEqual(640, found["focal_px"], delta=1)
        for name, want in zip(("yaw_deg", "pitch_deg", "roll_deg"), self.camera.pose):
            self.assertAlmostEqual(want, found[name], delta=0.05)
        with self.assertRaisesRegex(ValueError, "at least two vertical"):
            align.solve((1280, 960), dict(out=lines["out"]))

    def test_a_pixel_is_measured_on_the_ground_and_on_a_wing(self):
        spec = dict(drop_m=49, wings=[dict(x=-15, side="left")])
        u, v, _ = self.camera.pixels(np.array([(4, -49, -55), (-15, -20, -40)], float))
        self.assertEqual(dict(x=4.0, z=-55.0), align.measure(spec, self.camera, (u[0], v[0]))["ground"])
        self.assertEqual(dict(y=-20.0, z=-40.0), align.measure(spec, self.camera, (u[1], v[1]))["wing left"])

    def test_a_turning_clip_is_followed(self):
        rng = np.random.default_rng(3)
        az, el, size = (-75, 75), (-60, 40), (1000, 666)
        world = project.blur(rng.random((size[1], size[0], 1)).astype("f4"), 2) * 4

        def shot(camera):
            y, x = np.mgrid[0 : camera.size[1], 0 : camera.size[0]]
            d = align.world(camera, np.stack([x, y], -1))
            a, e = np.degrees(np.arctan2(d[..., 0], -d[..., 2])), np.degrees(np.arcsin(d[..., 1]))
            grey = project.sample(world, (a - az[0]) / 150 * size[0] - 0.5, (el[1] - e) / 100 * size[1] - 0.5)
            return np.repeat(grey, 3, 2)

        still = project.Camera((640, 480), 400, pitch_deg=-10)
        true = [project.Camera((320, 480), 420, yaw_deg=2 + 2.5 * i, pitch_deg=-8, roll_deg=0) for i in range(3)]
        placed = project.Camera((320, 480), 420, yaw_deg=1, pitch_deg=-7.4)
        shots = [(i, shot(c), placed if not i else None) for i, c in enumerate(true)]
        found = align.track(shots, (shot(still), still), say=lambda *_: None)
        self.assertEqual({0, 1, 2}, set(found))
        for i, camera in enumerate(true):
            self.assertAlmostEqual(camera.pose[0], found[i][0].pose[0], delta=0.4)
            self.assertAlmostEqual(camera.pose[1], found[i][0].pose[1], delta=0.4)

    def test_lists_that_run_backwards_are_refused(self):
        spec = json.loads((ROOT / "units/zr3-1615/exterior.json").read_text())

        def refused(change, message):
            wrong = deepcopy(spec)
            change(wrong)
            with tempfile.TemporaryDirectory() as folder:
                (Path(folder) / "exterior.json").write_text(json.dumps(wrong))
                with self.assertRaisesRegex(blueprint.UnitError, message):
                    blueprint.exterior(folder)

        refused(lambda s: s["ground"]["field"]["walls"][0]["line"].reverse(), "z must rise")
        refused(lambda s: s["far"]["skyline"].reverse(), "azimuth must rise")
        refused(lambda s: s["wings"][0].update(side="right"), "left wing")
        refused(lambda s: s["wings"][0]["bays"][0]["z"].reverse(), "wing z")
        refused(lambda s: s["far"]["elevation"].reverse(), "elevation")
        refused(lambda s: s["sources"]["pan"]["frames"][0].__setitem__(0, 1.5), "frame indices")

    def test_grid_never_substitutes_the_first_pose(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            spec = json.loads((ROOT / "units/zr3-1615/exterior.json").read_text())
            spec["sources"]["pan"]["file"] = "sample.mp4"
            (root / "sample.mp4").touch()
            (root / "exterior.json").write_text(json.dumps(spec))
            result = subprocess.run([sys.executable, "-m", "foundation.exterior.align", "grid", "--unit", folder,
                                     "--media", folder, "--out", root / "grid.png", "--source", "pan", "--frame", "999"],
                                    cwd=ROOT, capture_output=True, text=True)
            self.assertIn("frame 999 has no pose", result.stderr)


class Sides(unittest.TestCase):
    """A view filmed past louvres, on a side of the home that the front picture does not show."""

    size, focal, dark = (240, 424), 420, 60

    @classmethod
    def setUpClass(cls):
        rng = np.random.default_rng(5)
        fine = project.blur(rng.random((900, 1500, 1)).astype("f4"), 2)
        cls.world = np.repeat(np.clip((fine - 0.5) * 3 + 0.55, 0.12, 1), 3, 2)
        true = [(6 + 1.5 * i, -9 + 0.4 * (i % 3), 0.3 * (i % 2)) for i in range(9)]
        cls.true = [project.Camera(cls.size, cls.focal, (0, 0), *pose) for pose in true]

    def view(self, d):
        a, e = np.degrees(np.arctan2(d[..., 0], -d[..., 2])), np.degrees(np.arcsin(d[..., 1]))
        return project.sample(self.world, (a + 75) * 10, (45 - e) * 10)

    def shot(self, i):
        """The far field, and level bars half a metre away that shift as the phone moves."""
        camera = self.true[i]
        y, x = np.mgrid[0 : camera.size[1], 0 : camera.size[0]]
        d = align.world(camera, np.stack([x, y], -1))
        rise = d[..., 1] / -d[..., 2] * 0.5 + 0.011 * i
        bar = (rise / 0.138) % 1 < 0.36
        return np.where(bar[..., None], 0.004, self.view(d)).astype("f4")

    def test_a_frame_is_squared_to_its_bars(self):
        camera = self.true[4]
        yaw, pitch, _ = camera.pose
        u, v, _ = camera.pixels(project.directions(np.linspace(yaw - 10, yaw + 10, 401), np.zeros(401)))
        horizon = np.interp(self.size[0] / 2, u, v)
        found, error = align.square_to(self.shot(4), self.focal, self.dark, horizon)
        self.assertLess(error, 1)
        for want, got in zip(camera.pose, found.pose):
            self.assertAlmostEqual(want, got, delta=0.6)
        with self.assertRaisesRegex(ValueError, "by hand"):
            align.square_to(np.ones((*self.size[::-1], 3), "f4"), self.focal, self.dark, horizon)

    def test_the_view_is_followed_past_the_bars_and_shown_without_them(self):
        images = [self.shot(i) for i in range(9)]
        shots = [(i, im, self.true[4] if i == 4 else None) for i, im in enumerate(images)]
        found = align.follow(shots, self.dark, say=lambda *_: None)
        self.assertEqual(set(range(9)), set(found))
        for i, camera in enumerate(self.true):
            for want, got in zip(camera.pose, found[i][0].pose):
                self.assertAlmostEqual(want, got, delta=0.12)
        side = dict(azimuth=[2, 20], elevation=[-22, 4], haze=[8, 9], source=dict(bars_below=self.dark))
        strip, missing = pano.side_view(side, [(images[i], found[i][0]) for i in range(9)])
        self.assertLess(missing, 0.02)
        rgb = np.swapaxes(strip[..., :3], 0, 1)
        want = self.view(project.strip(side["azimuth"], side["elevation"], rgb.shape[1::-1]))
        ratio = np.median(rgb / want)
        self.assertLess(np.quantile(abs(rgb / ratio - want), 0.97), 0.12)

    def test_a_pan_alone_tells_its_focal_length(self):
        # A phone turning by 40 degrees over a clear rail.
        shots = []
        for i in range(4):
            camera = project.Camera(self.size, self.focal, (0, 0), 6 * i - 9, 0.5 * (i % 3), 0.4 * (i % 2))
            y, x = np.mgrid[0 : camera.size[1], 0 : camera.size[0]]
            shots.append((i, self.view(align.world(camera, np.stack([x, y], -1))), None))
        said = []
        best = align.focal_of(shots, self.dark, 0.7 * self.focal, 1.5 * self.focal, 5, say=said.append)
        self.assertIsNotNone(best, "\n".join(said))
        self.assertAlmostEqual(1, best / self.focal, delta=0.08, msg="\n".join(said))
        with patch.object(align, "follow", lambda shots, *_: {i: (None, 1.0 + shots[2][2].f / 99) for i in range(4)}):
            self.assertIsNone(align.focal_of(shots, self.dark, 300, 500, 5, say=said.append))

    def test_a_mask_may_hold_for_some_frames_only(self):
        """The window's own frame moves through a pan, so it is cut out frame by frame."""
        with tempfile.TemporaryDirectory() as name:
            clip = Path(name) / "clip.mkv"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=white:s=64x48:r=4:d=1", "-c:v", "ffv1", str(clip)],
                           check=True)
            source = dict(size=[64, 48], start_s=0, rate=4, focal_px=60, frames=[[i, 0, 0, 0] for i in range(4)],
                          mask=[[0, 0, 0.25, 1], [0.5, 0, 1, 1, 1, 2]])
            lit = [image[24, :, 0] > 0.5 for image, _ in pano.stills(source, clip)]
        for i, row in enumerate(lit):
            self.assertFalse(row[:16].any())
            self.assertTrue(row[16:32].all())
            self.assertEqual(bool(row[32:].any()), i in (0, 3))

    def test_a_missing_browser_driver_is_named_before_the_long_steps(self):
        said = []
        with patch.object(run, "DRIVER", Path("/nowhere")), tempfile.TemporaryDirectory() as name:
            answers = run.run(name, only={"live", "wire"}, say=lambda text, **_: said.append(text))
        self.assertIn("npm ci", said[0])
        self.assertTrue(all("npm ci" in answer for answer in answers.values()), answers)

    def test_the_foot_of_a_strip_is_soft(self):
        """The scene runs the last row on down, where a sharp row would draw stripes."""
        rows, wide = 60, 400
        stripes = np.repeat((np.arange(wide) // 5 % 2).astype("f4")[None, :, None], rows, 0).repeat(3, 2)
        above = np.linspace(12, 0, rows)
        soft = pano.foot(stripes, above, 10, 5)
        self.assertTrue((soft[above >= 5] == stripes[above >= 5]).all())
        self.assertLess(soft[-1].std(), 0.02)
        self.assertAlmostEqual(float(soft[-1].mean()), 0.5, delta=0.02)
        broad = np.repeat((np.arange(wide) // 50 % 2).astype("f4")[None, :, None], rows, 0).repeat(3, 2)
        self.assertLess(pano.foot(broad, above, 10, 5)[-1].std(), 0.1)

    def unit(self):
        openings = [
            dict(id="front", kind="window", wall_axis="z", wall_coord=0, center=2, width=2),
            dict(id="louvre", kind="louver", wall_axis="x", wall_coord=5, center=3, width=1.5),
            dict(id="between", kind="door", wall_axis="x", wall_coord=2, center=3, width=1, to_room="b"),
        ]
        return dict(openings=openings)

    def test_a_side_faces_its_wall_and_shows_only_through_it(self):
        spec = dict(openings=["louvre"], heading_deg=90)
        self.assertEqual([0, 5, 2.0, 4.0], outside.portal(self.unit(), spec))
        planes = outside.Planes(Scene(), [5, 1.5, 3], heading=90)
        np.testing.assert_allclose(planes.turn @ [0, 0, -1], [1, 0, 0], atol=1e-9)
        np.testing.assert_allclose(planes.turn @ [1, 0, 0], [0, 0, 1], atol=1e-9)

    def test_an_opening_is_named_once_and_lies_in_the_wall_it_faces(self):
        def refused(message, **spec):
            with self.assertRaisesRegex(blueprint.UnitError, message):
                blueprint.outlook(self.unit(), dict(mode="pano", **spec))

        blueprint.outlook(self.unit(), dict(mode="pano", sides=[dict(openings=["louvre"], heading_deg=90)]))
        refused("not an opening to the outside", sides=[dict(openings=["between"], heading_deg=90)])
        refused("across z", sides=[dict(openings=["louvre"], heading_deg=180)])
        refused("one wall", sides=[dict(openings=["louvre", "front"], heading_deg=90)])
        refused("not both", sides=[dict(openings=["louvre"], heading_deg=90)],
                illustrated=[dict(opening="louvre", why="x")])

    def test_a_home_with_sides_only_has_a_small_atlas(self):
        size = lambda *a: pano.regions(*a)[1]  # noqa: E731
        self.assertEqual((2048, 1024), size(dict(mode="strips", sides=[{}, {}])))
        self.assertEqual((2048, 1536), size(dict(mode="pano", sides=[{}])))
        self.assertEqual((2048, 1024), size(None))

    def test_a_whole_front_gets_a_wide_strip_that_several_walls_share(self):
        wide = dict(openings=["a"], heading_deg=0, anchor=[0, 1.5, 0], wide=True, azimuth=[-60, 60],
                    elevation=[-30, 15], haze=[13, 14], distance_m=300, source={})
        again = dict(openings=["b"], heading_deg=0, anchor=[5, 1.5, 1], like=0)
        spec = dict(mode="strips", sides=[wide, again])
        at, size = pano.regions(spec)
        self.assertEqual((2048, 1024), size)
        self.assertEqual({"side0": (0, 0, 2048, 1024)}, at)
        self.assertEqual([[0, 1.5, 0], [5, 1.5, 1]], [s["anchor"] for s in pano.like(spec)])
        self.assertEqual(wide["azimuth"], pano.like(spec)[1]["azimuth"])
        # A picture that is red at the left and bright at the top keeps both in the scene.
        camera = project.Camera((400, 200), 200, (0, 0), 0, 0, 0)
        shot = np.full((200, 400, 3), 0.2, "f4")
        shot[:, :200, 0], shot[:60] = 0.8, 0.9
        strip, _ = pano.side_view(dict(wide, azimuth=[-40, 40], elevation=[-20, 20]), [(shot, camera)] * 3)
        self.assertEqual((1008, 2032), strip.shape[:2])
        self.assertGreater(strip[700, 400, 0], 2 * strip[700, 1600, 0])
        self.assertGreater(strip[100, 1600, 1], 2 * strip[900, 1600, 1])
        for i in (0, 1):
            s = Scene()
            outside.side(outside.Planes(s, [0, 0, 0], (at, size), 0, "B"), pano.like(spec)[i], i)
            piece = s.parts["ExteriorFarB"]["exterior.farB"][0]
            high = piece[0][:, 1] > outside.RADIUS * np.tan(np.radians(14))
            self.assertLess(piece[2][high][:, 1].max(), 0.02)
            left = np.degrees(np.arctan2(piece[0][:, 0], -piece[0][:, 2]))
            self.assertLess(abs(piece[2][abs(left + 60) < 0.1][:, 0] - 8 / 2048).max(), 0.02)
        with self.assertRaisesRegex(blueprint.UnitError, "earlier"):
            with tempfile.TemporaryDirectory() as name:
                bad = dict(schema="mirasa.unit-exterior/1", mode="strips", drop_m=9, sides=[dict(again, like=1), again])
                (Path(name) / "exterior.json").write_text(json.dumps(bad))
                blueprint.exterior(Path(name))


class Colours(unittest.TestCase):
    def test_pixel_coordinates_cannot_silently_sample_the_whole_image(self):
        with self.assertRaisesRegex(ValueError, "fractions"):
            palette.pixels(Image.new("RGB", (24, 24)), [[0, 0], [24, 0], [24, 24]])

    def test_match_cannot_fall_through_to_sample(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            Image.new("RGB", (24, 24), "white").save(root / "tile.png")
            path, marks = root / "palette.json", root / "marks.json"
            marks.write_text("{}")
            mark = dict(photo="tile.png", polygon=[[0, 0], [1, 0], [1, 1], [0, 1]])
            role = {"class": "plank", "sample": mark, "base_rgb": [100, 110, 120]}
            path.write_text(json.dumps(dict(schema=palette.SCHEMA, roles={"floor.main": role})))
            before = path.read_bytes()
            result = subprocess.run([sys.executable, "-m", "foundation.materials.palette", "match", "--palette", path,
                                     "--photos", folder, "--build", folder, "--marks", marks],
                                    cwd=ROOT, capture_output=True, text=True)
            self.assertIn("non-empty", result.stderr)
            self.assertEqual(before, path.read_bytes())

    def test_an_upright_photo_has_the_same_pixels_in_both_tools(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            image = Image.new("RGB", (60, 40), "white")
            image.paste("black", (0, 0, 30, 40))
            exif = Image.Exif()
            exif[274] = 6
            image.save(root / "test.jpg", exif=exif)
            photo = palette.picture(root, dict(photo="test.jpg"))
            self.assertEqual((40, 60), photo.size)
            self.assertEqual(0, photo.getpixel((20, 10))[0])
            source = dict(camera=dict(size=[40, 60], focal_px=50))
            [(rgb, _)] = align.pano.stills(source, root / "test.jpg")
            np.testing.assert_allclose(rgb, align.pano.linear(np.asarray(photo, "f4")))

    def test_a_match_closes_the_gap(self):
        """A render twice as light as its photo, both under their own tinted light."""
        area, white = [[0, 0], [0.4, 0], [0.4, 1], [0, 1]], [[0.6, 0], [1, 0], [1, 1], [0.6, 1]]

        def scene(rgb, light):
            image = np.empty((40, 40, 3))
            image[:, :20] = palette.linear(rgb) * light
            image[:, 20:] = 0.8 * np.array(light)
            return Image.fromarray(palette.display(image).round().astype("u1"))

        mark = dict(polygon=area, neutral=white)
        photo = palette.balanced(scene([115, 91, 72], (0.9, 0.95, 1)), mark)
        render = palette.balanced(scene([150, 125, 100], (0.95, 0.85, 0.7)), mark)
        got = palette.corrected([150, 125, 100], photo, render, "plank")
        for a, b in zip([115, 91, 72], got):
            self.assertAlmostEqual(a, b, delta=2)


class Messages(unittest.TestCase):
    def test_a_failed_step_speaks_against_what_it_did_not_pass(self):
        live = next(s for s in run.STEPS if s.name == "live")
        self.assertEqual(["W1", "W6", "L6"], run.blamed(live, dict(passed=["W2", "W9"])))
        self.assertEqual(list(live.gates), run.blamed(live, {}))
        # Something stopped the step after every check: nothing is cleared.
        self.assertEqual(list(live.gates), run.blamed(live, dict(passed=list(live.gates))))

    def test_a_dark_edge_names_its_neighbours(self):
        box = np.array([[0, 0, 0], [1, 0, 0], [1, 1, 1.0]])
        nodes = dict(Room=dict(wood=dict(p=box, i=np.array([[0, 1, 2]]))))
        owners = dict(console={"": [dict(node="Room", finish="wood", first=0, count=1)]})
        self.assertEqual("console 2 cm", light.beside(owners, nodes, np.array([1.02, 0.5, 0.5])))
        self.assertEqual("nothing listed", light.beside(owners, nodes, np.array([5, 0.5, 0.5])))

    def test_a_label_avoids_what_is_drawn(self):
        x, y = _free_spot([(0, 0, 200, 200)], (60, 38), [(60, 60, 140, 140)])
        self.assertFalse(x - 30 < 140 and x + 30 > 60 and y - 19 < 140 and y + 19 > 60)
        self.assertEqual((100, 100), _free_spot([(0, 0, 200, 200)], (60, 38), []))

    def test_every_default_can_be_written_down(self):
        for item in ARCHETYPES.values():
            for name, rule in item.params.items():
                if "enum" in rule:
                    self.assertIn(rule["default"], rule["enum"], (item.id, name))

    def test_the_example_becomes_a_home_that_passes_and_another_id_is_refused(self):
        with tempfile.TemporaryDirectory() as units:
            run = lambda *a: subprocess.run([sys.executable, *map(str, a)], cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(0, run("foundation/tools/new_unit.py", "example-home", "--units", units).returncode)
            trace, out = Path(units) / "trace.json", Path(units) / "example-home/blueprint.json"
            source = json.loads((SKILL / "templates/trace.json").read_text())
            for name, code in (("another-home", 1), ("example-home", 0)):
                source["unit"]["id"] = name
                trace.write_text(json.dumps(source))
                said = run("pipeline/unit_trace.py", trace, out)
                self.assertEqual(code, said.returncode, said.stderr)
                self.assertEqual(bool(code), "use one id in both" in said.stderr)
            said = run("foundation/verify.py", "--unit", out.parent, "--static")
            self.assertEqual(0, said.returncode, said.stdout[-2000:])

    def test_the_skill_uses_flags_that_exist(self):
        text = "".join(p.read_text() for p in SKILL.rglob("*.md")) + (ROOT / "foundation/exterior/README.md").read_text()
        calls = re.findall(r"python (-m )?([\w./]+)((?:[^`\n]|\n(?=[^`\n]))*)", text)
        self.assertGreater(len(calls), 12)
        for module, name, rest in calls:
            path = ROOT / (name.replace(".", "/") + ".py" if module else name)
            if not path.is_file():
                continue
            source = path.read_text()
            for flag in re.findall(r"(?<![\w-])--[a-z][a-z-]*", rest):
                self.assertIn(f'"{flag}"', source, name)


@unittest.skipUnless(doorway_clips.have_ffmpeg(), "needs ffmpeg")
class Walk(unittest.TestCase):
    def test_every_second_is_on_a_sheet(self):
        with tempfile.TemporaryDirectory() as folder:
            clip, out = Path(folder) / "walk.mp4", Path(folder) / "out"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=180x320:r=10:d=7",
                            "-pix_fmt", "yuv420p", str(clip)], check=True)  # fmt: skip
            sheets = doorway_clips.build_sequence(clip, out, every=1, tile_height=160, per_sheet=4)
            self.assertEqual(["sequence_01_t000.0s.jpg", "sequence_02_t004.0s.jpg"], [p.name for p in sheets])
            strip = doorway_clips.build_ranges(clip, out, [(2, 4.5)])
            self.assertEqual(["range_t002.0-004.5s.jpg"], [p.name for p in strip])


if __name__ == "__main__":
    unittest.main()
