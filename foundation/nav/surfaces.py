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

from foundation.atum.pointing import pack  # noqa: E402
from foundation.nav.lattice import permanent  # noqa: E402

FILE = "surfaces.bin"
CLEAR = ("glass", "glazing", "frosted")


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
    parts, boxes, drawn = [], {}, 0
    for node, prims in shown.items():
        for finish, prim in prims.items():
            corners = prim["p"][prim["i"]]
            drawn += len(corners)
            clear = frame["materials"].get(finish, {}).get("class") in CLEAR
            for k in np.unique(who[node, finish]):
                mine = corners[who[node, finish] == k]
                owner = names[k] if k >= 0 else ""
                parts.append((node, owner, clear, mine))
                if owner:
                    low, high = mine.min((0, 1)), mine.max((0, 1))
                    if owner in boxes:
                        low = np.minimum(low, boxes[owner][0])
                        high = np.maximum(high, boxes[owner][1])
                    boxes[owner] = low, high
    data, index = pack(parts)
    (folder / "web" / FILE).write_bytes(data)
    apart = {item["node"] for item in frame.get("loose", [])}
    loose = {owner for node, owner, *_ in parts if node in apart}
    plain = {k: [v.tolist() for v in pair] for k, pair in boxes.items()}
    frame["measure"] = dict(
        frame.get("measure", {}),
        surfaces=dict(index, file=FILE),
        volumes=volumes(frame, plain, loose),
    )
    path.write_text(json.dumps(frame, indent=1, ensure_ascii=False))
    return dict(drawn=drawn, kept=len(data) // 36, chunks=len(index["chunks"]), bytes=len(data))


if __name__ == "__main__":
    print(json.dumps(build(sys.argv[1])))
