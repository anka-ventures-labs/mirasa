"""Find the camera poses and distances that a photographed view needs.

    python -m foundation.exterior.align solve --photo <still> --lines <lines.json>
    python -m foundation.exterior.align grid  --unit units/<id> --media <folder> --out <png> [--source pan --frame 12] [--at 640,300 ...]
    python -m foundation.exterior.align track --unit units/<id> --media <folder> --source pan --frames 5-25 [--focal 500-950]

    python -m foundation.exterior.align side  --unit units/<id> --media <folder> --side 0 --frames 14-88 --out <png> [--frame 76 --horizon 254]

`solve` finds a still's camera from edges that are straight and square in the world. `grid`
draws what exterior.json claims over the picture, and measures any pixel. `track` follows a
pan or tilt from one roughly placed frame and prints the rest, and can find the video's
focal length. `side` does it for another side of the home, filmed past louvres or rails: it
squares one frame to the bars, follows the rest, and draws the strip without the bars.
All four only read. The pictures they write are private.
"""

import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageOps

from . import pano, project
from .project import Camera

AXES = {"vertical": (0, 1, 0), "out": (0, 0, 1), "across": (1, 0, 0)}
STEP = 0.15  # degrees per texel of the strip that frames are matched on
CLEAR = 8  # least score of a match, in deviations of its noise


def rays(points, size, f, k):
    """Camera-space directions of pixels, the inverse of Camera.pixels."""
    x = (points[..., 0] - size[0] / 2 + 0.5) / f
    y = (points[..., 1] - size[1] / 2 + 0.5) / f
    u, v = x, y
    for _ in range(20):
        r2 = u * u + v * v
        g = 1 + k[0] * r2 + k[1] * r2 * r2
        u, v = x / g, y / g
    return np.stack([u, -v, -np.ones_like(u)], -1)


def solve(size, lines, focal=None):
    """Least-squares pose, and focal length if it is not given, from marked straight edges.

    Each edge spans a plane with the eye. An edge along a world axis has that axis in its
    plane. Returns the camera fields and the error in pixels, edge by edge."""
    ends, axis = [], []
    for name, group in lines.items():
        for line in group:
            ends.append(np.reshape(line, (2, 2)))
            axis.append(AXES[name])
    ends, axis = np.array(ends, float), np.array(axis, float)
    kinds = [k for k in lines if lines[k]]
    if len(lines.get("vertical", [])) < 2 or len(kinds) < 2 or len(ends) < (3 if focal else 5):
        raise ValueError("Mark at least two vertical edges and three more that run out from the building or across it")

    def errors(p):
        f = focal or np.exp(p[3])
        q = rays(ends, size, f, (0, 0)) @ project.turn(*p[:3]).T
        n = np.cross(q[:, 0], q[:, 1])
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
        return (n * axis).sum(1) * f

    best = None
    for pitch in (-60, -35, -12, 8):
        for yaw in (-40, 0, 40):
            p = np.array([yaw, pitch, 0, np.log(0.7 * max(size))][: 3 if focal else 4], float)
            damp, e = 1.0, errors(p)
            for _ in range(80):
                step = np.array([0.01, 0.01, 0.01, 1e-4])[: len(p)]
                J = np.stack([(errors(p + s) - e) / s.max() for s in np.diag(step)], 1)
                A = J.T @ J
                move = np.linalg.solve(A + damp * np.diag(np.diag(A) + 1e-9), -J.T @ e)
                after = errors(p + move)
                if after @ after < e @ e:
                    p, e, damp = p + move, after, damp * 0.4
                else:
                    damp *= 4
                if damp > 1e12 or abs(move).max() < 1e-7:
                    break
            sane = abs(p[1]) < 85 and abs(p[2]) < 30 and abs(p[0]) < 80
            if sane and (focal or 0.3 < np.exp(p[3]) / max(size) < 4) and (best is None or e @ e < best[1] @ best[1]):
                best = p, e
    if best is None:
        raise ValueError("No camera fits these edges. Check which group each one is in")
    p, e = best
    camera = dict(size=list(size), focal_px=round(float(focal or np.exp(p[3])), 1),
                  yaw_deg=round(float(p[0]), 3), pitch_deg=round(float(p[1]), 3), roll_deg=round(float(p[2]), 3))
    return camera, e


