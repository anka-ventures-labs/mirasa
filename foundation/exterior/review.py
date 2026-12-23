"""Prepare and record the privacy review of a photographed view.

    python -m foundation.exterior.review --unit units/<id> --media <private folder> --out <private folder>
    python -m foundation.exterior.review ... --reviewer "<who looked>" --note "<what they saw>"

The first form writes the sanitised atlas and enlarged sheets. Look at every sheet. The
second form binds the review to the spec and to the exact pixels. Any later change to
either voids it, and the compiler then shows an illustration instead.
"""

import argparse
import datetime
import json
import re
from pathlib import Path

import numpy as np
from PIL import Image

from . import pano
from .build import bound


def sheets(rgba, out, skipped=0):
    """Every region at twice its size, in tiles that fit a screen. Alpha is shown too."""
    made = []
    for name, (x, y, w, h) in pano.REGIONS.items():
        y -= skipped
        if not 0 <= y < rgba.shape[0]:
            continue
        part = Image.fromarray(rgba[y : y + h, x : x + w])
        for k in range(0, h, 512):
            tile = part.crop((0, k, w, min(h, k + 512)))
            tile = tile.convert("RGB").resize((tile.width * 2, tile.height * 2), Image.Resampling.LANCZOS)
            path = out / f"review-{name}-{k // 512}.png"
            tile.save(path)
            made.append(path)
    Image.fromarray(rgba[..., 3]).save(out / "review-alpha.png")
    return made


def record(spec, rgba, who, note):
    return dict(
        reviewed_by=who,
        reviewed_at=datetime.date.today().isoformat(),
        note=note,
        spec_sha256=bound(spec),
        pixels_sha256=pano.pixel_digest(rgba),
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--unit", type=Path, required=True)
    parser.add_argument("--media", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--reviewer")
    parser.add_argument("--note", default="")
    args = parser.parse_args()
    if args.reviewer is not None and (not args.reviewer.strip() or not args.note.strip()):
        parser.error("a review needs a reviewer and a note")
    path = args.unit / "exterior.json"
    spec = json.loads(path.read_text())
    rgba = pano.compose(spec, args.media)
    assert np.isfinite(rgba).all()
    args.out.mkdir(parents=True, exist_ok=True)
    atlas = args.out / "exterior.png"
    stamp = args.out / "review-input.json"
    current = dict(spec_sha256=bound(spec), pixels_sha256=pano.pixel_digest(rgba))
    if not args.reviewer:
        stamp.unlink(missing_ok=True)
        atlas.write_bytes(pano.png(rgba))
        for sheet in sheets(rgba, args.out, pano.extent(spec)[2]):
            print("LOOK", sheet)
        stamp.write_text(json.dumps(current))
        return
    # Do not silently remake the sheets and approve new pixels on the second invocation.
    if not stamp.is_file() or json.loads(stamp.read_text()) != current or not atlas.is_file():
        parser.error("prepare and inspect the review sheets for this spec and picture first")
    with Image.open(atlas) as image:
        if not np.array_equal(rgba, np.asarray(image.convert("RGBA"))):
            parser.error("the review atlas changed, prepare and inspect it again")
    reviewed = dict(spec, review=record(spec, rgba, args.reviewer, args.note))
    # One line per point or pose, so a person can read the numbers and a diff stays small.
    saved = re.sub(r"\[[^\[\]{}\"]*\]", lambda m: " ".join(m[0].split()).replace("[ ", "[").replace(" ]", "]"),
                   json.dumps(reviewed, ensure_ascii=False, indent=1)) + "\n"  # fmt: skip
    assert bound(json.loads(saved)) == bound(spec)
    path.write_text(saved)
    print("REVIEWED", current["pixels_sha256"])


if __name__ == "__main__":
    main()
