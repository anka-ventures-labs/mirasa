#!/usr/bin/env python3
"""COLMAP sparse models -> gravity-levelled top-down floorplan evidence.

Stage 1 of the Mirasa blueprint pipeline. Reads COLMAP binary sparse models
(`cameras.bin`, `images.bin`, `points3D.bin`, one model or `sparse/0..N`)
without needing the COLMAP CLI, levels each sub-model to Y-up from the camera
poses, projects wall-height points and the camera trajectory onto the XZ
plane, and reports where the camera turned sharply or where tracking broke
between sub-models. Those are the moments a low-FPS frame strip misses.

Every sub-model has its own arbitrary origin, rotation and scale, so measured
quantities are ratios and angles, never metres. A sub-model whose cameras only
panned on the spot has no usable depth, and is reported as `rotation_only`
with its footprint withheld rather than guessed.

CLI:
    python pipeline/colmap_plan.py <sparse_dir> --out <dir> [--frame-fps 1.5]
"""
from __future__ import annotations

import argparse
import json
import math
import re
import struct
import sys
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parent))
from blueprint import _load_font  # noqa: E402

EVIDENCE_SCHEMA = "mirasa.colmap_evidence/1"

# COLMAP camera model id -> (name, number of parameters). src/colmap/sensor/models.h
CAMERA_MODELS = {
    0: ("SIMPLE_PINHOLE", 3),
    1: ("PINHOLE", 4),
    2: ("SIMPLE_RADIAL", 4),
    3: ("RADIAL", 5),
    4: ("OPENCV", 8),
    5: ("OPENCV_FISHEYE", 8),
    6: ("FULL_OPENCV", 12),
    7: ("FOV", 5),
    8: ("SIMPLE_RADIAL_FISHEYE", 4),
    9: ("RADIAL_FISHEYE", 5),
    10: ("THIN_PRISM_FISHEYE", 12),
    11: ("RAD_TAN_THIN_PRISM_FISHEYE", 16),
}
_MODEL_IDS = {name: mid for mid, (name, _) in CAMERA_MODELS.items()}
_INVALID_POINT3D = 2**64 - 1
_POINT2D = np.dtype([("x", "<f8"), ("y", "<f8"), ("point3D_id", "<u8")])
_TRACK = np.dtype([("image_id", "<u4"), ("point2D_idx", "<u4")])

# A turn counts once the heading changes this much inside the window.
TURN_MIN_DEG = 45.0
TURN_WINDOW_SEC = 4.0
# Points triangulated from rays closer than this are depth noise.
MIN_TRIANGULATION_DEG = 2.0
MAX_REPROJECTION_PX = 2.0
# Share of the floor-to-ceiling span kept as "wall" evidence.
WALL_BAND = (0.15, 0.90)


# --------------------------------------------------------------------------
# Binary parsing
# --------------------------------------------------------------------------
@dataclass
class SparseModel:
    name: str
    cameras: dict
    image_ids: np.ndarray
    names: list
    qvecs: np.ndarray
    tvecs: np.ndarray
    camera_ids: np.ndarray
    num_points2d: np.ndarray
    num_triangulated: np.ndarray
    point_ids: np.ndarray
    xyz: np.ndarray
    rgb: np.ndarray
    errors: np.ndarray
    tracks: list = field(default_factory=list)
    path: Path | None = None

    @property
    def frame_indices(self) -> np.ndarray:
        return np.array([frame_index_from_name(n, int(i)) for n, i in zip(self.names, self.image_ids)])


def frame_index_from_name(name: str, fallback: int = 0) -> int:
    """`f_0143.jpg` -> 143. Falls back to the COLMAP image id."""
    groups = re.findall(r"\d+", Path(name).stem)
    return int(groups[-1]) if groups else fallback


def read_cameras_bin(path: Path) -> dict:
    buf = Path(path).read_bytes()
    (count,) = struct.unpack_from("<Q", buf, 0)
    off, cameras = 8, {}
    for _ in range(count):
        cam_id, model_id, width, height = struct.unpack_from("<IiQQ", buf, off)
        off += 24
        if model_id not in CAMERA_MODELS:
            raise ValueError(f"{path}: unknown COLMAP camera model id {model_id}")
        model, n_params = CAMERA_MODELS[model_id]
        params = struct.unpack_from(f"<{n_params}d", buf, off)
        off += 8 * n_params
        cameras[cam_id] = {"model": model, "width": width, "height": height, "params": list(params)}
    if off != len(buf):
        raise ValueError(f"{path}: {len(buf) - off} trailing bytes after {count} cameras")
    return cameras


def read_images_bin(path: Path) -> dict:
    buf = Path(path).read_bytes()
    (count,) = struct.unpack_from("<Q", buf, 0)
    off = 8
    ids, names, qvecs, tvecs, cam_ids, n2d, n3d = [], [], [], [], [], [], []
    for _ in range(count):
        image_id, qw, qx, qy, qz, tx, ty, tz, cam_id = struct.unpack_from("<I7dI", buf, off)
        off += 64
        end = buf.index(b"\x00", off)
        name = buf[off:end].decode("utf-8", "replace")
        off = end + 1
        (n_points,) = struct.unpack_from("<Q", buf, off)
        off += 8
        pts = np.frombuffer(buf, dtype=_POINT2D, count=n_points, offset=off)
        off += _POINT2D.itemsize * n_points
        ids.append(image_id)
        names.append(name)
        qvecs.append((qw, qx, qy, qz))
        tvecs.append((tx, ty, tz))
        cam_ids.append(cam_id)
        n2d.append(n_points)
        n3d.append(int((pts["point3D_id"] != _INVALID_POINT3D).sum()))
    if off != len(buf):
        raise ValueError(f"{path}: {len(buf) - off} trailing bytes after {count} images")
    return {
        "image_ids": np.array(ids, dtype=np.int64),
        "names": names,
        "qvecs": np.array(qvecs, dtype=float).reshape(-1, 4),
        "tvecs": np.array(tvecs, dtype=float).reshape(-1, 3),
        "camera_ids": np.array(cam_ids, dtype=np.int64),
        "num_points2d": np.array(n2d, dtype=np.int64),
        "num_triangulated": np.array(n3d, dtype=np.int64),
    }


def read_points3d_bin(path: Path) -> dict:
    buf = Path(path).read_bytes()
    (count,) = struct.unpack_from("<Q", buf, 0)
    off = 8
    ids = np.zeros(count, dtype=np.uint64)
    xyz = np.zeros((count, 3))
    rgb = np.zeros((count, 3), dtype=np.uint8)
    errors = np.zeros(count)
    tracks = []
    for i in range(count):
        pid, x, y, z, r, g, b, err, track_len = struct.unpack_from("<Q3d3BdQ", buf, off)
        off += 51
        track = np.frombuffer(buf, dtype=_TRACK, count=track_len, offset=off)
        off += _TRACK.itemsize * track_len
        ids[i], xyz[i], rgb[i], errors[i] = pid, (x, y, z), (r, g, b), err
        tracks.append(track["image_id"].astype(np.int64))
    if off != len(buf):
        raise ValueError(f"{path}: {len(buf) - off} trailing bytes after {count} points")
    return {"point_ids": ids, "xyz": xyz, "rgb": rgb, "errors": errors, "tracks": tracks}


