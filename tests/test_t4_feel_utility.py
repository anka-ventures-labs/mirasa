"""Offline parts of walking, sound and measuring, and the text around them.

Run: python -m unittest tests.test_t4_feel_utility
The parts that need an engine are steps of foundation/acceptance/run.py.
"""

import io
import re
import shutil
import subprocess
import unittest
import wave
from pathlib import Path

import numpy as np

from foundation.atum.pointing.surfaces import flatten
from foundation.audio import synth
from foundation.kit import gates
from foundation.nav import lattice, loose, surfaces

ROOT = Path(__file__).resolve().parents[1]
HUD = (ROOT / "web/godot-hud.html").read_text()
SCRIPT = (ROOT / "web/godot-controls.js").read_text()


def block(id, kind, at, size):
    return dict(id=id, kind=kind, at=at, size=size)


def two_rooms():
    """Two 3 m rooms with a doorway between them, a box in one, and a sealed cupboard."""
    room = lambda id, a, b: dict(id=id, min=[a, 0], max=[b, 3], floor_y=0.0, indoors=True)  # noqa: E731
    return dict(
        rooms=[room("left", 0, 3), room("right", 3, 6)],
        views=[["left", [1.0, 1.57, 1.5], [3, 1.3, 1.5], 68]],
        ceiling_height=2.7,
        interactions=[dict(kind="door", block="leaf", owner="door")],
        fixtures=[dict(id="table", loose=True), dict(id="cupboard", loose=False)],
        props=[dict(id="cup", on="table.top"), dict(id="intercom", on="table.top")],
        colliders=[
            block("w1", "wall", [3, 1.35, 0.5], [0.12, 2.7, 1.0]),
            block("w2", "wall", [3, 1.35, 2.5], [0.12, 2.7, 1.0]),
            block("leaf", "door", [3, 1.05, 1.5], [0.04, 2.1, 1.0]),
            dict(block("t", "table", [5, 0.4, 0.8], [0.8, 0.8, 0.6]), owner="table"),
        ],
    )


class LatticeTest(unittest.TestCase):
    def setUp(self):
        self.frame = two_rooms()
        self.nav = lattice.lattice(self.frame)
        self.mask, self.clear, self.floor = lattice.decode(self.nav)

    def test_every_cell_agrees_with_the_walker(self):
        still = [b for b in self.frame["colliders"] if b["id"] != "leaf"]
        for iz, ix in np.ndindex(self.mask.shape):
            x, z = ix * 0.05 + self.nav["origin"][0], iz * 0.05 + self.nav["origin"][1]
            hit = any(
                abs(x - b["at"][0]) < b["size"][0] / 2 + 0.184 - 1e-9
                and abs(z - b["at"][2]) < b["size"][2] / 2 + 0.184 - 1e-9
                for b in still
            )
            inside = -1e-6 <= x <= 6 + 1e-6 and -1e-6 <= z <= 3 + 1e-6
            self.assertEqual(bool(self.mask[iz, ix]), inside and not hit, (x, z))

    def test_the_door_leaf_is_left_to_the_player(self):
        self.assertEqual({1, 2}, set(np.unique(self.floor)) - {0})
        shut = dict(self.frame, interactions=[])
        floor = lattice.decode(lattice.lattice(shut))[2]
        self.assertEqual({1}, set(np.unique(floor)) - {0})

    def test_grids_round_trip_and_clearance_counts_cells(self):
        self.assertEqual(self.mask.size, sum(self.nav["mask"]))
        self.assertTrue(((self.clear > 0) == self.mask).all())
        self.assertTrue(((self.floor > 0) == self.mask).all())
        # Beside the edge of the walkable area is one cell, and it never jumps by two.
        steps = np.abs(np.diff(self.clear, axis=1))[self.mask[:, 1:] & self.mask[:, :-1]]
        self.assertLessEqual(steps.max(), 1)
        self.assertEqual(self.clear[self.mask].min(), 1)


