"""Tests for the Stage 1 spatial evidence pipeline (`pipeline/`).

Run with the project's Python (foundation/README.md), no network needed:

    python -m unittest discover -s tests -v

COLMAP models are synthesised and written in COLMAP's binary format, OSM replies
are fixtures served by a fake opener, and the ffmpeg tests make their own clip.
"""
from __future__ import annotations

import io
import json
import math
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import xml.dom.minidom
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))

import blueprint  # noqa: E402
import colmap_plan  # noqa: E402
import doorway_clips  # noqa: E402
import extract  # noqa: E402
import gis_exterior  # noqa: E402

LOCKED_BLUEPRINT = ROOT / "data" / "blueprints" / "zr3-1615.blueprint.json"


# --------------------------------------------------------------------------
# Synthetic COLMAP scene: two rooms joined by one doorway
# --------------------------------------------------------------------------
#   Room A: x 0..4, z 0..6        Room B: x 4..7, z 0..3
#   Doorway in the shared wall x = 4, from z = 1.0 to z = 1.9.
#   The camera walks down room A looking along -Z, turns right 90 degrees and
#   goes through the doorway into room B. Y is up, heights 0..2.7 m.
DOOR_Z = (1.0, 1.9)
TILT_DEG = 18.0


def camera_rotation(heading_deg: float, pitch_down_deg: float) -> np.ndarray:
    """cam_from_world for a camera heading `heading_deg` (0 = -Z, clockwise) and pitched down."""
    psi, th = math.radians(heading_deg), math.radians(pitch_down_deg)
    forward = np.array([math.sin(psi), 0.0, -math.cos(psi)])
    right = np.array([math.cos(psi), 0.0, math.sin(psi)])
    forward = math.cos(th) * forward - math.sin(th) * np.array([0.0, 1.0, 0.0])
    return np.stack([right, np.cross(forward, right), forward])


def random_rotation(rng: np.random.Generator) -> np.ndarray:
    q, _ = np.linalg.qr(rng.normal(size=(3, 3)))
    return q if np.linalg.det(q) > 0 else -q


def wall_points(rng: np.random.Generator) -> np.ndarray:
    segments = [
        ((0, 0), (4, 0)), ((0, 0), (0, 6)), ((0, 6), (4, 6)), ((4, 3), (4, 6)),  # room A
        ((4, 0), (4, DOOR_Z[0])), ((4, DOOR_Z[1]), (4, 3)),  # shared wall either side of the door
        ((4, 0), (7, 0)), ((7, 0), (7, 3)), ((4, 3), (7, 3)),  # room B
    ]  # fmt: skip
    pts = []
    for (x0, z0), (x1, z1) in segments:
        for s in np.arange(0, 1.0001, 0.08 / max(math.hypot(x1 - x0, z1 - z0), 0.08)):
            for _ in range(3):
                pts.append((x0 + s * (x1 - x0), rng.uniform(0.1, 2.6), z0 + s * (z1 - z0)))
    for y in (0.0, 2.7):  # floor and ceiling clutter that the height band must reject
        for _ in range(120):
            pts.append((rng.uniform(0.2, 3.8), y, rng.uniform(0.2, 5.8)))
    return np.array(pts) + rng.normal(scale=0.01, size=(len(pts), 3))


def walk_path() -> list[tuple[float, float, float]]:
    """(x, z, heading) per frame."""
    path = [(2.0, z, 0.0) for z in np.arange(5.4, 1.5, -0.3)]
    path += [(2.0, 1.45, 45.0), (2.0, 1.45, 90.0)]
    path += [(x, 1.45, 90.0) for x in np.arange(2.3, 6.45, 0.3)]
    return path


