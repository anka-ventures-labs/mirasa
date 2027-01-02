"""The view outside, baked reflections, texture packs and their gates.

Nothing here needs private media. Two tests start Godot and skip without it.
"""

import copy
import json
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from hashlib import md5
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from foundation import compile as compiler  # noqa: E402
from foundation.exterior import build as outside  # noqa: E402
from foundation.exterior import align, pano, project  # noqa: E402
from foundation.atum.interior import batch  # noqa: E402
from foundation.kit import blueprint, budgets, pack  # noqa: E402
from foundation.materials import probes, surface  # noqa: E402

SMOKE = ROOT / "units/_smoke"
PACK_SELECT = ROOT / "foundation/atum/web/pack-select.js"
LISTED = [p for p in sorted((ROOT / "units").iterdir())
          if (p / "exterior.json").exists() and "review" in json.loads((p / "exterior.json").read_text())]  # fmt: skip


def ctex(form, w, h, mips, kind=0):
    head = b"GST2" + struct.pack("<8I", 1, w, h, 0, 0, 0, 0, 0)
    return head + struct.pack("<IHHII", kind, w, h, mips - 1, form)


def gdpc(files):
    """A minimal pack in the layout of the pinned engine."""
    body, table = b"", b""
    for name, data in files.items():
        label = name.encode()
        table += struct.pack("<I", len(label)) + label
        table += struct.pack("<QQ16sI", len(body), len(data), md5(data).digest(), 0)
        body += data
    head = bytearray(112)
    head[:4] = b"GDPC"
    struct.pack_into("<I", head, 4, 4)
    struct.pack_into("<Q", head, 24, 112)
    struct.pack_into("<Q", head, 32, 112 + len(body))
    return bytes(head) + body + struct.pack("<I", len(files)) + table


def cached(name, tail):
    return f".godot/imported/{name}-{'a' * 32}{tail}.ctex"