class SurfaceTest(unittest.TestCase):
    def test_a_grid_of_quads_becomes_few_exact_rectangles(self):
        # An L of 10 cm cells, as the compiler draws a floor around a corner.
        tris = []
        for i, j in np.ndindex(12, 9):
            if i > 7 and j > 3:
                continue
            a, b, c, d = i * 0.1, i * 0.1 + 0.1, j * 0.1, j * 0.1 + 0.1
            tris += [[[a, 0.3, c], [b, 0.3, c], [b, 0.3, d]], [[a, 0.3, c], [b, 0.3, d], [a, 0.3, d]]]
        t = np.array(tris)
        normal = np.tile([0.0, 1.0, 0.0], (len(t), 1))
        out = flatten(t, normal[0])
        area = lambda t: np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1).sum() / 2  # noqa: E731
        self.assertLessEqual(len(out), 6)
        self.assertAlmostEqual(area(out), area(t), places=9)
        self.assertTrue((out[:, :, 1] == 0.3).all())

    def test_furniture_uses_its_drawn_height_and_doors_are_not_volumes(self):
        boxes = dict(table=([4.5, 0.0, 0.45], [5.5, 0.78, 1.1]), cupboard=([0, 2.0, 0], [1, 2.4, 0.3]))
        found = surfaces.volumes(two_rooms(), boxes, {"table"})
        named = {v["owner"]: v for v in found if v["owner"]}
        self.assertEqual({"table", "cupboard"}, set(named))
        self.assertEqual([4.5, 0.0, 0.45], named["table"]["min"])
        self.assertEqual(0.78, named["table"]["max"][1])
        self.assertEqual((True, False), (named["table"]["loose"], named["cupboard"]["loose"]))
        walls = [v for v in found if v["kind"] == "wall"]
        self.assertEqual({(-1.0, 2.7)}, {(v["min"][1], v["max"][1]) for v in walls})

    def test_decor_goes_with_a_table_and_a_panel_on_the_wall_stays(self):
        boxes = dict(table=([0, 0, 0], [1, 0.8, 1]), cup=([0, 0.8, 0], [0.1, 0.9, 0.1]),
                     intercom=([0, 1.4, 0], [0.1, 1.6, 0.1]))  # fmt: skip
        self.assertEqual({"table": {"table", "cup"}}, loose.loose_sets(two_rooms(), boxes))


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg writes the Vorbis clips")
class SoundTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from concurrent.futures import ThreadPoolExecutor

        cls.manifest, cls.ogg, cls.wav = synth.render()
        cls._decoded = {}
        with ThreadPoolExecutor(4) as pool:
            for key, res in pool.map(cls._decode_one, ((n, k) for n in cls.manifest["clips"] for k in ("ogg", "wav"))):
                cls._decoded[key] = res

    @classmethod
    def _decode_one(cls, key):
        name, kind = key
        clip = cls.manifest["clips"][name]
        start, size = clip[kind]
        data = (cls.ogg if kind == "ogg" else cls.wav)[start : start + size]
        if kind == "ogg":
            data = subprocess.run(
                ["ffmpeg", "-v", "error", "-i", "pipe:0", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"],
                input=data, capture_output=True, check=True,
            ).stdout  # fmt: skip
            res = np.frombuffer(data, "<f4").reshape(-1, 2), dict(
                (n, v[2]) for n, v in synth.LOOPS.items()
            ).get(name, 32000)
        else:
            with wave.open(io.BytesIO(data)) as f:
                x = np.frombuffer(f.readframes(f.getnframes()), "<i2") / 32767
                res = x.reshape(-1, f.getnchannels()), f.getframerate()
        return key, res

    def decode(self, name, kind):
        return self._decoded[name, kind]

    def test_budget_and_repeatability(self):
        self.assertLessEqual(len(self.ogg), 500_000)
        self.assertLessEqual(len(self.wav), 700_000)
        self.assertEqual((self.manifest, self.ogg, self.wav), synth.render())

    def test_loops_are_level_and_have_no_seam(self):
        for name in synth.LOOPS:
            for kind in ("ogg", "wav"):
                x, rate = self.decode(name, kind)
                first, last = (round(t * rate) for t in self.manifest["clips"][name]["loop"][kind])
                self.assertGreaterEqual(len(x), last, (name, kind))
                body = x[first:last]
                self.assertAlmostEqual(synth.decibels(body), synth.LEVEL, delta=1.0, msg=(name, kind))
                usual = np.abs(np.diff(body, axis=0)).max()
                self.assertLessEqual(np.abs(body[0] - body[-1]).max(), usual, (name, kind))

    def test_every_sound_the_player_asks_for_exists_and_never_clips(self):
        source = (ROOT / "foundation/godot/audio.gd").read_text()
        asked = set(re.findall(r'play\("([a-z]+)"', source)) | {"room", "bath", "breeze", "tap", "shower"}
        asked |= {f"step_{s}_{i}" for s in ("wood", "tile", "balcony") for i in range(4)}
        self.assertLessEqual(asked, set(self.manifest["clips"]))
        for name in self.manifest["clips"]:
            for kind in ("ogg", "wav"):
                self.assertLess(np.abs(self.decode(name, kind)[0]).max(), 1.0, (name, kind))

    def test_every_sound_can_be_heard_from_a_phone(self):
        # Speech in a video is near -20 at the ear. The first release was at -45 and nobody heard it.
        floor = dict(step=-32, latch=-30, roll=-30, swish=-32, tap=-30, shower=-28)
        for name, clip in self.manifest["clips"].items():
            for kind in ("ogg", "wav"):
                level = synth.heard(*self.decode(name, kind)) + clip["gain_db"]
                if name in ("room", "bath", "breeze"):
                    continue
                low = floor[name.split("_")[0]]
                self.assertTrue(low <= level <= -18, (name, kind, round(level, 1), low))
        rumble = synth.ring(np.arange(8000) / 32000, 60, 0.03)
        with self.assertRaises(ValueError):
            synth.gain("rumble", rumble, 32000, -28)

    def test_a_shut_home_is_quiet(self):
        # The owner heard a loud hum with every window shut: the beds were set for a phone's speaker,
        # and headphones play the low half of them as well. So this one looks at the whole range.
        shut = float(re.search(r'"breeze":lerpf\((\.\d+),1\.,open\)', (ROOT / "foundation/godot/audio.gd").read_text())[1])
        most = dict(room=-46, bath=-42, breeze=-26)
        for name, high in most.items():
            clip = self.manifest["clips"][name]
            for kind in ("ogg", "wav"):
                level = synth.decibels(self.decode(name, kind)[0]) + clip["gain_db"]
                self.assertTrue(high - 16 <= level <= high, (name, kind, round(level, 1)))
        self.assertLess(most["breeze"] + 20 * np.log10(shut), most["room"])


class WiringTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "needs Node")
    def test_carrier_retries_inside_a_gesture_even_when_the_context_is_running(self):
        sound = SCRIPT[SCRIPT.index("const sound = (() =>"):SCRIPT.index("// ---------- Title")]
        script = """
        const assert = require('node:assert/strict')
        const store = new Map(), feel = { audio: true }, el = () => null, command = () => {}
        const navigator = { vendor: 'Apple Computer, Inc.', maxTouchPoints: 5 }
        let carrier, paused = false, gesture, allowed = false
        const isPaused = () => paused, addEventListener = (_, f) => gesture = f
        class Audio {
          constructor(url) { if (url) carrier = this }
          paused = true
          canPlayType() { return '' }
          async play() { if (!allowed) throw Error('gesture required'); this.paused = false }
          pause() { this.paused = true }
        }
        const window = { AudioContext: class {
          state = 'running'
          createGain() { return { connect() {}, gain: { cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} } } }
          createBufferSource() { return { connect() {}, start() {} } }
          createBuffer() {}
          async resume() { this.state = 'running' }
          async suspend() { this.state = 'suspended' }
        } }
        """ + sound + """
        const tap = { isTrusted: true }
        gesture(tap)
        assert(carrier.loop && carrier.paused)
        allowed = true
        gesture({ isTrusted: false })
        assert(carrier.paused)
        gesture(tap)
        assert(!carrier.paused)
        carrier.pause()
        gesture(tap)
        assert(!carrier.paused)
        paused = true
        sound.sync()
        gesture(tap)
        assert(carrier.paused)
        paused = false
        gesture(tap)
        assert(!carrier.paused)
        sound.toggle(tap)
        gesture(tap)
        assert(carrier.paused)
        sound.toggle(tap)
        assert(!carrier.paused)
        """
        subprocess.run(["node", "--input-type=commonjs", "-e", script], check=True)

    def test_the_player_is_wired_to_every_hook(self):
        """tour.gd hands feel_hooks.gd its commands, frames and pointers, each once."""
        text = (ROOT / "foundation/godot/tour.gd").read_text()
        for call in ("feel.setup(self)", "feel.command(args)", "feel.step(dt)", "feel.pointer(e)", "feel.input(e)"):
            self.assertEqual(1, text.count(call), call)

    def test_every_file_the_player_reads_is_staged_and_exported(self):
        read = set()
        for path in (ROOT / "foundation/godot").glob("*.gd"):
            read |= set(re.findall(r'res://((?:walking/)?[\w.]+\.(?:gd|bin|json|gdshader))"', path.read_text()))
        staged = (ROOT / "foundation/compile.py").read_text() + (ROOT / "foundation/audio/synth.py").read_text()
        exported = (ROOT / "foundation/export_web.py").read_text()
        for name in read - {"check.gd", "consumer_check.gd"}:
            if name.endswith(".gd") or name in ("surfaces.bin", "audio.json"):
                self.assertIn(name, exported)
                self.assertIn(Path(name).stem, staged)

    def test_engine_code_names_no_listing(self):
        self.assertEqual([], list(gates.lint()))


