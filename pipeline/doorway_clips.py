#!/usr/bin/env python3
"""Dense doorway-transition strips, sharp hero frames and a photo inventory.

A walkthrough sampled at one frame every few seconds skips the half-second in
which the camera swings 90 degrees through a doorway, and whoever reads the
frames then guesses which room is next to which. This module cuts a dense
2 fps, six-frame strip around every moment the camera is known to have turned
or lost tracking (from `colmap_plan`), so the turn is on screen. Without COLMAP
it falls back to the video itself: how far the picture pans sideways (a turn)
and where the view after differs most from the view before (a change-point).

It also picks the sharpest frame or two per segment and catalogues the still
photos that came with the pack. Needs `ffmpeg` and `ffprobe` on PATH.

CLI:
    python pipeline/doorway_clips.py --video walk.mp4 --out <dir> [--events colmap_evidence.json]
    python pipeline/doorway_clips.py --video walk.mp4 --out <dir> --every 1
    python pipeline/doorway_clips.py --video walk.mp4 --out <dir> --range 12-15 --range 40.5-43

``--every`` lays the whole walk out in order, 40 timestamped frames to a sheet. Read it both
ways: the detected strips can miss a slow doorway. ``--range`` cuts one strip per span.
"""
from __future__ import annotations

import argparse
import io
import json
import math
import os
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import ExifTags, Image, ImageDraw, ImageOps

sys.path.insert(0, str(Path(__file__).resolve().parent))
from blueprint import _load_font  # noqa: E402
from colmap_plan import detect_yaw_turns  # noqa: E402

VIDEO_EXT = {".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi"}
PHOTO_EXT = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".tif", ".tiff"}

STRIP_FPS = 2.0
STRIP_FRAMES = 6
# Which events get a strip first when the budget runs out.
EVENT_PRIORITY = {"submodel_boundary": 0, "tracking_gap": 1, "bottleneck": 2, "yaw_turn": 3, "visual_pan_turn": 3, "visual_change": 4}
# Only a tracking break can be long enough to need several strips end to end.
MULTI_STRIP_KINDS = {"submodel_boundary", "tracking_gap"}
# Sideways pan, in frame widths inside four seconds, that counts as a sharp turn.
# Phase correlation under-reads fast turns by about a third (checked against
# COLMAP yaw on a portrait phone walkthrough), so 0.9 widths is roughly 45 degrees.
PAN_TURN_WIDTHS = 0.9
KIND_COLORS = {
    "submodel_boundary": (255, 99, 99),
    "tracking_gap": (255, 160, 90),
    "yaw_turn": (255, 214, 102),
    "bottleneck": (255, 120, 200),
    "visual_pan_turn": (255, 214, 102),
    "visual_change": (126, 230, 190),
}


def have_ffmpeg() -> bool:
    return bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def find_media(media_dir: Path) -> dict:
    files = sorted(p for p in Path(media_dir).iterdir() if p.is_file() and not p.name.startswith("."))
    return {
        "videos": [p for p in files if p.suffix.lower() in VIDEO_EXT],
        "photos": [p for p in files if p.suffix.lower() in PHOTO_EXT],
    }


def probe_video(path: Path) -> dict:
    """Duration, frame rate and the size the video displays at (rotation applied)."""
    raw = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "format=duration:stream=codec_name,width,height,r_frame_rate,nb_frames:stream_side_data=rotation:stream_tags=rotate", "-of", "json", str(path)],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    info = json.loads(raw)
    stream = info["streams"][0]
    rotation = 0
    for side in stream.get("side_data_list", []):
        rotation = int(side.get("rotation", rotation) or 0)
    rotation = int(stream.get("tags", {}).get("rotate", rotation) or 0)
    width, height = int(stream["width"]), int(stream["height"])
    if abs(rotation) % 180 == 90:
        width, height = height, width
    num, _, den = stream.get("r_frame_rate", "0/1").partition("/")
    return {
        "path": str(path),
        "file": Path(path).name,
        "duration_sec": round(float(info["format"]["duration"]), 3),
        "fps": round(float(num) / float(den or 1), 3) if float(den or 1) else None,
        "width": width,
        "height": height,
        "rotation_deg": rotation,
        "codec": stream.get("codec_name"),
        "frame_count": int(stream["nb_frames"]) if str(stream.get("nb_frames", "")).isdigit() else None,
    }


