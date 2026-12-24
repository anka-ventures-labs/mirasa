"""Choose a unit's exterior, draw its few planes and describe it to the player.

``stage`` tries the declared mode and falls back to an illustration whenever the real
view cannot be shown: no media, changed media, or pixels that no review has cleared.
Everything drawn stays out of the light bake, global illumination and shadow casting.
"""

import json
import sys
from hashlib import sha256
from math import cos, radians, sin, tan
from pathlib import Path

import numpy as np
from PIL import Image

from foundation.mesh import Piece, grid_faces

from . import pano, town

LIBRARY = Path(__file__).with_name("library")
ILLUSTRATIVE = {"vi": "Khung cảnh minh hoạ", "en": "Illustrative view"}
NOTHING = {"vi": "", "en": ""}
# The backdrop stands where its foot meets the ground, inside the ground's far edge.
RADIUS = 140
# From here on a drawn neighbour is brought nearer along the line of sight, so that the backdrop hides
# none and the order stays. What stands infinitely far ends up at CLOSE + ROOM.
CLOSE, ROOM = 110, 26
# The lowest angle at which another side is still drawn.
LOWEST = -70
# Groups and finishes, as the player finds them.
FAR, NEAR, SHADE, PLAIN = "ExteriorFar", "ExteriorNear", "ExteriorShade", "ExteriorPlain"
FINISH = {FAR: "exterior.far", NEAR: "exterior.near", SHADE: "exterior.shade",
          PLAIN: "exterior.plain"}  # fmt: skip
GENERIC = {
    "azimuth": [-60, 60], "elevation": [-19, 11],
    "near": {"x": [-60, 60], "z": [-64, 0]}, "field": {"x": [-170, 170], "z": [-190, -30]},
}  # fmt: skip


def bound(spec):
    """Digest of everything in exterior.json that shapes the picture, without its review."""
    kept = {k: v for k, v in spec.items() if k != "review"}
    text = json.dumps(kept, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return sha256(text.encode()).hexdigest()


def cleared(spec, rgba):
    """None when a review covers exactly this spec and these pixels, else the reason."""
    review = spec.get("review")
    if not review:
        return "nobody has reviewed this view"
    if review["spec_sha256"] != bound(spec):
        return "the exterior changed after its privacy review"
    if review["pixels_sha256"] != pano.pixel_digest(rgba):
        return "the picture is not the one that was reviewed"
    return None


# ---------- geometry ----------


class Planes:
    """Draws textured quads around the anchor straight into a scene."""

    def __init__(self, s, at, atlas=None, heading=0, mark=""):
        """``atlas`` is what pano.regions says. ``heading`` turns the planes from -Z to the right,
        ``mark`` names another side."""
        atlas = atlas or pano.regions(None)
        self.s, self.at, self.atlas, self.mark = s, np.array(at, float), atlas, mark
        a = radians(heading)
        self.turn = np.array([[cos(a), 0, -sin(a)], [0, 1, 0], [sin(a), 0, cos(a)]])
        for finish in FINISH.values():
            s.materials[finish + mark] = ([1, 1, 1], 1, 0, "", 1, 1, 0)
            s.classes[finish + mark] = {"name": "exterior"}

    def grid(self, group, p, uv, toward, normal=None, pull=True):
        """A patch of points relative to the anchor. ``toward`` is what it faces. A ``normal``, one or one
        for each point, lets the player shade it by the sun."""
        h, w = p.shape[:2]
        p = nearer(p.reshape(-1, 3)) if normal is not None and pull else p.reshape(-1, 3)
        i = grid_faces(h, w)
        a, b, c = (p[i[k::3]] for k in range(3))
        face = np.cross(b - a, c - a)
        if (face * (np.asarray(toward) - a)).sum() < 0:
            i = grid_faces(h, w, True)
        n = np.asarray(toward, float) - p
        if normal is not None:
            n = np.broadcast_to(np.asarray(normal, float).reshape(-1, 3), p.shape)
        n = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-6)
        piece = Piece((p @ self.turn.T + self.at).astype("f"), (n @ self.turn.T).astype("f"),
                      uv.reshape(-1, 2).astype("f"), i, width=w)  # fmt: skip
        piece.owner = piece.part = None
        # "ExteriorFar" and "exterior.far", or "ExteriorFarB" and "exterior.farB" elsewhere.
        self.s.parts[group + self.mark][FINISH[group] + self.mark].append(piece)

    def quad(self, group, corners, box, toward, normal=None, pull=True):
        """Corners run top left, top right, bottom left, bottom right in the texture."""
        u0, v0, u1, v1 = box
        self.grid(
            group,
            np.array(corners, float).reshape(2, 2, 3),
            np.array([[[u0, v0], [u1, v0]], [[u0, v1], [u1, v1]]], float),
            toward,
            normal,
            pull,
        )