def read_model(model_dir: Path, name: str | None = None) -> SparseModel:
    model_dir = Path(model_dir)
    cameras = read_cameras_bin(model_dir / "cameras.bin")
    images = read_images_bin(model_dir / "images.bin")
    points = read_points3d_bin(model_dir / "points3D.bin")
    order = np.argsort(
        [frame_index_from_name(n, int(i)) for n, i in zip(images["names"], images["image_ids"])], kind="stable"
    )
    return SparseModel(
        name=name or model_dir.name,
        cameras=cameras,
        image_ids=images["image_ids"][order],
        names=[images["names"][i] for i in order],
        qvecs=images["qvecs"][order],
        tvecs=images["tvecs"][order],
        camera_ids=images["camera_ids"][order],
        num_points2d=images["num_points2d"][order],
        num_triangulated=images["num_triangulated"][order],
        path=model_dir,
        **points,
    )


def find_submodels(sparse_dir: Path) -> list[Path]:
    """A model directory itself, or its `0..N` sub-model directories in numeric order."""
    sparse_dir = Path(sparse_dir)
    if (sparse_dir / "images.bin").exists():
        return [sparse_dir]
    subs = [d for d in sparse_dir.iterdir() if d.is_dir() and (d / "images.bin").exists()]
    return sorted(subs, key=lambda d: (not d.name.isdigit(), int(d.name) if d.name.isdigit() else 0, d.name))


def write_model(model_dir: Path, cameras: dict, images: list[dict], points: list[dict]) -> None:
    """Write a minimal COLMAP binary model. Used for fixtures and round-trip tests.

    images: {image_id, qvec, tvec, camera_id, name, points2d: [(x, y, point3D_id|-1)]}
    points: {point3D_id, xyz, rgb, error, track: [(image_id, point2D_idx)]}
    """
    model_dir = Path(model_dir)
    model_dir.mkdir(parents=True, exist_ok=True)
    out = bytearray(struct.pack("<Q", len(cameras)))
    for cam_id, cam in cameras.items():
        out += struct.pack("<IiQQ", cam_id, _MODEL_IDS[cam["model"]], cam["width"], cam["height"])
        out += struct.pack(f"<{len(cam['params'])}d", *cam["params"])
    (model_dir / "cameras.bin").write_bytes(bytes(out))

    out = bytearray(struct.pack("<Q", len(images)))
    for im in images:
        out += struct.pack("<I7dI", im["image_id"], *im["qvec"], *im["tvec"], im["camera_id"])
        out += im["name"].encode("utf-8") + b"\x00"
        pts = im.get("points2d", [])
        out += struct.pack("<Q", len(pts))
        for x, y, pid in pts:
            out += struct.pack("<ddQ", x, y, _INVALID_POINT3D if pid < 0 else pid)
    (model_dir / "images.bin").write_bytes(bytes(out))

    out = bytearray(struct.pack("<Q", len(points)))
    for pt in points:
        track = pt.get("track", [])
        out += struct.pack("<Q3d3BdQ", pt["point3D_id"], *pt["xyz"], *pt.get("rgb", (200, 200, 200)), pt.get("error", 0.5), len(track))
        for image_id, idx in track:
            out += struct.pack("<II", image_id, idx)
    (model_dir / "points3D.bin").write_bytes(bytes(out))


# --------------------------------------------------------------------------
# Geometry
# --------------------------------------------------------------------------
def qvec_to_rotmat(qvecs: np.ndarray) -> np.ndarray:
    """COLMAP (w, x, y, z) quaternions -> (N, 3, 3) cam_from_world rotations."""
    q = np.atleast_2d(np.asarray(qvecs, dtype=float))
    q = q / np.linalg.norm(q, axis=1, keepdims=True)
    w, x, y, z = q[:, 0], q[:, 1], q[:, 2], q[:, 3]
    rot = np.empty((len(q), 3, 3))
    rot[:, 0, 0] = 1 - 2 * (y * y + z * z)
    rot[:, 0, 1] = 2 * (x * y - w * z)
    rot[:, 0, 2] = 2 * (x * z + w * y)
    rot[:, 1, 0] = 2 * (x * y + w * z)
    rot[:, 1, 1] = 1 - 2 * (x * x + z * z)
    rot[:, 1, 2] = 2 * (y * z - w * x)
    rot[:, 2, 0] = 2 * (x * z - w * y)
    rot[:, 2, 1] = 2 * (y * z + w * x)
    rot[:, 2, 2] = 1 - 2 * (x * x + y * y)
    return rot


def rotmat_to_qvec(rot: np.ndarray) -> tuple:
    m = np.asarray(rot, dtype=float)
    trace = m[0, 0] + m[1, 1] + m[2, 2]
    if trace > 0:
        s = 2 * math.sqrt(trace + 1)
        q = (0.25 * s, (m[2, 1] - m[1, 2]) / s, (m[0, 2] - m[2, 0]) / s, (m[1, 0] - m[0, 1]) / s)
    elif m[0, 0] > m[1, 1] and m[0, 0] > m[2, 2]:
        s = 2 * math.sqrt(1 + m[0, 0] - m[1, 1] - m[2, 2])
        q = ((m[2, 1] - m[1, 2]) / s, 0.25 * s, (m[0, 1] + m[1, 0]) / s, (m[0, 2] + m[2, 0]) / s)
    elif m[1, 1] > m[2, 2]:
        s = 2 * math.sqrt(1 + m[1, 1] - m[0, 0] - m[2, 2])
        q = ((m[0, 2] - m[2, 0]) / s, (m[0, 1] + m[1, 0]) / s, 0.25 * s, (m[1, 2] + m[2, 1]) / s)
    else:
        s = 2 * math.sqrt(1 + m[2, 2] - m[0, 0] - m[1, 1])
        q = ((m[1, 0] - m[0, 1]) / s, (m[0, 2] + m[2, 0]) / s, (m[1, 2] + m[2, 1]) / s, 0.25 * s)
    return q


def camera_centers(rotations: np.ndarray, tvecs: np.ndarray) -> np.ndarray:
    return -np.einsum("nji,nj->ni", rotations, tvecs)


def rotation_aligning(src: np.ndarray, dst: np.ndarray) -> np.ndarray:
    """Smallest rotation R with R @ src == dst (unit vectors)."""
    a = np.asarray(src, dtype=float) / np.linalg.norm(src)
    b = np.asarray(dst, dtype=float) / np.linalg.norm(dst)
    cos = float(a @ b)
    if cos < -1 + 1e-9:
        axis = np.cross(a, [1.0, 0.0, 0.0])
        if np.linalg.norm(axis) < 1e-6:
            axis = np.cross(a, [0.0, 0.0, 1.0])
        axis /= np.linalg.norm(axis)
        return 2 * np.outer(axis, axis) - np.eye(3)
    v = np.cross(a, b)
    k = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3) + k + k @ k / (1 + cos)


