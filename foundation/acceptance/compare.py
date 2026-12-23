"""Contact sheets: the owner's photo, the last revision and this build, view by view.

    python foundation/acceptance/compare.py BUILD [--previous EARLIER]

Reads BUILD/shots (Metal), BUILD/compat (the Web renderer, native) and BUILD/web-shots (the
export in Chrome). Writes BUILD/compare. The sheets hold private photos: they stay in the
build folder. A person has to look at them. This script only lays them out and says which
pictures were missing.
"""

import argparse
import json
from hashlib import sha256
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps

CELL, HEAD, ROWS = (480, 300), 26, 5
INK, PAPER = "#f2ebe0", "#1d1917"


def first(folder, name, *places):
    """A picture of this view in the first folder that has one."""
    for place in places:
        for suffix in (".png", ".jpg"):
            path = folder / place / f"{name}{suffix}"
            if path.is_file():
                return path
    return None


def cell(path, text):
    tile = Image.new("RGB", (CELL[0], CELL[1] + HEAD), PAPER)
    draw = ImageDraw.Draw(tile)
    if path:
        with Image.open(path) as im:
            im = ImageOps.contain(im.convert("RGB"), CELL, Image.Resampling.LANCZOS)
        tile.paste(im, ((CELL[0] - im.width) // 2, HEAD + (CELL[1] - im.height) // 2))
    draw.text((8, 5), text if path else f"{text}: none", INK, ImageFont.load_default(14))
    return tile


def sheet(rows, path):
    width = max(len(r) for r in rows)
    page = Image.new("RGB", (width * CELL[0], len(rows) * (CELL[1] + HEAD)), PAPER)
    for y, row in enumerate(rows):
        for x, tile in enumerate(row):
            page.paste(tile, (x * CELL[0], y * (CELL[1] + HEAD)))
    page.save(path, quality=88)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("build", type=Path)
    parser.add_argument("--previous", type=Path)
    args = parser.parse_args()
    build = args.build.resolve()
    out = build / "compare"
    out.mkdir(exist_ok=True)
    for old in out.glob("sheet-*.jpg"):
        old.unlink()
    frame = json.loads((build / "web/unit_frame.json").read_text())
    photos = {}
    for photo in frame.get("photos", []):
        photos.setdefault(photo["view"], build / "web" / photo["src"])
    rows, index, missing = [], {}, []
    names = [v[0] for v in frame["views"]]
    captured = [p.stem for p in sorted((build / "shots").glob("*.png"))]
    extra = [n for n in captured if n not in names]
    for name in [*names, *extra]:
        found = dict(metal=first(build, name, "shots"), compat=first(build, name, "compat"))
        if name in names:
            found["web"] = first(build / "web-shots", f"desktop-{name}", ".")
            missing += [f"{name}.{k}" for k, v in found.items() if not v]
        row = []
        if photos:
            row.append(cell(photos.get(name), f"{name} · photo"))
        if args.previous:
            row.append(cell(first(args.previous, name, "shots"), f"{name} · before"))
        row += [cell(v, f"{name} · {k}") for k, v in found.items()]
        rows.append(row)
        index[name] = {k: sha256(v.read_bytes()).hexdigest() for k, v in found.items() if v}
    sheets = []
    for number, at in enumerate(range(0, len(rows), ROWS), 1):
        sheets.append(f"sheet-{number}.jpg")
        sheet(rows[at : at + ROWS], out / sheets[-1])
    if missing:
        raise SystemExit(f"COMPARE_FAILED no picture of {', '.join(missing)}")
    record = dict(schema="mirasa.compare/1", photos=len(photos), previous=bool(args.previous), sheets=sheets, views=index)
    (out / "index.json").write_text(json.dumps(record, indent=1) + "\n")
    print(f"COMPARE_OK {len(rows)} rows on {len(sheets)} sheets, {len(photos)} with a photo")


if __name__ == "__main__":
    main()