def nearer(p):
    """Points beyond CLOSE, drawn in the same direction but inside the backdrop."""
    far = np.linalg.norm(p[:, [0, 2]], axis=1)
    pulled = CLOSE + ROOM * (1 - np.exp(-(far - CLOSE) / 160))
    return p * np.where(far > CLOSE, pulled / np.maximum(far, 1e-6), 1)[:, None]


def texels(name, u0=0.0, v0=0.0, u1=1.0, v1=1.0, atlas=None):
    """Atlas coordinates of a part of one region."""
    at, (W, H) = atlas or pano.regions(None)
    x, y, w, h = pano.inner(at[name])
    return (x + u0 * w) / W, (y + v0 * h) / H, (x + u1 * w) / W, (y + v1 * h) / H


def backdrop(draw, azimuth, elevation, reach=90):
    """The skyline strip on a cylinder, carried on by reflection past its two ends."""
    a = np.linspace(-reach, reach, 61)
    e = np.linspace(elevation[1], elevation[0], 7)
    span = azimuth[1] - azimuth[0]
    t = np.abs(((a - azimuth[0]) / span) % 2)
    t = np.where(t > 1, 2 - t, t)
    u0, v0, u1, v1 = texels("far", atlas=draw.atlas)
    A, E = np.radians(np.meshgrid(a, e))
    p = np.stack([np.sin(A), np.tan(E), -np.cos(A)], -1) * RADIUS
    v = np.linspace(v0, v1, len(e))[:, None] * np.ones(len(a))
    draw.grid(FAR, p, np.stack([u0 + t * (u1 - u0) + v * 0, v], -1), (0, 0, 0))


def floor(draw, drop, near, field):
    for name, rect, sink in (("near", near, 0), ("field", field, 0.3)):
        (a, b), (c, d) = rect["x"], rect["z"]
        y = -drop - sink
        draw.quad(NEAR, [[a, y, c], [b, y, c], [a, y, d], [b, y, d]],
                  texels(name, atlas=draw.atlas), (0, 0, 0), (0, 1, 0), False)  # fmt: skip
    ground_haze(draw, drop)


def ground_haze(draw, drop):
    """Below and beside the picture there is only haze, never a hole."""
    y, r = -drop - 12, 700
    draw.quad(PLAIN, [[-r, y, -r], [r, y, -r], [-r, y, r], [r, y, r]], (0, 0, 1, 1), (0, 0, 0))


def flank(draw, spec, name):
    """One flanking wall: its podium, then four typical storeys over and over."""
    x, (z0, z1), step = spec["x"], spec["z"], 4 * spec["storey_m"]
    inward = (0, 0, (z0 + z1) / 2)
    cut = pano.UPPER

    def band(y0, y1, v0, v1):
        draw.quad(NEAR, [[x, y1, z0], [x, y1, z1], [x, y0, z0], [x, y0, z1]],
                  texels(name, 0, v0, 1, v1, draw.atlas), inward)  # fmt: skip

    band(spec["base_y"], spec["podium_y"], cut, 1)
    y = spec["podium_y"]
    while y < spec["top_y"]:
        band(y, y + step, 0, cut)
        y += step
    # A plain box behind the wall throws its measured shadow and is never drawn itself.
    away = 17 if x > 0 else -17
    solid(draw, SHADE, sorted((x, x + away)), (z0, z1), (spec["base_y"], y))