def sharpness(gray: np.ndarray) -> float:
    """Variance of the Laplacian: high for crisp edges, low for motion blur."""
    g = np.asarray(gray, dtype=np.float32)
    if g.shape[0] < 3 or g.shape[1] < 3:
        return 0.0
    lap = g[1:-1, 2:] + g[1:-1, :-2] + g[2:, 1:-1] + g[:-2, 1:-1] - 4.0 * g[1:-1, 1:-1]
    return float(lap.var())


def catalog_photos(paths: list[Path]) -> list[dict]:
    """Dimensions, EXIF time and camera, and sharpness of every still photo."""
    out = []
    for path in paths:
        entry = {"file": Path(path).name, "path": str(path), "bytes": Path(path).stat().st_size}
        try:
            with Image.open(path) as im:
                exif = im.getexif()
                detail = exif.get_ifd(ExifTags.IFD.Exif) if exif else {}
                upright = ImageOps.exif_transpose(im)
                entry.update(
                    {
                        "width": upright.width,
                        "height": upright.height,
                        "megapixels": round(upright.width * upright.height / 1e6, 2),
                        "orientation": "portrait" if upright.height > upright.width else "landscape",
                        "exif_datetime": _clean(detail.get(ExifTags.Base.DateTimeOriginal) or exif.get(ExifTags.Base.DateTime)),
                        "camera": " ".join(v for v in (_clean(exif.get(ExifTags.Base.Make)), _clean(exif.get(ExifTags.Base.Model))) if v) or None,
                        "focal_length_35mm": detail.get(ExifTags.Base.FocalLengthIn35mmFilm),
                    }
                )
                small = upright.convert("L")
                small.thumbnail((640, 640))
                entry["sharpness"] = round(sharpness(np.asarray(small)), 1)
        except Exception as exc:  # unreadable or unsupported (e.g. HEIC without a plugin)
            entry["error"] = f"{type(exc).__name__}: {exc}"
        out.append(entry)
    return out


def _clean(value) -> str | None:
    return str(value).strip("\x00 ").strip() or None if value is not None else None