class ExteriorTests(unittest.TestCase):
    def test_batched_agreement_preserves_seeded_frame_sequence(self):
        rng = np.random.default_rng(8)
        p = rng.normal(size=(60, 3))
        p /= np.linalg.norm(p, axis=1, keepdims=True)
        q = p + rng.normal(size=p.shape) * 0.004
        q /= np.linalg.norm(q, axis=1, keepdims=True)
        old, new = np.random.default_rng(7), np.random.default_rng(7)
        for _ in range(2):
            fits = []
            for _ in range(50):
                pick = old.choice(len(p), 2, replace=False)
                rotation = align.rotation(p[pick], q[pick])
                fits.append(np.linalg.norm(p @ rotation.T - q, axis=1) * 750 < 3)
            np.testing.assert_array_equal(align.agree(p, q, 750, 3, new, 50), max(fits, key=np.sum))

    def test_generic_is_the_safe_default(self):
        for spec in (None, {"mode": "generic", "schema": "mirasa.unit-exterior/1"}):
            unit, chosen, _ = blueprint.load(SMOKE)
            s, _, _ = compiler.draw(unit, chosen)
            atlas, record = outside.stage(s, unit, spec, say=lambda text: None)
            view = s.spec["exterior"]
            self.assertEqual((record["mode"], view["mode"]), ("generic", "generic"))
            self.assertTrue(view["illustrative"] and view["drawn"])
            self.assertEqual(set(view["caption"]), {"vi", "en"})
            self.assertTrue(all(view["caption"].values()))
            self.assertEqual(atlas.shape, (1536, 2048, 4))

    def test_massing_draws_blocks_and_says_so(self):
        unit, chosen, _ = blueprint.load(SMOKE)
        spec = {"schema": "mirasa.unit-exterior/1", "mode": "massing", "anchor": [0, 1.5, -4],
                "boxes": [{"x": [10, 40], "z": [-140, -120], "y": [-40, 20]}]}  # fmt: skip
        blueprint.schema.check(spec, blueprint.schema.exterior_schema())
        plain, _, _ = compiler.draw(unit, chosen)
        outside.stage(plain, unit, None, say=lambda text: None)
        s, _, _ = compiler.draw(unit, chosen)
        outside.stage(s, unit, spec, say=lambda text: None)
        self.assertEqual(s.spec["exterior"]["mode"], "massing")
        self.assertTrue(s.spec["exterior"]["illustrative"])
        count = lambda x: sum(len(p[3]) for g, m in x.parts.items() if g.startswith("Exterior") for q in m.values() for p in q)  # noqa: E731, E501
        self.assertGreater(count(s), count(plain))

    @unittest.skipUnless(LISTED, "no unit has a photographed view")
    def test_review_binds_spec_and_pixels(self):
        spec = blueprint.exterior(LISTED[0])
        rgba = np.zeros((4, 8, 4), "u1")
        spec["review"] = dict(spec["review"], spec_sha256=outside.bound(spec), pixels_sha256=pano.pixel_digest(rgba))
        self.assertIsNone(outside.cleared(spec, rgba))
        touched = rgba.copy()
        touched[2, 3, 1] = 1
        self.assertIn("not the one", outside.cleared(spec, touched))
        moved = copy.deepcopy(spec)
        moved["drop_m"] += 1
        self.assertIn("changed", outside.cleared(moved, rgba))
        del moved["review"]
        self.assertIn("nobody", outside.cleared(moved, rgba))

    @unittest.skipUnless(LISTED, "no unit has a photographed view")
    def test_unreviewed_photo_never_reaches_the_scene(self):
        spec = blueprint.exterior(LISTED[0])
        unit, chosen, _ = blueprint.load(LISTED[0])
        draft = np.full((1024, 2048, 4), 77, "u1")
        s, _, _ = compiler.draw(unit, chosen)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "x.png"
            Image.fromarray(draft).save(path)
            atlas, record = outside.stage(s, unit, spec, reviewed=path, say=lambda text: None)
        self.assertEqual(s.spec["exterior"]["mode"], "generic")
        self.assertFalse(np.array_equal(atlas, draft))
        self.assertIsNotNone(record["draft"])

    def test_unit_data_names_no_private_place(self):
        for unit in LISTED:
            text = (unit / "exterior.json").read_text()
            self.assertIsNone(re.search(r"/Users/|/Volumes/|~/", text), unit)

    def test_a_side_ignores_its_mask_and_covers_signs(self):
        """A stamp fixed in every frame disappears, and a covered sign is one flat colour."""
        size = (120, 200)
        rng = np.random.default_rng(3)
        source = dict(size=size, start_s=0, rate=1, focal_px=100, mask=[[0.2, 0.1, 0.8, 0.2]], file="", sha256="")
        side = dict(source=source, azimuth=[-10, 10], elevation=[-20, 40], haze=[29, 30], cover=[[-4, -8, 4, -2]])
        with tempfile.TemporaryDirectory() as folder:
            clip = Path(folder) / "clip.mkv"
            frame = np.full((3, 200, 120, 3), 120, "u1") + rng.integers(0, 9, (3, 200, 120, 3), "u1")
            frame[:, 20:40, 24:96] = 255
            subprocess.run(["ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "120x200", "-r", "1",
                            "-i", "-", "-c:v", "ffv1", str(clip)], input=frame.tobytes(), check=True)  # fmt: skip
            source["frames"] = [[0, 0, 0, 0], [1, 0, 1, 0]]
            masked_shots = pano.stills(source, clip)
            strip, _ = pano.side_view(side, masked_shots)
            plain, _ = pano.side_view(dict(side, source={k: v for k, v in source.items() if k != "mask"}),
                                      pano.stills({k: v for k, v in source.items() if k != "mask"}, clip))  # fmt: skip
            towered, _ = pano.side_view(dict(side, haze=[-10, -5], skyline=[[-5, 20], [5, 20]]), masked_shots)
        alpha = np.swapaxes(towered, 0, 1)[..., 3]
        middle, edge = alpha[alpha.shape[0] // 2].take([alpha.shape[1] // 2, 5])
        self.assertEqual((middle, edge), (1, 0))
        rgb = pano.encoded(np.swapaxes(strip, 0, 1)[..., :3])
        self.assertLess(rgb.max(), 140)
        self.assertGreater(pano.encoded(plain[..., :3]).max(), 200)
        h, w = rgb.shape[:2]
        sign = rgb[int(h * 0.72) : int(h * 0.78), int(w * 0.32) : int(w * 0.68)]
        self.assertLess(np.ptp(sign.reshape(-1, 3), 0).max(), 0.01)

    def test_png_holds_pixels_only(self):
        self.assertEqual(set(budgets.png_chunks(pano.png(np.zeros((8, 8, 4), "u1")))), {"IHDR", "IDAT", "IEND"})

    def test_registration_finds_a_turned_camera(self):
        rng = np.random.default_rng(5)
        azimuth, elevation = (-20, 20), (-10, 10)
        scene = project.blur(rng.random((400, 800, 1)).astype("f4"), 3) * 6
        dirs = project.strip(azimuth, elevation, (800, 400))
        true = project.Camera((640, 480), 1200, yaw_deg=1.4, pitch_deg=-0.8)
        # Photograph the strip with the true camera, by asking where each pixel looks.
        y, x = np.mgrid[0:480, 0:640]
        look = np.stack([(x - 319.5) / 1200, (239.5 - y) / 1200, -np.ones_like(x, float)], -1)
        world = look @ project.turn(1.4, -0.8, 0).T
        found = np.degrees(np.arctan2(world[..., 0], -world[..., 2]))
        up = np.degrees(np.arctan2(world[..., 1], np.hypot(world[..., 0], world[..., 2])))
        u, v = (found + 20) / 40 * 800 - 0.5, (10 - up) / 20 * 400 - 0.5
        pu, pv, inside = true.pixels(dirs)
        self.assertTrue(inside.any())
        # The camera model and this inverse agree before anything is registered.
        k = (200, 400)
        if inside[k]:
            self.assertAlmostEqual(float(u[int(round(pv[k])), int(round(pu[k]))]), 400, delta=2)
        shot = project.sample(scene, u, v)
        guess = project.Camera((640, 480), 1200)
        got, score = project.register(shot, guess, scene[..., 0], np.ones((400, 800), bool), azimuth, elevation)
        self.assertGreater(score, 5)
        self.assertAlmostEqual(got.pose[0], 1.4, delta=0.1)
        self.assertAlmostEqual(got.pose[1], -0.8, delta=0.1)


class BatchTests(unittest.TestCase):
    def test_split_keeps_every_piece_once(self):
        unit, chosen, _ = blueprint.load(SMOKE)
        s, rects, _ = compiler.draw(unit, chosen)
        before = sorted(id(p) for mats in s.parts.values() for q in mats.values() for p in q)
        others = {g for g in s.parts if g != "Apartment"}
        batch.split(s, rects, {i["id"] for i in [*unit["fixtures"], *unit.get("props", [])]})
        after = sorted(id(p) for mats in s.parts.values() for q in mats.values() for p in q)
        self.assertEqual(before, after)
        rooms = [g for g in s.parts if g.startswith("Apartment")]
        self.assertTrue(rooms and all(re.fullmatch(r"Apartment_\w+_[a-z]", g) for g in rooms))
        self.assertEqual(others, set(s.parts) - set(rooms), "moving parts changed")
        named = {p["group"] for p in s.spec["probes"]}
        self.assertEqual(set(rooms), named | set(s.spec["open_air"]))
        self.assertFalse(named & set(s.spec["open_air"]))


# One colour per axis, and for the lamps the colour of the axis after it.
AXES = np.array([[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, 0, 1], [0, 1, 1]], "f4")


class Labelled:
    glows = np.zeros(6, bool)  # Nothing here is a lamp

    def hit(self, start, d):
        return np.zeros(len(d), int), np.full(len(d), 9.0), None, None

    def radiance(self, start, d, bounce=1):
        a = np.abs(d).argmax(1)
        face = 2 * a + (d[np.arange(len(d)), a] < 0)
        return np.stack([AXES[face], AXES[(face + 1) % 6]], 1)


class ProbeTests(unittest.TestCase):
    def test_capture_rounded_before_float32_cast(self):
        world = Labelled()
        world.n = np.zeros((1, 3))
        probe = dict(pos=[4.12345, 1.5, 4.1], size=[2, 3, 4])
        self.assertEqual(probes.World.free(world, probe)[0], [4.1235, 1.55, 4.1])

    def atlas(self, n):
        raw, block = probes.cube(Labelled(), (0, 0, 0), n)
        return probes.encode(raw, block)

    def test_faces_and_responses(self):
        for n in probes.SIZES:
            image, scales = self.atlas(n)
            place, width, block = probes.layout(n)
            self.assertEqual(image.shape, (2 * block, width, 4))
            for (level, face), (x, y) in place.items():
                if level > 1:
                    continue  # A rough lobe mixes neighbours by design.
                half = (n >> level) // 2 + probes.PAD
                for response in range(2):
                    got = image[y + half + response * block, x + half, :3] / 255
                    want = AXES[(face + response) % 6]
                    self.assertTrue((abs(got**2 * scales[response] - want) < 0.25).all(), (n, level, face, response))

    def test_padding_looks_past_the_edge(self):
        d = probes.square(0, 64)
        self.assertLess(d[0, 34, 0], d[0, 34, 1], "the pad of +X above its edge belongs to +Y")

    def test_shader_shares_the_numbers(self):
        text = (ROOT / "foundation/godot/surface.gdshader").read_text()
        for value in probes.ROUGH[1:3]:
            self.assertIn(f"{value:g}".lstrip("0"), text)
        self.assertIn(f"s.a*{probes.REACH:g}.", text)

    @unittest.skipUnless(shutil.which("godot") and sys.platform == "darwin", "needs Godot and a display")
    def test_chrome_shows_the_right_axis(self):
        """The real shader against labelled axes. A swapped pair of faces must fail."""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "project.godot").write_text("config_version=5\n")
            for name in ("godot/surface.gdshader", "atum/roomlight_view/roomlight.gdshaderinc", "atum/roomlight_view/boxes.gdshaderinc"):
                shutil.copy(ROOT / "foundation" / name, root)

            def check(image):
                Image.fromarray(image).save(root / "atlas.png")
                run = subprocess.run(
                    ["godot", "--path", folder, "--rendering-method", "gl_compatibility", "--script",
                     str(ROOT / "foundation/exterior/probe_check.gd"), "--", str(root / "atlas.png")],
                    capture_output=True, text=True, timeout=60)  # fmt: skip
                return run.stdout + run.stderr

            image, _ = self.atlas(64)
            self.assertIn("PROBE_CHECK OK", check(image))
            place, _, _ = probes.layout(64)
            swapped = image.copy()
            (a, y), (b, _) = place[0, 4], place[0, 5]
            swapped[y : y + 68, a : a + 68], swapped[y : y + 68, b : b + 68] = (
                image[y : y + 68, b : b + 68], image[y : y + 68, a : a + 68])  # fmt: skip
            self.assertIn("PROBE_FAIL", check(swapped))


