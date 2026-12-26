#!/usr/bin/env python3
"""Exposure and white balance of photographs against pictures of the place that was built after them.

    python3 tools/measuring/look.py PHOTOS PICTURES [--exposure 1] [--warmth 1]

Both folders hold the same views under the same names, the pictures drawn from the photos' own cameras. Prints what
exposure and warmth should be, given what they were when the pictures were drawn. A photographer opens the camera for a
dark interior and lets its lamps look white. One setting for every place shows such a room too dark and too brown.

It compares the median and the bright parts of each pair and takes the middle of all pairs, so
one retouched photo or one wrong wall does not decide. Look at the result beside the photos.
"""

import argparse
import json
import sys
from pathlib import Path

import numpy as np

LUMA = np.array([0.2126, 0.7152, 0.0722])
KINDS = (".jpg", ".jpeg", ".png", ".webp")
# How much brighter the display gets with the exposure, as a power, measured with Godot's AgX tone curve in rooms.
SLOPE = 1.2
# Published photos are often lifted beyond what a room looks like, so go only this share of the way.
TRUST = 0.7
EXPOSURE, WARMTH = (0.7, 1.8), (0.6, 1.4)


def light(path):
    from PIL import Image

    with Image.open(path) as im:
        a = np.asarray(im.convert("RGB").resize((160, 120), Image.BOX), "f8").reshape(-1, 3) / 255
    return np.where(a > 0.04045, ((a + 0.055) / 1.055) ** 2.4, a / 12.92)


def compare(photo, picture):
    """(brightness, warmth) of the photo over the picture's, without what is blown out in either.

    Warmth is red over blue. None if most of the view is blown out."""
    a, b = light(photo), light(picture)
    kept = ((a @ LUMA) < 0.93) & ((b @ LUMA) < 0.93)
    if kept.mean() < 0.3:
        return None
    a, b = a[kept], b[kept]
    lift = np.sqrt(np.prod([np.quantile(a @ LUMA, q) / max(np.quantile(b @ LUMA, q), 1e-3) for q in (0.5, 0.75)]))
    warm = [v[:, 0].mean() / max(v[:, 2].mean(), 1e-3) for v in (a, b)]
    return lift, warm[0] / warm[1]


def advise(pairs, now=None, slope=SLOPE, trust=TRUST):
    """What exposure and warmth should be, given what they were when the pictures were drawn."""
    now = now or {}
    lift, warm = np.exp(np.median(np.log(pairs), 0))
    exposure = now.get("exposure", 1) * lift ** (trust / slope)
    warmth = now.get("warmth", 1) * warm**trust
    return dict(exposure=round(float(np.clip(exposure, *EXPOSURE)), 2), warmth=round(float(np.clip(warmth, *WARMTH)), 2))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("photos", type=Path)
    parser.add_argument("pictures", type=Path)
    parser.add_argument("--exposure", type=float, default=1, help="with which the pictures were drawn")
    parser.add_argument("--warmth", type=float, default=1, help="with which the pictures were drawn")
    parser.add_argument("--slope", type=float, default=SLOPE, help="display brightness goes with exposure to this power")
    parser.add_argument("--trust", type=float, default=TRUST, help="share of the way to the photos")
    args = parser.parse_args()
    shots = {p.stem: p for p in args.pictures.iterdir() if p.suffix.lower() in KINDS}
    pairs = []
    for photo in sorted(p for p in args.photos.iterdir() if p.suffix.lower() in KINDS and p.stem in shots):
        found = compare(photo, shots[photo.stem])
        if found:
            pairs.append(found)
            print(f"{photo.stem}: photo {found[0]:.2f} times as bright, {found[1]:.2f} times as warm")
    if len(pairs) < 3:
        print("LOOK_FAILED needs three views that exist in both folders and are not blown out")
        return 1
    look = advise(pairs, dict(exposure=args.exposure, warmth=args.warmth), args.slope, args.trust)
    print("LOOK_OK", json.dumps(dict(look=look, pairs=len(pairs))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
