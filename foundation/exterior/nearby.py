"""Measure the buildings that a listing's photos show through its windows.

    python -m foundation.exterior.nearby <marks.json> --poses <poses.json> --media <folder> --out <exterior.json>

A storey is about three metres high everywhere, so the height at which one stands in a photo tells how
far away the building is. What lies on the ground is found from the height of the floor above it. The photo's camera must be known: ``foundation/tools/camera.py`` finds it and
writes poses.json. The result is a ``massing`` for exterior.json, an estimate that calls itself one.
Marks are shares of the upright picture's width and height, as in camera.py. The format is explained in
foundation/exterior/README.md.
"""

import argparse
import json
from math import atan2, degrees, radians, tan
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from .town import width_and_depth

STOREY = 3.1  # metres, floor to floor, in most towers of flats
DEEP = 18.0  # how far back a building goes that shows only its front
GUESS = 15.0  # how far it runs on past the last thing seen, when the picture or a curtain cuts it off
COURT = (36.6, 18.3)  # a tennis court with the free space round it, up to its fence
SKEW = 20.0  # degrees between a front and the home's own walls that are still drawn straight


class Camera:
    """A pose of the player: eye, target and the vertical angle of view, without roll."""

    def __init__(self, eye, target, fov, size):
        self.eye = np.array(eye, float)
        forward = np.array(target, float) - self.eye
        self.forward = forward / np.linalg.norm(forward)
        side = np.cross(self.forward, [0, 1, 0])
        self.side = side / np.linalg.norm(side)
        self.up = np.cross(self.side, self.forward)
        self.tall = tan(radians(fov) / 2)
        self.wide = self.tall * size[0] / size[1]

    def ray(self, mark):
        """The horizontal direction through a mark, of length 1, and the climb per metre along it."""
        d = self.forward + self.side * (2 * mark[0] - 1) * self.wide + self.up * (1 - 2 * mark[1]) * self.tall
        flat = np.hypot(d[0], d[2])
        if flat < 1e-6:
            raise ValueError("a mark looks straight up or down")
        return np.array([d[0], d[2]]) / flat, d[1] / flat


def spot(camera, mark, storey):
    """Where a marked run of storeys stands: x and z in the home's metres."""
    (a, climb_a), (b, climb_b) = camera.ray(mark["from"]), camera.ray(mark["to"])
    if degrees(np.arccos(np.clip(a @ b, -1, 1))) > 3:
        raise ValueError("a run of storeys goes straight up one line of the building")
    if abs(climb_a - climb_b) < 1e-4:
        raise ValueError("the two ends of a run of storeys coincide")
    way = (a + b) / np.linalg.norm(a + b)
    return camera.eye[[0, 2]] + way * mark["storeys"] * storey / abs(climb_a - climb_b)


def cross(camera, mark, axis, front):
    """Where the line of sight through a mark meets a front, along the front and in height."""
    way, climb = camera.ray(mark)
    if abs(way[axis]) < 1e-6 or (run := (front - camera.eye[[0, 2]][axis]) / way[axis]) <= 0:
        raise ValueError("a mark does not look at the building's front")
    return camera.eye[[0, 2]][1 - axis] + run * way[1 - axis], camera.eye[1] + run * climb


def measure(building, cameras, drop, storey=STOREY):
    """One building as a box in the home's metres, and what about it is a guess."""
    runs = [(cameras[r["photo"]], r) for r in building["runs"]]
    at = np.array([spot(camera, r, building.get("storey_m", storey)) for camera, r in runs])
    notes = []
    eye = np.mean([camera.eye[[0, 2]] for camera, _ in runs], 0)
    span = max(np.linalg.norm(p - q) for p in at for q in at)
    if span > 4:
        # The front runs along the marked places. It is drawn square to the home.
        line = np.linalg.svd(at - at.mean(0))[2][0]
        axis = int(abs(line[0]) > abs(line[1]))
        turn = degrees(atan2(abs(line[axis]), abs(line[1 - axis])))
        if turn > SKEW:
            notes.append(f"its front stands {turn:.0f} degrees askew and is drawn straight")
    else:
        away = at.mean(0) - eye
        axis = int(abs(away[1]) > abs(away[0]))
        notes.append("one place on the front is marked, so its direction is taken from the home's walls")
    front = float(np.mean(at[:, axis]))
    doubt = float(np.std(at[:, axis]))
    away = 1 if front > eye[axis] else -1
    along = [float(p[1 - axis]) for p in at]
    ends, heights = {}, []
    for name in ("low", "high"):
        if mark := building.get(name):
            ends[name], height = cross(cameras[mark["photo"]], mark["at"], axis, front)
            heights.append(height)
            along.append(ends[name])
    low = ends.get("low", min(along) - GUESS)
    high = ends.get("high", max(along) + GUESS)
    if low >= high:
        raise ValueError(f"{building['name']}: low lies beyond high. They are its ends toward smaller and larger x, or z")
    notes += [f"its {name} end is a guess" for name in ("low", "high") if name not in ends]
    if mark := building.get("top"):
        top = cross(cameras[mark["photo"]], mark["at"], axis, front)[1]
    else:
        seen = [camera.eye[1] + np.linalg.norm(p - camera.eye[[0, 2]]) * max(camera.ray(r["from"])[1], camera.ray(r["to"])[1])
                for (camera, r), p in zip(runs, at)]  # fmt: skip
        top = max([*seen, *heights]) + 30
        notes.append("its height is a guess")
    deep = sorted((front, front + away * building.get("deep_m", DEEP)))
    box = {"xz"[axis]: deep, "xz"[1 - axis]: [low, high], "y": [-drop, max(top, 3 - drop)]}
    if "face" in building:
        box["face"] = building["face"]
    distance = abs(front - eye[axis])
    return box, dict(name=building["name"], distance_m=round(distance, 1), spread_m=round(doubt, 1), guessed=notes)


