"""The solidity gate must bite on every way a vessel can be broken, and only on those.

Run: python -m unittest discover -s foundation/mesh -t .
"""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

from importlib import import_module

from foundation import compile as compiler
from foundation import verify
from foundation.kit import ARCHETYPES, blueprint
from foundation.mesh import Piece, ball, disc, fan_faces, grid_faces, hollow_lathe, prism, tube
from foundation.mesh import legacy_fixture as legacy

shapes = import_module("foundation.atum.solids.check")  # the package has a function of that name
ROOT = Path(__file__).resolve().parents[2]
CONSOLE = legacy.CONSOLE[:5]


def merge(pieces):
    at, p, n, tri, role = 0, [], [], [], []
    for piece in pieces:
        p.append(piece[0])
        n.append(piece[1])
        tri.append(piece[3].reshape(-1, 3) + at)
        role += [piece.role] * len(tri[-1])
        at += len(piece[0])
    return dict(
        p=np.concatenate(p).astype("f8"),
        n=np.concatenate(n).astype("f8"),
        tri=np.concatenate(tri),
        role=np.array(role),
        light=None,
    )


def facts(mouth=0.27, floor=0.006, bore=0.0651, base=0.006, kind="vessel"):
    return dict(
        id=0,
        label="fixture",
        kind=kind,
        mouth=[0, mouth, 0],
        floor=[0, floor, 0],
        along=[bore, 0, 0],
        across=[0, 0, bore],
        base=base,
    )


def failures(pieces, body=None, ignore=("S5",)):
    problems, _ = verify.check_body(body or facts(), merge(pieces))
    return {check for check, _ in problems} - set(ignore)


def console(**shape):
    return hollow_lathe("wine", CONSOLE, detail=4, **shape)[0]


class SolidVessels(unittest.TestCase):
    def test_every_vessel_shape_is_solid(self):
        shapes = dict(
            console=dict(m="wine", outer=CONSOLE, detail=4),
            banded=dict(
                m=[("blue", 0.124), ("brass", None)],
                outer=legacy.DINING[:8] + [(0.043, 0.266), (0.044, 0.272)],
                k=42,
                detail=3,
            ),
            bottle=dict(m="ceramic", outer=legacy.BOTTLE, wall=0.0025),
            cup=dict(m="ceramic", outer=[(0.022, 0), (0.035, 0.042)], wall=0.0035),
            foot=dict(m="ceramic", outer=CONSOLE, foot=0.003),
            square_lip=dict(m="ceramic", outer=CONSOLE, rim=0.001),
            lined=dict(m="ceramic", outer=CONSOLE, liner="blue"),
        )
        for name, shape in shapes.items():
            with self.subTest(name):
                pieces, v = hollow_lathe(**shape)
                self.assertEqual(
                    failures(pieces, facts(v.mouth, v.floor, v.bore, v.base)), set()
                )
                top = max(p[:, 1].max() for p, *_ in pieces)
                self.assertAlmostEqual(top, shape["outer"][-1][1], places=6)

    def test_finish_bands_and_liner(self):
        pieces, _ = hollow_lathe(
            [("blue", 0.124), ("brass", None)], legacy.DINING[:8], liner="ivory"
        )
        used = {(p.role, p.finish) for p in pieces}
        self.assertIn(("outer", "blue"), used)
        self.assertIn(("outer", "brass"), used)
        self.assertIn(("rim", "brass"), used)
        self.assertIn(("floor", "ivory"), used)

    def test_squeezed_and_mirrored(self):
        for scale in ((1, 1, 1), (-1.1, 1, 0.64), (0.8, 1.05, -0.9)):
            T = np.diag(scale) @ np.eye(3)
            pieces, v = hollow_lathe("wine", CONSOLE, detail=4)
            placed = [p.placed(T, np.array([4.0, 0, -2]), 1, {}) for p in pieces]
            body = facts(base=v.base)
            for key in ("mouth", "floor"):
                body[key] = (T @ body[key] + [4, 0, -2]).tolist()
            for key in ("along", "across"):
                body[key] = (T @ body[key]).tolist()
            self.assertEqual(failures(placed, body), set(), scale)

    def test_solids(self):
        a = np.linspace(0, 2 * np.pi, 37)
        loop = np.c_[0.04 * np.cos(a), 0.04 * np.sin(a), 0.006 * np.sin(2 * a)]
        for name, pieces in dict(
            ball=ball(0.0077, 0.022, 0.0019, 10),
            disc=disc(0.042, 0.008),
            spout=tube([[0.05, 0.57, 0], [0.11, 0.63, 0]], [0.023, 0.011], 12),
            loop=tube(loop, 0.009, 8),
            board=prism(0.4, 0.03, 0.6, (0, 0.07, 0, 0)),
            rounded_board=prism(0.4, 0.8, 0.6, (0.05, 0.07, 0.05, 0.05), upright=True),
        ).items():
            with self.subTest(name):
                self.assertEqual(failures(pieces, facts(kind="solid")), set())

    def test_rejects_impossible_profiles(self):
        for shape in (
            dict(outer=CONSOLE, wall=0.001),
            dict(outer=[(0.02, 0), (0.0035, 0.05), (0.0035, 0.1)], wall=0.003),
            dict(outer=[(0.03, 0), (0.03, 0.005)]),
            dict(outer=CONSOLE, inner=[(0.05, 0.27), (0, 0.001)]),
        ):
            with self.subTest(shape), self.assertRaises(ValueError):
                hollow_lathe("wine", **shape)


