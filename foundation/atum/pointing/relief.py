#!/usr/bin/env python3
"""The relief of a scanned patch of ground, in metres.

    python3 tools/polyhaven.py find sand
    python3 -m tools.measuring.relief HEIGHTS.png NORMALS.png OUT.webp.bin --size 20 [--across 2048] [--upto 3] [--turn 90] [--shrink 6] [--flatten 0.65]

Libraries give a height picture without saying how many metres its range spans, and leave the depth to taste. The normal picture of the same scan
knows: a height's slope has to be that normal's. This fits the one to the other, wavelength by wavelength, and refuses a pair that does not agree.

--upto      swells longer than this many metres go. The ground itself has them.
--turn      degrees, 90 at a time, clockwise as seen on the picture.
--shrink    a pattern that comes at any size, such as wind ripples, made this many times smaller, in depth as well: its slopes stay.
--flatten   and then this share of its depth.

OUT is one grey channel, lossless: 0.5 the mean, its range the --range in metres. It repeats like the scan. shore/sand_relief.gd draws from it.
Needs numpy and pillow.
"""
import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
BANDS = ((0.004, 0.01), (0.01, 0.02), (0.02, 0.04), (0.04, 0.08))      # shares of the patch: long enough for the pixels, short enough for a flattened normal


def grey(path):
    a = np.asarray(Image.open(path)).astype(float)
    a = a[..., 0] if a.ndim == 3 else a
    return a / (65535 if a.max() > 255 else 255)


def slopes(path, down=False):
    a = np.asarray(Image.open(path)).astype(float)[..., :3]
    n = a / (65535 if a.max() > 255 else 255) * 2 - 1
    up = np.clip(n[..., 2], 0.1, None)
    # Green up is against the rows, green down along them.
    return -n[..., 0] / up, n[..., 1] / up * (-1 if down else 1)


def waves(shape, pixel):
    ky, kx = np.meshgrid(np.fft.fftfreq(shape[0], pixel) * 2 * np.pi, np.fft.fftfreq(shape[1], pixel) * 2 * np.pi, indexing="ij")
    return kx, ky


def depth(heights, across, down, size):
    """Metres that the range 0 to 1 of `heights` spans, how well the two agree (1 is all), and both for each band."""
    kx, ky = waves(heights.shape, size / heights.shape[1])
    h, x, y = (np.fft.fft2(a) for a in (heights, across, down))
    k = np.hypot(kx, ky) * size / (2 * np.pi)
    rows, top, low, seen = [], 0.0, 0.0, 0.0
    for short, long in BANDS:
        m = (k > 1 / long) & (k <= 1 / short)
        g, s = np.r_[1j * kx[m] * h[m], 1j * ky[m] * h[m]], np.r_[x[m], y[m]]
        a, b, c = (g.conj() * s).sum().real, (np.abs(g) ** 2).sum(), (np.abs(s) ** 2).sum()
        rows.append((short * size, long * size, a / b if b else 0.0, a / np.sqrt(b * c) if b and c else 0.0))
        top, low, seen = top + a, low + b, seen + c
    if low <= 0 or seen <= 0:
        raise SystemExit("There is no relief in these pictures")
    return top / low, top / np.sqrt(low * seen), rows


def level(heights, size, upto):
    """Without swells longer than `upto`, faded over an octave, and still repeating."""
    kx, ky = waves(heights.shape, size / heights.shape[1])
    k = np.hypot(kx, ky) * upto / (2 * np.pi)
    keep = np.clip(np.log2(np.maximum(k, 1e-9)) + 1, 0, 1)
    return np.fft.ifft2(np.fft.fft2(heights) * keep * keep * (3 - 2 * keep)).real


def fewer(a, across):
    """Averaged down to `across` pixels. Whole steps only, or its edges would no longer meet."""
    step = a.shape[0] // across
    assert step >= 1 and a.shape[0] == a.shape[1] == across * step, f"{a.shape} does not go into {across}"
    return a.reshape(across, step, across, step).mean((1, 3))


def make(heights, across_down, size, across=2048, upto=3.0, turn=0, shrink=1.0, flatten=1.0, span=0.16, agree=0.9):
    metres, share, rows = depth(heights, *across_down, size)
    if not share >= agree:
        raise SystemExit(f"The heights and the normals agree by {share:.2f} only. Are they of one scan, and is green up?")
    h = np.rot90(fewer(level(heights * metres, size, upto), across), -turn // 90) * flatten / shrink
    out = np.round((h / span + 0.5) * 255)
    cut = float(((out < 0) | (out > 255)).mean())
    if cut > 1e-3:
        raise SystemExit(f"{cut:.2%} lie beyond a range of {span} m")
    steep = np.hypot(np.gradient(h, axis=0), np.gradient(h, axis=1)) * across * shrink / size
    return np.clip(out, 0, 255).astype("u1"), {
        "metres": round(size / shrink, 4), "range": span, "scan_depth": round(float(metres), 4), "agreement": round(float(share), 3),
        "rms": round(float(h.std()), 4), "slope_rms": round(float(np.sqrt((steep ** 2).mean())), 3),
    }, rows


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("heights"), p.add_argument("normals"), p.add_argument("out")
    p.add_argument("--size", type=float, required=True, help="metres across, as the library says")
    p.add_argument("--across", type=int, default=2048), p.add_argument("--upto", type=float, default=3.0), p.add_argument("--turn", type=int, default=0)
    p.add_argument("--shrink", type=float, default=1.0), p.add_argument("--flatten", type=float, default=1.0), p.add_argument("--range", type=float, default=0.16)
    p.add_argument("--green-down", action="store_true")
    a = p.parse_args()
    if a.turn % 90:
        raise SystemExit("--turn goes by 90 degrees")
    picture, about, rows = make(grey(a.heights), slopes(a.normals, a.green_down), a.size, a.across, a.upto, a.turn, a.shrink, a.flatten, a.range)
    for short, long, metres, share in rows:
        print(f"{short:.2f} to {long:.2f} m: {metres:.3f} m deep, agreement {share:.2f}")
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(picture).save(a.out, format="WEBP", lossless=True, quality=100, method=6)
    print(json.dumps(about), Path(a.out).stat().st_size, "bytes")


if __name__ == "__main__":
    main()
