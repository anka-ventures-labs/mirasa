"""Is a closed or hollow body really one? Ray and edge checks for things a player can pick up.

S1  no ray through the mouth leaves through the wall, and nothing foreign shows inside
S2  one watertight surface: every edge shared by two faces, no flat face, no overlap,
    normals outward, positive volume
S3  wall, lip and floor keep their thickness, and the mouth is open down to the floor

Game assets are often open on purpose, such as a leaf or a sail. Check what is meant to
be solid or hollow. Darkness inside a vessel is a matter of its light, not checked here.
"""

import numpy as np

from .piece import MIN_WALL, norm

WELD = 5e-6  # metres. Far below any wall, just above float32 noise at 16 m.
# Zero area means a height under half a micron, whatever the triangle's length.
MIN_HEIGHT = 5e-7
SLACK = 0.01  # metres that a basin's wall may lie behind its declared opening
LID = 0.005  # metres above a mouth that must be free too


def merge(pieces):
    """Stitch pieces into one mesh that remembers the role of each triangle."""
    at, p, n, tri, role = 0, [], [], [], []
    for piece in pieces:
        p.append(piece[0])
        n.append(piece[1])
        tri.append(piece[3].reshape(-1, 3) + at)
        role += [piece.role] * len(tri[-1])
        at += len(piece[0])
    return dict(p=np.concatenate(p).astype("f8"), n=np.concatenate(n).astype("f8"),
                tri=np.concatenate(tri), role=np.array(role))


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
    # Two bodies in one hide each other's faults, such as one turned inside out.
    whole = join(np.arange(size), np.r_[t[:, 0], t[:, 1]], np.r_[t[:, 1], t[:, 2]])
    middle = p.mean(0)
    volume = np.bincount(whole[t[:, 0]], (np.cross(a - middle, b - middle) * (c - middle)).sum(1) / 6)
    volume = volume[np.unique(whole[t[:, 0]])] if len(t) else np.zeros(1)
    lengths = np.linalg.norm(n[np.unique(tri)], axis=1)
    against = int(((n[solid] * face[:, None]).sum(2) <= 0).sum())
    return dict(
        zero_area=int(flat.sum()),
        open_edges=open_edges,
        shared_edges=repeated,
        pinched=pinched,
        bodies=len(volume),
        volume=float(volume.min()),
        bad_normals=int((~np.isfinite(lengths) | (abs(lengths - 1) > 1e-3)).sum())
        + against,
    )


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