class NegativeControls(unittest.TestCase):
    def test_legacy_vessels_fail(self):
        for name, pieces, top in (
            ("console", legacy.console(), 0.27),
            ("dining", legacy.dining(), 0.272),
            ("bottle", legacy.bottle(), 0.214),
        ):
            with self.subTest(name):
                found = failures(pieces, facts(top, 0.001, 0.015, 0.003))
                self.assertLessEqual({"S1", "S2"}, found)

    def test_legacy_spout_has_24_flat_triangles(self):
        m = merge(legacy.tube_ends())
        self.assertEqual(verify.topology(m["p"], m["n"], m["tri"])["zero_area"], 24)

    def test_mutations(self):
        whole = console()

        def without(role):
            return [p for p in whole if p.role != role]

        def flipped(role):
            return [
                p
                if p.role != role
                else Piece(
                    p[0], -p[1], p[2], p[3].reshape(-1, 3)[:, ::-1].ravel(), role=role
                )
                for p in whole
            ]

        pin = [
            Piece(
                p[0],
                p[1],
                p[2],
                np.delete(p[3].reshape(-1, 3), 70, 0).ravel(),
                role=p.role,
            )
            if p.role == "liner"
            else p
            for p in whole
        ]
        angle = np.linspace(0, -2 * np.pi, 29)
        ring = np.c_[0.0655 * np.cos(angle), angle * 0 + 0.262, 0.0655 * np.sin(angle)]
        lid = Piece(
            np.r_[[[0, 0.262, 0]], ring],
            np.tile([0.0, 1, 0], (30, 1)),
            np.zeros((30, 2)),
            fan_faces(29, True),
            role="liner",
        )
        for name, pieces, want in (
            ("missing floor", without("floor"), {"S1", "S2"}),
            ("missing liner", without("liner"), {"S1", "S2"}),
            ("inverted liner", flipped("liner"), {"S1", "S2"}),
            ("pinhole", pin, {"S2"}),
            (
                "reflected winding",
                [
                    Piece(
                        p[0],
                        p[1],
                        p[2],
                        p[3].reshape(-1, 3)[:, ::-1].ravel(),
                        role=p.role,
                    )
                    for p in whole
                ],
                {"S1", "S2"},
            ),
            ("sealed mouth", whole + [lid], {"S3"}),
        ):
            with self.subTest(name):
                self.assertLessEqual(want, failures(pieces))

    def test_paper_thin_wall(self):
        # Two shells 0.8 mm apart are closed and dark, but not a wall.
        with patch("foundation.atum.solids.lathe.MIN_WALL", 0.0005):
            pieces, v = hollow_lathe(
                "wine", CONSOLE, wall=0.0008, floor=0.003, detail=4
            )
        self.assertEqual(
            failures(pieces, facts(v.mouth, v.floor, v.bore, v.base)), {"S3"}
        )