def build_model(model_dir: Path, path, first_frame=1, seed=0, world=None, pan_only=False) -> dict:
    """Write a synthetic sparse model in an arbitrary world frame. Returns its ground truth."""
    rng = np.random.default_rng(seed)
    rot_w, scale, shift = world if world else (random_rotation(rng), 0.37, np.array([3.0, -2.0, 5.0]))
    pts = wall_points(rng)
    images, centres = [], []
    for k, (x, z, heading) in enumerate(path):
        jitter = rng.normal(scale=1e-4 if pan_only else 0.015, size=3)
        centre = np.array([x, 1.5, z]) + jitter
        rot = camera_rotation(heading, TILT_DEG) @ rot_w.T
        centre_w = scale * rot_w @ centre + shift
        centres.append(centre)
        images.append(
            {
                "image_id": first_frame + k,
                "qvec": colmap_plan.rotmat_to_qvec(rot),
                "tvec": tuple(-rot @ centre_w),
                "camera_id": 1,
                "name": f"f_{first_frame + k:04d}.jpg",
                "points2d": [(10.0, 20.0, 1), (30.0, 40.0, -1)],
            }
        )
    centres = np.array(centres)
    points = []
    for i, p in enumerate(pts):
        near = np.argsort(np.linalg.norm(centres - p, axis=1))
        track = sorted({int(near[0]), int(near[len(near) // 3]), int(near[len(near) // 2]), int(near[-1])})
        points.append({"point3D_id": i + 1, "xyz": tuple(scale * rot_w @ p + shift), "rgb": (200, 180, 160), "error": 0.6, "track": [(first_frame + j, 0) for j in track]})
    cameras = {1: {"model": "SIMPLE_RADIAL", "width": 480, "height": 848, "params": [830.0, 240.0, 424.0, 0.01]}}
    colmap_plan.write_model(model_dir, cameras, images, points)
    return {"up_world": rot_w @ np.array([0.0, 1.0, 0.0]), "n_images": len(images), "n_points": len(points), "points": points, "images": images}


class ColmapParsingTest(unittest.TestCase):
    def test_binary_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            truth = build_model(Path(tmp) / "0", walk_path())
            model = colmap_plan.read_model(Path(tmp) / "0")
        self.assertEqual(len(model.names), truth["n_images"])
        self.assertEqual(len(model.xyz), truth["n_points"])
        self.assertEqual(model.cameras[1]["model"], "SIMPLE_RADIAL")
        self.assertEqual((model.cameras[1]["width"], model.cameras[1]["height"]), (480, 848))
        self.assertEqual(model.cameras[1]["params"], [830.0, 240.0, 424.0, 0.01])
        self.assertEqual(model.names[0], "f_0001.jpg")
        np.testing.assert_allclose(model.qvecs[3], truth["images"][3]["qvec"])
        np.testing.assert_allclose(model.tvecs[3], truth["images"][3]["tvec"])
        np.testing.assert_allclose(model.xyz[10], truth["points"][10]["xyz"])
        np.testing.assert_array_equal(model.rgb[10], (200, 180, 160))
        self.assertEqual(list(model.tracks[10]), [i for i, _ in truth["points"][10]["track"]])
        # Two 2D points per image, one of them triangulated (the other is COLMAP's -1).
        self.assertTrue((model.num_points2d == 2).all())
        self.assertTrue((model.num_triangulated == 1).all())

    def test_images_sorted_by_frame_index_not_file_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            cams = {1: {"model": "PINHOLE", "width": 10, "height": 10, "params": [5.0, 5.0, 5.0, 5.0]}}
            ims = [{"image_id": i, "qvec": (1, 0, 0, 0), "tvec": (0, 0, 0), "camera_id": 1, "name": f"f_{n:04d}.jpg"} for i, n in ((1, 30), (2, 7), (3, 12))]
            colmap_plan.write_model(Path(tmp), cams, ims, [])
            model = colmap_plan.read_model(Path(tmp))
        self.assertEqual(list(model.frame_indices), [7, 12, 30])

    def test_truncated_file_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            build_model(Path(tmp), walk_path())
            path = Path(tmp) / "cameras.bin"
            path.write_bytes(path.read_bytes() + b"\x00\x00")
            with self.assertRaises(ValueError):
                colmap_plan.read_cameras_bin(path)

    def test_find_submodels_numeric_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ("10", "2", "0"):
                build_model(Path(tmp) / name, walk_path()[:4])
            self.assertEqual([d.name for d in colmap_plan.find_submodels(Path(tmp))], ["0", "2", "10"])
            self.assertEqual(colmap_plan.find_submodels(Path(tmp) / "2"), [Path(tmp) / "2"])

    def test_frame_index_from_name(self):
        self.assertEqual(colmap_plan.frame_index_from_name("f_0143.jpg"), 143)
        self.assertEqual(colmap_plan.frame_index_from_name("clip2/frame_000087.png"), 87)
        self.assertEqual(colmap_plan.frame_index_from_name("cover.jpg", fallback=5), 5)


class GravityAndManhattanTest(unittest.TestCase):
    def test_gravity_recovers_up_despite_handheld_tilt(self):
        rng = np.random.default_rng(3)
        rot_w = random_rotation(rng)
        rots = np.array([camera_rotation(h, TILT_DEG) @ rot_w.T for h in np.linspace(0, 200, 40)])
        gravity = colmap_plan.estimate_gravity(rots)
        true_up = rot_w @ np.array([0.0, 1.0, 0.0])
        err = math.degrees(math.acos(min(1.0, float(gravity["up"] @ true_up))))
        self.assertLess(err, 0.5)
        self.assertEqual(gravity["method"], "right_axis_svd")
        self.assertAlmostEqual(gravity["gravity_tilt_deg"], TILT_DEG, delta=0.5)
        self.assertAlmostEqual(gravity["median_pitch_deg"], -TILT_DEG, delta=0.5)

    def test_gravity_beats_mean_up_when_yaw_span_is_small(self):
        # Looking roughly one way while tilted: the mean up vector leans by the
        # tilt, the right-axis estimate does not.
        rots = np.array([camera_rotation(h, TILT_DEG) for h in np.linspace(-25, 25, 30)])
        gravity = colmap_plan.estimate_gravity(rots)
        err = math.degrees(math.acos(min(1.0, float(gravity["up"] @ np.array([0.0, 1.0, 0.0])))))
        self.assertLess(err, 1.0)
        self.assertGreater(gravity["mean_up_disagreement_deg"], 10.0)

    def test_gravity_rejects_rolled_outliers(self):
        rots = [camera_rotation(h, TILT_DEG) for h in np.linspace(0, 180, 30)]
        roll = np.array([[math.cos(0.7), -math.sin(0.7), 0], [math.sin(0.7), math.cos(0.7), 0], [0, 0, 1]])
        rots += [roll @ camera_rotation(h, TILT_DEG) for h in (20, 100, 160)]  # three frames rolled 40 degrees
        gravity = colmap_plan.estimate_gravity(np.array(rots))
        err = math.degrees(math.acos(min(1.0, float(gravity["up"] @ np.array([0.0, 1.0, 0.0])))))
        self.assertLess(err, 1.0)
        self.assertEqual(gravity["inliers"], 30)

    def test_gravity_falls_back_without_yaw(self):
        rots = np.array([camera_rotation(0.0, 0.0)] * 10)
        gravity = colmap_plan.estimate_gravity(rots)
        self.assertEqual(gravity["method"], "median_up")
        np.testing.assert_allclose(gravity["up"], [0, 1, 0], atol=1e-9)

    def test_levelling_rotation_maps_up_to_y(self):
        up = np.array([0.3, -0.8, 0.52])
        up /= np.linalg.norm(up)
        level = colmap_plan.rotation_aligning(up, np.array([0.0, 1.0, 0.0]))
        np.testing.assert_allclose(level @ up, [0, 1, 0], atol=1e-12)
        np.testing.assert_allclose(level @ level.T, np.eye(3), atol=1e-12)
        self.assertAlmostEqual(float(np.linalg.det(level)), 1.0)
        flip = colmap_plan.rotation_aligning(np.array([0.0, -1.0, 0.0]), np.array([0.0, 1.0, 0.0]))
        np.testing.assert_allclose(flip @ np.array([0.0, -1.0, 0.0]), [0, 1, 0], atol=1e-12)

    def test_manhattan_angle_of_rotated_room(self):
        rng = np.random.default_rng(1)
        side = rng.uniform(-1, 1, 400)
        walls = np.concatenate([np.stack([side * 2, np.full(400, 1.5)], 1), np.stack([side * 2, np.full(400, -1.5)], 1), np.stack([np.full(400, 2.0), side * 1.5], 1), np.stack([np.full(400, -2.0), side * 1.5], 1)])
        for true in (25.0, -30.0, 0.0, 44.0):
            angle, confidence = colmap_plan.manhattan_angle(colmap_plan.rotate_xz(walls, true) + rng.normal(scale=0.01, size=walls.shape))
            self.assertAlmostEqual(angle, true, delta=0.6)
            self.assertGreater(confidence, 1.0)
            aligned = colmap_plan.rotate_xz(colmap_plan.rotate_xz(walls, true), -angle)
            self.assertAlmostEqual(float(np.ptp(aligned[:, 0])), 4.0, delta=0.1)

    def test_manhattan_angle_wraps_into_minus45_45(self):
        pts = colmap_plan.rotate_xz(np.stack([np.linspace(-3, 3, 300), np.zeros(300)], 1), 70.0)
        angle, _ = colmap_plan.manhattan_angle(pts)
        self.assertAlmostEqual(angle, -20.0, delta=0.6)


class TurnDetectionTest(unittest.TestCase):
    def test_right_and_left_turns_with_wraparound(self):
        yaw = [0, 2, 1, 0, 30, 60, 92, 90, 91, 90, 150, 178, -178, -150, -152, -150, -100, -60, -58]
        turns = colmap_plan.detect_yaw_turns(np.arange(1, len(yaw) + 1), np.array(yaw, float), fps=1.5)
        self.assertEqual([t["direction"] for t in turns], ["right", "right", "right"])
        self.assertAlmostEqual(turns[0]["yaw_delta_deg"], 92.0, delta=1)
        # 90 -> 178 -> -150 crosses the +-180 seam and is still one right turn of ~120.
        self.assertAlmostEqual(turns[1]["yaw_delta_deg"], 120.0, delta=3)
        # A third swing after a two-frame pause is its own turn, not an extension of the second.
        self.assertEqual((turns[1]["frame_start"], turns[1]["frame_end"]), (10, 14))
        self.assertEqual((turns[2]["frame_start"], turns[2]["frame_end"]), (16, 18))
        self.assertAlmostEqual(turns[2]["yaw_delta_deg"], 90.0, delta=1)
        self.assertEqual((turns[0]["frame_start"], turns[0]["frame_end"]), (4, 7))
        self.assertAlmostEqual(turns[0]["t_start"], (4 - 0.5) / 1.5, places=2)

        left = colmap_plan.detect_yaw_turns(np.arange(1, 8), np.array([0, 0, -30, -70, -95, -95, -95], float), fps=1.5)
        self.assertEqual(len(left), 1)
        self.assertEqual(left[0]["direction"], "left")

    def test_slow_pan_is_not_a_turn(self):
        frames = np.arange(1, 61)
        self.assertEqual(colmap_plan.detect_yaw_turns(frames, frames * 4.0, fps=1.5), [])  # 6 deg/s: 24 deg in the 4 s window
        self.assertEqual(len(colmap_plan.detect_yaw_turns(frames, frames * 4.0, fps=1.5, min_deg=20)), 1)

    def test_long_swing_is_reported_as_its_sharpest_window(self):
        # 20 frames of slow drift, a 100-degree snap over 3 frames, then more drift: one swing.
        yaw = np.concatenate([np.arange(20) * 4.0, 76 + np.array([34.0, 67.0, 100.0]), 176 + np.arange(1, 15) * 4.0])
        turns = colmap_plan.detect_yaw_turns(np.arange(1, len(yaw) + 1), yaw, fps=1.5)
        self.assertEqual(len(turns), 1)
        self.assertLessEqual(turns[0]["frame_start"], 20)
        self.assertGreaterEqual(turns[0]["frame_end"], 23)
        self.assertLessEqual(turns[0]["frame_end"] - turns[0]["frame_start"], 6)
        self.assertGreater(turns[0]["swing_deg"], 200)
        self.assertLess(turns[0]["yaw_delta_deg"], 120)

    def test_turn_must_fit_inside_the_window(self):
        # 50 degrees spread over a 10-frame hole in tracking is not a sharp turn.
        self.assertEqual(colmap_plan.detect_yaw_turns(np.array([1, 2, 12, 13]), np.array([0.0, 0.0, 50.0, 50.0]), fps=1.5), [])

    def test_frame_time_matches_ffmpeg_fps_filter(self):
        self.assertAlmostEqual(colmap_plan.frame_time(1, 1.5), 0.33, places=2)
        self.assertAlmostEqual(colmap_plan.frame_time(250, 1.5), 166.33, places=2)
        self.assertIsNone(colmap_plan.frame_time(10, None))

    def test_contiguous_runs(self):
        self.assertEqual(colmap_plan.contiguous_runs([5, 1, 2, 3, 9, 10]), [[1, 3], [5, 5], [9, 10]])


class ClusterAnalysisTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.truth = build_model(Path(cls.tmp.name) / "0", walk_path())
        cls.result = colmap_plan.analyze_model(colmap_plan.read_model(Path(cls.tmp.name) / "0"), fps=1.5)
        cls.metrics = cls.result["metrics"]

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_levels_the_tilted_world(self):
        up = np.array(self.metrics["gravity"]["up_axis_model"])
        err = math.degrees(math.acos(min(1.0, float(up @ self.truth["up_world"]))))
        self.assertLess(err, 1.0)
        self.assertAlmostEqual(self.metrics["gravity_tilt_deg"], TILT_DEG, delta=1.0)

    def test_footprint_ratio_is_measured(self):
        # Both rooms together span 7 m x 6 m whatever the model's scale and rotation.
        self.assertEqual(self.metrics["geometry_quality"], "measured", self.metrics["geometry_note"])
        self.assertAlmostEqual(self.metrics["estimated_footprint_ratio"], 7 / 6, delta=0.08)
        self.assertGreater(self.metrics["wall_coverage_share"], 0.8)
        self.assertEqual(self.metrics["pose_inlier_share"], 1.0)

    def test_floor_and_ceiling_are_filtered_out(self):
        # 240 clutter points sit exactly on the floor and ceiling; wall points are
        # spread evenly over 0.1..2.6 m, so the 15-90% band keeps about four fifths of them.
        on_walls = self.truth["n_points"] - 240
        kept = self.metrics["points_wall_band"]
        self.assertEqual(len(self.result["render"]["wall_xz"]), kept)
        self.assertGreater(kept, 0.72 * on_walls)
        self.assertLess(kept, 0.88 * on_walls)  # any leaked clutter would push this past the wall total
        self.assertEqual(self.metrics["points_total"], self.truth["n_points"])

    def test_detects_the_right_turn_into_the_doorway(self):
        turns = [e for e in self.metrics["turn_events"] if e["kind"] == "yaw_turn"]
        self.assertEqual(len(turns), 1)
        self.assertEqual(turns[0]["direction"], "right")
        self.assertAlmostEqual(turns[0]["yaw_delta_deg"], 90.0, delta=3.0)
        turn_frame = 1 + next(i for i, p in enumerate(walk_path()) if p[2] == 45.0)
        self.assertLessEqual(turns[0]["frame_start"], turn_frame)
        self.assertGreaterEqual(turns[0]["frame_end"], turn_frame)

    def test_detects_the_doorway_bottleneck(self):
        door_frame = 1 + next(i for i, p in enumerate(walk_path()) if p[0] >= 3.9)
        necks = [e for e in self.metrics["turn_events"] if e["kind"] == "bottleneck"]
        self.assertTrue(any(abs(e["frame_start"] - door_frame) <= 1 for e in necks), necks)
        neck = min(necks, key=lambda e: abs(e["frame_start"] - door_frame))
        self.assertAlmostEqual(neck["width_ratio"], 0.9 / 6.0, delta=0.05)  # 0.9 m door, 6 m short side

    def test_timestamps_follow_frames(self):
        self.assertEqual(self.metrics["frame_range"], [1, self.truth["n_images"]])
        self.assertEqual(len(self.metrics["timestamps_sec"]), self.truth["n_images"])
        self.assertAlmostEqual(self.metrics["timestamps_sec"][0], 0.33, places=2)

    def test_pan_on_the_spot_is_rotation_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            build_model(Path(tmp), [(2.0, 3.0, h) for h in np.linspace(0, 200, 24)], pan_only=True)
            metrics = colmap_plan.analyze_model(colmap_plan.read_model(Path(tmp)), fps=1.5)["metrics"]
        self.assertEqual(metrics["geometry_quality"], "rotation_only")
        self.assertIsNone(metrics["estimated_footprint_ratio"])
        self.assertIsNone(metrics["footprint"])
        self.assertAlmostEqual(metrics["yaw_sweep_deg"], 200.0, delta=3.0)  # rotations stay trustworthy
        self.assertTrue(any(e["kind"] == "yaw_turn" for e in metrics["turn_events"]))

    def test_failed_poses_are_dropped_and_downgrade_the_cluster(self):
        with tempfile.TemporaryDirectory() as tmp:
            truth = build_model(Path(tmp), walk_path())
            images = truth["images"]
            for k in (5, 6, 12, 13, 20, 21, 26):  # seven poses flung far away
                images[k]["tvec"] = tuple(np.array(images[k]["tvec"]) + 500.0)
            cams = {1: {"model": "SIMPLE_RADIAL", "width": 480, "height": 848, "params": [830.0, 240.0, 424.0, 0.01]}}
            colmap_plan.write_model(Path(tmp), cams, images, truth["points"])
            metrics = colmap_plan.analyze_model(colmap_plan.read_model(Path(tmp)), fps=1.5)["metrics"]
        self.assertAlmostEqual(metrics["pose_inlier_share"], 1 - 7 / truth["n_images"], delta=0.04)
        self.assertEqual(metrics["geometry_quality"], "weak")
        self.assertIsNone(metrics["estimated_footprint_ratio"])
        self.assertFalse(metrics["footprint"]["reliable"])
        self.assertIn("poses are consistent", metrics["geometry_note"])


class SparseTimelineTest(unittest.TestCase):
    def test_submodel_boundary_and_tracking_gap(self):
        path = walk_path()
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            # Directory order deliberately disagrees with video order.
            build_model(tmp / "0", path[12:], first_frame=41, seed=1)
            truth = build_model(tmp / "1", path[:14], first_frame=1, seed=2)
            images = [im for im in truth["images"] if im["image_id"] not in (7, 8)]  # frames 7-8 lost inside the model
            cams = {1: {"model": "SIMPLE_RADIAL", "width": 480, "height": 848, "params": [830.0, 240.0, 424.0, 0.01]}}
            points = [{**p, "track": [t for t in p["track"] if t[0] not in (7, 8)]} for p in truth["points"]]
            colmap_plan.write_model(tmp / "1", cams, images, points)
            analysis = colmap_plan.analyze_sparse(tmp, video_duration=40.0, total_frames=60)
            colmap_plan.render_evidence_png(analysis, tmp / "colmap_evidence.png")
            with Image.open(tmp / "colmap_evidence.png") as im:
                self.assertGreater(im.width, 1500)
                self.assertGreater(len(im.getcolors(1_000_000)), 50)  # an actual drawing, not a blank sheet
            evidence = colmap_plan.to_json(analysis)
            json.dumps(evidence)  # must be plain JSON

        self.assertEqual(evidence["frame_fps"], 1.5)
        self.assertEqual([c["submodel"] for c in evidence["clusters"]], ["1", "0"])
        self.assertEqual([c["cluster_id"] for c in evidence["clusters"]], ["c1", "c2"])
        self.assertEqual(evidence["clusters"][0]["frame_runs"], [[1, 6], [9, 14]])
        self.assertEqual(evidence["registered_frames"], 12 + len(path) - 12)
        self.assertEqual(evidence["unregistered_ranges"][0], [7, 8])

        kinds = {t["kind"]: t for t in evidence["transitions"]}
        self.assertEqual(set(kinds), {"tracking_gap", "submodel_boundary"})
        gap, boundary = kinds["tracking_gap"], kinds["submodel_boundary"]
        self.assertEqual((gap["frame_start"], gap["frame_end"], gap["unregistered_frames"]), (6, 9, 2))
        self.assertEqual((boundary["from_cluster"], boundary["to_cluster"]), ("c1", "c2"))
        self.assertEqual((boundary["frame_start"], boundary["frame_end"], boundary["unregistered_frames"]), (14, 41, 26))
        self.assertAlmostEqual(boundary["t_start"], 13.5 / 1.5, places=2)
        self.assertAlmostEqual(boundary["t_end"], 40.5 / 1.5, places=2)

        # One numbering shared by the global list, the per-cluster lists and the transitions.
        ids = [e["id"] for e in evidence["events"]]
        self.assertEqual(ids, list(range(1, len(ids) + 1)))
        self.assertEqual([e["frame_start"] for e in evidence["events"]], sorted(e["frame_start"] for e in evidence["events"]))
        by_id = {e["id"]: e for e in evidence["events"]}
        for cluster in evidence["clusters"]:
            for ev in cluster["turn_events"]:
                self.assertEqual(by_id[ev["id"]]["kind"], ev["kind"])
                self.assertEqual(by_id[ev["id"]]["cluster"], cluster["cluster_id"])
        self.assertEqual(by_id[boundary["id"]]["kind"], "submodel_boundary")

    def test_frame_fps_unknown_without_duration(self):
        with tempfile.TemporaryDirectory() as tmp:
            build_model(Path(tmp), walk_path())
            evidence = colmap_plan.to_json(colmap_plan.analyze_sparse(Path(tmp)))
        self.assertIsNone(evidence["frame_fps"])
        self.assertIsNone(evidence["clusters"][0]["time_range_sec"][0])
        self.assertTrue(evidence["clusters"][0]["turn_events"])  # still found, by frame index

    def test_missing_model_raises(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(FileNotFoundError):
                colmap_plan.analyze_sparse(Path(tmp))


# --------------------------------------------------------------------------
# GIS: mocked OSM, no network
# --------------------------------------------------------------------------
LAT0, LNG0 = 20.9949, 105.9445


def latlon(x: float, z: float, heading_deg: float = 0.0) -> dict:
    """Inverse of gis_exterior.to_local, to author fixtures in local metres."""
    h = math.radians(heading_deg)
    east, north = x * math.cos(h) - z * math.sin(h), -x * math.sin(h) - z * math.cos(h)
    return {"lat": LAT0 + math.degrees(north / 6378137.0), "lon": LNG0 + math.degrees(east / (6378137.0 * math.cos(math.radians(LAT0))))}


def osm_way(way_id: int, corners: list[tuple[float, float]], heading_deg: float = 0.0, **tags) -> dict:
    ring = corners + corners[:1]
    return {"type": "way", "id": way_id, "tags": {"building": "apartments", **tags}, "geometry": [latlon(x, z, heading_deg) for x, z in ring]}


def box(x0, z0, x1, z1):
    return [(x0, z0), (x1, z0), (x1, z1), (x0, z1)]


def courtyard_fixture(heading_deg: float = 0.0) -> dict:
    """Two towers framing the view, a far tower dead ahead, a low house in between."""
    return {
        "elements": [
            osm_way(1, box(-40, -40, -20, -10), heading_deg, name="West Wing", **{"building:levels": "30"}),
            osm_way(2, box(20, -40, 40, -10), heading_deg, name="East Wing", height="90"),
            osm_way(3, box(-30, -230, 30, -200), heading_deg, name="Far Tower", **{"building:levels": "35"}),
            osm_way(4, box(-5, -40, 5, -30), heading_deg, building="house"),
            osm_way(5, box(-10, 20, 10, 40), heading_deg, name="Behind", **{"building:levels": "30"}),
        ]
    }


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def fake_opener(script: dict):
    """urlopen stand-in: `script` maps a mirror URL to a list of replies (bytes or exceptions)."""
    calls = []

    def opener(request, timeout=None):
        url = request.full_url
        calls.append((url, timeout, request.get_header("User-agent")))
        reply = script[url].pop(0)
        if isinstance(reply, Exception):
            raise reply
        return FakeResponse(reply)

    opener.calls = calls
    return opener


class GisGeometryTest(unittest.TestCase):
    def test_local_frame_follows_heading(self):
        north = (LAT0 + math.degrees(100 / 6378137.0), LNG0)
        east = (LAT0, LNG0 + math.degrees(100 / (6378137.0 * math.cos(math.radians(LAT0)))))
        cases = {
            0: ((0, -100), (100, 0)),  # facing north: north is ahead (-Z), east is right (+X)
            90: ((-100, 0), (0, -100)),  # facing east: north is to the left, east is ahead
            180: ((0, 100), (-100, 0)),
            270: ((100, 0), (0, 100)),
        }
        for heading, (want_north, want_east) in cases.items():
            np.testing.assert_allclose(gis_exterior.to_local(*north, LAT0, LNG0, heading), want_north, atol=1e-6)
            np.testing.assert_allclose(gis_exterior.to_local(*east, LAT0, LNG0, heading), want_east, atol=1e-6)

    def test_fixture_round_trips_to_local_metres(self):
        for heading in (0.0, 37.0):
            buildings = gis_exterior.parse_buildings(courtyard_fixture(heading), LAT0, LNG0, heading)
            west = next(b for b in buildings if b["name"] == "West Wing")
            self.assertEqual({(round(x, 2), round(z, 2)) for x, z in west["polygon"]}, {(float(x), float(z)) for x, z in box(-40, -40, -20, -10)})
            self.assertEqual((west["levels"], west["height_m"], west["height_source"]), (30, 90.0, "levels_tag"))

    def test_ray_and_point_in_polygon(self):
        square = box(-1, -5, 1, -3)
        self.assertEqual(gis_exterior.ray_polygon_hits((0, 0), (0, -1), square), [3.0, 5.0])
        self.assertEqual(gis_exterior.ray_polygon_hits((0, 0), (0, 1), square), [])
        self.assertEqual(gis_exterior.ray_polygon_hits((0, 0), (1, 0), square), [])
        self.assertTrue(gis_exterior.point_in_polygon((0, -4), square))
        self.assertFalse(gis_exterior.point_in_polygon((0, 0), square))

    def test_view_corridor_between_flanking_towers(self):
        corridor = gis_exterior.compute_view_corridor(gis_exterior.parse_buildings(courtyard_fixture(), LAT0, LNG0, 0.0), floor=16)
        # The inner far corners of the wings are at (+-20, -40): atan(20/40) = 26.57 degrees.
        self.assertAlmostEqual(corridor["clear_center_half_angle_deg"], 26.5, delta=0.51)
        self.assertAlmostEqual(corridor["flanking_wing_offset_x_m"], 20.0, delta=0.5)
        self.assertAlmostEqual(corridor["flanking_left_offset_x_m"], 20.0, delta=0.5)
        self.assertAlmostEqual(corridor["flanking_right_offset_x_m"], 20.0, delta=0.5)
        self.assertAlmostEqual(corridor["nearest_center_blocker_m"], 200.0, delta=0.5)
        self.assertEqual(corridor["nearest_center_blocker"], "Far Tower")
        self.assertEqual(corridor["distant_skyline_min_dist_m"], corridor["nearest_center_blocker_m"])
        self.assertEqual(corridor["courtyard_drop_m"], 48.0)
        self.assertEqual(corridor["eye_height_m"], 49.5)
        self.assertEqual(corridor["status"], "measured")
        roles = {b["name"] or b["kind"]: b["role"] for b in corridor["nearby_buildings"]}
        self.assertEqual(roles, {"West Wing": "flank_left", "East Wing": "flank_right", "Far Tower": "center_skyline", "house": "not_in_view", "Behind": "behind"})
        profile = dict(map(tuple, corridor["ray_profile"]))
        self.assertAlmostEqual(profile[0.0], 200.0, delta=0.5)
        self.assertAlmostEqual(profile[45.0], 20 * math.sqrt(2), delta=0.5)
        self.assertIsNone(profile[90.0])

    def test_corridor_is_invariant_to_heading(self):
        # The same courtyard, mapped for a balcony facing 37 degrees east of north.
        a = gis_exterior.compute_view_corridor(gis_exterior.parse_buildings(courtyard_fixture(0.0), LAT0, LNG0, 0.0), floor=16)
        b = gis_exterior.compute_view_corridor(gis_exterior.parse_buildings(courtyard_fixture(37.0), LAT0, LNG0, 37.0), floor=16)
        for key in ("clear_center_half_angle_deg", "flanking_wing_offset_x_m", "nearest_center_blocker_m"):
            self.assertAlmostEqual(a[key], b[key], delta=0.6)
        # Read with the wrong heading, the same data gives a different answer.
        wrong = gis_exterior.compute_view_corridor(gis_exterior.parse_buildings(courtyard_fixture(0.0), LAT0, LNG0, 90.0), floor=16)
        self.assertNotAlmostEqual(wrong["clear_center_half_angle_deg"], a["clear_center_half_angle_deg"], delta=5)

    def test_low_building_does_not_block_a_high_floor_but_blocks_a_low_one(self):
        osm = {"elements": [osm_way(1, box(-30, -40, 30, -30), building="house")]}  # 9 m tall, 30 m ahead
        high = gis_exterior.compute_view_corridor(gis_exterior.parse_buildings(osm, LAT0, LNG0, 0.0), floor=16)
        self.assertEqual(high["clear_center_half_angle_deg"], 90.0)
        self.assertIsNone(high["nearest_center_blocker_m"])
        self.assertEqual(high["distant_skyline_min_dist_m"], 250.0)
        low = gis_exterior.compute_view_corridor(gis_exterior.parse_buildings(osm, LAT0, LNG0, 0.0), floor=1)
        self.assertEqual(low["clear_center_half_angle_deg"], 0.0)
        self.assertAlmostEqual(low["nearest_center_blocker_m"], 30.0, delta=0.2)
        self.assertIsNone(low["flanking_wing_offset_x_m"])  # nothing to flank when the axis is blocked

    def test_unknown_height_is_counted_as_blocking_and_flagged(self):
        osm = {"elements": [{**osm_way(9, box(-30, -40, 30, -30)), "tags": {"building": "yes"}}]}
        corridor = gis_exterior.compute_view_corridor(gis_exterior.parse_buildings(osm, LAT0, LNG0, 0.0), floor=16)
        self.assertEqual(corridor["clear_center_half_angle_deg"], 0.0)
        self.assertEqual(corridor["nearby_buildings"][0]["height_source"], "unknown")
        self.assertTrue(any("Height unknown" in w for w in corridor["warnings"]))

    def test_viewpoint_moves_to_the_facade_of_the_home_building(self):
        osm = courtyard_fixture()
        osm["elements"].append(osm_way(7, box(-15, -8, 15, 12), name="Home Tower", **{"building:levels": "28"}))
        corridor = gis_exterior.compute_view_corridor(gis_exterior.parse_buildings(osm, LAT0, LNG0, 0.0), floor=16)
        self.assertEqual(corridor["home_building"], "Home Tower")
        self.assertEqual(corridor["viewpoint_local"], [0.0, -8.5])  # facade at z = -8, half a metre out
        self.assertEqual(corridor["warnings"], [])
        self.assertAlmostEqual(corridor["nearest_center_blocker_m"], 200 - 8.5, delta=0.5)
        self.assertAlmostEqual(corridor["clear_center_half_angle_deg"], math.degrees(math.atan(20 / 31.5)), delta=0.6)
        home = next(b for b in corridor["nearby_buildings"] if b["name"] == "Home Tower")
        self.assertEqual((home["role"], home["distance_m"]), ("home", 0.0))

    def test_coordinate_outside_any_footprint_is_flagged(self):
        corridor = gis_exterior.compute_view_corridor(gis_exterior.parse_buildings(courtyard_fixture(), LAT0, LNG0, 0.0), floor=16)
        self.assertIsNone(corridor["home_building"])
        self.assertEqual(len(corridor["warnings"]), 1)
        self.assertIn("not inside any mapped building footprint", corridor["warnings"][0])

    def test_multipolygon_relation_is_stitched(self):
        a, b, c, d = (latlon(x, z) for x, z in box(-30, -230, 30, -200))
        relation = {
            "type": "relation",
            "id": 5,
            "tags": {"building": "apartments", "building:levels": "35", "name": "Split Tower"},
            "members": [
                {"type": "way", "role": "outer", "geometry": [a, b, c]},
                {"type": "way", "role": "outer", "geometry": [a, d, c]},  # reversed second half
                {"type": "way", "role": "inner", "geometry": [a, b, a]},
            ],
        }
        buildings = gis_exterior.parse_buildings({"elements": [relation]}, LAT0, LNG0, 0.0)
        self.assertEqual(len(buildings), 1)
        self.assertEqual(len(buildings[0]["polygon"]), 4)
        corridor = gis_exterior.compute_view_corridor(buildings, floor=16)
        self.assertAlmostEqual(corridor["nearest_center_blocker_m"], 200.0, delta=0.5)


class GisFetchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cache = Path(self.tmp.name)
        self.good = json.dumps(courtyard_fixture()).encode()
        self.m1, self.m2, self.m3 = self.mirrors = gis_exterior.OVERPASS_MIRRORS[:3]

    def tearDown(self):
        self.tmp.cleanup()

    def http_error(self, code):
        return urllib.error.HTTPError("u", code, "busy", {}, None)

    def test_falls_through_bad_mirrors_then_caches(self):
        waits = []
        opener = fake_opener(
            {
                self.m1: [self.http_error(502), self.http_error(502)],  # at capacity, twice
                self.m2: [b"<?xml version='1.0'?><html><body>runtime error</body></html>"],  # HTTP 200 with an error page
                self.m3: [self.good],
            }
        )
        data, source = gis_exterior.fetch_buildings(LAT0, LNG0, 250, self.cache, mirrors=self.mirrors, opener=opener, sleep=waits.append)
        self.assertEqual(source["status"], "network")
        self.assertEqual(source["mirror"], self.m3)
        self.assertEqual(len(data["elements"]), 5)
        self.assertEqual([c[0] for c in opener.calls], [self.m1, self.m1, self.m2, self.m3])
        self.assertTrue(all(c[1] == 25.0 for c in opener.calls))  # strict timeout on every request
        self.assertTrue(all("blueprint-pipeline" in c[2] for c in opener.calls))
        self.assertEqual(waits, [2.0])  # one backoff, between the two tries of the busy mirror
        self.assertEqual(len(source["errors"]), 3)
        self.assertTrue(gis_exterior.cache_file(self.cache, LAT0, LNG0, 250).exists())

        def no_network(*a, **k):
            raise AssertionError("cache hit must not touch the network")

        again, source = gis_exterior.fetch_buildings(LAT0, LNG0, 250, self.cache, opener=no_network)
        self.assertEqual(source["status"], "cache")
        self.assertEqual(again["elements"], data["elements"])

    def test_every_mirror_down_is_a_clean_unavailable(self):
        down = urllib.error.URLError("no route to host")
        opener = fake_opener({self.m1: [down], self.m2: [TimeoutError("timed out"), TimeoutError("timed out")], self.m3: [self.http_error(429), self.http_error(429)]})
        data, source = gis_exterior.fetch_buildings(LAT0, LNG0, 250, self.cache, mirrors=self.mirrors, opener=opener, sleep=lambda s: None)
        self.assertIsNone(data)
        self.assertEqual(source["status"], "unavailable")
        self.assertEqual(len(opener.calls), 5)  # no retry on a dead host, one retry on timeout and on 429
        self.assertFalse(gis_exterior.cache_file(self.cache, LAT0, LNG0, 250).exists())

    def test_time_budget_stops_the_retries(self):
        ticks = iter(range(0, 1000, 30))  # every look at the clock is 30 s later
        opener = fake_opener({m: [TimeoutError("timed out")] * 2 for m in gis_exterior.OVERPASS_MIRRORS})
        data, source = gis_exterior.fetch_buildings(LAT0, LNG0, 250, self.cache, opener=opener, sleep=lambda s: None, budget_sec=75.0, clock=lambda: next(ticks))
        self.assertIsNone(data)
        self.assertLessEqual(len(opener.calls), 2)
        self.assertTrue(any("gave up" in e for e in source["errors"]))

    def test_offline_never_calls_out(self):
        def no_network(*a, **k):
            raise AssertionError("offline must not touch the network")

        exterior = gis_exterior.resolve_exterior(LAT0, LNG0, 16, 0.0, cache_dir=self.cache, offline=True, opener=no_network)
        corridor = exterior["view_corridor"]
        self.assertEqual(corridor["status"], "unavailable")
        self.assertIsNone(corridor["clear_center_half_angle_deg"])
        self.assertEqual(corridor["courtyard_drop_m"], 48.0)  # needs no map
        self.assertEqual(corridor["nearby_buildings"], [])
        self.assertIn("Do not invent", corridor["notes"])
        self.assertEqual(exterior["source"]["status"], "unavailable")

    def test_empty_mirror_is_skipped_for_one_with_data(self):
        opener = fake_opener({self.m1: [b'{"elements": []}'], self.m2: [self.good]})
        data, source = gis_exterior.fetch_buildings(LAT0, LNG0, 250, self.cache, opener=opener)
        self.assertEqual((source["mirror"], len(data["elements"])), (self.m2, 5))

    def test_resolve_exterior_plugs_into_a_blueprint(self):
        opener = fake_opener({self.m1: [self.good]})
        exterior = gis_exterior.resolve_exterior(LAT0, LNG0, 16, 0.0, cache_dir=self.cache, opener=opener)
        corridor = exterior["view_corridor"]
        for key in ("clear_center_half_angle_deg", "flanking_wing_offset_x_m", "nearest_center_blocker_m", "courtyard_drop_m", "nearby_buildings"):
            self.assertIn(key, corridor)
        self.assertEqual(len(corridor["heading_scan"]), 8)
        self.assertEqual(corridor["heading_scan"][0]["clear_center_half_angle_deg"], corridor["clear_center_half_angle_deg"])
        self.assertIn("OpenStreetMap", exterior["source"]["attribution"])
        bp = json.loads(LOCKED_BLUEPRINT.read_text())
        bp["exterior"] = exterior
        self.assertTrue(blueprint.validate_blueprint(bp)["ok"])
        svg = blueprint.render_blueprint_svg(bp)
        self.assertTrue(f"OPEN VIEW ±{corridor['clear_center_half_angle_deg']:g}°" in svg)
        self.assertTrue("first building ahead 200 m" in svg)


# --------------------------------------------------------------------------
# Blueprint validation and rendering
# --------------------------------------------------------------------------
def l_shaped_blueprint() -> dict:
    return {
        "schema": "mirasa.blueprint/1",
        "site": {"title": "Test <Unit> & Co", "address": "1 Test Street", "floor": 3},
        "exterior": {"view_corridor": {"clear_center_half_angle_deg": 30.0, "courtyard_drop_m": 9.0}},
        "rooms": [
            {"id": "balcony", "name": "Balcony", "min": [0, -1.2], "max": [4, 0], "indoors": False},
            {"id": "living", "name": "Living", "rects": [{"min": [0, 0], "max": [4, 5]}, {"min": [4, 3], "max": [7, 5]}]},
            {"id": "bed", "name": "Bedroom", "min": [4, 0], "max": [7, 3]},
        ],
        "openings": [
            {"id": "slider", "kind": "sliding_balcony", "from_room": "living", "to_room": "balcony", "wall_axis": "z", "wall_coord": 0, "center": 2, "width": 2.4},
            {"id": "bed_door", "kind": "door", "from_room": "living", "to_room": "bed", "wall_axis": "z", "wall_coord": 3, "center": 5.5, "width": 0.9, "swing_dir": -1.0},
            {"id": "bed_window", "kind": "window", "from_room": "bed", "to_room": "exterior", "wall_axis": "x", "wall_coord": 7, "center": 1.5, "width": 1.6},
        ],
        "fixtures": [{"room": "living", "type": "sofa", "label": "Sofa", "pos": [1, 2.5], "size": [0.9, 2.0]}],
    }


class BlueprintTest(unittest.TestCase):
    def test_valid_l_shaped_blueprint(self):
        stats = blueprint.validate_blueprint(l_shaped_blueprint())
        self.assertEqual(stats, {"ok": True, "rooms": 3, "openings": 3, "fixtures": 1, "total_sqm": 39.8})

    def test_door_onto_the_l_shaped_leg_uses_the_right_rect(self):
        # The bedroom door sits on the wall shared with the living room's second rect only.
        bp = l_shaped_blueprint()
        bp["rooms"][1]["rects"] = bp["rooms"][1]["rects"][:1]
        with self.assertRaisesRegex(ValueError, "does not fit a shared"):
            blueprint.validate_blueprint(bp)

    def test_overlap_is_rejected(self):
        bp = l_shaped_blueprint()
        bp["rooms"][2]["min"] = [3.5, 0]
        with self.assertRaisesRegex(ValueError, "overlap by 0.50m"):
            blueprint.validate_blueprint(bp)

    def test_shared_wall_mismatch_is_rejected(self):
        for change in ({"wall_coord": 2.6}, {"center": 3.8}, {"wall_axis": "x"}):
            bp = l_shaped_blueprint()
            bp["openings"][1].update(change)
            with self.assertRaisesRegex(ValueError, "'bed_door'.*does not fit a shared"):
                blueprint.validate_blueprint(bp)

    def test_disconnected_room_is_rejected(self):
        bp = l_shaped_blueprint()
        del bp["openings"][1]
        with self.assertRaisesRegex(ValueError, r"Disconnected rooms.*\['bed'\]"):
            blueprint.validate_blueprint(bp)

    def test_unknown_room_and_schema_are_rejected(self):
        bp = l_shaped_blueprint()
        bp["openings"][1]["to_room"] = "attic"
        with self.assertRaises(AssertionError):
            blueprint.validate_blueprint(bp)
        with self.assertRaises(AssertionError):
            blueprint.validate_blueprint({**l_shaped_blueprint(), "schema": "mirasa.blueprint/2"})

    def test_png_and_svg_outputs(self):
        bp = l_shaped_blueprint()
        with tempfile.TemporaryDirectory() as tmp:
            png, svg_path = Path(tmp) / "out" / "bp.png", Path(tmp) / "out" / "bp.svg"
            blueprint.render_blueprint_png(bp, png)
            svg = blueprint.render_blueprint_svg(bp, svg_path)
            with Image.open(png) as im:
                self.assertEqual(im.size, (1600, 1180))
            self.assertEqual(svg_path.read_text(encoding="utf-8"), svg)
        doc = xml.dom.minidom.parseString(svg)  # well-formed, including the escaped title
        root = doc.documentElement
        self.assertEqual(root.tagName, "svg")
        self.assertEqual(root.getAttribute("data-schema"), "mirasa.blueprint/1")
        # 7 m + 4.8 m of margin wide, at 100 units per metre.
        self.assertEqual(root.getAttribute("viewBox"), "0 0 1180 1300")
        groups = doc.getElementsByTagName("g")
        rooms = {g.getAttribute("data-room-id"): g for g in groups if g.getAttribute("class") == "room"}
        self.assertEqual(set(rooms), {"balcony", "living", "bed"})
        self.assertEqual(rooms["living"].getAttribute("data-area-sqm"), "26.00")
        self.assertEqual(len(rooms["living"].getElementsByTagName("rect")), 2)
        self.assertEqual(len(rooms["living"].getElementsByTagName("line")), 1)  # the seam between its two rects, painted out
        openings = {g.getAttribute("data-opening-id"): g for g in groups if g.getAttribute("class") == "opening"}
        self.assertEqual(set(openings), {"slider", "bed_door", "bed_window"})
        self.assertEqual(openings["bed_window"].getAttribute("data-to"), "exterior")
        self.assertEqual(len(openings["bed_door"].getElementsByTagName("path")), 1)  # swing arc
        self.assertIn("Test &lt;Unit&gt; &amp; Co", svg)
        self.assertIn("OPEN VIEW ±30°", svg)
        # Metres map to drawing units through the published origin and scale.
        ox, oz = float(root.getAttribute("data-origin-x")), float(root.getAttribute("data-origin-z"))
        bed = rooms["bed"].getElementsByTagName("rect")[0]
        self.assertAlmostEqual(float(bed.getAttribute("x")), ox + 4 * 100, places=1)
        self.assertAlmostEqual(float(bed.getAttribute("y")), oz + 0 * 100, places=1)
        self.assertAlmostEqual(float(bed.getAttribute("width")), 300.0, places=1)

    def test_compact_svg_is_a_bare_minimap(self):
        full = blueprint.render_blueprint_svg(l_shaped_blueprint())
        mini = blueprint.render_blueprint_svg(l_shaped_blueprint(), compact=True)
        xml.dom.minidom.parseString(mini)
        self.assertNotIn("legend", mini)
        self.assertNotIn("fixture", mini)
        self.assertNotIn("OPEN VIEW", mini)
        self.assertIn('data-room-id="living"', mini)
        self.assertLess(len(mini), len(full))
        self.assertIn('viewBox="0 0 770 690"', mini)  # 7 x 6.2 m plus 0.35 m margins

    def test_svg_never_draws_an_unverified_view(self):
        bp = l_shaped_blueprint()
        bp["exterior"] = {"view_corridor": {"status": "unavailable", "clear_center_half_angle_deg": None}}
        svg = blueprint.render_blueprint_svg(bp)
        self.assertNotIn("view-corridor", svg)
        self.assertIn("EXTERIOR UNVERIFIED", svg)

    def test_locked_blueprint_and_cli_stay_compatible(self):
        bp = json.loads(LOCKED_BLUEPRINT.read_text())
        self.assertEqual(blueprint.validate_blueprint(bp), {"ok": True, "rooms": 9, "openings": 14, "fixtures": 20, "total_sqm": 74.6})
        with tempfile.TemporaryDirectory() as tmp:
            png, svg = Path(tmp) / "a.png", Path(tmp) / "a.svg"
            # The original two-argument form.
            run = subprocess.run([sys.executable, str(ROOT / "pipeline" / "blueprint.py"), str(LOCKED_BLUEPRINT), str(png)], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertTrue(run.stdout.startswith('BLUEPRINT_OK {"ok": true, "rooms": 9'))
            self.assertTrue(run.stdout.strip().endswith(f"-> {png}"))
            # The committed reference render was produced by the renderer before the SVG work.
            # Its letters are a macOS font, so only a Mac can draw the same bytes.
            reference = ROOT / "docs" / "zr3_1615_blueprint.png"
            if sys.platform == "darwin":
                self.assertEqual(png.read_bytes(), reference.read_bytes())
            with Image.open(png) as drawn, Image.open(reference) as kept:
                self.assertEqual(drawn.size, kept.size)
            run = subprocess.run([sys.executable, str(ROOT / "pipeline" / "blueprint.py"), str(LOCKED_BLUEPRINT), str(png), str(svg)], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertEqual(len(xml.dom.minidom.parse(str(svg)).getElementsByTagName("g")) > 20, True)


# --------------------------------------------------------------------------
# Doorway strips, hero frames, photo inventory
# --------------------------------------------------------------------------
def boundary(event_id, t0, t1, frames=3):
    return {"id": event_id, "kind": "submodel_boundary", "t_start": t0, "t_end": t1, "from_cluster": "c1", "to_cluster": "c2", "unregistered_frames": frames}


def turn(event_id, t0, t1, deg=90.0):
    return {"id": event_id, "kind": "yaw_turn", "t_start": t0, "t_end": t1, "yaw_delta_deg": deg, "direction": "right" if deg > 0 else "left", "cluster": "c1"}


class StripPlanningTest(unittest.TestCase):
    def test_short_event_gets_one_centred_dense_strip(self):
        strips, skipped = doorway_clips.plan_strips([turn(1, 20.0, 21.0)], duration=60.0)
        self.assertEqual(skipped, [])
        self.assertEqual(len(strips), 1)
        times = strips[0]["frame_times"]
        self.assertEqual(len(times), 6)
        np.testing.assert_allclose(np.diff(times), 0.5)  # 2 fps
        self.assertAlmostEqual((times[0] + times[-1]) / 2, 20.5, places=2)
        self.assertEqual(strips[0]["file"], "strip_01_t019.2s_yaw_turn_e1.jpg")
        self.assertEqual(strips[0]["strip_id"], "s01")

    def test_long_tracking_gap_is_covered_end_to_end(self):
        strips, _ = doorway_clips.plan_strips([boundary(4, 28.3, 35.0, frames=9)], duration=180.0)
        self.assertEqual(len(strips), 3)
        self.assertLessEqual(strips[0]["t_start"], 28.3)
        self.assertGreaterEqual(strips[-1]["t_end"], 35.0)
        for a, b in zip(strips, strips[1:]):
            self.assertLessEqual(b["t_start"] - a["t_end"], 0.75)  # no blind stretch between consecutive strips
        covered = sorted(t for s in strips for t in s["frame_times"])
        self.assertLessEqual(max(np.diff(covered)), 0.75)

    def test_a_long_turn_still_gets_a_single_strip(self):
        strips, _ = doorway_clips.plan_strips([turn(1, 10.0, 13.4)], duration=60.0)
        self.assertEqual(len(strips), 1)

    def test_tracking_breaks_win_the_budget_and_sharper_turns_come_next(self):
        events = [turn(1, 5, 6, 50), turn(2, 15, 16, 140), boundary(3, 30, 31), turn(4, 45, 46, 70)]
        strips, skipped = doorway_clips.plan_strips(events, duration=60.0, max_strips=2)
        self.assertEqual(sorted(i for s in strips for i in s["event_ids"]), [2, 3])
        self.assertEqual(skipped, [1, 4])

    def test_overlapping_events_share_a_strip(self):
        strips, skipped = doorway_clips.plan_strips([boundary(7, 40.0, 41.0), turn(8, 40.2, 41.2)], duration=60.0)
        self.assertEqual(len(strips), 1)
        self.assertEqual(sorted(strips[0]["event_ids"]), [7, 8])
        self.assertIn("submodel_boundary_e7-8", strips[0]["file"])
        self.assertEqual(skipped, [])

    def test_strips_are_clamped_inside_the_video(self):
        strips, _ = doorway_clips.plan_strips([turn(1, 0.0, 0.4), turn(2, 59.5, 60.0)], duration=60.0)
        self.assertEqual(strips[0]["t_start"], 0.0)
        self.assertLess(strips[1]["frame_times"][-1], 60.0)

    def test_events_without_timestamps_are_ignored(self):
        strips, skipped = doorway_clips.plan_strips([{"id": 1, "kind": "yaw_turn", "t_start": None, "t_end": None}], duration=60.0)
        self.assertEqual((strips, skipped), ([], []))


class VisualFallbackTest(unittest.TestCase):
    def test_sharpness_ranks_crisp_over_blurred(self):
        rng = np.random.default_rng(0)
        crisp = (rng.random((120, 90)) > 0.5).astype(np.float32) * 255
        blurred = (crisp[:-1, :-1] + crisp[1:, :-1] + crisp[:-1, 1:] + crisp[1:, 1:]) / 4
        self.assertGreater(doorway_clips.sharpness(crisp), 3 * doorway_clips.sharpness(blurred))
        self.assertEqual(doorway_clips.sharpness(np.full((50, 50), 128.0)), 0.0)

    def test_change_point_between_two_scenes(self):
        rng = np.random.default_rng(1)
        scene_a, scene_b = rng.normal(size=144), rng.normal(size=144)
        times = (np.arange(160) + 0.5) / 8.0
        thumbs = np.array([(scene_a if t < 10 else scene_b) + rng.normal(scale=0.05, size=144) for t in times])
        events = doorway_clips.detect_change_points(times, thumbs)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["kind"], "visual_change")
        self.assertAlmostEqual((events[0]["t_start"] + events[0]["t_end"]) / 2, 10.0, delta=0.3)

    def test_static_video_has_no_change_points(self):
        rng = np.random.default_rng(2)
        scene = rng.normal(size=144)
        times = (np.arange(160) + 0.5) / 8.0
        thumbs = np.array([scene + rng.normal(scale=0.05, size=144) for _ in times])
        self.assertEqual(doorway_clips.detect_change_points(times, thumbs), [])

    def test_pan_turn_from_cumulative_pan(self):
        pan = np.concatenate([np.zeros(40), np.linspace(0, 1.5, 12), np.full(40, 1.5), np.linspace(1.5, 0.2, 10), np.full(30, 0.2)])
        turns = doorway_clips.detect_pan_turns(pan, sample_fps=8.0)
        self.assertEqual([t["direction"] for t in turns], ["right", "left"])
        self.assertAlmostEqual(turns[0]["pan_widths"], 1.5, delta=0.15)
        self.assertAlmostEqual(turns[0]["t_start"], 40 / 8.0, delta=0.3)
        self.assertEqual(doorway_clips.detect_pan_turns(np.linspace(0, 0.6, 100), sample_fps=8.0), [])  # slow drift

    def test_phase_correlation_measures_a_known_shift(self):
        rng = np.random.default_rng(3)
        scene = rng.random((60, 200))
        window = np.outer(np.hanning(60), np.hanning(80))
        for shift in (-9, 0, 5, 17):
            dx = doorway_clips._pan_shift(scene[:, 60:140], scene[:, 60 + shift : 140 + shift], window)
            self.assertEqual(dx, shift)  # camera turning right moves the picture left: positive pan


@unittest.skipUnless(doorway_clips.have_ffmpeg(), "ffmpeg/ffprobe not installed")
class VideoIntegrationTest(unittest.TestCase):
    """End to end on a generated clip: a textured wall, a fast pan at 4 s, then a different wall."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        root = Path(cls.tmp.name)
        cls.media = root / "media"
        cls.media.mkdir()
        rng = np.random.default_rng(5)
        world = np.kron(rng.integers(0, 255, size=(24, 120), dtype=np.uint8), np.ones((10, 10), dtype=np.uint8))  # 240 x 1200 panorama
        frames = root / "frames"
        frames.mkdir()
        for k in range(100):  # 10 s at 10 fps, portrait 160 x 240 window sliding over the panorama
            t = k / 10
            x = 100 if t < 4 else (100 + int((t - 4) * 300) if t < 6 else 700)  # a 2 s pan of 3.75 frame widths
            Image.fromarray(world[:, x : x + 160]).save(frames / f"{k:03d}.png")
        cls.video = cls.media / "walk.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-framerate", "10", "-i", str(frames / "%03d.png"), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-g", "5", str(cls.video)], check=True)
        photo = Image.fromarray(world[:, :300]).convert("RGB")
        exif = Image.Exif()
        exif[0x010F], exif[0x0110], exif[0x0132] = "TestCam", "Model 7", "2026:08:24 08:25:00"
        photo.save(cls.media / "Phòng khách.jpg", exif=exif)
        (cls.media / "notes.txt").write_text("not media")
        cls.root = root

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_probe_and_media_inventory(self):
        media = doorway_clips.find_media(self.media)
        self.assertEqual([p.name for p in media["videos"]], ["walk.mp4"])
        self.assertEqual([p.name for p in media["photos"]], ["Phòng khách.jpg"])
        info = doorway_clips.probe_video(self.video)
        self.assertEqual((info["width"], info["height"]), (160, 240))
        self.assertAlmostEqual(info["duration_sec"], 10.0, delta=0.2)
        photo = doorway_clips.catalog_photos(media["photos"])[0]
        self.assertEqual((photo["width"], photo["height"], photo["orientation"]), (300, 240, "landscape"))
        self.assertEqual((photo["camera"], photo["exif_datetime"]), ("TestCam Model 7", "2026:08:24 08:25:00"))
        self.assertGreater(photo["sharpness"], 0)

    def test_unreadable_photo_is_reported_not_fatal(self):
        bad = self.root / "broken.jpg"
        bad.write_bytes(b"not a jpeg")
        entry = doorway_clips.catalog_photos([bad])[0]
        self.assertIn("error", entry)
        self.assertEqual(entry["file"], "broken.jpg")

    def test_visual_fallback_catches_the_pan_and_cuts_a_strip(self):
        out = self.root / "visual"
        result = doorway_clips.extract_evidence(self.video, out)
        self.assertEqual(result["event_source"], "visual_fallback")
        pans = [e for e in result["events"] if e["kind"] == "visual_pan_turn"]
        self.assertEqual(len(pans), 1, pans)
        self.assertEqual(pans[0]["direction"], "right")
        self.assertGreater(pans[0]["pan_widths"], 2.0)  # true pan is 3.75 widths; phase correlation under-reads
        self.assertLessEqual(pans[0]["t_start"], 4.4)
        self.assertGreaterEqual(pans[0]["t_end"], 5.6)
        strip = next(s for s in result["doorway_strips"] if pans[0]["id"] in s["event_ids"])
        self.assertLessEqual(strip["frame_times"][0], 4.0)
        self.assertGreaterEqual(strip["frame_times"][-1], 6.0)
        with Image.open(strip["path"]) as im:
            self.assertEqual(im.height, 46 + 640 + 10)
            self.assertGreater(im.width, 6 * 400)  # six 426-px-wide tiles
            # The first tile shows the wall before the pan, the last the wall after: they differ.
            first = np.asarray(im.crop((4, 80, 430, 680)).convert("L"), dtype=float)
            last = np.asarray(im.crop((im.width - 430, 80, im.width - 4, 680)).convert("L"), dtype=float)
            self.assertGreater(np.abs(first - last).mean(), 40)
        self.assertTrue(result["hero_frames"])
        for hero in result["hero_frames"]:
            with Image.open(hero["path"]) as im:
                self.assertEqual(im.size, (160, 240))  # full resolution, not the analysis size

    def test_extract_frame_past_the_end_is_none(self):
        self.assertIsNone(doorway_clips.extract_frame(self.video, 99.0))
        frame = doorway_clips.extract_frame(self.video, 2.0, height=120)
        self.assertEqual(frame.size, (80, 120))

    def test_orchestrator_end_to_end_offline(self):
        sparse = self.root / "sparse"
        path = walk_path()
        build_model(sparse / "0", path[:8], first_frame=1, seed=1)
        build_model(sparse / "1", path[8:], first_frame=10, seed=2)  # frame 9 lost at the boundary
        cache = self.root / "cache"
        cache.mkdir()
        gis_exterior.cache_file(cache, LAT0, LNG0, 250).write_text(json.dumps(courtyard_fixture()))
        out = self.root / "work"
        logs = []
        # frame_fps 3.2 puts the 31 frames inside the 10 s clip.
        evidence = extract.run(self.media, out, sparse, LAT0, LNG0, 16, 0.0, frame_fps=3.2, offline=True, cache_dir=cache, log=logs.append)

        self.assertEqual(len(logs), 4)
        on_disk = json.loads((out / "spatial_evidence.json").read_text())
        self.assertEqual(on_disk["schema"], "mirasa.spatial_evidence/1")
        self.assertEqual(on_disk["media"]["primary_video"], "walk.mp4")
        self.assertEqual(on_disk["media"]["photos"][0]["file"], "Phòng khách.jpg")
        self.assertEqual(len(on_disk["colmap"]["clusters"]), 2)
        self.assertEqual(on_disk["transitions"]["event_source"], "colmap")
        boundary_event = next(e for e in on_disk["transitions"]["events"] if e["kind"] == "submodel_boundary")
        strips = on_disk["transitions"]["doorway_strips"]
        self.assertTrue(any(boundary_event["id"] in s["event_ids"] for s in strips))
        for s in strips:
            self.assertTrue((out / "doorway_strips" / s["file"]).exists())
        self.assertEqual(len(list((out / "doorway_strips").glob("*.jpg"))), len(strips))
        self.assertTrue((out / "colmap_evidence.png").exists())
        self.assertEqual(on_disk["exterior"]["source"]["status"], "cache")
        self.assertAlmostEqual(on_disk["exterior"]["view_corridor"]["clear_center_half_angle_deg"], 26.5, delta=0.51)
        self.assertTrue(any("arbitrary" in text for text in on_disk["limitations"]))
        self.assertTrue(any("not inside any mapped building" in text for text in on_disk["limitations"]))

        prompt = (out / "vlm_blueprint_prompt.md").read_text(encoding="utf-8")
        self.assertIn('"schema": "mirasa.blueprint/1"', prompt)
        for s in strips:
            self.assertIn(s["file"], prompt)
        for needle in ("Check the building plan first", "West Wing", "Phòng khách.jpg", "python pipeline/blueprint.py", "open_questions", "Known limits"):
            self.assertIn(needle, prompt)

        # A second run replaces the strips rather than piling stale ones beside them.
        extract.run(self.media, out, None, log=lambda *_: None)
        again = json.loads((out / "spatial_evidence.json").read_text())
        self.assertIsNone(again["colmap"])
        self.assertIsNone(again["exterior"])
        self.assertEqual(again["transitions"]["event_source"], "visual_fallback")
        self.assertEqual(len(list((out / "doorway_strips").glob("*.jpg"))), len(again["transitions"]["doorway_strips"]))
        self.assertIn("exterior is unverified", (out / "vlm_blueprint_prompt.md").read_text(encoding="utf-8").lower())


class PromptTest(unittest.TestCase):
    def test_prompt_without_video_or_gis_says_so(self):
        with tempfile.TemporaryDirectory() as tmp:
            media, out = Path(tmp) / "m", Path(tmp) / "o"
            media.mkdir()
            Image.new("RGB", (64, 48), (120, 90, 60)).save(media / "room.png")
            evidence = extract.run(media, out, log=lambda *_: None)
            prompt = (out / "vlm_blueprint_prompt.md").read_text(encoding="utf-8")
        self.assertEqual(evidence["transitions"]["doorway_strips"], [])
        self.assertEqual(evidence["media"]["photos"][0]["megapixels"], 0.0)
        self.assertIn("balcony heading unknown", prompt)
        self.assertEqual(evidence["intake"]["step"], "collect_location")
        self.assertIn("None were cut", prompt)
        self.assertIn("No walkthrough video", prompt)
        self.assertIn("No site coordinates were supplied", prompt)

    def test_schema_contract_in_the_prompt_is_a_valid_blueprint_shape(self):
        # Every opening kind the prompt offers is one the renderer knows how to draw.
        for kind in ("door", "arch", "window", "sliding_balcony", "balcony_rail", "louver"):
            self.assertIn(kind, extract.SCHEMA_CONTRACT)
            bp = l_shaped_blueprint()
            if kind in ("window", "balcony_rail", "louver"):
                bp["openings"][2]["kind"] = kind
            else:
                bp["openings"][1]["kind"] = kind
            blueprint.validate_blueprint(bp)
            blueprint.render_blueprint_svg(bp)
        self.assertIn("0.00001 m", extract.GEOMETRY)
        bp = l_shaped_blueprint()
        bp["rooms"][2]["min"] = [3.96, 0]
        with self.assertRaises(ValueError):
            blueprint.validate_blueprint(bp)
        bp["rooms"][2]["min"] = [3.9, 0]
        with self.assertRaises(ValueError):
            blueprint.validate_blueprint(bp)


if __name__ == "__main__":
    unittest.main(verbosity=2)
