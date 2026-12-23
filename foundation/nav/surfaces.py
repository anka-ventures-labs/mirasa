"""Compact tagged geometry for pointing at things: walking taps, the tape and the fit tool.

The drawn interior has several hundred thousand triangles, mostly to hold light. A finger
needs far fewer. Flat rectangles become two triangles again, and curved cloth and small
parts snap to a 16 mm grid. Flat faces keep their exact place, so a tape between two walls
reads what the model holds. The result is ``surfaces.bin`` (float32 triangle corners in
metres, in each node's own space) and an index in ``frame.measure``:

  chunks   node, owner, glass flag, first corner, corner count and bounds
  volumes  the space each fixture and wall really fills, with its true height, for fit
"""

import json
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from foundation.nav.lattice import permanent  # noqa: E402

SCHEMA = "mirasa.surfaces/1"
FILE = "surfaces.bin"
GRID = 0.016
STEP = 2.0**-13  # 0.12 mm. Rounded floats compress, and stay far inside the 2 cm goal.
CLEAR = ("glass", "glazing")


def merge(low, high):
    """Fewer rectangles that cover the same cells as many axis-aligned ones."""
    lines = [np.unique(np.round(np.r_[low[:, i], high[:, i]], 5)) for i in (0, 1)]
    at = [np.searchsorted(lines[i], np.round((low[:, i], high[:, i]), 5)) for i in (0, 1)]
    full = np.zeros([len(line) - 1 for line in lines], bool)
    for a, b, c, d in zip(at[0][0], at[0][1], at[1][0], at[1][1]):
        full[a:b, c:d] = True
    found, growing = [], {}
    for i, row in enumerate([*full, np.zeros(full.shape[1], bool)]):
        edge = np.flatnonzero(np.diff(np.r_[False, row, False]))
        now = {(c, d): growing.get((c, d), i) for c, d in edge.reshape(-1, 2).tolist()}
        for (c, d), start in growing.items():
            if (c, d) not in now:
                found.append((lines[0][start], lines[0][i], lines[1][c], lines[1][d]))
        growing = now
    return found


def flatten(t, n):
    """Large rectangles for a coplanar grid of small ones, or None if it is another shape."""
    if len(t) % 2 or abs(n).max() < 0.9999:
        return None
    k = int(np.argmax(abs(n)))
    i, j = (k + 1) % 3, (k + 2) % 3
    # The kit draws every grid cell as two consecutive triangles.
    quad = t.reshape(-1, 6, 3)[:, :, [i, j]]
    low, high = quad.min(1), quad.max(1)
    edge = t[:, 1:] - t[:, :1]
    area = np.linalg.norm(np.cross(edge[:, 0], edge[:, 1]), axis=1).reshape(-1, 2).sum(1) / 2
    if (abs((high - low).prod(1) - area) > 1e-3 * area + 1e-8).any():
        return None
    level = np.median(t[:, :, k])
    out = []
    for a, b, c, d in merge(low, high):
        p = np.full((4, 3), level)
        p[:, i], p[:, j] = (a, b, b, a), (c, c, d, d)
        out += [p[[0, 1, 2]], p[[0, 2, 3]]]
    return np.array(out)


def reduce(t):
    """Fewer triangles over the same surface."""
    cross = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    size = np.linalg.norm(cross, axis=1)
    if (size <= 1e-12).any():
        raise ValueError("The scene holds zero area triangles")
    n = cross / size[:, None]
    offset = (t.mean(1) * n).sum(1)
    plane = np.c_[np.round(n * 500), np.round(offset / 2e-4)].astype("i8")
    _, group = np.unique(plane, axis=0, return_inverse=True)
    order = np.argsort(group.ravel(), kind="stable")
    cuts = np.flatnonzero(np.diff(group.ravel()[order])) + 1
    out, rest = [], []
    for ids in np.split(order, cuts):
        patch = flatten(t[ids], n[ids[0]])
        if patch is None:
            rest.append(ids)
        else:
            out.append(patch)
    if rest:
        soup = t[np.concatenate(rest)]
        p = soup.reshape(-1, 3)
        _, cell = np.unique(np.floor(p / GRID).astype("i8"), axis=0, return_inverse=True)
        cell = cell.ravel()
        mean = np.stack([np.bincount(cell, p[:, k]) for k in range(3)], axis=1)
        mean /= np.bincount(cell)[:, None]
        tri = cell.reshape(-1, 3)
        whole = (tri[:, 0] != tri[:, 1]) & (tri[:, 1] != tri[:, 2]) & (tri[:, 0] != tri[:, 2])
        _, once = np.unique(np.sort(tri[whole], axis=1), axis=0, return_index=True)
        out.append(mean[tri[whole][once]])
    return np.concatenate(out)


