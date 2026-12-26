"""Blur what photos.json hides, and bring the sanitised photos within the size budget.

    python foundation/tools/gallery.py units/<id> <clean folder>

Changes files in the clean folder only, and only those that photos.json lists and that are
too large (600 KB or 2560 px, docs/TURNKEY_ENGINE_PLAN.md 2.4) or still show an area listed
under "hide". It refuses a photo that still carries metadata: that is an original, and
originals are never written to.
"""

import argparse
import io
import json
import sys
import unicodedata
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from foundation.kit import privacy  # noqa: E402

# Below this quality a photo gets smaller instead of blockier.
QUALITIES = (90, 86, 82, 78)


def shrink(path, hide=()):
    """The photo within both budgets and with nothing to hide, as bytes, or None if it was."""
    with Image.open(path) as im:
        icc, image = im.info.get("icc_profile"), im.convert("RGB")
    bare = privacy.uncovered(image, hide)
    for area in bare:
        privacy.cover(image, area)
    small = path.stat().st_size <= privacy.PHOTO_BYTES and max(image.size) <= privacy.PHOTO_EDGE
    if small and not bare:
        return None
    if privacy.uncovered(image, hide):
        raise ValueError(f"{path.name}: areas under \"hide\" overlap, and each cover spoils the other. Join them into one")
    edge = min(max(image.size), privacy.PHOTO_EDGE)
    while True:
        small = image.copy()
        small.thumbnail((edge, edge), Image.Resampling.LANCZOS)
        for quality in QUALITIES:
            data = io.BytesIO()
            small.save(data, "JPEG", quality=quality, optimize=True, progressive=True, icc_profile=icc)
            if len(data.getvalue()) <= privacy.PHOTO_BYTES:
                return data.getvalue()
        edge = int(edge * 0.85)


def fit(unit, folder):
    listed = json.loads((Path(unit) / "photos.json").read_text())["photos"]
    held = {unicodedata.normalize("NFC", p.name): p for p in Path(folder).iterdir()
            if p.is_file() and not p.is_symlink() and p.stat().st_nlink == 1}
    names = list(dict.fromkeys(unicodedata.normalize("NFC", p["file"]) for p in listed))
    missing = [n for n in names if n not in held]
    if missing:
        raise ValueError(f"Not in {folder}: {missing}")
    dirty = privacy.dirty([held[n] for n in names])
    if dirty:
        raise ValueError(f"Run mirasa-ops sanitize first. Metadata in: {dirty}")
    hide = {n: [a for p in listed if unicodedata.normalize("NFC", p["file"]) == n for a in p.get("hide", [])]
            for n in names}  # fmt: skip
    changed = {}
    for name in names:
        before, data = held[name].stat().st_size, shrink(held[name], hide[name])
        if data is not None:
            held[name].write_bytes(data)
            changed[name] = [before, len(data)]
    return dict(photos=len(names), changed=changed)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("unit", type=Path)
    parser.add_argument("folder", type=Path)
    args = parser.parse_args()
    try:
        print("GALLERY_OK", json.dumps(fit(args.unit, args.folder), ensure_ascii=False))
    except ValueError as problem:
        sys.exit(f"GALLERY_REFUSED {problem}")


if __name__ == "__main__":
    main()