def side(draw, spec, i):
    """Another photographed side: its strip on a cylinder and the wall opposite, if any."""
    az, el = spec["azimuth"], spec["elevation"]
    u0, v0, u1, v1 = texels(f"side{spec.get('like', i)}", atlas=draw.atlas)
    a = np.linspace(-85, 85, 69)
    # Below the footage its last row runs on down, so nobody looks past the picture's foot.
    e = np.r_[np.linspace(el[1], el[0], 9), LOWEST]
    t = np.abs(((a - az[0]) / (az[1] - az[0])) % 2)
    t = np.where(t > 1, 2 - t, t)
    A, E = np.radians(np.meshgrid(a, e))
    p = np.stack([np.sin(A), np.tan(E), -np.cos(A)], -1) * RADIUS
    down = np.clip((el[1] - e) / (el[1] - el[0]), 0, 1)
    if spec.get("wide"):
        U, V = np.meshgrid(u0 + t * (u1 - u0), v0 + down * (v1 - v0))
    else:
        V, U = np.meshgrid(v0 + t * (v1 - v0), u0 + down * (u1 - u0))
    draw.grid(FAR, p, np.stack([U, V], -1), (0, 0, 0))
    wall = spec.get("facade")
    if not wall:
        return
    (x0, x1), z, step, cut = wall["x"], -wall["distance_m"], 4 * wall["storey_m"], pano.UPPER

    def band(y0, y1, low, high):
        draw.quad(NEAR, [[x0, y1, z], [x1, y1, z], [x0, y0, z], [x1, y0, z]],
                  texels(f"facade{spec.get('like', i)}", 0, low, 1, high, draw.atlas), (0, 0, 0))  # fmt: skip

    band(wall["base_y"], wall["podium_y"], cut, 1)
    y = wall["podium_y"]
    while y < wall["top_y"]:
        band(y, y + step, 0, cut)
        y += step


def portal(unit, spec):
    """The stretch of outer wall a side is seen through: [axis, coordinate, from, to].

    Each view outside is drawn only through its own openings. Two views of one place never
    meet round a corner, whatever stands between them in the scene."""
    held = [op for op in unit["openings"] if op["id"] in spec["openings"]]
    ends = [op["center"] + s * (op["width"] / 2 + 0.25) for op in held for s in (-1, 1)]
    return [{"x": 0, "z": 1}[held[0]["wall_axis"]], held[0]["wall_coord"], min(ends), max(ends)]


def solid(draw, group, xs, zs, ys, boxes=None, lit=False):
    """The four sides and the roof of a box. ``lit`` when the player shades it by the sun."""
    (a, b), (c, d), (l, h) = xs, zs, ys
    out = np.array([(a + b) / 2, (l + h) / 2, (c + d) / 2])
    box = boxes or (0, 0, 1, 1)
    sides = [
        [[a, h, d], [b, h, d], [a, l, d], [b, l, d]],
        [[a, h, c], [b, h, c], [a, l, c], [b, l, c]],
        [[a, h, c], [a, h, d], [a, l, c], [a, l, d]],
        [[b, h, c], [b, h, d], [b, l, c], [b, l, d]],
        [[a, h, c], [b, h, c], [a, h, d], [b, h, d]],
    ]
    for side in sides:
        side = np.array(side, float)
        draw.quad(group, side, box, side.mean(0) * 2 - out, side.mean(0) - out if lit else None)


def massing(draw, spec, drop=1e9):
    """Neighbours as boxes, each clad in one of the unit's own ``faces`` or the library's facade.

    A facade shows as many storeys as the box is high, and whoever looks down on a box sees its roof.
    The ground is flat, so no foot is drawn below it: a far one would hang in front of the land."""
    faces = spec.get("faces", [])
    for item in spec["boxes"]:
        low, high = max(item["y"][0], min(-drop, item["y"][1] - 1)), item["y"][1]
        which = item.get("face", 0)
        storey, wide = (faces[which]["storey_m"], faces[which]["width_m"]) if faces else (3.2, 26.0)
        (a, b), (c, d) = item["x"], item["z"]
        corners = [(a, d), (b, d), (b, c), (a, c)]
        middle = np.array([(a + b) / 2, 0, (c + d) / 2])
        for (x0, z0), (x1, z1) in zip(corners, corners[1:] + corners[:1]):
            run = np.hypot(x1 - x0, z1 - z0)
            across = max(1, round(run / wide))
            storeys = max(1, round((high - low) / storey))
            # From the top down, four storeys of the picture at a time and what is left at the foot.
            cuts = [*range(0, storeys, 4), storeys]
            for i in range(across):
                for upper, lower in zip(cuts[:-1], cuts[1:]):
                    f, g = i / across, (i + 1) / across
                    y0, y1 = high - (high - low) * lower / storeys, high - (high - low) * upper / storeys
                    p = [[x0 + (x1 - x0) * t, y, z0 + (z1 - z0) * t]
                         for y in (y1, y0) for t in (f, g)]  # fmt: skip
                    out = (np.array([(x0 + x1) / 2, 0, (z0 + z1) / 2]) - middle) * [abs(z1 - z0) < 1e-9, 0, abs(x1 - x0) < 1e-9]
                    draw.quad(NEAR, p, texels(f"wing{which}", 0, 0.004, 1, pano.UPPER * (lower - upper) / 4 - 0.004, draw.atlas), np.mean(p, 0) + out, normal=out)
        solid(draw, SHADE, (a, b), (c, d), (low, high))
        cover(draw, item, f"wing{which}")