class Exported(unittest.TestCase):
    """The same verdicts through the compiler, a real GLB file and the command's reader."""

    def build(self, unit, extra=None):
        """Draw a unit's fixtures and props and save them as the compiler does."""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        web = Path(folder.name) / "web"
        web.mkdir()
        s, _, _ = compiler.draw(unit, None)
        if extra:
            extra(s)
        s.export(web, web)
        return web.parent

    def unit(self, fixtures=(), props=()):
        unit = json.loads((ROOT / "units/_smoke/blueprint.json").read_text())
        unit.update(openings=[], fixtures=list(fixtures), props=list(props))
        return unit

    def vase(self, id="vase", **more):
        return dict(dict(id=id, type="vase", style="gourd", label=f"{id} one", room="studio",
                         pos=[13, 22], movable=True), **more)  # fmt: skip

    def test_fixtures_pass_in_every_orientation(self):
        kinds = [a for a in ARCHETYPES.values() if a.kind in ("fixture", "prop")]
        holding = [(a, style) for a in kinds for style in a.styles if a.expects(a.fill(style))]
        self.assertGreaterEqual(len(holding), 6)
        self.assertIn("semi_recessed", [style for _, style in holding])
        fixtures, props = [], []
        for i, (yaw, mirror) in enumerate([(0, False), (90, True), (180, True), (-90, False)]):
            for j, (item, style) in enumerate(holding):
                # Every style once, and the first of each kind all the way round.
                if i and style != next(iter(item.styles)):
                    continue
                at = dict(id=f"it_{i}_{j}", type=item.id, style=style, room="studio",
                          pos=[40 + 5 * i, 40 + 5 * j], yaw_deg=yaw)  # fmt: skip
                if item.kind == "fixture":
                    fixtures.append(dict(at, mirror_x=mirror, size=blueprint.nominal_size(at)))
                else:
                    props.append(dict(at, label=f"thing {'abcd'[i]} {item.id.replace('_', ' ')} {j}"))
        # Homes are smaller than the catalog: a washstand once put its tap through the basin's rim.
        for j, (item, style) in enumerate(holding):
            if item.kind == "fixture":
                at = dict(id=f"small_{j}", type=item.id, style=style, room="studio", pos=[60, 40 + 5 * j], yaw_deg=0)
                fixtures.append(dict(at, size=[round(v * 0.86, 3) for v in blueprint.nominal_size(at)]))
        unit = self.unit(fixtures, props)
        # Ray counts matter for confidence in one unit, not for 200 copies of it.
        with patch.object(verify, "EXTERIOR_RAYS", 100):
            build = self.build(unit)
            with patch.object(shapes, "mouth_rays", thinned(shapes.mouth_rays)):
                report = verify.verify(build, unit)
        self.assertEqual(report["problems"], [])

    def test_export_of_the_old_mesh_fails(self):
        def draw(s):
            with s.owned("old"), s.frame(name=s.movable("console vase", (0, 1.02, 0), 0.887)):
                shape = {k: v for k, v in facts().items() if k in ("along", "across", "base")}
                shape.update(mouth=[0, 1.157, 0], floor=[0, 0.893, 0])
                s.materials["wine"] = s.materials["accent.warm"]
                s.place("wine", legacy.console(), (0, 0.887, 0), kind="vessel", label="console vase", **shape)

        build = self.build(self.unit(), draw)
        checks = {c for c, _ in verify.verify(build)["problems"]}
        self.assertLessEqual({"S1", "S2"}, checks)
        # Without the map the same file still fails, on its own geometry.
        (build / "solids.json").unlink()
        checks = {c for c, _ in verify.verify(build)["problems"]}
        self.assertEqual({"S1", "S2", "S4"}, checks)

    def test_ornament_poking_into_the_mouth_fails(self):
        def bead(s):
            # A brass bead through the wall near the rim, as the old petals had.
            name, pieces = next(
                (g, [q[0] for q in mats[m]]) for g, mats in s.parts.items() for m in mats
                if any(q.owner == "vase" for q in mats[m])
            )  # fmt: skip
            wall = np.concatenate(pieces)
            rim = wall[wall[:, 1].argmax()]
            with s.owned("vase"), s.frame(name=name):
                s.ball("metal.brass", *(rim - [0, 0.04, 0]), 0.012, 0.012, 0.012)

        problems = verify.verify(self.build(self.unit(props=[self.vase()]), bead))["problems"]
        self.assertEqual({c for c, _ in problems}, {"S1"}, problems)

    def test_a_basin_filled_with_a_ball_fails(self):
        # The first round basin had its underside sticking up through its floor.
        sink = dict(id="wash", type="basin_mirror", style="semi_recessed", room="studio", pos=[13, 22], yaw_deg=0)
        unit = self.unit([dict(sink, size=blueprint.nominal_size(sink))])
        self.assertEqual(verify.verify(self.build(unit), unit)["problems"], [])

        def dome(s):
            name = next(g for g, mats in s.parts.items() for q in mats.get("ceramic.white", ()) if q.owner == "wash")
            body = next(b for b in s.solids("")["bodies"] if b["label"] == "basin")
            with s.owned("wash"), s.frame(name=name):
                s.ball("ceramic.white", *body["floor"], 0.12, 0.05, 0.12)

        problems = verify.verify(self.build(unit, dome), unit)["problems"]
        self.assertIn("S1", {c for c, _ in problems})

    def test_missing_vessel_and_stale_map(self):
        unit = self.unit(props=[self.vase()])
        build = self.build(unit)
        self.assertTrue(verify.verify(build, unit)["ok"])
        more = self.unit(props=[self.vase(), self.vase("other")])
        self.assertEqual({c for c, _ in verify.verify(build, more)["problems"]}, {"S4"})
        solids = json.loads((build / "solids.json").read_text())
        solids["glb_sha256"] = "0" * 64
        (build / "solids.json").write_text(json.dumps(solids))
        self.assertFalse(verify.verify(build)["ok"])


