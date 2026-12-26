"""The ground of a place, dry and under water, out of a published height model, on the grid that the place draws.

    python3 ground.py plan.json out.npz

plan.json, all in the place's own metres, z to the south:
  model   any file or address that rasterio opens, such as /vsicurl/https://.../model.vrt. Only the part you need is read
          Or a list of them, the best first. Each fills what those before it leave open, such as the hills behind a survey of the coast, and is bent to meet them over `ease` metres (60).
          One of a list may cover only a part of the grid, as the sheets of a large survey do.
          All must have one datum. It says how far apart two of them are where both know the ground, and more than 5 m at the seam is refused
  frame   {"at": [lon, lat], "is": [x, z], "metres": [per degree east, per degree north]}, as in stones.py
  grid    {"at": [x, z], "step": 4, "size": [across, down]}   its first point lies at `at`
  sign    an address that hands out { "token": ... } for the models that want one, those with "sign": in front, as in aerial.py
  fit     false for what is no ground, such as how high plants stand: the models then lie side by side as they are, and nothing is bent or refused where they meet
  else    the height where no model knows any, such as 0 for plants. Without it, such a place is refused
  water   the height of still water in the model's own datum, or leave it out

Saves `height`, with `at` and `step` of its grid, in the model's datum and in metres whatever the model's unit, and with `water` also `shore`: how far each point lies from the water's edge, less than nothing on
land. Only the largest water counts, so pools and river mouths behind a bar are land. `shore` is good to about half a metre.

Models that join land and seabed, public domain: CoNED of the United States Geological Survey at 1 m and CUDEM of NOAA at 3 m, both under
https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/dem/. EMODnet has Europe's seas, GEBCO the world at 400 m.
Of the surveys of the United States, https://planetarycomputer.microsoft.com/api/stac/v1/search has sheets at 2 m: the ground in "3dep-lidar-dtm", and how high plants and houses
stand on it in "3dep-lidar-hag".
Datums differ. Mean sea level lies at 0.8 m in NAVD88 at Santa Monica: look it up at the nearest tide gauge.
Needs numpy, scipy and rasterio.
"""
import argparse
import json
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from scipy import ndimage


def points(grid, finer=1):
    """x and z of the grid's points, or of `finer` times as many each way. The last ones stay on the grid."""
    (x, z), step, (nx, nz) = grid["at"], grid["step"], grid["size"]
    if step <= 0 or nx < 2 or nz < 2:
        raise ValueError("a grid needs a step and two points each way")
    return x + np.arange((nx - 1) * finer + 1) * step / finer, z + np.arange((nz - 1) * finer + 1) * step / finer


def shore(height, water, step):
    """Metres to the edge of the largest water, positive in it."""
    names, count = ndimage.label(height < water)
    if not count:
        raise ValueError("no point lies below the water")
    wet = names == np.bincount(names.ravel())[1:].argmax() + 1
    if wet.all():
        raise ValueError("no point lies above the water")
    # Each side measures to the middle of the other's nearest point, and the edge runs half way between.
    out = np.where(wet, ndimage.distance_transform_edt(wet) - 0.5, 0.5 - ndimage.distance_transform_edt(~wet))
    return out * step


FEET = {"ft": 0.3048, "foot": 0.3048, "feet": 0.3048, "us-ft": 1200 / 3937, "ussurveyfoot": 1200 / 3937, "ussurveyfeet": 1200 / 3937}


def metres(unit):
    """How many metres one of the model's units is. A model that says nothing is taken to be in metres, as nearly all are."""
    name = (unit or "m").lower().replace("_", "").replace(" ", "").replace(".", "")
    if name in ("m", "metre", "metres", "meter", "meters"):
        return 1.0
    if name not in FEET:
        raise ValueError(f"heights in {unit!r}")
    return FEET[name]