def estimate_gravity(rotations: np.ndarray) -> dict:
    """World-space up axis from camera poses.

    A hand-held camera pitches freely but rarely rolls, so its right axis stays
    horizontal whatever the pitch. Up is therefore the direction most
    perpendicular to every camera's right axis: the smallest principal axis of
    the right vectors, re-fitted after dropping rolled outliers. Averaging the
    up vectors (`-R^T [0,1,0]`) instead bakes the operator's downward tilt into
    the answer; that average is used only to pick the sign, and as the fallback
    when the camera never yawed enough to span a plane.
    """
    rot = np.asarray(rotations, dtype=float)
    ups = -rot[:, 1, :]
    rights = rot[:, 0, :]
    seed = np.median(ups, axis=0)
    seed /= np.linalg.norm(seed)

    keep = np.ones(len(rot), dtype=bool)
    up, method, evals = seed, "median_up", np.zeros(3)
    for _ in range(6):
        if keep.sum() < 3:
            break
        evals, evecs = np.linalg.eigh(rights[keep].T @ rights[keep])
        if evals[1] < 0.02 * evals[2]:  # right vectors nearly collinear: no yaw span
            up, method = seed, "median_up"
            break
        cand = evecs[:, 0] * (1.0 if evecs[:, 0] @ seed >= 0 else -1.0)
        up, method = cand, "right_axis_svd"
        resid = np.abs(rights @ up)
        mad = np.median(np.abs(resid - np.median(resid)))
        new_keep = resid <= max(np.median(resid) + 3 * 1.4826 * mad, math.sin(math.radians(3.0)))
        if (new_keep == keep).all():
            break
        keep = new_keep

    tilt = np.degrees(np.arccos(np.clip(ups @ up, -1, 1)))
    pitch = np.degrees(np.arcsin(np.clip(rot[:, 2, :] @ up, -1, 1)))
    roll = np.degrees(np.arcsin(np.clip(rights @ up, -1, 1)))
    return {
        "up": up,
        "method": method,
        "inliers": int(keep.sum()),
        "gravity_tilt_deg": float(np.median(tilt)),
        "median_pitch_deg": float(np.median(pitch)),
        "roll_rms_deg": float(np.sqrt(np.mean(roll[keep] ** 2))) if keep.any() else 0.0,
        "model_up_offset_deg": float(np.degrees(np.arccos(np.clip(up @ np.array([0.0, -1.0, 0.0]), -1, 1)))),
        "mean_up_disagreement_deg": float(np.degrees(np.arccos(np.clip(up @ seed, -1, 1)))),
    }


def manhattan_angle(xz: np.ndarray, bins: int = 56) -> tuple[float, float]:
    """Dominant wall direction of top-down points, in degrees within (-45, 45].

    Walls seen from above are lines. Rotating the cloud until those lines are
    axis-aligned makes the X and Z histograms as peaky as possible, so the
    angle maximising the sum of squared bin counts is the wall axis. Returns
    (angle, confidence); rotate by `rotate_xz(xz, -angle)` to align.
    """
    pts = np.asarray(xz, dtype=float)
    if len(pts) < 8:
        return 0.0, 0.0
    pts = pts - np.median(pts, axis=0)
    radius = float(np.percentile(np.linalg.norm(pts, axis=1), 97)) or 1.0
    x, z = pts[:, 0], pts[:, 1]

    def score(theta_deg: float, nb: int) -> float:
        rad = math.radians(-theta_deg)
        c, s = math.cos(rad), math.sin(rad)
        inv = nb / (2.0 * radius)
        total = 0.0
        for v in (x * c - z * s, x * s + z * c):
            valid = (v >= -radius) & (v <= radius)
            idx = np.minimum(((v[valid] + radius) * inv).astype(np.int64), nb - 1)
            h = np.bincount(idx, minlength=nb).astype(float)
            total += float((h * h).sum())
        return total

    coarse = np.arange(0.0, 90.0, 1.0)
    scores = np.array([score(t, bins) for t in coarse])
    best = float(coarse[int(scores.argmax())])
    # Finer bins for the second pass, and the middle of the winning plateau:
    # every angle that keeps a wall inside one bin scores the same.
    fine = np.arange(best - 1.0, best + 1.01, 0.1)
    fine_scores = np.array([score(t, 4 * bins) for t in fine])
    best = float(fine[fine_scores >= fine_scores.max() * (1 - 1e-9)].mean()) % 90.0
    if best > 45.0:
        best -= 90.0
    base = float(np.median(scores))
    confidence = (float(scores.max()) - base) / base if base > 0 else 0.0
    return round(best, 2), round(confidence, 3)


def rotate_xz(xz: np.ndarray, angle_deg: float) -> np.ndarray:
    """Rotate top-down points by `angle_deg`, positive from +X toward +Z."""
    c, s = math.cos(math.radians(angle_deg)), math.sin(math.radians(angle_deg))
    pts = np.asarray(xz, dtype=float)
    return np.stack([pts[:, 0] * c - pts[:, 1] * s, pts[:, 0] * s + pts[:, 1] * c], axis=1)


def heading_deg(forward_xz: np.ndarray) -> np.ndarray:
    """Top-down heading: 0 looks along -Z, positive turns right (toward +X)."""
    f = np.asarray(forward_xz, dtype=float)
    return np.degrees(np.arctan2(f[:, 0], -f[:, 1]))


def frame_time(frame: float, fps: float | None) -> float | None:
    """ffmpeg's `fps` filter emits output frame n from the source near (n - 0.5) / fps."""
    return None if not fps else round(max(0.0, (float(frame) - 0.5) / fps), 2)


def contiguous_runs(frames) -> list[list[int]]:
    runs: list[list[int]] = []
    for f in sorted(int(v) for v in frames):
        if runs and f == runs[-1][1] + 1:
            runs[-1][1] = f
        elif not runs or f > runs[-1][1]:
            runs.append([f, f])
    return runs


def detect_yaw_turns(
    frames: np.ndarray,
    yaw_deg: np.ndarray,
    fps: float | None,
    min_deg: float = TURN_MIN_DEG,
    window_sec: float = TURN_WINDOW_SEC,
    idle_deg_per_sec: float = 4.0,
) -> list[dict]:
    """Sharp heading changes: at least `min_deg` inside `window_sec`.

    The heading series is first cut into swings, each a stretch of rotation in
    one direction that ends at a reversal or a pause. A swing is a turn when
    some window of it covers `min_deg`; a swing longer than the window is
    reported as its sharpest window. Splitting on pauses keeps two turns made
    one after the other apart, and reporting whole swings keeps a turn from
    being cut down to its steepest slice.

    Works on frame indices when no fps is known (1.5 fps assumed).
    """
    frames = np.asarray(frames, dtype=float)
    n = len(frames)
    if n < 2:
        return []
    yaw = np.degrees(np.unwrap(np.radians(np.asarray(yaw_deg, dtype=float))))
    rate = fps or 1.5
    span = window_sec * rate
    per_frame = np.diff(yaw) / np.maximum(np.diff(frames), 1.0)
    sign = np.where(np.abs(per_frame) < idle_deg_per_sec / rate, 0, np.sign(per_frame)).astype(int)

    swings = []  # (first index, last index) into frames
    k = 0
    while k < n - 1:
        if sign[k] == 0:
            k += 1
            continue
        start = end = k
        while end + 1 < n - 1:
            if sign[end + 1] == sign[start]:
                end += 1
            elif sign[end + 1] == 0 and end + 2 < n - 1 and sign[end + 2] == sign[start]:
                end += 2  # one slow step in the middle of a swing does not end it
            else:
                break
        swings.append((start, end + 1))
        k = end + 1

    turns = []
    for i, j in swings:
        if abs(yaw[j] - yaw[i]) < min_deg:
            continue
        best = None  # sharpest window inside the swing
        for a in range(i, j):
            for b in range(a + 1, j + 1):
                if frames[b] - frames[a] > span:
                    break
                if best is None or abs(yaw[b] - yaw[a]) > abs(yaw[best[1]] - yaw[best[0]]):
                    best = (a, b)
        if best is None or abs(yaw[best[1]] - yaw[best[0]]) < min_deg:
            continue
        a, b = (i, j) if frames[j] - frames[i] <= span else best
        delta = float(yaw[b] - yaw[a])
        turns.append(
            {
                "kind": "yaw_turn",
                "frame_start": int(frames[a]),
                "frame_end": int(frames[b]),
                "t_start": frame_time(frames[a], fps),
                "t_end": frame_time(frames[b], fps),
                "yaw_delta_deg": round(delta, 1),
                "swing_deg": round(float(yaw[j] - yaw[i]), 1),
                "direction": "right" if delta > 0 else "left",
                "deg_per_frame": round(abs(delta) / max(frames[b] - frames[a], 1.0), 1),
                "_i": a,
                "_j": b,
            }
        )
    return turns