def thinned(rays):
    def some(*args):
        start, d = rays(*args)
        return start[::7], d[::7]

    return some


class CavityLight(unittest.TestCase):
    """S5 on a controlled diffuse scene: an open floor, a wide sky, one lamp."""

    def light(self, name):
        from foundation.habitat.bake import daylight

        x, z = np.meshgrid(np.linspace(-2, 2, 41), np.linspace(-2, 2, 41))
        points = np.stack([x, x * 0 - 0.001, z], -1).reshape(-1, 3).astype("f")
        up = np.tile([0, 1, 0], (41 * 41, 1)).astype("f")
        # Rows run along +z here, so the upward side needs the reflected winding.
        ground = Piece(points, up, points[:, :2], grid_faces(41, 41, True), width=41)
        vessel, _ = hollow_lathe("wine", CONSOLE, detail=4)
        body = {}
        vessel = [p.placed(np.eye(3), np.zeros(3), 1, body) for p in vessel]
        parts = {"Apartment": {"oak": [ground]}}
        parts.setdefault(name, {})["wine"] = vessel
        albedo = dict(oak=np.array([0.5] * 3), wine=np.array([0.5] * 3))
        out = daylight(parts, albedo, [[1.6, 2.5, 0.5]], (), 64)
        m = merge(vessel)
        baked = out[name]["wine"]
        m["light"] = np.c_[baked[:, 3], baked[:, 4] + baked[:, 5]]
        return m, vessel, out

    def test_deep_cavity_is_dark_static_or_moving(self):
        for name in ("Apartment", "Part0_"):
            with self.subTest(name):
                m, vessel, _ = self.light(name)
                self.assertTrue(np.isfinite(m["light"]).all())
                problems, seen = verify.check_body(facts(), m)
                self.assertEqual(problems, [])
                self.assertGreater(seen["sky_ratio"], 0.001, "cavity lost its bounce")
                # The lathe seam must not show.
                for piece, light in zip(vessel, split(m["light"], vessel)):
                    if piece.periodic:
                        rows = light.reshape(-1, piece.width, 2)
                        np.testing.assert_allclose(rows[:, 0], rows[:, -1], atol=1e-5)

    def test_open_cup_may_return_the_downlight_that_falls_in(self):
        pieces, v = hollow_lathe("ceramic", [(0.022, 0), (0.035, 0.042)], wall=0.0035)
        body, m = facts(v.mouth, v.floor, v.bore, v.base), merge(pieces)
        floor = np.unique(m["tri"][m["role"] == "floor"])

        def problems(pool):
            m["light"] = np.tile([0.1, 0.08, 0.02], (len(m["p"]), 1))
            m["light"][floor] = [0.05, 0.157, pool]
            return {check for check, _ in verify.check_body(body, m)[0]}

        self.assertEqual(problems(0.2), set())
        self.assertEqual(problems(0.0), {"S5"}, "a floor that glows without a cause")

    def test_moving_part_does_not_shade_the_room(self):
        _, _, with_part = self.light("Part0_")
        _, _, fixed = self.light("Apartment")
        # Under its overhang a static vessel hides sky from the floor. The part must not.
        beside = 20 * 41 + 21
        lit = with_part["Apartment"]["oak"][beside, 3]
        self.assertAlmostEqual(
            lit, with_part["Apartment"]["oak"][5 * 41 + 5, 3], delta=0.05
        )
        self.assertLess(fixed["Apartment"]["oak"][beside, 3], 0.85 * lit)


def split(values, pieces):
    return np.split(values, np.cumsum([len(p[0]) for p in pieces])[:-1])


if __name__ == "__main__":
    unittest.main()
