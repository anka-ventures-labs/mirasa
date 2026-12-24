"""Furnish a place from the command line.

    python3 -m tools.interior PLACE.json FOLDER [--name NAME] [--light draft|web|native] [--maps] [--scans FOLDER]
"""

import argparse
import sys
from pathlib import Path

from .build import read, save, unreached


def main():
    parser = argparse.ArgumentParser(prog="python3 -m tools.interior", description="Furnish a place: a GLB, and data to walk and use it.")
    parser.add_argument("place", type=Path, help="the description, see README.md")
    parser.add_argument("folder", type=Path)
    parser.add_argument("--name", help="of the files, or that of the description")
    parser.add_argument("--light", choices=["draft", "web", "native"], help="bake the light too")
    parser.add_argument("--maps", action="store_true", help="draw wood, stone and cloth and put them into the GLB")
    parser.add_argument("--scans", type=Path, help="scanned wood and cloth from tools/polyhaven.py, for --maps")
    args = parser.parse_args()
    name = args.name or args.place.stem
    try:
        data = save(read(args.place), args.folder, name, args.light, args.maps, args.scans)
    except (ValueError, OSError) as problem:
        sys.exit(f"{args.place.name}: {problem}")
    size = (args.folder / data["model"]).stat().st_size
    print(f"{args.folder / name}.glb, {size / 1e6:.1f} MB, {len(data['interactions'])} things to use, {len(data['blocks'])} blocks")
    if data.get("standins"):
        print(f"Drawn figures stand in for scans of {', '.join(data['standins'])}")
    if lost := unreached(data):
        print(f"Nobody can walk from the start into: {', '.join(lost)}")


if __name__ == "__main__":
    main()