def dense_core(points: np.ndarray, reach: float = 5.0) -> tuple[np.ndarray, float]:
    """Mask of the points forming the dense majority, and that core's median radius.

    Global SfM leaves failed poses thousands of units away and sometimes
    collapses half a sub-model onto one spot. Re-centring on the median and
    keeping what lies within `reach` median radii, repeated until stable,
    converges on the consistent core at whatever scale it lives.
    """
    pts = np.asarray(points, dtype=float)
    keep = np.ones(len(pts), dtype=bool)
    spread = 0.0
    for _ in range(12):
        offset = np.linalg.norm(pts - np.median(pts[keep], axis=0), axis=1)
        spread = float(np.median(offset[keep]))
        new_keep = offset <= max(reach * spread, 1e-12)
        if (new_keep == keep).all() or new_keep.sum() < 3:
            break
        keep = new_keep
    return keep, spread


def temporal_inliers(points: np.ndarray, keep: np.ndarray, half_window: int = 3, reach: float = 4.0) -> np.ndarray:
    """Drop poses that jump away from their neighbours in time.

    A hand-held camera moves smoothly, so each position should sit near the
    median of the few frames either side of it. One that does not is a failed
    pose, however low its reprojection error.
    """
    rows = np.where(keep)[0]
    if len(rows) < 2 * half_window + 1:
        return keep.copy()
    pts = np.asarray(points, dtype=float)[rows]
    dev = np.empty(len(rows))
    for k in range(len(rows)):
        lo, hi = max(k - half_window, 0), min(k + half_window + 1, len(rows))
        dev[k] = np.linalg.norm(pts[k] - np.median(pts[lo:hi], axis=0))
    # On a steady walk the deviation is near zero except at corners and at the
    # two ends, where it reaches a couple of steps; that much is never a jump.
    stride = float(np.median(np.linalg.norm(np.diff(pts, axis=0), axis=1)))
    out = keep.copy()
    out[rows[dev > max(reach * float(np.median(dev)), 3.0 * stride, 1e-12)]] = False
    return out


def wall_coverage(wall_xz: np.ndarray, centre: np.ndarray, sectors: int = 12) -> float:
    """Share of compass sectors around `centre` that contain wall points.

    A footprint is only measured when walls were seen on most sides; a single
    wall across the room gives a bounding box, not a room shape.
    """
    if len(wall_xz) == 0:
        return 0.0
    rel = np.asarray(wall_xz) - centre
    sector = ((np.degrees(np.arctan2(rel[:, 1], rel[:, 0])) % 360) / (360 / sectors)).astype(int) % sectors
    counts = np.bincount(sector, minlength=sectors)
    return float((counts >= max(3, 0.01 * len(wall_xz))).mean())


def detect_bottlenecks(cam_xz: np.ndarray, wall_xz: np.ndarray, frames: np.ndarray, fps: float | None, short_side: float) -> list[dict]:
    """Places where the walls close in on both sides of the walking path.

    At each camera the free width is measured across the direction of travel
    using wall points inside a thin slab. A doorway shows up as a local
    minimum far narrower than the room.
    """
    n = len(cam_xz)
    if n < 5 or len(wall_xz) < 30 or short_side <= 0:
        return []
    slab = 0.06 * short_side
    widths = np.full(n, np.nan)
    for i in range(n):
        step = cam_xz[min(i + 1, n - 1)] - cam_xz[max(i - 1, 0)]
        norm = np.linalg.norm(step)
        if norm < 0.02 * short_side:  # standing still: no travel direction
            continue
        along = step / norm
        across = np.array([-along[1], along[0]])
        rel = wall_xz - cam_xz[i]
        lateral = rel[np.abs(rel @ along) <= slab] @ across
        left, right = np.sort(lateral[lateral > 0]), np.sort(-lateral[lateral < 0])
        if len(left) >= 2 and len(right) >= 2:  # one stray point is not a door jamb
            widths[i] = left[:2].mean() + right[:2].mean()
    valid = np.isfinite(widths)
    if valid.sum() < 3:
        return []
    typical = float(np.median(widths[valid]))
    events = []
    for i in np.where(valid)[0]:
        lo, hi = max(i - 2, 0), min(i + 3, n)
        ratio = widths[i] / short_side
        if widths[i] > np.nanmin(widths[lo:hi]) or not 0.08 <= ratio <= 0.30 or widths[i] > 0.6 * typical:
            continue
        events.append(
            {
                "kind": "bottleneck",
                "frame_start": int(frames[i]),
                "frame_end": int(frames[i]),
                "t_start": frame_time(frames[i], fps),
                "t_end": frame_time(frames[i], fps),
                "width_ratio": round(float(ratio), 3),
                "confidence": "low",
                "_i": int(i),
                "_j": int(i),
            }
        )
    events.sort(key=lambda e: e["width_ratio"])
    return sorted(events[:3], key=lambda e: e["frame_start"])