TONES = dict(red="roof5", blue="roof6", grey="roof2")


def cover(draw, item, wall):
    """The roof of a neighbour: flat with what stands on such roofs, or folded into ``ridges``."""
    (a, b), (c, d), high = item["x"], item["z"], item["y"][1]
    shape, long = item.get("roof", {}), b - a >= d - c
    name, rise, ridges = TONES[shape.get("tone", "grey")], shape.get("rise", 0), shape.get("ridges", 1)
    at = lambda u, y, v: [u, y, v] if long else [v, y, u]  # noqa: E731
    (u0, u1), (v0, v1) = ((a, b), (c, d)) if long else ((c, d), (a, b))
    tile = lambda *box: texels(name, *box, atlas=draw.atlas)  # noqa: E731
    if not rise:
        if high > 6:
            return
        cells = [np.linspace(p, q, 1 + max(1, min(8, round((q - p) / 25)))) for p, q in ((u0, u1), (v0, v1))]
        for p, q in zip(cells[0][:-1], cells[0][1:]):
            for e, f in zip(cells[1][:-1], cells[1][1:]):
                draw.quad(NEAR, [at(p, high, e), at(q, high, e), at(p, high, f), at(q, high, f)], tile(0.12, 0.12, 0.88, 0.88), (0, high + 50, 0), (0, 1, 0))
        # Stair heads and machine rooms, one for each 500 square metres, never the same twice nor by chance.
        for k in range(min(8, int((b - a) * (d - c) / 500))):
            u, v = u0 + (u1 - u0) * (0.13 + 0.618 * k % 0.78), v0 + (v1 - v0) * (0.2 + 0.382 * (k + 1) % 0.6)
            x, _, z = at(u, 0, v)
            solid(draw, NEAR, (x - 2.4, x + 2.4), (z - 1.8, z + 1.8), (high, high + 2.6), texels("side0", 0.6, 0, 1, 0.15, draw.atlas), True)
        return
    # One ridge runs along the building. Several run across it, side by side.
    if ridges == 1:
        at = lambda u, y, v: [v, y, u] if long else [u, y, v]  # noqa: E731
        (u0, u1), (v0, v1) = (v0, v1), (u0, u1)
    step = (u1 - u0) / ridges
    for k in range(ridges):
        left, top, right = (u0 + step * (k + t) for t in (0, 0.5, 1))
        for foot, e in ((left, -1), (right, 1)):
            way = at(e * rise, step / 2, 0)
            draw.quad(NEAR, [at(top, high + rise, v0), at(top, high + rise, v1), at(foot, high, v0), at(foot, high, v1)], tile(), np.array(at(top, high, (v0 + v1) / 2)) + way, way)
        for v, e in ((v0, -1), (v1, 1)):
            p = [at(top, high + rise, v), at(top, high + rise, v), at(left, high, v), at(right, high, v)]
            draw.quad(NEAR, p, texels(wall, 0.02, 0.01, 0.1, 0.03, draw.atlas), np.mean(p, 0) + at(0, 0, e), at(0, 0, e))


# ---------- what the photos show ----------


def looks_out(unit):
    """Every opening through which a visitor sees the world outside."""
    return [op["id"] for op in unit["openings"]
            if op.get("to_room", "exterior") == "exterior" and op["kind"] not in ("door", "arch")]  # fmt: skip