def owned(nodes, owners):
    """{(node, finish): owner index per triangle}, minus one where nobody owns it."""
    names = list(owners)
    who = {
        (node, finish): np.full(len(prim["i"]), -1)
        for node, prims in nodes.items()
        for finish, prim in prims.items()
    }
    for k, name in enumerate(names):
        for part in owners[name].values():
            for s in part:
                who[s["node"], s["finish"]][s["first"] : s["first"] + s["count"]] = k
    return names, who


def volumes(frame, boxes, loose=()):
    """Space that furniture may not enter.

    ``boxes`` holds each owner's drawn bounds and ``loose`` the owners that can be hidden.
    """
    ceiling = frame["ceiling_height"]
    carrier = {p["id"]: p.get("on", "").split(".")[0] for p in frame.get("props", [])}
    moving = {a["owner"] for a in frame.get("interactions", []) if a["kind"] == "move"}
    found, solid = [], permanent(frame)
    count = {}
    for b in solid:
        count[b.get("owner")] = count.get(b.get("owner"), 0) + 1
    for b in solid:
        owner = b.get("owner", "")
        low = [b["at"][i] - b["size"][i] / 2 for i in range(3)]
        high = [b["at"][i] + b["size"][i] / 2 for i in range(3)]
        drawn = boxes.get(owner)
        structure = b["kind"] in ("wall", "jamb", "fixed glass", "window", "louver", "rail")
        if structure or drawn is None:
            low[1], high[1] = -1.0, ceiling
        else:
            low[1], high[1] = drawn[0][1], drawn[1][1]
            if count[owner] == 1:
                # Drawn parts can reach past the walking footprint, such as chair backs.
                for i in (0, 2):
                    low[i], high[i] = min(low[i], drawn[0][i]), max(high[i], drawn[1][i])
        found.append(dict(owner=owner, kind=b["kind"], min=low, max=high, loose=owner in loose))
    known = {v["owner"] for v in found}
    fixtures = {f["id"] for f in frame["fixtures"]} | set(carrier)
    for owner in sorted((fixtures - known - moving) & set(boxes)):
        low, high = boxes[owner]
        on = carrier.get(owner, "")
        found.append(
            dict(owner=owner, kind="decor" if on else "fixture", min=low, max=high,
                 loose=owner in loose)
        )  # fmt: skip
    for v in found:
        v["min"], v["max"] = ([round(x, 4) for x in v[k]] for k in ("min", "max"))
    return found


def build(folder):
    """Write surfaces.bin beside the scene and its index into the frame."""
    from foundation.verify import load_glb

    folder = Path(folder)
    path = folder / "web/unit_frame.json"
    frame = json.loads(path.read_text())
    owners = json.loads((folder / "semantics.json").read_text())["owners"]
    nodes, _ = load_glb(folder / "web" / frame["scene"])
    shown = {
        name: prims
        for name, prims in nodes.items()
        if frame["groups"].get(name.rstrip("0123456789"), {}).get("role") in ("interior", "part")
    }
    names, who = owned(nodes, owners)
    soups, boxes, drawn = {}, {}, 0
    for node, prims in shown.items():
        for finish, prim in prims.items():
            corners = prim["p"][prim["i"]]
            drawn += len(corners)
            clear = frame["materials"].get(finish, {}).get("class") in CLEAR
            for k in np.unique(who[node, finish]):
                mine = corners[who[node, finish] == k]
                owner = names[k] if k >= 0 else ""
                soups.setdefault((node, owner, clear), []).append(mine)
                if owner:
                    low, high = mine.min((0, 1)), mine.max((0, 1))
                    if owner in boxes:
                        low = np.minimum(low, boxes[owner][0])
                        high = np.maximum(high, boxes[owner][1])
                    boxes[owner] = low, high
    chunks, blob, first = [], [], 0
    for (node, owner, clear), pieces in sorted(soups.items()):
        soup = np.concatenate([reduce(p) for p in pieces]).reshape(-1, 3)
        if not len(soup):
            continue
        soup = (np.round(soup / STEP) * STEP).astype("<f4")
        chunks.append(
            dict(
                node=node, owner=owner, glass=clear, first=first, count=len(soup),
                min=[round(float(v), 4) for v in soup.min(0)],
                max=[round(float(v), 4) for v in soup.max(0)],
            )
        )  # fmt: skip
        blob.append(soup)
        first += len(soup)
    (folder / "web" / FILE).write_bytes(np.concatenate(blob).tobytes())
    apart = {item["node"] for item in frame.get("loose", [])}
    loose = {owner for node, owner, _ in soups if node in apart}
    plain = {k: [v.tolist() for v in pair] for k, pair in boxes.items()}
    frame["measure"] = dict(
        frame.get("measure", {}),
        surfaces=dict(schema=SCHEMA, file=FILE, chunks=chunks),
        volumes=volumes(frame, plain, loose),
    )
    path.write_text(json.dumps(frame, indent=1, ensure_ascii=False))
    return dict(drawn=drawn, kept=first // 3, chunks=len(chunks), bytes=first * 12)


if __name__ == "__main__":
    print(json.dumps(build(sys.argv[1])))