# --------------------------------------------------------------------------
# Per-cluster analysis
# --------------------------------------------------------------------------
def _triangulation(model: SparseModel, centers: np.ndarray, pose_ok: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Per point: widest angle between observing rays, and distance to the nearest observer."""
    row = {int(i): k for k, i in enumerate(model.image_ids) if pose_ok[k]}
    angles = np.zeros(len(model.xyz))
    depth = np.full(len(model.xyz), np.inf)
    for p, track in enumerate(model.tracks):
        rows = [row[int(i)] for i in track if int(i) in row]
        if len(rows) < 2:
            continue
        rays = centers[rows[:16]] - model.xyz[p]
        dist = np.linalg.norm(rays, axis=1)
        if (dist < 1e-12).any():
            continue
        rays = rays / dist[:, None]
        angles[p] = math.degrees(math.acos(float(np.clip((rays @ rays.T).min(), -1, 1))))
        depth[p] = float(dist.min())
    return angles, depth


def analyze_model(model: SparseModel, fps: float | None = None) -> dict:
    """Level one sub-model, project it top-down and measure what it supports."""
    rot = qvec_to_rotmat(model.qvecs)
    centers = camera_centers(rot, model.tvecs)
    frames = model.frame_indices
    n = len(frames)

    gravity = estimate_gravity(rot)
    level = rotation_aligning(gravity["up"], np.array([0.0, 1.0, 0.0]))
    cam = centers @ level.T
    pts = model.xyz @ level.T
    forward = rot[:, 2, :] @ level.T

    # Cameras thrown far from the rest are failed poses, not a longer walk.
    pose_ok, spread = dense_core(cam)
    pose_ok = temporal_inliers(cam, pose_ok)
    tri_angle, depth = _triangulation(model, centers, pose_ok)
    has_depth = np.isfinite(depth)
    depth_med = float(np.median(depth[has_depth])) if has_depth.any() else 0.0
    solid = has_depth & (tri_angle >= MIN_TRIANGULATION_DEG) & (model.errors <= MAX_REPROJECTION_PX)
    if solid.any():
        # Far points seen through windows are the city, not the room; points
        # sitting on top of a camera are triangulation debris.
        typical = float(np.median(depth[solid]))
        solid &= (depth <= 3.0 * typical) & (depth >= 0.2 * typical)
    tri_median = float(np.median(tri_angle[has_depth])) if has_depth.any() else 0.0
    parallax = spread / depth_med if depth_med > 0 else 0.0
    inlier_share = float(pose_ok.mean())

    rotation_only = int(solid.sum()) < 60 or tri_median < MIN_TRIANGULATION_DEG or parallax < 0.03

    fwd_xz = forward[:, [0, 2]]
    cam_xz = cam[:, [0, 2]]
    wall_xz = np.zeros((0, 2))
    other_xz = np.zeros((0, 2))
    manhattan, confidence, footprint = 0.0, 0.0, None
    coverage, jump_share = 0.0, 0.0
    if not rotation_only:
        height = pts[solid, 1]
        floor, ceiling = np.percentile(height, [2, 98])
        band = (pts[:, 1] >= floor + WALL_BAND[0] * (ceiling - floor)) & (pts[:, 1] <= floor + WALL_BAND[1] * (ceiling - floor))
        wall_xz = pts[solid & band][:, [0, 2]]
        other_xz = pts[solid & ~band][:, [0, 2]]
        manhattan, confidence = manhattan_angle(wall_xz)
        centre = np.median(wall_xz, axis=0) if len(wall_xz) else np.median(cam_xz[pose_ok], axis=0)
        wall_xz = rotate_xz(wall_xz - centre, -manhattan)
        other_xz = rotate_xz(other_xz - centre, -manhattan)
        cam_xz = rotate_xz(cam_xz - centre, -manhattan)
        fwd_xz = rotate_xz(fwd_xz, -manhattan)
        extent_pts = np.vstack([wall_xz, cam_xz[pose_ok]])
        lo, hi = np.percentile(extent_pts, 1, axis=0), np.percentile(extent_pts, 99, axis=0)
        size = hi - lo
        walked = np.ptp(cam_xz[pose_ok], axis=0)
        coverage = wall_coverage(wall_xz, np.median(cam_xz[pose_ok], axis=0))
        ok_rows = np.where(pose_ok)[0]
        steps = np.linalg.norm(np.diff(cam_xz[ok_rows], axis=0), axis=1) / np.maximum(np.diff(frames[ok_rows]), 1)
        jump_share = float((steps > 4.0 * max(float(np.median(steps)), 1e-12)).mean()) if len(steps) else 0.0
        footprint = {
            "bounds_min": [round(float(v), 3) for v in lo],
            "bounds_max": [round(float(v), 3) for v in hi],
            "extent_x": round(float(size[0]), 3),
            "extent_z": round(float(size[1]), 3),
            "ratio_long_over_short": round(float(size.max() / max(size.min(), 1e-9)), 2),
            "walked_extent_share": [round(float(w / max(s, 1e-9)), 2) for w, s in zip(walked, size)],
            "units": "arbitrary per-cluster COLMAP units; use ratios only",
        }

    if rotation_only:
        quality = "rotation_only"
        reason = "cameras panned on the spot or collapsed to a point: no reliable depth, footprint withheld"
    else:
        doubts = [
            text
            for failed, text in (
                (inlier_share < 0.8, f"only {inlier_share:.0%} of poses are consistent"),
                (int(solid.sum()) < 200, f"only {int(solid.sum())} well-triangulated points"),
                (tri_median < 4.0, f"median triangulation angle {tri_median:.1f} deg"),
                (coverage < 0.5, f"walls seen on only {coverage:.0%} of the compass around the path"),
                (jump_share > 0.15, f"{jump_share:.0%} of camera steps are jumps"),
            )
            if failed
        ]
        quality = "weak" if doubts else "measured"
        reason = (
            "footprint is a rough hint only: " + "; ".join(doubts)
            if doubts
            else "well-conditioned: footprint ratio and wall axes are measured"
        )
        footprint["reliable"] = not doubts
    yaw = heading_deg(fwd_xz)
    yaw_unwrapped = np.degrees(np.unwrap(np.radians(yaw)))

    events = detect_yaw_turns(frames, yaw, fps)
    if quality == "measured":
        events += detect_bottlenecks(cam_xz[pose_ok], wall_xz, frames[pose_ok], fps, float(min(footprint["extent_x"], footprint["extent_z"])))
        ok_rows = np.where(pose_ok)[0]
        for ev in events:
            if ev["kind"] == "bottleneck":
                ev["_i"] = ev["_j"] = int(ok_rows[ev["_i"]])
    for ev in events:
        mid = (ev.pop("_i") + ev.pop("_j")) // 2
        ev["_row"] = mid
        if quality != "rotation_only" and pose_ok[mid]:
            ev["position_xz"] = [round(float(v), 3) for v in cam_xz[mid]]
    events.sort(key=lambda e: e["frame_start"])

    runs = contiguous_runs(frames)
    metrics = {
        "submodel": model.name,
        "registered_frames": n,
        "frame_range": [int(frames.min()), int(frames.max())],
        "frame_runs": runs,
        "time_range_sec": [frame_time(frames.min(), fps), frame_time(frames.max(), fps)],
        "timestamps_sec": [frame_time(f, fps) for f in frames],
        "geometry_quality": quality,
        "geometry_note": reason,
        "gravity_tilt_deg": round(gravity["gravity_tilt_deg"], 1),
        "gravity": {
            "method": gravity["method"],
            "up_axis_model": [round(float(v), 4) for v in gravity["up"]],
            "median_pitch_deg": round(gravity["median_pitch_deg"], 1),
            "roll_rms_deg": round(gravity["roll_rms_deg"], 1),
            "model_up_offset_deg": round(gravity["model_up_offset_deg"], 1),
            "mean_up_disagreement_deg": round(gravity["mean_up_disagreement_deg"], 1),
        },
        "manhattan_rotation_deg": manhattan,
        "manhattan_confidence": confidence,
        "estimated_footprint_ratio": footprint["ratio_long_over_short"] if quality == "measured" else None,
        "footprint": footprint,
        "yaw_sweep_deg": round(float(np.ptp(yaw_unwrapped)), 1),
        "net_yaw_deg": round(float(yaw_unwrapped[-1] - yaw_unwrapped[0]), 1),
        "points_total": int(len(model.xyz)),
        "points_wall_band": int(len(wall_xz)),
        "mean_reprojection_px": round(float(model.errors.mean()), 3) if len(model.errors) else None,
        "median_triangulation_deg": round(tri_median, 2),
        "parallax_ratio": round(parallax, 3),
        "pose_inlier_share": round(inlier_share, 3),
        "wall_coverage_share": round(coverage, 2),
        "path_jump_share": round(jump_share, 2),
        "turn_events": events,
    }
    render = {
        "cam_xz": cam_xz,
        "fwd_xz": fwd_xz,
        "pose_ok": pose_ok,
        "wall_xz": wall_xz,
        "other_xz": other_xz,
        "frames": frames,
        "yaw": yaw_unwrapped,
    }
    return {"metrics": metrics, "render": render}


def infer_frame_fps(sparse_dir: Path, video_duration: float | None, max_frame: int, total_frames: int | None = None) -> tuple[float | None, int | None, str]:
    """Extraction rate of the frames COLMAP saw: frame count / video duration.

    The count is the one given, else the size of the image folder named in
    COLMAP's `project.ini`, else the highest registered frame index (a slight
    under-count).
    """
    if not video_duration:
        return None, None, "unknown: no video duration and no --frame-fps"
    total, source = total_frames, f"{total_frames} frames given / {video_duration:.2f}s"
    ini = Path(sparse_dir) / "project.ini"
    if not total and ini.exists():
        for line in ini.read_text(errors="replace").splitlines():
            if line.startswith("image_path="):
                image_dir = Path(line.split("=", 1)[1].strip())
                if image_dir.is_dir():
                    total = sum(1 for p in image_dir.iterdir() if p.suffix.lower() in (".jpg", ".jpeg", ".png"))
                    source = f"{total} frames in {image_dir} / {video_duration:.2f}s"
                break
    if not total:
        total = max_frame
        source = f"highest registered frame index {max_frame} / {video_duration:.2f}s"
    return round(total / video_duration, 4), total, source


def analyze_sparse(
    sparse_dir: Path,
    frame_fps: float | None = None,
    video_duration: float | None = None,
    total_frames: int | None = None,
) -> dict:
    """Analyse every sub-model and stitch them onto one video timeline."""
    sparse_dir = Path(sparse_dir)
    model_dirs = find_submodels(sparse_dir)
    if not model_dirs:
        raise FileNotFoundError(f"No COLMAP binary model (images.bin) under {sparse_dir}")
    models = [read_model(d) for d in model_dirs]
    max_frame = max(int(m.frame_indices.max()) for m in models)
    fps_source = "given"
    if frame_fps is None:
        frame_fps, counted, fps_source = infer_frame_fps(sparse_dir, video_duration, max_frame, total_frames)
        total_frames = total_frames or counted
    total_frames = total_frames or max_frame

    analyses = sorted((analyze_model(m, frame_fps) for m in models), key=lambda a: a["metrics"]["frame_range"][0])
    for k, a in enumerate(analyses, 1):
        a["metrics"] = {"cluster_id": f"c{k}", **a["metrics"]}

    # Every run of consecutively registered frames, in video order.
    runs = sorted((run[0], run[1], a["metrics"]["cluster_id"]) for a in analyses for run in a["metrics"]["frame_runs"])
    events = []
    for (_, end, cid_a), (start, _, cid_b) in zip(runs, runs[1:]):
        events.append(
            {
                "kind": "submodel_boundary" if cid_a != cid_b else "tracking_gap",
                "from_cluster": cid_a,
                "to_cluster": cid_b,
                "frame_start": int(end),
                "frame_end": int(start),
                "unregistered_frames": max(int(start - end - 1), 0),
                "t_start": frame_time(end, frame_fps),
                "t_end": frame_time(start, frame_fps),
            }
        )
    transitions = [dict(e) for e in events]
    for a in analyses:
        for ev in a["metrics"]["turn_events"]:
            events.append({**{k: v for k, v in ev.items() if not k.startswith("_")}, "cluster": a["metrics"]["cluster_id"]})
    events.sort(key=lambda e: (e["frame_start"], e["frame_end"]))
    by_cluster_ev, by_trans = {}, {}
    for k, ev in enumerate(events, 1):
        ev["id"] = k
        if "cluster" in ev:
            by_cluster_ev.setdefault((ev["cluster"], ev["kind"], ev["frame_start"]), k)
        else:
            by_trans.setdefault((ev["kind"], ev["frame_start"]), k)
    for a in analyses:
        cid = a["metrics"]["cluster_id"]
        for ev in a["metrics"]["turn_events"]:
            ev["id"] = by_cluster_ev[cid, ev["kind"], ev["frame_start"]]
    for tr in transitions:
        tr["id"] = by_trans[tr["kind"], tr["frame_start"]]

    registered = sorted({int(f) for a in analyses for f in a["render"]["frames"]})
    missing = sorted(set(range(1, total_frames + 1)) - set(registered))
    render = {a["metrics"]["cluster_id"]: a["render"] for a in analyses}
    clusters = []
    for a in analyses:
        m = dict(a["metrics"])
        m["turn_events"] = [{k: v for k, v in ev.items() if not k.startswith("_")} for ev in m["turn_events"]]
        clusters.append(m)
    for cid, a in zip(render, analyses):
        render[cid]["event_rows"] = {ev["id"]: ev["_row"] for ev in a["metrics"]["turn_events"]}
    return {
        "schema": EVIDENCE_SCHEMA,
        "sparse_dir": str(sparse_dir),
        "frame_fps": frame_fps,
        "frame_fps_source": fps_source,
        "frame_time_model": "t_sec = (frame_index - 0.5) / frame_fps",
        "total_frames": int(total_frames),
        "registered_frames": len(registered),
        "registered_ratio": round(len(registered) / max(total_frames, 1), 4),
        "unregistered_ranges": contiguous_runs(missing),
        "duration_sec": video_duration or frame_time(total_frames + 0.5, frame_fps),
        "clusters": clusters,
        "transitions": transitions,
        "events": events,
        "_render": render,
    }


def to_json(analysis: dict) -> dict:
    return {k: v for k, v in analysis.items() if not k.startswith("_")}


# --------------------------------------------------------------------------
# Diagnostic PNG
# --------------------------------------------------------------------------
BG = (15, 22, 34)
PANEL = (20, 30, 46)
GRID = (30, 44, 64)
INK = (240, 245, 252)
MUTED = (146, 173, 206)
WARN = (255, 138, 101)
CLUSTER_COLORS = [(94, 214, 242), (242, 186, 86), (126, 230, 190), (214, 140, 255), (255, 138, 150), (170, 200, 90), (120, 160, 255), (255, 200, 150)]
EVENT_COLORS = {"yaw_turn": (255, 214, 102), "bottleneck": (255, 120, 200), "submodel_boundary": (255, 99, 99), "tracking_gap": (255, 160, 90)}
QUALITY_COLORS = {"measured": (126, 230, 190), "weak": (242, 186, 86), "rotation_only": WARN}


def _time_color(share: float) -> tuple:
    """Start of the walk is teal, end is magenta."""
    a, b = np.array([60, 220, 200]), np.array([255, 90, 190])
    return tuple(int(v) for v in a + (b - a) * float(np.clip(share, 0, 1)))


def _heatmap(wall_xz: np.ndarray, lo: np.ndarray, scale: float, size: tuple) -> Image.Image:
    """Blurred point density as a translucent glow."""
    w, h = size
    cell = 6
    gw, gh = max(w // cell, 1), max(h // cell, 1)
    grid = np.zeros((gh, gw))
    if len(wall_xz):
        ix = ((wall_xz[:, 0] - lo[0]) * scale / cell).astype(int)
        iz = ((wall_xz[:, 1] - lo[1]) * scale / cell).astype(int)
        ok = (ix >= 0) & (ix < gw) & (iz >= 0) & (iz < gh)
        np.add.at(grid, (iz[ok], ix[ok]), 1.0)
    for _ in range(2):
        p = np.pad(grid, ((0, 0), (2, 2)))
        grid = (p[:, :-4] + 4 * p[:, 1:-3] + 6 * p[:, 2:-2] + 4 * p[:, 3:-1] + p[:, 4:]) / 16.0
        p = np.pad(grid, ((2, 2), (0, 0)))
        grid = (p[:-4] + 4 * p[1:-3] + 6 * p[2:-2] + 4 * p[3:-1] + p[4:]) / 16.0
    top = np.percentile(grid[grid > 0], 97) if (grid > 0).any() else 1.0
    level = np.clip(grid / max(top, 1e-9), 0, 1) ** 0.6
    rgba = np.zeros((gh, gw, 4), dtype=np.uint8)
    rgba[..., 0] = (40 + 215 * level).astype(np.uint8)
    rgba[..., 1] = (110 + 140 * level).astype(np.uint8)
    rgba[..., 2] = (190 + 60 * level).astype(np.uint8)
    rgba[..., 3] = (210 * level).astype(np.uint8)
    return Image.fromarray(rgba, "RGBA").resize((w, h), Image.BILINEAR)


def _badge(draw: ImageDraw.ImageDraw, xy: tuple, text: str, color: tuple, font) -> None:
    x, y = xy
    r = 13 if len(text) < 2 else 15
    draw.ellipse([x - r, y - r, x + r, y + r], fill=color, outline=BG, width=2)
    tw = draw.textlength(text, font=font)
    draw.text((x - tw / 2, y - 8), text, fill=(20, 20, 28), font=font)


def _draw_map_panel(canvas: Image.Image, box: tuple, cluster: dict, rd: dict, fonts: dict) -> None:
    # Drawn on its own tile so a stray pose cannot scribble over a neighbour.
    img = Image.new("RGB", (box[2] - box[0], box[3] - box[1]), PANEL)
    draw = ImageDraw.Draw(img)
    x0, y0, x1, y1 = 0, 0, img.width, img.height
    fp = cluster["footprint"]
    lo, hi = np.array(fp["bounds_min"]), np.array(fp["bounds_max"])
    pad = 0.10 * float((hi - lo).max())
    lo, hi = lo - pad, hi + pad
    scale = min((x1 - x0) / (hi[0] - lo[0]), (y1 - y0) / (hi[1] - lo[1]))
    ox = x0 + ((x1 - x0) - (hi[0] - lo[0]) * scale) / 2
    oy = y0 + ((y1 - y0) - (hi[1] - lo[1]) * scale) / 2

    def px(p):
        return (ox + (p[0] - lo[0]) * scale, oy + (p[1] - lo[1]) * scale)

    size = (int((hi[0] - lo[0]) * scale), int((hi[1] - lo[1]) * scale))
    img.paste(Image.new("RGB", size, (12, 18, 29)), (int(ox), int(oy)))
    glow = _heatmap(rd["wall_xz"], lo, scale, size)
    img.paste(glow, (int(ox), int(oy)), glow)
    draw = ImageDraw.Draw(img)
    for p in rd["other_xz"]:
        q = px(p)
        if x0 <= q[0] <= x1 and y0 <= q[1] <= y1:
            draw.point(q, fill=(70, 92, 124))
    for p in rd["wall_xz"]:
        q = px(p)
        if x0 <= q[0] <= x1 and y0 <= q[1] <= y1:
            draw.rectangle([q[0] - 1, q[1] - 1, q[0] + 1, q[1] + 1], fill=(232, 244, 255))
    # Measured footprint box.
    a, b = px(fp["bounds_min"]), px(fp["bounds_max"])
    for k in range(0, int(b[0] - a[0]), 16):
        for y in (a[1], b[1]):
            draw.line([(a[0] + k, y), (min(a[0] + k + 8, b[0]), y)], fill=MUTED, width=1)
    for k in range(0, int(b[1] - a[1]), 16):
        for x in (a[0], b[0]):
            draw.line([(x, a[1] + k), (x, min(a[1] + k + 8, b[1]))], fill=MUTED, width=1)

    ok = np.where(rd["pose_ok"])[0]
    cam, fwd = rd["cam_xz"], rd["fwd_xz"]
    for k, (i, j) in enumerate(zip(ok, ok[1:])):
        draw.line([px(cam[i]), px(cam[j])], fill=_time_color(k / max(len(ok) - 1, 1)), width=4)
    tick = 0.045 * float((hi - lo).max())
    for k, i in enumerate(ok):
        p = px(cam[i])
        norm = np.linalg.norm(fwd[i]) or 1.0
        q = px(cam[i] + fwd[i] / norm * tick)
        col = _time_color(k / max(len(ok) - 1, 1))
        draw.line([p, q], fill=col, width=2)
        draw.ellipse([p[0] - 3, p[1] - 3, p[0] + 3, p[1] + 3], fill=col)
    if len(ok):
        for label, i in (("START", ok[0]), ("END", ok[-1])):
            p = px(cam[i])
            draw.ellipse([p[0] - 7, p[1] - 7, p[0] + 7, p[1] + 7], outline=INK, width=2)
            draw.text((p[0] + 10, p[1] - 8), f"{label} f{int(rd['frames'][i])}", fill=INK, font=fonts["small"])
    for ev in cluster["turn_events"]:
        row = rd["event_rows"][ev["id"]]
        if rd["pose_ok"][row]:
            p = px(cam[row])
            _badge(draw, (p[0], max(p[1] - 22, 16)), str(ev["id"]), EVENT_COLORS[ev["kind"]], fonts["badge"])
    canvas.paste(img, (box[0], box[1]))


def _draw_sweep_panel(img: Image.Image, box: tuple, cluster: dict, rd: dict, fonts: dict) -> None:
    """Rotation-only cluster: no depth, so show where the camera looked over time."""
    draw = ImageDraw.Draw(img)
    x0, y0, x1, y1 = box
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2 + 10
    radius = min(x1 - x0, y1 - y0) / 2 - 34
    for share in (0.33, 0.66, 1.0):
        r = radius * share
        draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=GRID, width=1)
    n = len(rd["frames"])
    pts = []
    for k in range(n):
        ang = math.radians(float(rd["yaw"][k]))
        r = radius * (0.25 + 0.75 * k / max(n - 1, 1))
        pts.append((cx + r * math.sin(ang), cy - r * math.cos(ang)))
    for k in range(n - 1):
        draw.line([pts[k], pts[k + 1]], fill=_time_color(k / max(n - 1, 1)), width=3)
    for k, p in enumerate(pts):
        draw.ellipse([p[0] - 3, p[1] - 3, p[0] + 3, p[1] + 3], fill=_time_color(k / max(n - 1, 1)))
    draw.ellipse([cx - 6, cy - 6, cx + 6, cy + 6], fill=INK)
    draw.text((x0 + 8, y0 + 8), "Heading over time, spiralling outward (angle relative to first frame).", fill=MUTED, font=fonts["small"])
    for ev in cluster["turn_events"]:
        p = pts[rd["event_rows"][ev["id"]]]
        _badge(draw, (p[0], p[1] - 20), str(ev["id"]), EVENT_COLORS[ev["kind"]], fonts["badge"])


def render_evidence_png(analysis: dict, out_png: Path) -> None:
    """Top-down wall density, camera paths and numbered turn events per cluster, plus a timeline."""
    clusters = analysis["clusters"]
    render = analysis["_render"]
    cols = min(3, max(len(clusters), 1))
    rows = math.ceil(len(clusters) / cols)
    pw, ph, gap, head, tl_h = 780, 700, 20, 104, 300
    W = cols * pw + (cols + 1) * gap
    W = max(W, 1620)
    H = head + rows * (ph + gap) + tl_h + 20
    img = Image.new("RGB", (W, H), BG)
    draw = ImageDraw.Draw(img)
    fonts = {"title": _load_font(26), "sub": _load_font(15), "panel": _load_font(17), "small": _load_font(13), "badge": _load_font(13)}

    fps = analysis["frame_fps"]
    draw.text((30, 20), "MIRASA SPATIAL EVIDENCE · COLMAP top-down wall density + camera trajectory", fill=INK, font=fonts["title"])
    draw.text(
        (30, 56),
        f"{analysis['registered_frames']}/{analysis['total_frames']} frames registered ({analysis['registered_ratio'] * 100:.1f}%) in {len(clusters)} sub-models"
        f"  |  frames at {fps or '?'} fps  |  gravity-levelled to Y-up, walls rotated to Manhattan axes  |  units arbitrary per cluster",
        fill=MUTED,
        font=fonts["sub"],
    )
    draw.text((30, 78), "Path colour: teal = start of cluster, magenta = end. Numbered badges = events, same numbers on the timeline and in doorway strip filenames.", fill=MUTED, font=fonts["small"])

    for k, cluster in enumerate(clusters):
        col, row = k % cols, k // cols
        x0 = gap + col * (pw + gap)
        y0 = head + row * (ph + gap)
        color = CLUSTER_COLORS[k % len(CLUSTER_COLORS)]
        draw.rounded_rectangle([x0, y0, x0 + pw, y0 + ph], radius=10, fill=PANEL, outline=color, width=2)
        t0, t1 = cluster["time_range_sec"]
        when = f"{t0:.1f}-{t1:.1f}s" if t0 is not None else "time unknown"
        draw.text((x0 + 14, y0 + 10), f"{cluster['cluster_id'].upper()} · sub-model {cluster['submodel']} · frames {cluster['frame_range'][0]}-{cluster['frame_range'][1]} · {when}", fill=color, font=fonts["panel"])
        q = cluster["geometry_quality"]
        fp = cluster["footprint"]
        line = f"{q.upper()}  ·  {cluster['registered_frames']} frames  ·  tilt {cluster['gravity_tilt_deg']}°  ·  yaw sweep {cluster['yaw_sweep_deg']:.0f}°"
        if fp:
            line += f"  ·  footprint {'' if fp['reliable'] else 'UNRELIABLE ~'}{fp['ratio_long_over_short']}:1  ·  walls {cluster['manhattan_rotation_deg']}°"
        draw.text((x0 + 14, y0 + 36), line, fill=QUALITY_COLORS[q], font=fonts["small"])
        draw.text(
            (x0 + 14, y0 + 54),
            f"{cluster['points_wall_band']} wall-band pts of {cluster['points_total']}  ·  triangulation {cluster['median_triangulation_deg']}°  ·  reproj {cluster['mean_reprojection_px']}px"
            f"  ·  poses kept {cluster['pose_inlier_share'] * 100:.0f}%  ·  wall coverage {cluster['wall_coverage_share'] * 100:.0f}%",
            fill=MUTED,
            font=fonts["small"],
        )
        note = cluster["geometry_note"]
        draw.text((x0 + 14, y0 + 72), note if len(note) < 118 else note[:115] + "...", fill=QUALITY_COLORS[q], font=fonts["small"])
        box = (x0 + 14, y0 + 96, x0 + pw - 14, y0 + ph - 14)
        if cluster["footprint"]:
            _draw_map_panel(img, box, cluster, render[cluster["cluster_id"]], fonts)
        else:
            _draw_sweep_panel(img, box, cluster, render[cluster["cluster_id"]], fonts)
        draw = ImageDraw.Draw(img)

    # Timeline.
    ty = head + rows * (ph + gap) + 10
    draw.text((30, ty), "VIDEO TIMELINE · which sub-model saw which seconds, where tracking broke, where the camera turned", fill=INK, font=fonts["panel"])
    lx0, lx1, bar_y = 60, W - 60, ty + 58
    span = float(analysis["total_frames"])

    def fx(frame: float) -> float:
        return lx0 + (lx1 - lx0) * (frame - 0.5) / span

    draw.rectangle([lx0, bar_y, lx1, bar_y + 34], fill=(48, 26, 30), outline=(120, 60, 60))
    for k, cluster in enumerate(clusters):
        for a, b in cluster["frame_runs"]:
            draw.rectangle([fx(a - 0.5), bar_y, fx(b + 0.5), bar_y + 34], fill=CLUSTER_COLORS[k % len(CLUSTER_COLORS)])
        a = cluster["frame_range"][0]
        draw.text((fx(a) + 4, bar_y + 9), cluster["cluster_id"].upper(), fill=(16, 20, 28), font=fonts["small"])
    step = max(int(round(span / 12 / 10)) * 10, 1)
    for f in range(0, int(span) + 1, step):
        x = fx(f + 0.5)
        draw.line([(x, bar_y + 34), (x, bar_y + 42)], fill=MUTED, width=1)
        label = f"{f / fps:.0f}s" if fps else f"f{f}"
        draw.text((x - 10, bar_y + 44), label, fill=MUTED, font=fonts["small"])
    lanes = [-1e9] * 4
    for ev in analysis["events"]:
        x = fx((ev["frame_start"] + ev["frame_end"]) / 2)
        lane = next((i for i, last in enumerate(lanes) if x - last >= 34), int(np.argmin(lanes)))
        lanes[lane] = x
        y = bar_y + 78 + lane * 34
        col = EVENT_COLORS[ev["kind"]]
        draw.line([(x, bar_y - 8), (x, y - 12)], fill=col, width=1)
        _badge(draw, (x, y), str(ev["id"]), col, fonts["badge"])
    ly = bar_y + 78 + 4 * 34 + 4
    lx = 60
    for kind, label in (
        ("submodel_boundary", "tracking lost between sub-models (room change)"),
        ("tracking_gap", "tracking gap inside a sub-model"),
        ("yaw_turn", f"yaw turn >= {TURN_MIN_DEG:.0f}°"),
        ("bottleneck", "walls close in on the path"),
    ):
        draw.ellipse([lx, ly, lx + 16, ly + 16], fill=EVENT_COLORS[kind])
        draw.text((lx + 24, ly), label, fill=MUTED, font=fonts["small"])
        lx += 46 + int(draw.textlength(label, font=fonts["small"]))
    draw.rectangle([lx, ly, lx + 16, ly + 16], fill=(48, 26, 30), outline=(120, 60, 60))
    draw.text((lx + 24, ly), "unregistered frames", fill=MUTED, font=fonts["small"])

    out_png = Path(out_png)
    out_png.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_png)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("sparse_dir", type=Path, help="COLMAP model directory, or the parent of sub-models 0..N")
    ap.add_argument("--out", type=Path, required=True, help="output directory")
    ap.add_argument("--frame-fps", type=float, help="rate the frames were extracted at (enables timestamps)")
    ap.add_argument("--video-duration", type=float, help="seconds; lets the frame rate be inferred")
    args = ap.parse_args(argv)
    analysis = analyze_sparse(args.sparse_dir, args.frame_fps, args.video_duration)
    args.out.mkdir(parents=True, exist_ok=True)
    render_evidence_png(analysis, args.out / "colmap_evidence.png")
    (args.out / "colmap_evidence.json").write_text(json.dumps(to_json(analysis), indent=2))
    print(
        f"COLMAP_EVIDENCE_OK clusters={len(analysis['clusters'])} registered={analysis['registered_frames']}/{analysis['total_frames']} "
        f"events={len(analysis['events'])} -> {args.out / 'colmap_evidence.png'}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