def on_ground(item, cameras, drop):
    """The corners of a patch on the ground in the home's metres, and how large it comes out."""
    camera, corners = cameras[item["photo"]], []
    for mark in item["at"]:
        way, climb = camera.ray(mark)
        if climb > -0.02:
            raise ValueError(f"{item['kind']}: a corner on the ground lies clearly below the horizon")
        corners.append(camera.eye[[0, 2]] + way * (camera.eye[1] + drop) / -climb)
    corners, notes = np.array(corners), []
    size = np.linalg.norm(np.roll(corners, -1, 0) - corners, axis=1)
    if item["kind"] == "court" and len(corners) == 4:
        long, short = width_and_depth(corners)
        if not (0.8 < long / COURT[0] < 1.25 and 0.7 < short / COURT[1] < 1.4):
            should = (COURT[0] / long + COURT[1] / short) / 2 * (camera.eye[1] + drop) - camera.eye[1]
            notes.append(f"a court in its fence is {COURT[0]:.0f} by {COURT[1]:.0f} m. With --elevation {should:.0f} this one would be too")
    text = f"{item['kind']} on the ground, sides of {', '.join(f'{v:.0f}' for v in size)} m"
    return corners, dict(name=text, guessed=notes)


def run(marks, poses, sizes, drop):
    """The boxes around an anchor, which is the first photo's eye, and a line on each."""
    cameras = {name: Camera(eye, target, fov, sizes[name]) for name, eye, target, fov in poses if name in sizes}
    anchor = np.round(cameras[marks["buildings"][0]["runs"][0]["photo"]].eye, 2)
    boxes, report = [], []
    for building in marks["buildings"]:
        try:
            box, line = measure(building, cameras, drop, marks.get("storey_m", STOREY))
        except KeyError as missing:
            raise ValueError(f"{building['name']}: no pose for photo {missing}") from None
        for key, i in (("x", 0), ("y", 1), ("z", 2)):
            box[key] = [round(float(v - anchor[i]), 1) for v in box[key]]
        boxes.append(box)
        report.append(line)
    return anchor.tolist(), boxes, report


def ground(marks, poses, sizes, drop, anchor):
    """The patches on the ground around the same anchor, and a line on each."""
    cameras = {name: Camera(eye, target, fov, sizes[name]) for name, eye, target, fov in poses if name in sizes}
    items, report = [], []
    for item in marks.get("ground", []):
        corners, line = on_ground(item, cameras, drop)
        kept = {k: item[k] for k in ("roofs", "storeys") if k in item}
        items.append(dict(kind=item["kind"], corners=np.round(corners - np.array(anchor)[[0, 2]], 1).tolist(), **kept))
        report.append(line)
    return items, report


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("marks", type=Path)
    p.add_argument("--poses", type=Path, required=True)
    p.add_argument("--media", type=Path, required=True)
    p.add_argument("--elevation", type=float, required=True, help="height of the home's floor above the ground, in metres")
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args()
    marks = json.loads(a.marks.read_text())
    sizes = {}
    for name, file in marks["photos"].items():
        with Image.open(a.media / file) as im:
            sizes[name] = ImageOps.exif_transpose(im).size
    try:
        poses = json.loads(a.poses.read_text())
        anchor, boxes, report = run(marks, poses, sizes, a.elevation)
        patches, lines = ground(marks, poses, sizes, a.elevation, anchor)
    except ValueError as problem:
        raise SystemExit(f"NEARBY_FAILED {problem}") from None
    spec = json.loads(a.out.read_text()) if a.out.exists() else {}
    kept = {k: spec[k] for k in ("faces", "land", "seen", "note", "ground") if k in spec}
    if patches:
        kept["ground"] = patches
    guessed = "; ".join(f"{r['name']}: {', '.join(r['guessed'])}" for r in report if r["guessed"])
    source = f"Estimated from the height of a storey in {len(marks['photos'])} photo(s)." + (f" {guessed}." if guessed else "")
    spec = dict(schema="mirasa.unit-exterior/1", mode="massing", anchor=anchor, source=source[:600], boxes=boxes, **kept)
    a.out.write_text(json.dumps(spec, indent=1, ensure_ascii=False) + "\n")
    for r in report:
        print(f"{r['name']}: {r['distance_m']} m away, marks agree within {r['spread_m']} m")
        for note in r["guessed"]:
            print(f"  LOOK {note}")
    for r in lines:
        print(r["name"], *(f"\n  LOOK {note}" for note in r["guessed"]))
    print(f"NEARBY_OK {len(boxes)} building(s)")


if __name__ == "__main__":
    main()
