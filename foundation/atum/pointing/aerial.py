"""The aerial photograph of a place on the grid that the place draws: what colour the ground really has, and where things really are.

    python3 aerial.py plan.json out.webp

plan.json:
  photo   any file or address that rasterio opens, or a list of them. The first that knows a point gives it
  sign    an address that hands out { "token": ... } for them, if they want one, as Microsoft's Planetary Computer does without asking who you are
  frame   {"at": [lon, lat], "is": [x, z], "metres": [per degree east, per degree north]}, as in ground.py
  area    {"at": [x, z], "size": [metres across, metres down]}, z to the south
  step    metres a pixel
  bands   which of the photograph's bands, [1, 2, 3] for its colours. Four of them give the last, infrared in NAIP, as alpha

NAIP of the United States Department of Agriculture is in the public domain, 0.6 m a pixel, all of the country every two or three years. Addresses:
https://planetarycomputer.microsoft.com/api/stac/v1/search with {"collections": ["naip"], "bbox": [west, south, east, north]}, and `sign` is
https://planetarycomputer.microsoft.com/api/sas/v1/token/naip. A photograph holds the shadows of its own hour: see landscape/README.md.
Needs numpy, scipy, rasterio and Pillow.
"""
import json
import math
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from scipy import ndimage


def photograph(plan):
    """Rows from north to south, one byte a band."""
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.warp import transform
    from rasterio.windows import Window

    (lon, lat), (fx, fz), (east, north) = (plan["frame"][k] for k in ("at", "is", "metres"))
    (x0, z0), (wide, deep), step, bands = plan["area"]["at"], plan["area"]["size"], plan["step"], plan.get("bands", [1, 2, 3])
    # The middle of every pixel.
    x, z = x0 + (np.arange(round(wide / step)) + 0.5) * step, z0 + (np.arange(round(deep / step)) + 0.5) * step
    out, open_ = np.zeros((len(z), len(x), len(bands)), "u1"), np.ones((len(z), len(x)), bool)
    key = json.load(urllib.request.urlopen(plan["sign"], timeout=60))["token"] if plan.get("sign") else None

    def read(one):
        """Where every pixel lies in that photograph, and the part of it that is needed. The wait is for the network: all are fetched at once."""
        name = "/vsicurl/" + one if one.startswith("http") else one
        with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="TRUE", GDAL_HTTP_MAX_RETRY="3", GDAL_HTTP_TIMEOUT="60"), rasterio.open(name + ("?" + key if key else "")) as d:
            # The way from the grid to the photograph is smooth: every 50th point tells it to a hair.
            kx, kz = (np.unique(np.r_[np.arange(0, len(v), 50), len(v) - 1]) for v in (x, z))
            gx, gz = np.meshgrid(x[kx], z[kz])
            e, n = map(np.asarray, transform("EPSG:4326", d.crs, (lon + (gx.ravel() - fx) / east).tolist(), (lat - (gz.ravel() - fz) / north).tolist()))
            c, r = (v.reshape(gx.shape) for v in ~d.transform * (e, n))
            c0, r0, c1, r1 = max(0, math.floor(c.min()) - 2), max(0, math.floor(r.min()) - 2), min(d.width, math.ceil(c.max()) + 2), min(d.height, math.ceil(r.max()) + 2)
            if c0 >= c1 or r0 >= r1: return None
            thin = max(1.0, step / (abs(d.transform.a) * (east if d.crs.is_geographic else 1)))
            shape = max(1, round((r1 - r0) / thin)), max(1, round((c1 - c0) / thin))
            got = d.read(bands, window=Window(c0, r0, c1 - c0, r1 - r0), out_shape=(len(bands), *shape), resampling=Resampling.average)
            return kx, kz, c, r, c0, r0, shape[1] / (c1 - c0), shape[0] / (r1 - r0), got

    names = plan["photo"] if isinstance(plan["photo"], list) else [plan["photo"]]
    with ThreadPoolExecutor(4) as pool:
        for found in pool.map(read, names):
            if found is None or not open_.any(): continue
            kx, kz, c, r, c0, r0, sx, sy, got = found
            # Black in every band is where the photograph ends.
            there = got.any(0)
            for k in range(0, len(z), 256):
                part = slice(k, min(k + 256, len(z)))
                pz, px = np.meshgrid(np.interp(np.arange(part.start, part.stop), kz, np.arange(len(kz))), np.interp(np.arange(len(x)), kx, np.arange(len(kx))), indexing="ij")
                at = [(ndimage.map_coordinates(r, (pz, px), order=1) - r0) * sy - 0.5, (ndimage.map_coordinates(c, (pz, px), order=1) - c0) * sx - 0.5]
                take = open_[part] & (ndimage.map_coordinates(there.astype("f4"), at, order=1, cval=0) > 0.999)
                if not take.any(): continue
                for b in range(len(bands)):
                    out[part, :, b][take] = np.rint(ndimage.map_coordinates(got[b].astype("f4"), [a[take] for a in at], order=1)).astype("u1")
                open_[part] &= ~take
    if open_.any(): raise SystemExit(f"No photograph knows {open_.mean():.1%} of the area")
    return out


if __name__ == "__main__":
    from PIL import Image
    if len(sys.argv) != 3: raise SystemExit(__doc__)
    with open(sys.argv[1]) as f: got = photograph(json.load(f))
    Image.fromarray(got[..., 0] if got.shape[2] == 1 else got).save(sys.argv[2], quality=90)
    print(sys.argv[2], "x".join(map(str, got.shape[1::-1])))
