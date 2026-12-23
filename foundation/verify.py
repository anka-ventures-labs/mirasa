"""The quality gate for a unit and its build. One command runs all of it:

    foundation/verify.py --unit units/<id> --build <dir>     everything, on the export
    foundation/verify.py --unit units/<id> --static          data, lint and a dry layout
    foundation/verify.py --build <dir> [--blueprint <file>]  solidity of any build

The full form needs `export_web.py --profile both`. It runs the acceptance suites that have
not yet passed on exactly these files (foundation/acceptance/run.py: Godot and Chrome, one
at a time), then judges the build. It writes BUILD/verify.json and the contact sheets in
BUILD/compare, and succeeds only when every gate passed or cannot apply to this unit, with
the reason. ``--no-run`` judges what is there and starts nothing.

Works on the final GLB, after every fixture scale, mirror and yaw. ``solids.json`` is
the compiler's private map from triangle spans to closed bodies. It stays in the build
root and never enters ``web/`` or an export. Without it (builds before the solid
primitives) the gate segments the GLB itself, reports what is open, and always fails.

S1  no ray through a mouth escapes, and no exterior ray meets a back face
S2  every body is closed, manifold, outward facing and free of zero-area triangles
S3  walls, lip and floor keep their thickness and the mouth is really open
S4  every vessel the blueprint implies was found and checked, and every movable
    triangle belongs to a declared body
S5  the inside of a deep vessel is darker than its outside under sky and under lamps:
    alone on a neutral reference stage, and in the light that was exported for it

W1  every pack starts without an error, at phone and desktop size and below a subpath
W2  both sticks and the keys move the body, the map marker and the picture
W3  a tap on the floor walks there, a stick or a pause stops it, shut doors hold
W4  two taps measure the modelled distance, and each fit preset answers a known spot
W5  sound starts by a touch, recovers from a refusal, and mute and pauses silence it
W6  whatever can be picked up shows its own inside and no hole
W7  every reflecting surface has its room's box, and every mirror comes alive
W8  the page's bridge keeps its contract, framed and alone
W9  every text on the screen is translated and none is clipped
W10 contact sheets against photos and the last revision: for a person to look at
C1  publishing accepts the delivery export and the app accepts its manifest

foundation/kit/gates.py explains and runs the B and H gates, foundation/kit/light.py L and
G4, foundation/kit/budgets.py the other G gates and P4, foundation/kit/privacy.py the
other P gates.
"""

import argparse
import json
import struct
import subprocess
import sys
from collections import Counter
from hashlib import sha256
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

SCHEMA = "mirasa.solids/1"
WELD = 5e-6  # metres. Far below any wall, just above float32 noise at 16 m.
MIN_WALL = 0.0015
# Zero area means a height under half a micron, whatever the triangle's length.
MIN_HEIGHT = 5e-7
EXTERIOR_RAYS = 2000
DARK = 0.6
GLAZE = 0.86
# The S5 stage: a mid-grey diffuse body, and the light on an open, level plate: the dome, and four lamps at 45 degrees.
GREY = 0.5
PLATE = (1.0, 4 / 2**0.5)
# Hollow bodies and movable props that each mirasa.blueprint/1 fixture type must export.
INVENTORY = {
    "dining_set": {"dining vase": 1},
    "coffee_table": {"tea cup": 6, "teapot": 1},
    "console": {"console vase": 1},
    "sofa": {"remote": 1},
    "kitchen_run": {"kitchen bottle": 2, "sink": 2},
    "wardrobe": {"shelf vase": 3},
    "vanity_mirror": {"basin": 1},
    "toilet": {"toilet bowl": 1},
}


# ---------- GLB ----------


def load_glb(path):
    """Return {node name: {material: arrays}} with translations applied."""
    data = Path(path).read_bytes()
    magic, version, size, n, tag = struct.unpack_from("<4sIII4s", data)
    if (magic, version, size, tag) != (b"glTF", 2, len(data), b"JSON"):
        raise ValueError(f"Not a glTF 2.0 binary: {path}")
    doc = json.loads(data[20 : 20 + n])
    buf = memoryview(data)[28 + n :]

    def accessor(i):
        a = doc["accessors"][i]
        view = doc["bufferViews"][a["bufferView"]]
        start = view.get("byteOffset", 0) + a.get("byteOffset", 0)
        kind = {5126: "<f4", 5125: "<u4"}[a["componentType"]]
        wide = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a["type"]]
        flat = np.frombuffer(buf, dtype=kind, count=a["count"] * wide, offset=start)
        return flat.reshape(-1, wide)

    nodes = {}
    for node in doc["nodes"]:
        prims = {}
        for prim in doc["meshes"][node["mesh"]]["primitives"]:
            a = {k: accessor(v) for k, v in prim["attributes"].items()}
            prims[doc["materials"][prim["material"]]["name"]] = dict(
                p=a["POSITION"].astype("f8") + node.get("translation", [0, 0, 0]),
                n=a["NORMAL"].astype("f8"),
                i=accessor(prim["indices"]).reshape(-1, 3).astype("i8"),
                light=a.get("TEXCOORD_1"),
                color=a.get("COLOR_0"),
            )
        nodes[node["name"]] = prims
    return nodes, sha256(data).hexdigest()