def gap(p, one, other):
    """Shortest way from the corners of some triangles to the surface of others."""
    if not len(one) or not len(other):
        return np.inf
    spots, corners, least = p[np.unique(one)], p[other], np.inf
    edges = np.roll(corners, -1, axis=1) - corners
    normal = np.cross(edges[:, 0], edges[:, 1])
    normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-20)
    inward = np.cross(normal[:, None], edges)
    size = np.maximum((edges**2).sum(2), 1e-20)
    step = max(1, 500_000 // len(other))
    for j in range(0, len(spots), step):
        away = spots[j : j + step, None, None] - corners[None]
        along = np.clip((away * edges).sum(3) / size, 0, 1)
        least = min(least, float(np.linalg.norm(away - along[..., None] * edges, axis=3).min()))
        over = ((away * inward).sum(3) >= 0).all(2)
        if over.any():
            least = min(least, float(abs((away[:, :, 0] * normal).sum(2))[over].min()))
    return least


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
    # Thickness: walk into the material from the middle of every triangle of the liner, lip and base.
    centre = p[tri].mean(1)
    face = np.cross(p[tri[:, 1]] - p[tri[:, 0]], p[tri[:, 2]] - p[tri[:, 0]])
    face /= np.maximum(np.linalg.norm(face, axis=1, keepdims=True), 1e-20)
    pick = np.flatnonzero(np.isin(role, ["liner", "floor", "rim", "base"]))
    if not len(pick):
        bad("S3", "no lip, liner or floor at all")
        return
    thick, _, out = cast(centre[pick], -face[pick], p, tri)
    if (out >= 0).any():
        bad("S3", "an inward ray does not leave through the far side of the wall")
    # A slope or a ridge is thinnest at a corner, across to the nearest point of the other side.
    inside, outside = tri[np.isin(role, ["liner", "floor"])], tri[np.isin(role, ["outer", "base"])]
    wall = min(float(thick.min()), gap(p, inside, outside), gap(p, outside, inside))
    seen["min_wall_mm"] = round(wall * 1000, 2)
    if wall < MIN_WALL:
        bad("S3", f"wall thins to {wall * 1000:.2f} mm")
    base = thick[role[pick] == "floor"]
    if not len(base):
        bad("S3", "no floor under the cavity")
        return
    seen["min_base_mm"] = round(float(base.min()) * 1000, 2)
    if base.min() < max(MIN_WALL, 0.9 * body["base"]):
        bad("S3", f"floor thins to {base.min() * 1000:.2f} mm")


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
    far, _, facing = cast(start, d, m["p"], m["tri"])
    seen["mouth_rays"] = len(d)
    # What stops a ray must be the basin's own wall or floor, not something behind a gap in it.
    met = start + d * np.where(facing > 0, far, 0)[:, None] - mouth
    past = np.stack([abs(met @ norm(a)) - np.linalg.norm(a) for a in (along, across)] + [met @ down - np.linalg.norm(floor - mouth)], 1)
    leaks = (facing <= 0) | (past > SLACK).any(1)
    if leaks.any():
        bad("S1", f"{int(leaks.sum())} of {len(d)} rays leak from the basin")


def clip(corners, low, high):
    """The part of one triangle inside a box, as a polygon."""
    shape = list(corners)
    for axis in range(3):
        for side, sign in ((low, 1), (high, -1)):
            inside = [sign * (q[axis] - side[axis]) for q in shape]
            kept = []
            for k, q in enumerate(shape):
                a, b = inside[k - 1], inside[k]
                if (a < 0) != (b < 0):
                    kept.append(shape[k - 1] + (q - shape[k - 1]) * a / (a - b))
                if b >= 0:
                    kept.append(q)
            shape = kept
            if not shape:
                return np.empty((0, 3))
    return np.array(shape)


def foreign(body, m, corners):
    """How many triangles of other things lie in the mouth or show in the cavity. ``corners`` is (n, 3, 3)."""
    mouth, floor, along, across = (np.array(body[k], float) for k in ("mouth", "floor", "along", "across"))
    corners = np.asarray(corners, float).reshape(-1, 3, 3)
    down = norm(floor - mouth)
    used = m["p"][np.unique(m["tri"])]
    low, high = np.minimum(used.min(0), mouth - down * LID), np.maximum(used.max(0), mouth - down * LID)
    corners = corners[((corners.max(1) >= low) & (corners.min(1) <= high)).all(1)]
    if not len(corners):
        return 0
    found = np.zeros(len(corners), bool)
    # A lid: straight down from just above the opening.
    rings = [(0, 1), (0.4, 8), (0.8, 16)]
    spots = np.array([mouth + r * (np.cos(a) * along + np.sin(a) * across) for r, turns in rings for a in np.linspace(0, 2 * np.pi, turns, endpoint=False)])
    start, d = spots - down * LID, np.broadcast_to(down, spots.shape)
    own, _, _ = cast(start, d, m["p"], m["tri"])
    far, hit, _ = cast(start, d, corners.reshape(-1, 3), np.arange(len(corners) * 3).reshape(-1, 3))
    found[hit[far < own - 1e-6]] = True
    # Anything else: look from the opening at the part of each triangle that is near the vessel.
    aims, owner = [], []
    for k in np.flatnonzero(~found):
        part = clip(corners[k], low, high)
        if len(part):
            middle = part.mean(0)
            aims += [middle, *(middle + (part - middle) * 0.98)]
            owner += [k] * (len(part) + 1)
    if aims:
        aims, owner = np.array(aims), np.array(owner)
        for ring, turns in ((0, 1), (0.8, 8)):
            for a in np.linspace(0, 2 * np.pi, turns, endpoint=False):
                eye = mouth + ring * (np.cos(a) * along + np.sin(a) * across) - down * 1e-4
                d = aims - eye
                far = np.maximum(np.linalg.norm(d, axis=1), 1e-9)
                hit, _, _ = cast(np.broadcast_to(eye, d.shape), d / far[:, None], m["p"], m["tri"])
                found[owner[(hit > far) & (d @ down > 0)]] = True
    return int(found.sum())


def describe(label, vessel):
    """The ``body`` of an upright vessel as ``hollow_lathe`` made it, before it is placed."""
    return dict(label=label, kind="vessel", mouth=[0, vessel.mouth, 0], floor=[0, vessel.floor, 0],
                along=[vessel.bore, 0, 0], across=[0, 0, vessel.bore * vessel.ratio], base=vessel.base)


def check(body, pieces, others=None):
    """Problems as (code, sentence), and what was measured.

    ``body`` has a ``label`` and a ``kind``: solid, vessel or receptacle. The last two add
    ``mouth`` and ``floor`` as points, ``along`` and ``across`` as half axes of the opening,
    and a vessel its ``base`` thickness. ``describe`` fills them in for a turned vessel."""
    problems, seen, m = [], {}, merge(pieces)

    def bad(code, text):
        problems.append((code, f"{body['label']}: {text}"))

    found = topology(m["p"], m["n"], m["tri"])
    seen["triangles"] = len(m["tri"])
    # A basin is assembled from closed bodies that touch, so their edges may be shared.
    basin = body["kind"] == "receptacle"
    for key in ("zero_area", "open_edges", "bad_normals") + (() if basin else ("shared_edges", "pinched")):
        if found[key]:
            bad("S2", f"{found[key]} {key.replace('_', ' ')}")
    if found["volume"] <= 0:
        bad("S2", f"signed volume {found['volume']:.3g}")
    if basin:
        check_receptacle(body, m, bad, seen)
    else:
        if found["bodies"] > 1:
            bad("S2", f"{found['bodies']} separate bodies in one: check each by itself")
        crossed = crossings(m["p"], m["tri"])
        if crossed:
            bad("S2", f"{crossed} lines find overlapping or inverted walls")
        if body["kind"] == "vessel":
            check_vessel(body, m, bad, seen)
    if others is not None and body["kind"] != "solid":
        count = foreign(body, m, others)
        if count:
            bad("S1", f"{count} triangles of something else lie in the mouth or show inside")
    return problems, seen
