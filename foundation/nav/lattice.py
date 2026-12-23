"""The 5 cm grid that tap-to-walk searches, from a unit's frame.

    python -m foundation.nav.lattice <unit_frame.json>     print a summary
    python -m foundation.nav.lattice --write <file> ...    add ``nav`` to each frame

Atum World's walk_grid (foundation/atum/walkgrid) makes the grid and explains it. This file
says which of the frame's colliders move, and that a visitor starts at the first view.
"""

import argparse
import json
from pathlib import Path

from foundation.atum.walkgrid.grid import decode, walk_grid
from foundation.kit.gates import CELL, RADIUS, floors


def permanent(frame):
    """The colliders that never move."""
    moving = leaves(frame)
    return [b for b in frame["colliders"] if b["id"] not in moving]


def leaves(frame):
    return {a["block"] for a in frame.get("interactions", []) if "block" in a}


def lattice(frame, cell=CELL, radius=RADIUS):
    eye = frame["views"][0][1]
    known = {b["id"] for b in frame["colliders"]}
    return walk_grid(
        floors(frame), frame["colliders"], (eye[0], eye[2]), sorted(leaves(frame) & known), radius, cell=cell
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("frames", type=Path, nargs="+")
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()
    for path in args.frames:
        frame = json.loads(path.read_text())
        nav = lattice(frame)
        mask, _, floor = decode(nav)
        rooms = {f["id"] for f in nav["floors"]}
        reached = {f["id"] for i, f in enumerate(nav["floors"]) if (floor == i + 1).any()}
        size = len(json.dumps(nav, separators=(",", ":")))
        print(f"{path}: {nav['dims']} cells, {mask.sum()} walkable, {size} bytes, rooms {len(reached)}/{len(rooms)}")
        if args.write:
            frame["nav"] = nav
            path.write_text(json.dumps(frame, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main()
