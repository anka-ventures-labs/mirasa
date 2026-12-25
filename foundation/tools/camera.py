"""Work out where a photo was taken from, by marking things in it that the build already knows.

    python -m foundation.tools.camera <marks.json> --build <build> --media <folder> --out <folder>

Each mark names one point three times over: what it is, where it is in the home, and where it is
in the picture. The answer is the eye, the direction and the angle of view, each with its
uncertainty, and any length that was left open, such as the height of a shelf. <out> receives
poses.json for the player's ``--poses`` and one marked copy of each picture. Both are private.
The format and an example are in foundation/tools/README.md.
"""

import argparse
import io
import json
import re
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageOps

PIXELS = 4 / 1200  # A careful mark, as a share of the picture's width.
EYE = 1.45, 0.3  # Height of a hand-held camera, and how far it strays. Metres.
ROLL = 0.05  # radians
VIEW = np.log(0.62), 0.35  # Focal length over the longer side, phone to wide listing lens.
SETTLED = 0.25  # metres of doubt about the eye that still make a fair comparison
WORDS = {"min": 0, "mid": 0.5, "max": 1}
REFERENCE = re.compile(r"([\w-]+)(?:/([\w-]+))?\.(min|mid|max)$")


def axes(yaw, pitch, roll):
    """Rows: right, up and forward of the camera. Yaw turns right from -Z."""
    cy, sy, cp, sp, cr, sr = (f(a) for a in (yaw, pitch, roll) for f in (np.cos, np.sin))
    forward = np.array([sy * cp, sp, -cy * cp])
    side = np.array([cy, 0, sy])
    up = np.cross(side, forward)
    return np.array([side * cr + up * sr, up * cr - side * sr, forward])


def project(q, points, size):
    d = (points - q[:3]) @ axes(*q[3:6]).T
    z = np.maximum(d[:, 2], 0.05)
    return np.stack([size[0] / 2 + np.exp(q[6]) * d[:, 0] / z, size[1] / 2 - np.exp(q[6]) * d[:, 1] / z], 1)


def slopes(function, q, step=1e-5):
    here = function(q)
    return here, np.stack([(function(q + h) - here) / step for h in np.eye(len(q)) * step], 1)


def descend(errors, q, rounds=300):
    """Levenberg and Marquardt's least squares."""
    damping = 1.0
    e, slope = slopes(errors, q)
    for _ in range(rounds):
        normal = slope.T @ slope
        step = np.linalg.solve(normal + damping * np.diag(np.diag(normal) + 1e-9), -slope.T @ e)
        new = errors(q + step)
        if new @ new < e @ e:
            gain = e @ e - new @ new
            q, damping = q + step, damping * 0.4
            e, slope = slopes(errors, q)
            if gain < 1e-10 * (1 + e @ e):
                break
        else:
            damping *= 4
            if damping > 1e12:
                break
    return q, e @ e