def join(models, step, ease=60.0, whole=True):
    """One ground out of several with holes (NaN), the best first. A later one is lifted by what it is off at the seam, less and less over `ease` metres.
    Holes in all of them are refused, unless it need not be `whole`."""
    out = np.array(models[0], "f8")
    told = []
    for nth, more in enumerate(models[1:], 2):
        open_, both = np.isnan(out), np.isfinite(out) & np.isfinite(more)
        if not open_.any():
            break
        # A sheet that knows nothing here says nothing about the others either.
        if not np.isfinite(more).any():
            continue
        if open_.all():
            out = np.array(more, "f8")
            continue
        if not both.any():
            raise ValueError(f"model {nth} meets none before it, so nothing says that they fit")
        apart = np.where(both, out - np.where(both, more, 0), 0)
        # What a bush or a stone does to one point is not what the models are apart: a mean over some 20 m, of what is there.
        wide = max(1.0, 10 / step)
        weight = ndimage.gaussian_filter(both.astype("f8"), wide)
        apart = np.where(both, ndimage.gaussian_filter(apart, wide) / np.maximum(weight, 1e-9), 0)
        far, near = ndimage.distance_transform_edt(~both, return_indices=True)
        seam = open_ & np.isfinite(more) & (far <= 1.5)
        worst = abs(apart[tuple(near)][seam]).max() if seam.any() else 0.0
        if worst > 5:
            raise ValueError(f"model {nth} is {worst:.1f} m off at the seam. Do both have the same datum?")
        t = np.clip(far * step / ease, 0, 1)
        out = np.where(open_, more + apart[tuple(near)] * (1 - t * t * (3 - 2 * t)), out)
        told.append({"model": nth, "filled": float((open_ & np.isfinite(out)).mean()), "seam": float(worst)})
    if whole and np.isnan(out).any():
        raise ValueError(f"{np.isnan(out).mean():.1%} of the grid has no data in the model" + ("s" if len(models) > 1 else ""))
    return out, told