# ---------- mesh topology ----------


def settle(label):
    """Collapse a label forest to its roots."""
    while True:
        up = label[label]
        if np.array_equal(up, label):
            return label
        label = up


def join(label, a, b):
    """Merge the sets holding a[i] and b[i]."""
    while True:
        x, y = label[a], label[b]
        if np.array_equal(x, y):
            return label
        np.minimum.at(label, np.maximum(x, y), np.minimum(x, y))
        label = settle(label)


def weld(p, tol=WELD):
    """Vertex labels that agree wherever two points share a cell of any shifted grid."""
    label = np.arange(len(p))
    cells = (p - p.min(0)) / (2 * tol)
    for shift in np.ndindex(2, 2, 2):
        cell = np.floor(cells + np.array(shift) / 2).astype("i8")
        _, first, inverse = np.unique(
            cell, axis=0, return_index=True, return_inverse=True
        )
        label = join(label, np.arange(len(p)), first[inverse.ravel()])
    return label


def heights(p, tri):
    """Smallest altitude of each triangle."""
    a, b, c = p[tri[:, 0]], p[tri[:, 1]], p[tri[:, 2]]
    double = np.linalg.norm(np.cross(b - a, c - a), axis=1)
    longest = np.max([np.linalg.norm(e, axis=1) for e in (b - a, c - b, a - c)], axis=0)
    return double / np.maximum(longest, 1e-12)


def topology(p, n, tri):
    """Defects of one body: open or shared edges, pinched vertices, bad faces, inversion."""
    label = weld(p)
    t = label[tri]
    flat = (heights(p, tri) < MIN_HEIGHT) | (
        (t[:, 0] == t[:, 1]) | (t[:, 1] == t[:, 2]) | (t[:, 2] == t[:, 0])
    )
    t, solid = t[~flat], tri[~flat]
    size = len(p)
    head, tail = t.ravel(), np.roll(t, -1, axis=1).ravel()
    forward = head * size + tail
    used = np.sort(forward)
    repeated = int((np.diff(used) == 0).sum())
    order = np.argsort(forward)
    at = np.searchsorted(used, tail * size + head)
    paired = used[np.minimum(at, len(used) - 1)] == tail * size + head
    open_edges = int((~paired).sum())
    pinched = 0
    if not open_edges and not repeated and len(t):
        # Corner (v, a, b) turns about v into the corner that starts with edge v -> b.
        back = head * size + np.roll(t, -2, axis=1).ravel()
        step = order[np.searchsorted(used, back)]
        fan = join(np.arange(len(head)), np.arange(len(head)), step)
        pinched = len(np.unique(fan)) - len(np.unique(head))
    a, b, c = (p[solid[:, k]] for k in range(3))
    face = np.cross(b - a, c - a)
    face /= np.maximum(np.linalg.norm(face, axis=1, keepdims=True), 1e-20)
    middle = p.mean(0)
    volume = float((np.cross(a - middle, b - middle) * (c - middle)).sum() / 6)
    lengths = np.linalg.norm(n[np.unique(tri)], axis=1)
    against = int(((n[solid] * face[:, None]).sum(2) <= 0).sum())
    return dict(
        zero_area=int(flat.sum()),
        open_edges=open_edges,
        shared_edges=repeated,
        pinched=pinched,
        volume=volume,
        bad_normals=int((~np.isfinite(lengths) | (abs(lengths - 1) > 1e-3)).sum())
        + against,
    )


# ---------- rays ----------


