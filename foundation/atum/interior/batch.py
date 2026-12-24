"""Split what stands still by room, so that each is culled, lit and reflected by itself.

One batch is one floor rectangle: ``Interior_<room>_<letter>``. The letter keeps a room
id such as ``bed2`` apart from the copy number that ends a node's name.
"""

import re

import numpy as np


# Slides a centroid off its own surface into the air it faces: walls are 8 cm or more.
OFF = 0.09


def names(rects, interior="Interior"):
    """The batch of each rectangle, in the plan's order."""
    count, found = {}, []
    for r in rects:
        k = count[r["id"]] = count.get(r["id"], -1) + 1
        room = re.sub(r"[^A-Za-z0-9]", "", r["id"].title())
        found.append(f"{interior}_{room}_{chr(97 + k)}")
    return found


def nearest(rects, at):
    """Index of the rectangle that holds a plan point, or the closest one."""
    x, z = at[0], at[2]

    def away(r):
        (a, c), (b, d) = r["min"], r["max"]
        return max(a - x, x - b, 0) + max(c - z, z - d, 0)

    return min(range(len(rects)), key=lambda i: (round(away(rects[i]), 4), i))


def anchor(pieces, facing):
    """Where a set of pieces counts as standing."""
    points = np.concatenate([p[0] for p in pieces]).astype(float)
    middle = (points.min(0) + points.max(0)) / 2
    if not facing:
        return middle
    n = np.concatenate([p[1] for p in pieces]).astype(float).mean(0)
    return middle + OFF * n


def neighbours(probes, rooms):
    """Give each reflection box those of the same room that touch it, the longest joint first.

    No wall stands between them, so the player mixes them there. It takes three."""
    ends = [[(q["pos"][i] - q["size"][i] / 2, q["pos"][i] + q["size"][i] / 2) for i in (0, 2)] for q in probes]
    for i, probe in enumerate(probes):
        joints = []
        for j in range(len(probes)):
            shared = [min(a[1], b[1]) - max(a[0], b[0]) for a, b in zip(ends[i], ends[j])]
            if j != i and rooms[i] == rooms[j] and min(shared) > -1e-3 and max(shared) > 0.05:
                joints.append((-max(shared), j))
        if joints:
            probe["beside"] = [j for _, j in sorted(joints)[:3]]


def split(s, rects, whole):
    """Move every interior piece into its room's batch.

    Pieces whose owner is in ``whole`` (fixtures and props) stay together, and so do the
    parts of one vessel or basin. Walls and openings go face by face, because their two
    sides belong to two rooms. Moving parts, curtains and the landing are left alone."""
    source = s.parts.pop(s.INTERIOR, None)
    if not source:
        return
    joint = {}
    for basin in s.receptacles:
        for _, _, piece in basin["pieces"]:
            joint[id(piece)] = ("basin", id(basin))
    sets = {}
    for m, pieces in source.items():
        for piece in pieces:
            body = getattr(piece, "body", None)
            if piece.owner in whole:
                key = ("owner", piece.owner)
            elif id(piece) in joint:
                key = joint[id(piece)]
            elif body is not None and body["kind"] != "solid":
                key = ("body", id(body))
            else:
                key = ("piece", id(piece))
            sets.setdefault(key, []).append(piece)
    listed = names(rects, s.INTERIOR)
    place = {}
    for (kind, _), pieces in sets.items():
        at = listed[nearest(rects, anchor(pieces, kind == "piece"))]
        place.update((id(piece), at) for piece in pieces)
    for name in listed:
        for m, pieces in source.items():
            mine = [p for p in pieces if place[id(p)] == name]
            if mine:
                s.parts[name][m] = mine
    # The interior leads, as the light bake and the file expect.
    rest = [g for g in s.parts if g not in listed]
    for name in rest:
        s.parts[name] = s.parts.pop(name)
    for basin in s.receptacles:
        basin["pieces"] = [(place.get(id(p), g), m, p) for g, m, p in basin["pieces"]]
    for probe, name in zip(s.spec["probes"], [n for n, r in zip(listed, rects) if r["indoors"]]):
        probe["group"] = name
    neighbours(s.spec["probes"], [r["id"] for r in rects if r["indoors"]])
    # Balconies stand under the real sky, so they reflect that and have no box.
    s.spec["open_air"] = [n for n, r in zip(listed, rects) if n in s.parts and not r["indoors"]]
