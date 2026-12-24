"""Exposure and white balance of the listing's photos against pictures of the tour.

    python foundation/tools/look.py <photos> <pictures> [--unit units/<id>]

Both folders hold the same views under the same names, the pictures taken from the photos' own
cameras in a draft or a full build. Prints what ``tour.look`` should be. A photographer opens
the camera for a dark interior and lets its lamps look white. One setting for every home shows
such a flat too dark and too brown.

It compares the median and the bright parts of each pair and takes the middle of all pairs, so
one retouched photo or one wrong wall does not decide. Look at the result beside the photos.
"""

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

LUMA = np.array([0.2126, 0.7152, 0.0722])
KINDS = (".jpg", ".jpeg", ".png", ".webp")
# How much brighter the display gets with the exposure, measured in the player's own tone curve.
SLOPE = 1.2
# Listing photos are lifted beyond what a room looks like, so go only this share of the way.
TRUST = 0.7
EXPOSURE, WARMTH = (0.7, 1.8), (0.6, 1.4)


def light(path):
    with Image.open(path) as im:
        a = np.asarray(im.convert("RGB").resize((160, 120), Image.BOX), "f8").reshape(-1, 3) / 255
    return np.where(a > 0.04045, ((a + 0.055) / 1.055) ** 2.4, a / 12.92)


def compare(photo, picture):
    """(brightness, warmth) of the photo over the picture's, without what is blown out in either."""
    a, b = light(photo), light(picture)
    kept = ((a @ LUMA) < 0.93) & ((b @ LUMA) < 0.93)
    if kept.mean() < 0.3:
        return None
    a, b = a[kept], b[kept]
    lift = np.sqrt(np.prod([np.quantile(a @ LUMA, q) / max(np.quantile(b @ LUMA, q), 1e-3) for q in (0.5, 0.75)]))
    warm = [v[:, 0].mean() / max(v[:, 2].mean(), 1e-3) for v in (a, b)]
    return lift, warm[0] / warm[1]


def advise(pairs, now=None):
    """What ``tour.look`` should be, given what it was when the pictures were taken."""
    now = now or {}
    lift, warm = np.exp(np.median(np.log(pairs), 0))
    exposure = now.get("exposure", 1) * lift ** (TRUST / SLOPE)
    warmth = now.get("warmth", 1) * warm**TRUST
    return dict(exposure=round(float(np.clip(exposure, *EXPOSURE)), 2), warmth=round(float(np.clip(warmth, *WARMTH)), 2))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("photos", type=Path)
    parser.add_argument("pictures", type=Path)
    parser.add_argument("--unit", type=Path, help="the unit whose present tour.look the pictures show")
    args = parser.parse_args()
    shots = {p.stem: p for p in args.pictures.iterdir() if p.suffix.lower() in KINDS}
    pairs = []
    for photo in sorted(p for p in args.photos.iterdir() if p.suffix.lower() in KINDS and p.stem in shots):
        found = compare(photo, shots[photo.stem])
        if found:
            pairs.append(found)
            print(f"{photo.stem}: photo {found[0]:.2f} times as bright, {found[1]:.2f} times as warm")
    if len(pairs) < 3:
        print("LOOK_FAILED needs three views that exist in both folders")
        return 1
    now = json.loads((args.unit / "blueprint.json").read_text()).get("tour", {}).get("look") if args.unit else None
    print("LOOK_OK", json.dumps(dict(look=advise(pairs, now), pairs=len(pairs))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
