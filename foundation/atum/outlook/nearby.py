"""Measure the buildings that photographs taken inside show through the windows, and what lies on the ground below them.

A storey is about three metres high everywhere, so the height at which some storeys stand in a photograph tells how
far away the building is. What lies on the ground is found from the height of the floor above it. This module solves no camera:
``tools/solids/measured.py`` and ``tools/vehicles/photos.py`` do that from marked corners, here of the room. ``Camera.of`` takes theirs.

    cameras = {name: Camera.of(solved) for name, solved in got.cameras.items()}
    anchor, boxes, said = run(marks, cameras, None, 45)            # the floor, y = 0, is 45 m above the ground
    patches, more = ground(marks, cameras, None, 45, anchor)
    plan = dict(anchor=anchor, height=45 + anchor[1], boxes=boxes, ground=patches)

Marks are shares of the upright picture's width and height, from its top left. README.md explains their format. The result is an estimate, and
each line of ``said`` tells what in it is ``guessed``.
"""

from math import atan2, degrees, radians, tan

import numpy as np

from .town import width_and_depth

STOREY = 3.1  # metres, floor to floor, in many blocks of flats. Give storey_m where it is known
DEEP = 18.0  # how far back a building goes that shows only its front
GUESS = 15.0  # how far it runs on past the last thing seen, when the picture or a curtain cuts it off
COURT = (36.6, 18.3)  # a tennis court with the free space round it, up to its fence
SKEW = 20.0  # degrees between a front and the room's own walls that are still drawn straight


class Camera:
    """Eye, target and the vertical angle of view in degrees, without roll."""

    def __init__(self, eye, target, fov, size):
        self.eye = np.array(eye, float)
        forward = np.array(target, float) - self.eye
        self.forward = forward / np.linalg.norm(forward)
        side = np.cross(self.forward, [0, 1, 0])
        self.side = side / np.linalg.norm(side)
        self.up = np.cross(self.side, self.forward)
        self.tall = tan(radians(fov) / 2)
        self.wide = self.tall * size[0] / size[1]

    @classmethod
    def of(cls, solved):
        """The same from a solved ``tools.vehicles.photos.Camera``, with its roll and the bend of its lens."""
        self = cls.__new__(cls)
        self.eye, size = np.array(solved.place, float), np.array(solved.size, float)
        self.way = lambda mark: solved.sight([np.array(mark, float) * size])[0]
        return self

    def way(self, mark):
        return self.forward + self.side * (2 * mark[0] - 1) * self.wide + self.up * (1 - 2 * mark[1]) * self.tall

    def ray(self, mark):
        """The horizontal direction through a mark, of length 1, and the climb per metre along it."""
        d = self.way(mark)
        flat = np.hypot(d[0], d[2])
        if flat < 1e-6:
            raise ValueError("a mark looks straight up or down")
        return np.array([d[0], d[2]]) / flat, d[1] / flat


def spot(camera, mark, storey):
    """Where a marked run of storeys stands: x and z in the room's metres."""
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
    """One building as a box in the room's metres, and what about it is a guess."""
    runs = [(cameras[r["photo"]], r) for r in building["runs"]]
    at = np.array([spot(camera, r, building.get("storey_m", storey)) for camera, r in runs])
    notes = []
    eye = np.mean([camera.eye[[0, 2]] for camera, _ in runs], 0)
    span = max(np.linalg.norm(p - q) for p in at for q in at)
    if span > 4:
        # The front runs along the marked places. It is drawn square to the room.
        line = np.linalg.svd(at - at.mean(0))[2][0]
        axis = int(abs(line[0]) > abs(line[1]))
        turn = degrees(atan2(abs(line[axis]), abs(line[1 - axis])))
        if turn > SKEW:
            notes.append(f"its front stands {turn:.0f} degrees askew and is drawn straight")
    else:
        away = at.mean(0) - eye
        axis = int(abs(away[1]) > abs(away[0]))
        notes.append("one place on the front is marked, so its direction is taken from the room's walls")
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
    """The corners of a patch on the ground in the room's metres, and how large it comes out."""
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
            notes.append(f"a court in its fence is {COURT[0]:.0f} by {COURT[1]:.0f} m. With the floor {should:.0f} m above the ground this one would be too")
    text = f"{item['kind']} on the ground, sides of {', '.join(f'{v:.0f}' for v in size)} m"
    return corners, dict(name=text, guessed=notes)


def known(poses, sizes):
    """Cameras by name, from themselves or from rows of name, eye, target and angle with the ``sizes`` of the pictures."""
    if isinstance(poses, dict):
        return poses
    return {name: Camera(eye, target, fov, sizes[name]) for name, eye, target, fov in poses if name in sizes}


def run(marks, poses, sizes, drop):
    """The boxes around an anchor, which is the first photo's eye, and a line on each. ``drop`` is how far the ground lies below y = 0."""
    cameras = known(poses, sizes)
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
    cameras = known(poses, sizes)
    items, report = [], []
    for item in marks.get("ground", []):
        corners, line = on_ground(item, cameras, drop)
        kept = {k: item[k] for k in ("roofs", "storeys") if k in item}
        items.append(dict(kind=item["kind"], corners=np.round(corners - np.array(anchor)[[0, 2]], 1).tolist(), **kept))
        report.append(line)
    return items, report