class PackTests(unittest.TestCase):
    def test_real_sizes(self):
        found = pack.texture(ctex(17, 1024, 512, 11))
        exact = sum(max(1, (max(1, 1024 >> i) + 3) // 4) * max(1, (max(1, 512 >> i) + 3) // 4) * 8 for i in range(11))
        self.assertEqual((found["format"], found["family"], found["vram"]), ("DXT1", "s3tc", exact))
        plain = pack.texture(ctex(4, 4, 4, 1, kind=2))
        self.assertEqual((plain["vram"], plain["lossless"], plain["family"]), (64, True, None))
        with self.assertRaises(ValueError):
            pack.texture(ctex(99, 4, 4, 1))

    def test_pack_names_and_damage(self):
        files = {"tour.gdc": b"x", "tour.gd.remap": b"r", "main.tscn.remap": b"r", "tex/oak.png.import": b"i",
                 "unit.bin": b"scene", cached("oak.png", ".s3tc"): ctex(17, 8, 8, 4)}  # fmt: skip
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "index.pck"
            path.write_bytes(gdpc(files))
            self.assertEqual(pack.names(path), {"tour.gd", "main.tscn", "tex/oak.png", "unit.bin"})
            self.assertEqual(list(pack.textures(path)), ["oak.png"])
            self.assertEqual(pack.read(path, "unit.bin"), b"scene")
            path.write_bytes(gdpc(files).replace(b"scene", b"scEne"))
            with self.assertRaisesRegex(ValueError, "Damaged"):
                pack.entries(path)
            path.write_bytes(gdpc({"broken.ctex": b"oops"}))
            with self.assertRaisesRegex(ValueError, "Unexpected texture format"):
                pack.memory(path)
            path.write_bytes(gdpc({"sky0.bin": b"oops"}))
            with self.assertRaises(OSError):
                pack.memory(path)

    def test_tiers_write_explicit_settings(self):
        rng = np.random.default_rng(3)
        maps = {"oak": dict(normal=True, rough=0.8, ao=1.0, metal=1.0, flat=False),
                "flat": dict(normal=False, rough=0.5, ao=1.0, metal=1.0, flat=True)}  # fmt: skip
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "tex"
            source.mkdir()
            for name in ("oak", "oakN", "oakORM", "flat", "flatORM"):
                Image.fromarray(rng.integers(0, 255, (1024, 1024, 3), "u1")).save(source / f"{name}.jpg")
            Image.fromarray(np.zeros((1024, 2048, 4), "u1")).save(source / "exterior.png")
            for n in probes.SIZES:
                (source / f"probe{n}").mkdir()
                Image.fromarray(np.zeros((8, 8, 4), "u1")).save(source / f"probe{n}/probe0.png")
            for tier, size, orm, mode in (("portable", 256, False, 0), ("mobile", 512, True, 2), ("desktop", 1024, True, 2)):
                target = Path(folder) / tier
                surface.stage(source, target, maps, [], tier)
                with Image.open(target / "oak.png") as im:
                    self.assertEqual(im.size, (size, size))
                self.assertEqual((target / "oakORM.png").exists(), orm)
                self.assertFalse((target / "flatORM.png").exists(), "a constant map is a waste")
                text = (target / "oak.png.import").read_text()
                self.assertIn(f"compress/mode={mode}\n", text)
                self.assertIn("compress/high_quality=false", text)
                self.assertIn("detect_3d/compress_to=0", text)
                self.assertIn("compress/normal_map=1", (target / "oakN.png.import").read_text())
                probe = (target / "probe0.png.import").read_text()
                self.assertIn("compress/mode=0\n", probe)
                self.assertIn("mipmaps/generate=false", probe)
            surface.stage(source, target, maps, [], "desktop", softer=["oak"])
            for name, size in (("oak", 1024), ("oakN", 512), ("oakORM", 1024)):
                with Image.open(target / f"{name}.png") as im:
                    self.assertEqual(im.size, (size, size), "only the relief gives way")


class GateTests(unittest.TestCase):
    PAGE = f'<script>{budgets.page_packs()}</script>\n<script>{PACK_SELECT.read_text()}</script>'

    def player(self, folder, change=None):
        """Three tiny packs that obey the rules, then one change."""
        forms = {"index.pck": (4, "", 2), "unit.mobile.pck": (30, ".etc2", 0), "unit.desktop.pck": (17, ".s3tc", 0)}
        for name, (form, tail, kind) in forms.items():
            files = {"unit.bin": b"scene", cached("oak.png", tail): ctex(form, 8, 8, 4, kind),
                     cached("probe0.png", ""): ctex(5, 8, 8, 1, 2)}  # fmt: skip
            if change and name in change:
                files.update(change[name])
            (folder / name).write_bytes(gdpc(files))
        (folder / "index.html").write_text(self.PAGE)
        problems, report = [], dict(packs={}, pending=[])
        budgets.g1(folder, report, problems)
        return [text for _, text in problems]

    def test_textures(self):
        with tempfile.TemporaryDirectory() as name:
            folder = Path(name)
            self.assertEqual(self.player(folder), [])
            oak = cached("oak.png", ".s3tc")
            for change, words in (
                ({"unit.desktop.pck": {oak: ctex(22, 8, 8, 4)}}, "BPTC_RGBA"),
                ({"unit.desktop.pck": {oak: ctex(17, 8, 8, 1)}}, "has 1 mips"),
                ({"unit.desktop.pck": {oak: ctex(5, 8, 8, 4, 2)}}, "not compressed"),
                ({"unit.desktop.pck": {oak: ctex(18, 8, 8, 4)}}, "does not test"),
                ({"unit.desktop.pck": {oak: ctex(17, 16384, 16384, 15)}}, "ceiling"),
                ({"index.pck": {cached("oak.png", ""): ctex(4, 8192, 4096, 14, 2)}}, "ceiling"),
                ({"unit.mobile.pck": {cached("probe0.png", ""): ctex(5, 8, 8, 4, 2)}}, "without mips"),
                ({"unit.mobile.pck": {"unit.bin": b"other"}}, "same scene"),
            ):
                found = self.player(folder, change)
                self.assertTrue(any(words in text for text in found), (words, found))

    def test_page_tests_what_the_packs_hold(self):
        tested = budgets.tested_formats(self.PAGE)
        self.assertEqual(tested["unit.desktop.pck"], {"DXT1", "DXT5", "RGTC_RG"})
        self.assertEqual(tested["unit.mobile.pck"], {"ETC2_RGB8", "ETC2_RGBA8", "ETC2_RG11"})
        # Without our names the page would ask for packs that no export has.
        self.assertEqual(budgets.tested_formats(PACK_SELECT.read_text()), {})

    def test_expansion_is_seen(self):
        browser = {name: {"file": file, "stats": {"textures": used}} for name, file, used in (
            ("desktop", "unit.desktop.pck", 70e6), ("mobile_pack", "unit.mobile.pck", 40e6))}  # fmt: skip
        for desktop, bad in ((50, False), (30, True)):
            report = dict(packs={"unit.desktop.pck": {"counted_mb": desktop}, "unit.mobile.pck": {"counted_mb": 20}})
            problems = []
            budgets.uploads(browser, report, problems)
            self.assertEqual(bool(problems), bad)

    @unittest.skipUnless(LISTED, "no unit has a photographed view")
    def test_privacy_gate(self):
        with tempfile.TemporaryDirectory() as name:
            build = Path(name)
            (build / "tex").mkdir()
            (build / "web").mkdir()
            rgba = np.zeros((4, 8, 4), "u1")
            (build / "tex/exterior.png").write_bytes(pano.png(rgba))
            spec = blueprint.exterior(LISTED[0])
            spec["review"] = dict(spec["review"], spec_sha256=outside.bound(spec), pixels_sha256=pano.pixel_digest(rgba))

            def run(view):
                problems = []
                with patch.object(blueprint, "exterior", return_value=spec):
                    budgets.p4(LISTED[0], build, {"exterior": view}, {}, dict(notices=[]), problems)
                return [text for _, text in problems]

            real = dict(mode="pano", illustrative=False, caption=dict(vi="", en=""), openings={"seen": "pano"})
            self.assertEqual(run(real), [])
            self.assertIn("nowhere", run(dict(real, openings={"seen": "pano", "nowhere": "sky"}))[0])
            spec["illustrated"] = [dict(opening="nowhere", reason="not filmed")]
            spec["review"]["spec_sha256"] = outside.bound(spec)
            self.assertEqual(run(dict(real, openings={"seen": "pano", "nowhere": "sky"})), [])
            filmed = [*spec.get("sources", {}).values(), *(side["source"] for side in spec.get("sides", []) if "source" in side)]
            (build / "web" / Path(filmed[0]["file"]).name).write_bytes(b"x")
            self.assertTrue(any("must not be there" in t for t in run(real)))
            # Both forms of the spec name private footage: one picture's sources, and each side's own.
            reviewed, spec = spec, dict(mode="strips", sides=[dict(source=dict(file="walk.mp4", sha256="0" * 64))])
            (build / "web/walk.mp4").write_bytes(b"x")
            self.assertTrue(any("walk.mp4 must not be there" in t for t in run(real)))
            spec = reviewed
            shutil.rmtree(build / "web")
            rgba[0, 0, 0] = 9
            (build / "tex/exterior.png").write_bytes(pano.png(rgba))
            self.assertTrue(any("not the one" in t for t in run(real)))
            self.assertTrue(run(dict(mode="generic", illustrative=True, caption=dict(vi="", en="x"))))
            self.assertTrue(any("generic atlas" in t for t in run(
                dict(mode="generic", illustrative=True, caption=dict(vi="x", en="x")))))


# The probe itself is tested in Atum World. Here: it picks our packs, by our names.
PICK = r"""
const fs = require('fs')
const [, , file, names, setups] = process.argv
const src = fs.readFileSync(file, 'utf8')
const RESULT = {0x83f0:[255,0,0,255],0x83f3:[255,0,0,128],0x8dbd:[255,128,0,255],0x9274:[255,2,2,255],0x9278:[255,2,2,128],0x9272:[255,128,0,255]}
const run = s => {
  let bound, lost = 0, reloads = 0
  const gl = new Proxy({
    isContextLost: () => false, getError: () => 0, NO_ERROR: 0, MAX_TEXTURE_SIZE: 1, MAX_TEXTURE_IMAGE_UNITS: 2, COMPRESSED_TEXTURE_FORMATS: 3,
    getParameter: p => p === 1 ? s.size ?? 8192 : p === 2 ? 16 : Object.keys(RESULT).map(Number),
    getProgramParameter: () => true, getSupportedExtensions: () => s.extensions,
    getExtension: n => n === 'WEBGL_lose_context' ? { loseContext: () => { lost++ } } : s.extensions.includes(n) ? {} : null,
    compressedTexImage2D: (t, l, format) => { bound = format },
    readPixels: (x, y, w, h, f, t, out) => out.set((s.broken ?? []).includes(bound) ? [0, 0, 0, 255] : RESULT[bound]),
  }, { get: (o, k) => k in o ? o[k] : typeof k === 'string' && /^[A-Z_0-9]+$/.test(k) ? 99 : () => ({}) })
  const window = globalThis.window = {}
  globalThis.document = { createElement: () => ({ getContext: () => s.none ? null : gl }) }
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true })
  globalThis.matchMedia = () => ({ matches: Boolean(s.touch) })
  globalThis.location = { hash: s.hash ?? '', reload: () => { reloads++ } }
  globalThis.history = { state: null, replaceState: (a, b, h) => { location.hash = h } }
  eval(names + src)
  const first = window.atumPack.pick()
  return { first, lost, answers: [window.atumPack.failed(), window.atumPack.failed()], reloads, hash: location.hash }
}
console.log(JSON.stringify(JSON.parse(setups).map(run)))
"""


@unittest.skipUnless(shutil.which("node"), "needs node")
class SelectionTests(unittest.TestCase):
    S3TC = ["WEBGL_compressed_texture_s3tc", "EXT_texture_compression_rgtc"]
    ETC = ["WEBGL_compressed_texture_etc"]

    def pick_all(self, setups):
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / "pick.cjs"
            script.write_text(PICK)
            run = subprocess.run(["node", script, PACK_SELECT, budgets.page_packs(), json.dumps(setups)],
                                 capture_output=True, text=True, check=True)  # fmt: skip
        return json.loads(run.stdout)

    def pick(self, **setup):
        return self.pick_all([setup])[0]

    def test_choices(self):
        both = self.S3TC + self.ETC
        cases = (
            ("unit.desktop.pck", dict(extensions=both)),
            ("unit.mobile.pck", dict(extensions=both, touch=True)),
            ("unit.mobile.pck", dict(extensions=self.ETC)),
            ("index.pck", dict(extensions=self.S3TC, touch=True)),
            ("index.pck", dict(extensions=self.S3TC[:1])),
            ("index.pck", dict(extensions=["WEBGL_compressed_texture_astc", "EXT_texture_compression_bptc"])),
            ("index.pck", dict(extensions=both, size=2048)),
            ("index.pck", dict(extensions=[], none=True)),
            # The extension is there, but its blocks come out black.
            ("unit.mobile.pck", dict(extensions=both, broken=[0x8DBD])),
            ("index.pck", dict(extensions=both, broken=[0x8DBD, 0x9278])),
            ("index.pck", dict(extensions=both, hash="#pack=portable")),
            ("unit.mobile.pck", dict(extensions=both, hash="#pack=mobile")),
            ("unit.desktop.pck", dict(extensions=both, touch=True, hash="#lang=vi&pack=desktop")),
            # A forced pack still has to decode, even if the other family would work.
            ("index.pck", dict(extensions=both, hash="#pack=mobile", broken=[0x9272])),
            ("index.pck", dict(extensions=both, hash="#pack=desktop", broken=[0x83F3])),
        )
        for (want, setup), got in zip(cases, self.pick_all([s for _, s in cases]), strict=True):
            self.assertEqual(got["first"], want, setup)

    def test_context_is_released_and_restart_happens_once(self):
        got = self.pick(extensions=self.S3TC, hash="#pack=desktop&lang=vi")
        self.assertEqual((got["lost"], got["reloads"], got["answers"]), (1, 1, [True, True]))
        self.assertEqual(got["hash"], "#lang=vi&pack=portable")
        again = self.pick(extensions=self.S3TC, hash=got["hash"])
        self.assertEqual((again["first"], again["reloads"], again["answers"]), ("index.pck", 0, [False, False]))


OPS = r"""
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const { verifyExport, initialPayload } = await import(process.argv[2])
const root = mkdtempSync(join(tmpdir(), 'mirasa-packs-'))
const put = (name, n) => writeFileSync(join(root, name), Buffer.alloc(n, 1))
for (const [n, size] of [['index.html', 1], ['index.js', 2], ['index.wasm', 4], ['index.pck', 100], ['blueprint.png', 8],
  ['index.audio.worklet.js', 16], ['index.audio.position.worklet.js', 32]]) put(n, size)
const packs = () => verifyExport(root).errors.filter(e => /pack/i.test(e))
const out = { old: [packs(), initialPayload(root)] }
put('unit.mobile.pck', 300)
out.half = packs()
put('unit.desktop.pck', 200)
out.full = [packs(), initialPayload(root)]
put('unit.other.pck', 900)
out.odd = [packs(), initialPayload(root)]
rmSync(root, { recursive: true })
console.log(JSON.stringify(out))
"""


@unittest.skipUnless(shutil.which("node"), "needs node")
class PublishingTests(unittest.TestCase):
    def test_pack_set_and_initial_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / "ops.mjs"
            script.write_text(OPS)
            run = subprocess.run(["node", script, ROOT / "ops/mirasa-ops/src/verify-export.mjs"],
                                 capture_output=True, text=True, check=True)  # fmt: skip
        got = json.loads(run.stdout)
        self.assertEqual(got["old"], [[], 163])
        self.assertIn("pair", got["half"][0])
        self.assertEqual(got["full"], [[], 363], "initial_bytes is the largest pack, never the sum")
        self.assertIn("Unknown scene pack", got["odd"][0][0])
        self.assertEqual(got["odd"][1], 363)


class LegacyTests(unittest.TestCase):
    def test_the_first_player_is_gone(self):
        self.assertFalse((ROOT / "aaa").exists())
        for folder in ("foundation", "pipeline", "tests"):
            for path in (ROOT / folder).rglob("*.py"):
                self.assertIsNone(re.search(r"^\s*(import|from)\s+(aaa|city|exterior|interior|mesh)\b", path.read_text(), re.M), path)


if __name__ == "__main__":
    unittest.main()