def _pan_shift(prev: np.ndarray, cur: np.ndarray, window: np.ndarray) -> float:
    """Horizontal shift in pixels between two frames, by phase correlation."""
    fa = np.fft.rfft2((prev - prev.mean()) * window)
    fb = np.fft.rfft2((cur - cur.mean()) * window)
    cross = fa * np.conj(fb)
    corr = np.fft.irfft2(cross / (np.abs(cross) + 1e-6), s=prev.shape)
    dx = int(np.unravel_index(int(corr.argmax()), corr.shape)[1])
    return float(dx - prev.shape[1] if dx > prev.shape[1] // 2 else dx)


def scan_video(video: Path, info: dict, sample_fps: float = 8.0, width: int = 192) -> dict:
    """One low-res greyscale pass over the video.

    Per sample: sharpness, a tiny layout thumbnail, and the cumulative sideways
    pan in frame widths (positive = camera turning right).
    """
    height = max(int(round(width * info["height"] / info["width"] / 4)) * 4, 4)
    size = width * height
    window = np.outer(np.hanning(height // 2), np.hanning(width // 2))
    sharp, thumbs, pan = [], [], []
    prev = None
    with subprocess.Popen(
        ["ffmpeg", "-v", "error", "-i", str(video), "-vf", f"fps={sample_fps},scale={width}:{height},format=gray", "-f", "rawvideo", "-"],
        stdout=subprocess.PIPE,
    ) as proc:
        while len(buf := proc.stdout.read(size)) == size:
            frame = np.frombuffer(buf, dtype=np.uint8).reshape(height, width)
            sharp.append(sharpness(frame))
            thumb = np.asarray(Image.fromarray(frame).resize((9, 16) if height > width else (16, 9), Image.BOX), dtype=np.float32)
            thumbs.append((thumb - thumb.mean()) / (thumb.std() + 1.0))
            half = frame.reshape(height // 2, 2, width // 2, 2).mean(axis=(1, 3))
            pan.append(0.0 if prev is None else pan[-1] + _pan_shift(prev, half, window) / (width // 2))
            prev = half
    n = len(sharp)
    return {
        "sample_fps": sample_fps,
        "times": (np.arange(n) + 0.5) / sample_fps,
        "sharpness": np.array(sharp),
        "thumbs": np.array(thumbs).reshape(n, -1) if n else np.zeros((0, 144)),
        "pan_widths": np.array(pan),
    }


def detect_pan_turns(pan_widths: np.ndarray, sample_fps: float, min_widths: float = PAN_TURN_WIDTHS) -> list[dict]:
    """Sharp turns seen in the picture itself: the view slides sideways by `min_widths` frame widths."""
    pan = np.asarray(pan_widths, dtype=float)
    # Reuse the COLMAP turn finder by expressing the pan in pseudo-degrees.
    turns = detect_yaw_turns(np.arange(1, len(pan) + 1), pan * (45.0 / min_widths), sample_fps, min_deg=45.0)
    return [
        {
            "kind": "visual_pan_turn",
            "t_start": t["t_start"],
            "t_end": t["t_end"],
            "pan_widths": round(t["yaw_delta_deg"] * min_widths / 45.0, 2),
            "direction": t["direction"],
        }
        for t in turns
    ]


def detect_visual_events(scan: dict) -> list[dict]:
    """Every visual turn and change-point, in time order, numbered from 1."""
    events = detect_pan_turns(scan["pan_widths"], scan["sample_fps"]) + detect_change_points(scan["times"], scan["thumbs"], sensitivity=1.5)
    events.sort(key=lambda e: e["t_start"])
    for k, ev in enumerate(events, 1):
        ev["id"] = k
    return events


def detect_change_points(
    times: np.ndarray, thumbs: np.ndarray, half_window_sec: float = 2.0, min_gap_sec: float = 4.0, sensitivity: float = 2.5, min_novelty: float = 0.15
) -> list[dict]:
    """Moments where the view after differs most from the view before.

    The fallback when no COLMAP model exists. Compares the average layout
    thumbnail of the two seconds before each instant with the two seconds
    after, and keeps the peaks that stand clear of the video's usual motion.
    Thumbnails are normalised to unit contrast, so two unrelated views differ
    by about 1.4 and sensor noise by a few hundredths; `min_novelty` keeps a
    static shot from producing events out of noise.
    """
    times = np.asarray(times, dtype=float)
    n = len(times)
    if n < 8:
        return []
    step = float(np.median(np.diff(times)))
    w = max(int(round(half_window_sec / step)), 1)
    novelty = np.zeros(n)
    if n > 2 * w:
        cs = np.vstack([np.zeros((1, thumbs.shape[1]), dtype=np.float64), np.cumsum(thumbs, axis=0, dtype=np.float64)])
        before = (cs[w : n - w] - cs[: n - 2 * w]) / w
        after = (cs[2 * w : n] - cs[w : n - w]) / w
        novelty[w : n - w] = np.sqrt(np.mean((before - after) ** 2, axis=1))
    core = novelty[w : n - w]
    if not len(core):
        return []
    base = float(np.median(core))
    mad = float(np.median(np.abs(core - base))) * 1.4826
    threshold = max(base + sensitivity * max(mad, 0.05 * max(base, 1e-6)), min_novelty)
    events, gap = [], int(round(min_gap_sec / step))
    for i in np.argsort(novelty)[::-1]:
        if novelty[i] < threshold:
            break
        lo, hi = max(i - gap, 0), min(i + gap + 1, n)
        if novelty[i] < novelty[lo:hi].max() or any(abs(times[i] - e["_t"]) < min_gap_sec for e in events):
            continue
        events.append({"kind": "visual_change", "_t": float(times[i]), "t_start": round(float(times[i]) - 0.75, 2), "t_end": round(float(times[i]) + 0.75, 2), "score": round(float(novelty[i] / max(base, 1e-6)), 2)})
    events.sort(key=lambda e: e["_t"])
    for k, ev in enumerate(events, 1):
        ev.pop("_t")
        ev["id"] = k
    return events


def plan_strips(events: list[dict], duration: float, max_strips: int = 32, max_per_event: int = 3, pad_sec: float = 0.75) -> tuple[list[dict], list[int]]:
    """Schedule 2 fps six-frame strips over the events. Returns (strips, skipped event ids).

    A short event gets one strip centred on it; a long tracking gap gets up to
    `max_per_event` strips laid end to end. Events that fall inside a strip
    already planned are attached to it rather than cut twice. When the budget
    runs out, tracking breaks win over turns, and sharper turns over gentler.
    """
    reach = (STRIP_FRAMES - 1) / STRIP_FPS  # first to last frame of one strip
    period = STRIP_FRAMES / STRIP_FPS

    def urgency(ev: dict):
        strength = (abs(ev.get("yaw_delta_deg", 0.0)) + 50.0 * abs(ev.get("pan_widths", 0.0))) / max(ev["t_end"] - ev["t_start"], 0.5) + ev.get("score", 0.0)
        return (EVENT_PRIORITY.get(ev["kind"], 9), -strength, ev["t_start"])

    strips: list[dict] = []
    skipped: list[int] = []
    for ev in sorted((e for e in events if e.get("t_start") is not None), key=urgency):
        ta, tb = float(ev["t_start"]), float(ev["t_end"])
        span = tb - ta + 2 * pad_sec
        if span <= period or ev["kind"] not in MULTI_STRIP_KINDS:
            starts = [(ta + tb) / 2 - reach / 2]
        else:
            count = min(max_per_event, math.ceil(span / period))
            first, last = ta - pad_sec, tb + pad_sec - reach
            starts = [first + (last - first) * k / (count - 1) for k in range(count)] if count > 1 else [first]
        placed = False
        for start in starts:
            start = round(min(max(start, 0.0), max(duration - reach - 0.1, 0.0)), 2)
            # An existing strip that already shows most of this window covers the event.
            host = next((s for s in strips if min(s["t_end"], start + reach) - max(s["t_start"], start) >= 0.6 * reach), None)
            if host:
                if ev["id"] not in host["event_ids"]:
                    host["event_ids"].append(ev["id"])
                    host["kinds"].append(ev["kind"])
                placed = True
                continue
            if len(strips) >= max_strips:
                continue
            strips.append(
                {
                    "event_ids": [ev["id"]],
                    "kinds": [ev["kind"]],
                    "t_start": start,
                    "t_end": round(start + reach, 2),
                    "frame_times": [round(start + k / STRIP_FPS, 2) for k in range(STRIP_FRAMES)],
                    "fps": STRIP_FPS,
                    "event_window": [round(ta, 2), round(tb, 2)],
                }
            )
            placed = True
        if not placed:
            skipped.append(ev["id"])
    strips.sort(key=lambda s: s["t_start"])
    for k, strip in enumerate(strips, 1):
        strip["strip_id"] = f"s{k:02d}"
        lead = min(strip["kinds"], key=lambda kind: EVENT_PRIORITY.get(kind, 9))
        ids = "-".join(str(i) for i in sorted(strip["event_ids"]))
        strip["file"] = f"strip_{k:02d}_t{strip['t_start']:05.1f}s_{lead}_e{ids}.jpg"
    return strips, sorted(skipped)


def extract_frame(video: Path, t: float, height: int | None = None) -> Image.Image | None:
    """Decode the single frame at `t` seconds (rotation applied), or None past the end."""
    cmd = ["ffmpeg", "-v", "error", "-ss", f"{max(t, 0.0):.3f}", "-i", str(video), "-frames:v", "1"]
    if height:
        cmd += ["-vf", f"scale=-2:{height}"]
    cmd += ["-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "2", "-"]
    data = subprocess.run(cmd, capture_output=True).stdout
    if not data:
        return None
    with Image.open(io.BytesIO(data)) as im:
        return im.convert("RGB")


def build_strip(video: Path, strip: dict, out_path: Path, tile_height: int, describe: str = "") -> None:
    """Six timestamped frames side by side, frames inside the event window marked."""
    with ThreadPoolExecutor(max_workers=STRIP_FRAMES) as pool:
        tiles = list(pool.map(lambda t: extract_frame(video, t, tile_height), strip["frame_times"]))
    tile_w = next((t.width for t in tiles if t), tile_height)
    head, foot, gap = 46, 10, 4
    W = STRIP_FRAMES * tile_w + (STRIP_FRAMES + 1) * gap
    img = Image.new("RGB", (W, head + tile_height + foot), (15, 22, 34))
    draw = ImageDraw.Draw(img)
    font, small = _load_font(18), _load_font(16)
    color = KIND_COLORS.get(min(strip["kinds"], key=lambda k: EVENT_PRIORITY.get(k, 9)), (240, 245, 252))
    cadence = strip.get("cadence", f"{STRIP_FPS:g} fps")
    draw.text((gap + 4, 12), f"STRIP {strip['strip_id'].upper()} · {strip['t_start']:.1f}-{strip['t_end']:.1f}s · {cadence} · {describe}", fill=color, font=font)
    lo, hi = strip["event_window"]
    for k, (tile, t) in enumerate(zip(tiles, strip["frame_times"])):
        x = gap + k * (tile_w + gap)
        if tile:
            img.paste(tile, (x, head))
        else:
            draw.text((x + 12, head + 12), "no frame", fill=(146, 173, 206), font=small)
        inside = lo - 0.26 <= t <= hi + 0.26
        if inside:
            draw.rectangle([x - 2, head - 2, x + tile_w + 1, head + tile_height + 1], outline=color, width=3)
        label = f"{t:.1f}s"
        tw = draw.textlength(label, font=small)
        draw.rectangle([x, head, x + tw + 12, head + 24], fill=(15, 22, 34))
        draw.text((x + 6, head + 3), label, fill=color if inside else (240, 245, 252), font=small)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, quality=88)


def build_sequence(video: Path, out_dir: Path, every: float = 1.0, tile_height: int = 300, per_sheet: int = 40) -> list[Path]:
    """The whole walk in order as contact sheets, each frame with its second."""
    info = probe_video(video)
    wide = max(2, round(tile_height * info["width"] / info["height"]))
    wide += wide % 2
    size = wide * tile_height * 3
    cmd = ["ffmpeg", "-v", "error", "-i", str(video), "-vf", f"fps=1/{every:g}:round=up:start_time=0,scale={wide}:{tile_height}"]
    raw = subprocess.run(cmd + ["-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True, check=True).stdout
    tiles = [Image.frombytes("RGB", (wide, tile_height), raw[i : i + size]) for i in range(0, len(raw) - size + 1, size)]
    out_dir.mkdir(parents=True, exist_ok=True)
    columns = max(4, min(10, 1900 // wide))
    font, made = _load_font(18), []
    for first in range(0, len(tiles), per_sheet):
        part = tiles[first : first + per_sheet]
        page = Image.new("RGB", (columns * (wide + 4), math.ceil(len(part) / columns) * (tile_height + 4)), (15, 22, 34))
        pen = ImageDraw.Draw(page)
        for k, tile in enumerate(part):
            x, y = k % columns * (wide + 4), k // columns * (tile_height + 4)
            page.paste(tile, (x, y))
            pen.text((x + 5, y + 4), f"{(first + k) * every:g}s", fill=(255, 214, 102), font=font, stroke_width=3, stroke_fill=(15, 22, 34))
        path = out_dir / f"sequence_{first // per_sheet + 1:02d}_t{first * every:05.1f}s.jpg"
        page.save(path, quality=86)
        made.append(path)
    return made


def build_ranges(video: Path, out_dir: Path, spans: list[tuple[float, float]]) -> list[Path]:
    """One strip of six frames for each span, however long it is."""
    info, made = probe_video(video), []
    for k, (a, b) in enumerate(spans, 1):
        times = [round(a + (b - a) * i / (STRIP_FRAMES - 1), 2) for i in range(STRIP_FRAMES)]
        strip = dict(strip_id=f"r{k:02d}", kinds=["visual_change"], t_start=a, t_end=b, frame_times=times,
                     event_window=[a, b], cadence=f"{STRIP_FRAMES} frames")
        path = out_dir / f"range_t{a:05.1f}-{b:05.1f}s.jpg"
        build_strip(video, strip, path, 640 if info["height"] > info["width"] else 360, "asked for")
        made.append(path)
    return made


def describe_event(ev: dict) -> str:
    kind = ev["kind"]
    if kind == "submodel_boundary":
        return f"#{ev['id']} tracking lost {ev['from_cluster']}->{ev['to_cluster']} ({ev['unregistered_frames']} frames unregistered)"
    if kind == "tracking_gap":
        return f"#{ev['id']} tracking gap inside {ev['from_cluster']} ({ev['unregistered_frames']} frames)"
    if kind == "yaw_turn":
        return f"#{ev['id']} yaw turn {abs(ev['yaw_delta_deg']):.0f}° {ev['direction']} in {ev.get('cluster', '?')}"
    if kind == "bottleneck":
        return f"#{ev['id']} walls close in ({ev.get('cluster', '?')})"
    if kind == "visual_pan_turn":
        return f"#{ev['id']} picture pans {abs(ev['pan_widths']):.1f} frame widths {ev['direction']}"
    return f"#{ev['id']} view changes x{ev.get('score', 0)}"


def select_hero_frames(scan: dict, segments: list[dict], per_segment: int = 2, min_gap_sec: float = 2.0) -> list[dict]:
    """Sharpest samples inside each segment, kept apart so they show different views."""
    picks = []
    for seg in segments:
        inside = np.where((scan["times"] >= seg["t_start"]) & (scan["times"] <= seg["t_end"]))[0]
        chosen: list[int] = []
        for i in inside[np.argsort(scan["sharpness"][inside])[::-1]]:
            if all(abs(scan["times"][i] - scan["times"][j]) >= min_gap_sec for j in chosen):
                chosen.append(int(i))
            if len(chosen) >= per_segment:
                break
        for rank, i in enumerate(chosen, 1):
            picks.append({"segment": seg["id"], "rank": rank, "t_sec": round(float(scan["times"][i]), 2), "sharpness": round(float(scan["sharpness"][i]), 1)})
    return picks


def extract_evidence(
    video: Path,
    out_dir: Path,
    events: list[dict] | None = None,
    segments: list[dict] | None = None,
    max_strips: int = 32,
    hero_per_segment: int = 2,
) -> dict:
    """Cut the strips and hero frames for one walkthrough video.

    `events` come from `colmap_plan` (with `t_start`/`t_end`); when None they
    are detected visually. `segments` are `{id, t_start, t_end}` spans to pick
    hero frames from; by default the stretches between events.
    """
    video, out_dir = Path(video), Path(out_dir)
    info = probe_video(video)
    scan = scan_video(video, info)
    source = "colmap"
    if events is None:
        events = detect_visual_events(scan)
        source = "visual_fallback"
    if segments is None:
        cuts = [0.0] + [round((e["t_start"] + e["t_end"]) / 2, 2) for e in events if e["kind"] in ("visual_change", "submodel_boundary")] + [info["duration_sec"]]
        cuts = sorted(set(cuts))
        segments = [{"id": f"seg{k:02d}", "t_start": a, "t_end": b} for k, (a, b) in enumerate(zip(cuts, cuts[1:]), 1) if b - a >= 1.0]

    strips, skipped = plan_strips(events, info["duration_sec"], max_strips=max_strips)
    by_id = {e["id"]: e for e in events}
    portrait = info["height"] > info["width"]
    tile_height = 640 if portrait else max(int(round(480 * info["height"] / info["width"] / 2)) * 2, 2)
    strip_dir = out_dir / "doorway_strips"
    if strip_dir.exists():
        for stale in strip_dir.glob("strip_*.jpg"):
            stale.unlink()
    for strip in strips:
        strip["path"] = str(strip_dir / strip["file"])
        strip["describes"] = [describe_event(by_id[i]) for i in sorted(strip["event_ids"])]
        build_strip(video, strip, strip_dir / strip["file"], tile_height, "; ".join(strip["describes"]))

    heroes = select_hero_frames(scan, segments, hero_per_segment)
    hero_dir = out_dir / "hero_frames"
    if hero_dir.exists():
        for stale in hero_dir.glob("hero_*.jpg"):
            stale.unlink()
    hero_dir.mkdir(parents=True, exist_ok=True)
    # Keep at most one full-resolution frame per worker, even on long walkthroughs.
    def save_hero(hero):
        frame = extract_frame(video, hero["t_sec"])
        if frame is None:
            return
        hero["file"] = f"hero_{hero['segment']}_{hero['rank']}_t{hero['t_sec']:05.1f}s.jpg"
        hero["path"] = str(hero_dir / hero["file"])
        with frame:
            frame.save(hero["path"], quality=92)

    with ThreadPoolExecutor(max_workers=min(4, os.cpu_count() or 2)) as pool:
        list(pool.map(save_hero, heroes))
    return {
        "video": info,
        "event_source": source,
        "events": events,
        "strip_fps": STRIP_FPS,
        "strip_frames": STRIP_FRAMES,
        "doorway_strips": strips,
        "events_without_strip": skipped,
        "hero_frames": [h for h in heroes if "file" in h],
        "sharpness_median": round(float(np.median(scan["sharpness"])), 1) if len(scan["sharpness"]) else None,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--video", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--events", type=Path, help="colmap_evidence.json from colmap_plan.py; omit to detect visually")
    ap.add_argument("--max-strips", type=int, default=32)
    ap.add_argument("--every", type=float, help="only lay out the whole walk, one frame in this many seconds")
    ap.add_argument("--range", action="append", default=[], help="only cut a strip from-to, in seconds")
    args = ap.parse_args(argv)
    if args.every is not None or args.range:
        spans = [tuple(float(v) for v in text.split("-")) for text in args.range]
        if any(len(s) != 2 or s[1] <= s[0] for s in spans) or (args.every is not None and args.every <= 0):
            ap.error("--range is from-to in seconds, --every a positive number of seconds")
        made = build_sequence(args.video, args.out, args.every) if args.every else []
        for path in made + build_ranges(args.video, args.out, spans):
            print("LOOK", path)
        return 0
    events = segments = None
    if args.events:
        evidence = json.loads(args.events.read_text())
        events = evidence["events"]
        segments = [{"id": c["cluster_id"], "t_start": c["time_range_sec"][0], "t_end": c["time_range_sec"][1]} for c in evidence["clusters"]]
    result = extract_evidence(args.video, args.out, events, segments, args.max_strips)
    (args.out / "doorway_clips.json").write_text(json.dumps(result, indent=2, ensure_ascii=False))
    print(f"DOORWAY_CLIPS_OK strips={len(result['doorway_strips'])} heroes={len(result['hero_frames'])} source={result['event_source']} -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
