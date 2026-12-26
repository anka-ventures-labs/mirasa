"""The unit data, the kit and the B and H gates must bite, and only on real faults.

Run: python -m unittest discover -s foundation/kit -t .
"""

import json
import re
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path

import numpy as np

from foundation import compile as compiler
from foundation.assets import fetch
from foundation.atum.roomlight.atlas import FLOOR, Chart, Patch
from foundation.atum.solids.check import cast
from foundation.atum.solids.check import check as solid_check
from foundation.atum.interior import assemble, bath, openings, shell
from foundation.atum.roomlight import boxes
from foundation.kit import ARCHETYPES, blueprint, catalog, gates, schema
from foundation.kit.scene import Scene
from foundation.materials import palette as colours
from foundation.tools import new_unit
from pipeline import trace_plan

ROOT = Path(__file__).resolve().parents[2]
UNITS = sorted(p.parent for p in (ROOT / "units").glob("*/blueprint.json"))
SMOKE = ROOT / "units/_smoke"


def smoke():
    return json.loads((SMOKE / "blueprint.json").read_text())


def named(items, id):
    return next(i for i in items if i["id"] == id)


def row(unit, owner, feature):
    return next(
        r
        for r in unit["evidence"]["handedness"]
        if owner in (r.get("fixture"), r.get("opening")) and r["feature"] == feature
    )


def solids(s, owner):
    """(finish, points) of each solid that one thing is made of. A box comes as six faces of one body."""
    found = {}
    for _, m, q, _ in s.walk():
        if q.owner == owner:
            found.setdefault((m, id(getattr(q, "body", None) or q)), []).append(q[0])
    return [(m, np.concatenate(p)) for (m, _), p in found.items()]


def lay_out(unit):
    """A dry layout of a unit that may be broken: the frame and the feature lookup."""
    s, rects, _ = compiler.draw(unit, None)
    compiler.project_frame(s, unit, rects)

    def points(owner, feature):
        found = [q[0] for _, _, q, _ in s.walk() if (q.owner, q.part) == (owner, feature)]
        return np.concatenate(found) if found else None

    return s.spec, points