def cast(start, d, p, tri, every=False):
    """Nearest hit of each ray on two-sided triangles: distance, triangle, facing.

    Facing is +1 for a front face, -1 for a back face and 0 for a miss. With ``every``
    return the full (ray, triangle) distance and facing tables instead."""
    a = p[tri[:, 0]]
    e1, e2 = p[tri[:, 1]] - a, p[tri[:, 2]] - a
    normal = np.cross(e1, e2)
    out = []
    step = max(1, 2_000_000 // max(1, len(tri)))
    for j in range(0, len(start), step):
        o, r = start[j : j + step], d[j : j + step]
        det = -(r @ normal.T)
        with np.errstate(divide="ignore", invalid="ignore"):
            away = o[:, None] - a[None]
            t = (away * normal).sum(2) / det
            q = np.cross(away, r[:, None])
            u = (q * e2).sum(2) / det
            v = -(q * e1).sum(2) / det
            hit = (abs(det) > 1e-18) & (u >= -1e-9) & (v >= -1e-9)
            hit &= (u + v <= 1 + 1e-9) & (t > 1e-7)
        t = np.where(hit, t, np.inf)
        if every:
            out.append((t, np.where(hit, np.sign(det), 0)))
            continue
        k = t.argmin(1)
        row = np.arange(len(o))
        far = t[row, k]
        out.append(
            (far, k, np.where(np.isfinite(far), np.sign(det[row, k]), 0).astype(int))
        )
    return [np.concatenate(x) for x in zip(*out)]


def exterior(p, tri, count=EXTERIOR_RAYS, seed=7):
    """Deterministic rays from a surrounding sphere toward points inside the bounds."""
    rng = np.random.default_rng(seed)
    used = p[np.unique(tri)]
    low, high = used.min(0), used.max(0)
    d = rng.normal(size=(count, 3))
    d /= np.linalg.norm(d, axis=1, keepdims=True)
    target = rng.uniform(low, high, (count, 3))
    _, _, facing = cast(target - d * 4 * np.linalg.norm(high - low), d, p, tri)
    return dict(hits=int((facing != 0).sum()), back=int((facing < 0).sum()))


def crossings(p, tri, count=300, seed=11):
    """Lines on which the winding number leaves {0, 1}: overlap or inversion."""
    rng = np.random.default_rng(seed)
    used = p[np.unique(tri)]
    low, high = used.min(0), used.max(0)
    d = rng.normal(size=(count, 3))
    d /= np.linalg.norm(d, axis=1, keepdims=True)
    start = rng.uniform(low, high, (count, 3)) - d * 4 * np.linalg.norm(high - low)
    t, facing = cast(start, d, p, tri, every=True)
    order = np.argsort(t, axis=1)
    winding = np.cumsum(np.take_along_axis(facing, order, 1), axis=1)
    return int(((winding < 0) | (winding > 1)).any(1).sum())


def mouth_rays(mouth, along, across, down, inset=0.85):
    """Axial, radial, oblique and grazing rays through an inset opening."""
    start, d = [], []
    for ring in (0, 0.35, 0.7, 1):
        for a in np.linspace(0, 2 * np.pi, 16, endpoint=False) if ring else [0.0]:
            spot = mouth + ring * inset * (np.cos(a) * along + np.sin(a) * across)
            for lean in np.radians([0, 12, 25, 40, 55, 70, 82]):
                for b in np.linspace(0.13, 0.13 + 2 * np.pi, 12, endpoint=False):
                    side = np.cos(b) * along / np.linalg.norm(along)
                    side = side + np.sin(b) * across / np.linalg.norm(across)
                    start.append(spot)
                    d.append(np.cos(lean) * down + np.sin(lean) * side)
                    if not lean:
                        break
    d = np.array(d)
    return np.array(start), d / np.linalg.norm(d, axis=1, keepdims=True)


# ---------- bodies ----------


def gather(prims, spans):
    """Stitch a body's spans into one mesh, remembering each triangle's role."""
    p, n, tri, role, light, preview = [], [], [], [], [], []
    at = 0
    for span in spans:
        prim = prims[span["finish"]]
        used, local = np.unique(
            prim["i"][span["first"] : span["first"] + span["count"]],
            return_inverse=True,
        )
        p.append(prim["p"][used])
        n.append(prim["n"][used])
        tri.append(local.reshape(-1, 3) + at)
        role += [span["role"]] * span["count"]
        if prim.get("baked") is not None:
            light.append(prim["baked"][used])
        elif prim["light"] is not None and prim["color"] is not None:
            pool = 4 * prim["color"][used, 3] ** 2 if prim["color"].shape[1] > 3 else 0
            light.append(np.c_[prim["light"][used, 0], prim["light"][used, 1] + pool])
        elif prim["color"] is not None:
            preview.append(prim["color"][used, :1])
        at += len(used)
    return dict(
        p=np.concatenate(p),
        n=np.concatenate(n),
        tri=np.concatenate(tri),
        role=np.array(role),
        light=next(
            (np.concatenate(x) for x in (light, preview) if len(x) == len(spans)), None
        ),
    )


def check_vessel(body, m, bad, seen):
    """S1 and S3 for a hollow body with a declared mouth."""
    mouth, floor, along, across = (
        np.array(body[k]) for k in ("mouth", "floor", "along", "across")
    )
    p, tri, role = m["p"], m["tri"], m["role"]
    depth = np.linalg.norm(floor - mouth)
    down = (floor - mouth) / depth
    # Start a hair above the lip's crown, so the first surface met is the real one.
    start, d = mouth_rays(mouth - down * 1e-4, along, across, down)
    far, hit, facing = cast(start, d, p, tri)
    sideways = np.isin(role[hit], ["rim", "outer"]) | ~np.isfinite(far)
    # Grazing rays may clear the lip altogether. Rays that enter must stay inside.
    enters = (d @ down) * depth > 0
    low = (d @ down) > np.cos(np.radians(60))
    leaks = enters & (
        (facing < 0) | (low & (facing == 0)) | (low & sideways & (role[hit] == "outer"))
    )
    seen["mouth_rays"] = len(d)
    if leaks.any():
        bad("S1", f"{int(leaks.sum())} of {len(d)} rays leave through the cavity")
    if not np.isin(role[hit[low & (facing > 0)]], ["liner", "floor", "rim"]).all():
        bad("S1", "a ray into the mouth met the wrong surface")
    # A flat lid would stop the axial ray early.
    axial, met, face = cast((mouth - down * 1e-4)[None], down[None], p, tri)
    if not np.isfinite(axial[0]) or face[0] < 0 or abs(axial[0] - depth) > 0.002:
        bad("S3", f"mouth is not clear down to the declared floor ({axial[0]:.4f} m)")
    # Thickness: walk into the material from every triangle of the liner, lip and base.
    centre = p[tri].mean(1)
    face = np.cross(p[tri[:, 1]] - p[tri[:, 0]], p[tri[:, 2]] - p[tri[:, 0]])
    face /= np.maximum(np.linalg.norm(face, axis=1, keepdims=True), 1e-20)
    pick = np.flatnonzero(np.isin(role, ["liner", "floor", "rim", "base"]))
    pick = pick[:: max(1, len(pick) // 1500)]
    if not len(pick):
        bad("S3", "no lip, liner or floor at all")
        return
    thick, _, out = cast(centre[pick], -face[pick], p, tri)
    if (out >= 0).any():
        bad("S3", "an inward ray does not leave through the far side of the wall")
    seen["min_wall_mm"] = round(float(thick.min()) * 1000, 2)
    if thick.min() < MIN_WALL:
        bad("S3", f"wall thins to {thick.min() * 1000:.2f} mm")
    base = thick[role[pick] == "floor"]
    if not len(base):
        bad("S3", "no floor under the cavity")
        return
    seen["min_base_mm"] = round(float(base.min()) * 1000, 2)
    if base.min() < max(MIN_WALL, 0.9 * body["base"]):
        bad("S3", f"floor thins to {base.min() * 1000:.2f} mm")


def intruders(body, m, prims):
    """Triangles of other bodies in the same node that a look into the mouth reveals."""
    mouth, floor, along, across = (
        np.array(body[k]) for k in ("mouth", "floor", "along", "across")
    )
    used = m["p"][np.unique(m["tri"])]
    low, high = used.min(0), used.max(0)
    own = {
        (s["finish"], k)
        for s in body["spans"]
        for k in range(s["first"], s["first"] + s["count"])
    }
    spots = []
    for finish, prim in prims.items():
        corners = prim["p"][prim["i"]]
        near = ((corners > low) & (corners < high)).all(2).any(1)
        spots += [
            corners[k].mean(0)
            for k in np.flatnonzero(near)
            if (finish, int(k)) not in own
        ]
    if not spots:
        return 0
    spots = np.array(spots)
    seen = np.zeros(len(spots), bool)
    down = (floor - mouth) / np.linalg.norm(floor - mouth)
    if "basin" in body["label"]:
        # The drain lies flat on the floor.
        spots = spots[(floor - spots) @ down > 0.006]
        seen = np.zeros(len(spots), bool)
        if not len(spots):
            return 0
    for ring, turns in ((0, 1), (0.8, 8)):
        for a in np.linspace(0, 2 * np.pi, turns, endpoint=False):
            eye = mouth + ring * (np.cos(a) * along + np.sin(a) * across) - down * 1e-4
            d = spots - eye
            far = np.linalg.norm(d, axis=1)
            hit, _, _ = cast(
                np.broadcast_to(eye, d.shape), d / far[:, None], m["p"], m["tri"]
            )
            seen |= (hit > far) & (d @ down > 0)
    return int(seen.sum())


def check_receptacle(body, m, bad, seen):
    """S1 for an open box assembled from overlapping closed bodies, such as a sink."""
    mouth, floor, along, across = (
        np.array(body[k]) for k in ("mouth", "floor", "along", "across")
    )
    down = (floor - mouth) / np.linalg.norm(floor - mouth)
    u, v = np.meshgrid(np.linspace(-0.97, 0.97, 13), np.linspace(-0.97, 0.97, 13))
    start, d = [], []
    for lean in np.radians([0, 20, 45, 65]):
        for b in np.linspace(0, 2 * np.pi, 8, endpoint=False) if lean else [0.0]:
            side = np.cos(b) * along / np.linalg.norm(along)
            side = side + np.sin(b) * across / np.linalg.norm(across)
            spots = mouth + u.reshape(-1, 1) * along + v.reshape(-1, 1) * across
            start.append(spots + down * 0.004)
            d.append(
                np.broadcast_to(np.cos(lean) * down + np.sin(lean) * side, spots.shape)
            )
    # Along the joints between floor and walls, aimed straight into the seam.
    for t in np.linspace(-0.995, 0.995, 41):
        for target in (
            floor + t * along + across,
            floor + t * along - across,
            floor + along + t * across,
            floor - along + t * across,
        ):
            start.append((mouth + down * 0.004)[None])
            d.append((target - start[-1][0])[None])
    start, d = np.concatenate(start), np.concatenate(d)
    d = d / np.linalg.norm(d, axis=1, keepdims=True)
    _, _, facing = cast(start, d, m["p"], m["tri"])
    seen["mouth_rays"] = len(d)
    if (facing <= 0).any():
        bad("S1", f"{int((facing <= 0).sum())} of {len(d)} rays leak from the basin")


def staged(m, rays=192, bounces=8):
    """Light on every triangle of a body that stands alone, under a sky and under lamps.

    The body is mid-grey and diffuse. The sky is an even dome over a darker ground, the lamps shine
    from 45 degrees on four sides, so the outside is never black. Nothing here comes from
    the bake that is being judged."""
    from embreex.mesh_construction import TriangleMesh
    from embreex.rtcore_scene import EmbreeScene

    corners = m["p"][m["tri"]] - m["p"].mean(0)
    # In units of the body, so that a cup and a basin are traced equally well.
    scale = np.linalg.norm(corners, axis=2).max()
    corners = (corners / scale).astype("f4")
    n = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    scene = EmbreeScene()
    keep = TriangleMesh(scene, corners)
    start = (corners.mean(1) + n * 1e-4).astype("f4")
    side = np.cross(n, np.eye(3)[abs(n).argmin(1)])
    side /= np.linalg.norm(side, axis=1, keepdims=True)
    k = np.arange(rays) + 0.5
    r, turn = np.sqrt(k / rays), k * np.pi * (3 - 5**0.5)
    local = np.stack([np.cos(turn) * r, np.sin(turn) * r, np.sqrt(1 - r**2)], 1)
    d = np.einsum("kj,jti->tki", local, np.stack([side, np.cross(n, side), n])).astype("f4")
    hit = scene.run(np.repeat(start, rays, 0), d.reshape(-1, 3).copy())
    hit = np.asarray(hit).reshape(len(n), rays)
    direct = np.zeros((len(n), 2))
    direct[:, 0] = np.where(hit < 0, np.where(d[..., 1] > 0, 1.0, 0.3), 0).mean(1)
    for x, z in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        way = np.array([x, 1, z]) / 2**0.5
        lit = np.maximum(n @ way, 0)
        far = np.ascontiguousarray(np.broadcast_to(way, start.shape), "f4")
        direct[:, 1] += lit * (np.asarray(scene.run(start, far)) < 0)
    total = direct
    for _ in range(bounces):
        total = direct + GREY * np.where((hit >= 0)[..., None], total[hit], 0).mean(1)
    del keep
    return total, np.linalg.norm(np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0]), axis=1)


def check_dark(body, m, bad, seen):
    """S5: the cavity floor against the exterior, on the stage and in the exported light."""
    total, area = staged(m)
    limit, shallow = opening(body, GREY)
    exported, _ = opening(body, GLAZE)
    of = lambda role, k: np.average(total[m["role"] == role, k], weights=area[m["role"] == role])  # noqa: E731
    if {"floor", "outer"} <= set(m["role"]):
        for k, source in enumerate(("sky", "lamp")):
            # A shallow floor is held to an open plate that faces the same way.
            ratio = of("floor", k) / (PLATE[k] if shallow else max(of("outer", k), 1e-6))
            seen["staged_" + source] = round(float(ratio), 3)
            # The formula for a dish is about a dome. Beams may also add up on its floor.
            if ratio > (max(limit, 1.1) if shallow and source == "lamp" else limit):
                bad("S5", f"alone under the {source} the cavity floor has {ratio:.0%} of the outside")
    if m["light"] is None:
        bad("S5", "no light or preview shade was exported")
        return
    inside = np.unique(m["tri"][m["role"] == "floor"])
    outside = np.unique(m["tri"][m["role"] == "outer"])
    if shallow:
        outside = np.unique(m["tri"][np.isin(m["role"], ["outer", "rim"])])
        lip = np.unique(m["tri"][m["role"] == "rim"])
        if m["light"][lip].mean() > m["light"][outside].mean():
            outside = lip
        # Real light comes from one side or another and may favour the floor of a dish.
        # What it must not do is glow beyond its own lip.
        exported = max(exported, 1.1)
    sources = ("sky", "lamp") if m["light"].shape[1] > 1 else ("preview",)
    # A downlight that shines into an open cup reaches the floor once more from its walls.
    pooled = shallow and m["light"].shape[1] > 2
    returned = GLAZE * float(m["light"][inside, 2].mean()) if pooled else 0
    for k, source in enumerate(sources):
        reference = float(m["light"][outside, k].mean())
        if reference < 1e-3:  # nothing to compare: this source does not reach it
            continue
        arrived = float(m["light"][inside, k].mean())
        if source == "lamp":
            arrived = max(arrived - returned, 0)
        ratio = arrived / reference
        seen[source + "_ratio"] = round(ratio, 3)
        if ratio > exported:
            bad("S5", f"{source} on the cavity floor is {ratio:.0%} of the outside")


def opening(body, albedo):
    """The share of the outside's light that may reach a floor, and whether it is shallow."""
    mouth, floor = np.array(body["mouth"]), np.array(body["floor"])
    depth = np.linalg.norm(floor - mouth)
    radius = np.sqrt(np.linalg.norm(body["along"]) * np.linalg.norm(body["across"]))
    if depth >= 2 * radius:
        return DARK, False
    # A shallow bowl is lit through its mouth, so what lies open and faces the same way is
    # the reference. Its walls return what enters: with open share s and albedo a,
    # the floor settles at s / (1 - a (1 - s)) of that.
    share = radius**2 / (radius**2 + depth**2)
    return max(DARK, share / (1 - albedo * (1 - share))), True


def check_body(body, m):
    problems, seen = [], {}

    def bad(check, text):
        problems.append((check, f"{body['label']} {body['id']}: {text}"))

    if body["kind"] == "receptacle":
        check_receptacle(body, m, bad, seen)
        return problems, seen
    found = topology(m["p"], m["n"], m["tri"])
    seen["triangles"] = len(m["tri"])
    for key in ("zero_area", "open_edges", "shared_edges", "pinched", "bad_normals"):
        if found[key]:
            bad("S2", f"{found[key]} {key.replace('_', ' ')}")
    if found["volume"] <= 0:
        bad("S2", f"signed volume {found['volume']:.3g}")
    crossed = crossings(m["p"], m["tri"])
    if crossed:
        bad("S2", f"{crossed} lines find overlapping or inverted walls")
    if body["kind"] == "vessel":
        check_vessel(body, m, bad, seen)
        check_dark(body, m, bad, seen)
    return problems, seen


# ---------- builds without a map ----------


def scan_legacy(nodes, frame):
    """Segment a GLB that predates the solid map. Every finding is a failure."""
    problems = []
    moves = {i["node"]: i for i in frame.get("interactions", []) if i["kind"] == "move"}
    finishes = ("ceramic", "blue", "wine", "brass")
    for name, prims in nodes.items():
        if name not in moves and not name.startswith("Apartment"):
            continue
        chosen = (
            prims if name in moves else {m: prims[m] for m in finishes if m in prims}
        )
        if not chosen:
            continue
        at = 0
        p, n, tri = [], [], []
        for prim in chosen.values():
            p.append(prim["p"])
            n.append(prim["n"])
            tri.append(prim["i"] + at)
            at += len(prim["p"])
        p, n, tri = np.concatenate(p), np.concatenate(n), np.concatenate(tri)
        zero = int((heights(p, tri) < MIN_HEIGHT).sum())
        if name in moves:
            if zero:
                problems.append(("S2", f"{name}: {zero} zero area triangles"))
            grip = np.array(moves[name]["at"])
            start = grip + [0.00021, 0.5, 0.00031]
            far, _, _ = cast(start[None], np.array([[0, -1.0, 0]]), p, tri)
            if not np.isfinite(far[0]):
                problems.append(
                    ("S1", f"{name}: a vertical ray over the grip hits nothing")
                )
            back = exterior(p, tri)["back"]
            if back:
                problems.append(
                    (
                        "S1",
                        f"{name}: {back} of {EXTERIOR_RAYS} exterior rays meet a back face",
                    )
                )
        label = weld(p)
        label = join(label, label[tri[:, 0]], label[tri[:, 1]])
        label = join(label, label[tri[:, 0]], label[tri[:, 2]])
        owner = label[tri[:, 0]]
        order = np.argsort(owner, kind="stable")
        cuts = np.flatnonzero(np.diff(owner[order])) + 1
        for piece in np.split(order, cuts):
            used, local = np.unique(tri[piece], return_inverse=True)
            size = np.ptp(p[used], axis=0)
            if name not in moves and (size.min() < 0.03 or size.max() > 0.75):
                continue
            found = topology(p[used], n[used], local.reshape(-1, 3))
            if found["open_edges"]:
                centre = np.round((p[used].min(0) + p[used].max(0)) / 2, 2).tolist()
                problems.append(
                    (
                        "S2",
                        f"{name} at {centre}, {np.round(size, 3).tolist()} m: "
                        f"{found['open_edges']} open edges",
                    )
                )
    return problems


# ---------- unit ----------


def expected(blueprint):
    if blueprint.get("schema") == "mirasa.unit-blueprint/2":
        from foundation.kit import gates

        return Counter(gates.expected(blueprint))
    want = Counter()
    for fixture in blueprint.get("fixtures", []):
        want.update(INVENTORY.get(fixture["type"], {}))
    return want


def scene_file(build, frame):
    """The build's one scene. Frames before mirasa.unit-frame/2 do not name it."""
    if frame.get("scene"):
        return build / "web" / Path(frame["scene"]).name
    (only,) = (build / "web").glob("*.glb")
    return only


def baked_light(build, frame, nodes):
    """Look up what the lightmap gives every vertex: sky, lamps, and the direct pools apart.

    A downlight right above a vase shines on its floor and past its sides, which says
    nothing about the shape. The bounce does."""
    from foundation.kit.light import Pages

    tiers = frame["lightmap"]["tiers"]
    tier = "native" if "native" in tiers else "web"
    pages = Pages(Path(build), tier, tiers[tier])
    for name, prims in nodes.items():
        page = frame["lightmap"]["pages"].get(name.rstrip("0123456789"), 0)
        for prim in prims.values():
            if prim["light"] is not None:
                prim["baked"] = pages.read(page, prim["light"].astype("f8") * pages.size)[:, :3]


def verify(build, blueprint=None):
    """Run the gate on a build directory and return its report."""
    build = Path(build)
    frame = json.loads((build / "web/unit_frame.json").read_text())
    nodes, digest = load_glb(scene_file(build, frame))
    report = dict(glb_sha256=digest, bodies=[], problems=[])
    problems = report["problems"]
    path = build / "solids.json"
    if not path.exists():
        problems.append(("S4", "no solids.json: this build has no declared bodies"))
        problems += scan_legacy(nodes, frame)
        report["ok"] = False
        return report
    if "lightmap" in frame:
        baked_light(build, frame, nodes)
    solids = json.loads(path.read_text())
    if solids.get("schema") != SCHEMA or solids.get("glb_sha256") != digest:
        problems.append(("S4", "solids.json does not describe this GLB"))
        report["ok"] = False
        return report
    covered = {}
    found = Counter()
    hollow, loose = set(), {}
    # Vessels first, so a prop is counted by its vessel and not by its decoration.
    for body in sorted(solids["bodies"], key=lambda b: b["kind"] == "solid"):
        prims = nodes[body["node"]]
        for span in body["spans"]:
            mask = covered.setdefault(
                (body["node"], span["finish"]),
                np.zeros(len(prims[span["finish"]]["i"]), "i4"),
            )
            if body["kind"] != "receptacle":
                mask[span["first"] : span["first"] + span["count"]] += 1
        shape = gather(prims, body["spans"])
        issues, seen = check_body(body, shape)
        problems += issues
        # Tea, pumps and lids belong in or on their vessels. Decoration does not.
        # A basin cannot opt out: a solid ball once filled one, and every gate passed.
        if body.get("clear") or "basin" in body["label"] and body["kind"] == "vessel":
            count = intruders(body, shape, prims)
            if count:
                problems.append(
                    (
                        "S1",
                        f"{body['label']} {body['id']}: {count} triangles of another "
                        "body show inside the cavity",
                    )
                )
        if body["kind"] != "solid":
            found[body["label"]] += 1
            hollow.add(body["node"])
        elif body["node"] not in hollow:
            loose[body["node"]] = body["label"]
        report["bodies"].append(
            dict(
                id=body["id"],
                label=body["label"],
                kind=body["kind"],
                node=body["node"],
                **seen,
            )
        )
    for item in frame.get("interactions", []):
        if item["kind"] != "move":
            continue
        prims = nodes[item["node"]]
        for finish, prim in prims.items():
            mask = covered.get((item["node"], finish))
            if mask is None or (mask != 1).any():
                problems.append(
                    (
                        "S4",
                        f"{item['node']} {finish}: triangles outside a declared body",
                    )
                )
        at, p, tri = 0, [], []
        for prim in prims.values():
            p.append(prim["p"])
            tri.append(prim["i"] + at)
            at += len(prim["p"])
        rays = exterior(np.concatenate(p), np.concatenate(tri))
        if rays["back"]:
            problems.append(
                ("S1", f"{item['node']}: {rays['back']} exterior rays meet a back face")
            )
    found.update(loose.values())
    if blueprint is not None:
        want = expected(blueprint)
        # A v2 unit names every vessel, so one that nobody asked for is also an error.
        every = set(want) | (set(found) if "unit" in blueprint else set())
        for label in sorted(every):
            count = want[label]
            if found[label] != count:
                problems.append(
                    ("S4", f"expected {count} x {label}, found {found[label]}")
                )
    # Tubes, caps and poles are shared primitives, so hold the whole interior to it.
    for name, prims in nodes.items():
        if not name.startswith(("Apartment", "Part", "Landing")):
            continue
        for finish, prim in prims.items():
            zero = int((heights(prim["p"], prim["i"]) < MIN_HEIGHT).sum())
            if zero:
                problems.append(("S2", f"{name} {finish}: {zero} zero area triangles"))
    report["ok"] = not problems
    return report


GATES = {
    "B": [f"B{i}" for i in range(1, 7)],
    "H": [f"H{i}" for i in range(1, 5)],
    "S": [f"S{i}" for i in range(1, 6)],
    "L": [f"L{i}" for i in range(1, 8)],
    "G": [f"G{i}" for i in range(1, 5)],
    "P": [f"P{i}" for i in range(1, 7)],
    "W": [f"W{i}" for i in range(1, 11)],
    "C": ["C1"],
}
EVERY = [c for names in GATES.values() for c in names]
EXPORTED = GATES["L"] + GATES["G"] + GATES["P"] + GATES["W"] + GATES["C"]


def publishing(build):
    """C1: the delivery export as ops/mirasa-ops and the app's own schema read it."""
    if not (build / "delivery/godot/index.pck").is_file():
        return None, "needs a delivery export"
    script = ROOT / "ops/mirasa-ops/tools/check-delivery.mjs"
    run = subprocess.run(["node", str(script), str(build)], capture_output=True, text=True)
    try:
        return json.loads(run.stdout), None
    except ValueError:
        return dict(ok=False, errors=[run.stderr.strip()[-400:] or "check-delivery.mjs said nothing"]), None


def acceptance(build, execute, previous, frame):
    """Gates that need the player to run, from the evidence of foundation/acceptance."""
    from foundation.acceptance import run

    found = dict(problems=[], skipped={}, absent={}, steps={})
    answers = run.run(build, None, execute, dict(previous=previous))
    for step in run.STEPS:
        answer = answers[step.name]
        if isinstance(answer, str):
            found["skipped"].update({g: f"{step.name}: {answer}" for g in step.gates})
            continue
        found["steps"][step.name] = dict(ok=answer["ok"], seconds=answer["seconds"])
        if not answer["ok"]:
            found["problems"] += [(g, run.why(answer)) for g in run.blamed(step, answer)]
    if not any(a["kind"] == "move" for a in frame["interactions"]):
        found["absent"]["W6"] = "nothing in this home can be picked up"
    return found


def judge(args, report, skipped, absent):
    """Every gate of a unit, on data alone or on its build."""
    from foundation.kit import catalog, gates

    if catalog.PATH.read_text() != catalog.render():
        report["problems"].append(("B1", "the kit catalog is stale: run python -m foundation.kit.catalog"))
    if args.static:
        return gates.static(args.unit)
    from foundation.kit import budgets, light, privacy

    build = args.build.resolve()
    frame = json.loads((build / "web/unit_frame.json").read_text())
    nodes, digest = load_glb(scene_file(build, frame))
    plan = gates.built(args.unit, build, nodes, digest)
    # First the suites: the gates below read what they measured.
    played = acceptance(build, not args.no_run, args.previous, frame)
    made = budgets.built(args.unit, build, nodes)
    shone = light.built(build, nodes, frame)
    kept = privacy.built(args.unit, build, frame)
    for part in (played, made, shone, kept):
        plan["problems"] += part["problems"]
        skipped.update(part["skipped"])
        absent.update(part.get("absent", {}))
    published, reason = publishing(build)
    if reason:
        skipped["C1"] = reason
    else:
        plan["problems"] += [("C1", text) for text in published["errors"]]
        report["publishing"] = published
    report["budgets"], report["light"] = made["report"], shone["report"]
    report["privacy"], report["steps"] = kept["report"], played["steps"]
    return plan


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--build", type=Path)
    parser.add_argument("--unit", type=Path, help="unit directory, for every gate but S")
    parser.add_argument("--static", action="store_true", help="check the unit without a build")
    parser.add_argument("--no-run", action="store_true", help="start neither Godot nor Chrome")
    parser.add_argument("--previous", type=Path, help="an earlier build, for the contact sheets")
    parser.add_argument("--blueprint", type=Path, help="v1 or v2 plan, for S4 alone")
    parser.add_argument("--json", type=Path, help="the full report (default BUILD/verify.json)")
    args = parser.parse_args()
    if args.static and (args.build or not args.unit):
        parser.error("--static takes --unit and no --build")
    if not args.static and not args.build:
        parser.error("give --build, or --unit with --static")
    # Say what did not run, and what cannot apply, rather than leave either out.
    skipped, absent = {}, {}
    report = dict(schema="mirasa.verify/1", bodies=[], problems=[])
    if args.build:
        source = args.unit / "blueprint.json" if args.unit else args.blueprint
        report |= verify(args.build, json.loads(source.read_text()) if source else None)
        if not report["bodies"]:
            tally = {check for check, _ in report["problems"]}
            absent.update({c: "no declared bodies" for c in GATES["S"] if c not in tally})
    else:
        skipped.update({c: "needs a build" for c in [*GATES["S"], "H4", *EXPORTED]})
    if args.unit:
        plan = judge(args, report, skipped, absent)
        report["problems"] += plan["problems"]
        report["assumed"] = plan.get("assumed", [])
        if "assumed" not in plan:
            stopped = {c for c, _ in plan["problems"]}
            for c in [*GATES["B"], *GATES["H"]]:
                if c not in stopped and c != "B6":
                    skipped[c] = "the unit's data is not valid"
    else:
        skipped.update({c: "needs --unit" for c in GATES["B"] + GATES["H"] + EXPORTED})
    for body in report["bodies"]:
        if body["kind"] != "solid":
            print(json.dumps(body))
    tally = Counter(check for check, _ in report["problems"])
    for check, text in report["problems"]:
        print("FAIL", check, text)
    results = report["gates"] = {}
    for check in EVERY:
        # A failure is never hidden behind a part that did not run or does not apply.
        if tally[check]:
            results[check] = dict(status="fail", count=tally[check])
            print(check, f"FAIL ({tally[check]})")
        elif check in absent:
            results[check] = dict(status="not applicable", reason=absent[check])
            print(check, f"not applicable: {absent[check]}")
        elif check in skipped:
            results[check] = dict(status="not run", reason=skipped[check])
            print(check, f"not run: {skipped[check]}")
        else:
            results[check] = dict(status="pass")
            print(check, "pass")
    for text in report.get("budgets", {}).get("notices", []):
        print("NOTICE", text)
    if report.get("assumed"):
        print(f"ASSUMED {len(report['assumed'])} handed features have no recorded proof:")
        print(" ", ", ".join(report["assumed"]))
    full = bool(args.unit and args.build and not args.no_run)
    waiting = [c for c, r in results.items() if r["status"] == "not run"]
    report["ok"] = not report["problems"] and not (full and waiting)
    report["complete"] = not waiting
    target = args.json or (args.build / "verify.json" if args.unit and args.build else None)
    if target:
        target.write_text(json.dumps(report, indent=1))
    if full:
        failed = [c for c, r in results.items() if r["status"] == "fail"]
        print("VERIFY_OK every gate" if report["ok"] else f"VERIFY_FAILED {failed}, not run {waiting}")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