class Photo:
    """One picture's marks. A coordinate is a number or the name of an unknown length."""

    def __init__(self, size, points, unknown=None, box=None, eye=None, fov=None):
        self.size, self.points, self.box, self.eye = size, points, box, eye
        self.unknown = unknown or {}
        self.names = list(self.unknown)
        self.marks = np.array([[np.nan if c is None else c for c in p[1]] for p in points], float) * size
        used = {c for at, _ in points for c in at if isinstance(c, str)}
        if used != set(self.names):
            raise ValueError(f"unknown lengths and marks disagree about {sorted(used ^ set(self.names))}")
        if len(points) < 4:
            raise ValueError("mark at least four points")
        # The eye, two directions and the marks' own unknowns must come from the picture.
        need = 5 + len(self.names)
        have = int(np.isfinite(self.marks).sum())
        # Without one to spare a wrong mark could not show.
        if have <= need:
            raise ValueError(f"{have} measurements for {need} unknowns: mark more points or leave fewer lengths open")
        focal = VIEW if fov is None else (np.log(size[1] / 2 / np.tan(np.radians(fov) / 2) / max(size)), 0.02)
        self.prior = np.array([0, EYE[0], 0, 0, 0, 0, focal[0] + np.log(max(size)), *(self.unknown[n][0] for n in self.names)])
        reach = [np.inf, np.inf]
        if box is not None:
            self.prior[[0, 2]], reach = np.mean(box, 0), np.ptp(box, 0) / 2 + 0.3
        doubt = np.array([reach[0], EYE[1], reach[1], np.inf, np.inf, ROLL, focal[1], *(self.unknown[n][1] for n in self.names)])
        if eye is not None:
            self.prior[:3], doubt[:3] = eye, 0.4
        self.weight = 1 / doubt

    def world(self, q):
        """The marked points, with the unknown lengths filled in from ``q``."""
        return np.array([[q[7 + self.names.index(c)] if isinstance(c, str) else c for c in at] for at, _ in self.points], float)

    def errors(self, q, keep=None):
        e = (project(q, self.world(q), self.size) - self.marks) / (PIXELS * max(self.size))
        if keep is not None:
            e = e[keep]
        return np.r_[e[np.isfinite(e)], (q - self.prior) * self.weight]

    def starts(self):
        """Guesses all over the room, each looking at the middle of what was marked."""
        middle = self.world(self.prior).mean(0)
        if self.eye is not None:
            eyes = [self.eye]
        elif self.box is not None:
            (x0, z0), (x1, z1) = self.box
            eyes = [(x0 + (x1 - x0) * u, EYE[0], z0 + (z1 - z0) * v) for u in (0.1, 0.5, 0.9) for v in (0.1, 0.5, 0.9)]
        else:
            eyes = [middle + (r * np.cos(a), 0, r * np.sin(a)) for r in (2, 4) for a in np.arange(8) * np.pi / 4]
        for eye in eyes:
            q = self.prior.copy()
            q[:3] = eye
            d = middle - eye
            q[3:5] = np.arctan2(d[0], -d[2]), np.arctan2(d[1], np.hypot(d[0], d[2]))
            yield q

    def solve(self):
        found = sorted((descend(self.errors, q) for q in self.starts()), key=lambda f: f[1])
        q, cost = found[0]
        # A second place that explains the marks as well means that they do not settle it.
        rivals = [p for p, c in found if c < cost + 4 and np.linalg.norm(p[:3] - q[:3]) > SETTLED]
        e, slope = slopes(self.errors, q)
        marks = int(np.isfinite(self.marks).sum())
        spare = max(1, marks - 5 - len(self.names))
        scale = max(1.0, float(e[:marks] @ e[:marks]) / spare)
        self.q, self.spread = q, np.linalg.pinv(slope.T @ slope) * scale
        self.miss = np.linalg.norm(np.nan_to_num(project(q, self.world(q), self.size) - self.marks), axis=1)
        doubt = np.sqrt(np.diag(self.spread))
        behind = [i for i, p in enumerate(self.world(q)) if (p - q[:3]) @ axes(*q[3:6])[2] < 0.05]
        notes = [f"mark {i + 1} is behind the camera" for i in behind]
        if rivals:
            notes.append(f"another eye near {np.round(rivals[0][:3], 2).tolist()} fits as well: say which room, or mark something nearer")
        if max(doubt[0], doubt[2]) > SETTLED:
            notes.append("the eye is not settled: mark things at other distances, near ones above all")
        notes += self.suspect(cost)
        for name, d in zip(self.names, doubt[7:]):
            if d > 0.8 * self.unknown[name][1]:
                notes.append(f"the marks say nothing about {name}: it stays at the guess")
        look = q[:3] + axes(*q[3:6])[2] * 3
        return dict(
            eye=np.round(q[:3], 3).tolist(),
            target=np.round(look, 3).tolist(),
            fov=round(self.fov(q[6]), 1),
            roll_deg=round(float(np.degrees(q[5])), 1),
            eye_doubt=np.round(doubt[:3], 3).tolist(),
            unknown={n: [round(float(q[7 + i]), 3), round(float(doubt[7 + i]), 3)] for i, n in enumerate(self.names)},
            miss_percent=np.round(self.miss / max(self.size) * 100, 2).tolist(),  # of the longer side, mark by mark
            notes=notes,
        )

    def fov(self, log_focal):
        return float(np.degrees(2 * np.arctan(self.size[1] / 2 / np.exp(log_focal))))

    def suspect(self, cost):
        """Name one mark if everything else agrees much better without it."""
        spare = int(np.isfinite(self.marks).sum()) - 5 - len(self.names)
        if spare < 4 or cost < 3 * spare:
            return []
        without = []
        for i in range(len(self.points)):
            keep = np.arange(len(self.points)) != i
            without.append((descend(lambda q: self.errors(q, keep), self.q.copy())[1], i))
        without.sort()
        if without[0][0] < cost / 4 and without[0][0] < without[1][0] / 2:
            return [f"mark {without[0][1] + 1} contradicts the others: check the place in the picture and the thing it names"]
        return ["the marks do not agree with the build: look at the marked picture, something is misplaced or mismeasured"]

    def measure(self, mark, axis, value):
        """Where the line of sight through a pixel meets the plane ``axis = value``, and the doubt."""

        def hit(q):
            x, y = (mark[0] - 0.5) * self.size[0], (0.5 - mark[1]) * self.size[1]
            ray = np.array([x, y, np.exp(q[6])]) @ axes(*q[3:6])
            return q[:3] + ray * (value - q[axis]) / ray[axis]

        at, slope = slopes(hit, self.q)
        if (at - self.q[:3]) @ axes(*self.q[3:6])[2] <= 0:
            raise ValueError("that plane is not in front of the camera at this pixel")
        return at, np.sqrt(np.maximum(np.diag(slope @ self.spread @ slope.T), 0))