def outward(unit):
    """The middle of every opening that looks out, and the way it looks, as (x, z) pairs."""
    for op in unit["openings"]:
        if op["id"] in looks_out(unit):
            across = 0 if op["wall_axis"] == "x" else 1
            room = next(r for r in unit["rooms"] if r["id"] == op["from_room"])
            inside = np.mean([(np.array(r["min"]) + r["max"]) / 2 for r in room.get("rects", [room])], 0)
            at, way = np.zeros(2), np.zeros(2)
            at[across], at[1 - across] = op["wall_coord"], op["center"]
            way[across] = 1 if op["wall_coord"] > inside[across] else -1
            yield at, way


def contradicted(unit, spec, photographed):
    """Why this view cannot stand beside the listing's photos. Empty for a home without any.

    A tour that shows fields where a tower stands misleads whoever visits it, and only a person
    who looked at the photos knows. So each opening says what its photo shows."""
    if not photographed or spec and spec["mode"] in ("pano", "strips"):
        return
    seen = {row["opening"]: row for row in (spec or {}).get("seen", [])}
    known = looks_out(unit)
    for name in sorted(set(seen) - set(known)):
        yield f"exterior.json: seen names {name}, which does not look outside"
    missing = [name for name in known if name not in seen]
    if missing:
        yield (f"exterior.json: say under seen what the photos show outside {', '.join(missing)}: "
               "buildings, city, open, or unseen when no photo tells")  # fmt: skip
    for name, row in seen.items():
        if row["shows"] != "unseen" and not row.get("photo"):
            yield f"exterior.json: name the photo that shows {row['shows']} outside {name}"
    shown = {row["shows"]: row["opening"] for row in seen.values()}
    if "buildings" in shown and not (spec or {}).get("boxes"):
        yield (f"exterior.json: a photo shows buildings outside {shown['buildings']}, and the view has none. "
               "Measure them with python -m foundation.exterior.nearby")  # fmt: skip
    if "city" in shown and (spec or {}).get("land") != "city":
        yield f'exterior.json: a photo shows a city outside {shown["city"]}, and the view shows fields. Give "land": "city"'
    # Over a rail one looks down. A court, a garden or a road there is what a visitor remembers.
    drawn, city = {item["kind"] for item in (spec or {}).get("ground", [])}, (spec or {}).get("land") == "city"
    rails = {op["id"] for op in unit["openings"] if op["kind"] == "balcony_rail"}
    for name, row in seen.items():
        if name in rails and row["shows"] != "unseen" and "below" not in row:
            yield (f"exterior.json: say under below what the photo shows on the ground outside {name}: "
                   f"any of {', '.join(town.KINDS)}, or an empty list when it shows none")  # fmt: skip
        for kind in row.get("below", []):
            if kind not in drawn and not (kind == "houses" and city):
                yield (f"exterior.json: the photo shows {kind} below {name}, and the view has none. Mark it under ground "
                       "and measure it with python -m foundation.exterior.nearby")  # fmt: skip


# ---------- modes ----------


def anchor_of(spec, unit, frame):
    if spec and spec.get("anchor"):
        return spec["anchor"]
    a, b = frame["bounds"]["min"], frame["bounds"]["max"]
    return [(a[0] + b[0]) / 2, 1.5, a[1]]


def generic(s, unit, spec):
    """An honest illustration that names no place: open ground and a hazy treeline, or a city, with
    the neighbours that the unit's photos show."""
    from .generic import illustration

    drop = max(2.0, float(unit["unit"].get("elevation_m", 30))) + 1.5
    draw = Planes(s, anchor_of(spec, unit, s.spec), pano.regions(spec))
    backdrop(draw, GENERIC["azimuth"], GENERIC["elevation"], 180)
    floor(draw, drop, GENERIC["near"], GENERIC["field"])
    # The same ground again behind and beside the home, for the windows that look that way.
    (a, b), (c, d), y = GENERIC["field"]["x"], (-30, 190), -drop - 0.3
    draw.quad(NEAR, [[a, y, d], [b, y, d], [a, y, c], [b, y, c]], texels("field", atlas=draw.atlas),
              (0, 0, 0), (0, 1, 0), False)  # fmt: skip
    if spec and spec["mode"] == "massing":
        massing(draw, spec, drop)
    if "roof0" in draw.atlas[0]:
        eye, views = draw.at[[0, 2]], list(outward(unit))
        low, high = (np.array(s.spec["bounds"][k]) - eye for k in ("min", "max"))

        def seen(points):
            # Whoever leans out over a rail sees a little behind it too.
            return np.any([(points + eye - at) @ way > -25 for at, way in views], 0)

        town.lay(draw, spec, lambda name, *box: texels(name, *box, atlas=draw.atlas), NEAR, -drop, seen,
                 town.rectangle((low[0], high[0]), (low[1], high[1])), country=True)  # fmt: skip
    return illustration(spec), draw