def world(camera, points):
    """World directions of pixels."""
    d = rays(np.asarray(points, float), camera.size, camera.f, camera.k) @ camera.R.T
    return d / np.linalg.norm(d, axis=-1, keepdims=True)


def measure(spec, camera, point):
    """What one pixel is: an angle for the skyline, and metres on the planes of the spec."""
    d = world(camera, point)
    said = dict(pixel=list(point), azimuth=round(float(np.degrees(np.arctan2(d[0], -d[2]))), 2),
                elevation=round(float(np.degrees(np.arcsin(d[1]))), 2))
    if d[1] < -0.01:
        x, _, z = d * spec["drop_m"] / -d[1]
        said["ground"] = dict(x=round(float(x), 1), z=round(float(z), 1))
    for wing in spec["wings"]:
        if d[0] * wing["x"] > 0.01:
            _, y, z = d * wing["x"] / d[0]
            said[f"wing {wing['side'] if 'side' in wing else wing['x']}"] = dict(y=round(float(y), 1), z=round(float(z), 1))
    return said


def grid(spec, image, camera):
    """The picture with the horizon, the ground in metres and the wings of the spec drawn on it."""
    im = Image.fromarray(np.round(pano.encoded(image)).astype("u1"))
    pen = ImageDraw.Draw(im)

    def path(points, colour, width=1, label=None):
        u, v, ok = camera.pixels(np.asarray(points, float))
        for i in np.flatnonzero(ok[:-1] & ok[1:]):
            pen.line([(u[i], v[i]), (u[i + 1], v[i + 1])], fill=colour, width=width)
        shown = np.flatnonzero(ok)
        if label and len(shown):
            i = shown[len(shown) // 2]
            pen.text((u[i] + 3, v[i] + 1), label, fill=colour, stroke_width=1, stroke_fill=(0, 0, 0))

    sweep = np.arange(-90, 90.1, 0.5)
    for e in range(-80, 41, 10):
        path(project.directions(sweep, np.full_like(sweep, e)), (255, 220, 60), 3 if not e else 1, "horizon" if not e else f"{e} deg")
    drop, far = -spec["drop_m"], np.linspace(-200, 0, 401)
    for x in range(-60, 61, 10):
        path(np.stack([np.full_like(far, x), np.full_like(far, drop), far], 1), (90, 235, 150), 1, f"x {x}")
    side = np.linspace(-60, 60, 241)
    for z in range(-200, 1, 10):
        path(np.stack([side, np.full_like(side, drop), np.full_like(side, z)], 1), (90, 235, 150), 1, f"z {z}" if z % 20 == 0 else None)
    for wing in spec["wings"]:
        x, (z0, z1), low, high = wing["x"], wing["z"], wing["base_y"], wing["top_y"]
        along, up = np.linspace(z0, z1, 200), np.linspace(low, high, 200)
        for y in np.arange(wing["podium_y"], high, wing["storey_m"]):
            path(np.stack([np.full(200, x), np.full(200, y), along], 1), (255, 120, 200))
        for z in {z0, z1, *(edge for bay in wing["bays"] for edge in bay["z"])}:
            path(np.stack([np.full(200, x), up, np.full(200, z)], 1), (120, 200, 255))
    for rect in spec["ground"].values():
        for wall in rect.get("walls", []):
            foot = [(x, drop, z) for x, z in wall["line"]]
            path(np.concatenate([np.linspace(a, b, 60) for a, b in zip(foot, foot[1:])]), (255, 90, 80), 3)
    return im


def track(shots, still, focal=None, say=print):
    """Poses of a clip's frames. ``shots`` is [(index, image, camera or None)] with one placed.

    Outward from the placed frame: each is matched with the still and with what is known."""
    azimuth, elevation = (-75, 75), (-60, 40)
    size = int((azimuth[1] - azimuth[0]) / STEP), int((elevation[1] - elevation[0]) / STEP)
    dirs = project.strip(azimuth, elevation, size)

    def spread(image, camera):
        u, v, ok = camera.pixels(dirs)
        return project.sample(image.mean(2, keepdims=True), u, v)[..., 0], ok

    base, known = spread(*still)
    home = next(i for i, s in enumerate(shots) if s[2])

    def match(image, camera, reference, seen):
        return project.register(image, camera, reference, seen, azimuth, elevation, dirs=dirs)

    if focal:
        scale = []
        for f in np.geomspace(*focal, 13):
            cam = shots[home][2]
            got, score = match(shots[home][1], Camera(cam.size, f, cam.k, *cam.pose), base, known)
            scale.append((score, f))
            say(f"focal {f:.0f}: score {score:.1f}")
        k = max(range(len(scale)), key=lambda i: scale[i][0])
        f = scale[k][1]
        if 0 < k < len(scale) - 1:
            # The peak of a parabola through the best three, on the geometric steps.
            lo, mid, hi = (scale[i][0] for i in (k - 1, k, k + 1))
            f *= (scale[k + 1][1] / f) ** (0.5 * (lo - hi) / (lo - 2 * mid + hi))
        say(f"focal length {f:.0f}")
        shots = [(i, im, cam and Camera(cam.size, f, cam.k, *cam.pose)) for i, im, cam in shots]
    found = {}
    for order in (range(home, len(shots)), range(home - 1, -1, -1)):
        last = found[shots[home][0]][0] if found else shots[home][2]
        for i in order:
            index, image, _ = shots[i]
            camera, score = match(image, last, base, known)
            if score < CLEAR:
                say(f"frame {index}: no match ({score:.1f}). Stopped here")
                break
            found[index] = camera, score
            last = camera
            grey, ok = spread(image, camera)
            both, new = ok & known, ok & ~known
            grey = grey * (np.median(base[both]) / max(np.median(grey[both]), 1e-4)) if both.any() else grey
            base, known = np.where(new, grey, base), known | ok
    return found


# ---------- a clip that looks out past bars ----------

def rungs(image, dark):
    """The long straight edges of bars that run across a frame, as pixel ends."""
    grey = pano.encoded(image) @ pano.GREY
    solid = project.blur((grey < dark).astype("f4"), 1) > 0.5
    trails = []
    for x in range(4, grey.shape[1] - 4, 8):
        step = np.diff(solid[:, x].astype(int))
        for y in np.flatnonzero(step):
            near = []
            for trail in trails:
                at = trail["at"]
                if trail["step"] != step[y] or at[-1][0] < x - 24:
                    continue
                lean = 0 if len(at) < 4 else np.polyfit(*np.array(at[-8:], float).T, 1)[0]
                off = abs(y - at[-1][1] - lean * (x - at[-1][0]))
                if off < 4:
                    near.append((off, len(near), trail))
            if near:
                min(near)[2]["at"].append((x, y))
            else:
                trails.append(dict(step=step[y], at=[(x, y)]))
    lines = []
    for trail in trails:
        at = np.array(trail["at"], float)
        if len(at) < 0.5 * grey.shape[1] / 8:
            continue
        a, b = np.polyfit(at[:, 0], at[:, 1], 1)
        if abs(at[:, 1] - a * at[:, 0] - b).max() < 4:
            lines.append([[at[0, 0], a * at[0, 0] + b], [at[-1, 0], a * at[-1, 0] + b]])
    return np.array(lines).reshape(-1, 2, 2)


def square_to(image, focal, dark, horizon):
    """The pose of a frame that looks out past level bars, and its error in pixels.

    The bars lie along the wall, so the point they run to gives the heading and the roll.
    Their tilt hides in the view: ``horizon`` is its row in the frame's middle column."""
    size = image.shape[1], image.shape[0]
    edges = rungs(image, dark)
    if len(edges) < 4:
        raise ValueError("Fewer than four long bars. Place this frame by hand")
    q = rays(edges, size, focal, (0, 0))
    pitch = -np.degrees(np.arctan((size[1] / 2 - 0.5 - horizon) / focal))
    best = np.inf, 0.0, 0.0
    for span, step in ((60, 2), (4, 0.25), (0.5, 0.05)):
        _, yaw0, roll0 = best
        for yaw in np.arange(yaw0 - span, yaw0 + span + step / 2, step):
            for roll in np.arange(roll0 - min(span, 12), roll0 + min(span, 12) + step / 2, step):
                n = np.cross(*(q @ project.turn(yaw, pitch, roll).T).transpose(1, 0, 2))
                n /= np.linalg.norm(n, axis=1, keepdims=True)
                best = min(best, (float(np.sqrt(np.mean((n[:, 0] * focal) ** 2))), yaw, roll))
    return Camera(size, focal, (0, 0), best[1], float(pitch), best[2]), best[0]


def ruled(strip, azimuth, elevation, scale=2):
    """A strip as an upright picture with its degrees marked, to read a wall's grid from."""
    rgb = np.round(pano.encoded(strip[..., :3])).astype("u1")
    if len(rgb) > 512 and rgb.shape[1] < 512:  # stored turned
        rgb = np.swapaxes(rgb, 0, 1)
    im = Image.fromarray(rgb)
    w, h = im.width * scale, im.width * scale * (elevation[1] - elevation[0]) / (azimuth[1] - azimuth[0])
    im = im.resize((w, int(h)))
    pen = ImageDraw.Draw(im)
    for a in range(int(np.ceil(azimuth[0])), int(azimuth[1]) + 1):
        x = (a - azimuth[0]) / (azimuth[1] - azimuth[0]) * w
        pen.line([(x, 0), (x, 6 if a % 5 else 14)], fill=(255, 0, 0))
        if a % 5 == 0:
            pen.text((x + 2, 12), str(a), fill=(255, 0, 0))
    for e in range(int(np.ceil(elevation[0])), int(elevation[1]) + 1):
        y = (elevation[1] - e) / (elevation[1] - elevation[0]) * h
        pen.line([(0, y), (6 if e % 5 else 14, y)], fill=(255, 0, 0))
        if e % 5 == 0:
            pen.text((16, y - 5), str(e), fill=(255, 0, 0))
    return im


PATCH = 9  # half a side of a matched patch, in pixels
ALIKE = 0.8  # least correlation of two views of one patch


def _box_sum(a, k):
    """Exact k x k window sums for every valid top-left corner, via 2D integral image."""
    s = np.pad(a, ((1, 0), (1, 0))).cumsum(0).cumsum(1)
    return s[k:, k:] - s[:-k, k:] - s[k:, :-k] + s[:-k, :-k]


def pairs(a, b, move, reach, count=140):
    """Points of view ``a`` found again in ``b``. Only patches free of bars take part."""
    (grey, clear), (other, open_) = a, b
    n, h, w = PATCH, *grey.shape
    k = 2 * n + 1
    flat = lambda m: project.blur(m.astype("f4"), 3)  # noqa: E731
    dy, dx = np.gradient(flat(grey))
    # The weaker of the two directions of change: corners, not the edges between bars.
    xx, yy, xy = flat(dx * dx), flat(dy * dy), flat(dx * dy)
    worth = (xx + yy) / 2 - np.sqrt(((xx - yy) / 2) ** 2 + xy**2)
    worth = np.where(project.blur(clear.astype("f4"), 2) > 0.999, worth, 0)
    worth[: n + 1] = worth[-n - 1 :] = worth[:, : n + 1] = worth[:, -n - 1 :] = 0
    free_all = _box_sum(open_.astype("i4"), k) == k * k
    other_f = other.astype("f8")
    sum_all = _box_sum(other_f, k)
    sq_all = _box_sum(other_f * other_f, k)
    norm_all = np.sqrt(np.maximum(sq_all - sum_all * sum_all / (k * k), 0.0))
    found = []
    for _ in range(count):
        y, x = np.unravel_index(worth.argmax(), worth.shape)
        if worth[y, x] <= 0:
            break
        worth[max(0, y - 2 * n) : y + 2 * n, max(0, x - 2 * n) : x + 2 * n] = 0
        u, v = (int(round(c)) for c in move(x, y))
        x0, x1 = max(n, u - reach), min(w - n - 1, u + reach)
        y0, y1 = max(n, v - reach), min(h - n - 1, v + reach)
        if x0 >= x1 or y0 >= y1:
            continue
        free = free_all[y0 - n : y1 - n + 1, x0 - n : x1 - n + 1]
        if free.sum() < 9:
            continue
        ys, xs = np.nonzero(free)
        want2d = grey[y - n : y + n + 1, x - n : x + n + 1].astype("f8")
        want2d = want2d - want2d.mean()
        want_norm = float(np.linalg.norm(want2d))
        cut = np.s_[y0 - n : y1 + n + 1, x0 - n : x1 + n + 1]
        if len(ys) < 600:
            seen = np.lib.stride_tricks.sliding_window_view(other[cut], (k, k))
            dots = seen[ys, xs].reshape(len(ys), -1) @ want2d.ravel()
        else:
            patch = other_f[cut]
            fh, fw = patch.shape[0] + k - 1, patch.shape[1] + k - 1
            fh = 1 << (fh - 1).bit_length()
            fw = 1 << (fw - 1).bit_length()
            corr = np.fft.irfft2(
                np.fft.rfft2(patch, (fh, fw)) * np.fft.rfft2(want2d[::-1, ::-1], (fh, fw)),
                (fh, fw),
            )
            dots = corr[ys + k - 1, xs + k - 1]
        norms = norm_all[y0 - n + ys, x0 - n + xs]
        score = dots / np.maximum(norms * want_norm, 1e-6)
        best = score.argmax()
        # A second, distant peak means a repeated pattern such as windows or railings.
        far = np.hypot(ys - ys[best], xs - xs[best]) > 6
        if score[best] > ALIKE and not (far.any() and score[far].max() > score[best] - 0.04):
            found.append((x, y, x0 + xs[best], y0 + ys[best]))
    return np.array(found, float).reshape(-1, 4)


def rotation(p, q):
    """The rotation that best carries directions ``p`` onto ``q``."""
    u, _, v = np.linalg.svd(q.T @ p)
    return u @ np.diag([1, 1, np.linalg.det(u @ v)]) @ v


def agree(p, q, focal, slack, rng, tries=400):
    """The largest set of matches that one rotation explains: the far field, not a near wall."""
    # The seed also drives subsequent frames. Preserve the original pair sequence and tie order.
    if not tries:
        return np.zeros(len(p), bool)
    picks = np.array([rng.choice(len(p), 2, replace=False) for _ in range(tries)])
    M = q[picks].transpose(0, 2, 1) @ p[picks]
    u, _, v = np.linalg.svd(M)
    det = np.linalg.det(u @ v)
    u[:, :, 2] *= det[:, None]
    R = u @ v
    fit = np.linalg.norm(p @ R.transpose(0, 2, 1) - q[None], axis=2) * focal < slack
    return fit[int(fit.sum(1).argmax())]


def angles(R):
    """Azimuth, elevation and roll of a camera-to-world rotation, the inverse of turn."""
    out = -R[:, 2]
    yaw = np.degrees(np.arctan2(out[0], -out[2]))
    pitch = np.degrees(np.arcsin(np.clip(out[1], -1, 1)))
    level = project.turn(yaw, pitch, 0)
    return yaw, pitch, np.degrees(np.arctan2(R[:, 0] @ level[:, 1], R[:, 0] @ level[:, 0]))


def follow(shots, dark, say=print):
    """Poses of a clip filmed through bars, from one placed frame. No still is needed.

    Bars move against the view as the camera moves, so they may not take part. Patches of
    the view between them are matched from frame to frame, and all poses solved together."""
    home = next(i for i, s in enumerate(shots) if s[2])
    camera = shots[home][2]
    views = [pano.past_bars(image, dark) for _, image, _ in shots]
    rng = np.random.default_rng(7)
    turns, links = {home: camera.R}, []

    def link(i, j, reach):
        # An unplaced frame probably carries on as the last two did.
        before = turns.get(2 * i - j)
        guess = turns.get(j, turns[i] if before is None else turns[i] @ before.T @ turns[i])

        def move(x, y):
            d = rays(np.array([x, y], float), camera.size, camera.f, camera.k) @ turns[i].T @ guess
            return (np.array([d[0], -d[1]]) / -d[2] * camera.f + np.array(camera.size) / 2 - 0.5)

        got = pairs(views[i], views[j], move, reach)
        if len(got) < 8:
            return 0
        p, q = (rays(got[:, k : k + 2], camera.size, camera.f, camera.k) for k in (0, 2))
        p, q = (v / np.linalg.norm(v, axis=1, keepdims=True) for v in (p, q))
        keep = agree(p, q, camera.f, 3, rng)
        if keep.sum() < 8:
            return 0
        links.append((i, j, p[keep], q[keep]))
        turns.setdefault(j, turns[i] @ rotation(p[keep], q[keep]).T)
        return int(keep.sum())

    for step in (1, -1):
        i = home
        while 0 <= i + step < len(shots):
            n = link(i, i + step, 60)
            if not n:
                say(f"frame {shots[i + step][0]}: too little of the view matches. Stopped here")
                break
            i += step
    for gap in (3, 7):
        for i in sorted(turns):
            if i + gap in turns:
                link(i, i + gap, 14)
    order = [i for i in sorted(turns) if i != home]
    column = {i: 3 * k for k, i in enumerate(order)}
    cross = lambda v: np.stack([np.stack([0 * v[:, 0], v[:, 2], -v[:, 1]], 1),  # noqa: E731
                                np.stack([-v[:, 2], 0 * v[:, 0], v[:, 0]], 1),
                                np.stack([v[:, 1], -v[:, 0], 0 * v[:, 0]], 1)], 1)  # fmt: skip
    for _ in range(12):
        A, b = np.zeros((3 * len(order),) * 2), np.zeros(3 * len(order))
        for i, j, p, q in links:
            a, c = p @ turns[i].T, q @ turns[j].T
            e = a - c
            weight = 1 / (1 + (np.linalg.norm(e, axis=1) * camera.f / 1.5) ** 2)
            J = {i: cross(a), j: -cross(c)}
            for m in J:
                if m == home:
                    continue
                b[column[m] : column[m] + 3] -= np.einsum("n,nij,ni->j", weight, J[m], e)
                for k in J:
                    if k != home:
                        A[column[m] : column[m] + 3, column[k] : column[k] + 3] += np.einsum(
                            "n,nij,nik->jk", weight, J[m], J[k])  # fmt: skip
        move = np.linalg.solve(A + 1e-9 * np.eye(len(A)), b)
        for m in order:
            w = move[column[m] : column[m] + 3]
            size = np.linalg.norm(w)
            K = np.array([[0, -w[2], w[1]], [w[2], 0, -w[0]], [-w[1], w[0], 0]]) / max(size, 1e-12)
            turns[m] = (np.eye(3) + np.sin(size) * K + (1 - np.cos(size)) * K @ K) @ turns[m]
    found = {}
    for i in sorted(turns):
        off = [np.linalg.norm(p @ turns[a].T - q @ turns[c].T, axis=1) for a, c, p, q in links if i in (a, c)]
        if not off:
            continue  # nothing else was placed beside the first frame
        found[shots[i][0]] = camera.posed(*angles(turns[i])), float(np.median(np.concatenate(off)) * camera.f)
    return found


def focal_of(shots, dark, low, high, steps=7, say=print):
    """The focal length at which one turning camera explains a pan best. No still is needed.

    At most ten frames, large ones at half their size, are followed with each length. The
    middle of the lowest error is taken, and None when that lies at an end of the range."""
    shots = shots[:: max(1, -(-len(shots) // 10))]
    small, n = [], 2 if min(shots[0][1].shape[:2]) > 600 else 1
    for i, image, _ in shots:
        h, w = (k // n for k in image.shape[:2])
        small.append((i, image[: h * n, : w * n].reshape(h, n, w, n, 3).mean((1, 3))))
    size, home = small[0][1].shape[1::-1], len(small) // 2
    lengths, errors = np.geomspace(low, high, steps), []
    for f in lengths:
        placed = project.Camera(size, f / n, (0, 0), 0, 0, 0)
        found = follow([(i, im, placed if k == home else None) for k, (i, im) in enumerate(small)], dark, lambda *_: None)
        # Fewer frames held is worse than any error.
        errors.append(n * np.mean([e for _, e in found.values()] or [0]) + 5 * (len(small) - len(found)))
        say(f"FOCAL {f:.0f}: error {errors[-1]:.2f} px over {len(found)} of {len(small)} frames")
    k = int(np.argmin(errors))
    if k in (0, len(errors) - 1):
        return None
    a, b, _ = np.polyfit(np.log(lengths[k - 1 : k + 2]), errors[k - 1 : k + 2], 2)
    return float(np.exp(-b / (2 * a)))


def frames(source, path, indices):
    """[(index, image, camera or None)]: the listed frames with their poses, others without."""
    poses = {int(f[0]): f[1:] for f in source["frames"]}
    fake = dict(source, frames=[[i, *poses.get(i, (0, 0, 0))] for i in indices])
    return [(i, image, camera if i in poses else None) for i, (image, camera) in zip(indices, pano.stills(fake, path))]


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("command", choices=["solve", "grid", "track", "side"])
    parser.add_argument("--photo", type=Path)
    parser.add_argument("--lines", type=Path)
    parser.add_argument("--unit", type=Path)
    parser.add_argument("--media", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--source", default="still")
    parser.add_argument("--frame", type=int)
    parser.add_argument("--frames", help="first-last, in frames of the source's rate")
    parser.add_argument("--focal", help="low-high: find the video's focal length first. With side, that alone")
    parser.add_argument("--side", type=int, default=0)
    parser.add_argument("--horizon", type=float, help="row of the horizon in the middle of --frame")
    parser.add_argument("--at", action="append", default=[], help="u,v: measure this pixel")
    args = parser.parse_args()
    need = dict(solve=("photo", "lines"), grid=("unit", "media", "out"), track=("unit", "media", "frames"),
                side=("unit", "media", "frames", "out"))[args.command]
    for name in need:
        if getattr(args, name) is None:
            parser.error(f"{args.command} needs --{name}")
    if args.command == "solve":
        with Image.open(args.photo) as im:
            size = ImageOps.exif_transpose(im).size
        marked = json.loads(args.lines.read_text())
        focal = marked.pop("focal_px", None)
        camera, errors = solve(size, marked, focal)
        print(json.dumps(camera))
        print("ERROR per edge in pixels:", " ".join(f"{abs(e):.1f}" for e in errors))
        print("SOLVED" if abs(errors).max() < 6 else "CHECK the edges with a large error: a curved or slanted edge, or the wrong group")
        return
    from foundation.kit import blueprint

    spec = blueprint.exterior(args.unit)
    if args.command == "side":
        if not spec or args.side >= len(spec.get("sides", [])):
            parser.error("exterior.json has no such side")
        side = spec["sides"][args.side]
        source, dark = side["source"], side["source"].get("bars_below", 70)
        first, last = (int(v) for v in args.frames.split("-"))
        shots = frames(source, pano.found_in(args.media, source["file"]), range(first, last + 1))
        if args.focal:
            best = focal_of(shots, dark, *(float(v) for v in args.focal.split("-")))
            print(f"FOCAL_PX {best:.0f}" if best else "The best is at an end of the range. Widen it")
            return
        if args.horizon is not None:
            if args.frame is None or not first <= args.frame <= last:
                parser.error("--horizon needs a --frame within --frames")
            # The edges of a mask are straight too, so the bars are read from the whole frame.
            whole = {k: v for k, v in source.items() if k != "mask"}
            image = frames(whole, pano.found_in(args.media, source["file"]), [args.frame])[0][1]
            camera, error = square_to(image, source["focal_px"], dark, args.horizon)
            print("SQUARED frame", args.frame, *(round(float(v), 2) for v in camera.pose), f"error {error:.1f} px")
            shots = [(i, im, camera if i == args.frame else None) for i, im, _ in shots]
        elif not any(s[2] for s in shots):
            parser.error("give --frame and --horizon, or place one frame by hand")
        found = follow(shots, dark)
        # Two frames of one moment add nothing but time. Spread about forty over the clip.
        keep = sorted(found)[:: max(1, round(len(found) / 40))]
        print(json.dumps(dict(frames=[[i, *(round(float(v), 2) for v in found[i][0].pose)] for i in keep])))
        print("ERROR in pixels:", " ".join(f"{i}:{found[i][1]:.1f}" for i in keep))
        images = {i: im for i, im, _ in shots}
        strip, missing = pano.side_view(side, [(images[i], found[i][0]) for i in keep])
        ruled(strip, side["azimuth"], side["elevation"]).save(args.out)
        print("LOOK", args.out, f"{missing:.0%} of it was never seen")
        return
    if not spec or spec["mode"] != "pano" or args.source not in spec["sources"]:
        parser.error(f"exterior.json needs a pano with source {args.source}")
    if args.source == "still" and (args.command == "track" or args.frame is not None):
        parser.error("choose a clip with --source pan or --source tilt")
    source = spec["sources"][args.source]
    path = pano.found_in(args.media, source["file"])
    if args.command == "grid":
        if args.source == "still":
            image, camera = pano.stills(source, path)[0]
        else:
            listed = [int(f[0]) for f in source["frames"]]
            if args.frame is not None and args.frame not in listed:
                parser.error(f"frame {args.frame} has no pose in {args.source}")
            _, image, camera = frames(source, path, [listed[0] if args.frame is None else args.frame])[0]
        grid(spec, image, camera).save(args.out)
        print("LOOK", args.out)
        for text in args.at:
            print(json.dumps(measure(spec, camera, [float(v) for v in text.split(",")])))
        return
    first, last = (int(v) for v in args.frames.split("-"))
    shots = frames(source, path, range(first, last + 1))
    if not any(s[2] for s in shots):
        parser.error("place one frame of this range by hand in exterior.json first")
    still = spec["sources"]["still"]
    still = pano.stills(still, pano.found_in(args.media, still["file"]))[0]
    focal = tuple(float(v) for v in args.focal.split("-")) if args.focal else None
    found = track(shots, still, focal)
    if found:
        print(json.dumps(dict(focal_px=round(next(iter(found.values()))[0].f, 1), frames=[
            [i, *(round(float(v), 2) for v in found[i][0].pose)] for i in sorted(found)])))
        print("SCORES", " ".join(f"{i}:{found[i][1]:.0f}" for i in sorted(found)))


if __name__ == "__main__":
    main()