class Home:
    """Names and places from a build, a draft included."""

    def __init__(self, build):
        from foundation import verify
        from foundation.kit import gates

        web = Path(build) / "web"
        self.frame = json.loads((web / "unit_frame.json").read_text())
        nodes, digest = verify.load_glb(web / "unit.glb")
        self.points = gates.spans(build, nodes, digest)
        self.features = json.loads((Path(build) / "semantics.json").read_text())["owners"]
        self.openings = {o["id"]: o for o in self.frame["openings"]}

    def box(self, name, feature=None):
        # An angled room has several parts of one name.
        parts = [r for r in self.frame["rooms"] if r["id"] == name and not feature]
        if parts:
            low, high = np.min([r["min"] for r in parts], 0), np.max([r["max"] for r in parts], 0)
            return np.array([[low[0], parts[0]["floor_y"], low[1]], [high[0], self.frame["ceiling_height"], high[1]]])
        if name not in self.features or (feature and feature not in self.features[name]):
            raise ValueError(f"the build has no {name}{'/' + feature if feature else ''}")
        parts = [feature] if feature else self.features[name]
        cloud = np.concatenate([p for p in (self.points(name, f) for f in parts) if p is not None])
        box = np.stack([cloud.min(0), cloud.max(0)])
        if name in self.openings and not feature:
            # The frame's own width, without the curtain or the trim around it.
            o = self.openings[name]
            along = 2 if o["wall_axis"] == "x" else 0
            box[:, along] = o["center"] - o["width"] / 2, o["center"] + o["width"] / 2
        return box

    def place(self, at, unknown):
        """Replace each "thing.max" by its number. Names of unknown lengths stay."""
        if len(at) != 3:
            raise ValueError(f"a place needs x, y and z: {at}")
        out = []
        for axis, c in enumerate(at):
            if isinstance(c, str) and c not in unknown:
                match = REFERENCE.match(c)
                if not match:
                    raise ValueError(f"{c} is neither a length listed as unknown nor a name with .min, .mid or .max")
                low, high = self.box(match[1], match[2])[:, axis]
                c = float(low + (high - low) * WORDS[match[3]])
            out.append(c)
        return out


def fraction(mark, blank=False):
    if len(mark) != 2 or not all((c is None and blank) or (c is not None and 0 <= c <= 1) for c in mark) or mark == [None, None]:
        raise ValueError(f"a mark is a share of the upright picture's width and height, each from 0 to 1: {mark}")
    return mark