def sample(model, frame, x, z, holes=False):
    """Heights in metres of a height model at every crossing of x and z. Where the model has no data this refuses, or gives NaN with `holes`.

    A grid much coarser than the model takes means over about half its step. A mean is taken of what is there, and at least half has to be. All of the model under the grid is read for
    it, so give a coarse copy of a very large one.
    """
    import rasterio
    from rasterio.warp import transform
    from rasterio.windows import Window

    (lon, lat), (fx, fz), (east, north) = frame["at"], frame["is"], frame["metres"]
    env = {"GDAL_HTTP_MAX_RETRY": "3", "GDAL_HTTP_TIMEOUT": "60"}
    if str(model).startswith(("/vsi", "http")):
        # Do not list a whole bucket to look for a mask beside the file. Asking for it by name still finds it.
        env["GDAL_DISABLE_READDIR_ON_OPEN"] = "TRUE"
    with rasterio.Env(**env), rasterio.open(model) as d:
        unit, scale, offset = metres(d.units[0]), d.scales[0], d.offsets[0]
        col, row = np.empty((2, len(z), len(x)))
        for k in range(0, len(z), 100):  # rasterio makes lists of numbers, which take ten times the room
            gx, gz = np.meshgrid(x, z[k:k + 100])
            e, n = map(np.asarray, transform("EPSG:4326", d.crs, (lon + (gx.ravel() - fx) / east).tolist(), (lat - (gz.ravel() - fz) / north).tolist()))
            c, r = ~d.transform * (e, n)
            col[k:k + 100], row[k:k + 100] = c.reshape(gx.shape), r.reshape(gx.shape)
        thin = max(1, int(min(np.ptp(col) / len(x), np.ptp(row) / len(z)) / 2))
        outside = (col < 0) | (row < 0) | (col > d.width) | (row > d.height)
        if outside.all() and holes:
            return np.full(col.shape, np.nan)
        if outside.any():
            if not holes:
                raise ValueError("the grid reaches out of the model")
            col, row = np.clip(col, 0, d.width), np.clip(row, 0, d.height)
        # Cells of thin by thin pixels, whole ones only, from one before the grid to one after it.
        c0, r0 = (max(0, int(v.min()) - 2 * thin) for v in (col, row))
        nc, nr = (min((size - first) // thin, int((v.max() - first) / thin) + 2) for v, first, size in ((col, c0, d.width), (row, r0, d.height)))
        at = [(row - r0) / thin - 0.5, (col - c0) / thin - 0.5]
        if holes:
            # Half a cell at the edge has no neighbour to go by.
            outside |= np.logical_or.reduce([(v < 0) | (v > n - 1) for v, n in zip(at, (nr, nc))])
        elif thin > 1 and any(v.min() < 0 or v.max() > n - 1 for v, n in zip(at, (nr, nc))):
            raise ValueError("the grid reaches out of the model, whose outermost half cell has no neighbour to go by")
        total, count = np.zeros((2, nr, nc))
        # The mean is taken here and not by the reader, which rounds whole numbers and overlooks missing ones. In strips, to keep little in memory.
        some = max(1, 1000 // thin)
        for k in range(0, nr, some):
            n = min(some, nr - k)
            part = d.read(1, window=Window(c0, r0 + k * thin, nc * thin, n * thin), masked=True)
            there = ~np.ma.getmaskarray(part) & np.isfinite(part.data)
            for out, what in ((total, np.where(there, part.data, 0).astype("f8")), (count, there.astype("f8"))):
                out[k:k + n] = what.reshape(n, thin, nc, thin).sum((1, 3))
    enough = count * 2 >= thin * thin
    missing = outside | (ndimage.map_coordinates((~enough).astype("f8"), at, order=1, mode="nearest") > 1e-6)
    if missing.any() and not holes:
        raise ValueError(f"{missing.mean():.1%} of the grid has no data in the model")
    mean = np.where(enough, total / np.maximum(count, 1), 0)
    return np.where(missing, np.nan, (ndimage.map_coordinates(mean, at, order=1, mode="nearest") * scale + offset) * unit)


def ground(plan):
    grid, water = plan["grid"], plan.get("water")
    # The water's edge wants to be known better than a coarse grid says.
    finer = max(1, round(grid["step"])) if water is not None else 1
    models = plan["model"] if isinstance(plan["model"], list) else [plan["model"]]
    at = points(grid, finer)
    if any(str(m).startswith("sign:") for m in models):
        with urllib.request.urlopen(plan["sign"], timeout=60) as answer:
            key = json.load(answer)["token"]
        models = ["/vsicurl/" + m[5:] + "?" + key if str(m).startswith("sign:") else m for m in models]
    with ThreadPoolExecutor(4) as pool:
        read = list(pool.map(lambda m: sample(m, plan["frame"], *at, holes=len(models) > 1 or "else" in plan), models))
    if plan.get("fit", True):
        fine, told = join(read, grid["step"] / finer, plan.get("ease", 60.0), whole="else" not in plan)
    else:
        fine, told = read[0], []
        for more in read[1:]:
            fine = np.where(np.isnan(fine), more, fine)
    if "else" in plan:
        fine = np.where(np.isnan(fine), float(plan["else"]), fine)
    if np.isnan(fine).any():
        raise ValueError(f"{np.isnan(fine).mean():.1%} of the grid has no data in the models")
    for one in told:
        print("model {model} fills {filled:.1%}, at most {seam:.2f} m off at the seam".format(**one))
    out = {"height": fine[::finer, ::finer].astype("f4"), "at": np.array(grid["at"], "f8"), "step": np.float64(grid["step"])}
    if water is not None:
        out["shore"] = shore(fine, water, grid["step"] / finer)[::finer, ::finer].astype("f4")
    return out


if __name__ == "__main__":
    ask = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ask.add_argument("plan")
    ask.add_argument("out")
    a = ask.parse_args()
    with open(a.plan) as f:
        plan = json.load(f)
    try:
        got = ground(plan)
    except ValueError as wrong:
        raise SystemExit(f"{a.plan}: {wrong}")
    np.savez_compressed(a.out, **got)
    print(a.out, "x".join(map(str, plan["grid"]["size"])), f"heights {got['height'].min():.1f} to {got['height'].max():.1f} m")