class HudTest(unittest.TestCase):
    def test_every_new_label_has_both_languages(self):
        table = SCRIPT[SCRIPT.index("const VI = {") : SCRIPT.index("const roomsVi")]
        known = set(re.findall(r"'((?:[^'\\]|\\.)+)'\s*:", table)) | set(re.findall(r"[{,\s](\w+):'", table))
        markup = re.sub(r"<svg.*?</svg>|<!--.*?-->", "", HUD, flags=re.S)
        shown = {t.strip() for t in re.findall(r">([^<>]+)<", markup)} - {""}
        shown |= set(re.findall(r'(?:aria-label|title)="([^"]+)"', markup))
        shown |= set(re.findall(r"\btr\('([^']+)'\)", SCRIPT))
        for part in ("REASONS", "VERDICTS"):
            shown |= set(re.findall(r": '([^']+)'", SCRIPT.split(f"const {part} = {{")[1].split("}")[0]))
        for source in ("measure.gd", "feel_hooks.gd"):
            text = (ROOT / "foundation/godot" / source).read_text()
            shown |= set(re.findall(r'(?:notice\.emit|say)\("([^"]+)"\)', text))
        # Letters on a key, the placeholder title and the value set before the first render.
        plain = {"Tour", "Midday", "Shift", "W A S D", "1 – 9", "—"} | set("FECLMPTN")
        self.assertEqual(set(), shown - known - plain)

    def test_exact_words_from_the_plan(self):
        for en, vi in {
            "Open door first": "Mở cửa trước", "Fits": "Vừa", "Tight": "Chật", "Doesn’t fit": "Không vừa",
            "Verified floor plan": "Mặt bằng đã đối chiếu", "Illustrative view": "Khung cảnh minh hoạ",
            "Estimated · reference only": "Ước tính · chỉ để tham khảo",
            "Furniture: estimated": "Nội thất: ước tính",
        }.items():  # fmt: skip
            self.assertRegex(SCRIPT, f"['\\s,{{]{re.escape(en)}'?:'{re.escape(vi)}'")

    def test_every_element_the_script_uses_is_in_the_markup(self):
        ids = set(re.findall(r'\bid="([^"]+)"', HUD))
        used = set(re.findall(r"\bel\('([^']+)'\)", SCRIPT)) - {"canvas", "tour"}
        self.assertEqual(set(), used - ids)

    def test_the_host_protocol_has_no_new_messages(self):
        self.assertEqual({"mirasa.tour/1"}, set(re.findall(r"mirasa\.tour/\d+", SCRIPT)))
        sent = set(re.findall(r"t: '(tour\.\w+)'", SCRIPT))
        self.assertEqual({f"tour.{t}" for t in ("hello", "ready", "state", "ui", "room", "action", "ack", "error")}, sent)
        heard = set(re.findall(r"case '(cmd\.\w+)'", SCRIPT))
        contract = (ROOT / "contracts/mirasa.tour-bridge-1.md").read_text()
        for command in heard:
            self.assertIn(command, contract)


if __name__ == "__main__":
    unittest.main()