def picture(item, media):
    path = Path(media) / item["file"]
    if "at" in item:
        from foundation.tools.poster import video_frame

        return Image.open(io.BytesIO(video_frame(path, item["at"]))).convert("RGB")
    with Image.open(path) as im:
        return ImageOps.exif_transpose(im).convert("RGB")


def draw(image, photo):
    """Blue ring: the mark. Red cross: where the build puts it for this camera."""
    out = image.copy()
    pen, r = ImageDraw.Draw(out), max(4, max(image.size) // 160)
    width = max(1, r // 3)
    for i, ((x, y), (u, v)) in enumerate(zip(photo.marks, project(photo.q, photo.world(photo.q), photo.size))):
        x, y = (u if np.isnan(x) else x), (v if np.isnan(y) else y)
        pen.ellipse([x - r, y - r, x + r, y + r], outline=(20, 90, 255), width=width)
        pen.line([x, y, u, v], fill=(255, 40, 40), width=width)
        for s in (1, -1):
            pen.line([u - r, v - r * s, u + r, v + r * s], fill=(255, 40, 40), width=width)
        pen.text((x + r * 1.5, y - r * 1.5), str(i + 1), fill=(255, 255, 0), stroke_width=2, stroke_fill=(0, 0, 0), font_size=r * 3)
    return out


def run(marks, build, media, out):
    home, out = Home(build), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    poses, report = [], {}
    for item in marks["photos"]:
        name, unknown = item["name"], item.get("unknown", {})
        if not re.fullmatch(r"[\w-]+", name) or name in report:
            raise ValueError(f"each photo needs a short name of its own: {name}")
        try:
            image = picture(item, media)
            points = [(home.place(p["at"], unknown), fraction(p["mark"], blank=True)) for p in item["points"]]
            box = home.box(item["room"])[:, [0, 2]] if "room" in item else None
            photo = Photo(image.size, points, unknown, box, item.get("eye"), item.get("fov"))
            found = photo.solve()
            asked = []
            for q in item.get("measure", []):
                (axis, value), = q["on"].items()
                index = "xyz".index(axis)
                value = home.place([value if i == index else 0 for i in range(3)], {})[index]
                at, doubt = photo.measure(fraction(q["mark"]), index, value)
                asked.append(dict(what=q["what"], at=np.round(at, 3).tolist(), doubt=np.round(doubt, 3).tolist()))
        except ValueError as problem:
            raise ValueError(f"{name}: {problem}") from None
        found["measured"] = asked
        found["marks"] = [p.get("what", f"mark {i + 1}") for i, p in enumerate(item["points"])]
        report[name] = found
        poses.append([name, found["eye"], found["target"], found["fov"]])
        draw(image, photo).save(out / f"{name}.jpg", quality=88)
    (out / "poses.json").write_text(json.dumps(poses, indent=1) + "\n")
    (out / "cameras.json").write_text(json.dumps(report, indent=1, ensure_ascii=False) + "\n")
    return report


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("marks", type=Path)
    p.add_argument("--build", type=Path, required=True)
    p.add_argument("--media", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args()
    try:
        report = run(json.loads(a.marks.read_text()), a.build, a.media, a.out)
    except ValueError as problem:
        raise SystemExit(f"CAMERA_FAILED {problem}") from None
    for name, r in report.items():
        d = r["eye_doubt"]
        print(f"{name}: eye {r['eye']} within {max(d):.2f} m, target {r['target']}, fov {r['fov']}, worst mark {max(r['miss_percent'])}%")
        for n, (value, doubt) in r["unknown"].items():
            print(f"  {n} = {value} within {doubt}")
        for m in r["measured"]:
            print(f"  {m['what']}: {m['at']} within {max(m['doubt'])}")
        for i in np.argsort(r["miss_percent"])[::-1][:3] if r["notes"] else []:
            print(f"  mark {i + 1} ({r['marks'][i]}) misses by {r['miss_percent'][i]}%")
        for note in r["notes"]:
            print(f"  LOOK {note}")
    print(f"CAMERA_OK {len(report)} photo(s), {sum(bool(r['notes']) for r in report.values())} to look at")


if __name__ == "__main__":
    main()