class Data(unittest.TestCase):
    def refuse(self, unit, text):
        with self.assertRaisesRegex(ValueError, text):
            blueprint.validate(unit)

    def test_units_are_valid(self):
        self.assertGreaterEqual(len(UNITS), 2)
        for folder in UNITS:
            with self.subTest(folder.name):
                blueprint.load(folder)

    def test_shape(self):
        changes = [
            lambda u: u.update(schema="mirasa.unit-blueprint/1"),
            lambda u: u.update(extra=1),
            lambda u: u["rooms"][0].update(extra=1),
            lambda u: u["fixtures"][0].update(yaw_deg=45),
            lambda u: u["fixtures"][0].update(pos=[1, "2"]),
            lambda u: u["fixtures"][0].update(pos=[1, True]),
            lambda u: u["fixtures"][0].update(type="throne"),
            lambda u: u["fixtures"][0].update(style="gilded"),
            lambda u: u["fixtures"][2]["params"].update(hob_at="left"),
            lambda u: u["openings"][0].update(kind="hatch"),
            lambda u: u["rooms"][0].pop("name"),
        ]
        for n, change in enumerate(changes):
            unit = smoke()
            change(unit)
            with self.subTest(n), self.assertRaises(schema.Invalid):
                blueprint.validate(unit)

    def test_references(self):
        unit = smoke()
        unit["fixtures"][0]["room"] = "attic"
        self.refuse(unit, "attic|room")
        unit = smoke()
        unit["fixtures"][1]["id"] = unit["fixtures"][0]["id"]
        self.refuse(unit, "Duplicate")
        unit = smoke()
        unit["props"][0]["on"] = "table.cellar"
        self.refuse(unit, "cellar|table")
        unit = smoke()
        unit["rooms"][0]["finishes"]["floor"] = "floor.lava"
        self.refuse(unit, "floor.lava")

    def test_empty_assembly(self):
        unit = smoke()
        unit["props"] = [dict(id="it", type="assembly", room="studio", pos=[13.6, 22.4])]
        self.refuse(unit, "it: give its parts")

    def test_only_data_in_a_unit(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = new_unit.create("home-1", tmp)
            (folder / "build.py").write_text("")
            with self.assertRaisesRegex(ValueError, "data files only"):
                blueprint.load(folder)

    def test_duplicate_keys_and_nan(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "blueprint.json"
            for text in ('{"a": 1, "a": 2}', '{"a": NaN}'):
                path.write_text(text)
                with self.subTest(text), self.assertRaises(ValueError):
                    blueprint.read(path)


class Emitter(unittest.TestCase):
    def test_a_measured_place_outlives_its_trace(self):
        kept = [dict(id="a", pos=[1, 1], size=[2, 2]), dict(id="b", pos=[3, 3]), dict(id="new", pos=[5, 5])]
        fresh = [dict(id="a", pos=[0, 0], size=[1, 1]), dict(id="b", pos=[4, 4])]
        self.assertEqual(trace_plan._merge(fresh, kept, ("pos", "size"), {"a", "new"}), [kept[0], dict(id="b", pos=[4, 4]), kept[2]])
        with self.assertRaisesRegex(ValueError, "new"):
            trace_plan._merge(fresh, kept, ("pos", "size"), {"a"})

    def test_verified_needs_evidence(self):
        unit = smoke()
        unit["evidence"]["plan"]["status"] = "verified"
        with self.assertRaisesRegex(blueprint.UnitError, "confirmed identity"):
            blueprint.validate(unit)

    def test_traced_units_follow_their_trace(self):
        """Emitting again from the trace gives the committed file, so neither has drifted."""
        # Join on the private evidence, since a public ID must not repeat the trace's unit number.
        def identity(site):
            return (site["building"], site["unit"]) if site.get("building") and site.get("unit") else site["id"]

        committed = {identity(json.loads((f / "blueprint.json").read_text())["unit"]): f for f in UNITS}
        checked = 0
        for path in sorted((ROOT / "data").glob("*.trace.json")):
            plan = trace_plan.compile_trace(json.loads(path.read_text()))
            folder = committed.get(identity(plan["site"]))
            if folder is None:
                continue
            text = (folder / "blueprint.json").read_text()
            with self.subTest(path.name):
                self.assertEqual(trace_plan.dump(trace_plan.emit(plan, json.loads(text))), text)
            checked += 1
        self.assertTrue(checked)


class Handedness(unittest.TestCase):
    """H1 to H3: one change at a time, on each kind of handed feature."""

    def refuse(self, unit, text):
        with self.assertRaisesRegex(blueprint.UnitError, text):
            blueprint.validate(unit)

    def test_measured_items_exist(self):
        unit = smoke()
        unit["evidence"]["measured"] = [dict(items=["nothing"], sources=[dict(photo="a.jpg")], doubt_m=0.05)]
        self.refuse(unit, "unknown items .'nothing'.")

    def test_mirror_must_be_explicit(self):
        for id in ("wardrobe", "kitchen", "shower"):
            unit = smoke()
            named(unit["fixtures"], id).pop("mirror_x")
            with self.subTest(id):
                self.refuse(unit, "H1")

    def test_hinge_and_active_must_be_explicit(self):
        for id, field in (("bath_door", "hinge"), ("bath_door", "swing_dir"), ("window", "active")):
            unit = smoke()
            named(unit["openings"], id).pop(field)
            with self.subTest(id, field=field), self.assertRaises(ValueError):
                blueprint.validate(unit)

    def test_flipped_mirror(self):
        for id in ("wardrobe", "kitchen", "basin", "shower"):
            unit = smoke()
            fx = named(unit["fixtures"], id)
            fx["mirror_x"] = not fx["mirror_x"]
            with self.subTest(id):
                self.refuse(unit, "H2")

    def test_one_shower_feature_alone(self):
        for field in ("drain_side", "handset_side", "door_side"):
            unit = smoke()
            p = named(unit["fixtures"], "shower")["params"]
            p[field] = {"left": "right", "right": "left"}[p[field]]
            with self.subTest(field):
                self.refuse(unit, "H2")

    def test_flipped_hinge(self):
        unit = smoke()
        named(unit["openings"], "bath_door")["hinge"] *= -1
        self.refuse(unit, "H3")

    def test_missing_anchor(self):
        unit = smoke()
        named(unit["fixtures"], "shower")["anchors"].pop()
        self.refuse(unit, "H1")

    def test_evidence(self):
        unit = smoke()
        unit["evidence"]["handedness"].remove(row(unit, "shower", "drain"))
        self.refuse(unit, "H3")
        unit = smoke()
        row(unit, "shower", "drain")["confidence"] = "high"
        self.refuse(unit, "H3")

    def test_geometry_is_measured(self):
        """H2 on the exported side: a kit that ignores the data must not pass."""
        unit = smoke()
        frame, points = lay_out(unit)
        self.assertEqual(list(gates.sides(unit, frame, points)), [])
        for id in ("wardrobe", "shower", "basin", "kitchen"):
            wrong = deepcopy(unit)
            fx = named(wrong["fixtures"], id)
            fx["mirror_x"] = not fx["mirror_x"]
            with self.subTest(id):
                found = list(gates.sides(wrong, frame, points))
                self.assertTrue(found and all(id in f for f in found), found)
        wrong = deepcopy(unit)
        named(wrong["openings"], "bath_door")["hinge"] *= -1
        self.assertEqual(len(list(gates.sides(wrong, frame, points))), 1)

    def test_every_handed_archetype_at_every_yaw(self):
        """The side the data promises is the side the geometry has, turned and mirrored."""
        tried = 0
        for item in ARCHETYPES.values():
            if item.kind != "fixture":
                continue
            features = item.features(item.fill())
            if not features:
                continue
            for yaw in (0, 90, 180, -90):
                for mirror in (False, True):
                    unit = smoke()
                    fx = dict(id="it", type=item.id, room="studio", pos=[14, 22], yaw_deg=yaw,
                              mirror_x=mirror)  # fmt: skip
                    fx["size"] = blueprint.nominal_size(fx)
                    unit.update(fixtures=[fx], openings=[], props=[])
                    frame, points = lay_out(unit)
                    with self.subTest(item.id, yaw=yaw, mirror=mirror):
                        self.assertEqual(list(gates.sides(unit, frame, points)), [])
                    tried += 1
        self.assertGreaterEqual(tried, 8 * 5)


class Walking(unittest.TestCase):
    def setUp(self):
        self.unit = smoke()
        self.frame, _ = lay_out(self.unit)

    def block(self, x, z, w, d):
        self.frame["colliders"].append(dict(kind="crate", at=[x, 1, z], size=[w, 2, d]))

    def test_clear(self):
        self.assertEqual(list(gates.passages(self.unit, self.frame)), [])
        self.assertEqual(list(gates.reach(self.frame)), [])
        self.assertEqual(list(gates.walks(self.frame)), [])

    def test_the_first_step_leads_somewhere(self):
        self.unit["tour"]["views"] = [dict(id="start")]
        name, eye, *_ = self.frame["views"][0]
        for turn in np.arange(0, 2 * np.pi, 0.2):
            target = [eye[0] + np.cos(turn), 1.3, eye[2] + np.sin(turn)]
            self.frame["views"][0] = [name, eye, target, 68]
            if not list(gates.first_steps(self.unit, self.frame)):
                break
        self.assertEqual(list(gates.first_steps(self.unit, self.frame)), [])
        way = np.array([target[0] - eye[0], target[2] - eye[2]])
        self.block(*(np.array([eye[0], eye[2]]) + way / np.linalg.norm(way) * 0.8), 0.2, 0.2)
        self.assertIn("metre of free floor", " ".join(gates.first_steps(self.unit, self.frame)))
        self.unit["tour"]["views"] = []
        self.assertEqual(list(gates.first_steps(self.unit, self.frame)), [])

    def test_a_visit_does_not_start_behind_a_door(self):
        door = next(i for i in self.frame["interactions"] if i["kind"] == "door")
        leaf = next(c for c in self.frame["colliders"] if c["id"] == door["block"])
        far = np.array(leaf["at"]) + 5
        self.frame["views"][0] = ["start", far.tolist(), [0, 0, 0], 68]
        self.assertEqual(list(gates.swept(self.frame)), [])
        x, _, z = np.array(leaf["at"]) - door["pivot"]
        for part in (0.1, 0.5, 0.9):
            a = door["angle"] * part
            eye = np.array(door["pivot"]) + [x * np.cos(a) + z * np.sin(a), 1.5, z * np.cos(a) - x * np.sin(a)]
            self.frame["views"][0] = ["start", eye.tolist(), [0, 0, 0], 68]
            self.assertIn("swings", " ".join(gates.swept(self.frame)))

    def test_blocked_door(self):
        self.block(15.75, 23, 0.6, 0.3)
        self.assertIn("bath_door", list(gates.passages(self.unit, self.frame))[0])
        self.assertTrue(any(t.startswith("bath") for t in gates.reach(self.frame)))
        self.assertEqual(len(list(gates.walks(self.frame))), 1)

    def test_an_arch_behind_a_counter_is_no_passage(self):
        arch = next(op for op in self.unit["openings"] if op["id"] == "bath_door")
        arch["kind"] = "arch"
        x, z = (arch["wall_coord"], arch["center"])[:: 1 if arch["wall_axis"] == "x" else -1]
        self.block(x, z, *((0.3, arch["width"] + 1) if arch["wall_axis"] == "x" else (arch["width"] + 1, 0.3)))
        self.assertIn(arch["id"], " ".join(gates.passages(self.unit, self.frame)))
        arch["passage"] = False
        self.assertNotIn(arch["id"], " ".join(gates.passages(self.unit, self.frame)))

    def test_an_open_leaf_before_the_next_door_can_be_shut(self):
        x, z, w, d = 15.75, 23, 0.6, 0.3
        self.block(x, z, w, d)
        self.frame["colliders"][-1].update(kind="door", owner="other")
        self.assertIn("bath_door", " ".join(gates.passages(self.unit, self.frame)))
        # The same leaf belongs to an inner door that a visitor can close.
        self.unit["openings"].append(dict(id="other", kind="door", wall_axis="z", wall_coord=22.0, center=12.6, width=0.6, from_room="studio", to_room="studio"))
        self.frame["openings"] = self.unit["openings"]
        self.assertNotIn("bath_door", " ".join(gates.passages(self.unit, self.frame)))
        self.assertEqual(list(gates.reach(self.frame, self.unit)), [])
        self.assertTrue(list(gates.reach(self.frame)))

    def test_view_inside_furniture(self):
        x, _, z = self.frame["views"][1][1]
        self.block(x, z, 0.3, 0.3)
        self.assertTrue(any("inside something" in t for t in gates.reach(self.frame)))


class Agnostic(unittest.TestCase):
    def plant(self, name, text):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "foundation").mkdir()
            home = root / "units/tower9-0412"
            home.mkdir(parents=True)
            about = dict(id="xx-tower9-0412", building="Harbour Tower9", unit="0412")
            plan = dict(plan=dict(status="estimated"))
            (home / "blueprint.json").write_text(json.dumps(dict(unit=about, evidence=plan)))
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
            return list(gates.lint(root))

    def test_engine_is_clean(self):
        self.assertEqual(list(gates.lint()), [])

    def test_unicode_building_in_another_unit(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, building in (("first", "Harbour"), ("second", "Thành Phố")):
                home = root / "units" / name
                home.mkdir(parents=True)
                data = dict(unit=dict(id=name, building=building), evidence=dict(plan={}))
                (home / "blueprint.json").write_text(json.dumps(data))
            (root / "web").mkdir()
            (root / "web/unit_frame.json").write_text("{}")
            (root / "web/scene.bin").write_bytes("THÀNH PHỐ".encode())
            found = list(gates.foreign(root / "units/first", root))
            self.assertEqual(len(found), 1)
            self.assertIn("thành phố", found[0])

    def test_planted_names(self):
        private = "/" + "Users/someone/kit"
        for text in ("# tower9", 'x = "0412"', "HARBOUR = 1", gates.BRANDS.split()[0], private):
            for name in ("foundation/kit/a.py", "foundation/godot/b.gd", "foundation/c.json"):
                with self.subTest(text, name=name):
                    self.assertEqual(len(self.plant(name, text)), 1)
        self.assertEqual(self.plant("foundation/a.py", "tower = 90412"), [])

    def test_code_in_a_unit(self):
        self.assertEqual(len(self.plant("units/tower9-0412/extra.py", "")), 1)

    def test_catalog_is_current(self):
        self.assertEqual(catalog.PATH.read_text(), catalog.render())


class Kit(unittest.TestCase):
    def test_every_style_builds(self):
        """Each fixture and prop, in each style, draws only roles that the palette has."""
        roles = set(colours.merge(None)[0]["roles"])
        for item in ARCHETYPES.values():
            if item.kind not in ("fixture", "prop"):
                continue
            for style in [None, *item.styles]:
                unit = smoke()
                fixed = dict(id="it", type=item.id, room="studio", pos=[13.6, 22.4])
                if style:
                    fixed["style"] = style
                unit.update(openings=[], fixtures=[], props=[])
                if item.kind == "fixture":
                    fixed.update(yaw_deg=0, mirror_x=False)
                    fixed["size"] = blueprint.nominal_size(fixed)
                    unit["fixtures"] = [fixed]
                else:
                    if item.id == "assembly":
                        cube = dict(shape="box", role="joinery.white", size=[0.1, 0.1, 0.1])
                        fixed["params"] = dict(parts=[cube])
                    unit["props"] = [fixed]
                with self.subTest(item.id, style=style):
                    s, _, _ = compiler.draw(unit, None)
                    mine = [q for _, _, q, _ in s.walk() if q.owner == "it"]
                    self.assertTrue(mine)
                    self.assertTrue(all(np.isfinite(q[0]).all() for q in mine))
                    used = {m for mats in s.parts.values() for m in mats}
                    self.assertLessEqual(used, roles | set(s.materials))

    def draw_one(self, **fixed):
        unit = smoke()
        fx = dict(dict(id="it", room="studio", pos=[13.6, 22.4], yaw_deg=0, mirror_x=False), **fixed)
        fx["size"] = blueprint.nominal_size(fx)
        unit.update(openings=[], fixtures=[fx], props=[])
        s, _, _ = compiler.draw(unit, None)
        return s

    def test_ends_follow_their_parameters(self):
        """The round end, the hob, the niche and the round corner sit where the parameter says."""
        for type_, field, feature, opposite in (
            ("peninsula", "round_side", "round", "hob"),
            ("cupboard_wall", "niche_side", "niche", None),
        ):
            for side, at in (("left", -1), ("right", 1)):
                s = self.draw_one(type=type_, params={field: side})
                with self.subTest(type_, side=side):
                    self.assertGreater(at * (s.centre("it", feature)[0] - 13.6), 0.2)
                    if opposite:
                        self.assertLess(at * (s.centre("it", opposite)[0] - 13.6), -0.2)

    def test_open_wardrobe_bay_reaches_the_floor(self):
        boards = {}
        for base in ("cupboard", "open"):
            s = self.draw_one(type="wardrobe", style="sliding", params=dict(shelf_base=base))
            boards[base] = sum(0.2 < q[0][:, 1].max() < 0.6 and q[0][:, 0].min() > 14.2
                               for _, m, q, _ in s.walk() if q.owner == "it" and m == "joinery.light")
        self.assertGreater(boards["open"], boards["cupboard"])

    def heights(self, s, *owners):
        found = np.concatenate([q[0] for _, _, q, _ in s.walk() if q.owner in owners])
        return float(found[:, 1].min()), float(found[:, 1].max())

    def test_a_soffit_lowers_what_hangs_from_it(self):
        """Lamps, tall joinery and the crown moulding follow the lower part of a ceiling."""
        unit = smoke()
        room = unit["rooms"][0]
        rect = room.get("rects", [room])[0]
        low, high = rect["min"], rect["max"]
        middle = (low[0] + high[0]) / 2
        room["soffits"] = [dict(min=low, max=[middle, high[1]], height=2.4)]
        unit["shell"]["cornice"] = dict(height=0.1)
        z = (low[1] + high[1]) / 2
        room["lighting"] = dict(downlights=[[low[0] + 0.5, z], [high[0] - 0.5, z]])
        lamp = dict(type="ac_cassette", room=room["id"], yaw_deg=0, size=[0.6, 0.2])
        panel = dict(type="wall_panel", room=room["id"], yaw_deg=0, size=[0.4, 0.03])
        unit.update(openings=[], props=[], fixtures=[
            dict(lamp, id="under", pos=[low[0] + 0.8, z]), dict(lamp, id="beside", pos=[high[0] - 0.8, z]),
            dict(panel, id="short", pos=[low[0] + 0.8, z]), dict(panel, id="tall", pos=[high[0] - 0.8, z])])
        blueprint.references(unit, set(colours.merge(None)[0]["roles"]))
        s, _, _ = compiler.draw(unit, None)
        h = unit["shell"]["ceiling_height"]
        spots = sorted(round(v[1], 2) for v in s.spec["spots"] if low[1] <= v[2] <= high[1] and low[0] <= v[0] <= high[0])
        self.assertEqual(spots, [2.34, round(h - 0.056, 2)])
        self.assertLess(self.heights(s, "under")[1], 2.41)
        self.assertGreater(self.heights(s, "beside")[1], h - 0.05)
        self.assertAlmostEqual(self.heights(s, "short")[1] / self.heights(s, "tall")[1], 2.4 / h, 2)
        crowns = {round(float(q[0][:, 1].max()), 2) for _, m, q, _ in s.walk() if m == "joinery.white" and not q.owner
                  and abs(np.ptp(q[0][:, 1]) - 0.016) < 1e-3}
        self.assertLessEqual({2.4, round(h, 2)}, crowns | {round(c + 0.084, 2) for c in crowns})

    def test_a_crown_moulding_shows_no_hollow_where_it_ends(self):
        """A lower ceiling cuts it short. Behind it lies wall that no light was measured on."""
        s = Scene()
        s.paint(*colours.resolve(colours.merge(None)[0])[:2])
        for side in (1, -1):
            s.parts.clear()
            with s.frame(name="Apartment_Test"):
                shell.cornice(s, dict(width=2.0, height=0.09, depth=0.08, y=2.6, z=side * 0.064, side=side))
            pieces = [q for *_, q, _ in s.walk()]
            p = np.concatenate([q[0][q[3].reshape(-1, 3)] for q in pieces]).astype("f8")
            n = np.concatenate([q[1][q[3].reshape(-1, 3)[:, 0]] for q in pieces])
            # Every face shows its front to the room, the ends too.
            face = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0])
            self.assertTrue(((face * n).sum(1) > 0).all())
            # Rays along the wall into either end, and up the slit between moulding and wall.
            inside = [(y, side * z) for y in np.linspace(2.515, 2.595, 9) for z in np.linspace(0.061, 0.072, 5)]
            ways = [((e * 1.3, y, z), (-e, 0, 0)) for e in (-1, 1) for y, z in inside]
            ways += [((x, 2.3, side * 0.062), (0, 1, 0)) for x in (-0.9, 0, 0.9)]
            start, d = (np.array(v, float) for v in zip(*ways))
            far, hit, _ = cast(start, d, p.reshape(-1, 3), np.arange(p.size // 3).reshape(-1, 3))
            np.testing.assert_allclose(far, [0.3] * (2 * len(inside)) + [0.21] * 3, atol=1e-4)
            # Its slanting ends keep the texels of a wall even where a full page left the fewest.
            for piece in pieces:
                q = Patch(piece, "Apartment_Test", "wall")
                chart = Chart(q, True)
                chart.plan(FLOOR, True)
                k = q.local / q.size * (np.array(chart.fine) - 1)
                a, b, c = (np.concatenate([q.p, k], 1)[q.faces[:, i]] for i in range(3))
                for i in range(len(a)):
                    edges = np.array([b[i] - a[i], c[i] - a[i]])
                    u = edges[0, :3] / np.linalg.norm(edges[0, :3])
                    v = edges[1, :3] - (edges[1, :3] @ u) * u
                    flat = np.array([[e[:3] @ u, e[:3] @ v / np.linalg.norm(v)] for e in edges])
                    least = np.linalg.svd(np.linalg.solve(flat, edges[:, 3:]), compute_uv=False)[-1]
                    self.assertGreater(least, 2 * FLOOR - 0.5)

    def test_over_a_rail_there_is_air(self):
        """A tiled or coloured balcony wall was carried on from the handrail up to the ceiling."""
        unit = smoke()
        at = next(i for i, o in enumerate(unit["openings"]) if o["kind"] == "window")
        old = unit["openings"][at]
        rail = {k: old[k] for k in ("id", "from_room", "wall_axis", "wall_coord", "center", "width")} | dict(kind="balcony_rail")
        named(unit["rooms"], rail["from_room"])["finishes"] = dict(walls="tile.cool")
        across = 0 if rail["wall_axis"] == "x" else 2

        def over(kind):
            unit["openings"][at] = kind
            s, _, _ = compiler.draw(unit, None)
            return [m for _, m, (p, *_), _ in s.walk() if abs(p[:, across] - rail["wall_coord"]).max() < 0.15
                    and abs(p[:, 2 - across].mean() - rail["center"]) < 0.1 and 1.4 < p[:, 1].min() < 3 and np.ptp(p[:, 1]) > 0.02]

        self.assertFalse(over(rail))
        self.assertTrue(over(old), "over a window the wall goes on")

    def test_obscured_glass_glows_and_lets_the_daylight_in(self):
        """Out of the box: a unit that only says ``frosted`` got a black window and a room without daylight."""
        unit = smoke()
        next(o for o in unit["openings"] if o["kind"] == "window")["frosted"] = True
        s, _, _ = compiler.draw(unit, None)
        worn = {m for mats in s.parts.values() for m, pieces in mats.items() if any(q.owner == "window" for q in pieces)}
        pane = next(m for m in worn if s.look(m).get("name") == "frosted")
        self.assertGreater(s.materials[pane][6], 0, "it has a light of its own")
        self.assertTrue(s.passes(pane) and s.passes("glass") and not s.passes("wall.paint"))
        self.assertFalse(s.shaded(pane))

    def blind(self, **params):
        """The pieces of a zebra blind on the smoke unit's window, by finish, in the window's own axes: along it, up, into the room."""
        unit = smoke()
        pane = next(o for o in unit["openings"] if o["kind"] == "window")
        pane.update(style="sash_over_fixed", split=0.4)
        pane["curtain"] = dict(style="zebra", params=params, finishes=dict(curtain="textile.throw", cassette="metal.brass"))
        s, _, _ = compiler.draw(unit, None)
        cross = pane["wall_axis"] == "x"
        found = {}
        for m, p in solids(s, pane["id"]):
            at = p[:, [2, 1, 0] if cross else [0, 1, 2]] - [pane["center"], 0, pane["wall_coord"]]
            found.setdefault(m, []).append((at.min(0), at.max(0)))
        return pane, found, s

    def test_a_zebra_blind_covers_its_share_in_stripes(self):
        cover = {}
        for overlap in (0, 0.5, 1):
            pane, found, s = self.blind(drop=1, overlap=overlap)
            cloth = found["textile.throw"]
            low, high = min(a[1] for a, _ in cloth), max(b[1] for _, b in cloth)
            cover[overlap] = sum(b[1] - a[1] for a, b in cloth) / (high - low)
            self.assertGreater(low, pane.get("sill", 0.64), "it ends over the sill")
            self.assertLess(low, pane.get("sill", 0.64) + 0.09)
            self.assertEqual(len(found["metal.brass"]), 2, "a cassette and the bar at the foot")
            self.assertFalse(found.get("joinery.trim"), "the cassette takes the place of the boxed head trim")
            self.assertFalse(s.spec["curtains"], "it does not draw along a rail")
            self.assertTrue(s.passes("textile.voile") and not s.shaded("textile.voile"), "daylight comes through the sheer, and lights it")
            self.assertEqual(len(found["textile.voile"]), 1)
        self.assertAlmostEqual(cover[0], 0.55, delta=0.05)
        self.assertTrue(cover[0] < cover[0.5] < cover[1] - 0.1)
        self.assertAlmostEqual(cover[1], 1, 2)
        half = {d: min(a[1] for a, _ in self.blind(drop=d)[1]["textile.throw"]) for d in (0.5, 1)}
        self.assertAlmostEqual(half[0.5] - half[1], (2.4 - half[1]) / 2, delta=0.1)
        # Raised, it hides nothing but the head of the frame.
        pane, found, _ = self.blind(drop=0.02)
        self.assertGreater(min(a[1] for m in ("textile.throw", "metal.brass") for a, _ in found.get(m, [])), pane.get("height", 2.42) - 0.14)

    def test_two_blinds_meet_at_the_upright_and_stand_clear_of_the_wall(self):
        pane, found, s = self.blind(drop=1, panels=2)
        cases = sorted((c for c in found["metal.brass"] if c[1][1] - c[0][1] > 0.06), key=lambda c: c[0][0])
        self.assertEqual(len(cases), 2)
        joint = pane["active"] * pane["width"] * (0.5 - pane["split"])
        for x in (cases[0][1][0], cases[1][0][0]):
            self.assertAlmostEqual(x, joint, delta=0.005)
        face = smoke()["shell"]["wall_thickness"] / 2
        for m in ("textile.throw", "metal.brass"):
            for a, b in found[m]:
                self.assertGreater(min(abs(a[2]), abs(b[2])), face)

    def test_a_curtain_hangs_from_the_box_over_its_window(self):
        unit = smoke()
        pane = next(o for o in unit["openings"] if o["kind"] == "window")
        pane["curtain"] = dict(style="pleat_sheer")
        room = named(unit["rooms"], pane["from_room"])
        rect = room.get("rects", [room])[0]
        for height in (None, 2.55):
            if height:
                room["soffits"] = [dict(min=rect["min"], max=rect["max"], height=height)]
            s, _, _ = compiler.draw(unit, None)
            self.assertEqual({c["height"] for c in s.spec["curtains"]}, {height or unit["shell"]["ceiling_height"]})

    def test_a_curtain_may_hang_beside_the_glass_but_not_in_the_wall(self):
        unit = smoke()
        pane = next(o for o in unit["openings"] if o["kind"] == "window")
        cross = pane["wall_axis"] == "x"
        rect = next(r for r in named(unit["rooms"], pane["from_room"]).get("rects", [named(unit["rooms"], pane["from_room"])])
                    if r["min"][int(cross)] <= pane["center"] <= r["max"][int(cross)] and pane["wall_coord"] in (r["min"][int(not cross)], r["max"][int(not cross)]))

        def rails(**params):
            pane["curtain"] = dict(style="blackout", params=params)
            s, _, _ = compiler.draw(unit, None)
            at = {c["side"]: s.copies[c["name"][:-1]][0][2 if cross else 0] for c in s.spec["curtains"]}
            return at, s.spec["curtains"]

        at, held = rails(beyond=0)
        self.assertAlmostEqual(at[1] - at[-1], pane["width"], 6)
        at, held = rails(beyond=1.2, tied=True)
        half = unit["shell"]["wall_thickness"] / 2
        for side, wall in ((-1, rect["min"][int(cross)] + half), (1, rect["max"][int(cross)] - half)):
            reach = pane["width"] / 2 + 1.2
            self.assertAlmostEqual(at[side], side * min(side * pane["center"] + reach, max(side * wall - 0.02, side * pane["center"] + pane["width"] / 2)), 6)
        for c in held:
            self.assertAlmostEqual(c["span"], abs(at[c["side"]] - pane["center"]), 6, "drawn, the two meet in the middle")
            self.assertTrue(c["tied"])

    def test_a_tied_drape_has_the_same_waist_in_the_model_and_in_the_player(self):
        code = (compiler.ROOT / "foundation/atum/handling/cloth.gdshaderinc").read_text()
        self.assertIn("if (y>.42) return .46+.54*pow((y-.42)/.58,.65);", code)
        self.assertIn("return .46+.29*smoothstep(0.,1.,(.42-y)/.26);", code)
        np.testing.assert_allclose(openings.held(np.array([0, 0.42, 1])), [0.75, 0.46, 1])

    def test_one_room_may_have_a_skirting_of_its_own(self):
        unit = smoke()
        pane = next(o for o in unit["openings"] if o["kind"] == "window")
        room = named(unit["rooms"], pane["from_room"])
        room["finishes"].pop("wall_tile", None)
        room["baseboard"] = dict(height=0.13, finish="accent.warm")
        s, _, _ = compiler.draw(unit, None)
        own = np.concatenate([q[0] for _, m, q, _ in s.walk() if m == "accent.warm" and not q.owner])
        self.assertAlmostEqual(own[:, 1].max(), 0.13 + room.get("floor_y", 0), 3)
        rest = [q for _, m, q, _ in s.walk() if m == unit["shell"]["baseboard"]["finish"] and not q.owner]
        self.assertTrue(rest, "the other rooms keep the home's")

    def test_a_panel_may_keep_its_measured_height(self):
        for metric, high in ((False, 0.66 * 2.5 / 2.8), (True, 0.66)):
            unit = smoke()
            unit["shell"]["ceiling_height"] = 2.5
            s = compiler.Scene()
            s.paint(*colours.resolve(colours.merge(None)[0])[:2])
            s.spec.update(colliders=[], interactions=[])
            assemble.fixture(s, dict(id="it", type="wall_panel", pos=[0, 0], params=dict(height=0.66, bottom=0.8, metric=metric)), 0, 2.5)
            drawn = np.concatenate([q[0] for _, _, q, _ in s.walk()])
            self.assertAlmostEqual(np.ptp(drawn[:, 1]), high, 3)

    def test_a_runner_lies_on_the_quilt(self):
        for cover in ("quilted", "flat"):
            s = self.draw_one(type="bed", style="panel_box", params=dict(duvet=0.2, runner=0.5, cover=cover))
            cloth, quilt = (np.concatenate([q[0] for _, m, q, _ in s.walk() if m == role]) for role in ("textile.runner", "textile.throw"))
            top = cloth[cloth[:, 1] > cloth[:, 1].max() - 0.05]
            under = quilt[(np.abs(quilt[:, None, [0, 2]] - top[None, ::7, [0, 2]]).max(2) < 0.05).any(1)]
            self.assertGreater(np.median(top[:, 1]), np.percentile(under[:, 1], 90) - 0.004)
            self.assertGreater(np.ptp(cloth[:, 1]), 0.1, "it hangs over both sides")

    def test_many_curtains_weigh_no_more_than_two(self):
        def weight(count, **params):
            unit = smoke()
            pane = next(o for o in unit["openings"] if o["kind"] == "window")
            unit["openings"].remove(pane)
            wide = pane["width"] / count
            for i in range(count):
                at = pane["center"] + (i - (count - 1) / 2) * wide
                unit["openings"].append(dict(pane, id=f"window_{i}", width=wide - 0.1, center=at, curtain=dict(params=params)))
            s, _, _ = compiler.draw(unit, None)
            return sum(len(q[0]) for name, _, q, _ in s.walk() if name.startswith("Curtain"))

        self.assertGreater(weight(2), 0)
        self.assertLess(weight(4), 1.05 * weight(2))
        self.assertEqual(weight(4, detail=1), 2 * weight(2))

    def test_a_small_pendant_keeps_a_sound_shade(self):
        for diameter in (0.12, 0.2, 0.36, 0.9):
            s = self.draw_one(type="pendant", params=dict(diameter=diameter))
            pieces = [q for _, _, q, _ in s.walk() if (getattr(q, "body", None) or {}).get("label") == "pendant shade"]
            with self.subTest(diameter):
                self.assertEqual(solid_check(pieces[0].body, pieces)[0], [])

    def test_a_low_ceiling_leaves_the_worktop_alone(self):
        """Under 2.43 m a run used to shrink as a whole, to a counter at 0.76 m."""
        for ceiling in (2.43, 2.67, 2.8, 3.05):
            for type_, slot, want in (("kitchen_run", "stone.counter", 0.876), ("fridge", "appliance.steel", 1.95)):
                unit = smoke()
                unit["shell"]["ceiling_height"] = ceiling
                fx = dict(id="it", type=type_, room="studio", pos=[13.6, 22.4], yaw_deg=0, mirror_x=False)
                fx["size"] = blueprint.nominal_size(fx)
                unit.update(openings=[], fixtures=[fx], props=[])
                s, _, _ = compiler.draw(unit, None)
                mine = [(m, q[0][:, 1].max()) for _, m, q, _ in s.walk() if q.owner == "it"]
                with self.subTest(type_, ceiling=ceiling):
                    self.assertAlmostEqual(max(y for m, y in mine if m == slot), want, 2)
                    self.assertLess(max(y for _, y in mine), ceiling)
                    self.assertGreater(max(y for _, y in mine), ceiling - 0.02)

    def test_joinery_and_fittings_take_their_own_height(self):
        for given, want in ((dict(type="wardrobe", params=dict(top=2.1)), 2.1), (dict(type="fridge", params=dict(height=1.5, over_cabinet=False)), 1.5)):
            s = self.draw_one(**given)
            self.assertAlmostEqual(max(q[0][:, 1].max() for _, _, q, _ in s.walk() if q.owner == "it"), want, 1)
        for lift in (-0.2, 0.1):
            s = self.draw_one(type="basin_mirror", params=dict(lift=lift, mirror_bottom=1.0))
            self.assertAlmostEqual(max(q[0][:, 1].max() for _, m, q, _ in s.walk() if q.owner == "it" and m == "stone.counter"), 0.8365 + lift, 2)

    def test_a_leaf_that_folds_back_lies_flat_beside_its_door(self):
        for hinge in (-1, 1):
            for swing in (-1, 1):
                unit = smoke()
                op = next(o for o in unit["openings"] if o["id"] == "bath_door")
                op.update(hinge=hinge, swing_dir=swing, folds_back=True)
                s, _, _ = compiler.draw(unit, None)
                leaf = next(c for c in s.spec["colliders"] if c.get("owner") == "bath_door" and c["kind"] == "door")
                along, over = (2, 0) if op["wall_axis"] == "x" else (0, 2)
                with self.subTest(hinge=hinge, swing=swing):
                    self.assertGreater(leaf["size"][along], 0.5)
                    off = (leaf["at"][over] - op["wall_coord"]) * swing
                    self.assertGreater(off - leaf["size"][over] / 2, 0.05, "clear of the wall")
                    self.assertLess(off, 0.25)
                    self.assertGreater(abs(leaf["at"][along] - op["center"]), op["width"] / 2, "beside the opening")

    def test_a_painted_corner_is_closed_and_skirted(self):
        unit = smoke()
        unit.update(openings=[], fixtures=[], props=[])
        room = dict(unit["rooms"][0], rects=[dict(min=[0, 0], max=[4, 2]), dict(min=[0, 2], max=[2, 4])])
        room.pop("min", None), room.pop("max", None), room.pop("soffits", None)
        room["finishes"] = {k: v for k, v in room.get("finishes", {}).items() if k != "wall_tile"}
        unit["rooms"] = [room]
        unit.pop("tour", None)
        s, _, _ = compiler.draw(unit, None)
        # The corner at (2, 2) points into the room, away from the missing quarter.
        half = unit["shell"]["wall_thickness"] / 2

        def pieces(out, low, high):
            """The drawn faces that lie wholly in the open square, from the walls' faces to the corner."""
            found = [q[0] for _, _, q, _ in s.walk() if (q[0].min(0)[[0, 2]] > 2 - out - 1e-3).all() and (q[0].max(0)[[0, 2]] < 2.002).all()
                     and q[0][:, 1].min() > low and q[0][:, 1].max() < high]
            return np.concatenate(found) if found else np.zeros((1, 3))

        wall = pieces(half, -0.01, 9)
        np.testing.assert_allclose(wall.min(0), [2 - half, 0, 2 - half], atol=1e-3)
        self.assertAlmostEqual(wall[:, 1].max(), unit["shell"]["ceiling_height"], 2)
        foot = pieces(half + 0.0125, -0.01, 0.07)
        np.testing.assert_allclose(foot.min(0), [2 - half - 0.0125, 0, 2 - half - 0.0125], atol=1e-3)

    def test_a_kitchen_takes_the_widths_of_its_own_units(self):
        plain = ARCHETYPES["kitchen_run"].fill(None, None)
        self.assertAlmostEqual(blueprint.nominal_size(dict(type="kitchen_run", yaw_deg=0))[0], 0.002 + 6 * 0.534, 3)
        self.assertEqual(plain["widths"], [])
        widths = [0.63, 0.46, 0.6, 0.45]
        s = self.draw_one(type="kitchen_run", params=dict(modules=["drawers_2", "door", "open", "door"], widths=widths, sink_at=0.5,
                                                          hob_at=2.5, upper_widths=[1, 1.14], sink="single"))
        left = 13.6 - (sum(widths) + 0.002) / 2
        front = [(q[0].min(0), q[0].max(0)) for _, m, q, _ in s.walk() if m == "joinery.mid" and q[0][:, 2].min() > 22.4 + 0.25]
        spans = {(round(float(a[0]) - left, 1), round(float(b[0]) - left, 1)) for a, b in front if b[0] - a[0] > 0.3}
        self.assertLessEqual({(0.0, 0.6), (0.6, 1.1), (1.7, 2.1)}, spans)
        self.assertFalse(any(a > 1.1 and b < 1.7 for a, b in spans), "nothing closes the niche")
        bowl = next(r for r in s.receptacles)
        self.assertAlmostEqual(bowl["mouth"][0] - left, 0.315 + 0.004, 2)

    def test_a_kitchen_may_hang_and_stand_lower(self):
        """Worktop and wall units take their measured heights, and the end of the splashback turns the corner."""
        want = dict(lift=-0.05, upper_bottom=1.43, fascia=0.05, splash=0.62, hood_width=0.64, hood="slim", under_light=False)
        s = self.draw_one(type="kitchen_run", params=dict(want, splash_end="left"))
        mine = [(m, q[0]) for _, m, q, _ in s.walk() if q.owner == "it"]
        self.assertAlmostEqual(max(p[:, 1].max() for m, p in mine if m == "stone.counter"), 0.826, 3)
        self.assertAlmostEqual(min(p[:, 1].min() for m, p in mine if m == "joinery.light"), 1.43, 3)
        steel = [p for m, p in mine if m == "metal.steel" and p[:, 1].min() > 1.2]
        self.assertAlmostEqual(np.ptp(np.concatenate(steel)[:, 0]), 0.636, 2)
        left = 13.6 - blueprint.nominal_size(dict(type="kitchen_run", yaw_deg=0))[0] / 2
        turned = [p for m, p in mine if m == "accent.splash" and np.ptp(p[:, 0]) < 1e-4]
        self.assertEqual({round(float(p[:, 0].mean()) - left, 3) for p in turned}, {0.003})
        self.assertAlmostEqual(max(p[:, 1].max() for p in turned), 1.422, 3)

    def test_flaps_split_only_their_own_wall_unit(self):
        def joints(**params):
            s = self.draw_one(type="kitchen_run", params=dict(hood="none", under_light=False, upper_split=1.9, **params))
            fronts = [p for m, p in solids(s, "it") if m == "joinery.light"]
            return sum(abs(p[:, 1].min() - 1.9015) < 0.002 for p in fronts)

        self.assertEqual(joints(), 6)
        self.assertEqual(joints(flaps=[2, 5]), 2)

    def test_a_bay_is_open_and_holds_its_microwave(self):
        for kind, machine in (("bay", False), ("microwave", True)):
            s = self.draw_one(type="kitchen_run", params=dict(modules=["door", kind, "door", "door"], widths=[0.5, 0.7], cooktop="none", sink="none"))
            left = 13.6 - (0.5 + 0.7 + 2 * 0.534 + 0.002) / 2
            inside = [m for m, p in solids(s, "it") if np.all(p.min(0) > [left + 0.52, 0.27, 22.4 - 0.2]) and np.all(p.max(0) < [left + 1.18, 0.73, 22.4 + 0.335])]
            with self.subTest(kind):
                self.assertEqual("panel.black" in inside, machine)
                self.assertNotIn("joinery.mid", inside, "no front closes it")

    def test_a_narrow_sink_and_hob(self):
        s = self.draw_one(type="kitchen_run", params=dict(sink_width=0.7, hob_width=0.6))
        for feature, want in (("sink", 0.7), ("hob", 0.6)):
            found = np.concatenate([q[0] for _, _, q, _ in s.walk() if (q.owner, q.part) == ("it", feature)])
            self.assertAlmostEqual(np.ptp(found[:, 0]), want, delta=0.03)

    def test_a_riser_may_stand_off_the_middle(self):
        """Its hand shower goes with it, and is judged from the riser, in a mirrored shower too."""
        for mirrored in (False, True):
            for side in ("left", "right"):
                unit = smoke()
                fx = named(unit["fixtures"], "shower")
                fx.update(mirror_x=mirrored)
                fx["params"] = dict(fx.get("params") or {}, riser="back", riser_offset=-0.15, handset_side=side)
                fx["style"] = "recessed"
                item, p = blueprint.model(fx)
                fx["anchors"] = [dict(feature=n, side=blueprint.side_name("fixture", blueprint.seen_side(fx, at))) for n, at in item.features(p).items()]
                frame, points = lay_out(unit)
                with self.subTest(side, mirrored=mirrored):
                    self.assertFalse([w for w in gates.sides(unit, frame, points) if w.startswith("shower")])

    def test_a_low_shelf_keeps_its_leg_on_the_floor(self):
        for lift in (-0.1, 0.05):
            s = self.draw_one(type="vanity", params=dict(lift=lift))
            low, high = self.heights(s, "it")
            self.assertAlmostEqual(low, 0.007, 3)
            top = max(q[0][:, 1].max() for _, m, q, _ in s.walk() if q.owner == "it" and m == "joinery.dark")
            self.assertAlmostEqual(top, 0.8455 + lift, 3)

    def test_an_open_bedside_bay(self):
        s = self.draw_one(type="low_cabinet", params=dict(open_rows=1, rows=2))
        fronts = [p for m, p in solids(s, "it") if m == "joinery.light"]
        self.assertEqual(len(fronts), 1)
        self.assertLess(fronts[0][:, 1].max(), 0.3)
        middle = [p for _, p in solids(s, "it") if p[:, 1].min() < 0.4 < p[:, 1].max()]
        self.assertTrue(all(np.ptp(p[:, 0]) < 0.02 or np.ptp(p[:, 2]) < 0.02 for p in middle), "only its sides and its back")

    def test_boards_of_a_bay_take_their_heights(self):
        unit = smoke()
        s = self.draw_one(type="wardrobe", params=dict(shelves=[0.9, 1.3, 1.8]))
        scale = unit["shell"]["ceiling_height"] / 2.8
        boards = {round(float(q[0][:, 1].mean() / scale), 2) for _, _, q, _ in s.walk() if q.owner == "it" and q.part == "shelf"}
        self.assertLessEqual({1.3, 1.8}, boards)

    def test_chairs_may_be_pushed_in(self):
        def deep(**params):
            s = self.draw_one(type="dining_set", params=dict(height=0.73, thickness=0.022, **params))
            p = np.concatenate([q[0] for _, _, q, _ in s.walk() if q.owner == "it"])
            return np.ptp(p[:, 2]), p[:, 1].max()

        self.assertAlmostEqual(deep()[0] - deep(tuck=0.2)[0], 0.4, 2)

    def test_what_hangs_on_a_ceiling_touches_it(self):
        for style in ARCHETYPES["ceiling_fitting"].styles:
            s = self.draw_one(type="ceiling_fitting", style=style)
            with self.subTest(style):
                low, high = self.heights(s, "it")
                self.assertAlmostEqual(high, smoke()["shell"]["ceiling_height"], delta=0.0015)
                self.assertGreater(low, high - 0.06)

    def test_a_home_may_have_flush_lamps_and_stone_sills(self):
        unit = smoke()
        door = next(o for o in unit["openings"] if o["kind"] == "door" and o.get("to_room", "exterior") != "exterior")
        door.update(threshold=0.012, finishes=dict(door.get("finishes", {}), threshold="metal.brass"))
        dark = lambda s: sum(m == "metal.black" and q[0][:, 1].min() > 2 and np.ptp(q[0][:, 0]) < 0.2 and np.ptp(q[0][:, 2]) < 0.2 and q.owner is None  # noqa: E731
                             for _, m, q, _ in s.walk())
        deep, _, _ = compiler.draw(unit, None)
        unit["shell"]["downlight"] = "flush"
        flush, _, _ = compiler.draw(unit, None)
        self.assertEqual(deep.spec["spots"], flush.spec["spots"], "the light itself stays")
        self.assertGreater(dark(deep), dark(flush))
        sill = [q[0] for _, m, q, _ in flush.walk() if m == "metal.brass" and q.owner == door["id"]]
        self.assertAlmostEqual(max(p[:, 1].max() for p in sill), 0.012, 4)

    def test_a_shower_can_do_without_glass_and_rain(self):
        glass = lambda s: [q for _, m, q, _ in s.walk() if q.owner == "it" and m == "glass"]  # noqa: E731
        self.assertTrue(glass(self.draw_one(type="shower")))
        bare = self.draw_one(type="shower", style="open", params=dict(head="hand"))
        self.assertEqual(glass(bare), [])
        self.assertLess(self.heights(bare, "it")[1], 1.95)
        self.assertGreater(self.heights(self.draw_one(type="shower"), "it")[1], 2.2)
        self.assertEqual(len([i for i in bare.spec["interactions"] if i["kind"] == "shower"]), 1)

    def test_a_bowl_stands_on_the_washstand(self):
        for basins in (1, 2):
            s = self.draw_one(type="wash_counter", params=dict(bowl="vessel", basins=basins, width=1.5, lift=-0.1))
            bowls = {}
            for _, _, q, _ in s.walk():
                if (body := getattr(q, "body", None)) and body.get("label") == "basin":
                    bowls.setdefault(id(body), (body, []))[1].append(q)
            self.assertEqual(len(bowls), basins)
            for body, pieces in bowls.values():
                self.assertEqual(solid_check(body, pieces)[0], [])
                self.assertAlmostEqual(min(q[0][:, 1].min() for q in pieces), 0.75, 2)

    def test_a_slim_sofa_stays_inside_its_footprint(self):
        for seats in (1, 2, 3, 4):
            s = self.draw_one(type="sofa", style="slim", params=dict(seats=seats))
            drawn = np.concatenate([q[0] for _, _, q, _ in s.walk() if q.owner == "it"])
            size = blueprint.nominal_size(dict(type="sofa", style="slim", params=dict(seats=seats), yaw_deg=0))
            self.assertLess(np.ptp(drawn[:, 0]), size[0] + 0.04)
            self.assertLess(np.ptp(drawn[:, 2]), size[1] + 0.02)
            self.assertEqual(sum(i["kind"] == "sit" for i in s.spec["interactions"]), seats)

    def test_the_wall_under_a_window_lies_flush_and_is_skirted(self):
        unit = smoke()
        pane = next(o for o in unit["openings"] if o["kind"] == "window")
        named(unit["rooms"], pane["from_room"])["finishes"].pop("wall_tile", None)
        across = 0 if pane["wall_axis"] == "x" else 2
        s, _, _ = compiler.draw(unit, None)
        own = [(m, q[0]) for _, m, q, _ in s.walk() if q.owner == pane["id"] and q[0][:, 1].max() < pane["sill"] + 1e-3]
        half = unit["shell"]["wall_thickness"] / 2
        wall = np.concatenate([p for m, p in own if m == "wall.paint"])
        self.assertAlmostEqual(abs(wall[:, across] - pane["wall_coord"]).max(), half, 3)
        high = unit["shell"]["baseboard"]["height"]
        low = pane["center"] - pane["width"] / 2 - 1e-3
        foot = [q[0] for _, m, q, _ in s.walk() if m == unit["shell"]["baseboard"]["finish"] and not q.owner
                and abs(q[0][:, across] - pane["wall_coord"]).max() < 0.1 and q[0][:, 2 - across].min() > low
                and q[0][:, 2 - across].max() < low + pane["width"] + 2e-3]
        self.assertTrue(foot, "the skirting stops at the window")
        foot = np.concatenate(foot)
        self.assertAlmostEqual(foot[:, 1].max(), high, 2)
        self.assertAlmostEqual(np.ptp(foot[:, 2 - across]), pane["width"], 2)

    def test_an_air_conditioner_lies_on_the_wall_with_its_whole_outline(self):
        s = self.draw_one(type="split_ac")
        back = 22.4 - 0.11
        drawn = np.concatenate([q[0] for _, _, q, _ in s.walk() if q.owner == "it"])
        self.assertGreater(drawn[:, 2].min(), back - 1e-3)
        touching = drawn[drawn[:, 2] < back + 0.004]
        self.assertGreater(np.ptp(touching[:, 0]), 0.85)
        self.assertGreater(np.ptp(touching[:, 1]), 0.27)
        # No square corner of the plate looks out from behind the rounded case.
        x, y = abs(touching[:, 0] - 13.6), abs(touching[:, 1] - drawn[:, 1].mean())
        self.assertFalse(((x > 0.425) & (y > 0.135)).any())

    def test_a_slit_behind_a_thing_is_closed(self):
        """A few millimetres that nobody can read off a photo drew dark lines on the wall."""
        unit = smoke()
        room = named(unit["rooms"], "studio")
        room["rects"] = [dict(min=[11, 20], max=[15, 25])]
        half, tall = unit["shell"]["wall_thickness"] / 2, unit["shell"]["ceiling_height"]
        for yaw, spot in ((0, lambda g: [13, 20 + half + 0.11 + g]), (180, lambda g: [13, 25 - half - 0.11 - g]),
                          (90, lambda g: [11 + half + 0.11 + g, 22]), (270, lambda g: [15 - half - 0.11 - g, 22])):
            along, wall = (0 if yaw % 180 else 1), {0: 20 + half, 180: 25 - half, 90: 11 + half, 270: 15 - half}[yaw]
            for gap, want in ((0, 0), (0.005, 0), (0.029, 0), (0.04, 0.04)):
                fx = dict(id="it", type="split_ac", room="studio", pos=spot(gap), yaw_deg=yaw, mirror_x=False)
                fx["size"] = blueprint.nominal_size(fx)
                unit.update(openings=[], fixtures=[fx], props=[])
                unit["rooms"] = [room]
                s, _, _ = compiler.draw(unit, None)
                drawn = np.concatenate([q[0] for _, _, q, _ in s.walk() if q.owner == "it"])[:, along * 2]
                with self.subTest(yaw=yaw, gap=gap):
                    self.assertAlmostEqual(abs(drawn - wall).min(), want, 2)
                    self.assertAlmostEqual(abs(drawn - wall).min(), want, 3) if gap < 0.03 else None
        for short, want in ((0.005, 0), (0.05, 0.05)):
            fx = dict(id="it", type="wall_cabinet", room="studio", pos=[13, 20.3], yaw_deg=0, params=dict(bottom=2.0, height=round(tall - 2.0 - short, 4)))
            fx["size"] = blueprint.nominal_size(fx)
            unit.update(fixtures=[fx])
            s, _, _ = compiler.draw(unit, None)
            self.assertAlmostEqual(tall - self.heights(s, "it")[1], want, 2)

    def test_a_wall_takes_a_colour_of_its_own(self):
        """Over and under its openings, round its outer corners, and up to a line where a photo shows one."""
        unit = smoke()
        room, pane = named(unit["rooms"], "studio"), next(o for o in unit["openings"] if o["kind"] == "window")
        axis, at = pane["wall_axis"], pane["wall_coord"]
        across, tall, half = 0 if axis == "x" else 2, unit["shell"]["ceiling_height"], unit["shell"]["wall_thickness"] / 2

        def skins(**accent):
            room["accents"] = [dict(axis=axis, at=at, finish="textile.throw", **accent)]
            blueprint.references(unit, {"textile.throw", *roles})
            s, _, _ = compiler.draw(unit, None)
            return [q[0] for _, m, q, _ in s.walk() if m == "textile.throw" and not q.owner and np.ptp(q[0][:, across]) < 1e-4
                    and abs(q[0][0, across] - at) < half + 0.02]

        roles = set(colours.resolve(colours.merge(None)[0])[0])
        whole = np.concatenate(skins())
        self.assertAlmostEqual(whole[:, 1].max(), tall, 2)
        inside = lambda p: abs(p[:, 2 - across].mean() - pane["center"]) < 0.05  # noqa: E731
        middle = [p for p in skins() if inside(p)]
        self.assertTrue(any(p[:, 1].max() < pane["sill"] + 1e-3 for p in middle), "under the window")
        self.assertTrue(any(p[:, 1].min() > 2 for p in middle), "over the window")
        self.assertFalse(any(p[:, 1].min() < 1.5 < p[:, 1].max() for p in middle), "not across the glass")
        self.assertAlmostEqual(np.concatenate(skins(top=0.66))[:, 1].max(), 0.66, 3)
        room["accents"] = [dict(axis=axis, at=at + 0.3, finish="textile.throw")]
        with self.assertRaisesRegex(blueprint.UnitError, "an accent lies on a wall"):
            blueprint.references(unit, roles)

    def points_of(self, **fixed):
        """All corners of one fixture, from its own place on the floor."""
        s = self.draw_one(**fixed)
        return np.concatenate([q[0] for _, _, q, _ in s.walk() if q.owner == "it"]) - [13.6, 0, 22.4]

    def test_an_island_keeps_its_size_and_its_open_bay(self):
        for given in ({}, dict(radius=0), dict(radius=0.6, bays=["open"]),
                      dict(bays=["door", "open", "drawers"], widths=[1, 2, 1], back="inset")):  # fmt: skip
            with self.subTest(given):
                points = self.points_of(type="kitchen_island", params=given)
                np.testing.assert_allclose(np.ptp(points, axis=0), [1.8, 0.9, 0.85], atol=0.012)
        with self.assertRaisesRegex(ValueError, "one width for each bay"):
            self.draw_one(type="kitchen_island", params=dict(widths=[1, 2]))

    def test_a_slab_table_takes_its_height(self):
        for legs in ("trestles", "corners", "plinth"):
            given = dict(height=0.35, thickness=0.02, legs=legs)
            tall = self.points_of(type="coffee_table", style="slab", params=given)[:, 1]
            self.assertAlmostEqual(tall.max(), 0.35, 3)
            self.assertAlmostEqual(tall.min(), 0, 3)
        item = ARCHETYPES["coffee_table"]
        self.assertEqual(item.places(item.fill("slab", given))["top"][1], 0.35)

    def test_a_front_with_a_rounded_corner(self):
        """Rounded on the side it names, square on the other, and as wide as before."""
        for kind in ("wall_panel", "low_cabinet", "wall_cabinet"):
            for at, away in (("left", 1), ("right", -1)):
                points = self.points_of(type=kind, params=dict(width=1.0, depth=0.3, rounded=at, radius=0.2))
                front = points[points[:, 2] > points[:, 2].max() - 0.021]
                with self.subTest(kind=kind, at=at):
                    self.assertAlmostEqual(np.ptp(points[:, 0]), 1.0, 2)
                    self.assertGreater((front[:, 0] * away).max(), 0.47)
                    self.assertLess((-front[:, 0] * away).max(), 0.42)

    def test_every_window_may_have_its_own_curtain(self):
        unit = smoke()
        pane = next(o for o in unit["openings"] if o.get("curtain"))
        pane["curtain"]["finishes"] = dict(curtain="textile.throw")
        s, _, _ = compiler.draw(unit, None)
        self.assertEqual({c["weave"] for c in s.spec["curtains"]}, {"textile.throw"})
        self.assertTrue(any(m == "textile.throw" for g, m, _, _ in s.walk() if g.startswith("Curtain")))

    def test_a_shower_with_a_cut_corner(self):
        """Glass closes it all round, and nothing reaches into the corner that is cut off."""
        for door in ("left", "right"):
            s = self.draw_one(type="shower", style="cut_corner", params=dict(door_side=door, cut=0.5))
            glass = np.concatenate([q[0] for _, m, q, _ in s.walk() if q.owner == "it" and m == "glass"])
            low, high = glass.min(0), glass.max(0)
            wide, _, deep = high - low
            np.testing.assert_allclose((wide, deep), bath.SHOWER, atol=0.03)
            u, v = glass[:, 0] - low[0], glass[:, 2] - low[2]
            self.assertAlmostEqual(((u if door == "right" else wide - u) + v).max(), wide + deep - 0.5 * deep, 1)

    def test_soffits_are_checked(self):
        for wrong, text in ((dict(min=[0, 0], max=[1, 1], height=2.3), "outside its room"),
                            (dict(min=[1, 1], max=[0, 0], height=2.3), "from min to max"),
                            (dict(min=[0, 0], max=[1, 1], height=5), "below the ceiling")):
            unit = smoke()
            unit["rooms"][0]["soffits"] = [wrong]
            with self.subTest(text), self.assertRaisesRegex(blueprint.UnitError, text):
                blueprint.validate(unit)

    def test_wash_counter_keeps_its_bowls_open(self):
        for basins in (1, 2):
            s = self.draw_one(type="wash_counter", params=dict(basins=basins, width=1.4))
            bowls = [r for r in s.receptacles if r["label"] == "basin"]
            self.assertEqual(len(bowls), basins)
            for bowl in bowls:
                x, y, z = bowl["mouth"]
                over = [m for _, m, q, _ in s.walk() if q.owner == "it" and m == "stone.counter"
                        and q[0][:, 0].min() < x < q[0][:, 0].max() and q[0][:, 2].min() < z < q[0][:, 2].max()
                        and q[0][:, 1].max() > y - 0.02 and q[0][:, 1].min() < 0.86]
                self.assertEqual(over, [])

    def test_a_side_leaf_stands_away_from_the_hinge(self):
        unit = smoke()
        leaf = next(o for o in unit["openings"] if o["kind"] == "door")
        leaf.update(width=1.3, side_leaf=0.35)
        unit["openings"] = [leaf]
        for hinge in (-1, 1):
            leaf["hinge"] = hinge
            s, _, _ = compiler.draw(unit, None)
            axis = 2 if leaf["wall_axis"] == "x" else 0
            pane = np.concatenate([q[0] for _, m, q, _ in s.walk() if q.owner == leaf["id"] and m == "glass"])
            door = next(i for i in s.spec["interactions"] if i["kind"] == "door")
            self.assertLess(hinge * (pane[:, axis].mean() - leaf["center"]), -0.3)
            self.assertAlmostEqual(abs(door["pivot"][axis] - leaf["center"]), 0.65 - 0.03, 1)

    def test_a_door_of_more_panels_opens_by_one_of_them(self):
        unit, _, _ = blueprint.load(UNITS[0])
        pane = next(o for o in unit["openings"] if o.get("to_room", "exterior") == "exterior" and o["kind"] != "door")
        door = {k: pane[k] for k in ("wall_axis", "wall_coord", "center", "width", "from_room")}
        for count, active in ((3, -1), (3, 1), (4, -1), (4, 1)):
            door.update(id="wide", kind="slider", style=f"balcony_{count}panel", active=active)
            unit["openings"] = [door]
            s, _, _ = compiler.draw(unit, None)
            item = next(i for i in s.spec["interactions"] if i["kind"] == "slider")
            axis = 2 if door["wall_axis"] == "x" else 0
            self.assertAlmostEqual(item["delta"][axis] * active, door["width"] / count - 0.08, 3)
            fixed = [c for c in s.spec["colliders"] if c["kind"] == "fixed glass"]
            gap = door["center"] + active * door["width"] * (1 / 8 if count == 4 else 1 / 3)
            self.assertTrue(all(abs(c["at"][axis] - gap) > c["size"][axis] / 2 + door["width"] / count / 2 - 0.07 for c in fixed))

    def test_a_splashback_may_stop_low(self):
        def spans(high):
            s = self.draw_one(type="kitchen_run", params=dict(splash=high, uppers=False, hood="none", under_light=False))
            y = np.concatenate([p[0][:, 1] for group in s.parts.values() for p in group.get("accent.splash", [])])
            return y.max() - y.min()

        # A run stretches with the height of its room, so compare the two.
        self.assertAlmostEqual(spans(0.694) / spans(0.15), 0.694 / 0.15, 2)

    def test_the_lines_of_a_kitchen_follow_its_joints(self):
        s = self.draw_one(type="kitchen_run", params=dict(upper_split=2.1, edge=0.02, hood="none"))
        lines = sorted({round(float((q[0][:, 1].min() + q[0][:, 1].max()) / 2), 3) for _, m, q, _ in s.walk()
                        if m == "timber.frame" and q.owner == "it" and np.ptp(q[0][:, 1]) > 0.01})
        self.assertEqual(len(lines), 3)
        self.assertAlmostEqual(lines[1], 2.1, 3)
        plain = self.draw_one(type="kitchen_run", params=dict(hood="none"))
        self.assertFalse([1 for _, m, q, _ in plain.walk() if m == "timber.frame" and q.owner == "it"])

    def test_a_dryer_stands_on_its_washer(self):
        self.assertAlmostEqual(self.heights(self.draw_one(type="washer", params=dict(bottom=0.88)), "it")[0], 0.88, 2)

    def test_new_shapes_have_no_faces_turned_inside_out(self):
        """The smooth normals of a swept skin agree with the winding of its triangles."""
        for fixed in (dict(type="chair", style="tub"), dict(type="chair", style="wing"), dict(type="chair", style="lounge"), dict(type="chair", style="bucket"),
                      dict(type="chandelier"), dict(type="bar_pendant", style="globes"),
                      dict(type="bathtub"), dict(type="wash_counter"), dict(type="wall_fan"), dict(type="wall_panel", style="ribbed"),
                      dict(type="toilet", style="wall_hung", params=dict(lid="open")), dict(type="coffee_table", style="oval_glass"),
                      dict(type="toilet", style="skirted", params=dict(spray="left")), dict(type="console", params=dict(frames=2, legs="sabre")),
                      dict(type="kitchen_run", params=dict(splash_end="left")), dict(type="kitchen_run", params=dict(splash_end="right"))):
            s = self.draw_one(**fixed)
            for _, m, q, _ in s.walk():
                if q.owner != "it":
                    continue
                f = np.asarray(q[3]).reshape(-1, 3)
                t, n = np.asarray(q[0], "f8")[f], np.asarray(q[1], "f8")[f].mean(1)
                face = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
                size = np.linalg.norm(face, axis=1)
                keep = size > 1e-9
                with self.subTest(fixed["type"], role=m):
                    self.assertGreater((face[keep] * n[keep]).sum(1).min() / size[keep].max(), -0.05)

    def test_a_bush_grows_out_of_its_pot_and_a_bunch_is_a_dome(self):
        def drawn(**item):
            s = compiler.Scene()
            s.paint(*colours.resolve(colours.merge(None)[0])[:2])
            s.spec.update(interactions=[])
            assemble.prop(s, dict(id="it", floor_y=0, pos=[0, 0], **item))
            return s

        s = drawn(type="plant_pot", style="bushy", params=dict(pot_height=0.4, plant_height=0.8))
        leaves = np.concatenate([q[0] for _, m, q, _ in s.walk() if m == "accent.leaf"])
        self.assertGreater(leaves[:, 1].min(), 0.4, "no leaf in the pot")
        self.assertAlmostEqual(leaves[:, 1].max(), 1.2, delta=0.12)
        self.assertLess(sum(len(np.asarray(q[3]).reshape(-1, 3)) for _, _, q, _ in s.walk()), 10000)
        for style in ("bushy", "broadleaf"):
            for _, m, q, _ in drawn(type="plant_pot", style=style).walk():
                a, b, c = (np.asarray(q[0], float)[np.asarray(q[3]).reshape(-1, 3)[:, k]] for k in range(3))
                self.assertGreater(np.linalg.norm(np.cross(b - a, c - a), axis=1).min(), 1e-9, f"{style} {m}")
        for _, m, q, _ in drawn(type="branch_tree").walk():
            f = np.asarray(q[3]).reshape(-1, 3)
            p, n = np.asarray(q[0], float), np.asarray(q[1], float)
            face = np.cross(p[f[:, 1]] - p[f[:, 0]], p[f[:, 2]] - p[f[:, 0]])
            self.assertGreater((face * n[f].mean(1)).sum(), 0, f"{m} is lit from behind")
        s = drawn(type="flowers", params=dict(spread=0.13, height=0.2))
        heads = np.array([q[0].mean(0) for _, m, q, _ in s.walk() if m == "accent.warm"])
        far = np.hypot(heads[:, 0], heads[:, 2])
        self.assertGreater(np.median(heads[far < 0.06][:, 1]), np.median(heads[far > 0.12][:, 1]) + 0.04)

    def test_no_archetype_draws_empty_triangles(self):
        for id in ("low_cabinet", "peninsula", "cupboard_wall", "dining_table", "console", "wall_panel", "wall_moulding",
                   "half_wall", "storage_rack", "air_grille", "wall_mirror"):
            for style in (ARCHETYPES[id].styles or [None]):
                s = self.draw_one(type=id, **({"style": style} if style else {}))
                for _, _, q, _ in s.walk():
                    t = np.asarray(q[0], "f8")[np.asarray(q[3]).reshape(-1, 3)]
                    area = np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1)
                    self.assertGreater(area.min(), 1e-9, (id, style))

    def test_a_chair_back_shows_its_outside(self):
        """Every point of the closed back faces away from the middle of its own slice."""
        s = self.draw_one(type="chair", style="shell")
        back = max((q for _, m, q, _ in s.walk() if m == "textile.light"), key=lambda q: np.ptp(q[0][:, 1]))
        at, out = np.asarray(back[0], "f8"), np.asarray(back[1], "f8")
        ring = np.abs(at[:, 1] - np.median(at[:, 1])) < 0.02
        middle = at[ring].mean(0)
        self.assertGreater(((at[ring] - middle)[:, [0, 2]] * out[ring][:, [0, 2]]).sum(1).mean(), 0)

    def test_a_cover_hangs_over_the_bed_and_shows_its_outside(self):
        bare = self.draw_one(type="bed", style="thin_frame")
        low = lambda s: min(q[0][:, 1].min() for _, m, q, _ in s.walk() if m == "textile.throw")  # noqa: E731
        self.assertFalse(any(m == "textile.throw" for _, m, _, _ in bare.walk()))
        for hang in (0.15, 0.3):
            s = self.draw_one(type="bed", style="thin_frame", params=dict(duvet=hang))
            cover = [q for _, m, q, _ in s.walk() if m == "textile.throw"]
            up = np.concatenate([np.asarray(q[1])[:, 1] for q in cover])
            self.assertGreater(np.median(up), 0.8)
            self.assertLess(low(s), 0.5 - hang * 0.8)
            self.assertGreater(low(s), 0.02)

    def test_wall_tile_goes_on_over_and_under_a_window(self):
        unit = smoke()
        window = next(o for o in unit["openings"] if o["kind"] == "window")
        named(unit["rooms"], window["from_room"]).setdefault("finishes", {})["walls"] = "tile.warm"
        s, _, _ = compiler.draw(unit, None)
        a, b = window["center"] - window["width"] / 2, window["center"] + window["width"] / 2
        spans = []
        for _, m, q, _ in s.walk():
            at = np.asarray(q[0])
            if m == "tile.warm" and abs(at[:, 2] - window["wall_coord"]).max() < 0.2 and at[:, 0].min() > a - 0.01 and at[:, 0].max() < b + 0.01:
                spans.append((round(float(at[:, 1].min()), 2), round(float(at[:, 1].max()), 2)))
        self.assertIn((0.0, window["sill"]), spans)
        self.assertTrue(any(low > 1.5 for low, _ in spans), spans)

    def test_a_ceiling_may_differ_from_the_walls(self):
        unit = smoke()
        unit["shell"]["ceiling_finish"] = "joinery.white"
        s, _, _ = compiler.draw(unit, None)
        h = unit["shell"]["ceiling_height"]
        soffits = {m for _, m, q, _ in s.walk() if abs(q[0][:, 1].min() - h) < 1e-3 and np.ptp(q[0][:, 1]) < 1e-3 and np.asarray(q[1])[:, 1].max() < 0}
        self.assertIn("joinery.white", soffits)
        self.assertNotIn("wall.paint", soffits)

    def test_an_opening_that_ends_in_a_corner_leaves_no_speck_of_wall(self):
        room = dict(floor_y=0, wall_tile=None, walls="wall.paint", indoors=True, baseboard=dict(height=0.09, finish="joinery.trim"))
        rects = [dict(room, id="a", min=[0, 0], max=[2, 1.2]), dict(room, id="b", min=[2, 0], max=[4, 1.2])]
        arch = dict(wall_axis="x", wall_coord=2, center=0.6, width=1.2 - 4e-6)
        base = dict(wall_thickness=0.14)
        s = compiler.Scene()
        s.paint(*colours.resolve(colours.merge(None)[0])[:2])
        shell.boundaries(s, rects, [arch], 2.7, base)
        for _, role, q, *_ in s.walk():
            at = np.asarray(q[0])
            if (np.abs(at[:, 0] - 2) < 0.1).all():
                self.assertGreater(np.ptp(at[:, 2]), 1e-3, role)

    def test_no_sliver_of_wall_is_left_between_openings(self):
        unit = smoke()
        pane = next(o for o in unit["openings"] if o["kind"] == "window")
        other = dict(pane, id="beside", width=0.4)
        other["center"] = pane["center"] - pane["width"] / 2 - 0.2 - 0.014
        unit["openings"] = [pane, other]
        with self.assertRaisesRegex(blueprint.UnitError, "leave a post"):
            blueprint.walls(unit)
        other["center"] += 0.014
        blueprint.walls(unit)

    def test_opening_options(self):
        """A sash stands at its own end, and safety wires reach the ceiling."""
        unit = smoke()
        pane = next(o for o in unit["openings"] if o["kind"] == "window")
        for active in (-1, 1):
            pane.update(style="sash_over_fixed", active=active, wires=True)
            frame, points = lay_out(unit)
            found = points(pane["id"], "active")
            axis = 2 if pane["wall_axis"] == "x" else 0
            self.assertGreater(active * (gates.centre_of(found)[axis] - pane["center"]), 0)
        pane.update(active=0)
        lay_out(unit)
        self.assertNotIn(pane["id"], [item["id"] for _, item, _, _ in blueprint.handed(unit)])
        pane.update(style="slide_sill")
        with self.assertRaisesRegex(blueprint.UnitError, "single column"):
            blueprint.handedness(unit)
        rail = {k: pane[k] for k in ("id", "wall_axis", "wall_coord", "center", "width", "from_room")}
        rail.update(kind="balcony_rail", top_gap=0.15, wires=0.1)
        unit["openings"] = [rail]
        s, _, _ = compiler.draw(unit, None)
        tall = max(q[0][:, 1].max() for _, _, q, _ in s.walk() if q.owner == rail["id"])
        self.assertAlmostEqual(tall, unit["shell"]["ceiling_height"], 2)

    RAIL = dict(id="rail", kind="balcony_rail", wall_axis="z", wall_coord=0, center=0, width=3, from_room="living")

    def test_a_rail_with_open_bands(self):
        """Bars fill the middle and only posts cross the bands."""
        unit, _, _ = blueprint.load(UNITS[0])
        pane = next(o for o in unit["openings"] if o.get("to_room", "exterior") == "exterior" and o["kind"] != "door")
        rail = {k: pane[k] for k in ("wall_axis", "wall_coord", "center", "width", "from_room")}
        rail.update(id="rail", kind="balcony_rail", height=1.2, top_gap=0.12, foot_gap=0.09, baluster_pitch=0.1)
        unit["openings"] = [rail]
        s, _, _ = compiler.draw(unit, None)
        tall = [q[0] for _, _, q, _ in s.walk() if q.owner == "rail" and np.ptp(q[0][:, 1]) > 0.5]
        along = 0 if pane["wall_axis"] == "z" else 2
        places = {round(float(np.ptp(points[:, along]) / 2 + points[:, along].min()), 2) for points in tall}
        self.assertGreaterEqual(len(places), round(pane["width"] / 0.1) + 1)
        for points in tall:
            self.assertAlmostEqual(points[:, 1].max(), 1.2 - 0.12, 3)
            self.assertAlmostEqual(points[:, 1].min(), 0.169 + 0.09, 3)

    def test_a_side_seen_over_a_rail_needs_a_foot(self):
        side = dict(openings=["rail"], heading_deg=0)
        unit, spec = dict(openings=[self.RAIL]), dict(mode="strips", sides=[side])
        with self.assertRaisesRegex(blueprint.UnitError, "foot_deg"):
            blueprint.outlook(unit, spec)
        side["foot_deg"] = 5
        blueprint.outlook(unit, spec)

    def test_a_mirror_needs_a_view(self):
        """The rule of the player's own mirrors, on the plan: turned away from, it sleeps."""
        room = dict(id="bath", floor_y=0, min=[0, 0], max=[3, 3])
        glass = dict(pos=[1.5, 1.5, 0.05], yaw=0, width=0.8, height=0.8, room="bath", owner="basin")
        view = lambda *target: [["a", [1.5, 1.5, 2.5], list(target), 70]]  # noqa: E731
        frame = dict(rooms=[room], mirrors=[glass], colliders=[], views=view(1.5, 1.4, 0))
        self.assertEqual(gates.asleep(frame), [])
        self.assertEqual(gates.asleep(dict(frame, views=view(1.5, 1.4, 5))), ["basin"])
        wall = dict(at=[1.5, 1, 1.2], size=[3, 2, 0.1], kind="wall")
        self.assertEqual(gates.asleep(dict(frame, colliders=[wall])), ["basin"])

    def test_boxes_of_one_room_know_each_other(self):
        """Their reflections mix at the joint. Another room's box behind a wall stays out."""
        box = lambda x, z, w, d: dict(pos=[x, 1.4, z], size=[w, 2.8, d])  # noqa: E731
        probes = [box(1, 1, 2, 2), box(3, 1, 2, 2), box(1, 3, 2, 2), box(6, 6, 1, 1)]
        boxes.neighbours(probes, ["living", "living", "bed", "living"])
        self.assertEqual([q.get("beside") for q in probes], [[1], [0], None, None])

    def test_loose_props_and_floors_are_labelled(self):
        for folder in UNITS:
            unit, chosen, _ = blueprint.load(folder)
            s, rects, _ = compiler.draw(unit, chosen)
            compiler.project_frame(s, unit, rects)
            with self.subTest(folder.name):
                self.assertTrue(all(type(p["loose"]) is bool for p in s.spec["props"]))
                self.assertTrue(any(p["loose"] for p in s.spec["props"]))
                floors = {r["audio"]["floor"] for r in s.spec["rooms"]}
                self.assertLessEqual(floors, {"wood", "tile", "balcony", "carpet"})

    def test_public_frame_is_private(self):
        """No address, evidence, media name or source leaves the unit."""
        for folder in UNITS:
            unit, chosen, photos = blueprint.load(folder)
            s, rects, _ = compiler.draw(unit, chosen)
            compiler.project_frame(s, unit, rects)
            text = json.dumps(s.spec, ensure_ascii=False)
            with self.subTest(folder.name):
                self.assertNotIn("sources", text)
                self.assertNotIn("handedness", text)
                self.assertEqual(list(gates.private_text(unit, s.spec)), [])
                self.assertIsNone(re.search(r"https?://", text))
                for photo in (photos or {}).get("photos", []):
                    self.assertNotIn(photo["file"], text)


class Tools(unittest.TestCase):
    def test_new_unit(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = new_unit.create("home-1", tmp)
            before = {p.name: p.read_bytes() for p in folder.iterdir()}
            self.assertEqual(gates.static(folder)["problems"], [])
            with self.assertRaises(FileExistsError):
                new_unit.create("home-1", tmp)
            self.assertEqual(before, {p.name: p.read_bytes() for p in folder.iterdir()})
            for bad in ("../evil", "Home", "a", "", "-x", "a/b"):
                with self.subTest(bad), self.assertRaises(ValueError):
                    new_unit.create(bad, tmp)

    def test_pinned_assets(self):
        """A mirror is checked against the pins, and offline never reaches the network."""
        name, item = next(iter(fetch.MANIFEST.items()))
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / "mirror").mkdir()
            with self.assertRaisesRegex(fetch.MissingAsset, "downloads are off"):
                fetch.ensure([name], cache=tmp / "cache", offline=True)
            for key in ("file", "sha256"):
                path = tmp / "mirror" / item[key]
                path.write_bytes(b"not the asset")
                with self.subTest(key), self.assertRaisesRegex(fetch.MissingAsset, "digest"):
                    fetch.ensure([name], cache=tmp / "cache", source=tmp / "mirror", offline=True)
                path.unlink()
            self.assertFalse(list(tmp.glob("cache/*")))


if __name__ == "__main__":
    unittest.main()
