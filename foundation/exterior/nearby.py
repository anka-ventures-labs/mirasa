"""Measure the buildings that a listing's photos show through its windows, and what lies on the ground.

    python -m foundation.exterior.nearby <marks.json> --poses <poses.json> --media <folder> --elevation 45 --out <exterior.json>

The measuring is Atum World's (foundation/atum/outlook/nearby.py). The photo's camera must be known:
``foundation/tools/camera.py`` finds it and writes poses.json. The result is a ``massing`` for exterior.json, an
estimate that calls itself one. Marks are shares of the upright picture's width and height, as in camera.py.
The format is explained in foundation/exterior/README.md.
"""

import argparse
import json
from pathlib import Path

from PIL import Image, ImageOps

from foundation.atum.outlook.nearby import ground, run


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("marks", type=Path)
    p.add_argument("--poses", type=Path, required=True)
    p.add_argument("--media", type=Path, required=True)
    p.add_argument("--elevation", type=float, required=True, help="height of the home's floor above the ground, in metres")
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args()
    marks = json.loads(a.marks.read_text())
    sizes = {}
    for name, file in marks["photos"].items():
        with Image.open(a.media / file) as im:
            sizes[name] = ImageOps.exif_transpose(im).size
    try:
        poses = json.loads(a.poses.read_text())
        anchor, boxes, report = run(marks, poses, sizes, a.elevation)
        patches, lines = ground(marks, poses, sizes, a.elevation, anchor)
    except ValueError as problem:
        raise SystemExit(f"NEARBY_FAILED {problem}") from None
    spec = json.loads(a.out.read_text()) if a.out.exists() else {}
    kept = {k: spec[k] for k in ("faces", "land", "seen", "note", "ground") if k in spec}
    if patches:
        kept["ground"] = patches
    guessed = "; ".join(f"{r['name']}: {', '.join(r['guessed'])}" for r in report if r["guessed"])
    source = f"Estimated from the height of a storey in {len(marks['photos'])} photo(s)." + (f" {guessed}." if guessed else "")
    spec = dict(schema="mirasa.unit-exterior/1", mode="massing", anchor=anchor, source=source[:600], boxes=boxes, **kept)
    a.out.write_text(json.dumps(spec, indent=1, ensure_ascii=False) + "\n")
    for r in report:
        print(f"{r['name']}: {r['distance_m']} m away, marks agree within {r['spread_m']} m")
        for note in r["guessed"]:
            print(f"  LOOK {note}")
    for r in lines:
        print(r["name"], *(f"\n  LOOK {note}" for note in r["guessed"]))
    print(f"NEARBY_OK {len(boxes)} building(s)")


if __name__ == "__main__":
    main()