def openings(unit, spec):
    """Which exterior openings look into the photographed view, and which cannot."""
    a, b = (spec["covers"]["azimuth"] if spec and "covers" in spec else (0, 0))
    found = {}
    for op in unit["openings"]:
        if op.get("to_room", "exterior") != "exterior" or op["kind"] in ("door", "arch"):
            continue
        # Only openings that face the way the camera did have anything to show.
        front = op["wall_axis"] == "z" and op["wall_coord"] <= 0
        sides = [name for side in (spec or {}).get("sides", []) for name in side["openings"]]
        seen = op["id"] in sides or (front and a < 0 < b)
        found[op["id"]] = "pano" if spec and seen else "generic"
    return found


def stage(s, unit, spec, media=None, reviewed=None, say=None):
    """Draw the exterior into ``s``. Return the atlas and a private record."""
    say = say or (lambda text: print("EXTERIOR", text, file=sys.stderr))
    record, atlas = dict(mode="generic", reason=None), None
    if spec and spec["mode"] in ("pano", "strips"):
        try:
            if reviewed:
                with Image.open(reviewed) as im:
                    atlas = np.asarray(im.convert("RGBA"))
            elif media:
                atlas = pano.compose(spec, media)
            else:
                record["reason"] = "no media was given"
        except (OSError, ValueError, RuntimeError) as problem:
            record["reason"] = str(problem)
        if atlas is not None:
            record["pixels_sha256"] = pano.pixel_digest(atlas)
            record["reason"] = cleared(spec, atlas)
            record["draft"] = atlas if record["reason"] else None
    if atlas is not None and not record["reason"]:
        record["mode"] = "pano"
        size = pano.regions(spec)
        draw = Planes(s, anchor_of(spec, unit, s.spec), size)
        far = spec.get("far", dict(distance_m=400))
        if spec["mode"] == "strips":
            # The home's own footage of each side, and no single picture that spans them.
            ground_haze(draw, spec["drop_m"])
        else:
            backdrop(draw, far["azimuth"], far["elevation"])
            floor(draw, spec["drop_m"], spec["ground"]["near"], spec["ground"]["field"])
            for i, wing in enumerate(spec["wings"]):
                flank(draw, wing, f"wing{i}")
        sides = []
        for i, other in enumerate(pano.like(spec)):
            mark = "BCDE"[i]
            side(Planes(s, other["anchor"], size, other["heading_deg"], mark), other, i)
            sides.append(dict(mark=mark, anchor=other["anchor"], distance=other["distance_m"],
                              portal=portal(unit, other), heading=other["heading_deg"],
                              towers=other.get("towers", [])))  # fmt: skip
        public = dict(mode="pano", illustrative=False, caption=NOTHING,
                      towers=far.get("towers", []), distance=far["distance_m"],
                      drawn=False, sides=sides, openings=openings(unit, spec))  # fmt: skip
    else:
        if record["reason"]:
            say(f"falls back to an illustration: {record['reason']}")
        atlas, draw = generic(s, unit, spec)
        record["mode"] = "massing" if spec and spec["mode"] == "massing" else "generic"
        # A view that is not the real one starts behind its sheers.
        public = dict(mode=record["mode"], illustrative=True, caption=ILLUSTRATIVE,
                      towers=[], distance=4000, drawn=True, sides=[], openings=openings(unit, None))  # fmt: skip
    public["relief"] = not record["mode"] == "pano"
    public.update(anchor=[float(v) for v in draw.at], radius=RADIUS, close=CLOSE, room=ROOM)
    if public["relief"]:
        public["drop"] = max(2.0, float(unit["unit"].get("elevation_m", 30))) + 2.1
    s.spec["exterior"] = public
    return atlas, record


def look(azimuth, elevation):
    """Unit vector of a bearing, for tests and reviews."""
    a, e = radians(azimuth), radians(elevation)
    return np.array([sin(a) * cos(e), sin(e), -cos(a) * cos(e)])


def foot(elevation, distance):
    """Height below the eye of a ray at a given distance."""
    return distance * tan(radians(elevation))
