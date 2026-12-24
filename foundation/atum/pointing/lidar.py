"""Points of a public laser survey, for just the ground you ask about.

    python3 lidar.py https://s3-us-west-2.amazonaws.com/usgs-lidar-public/CA_LosAngeles_1_B23 out.npz \\
        --box WEST SOUTH EAST NORTH [--box ...]

Reads an Entwine (EPT) store node by node, so a beach out of a survey of 200 billion points takes seconds.
The United States Geological Survey keeps its surveys that way, in the public domain: https://usgs.entwine.io
shows which covers a place. Other countries publish tiles: read those with laspy and go on with `stones.py`.
Saves lon, lat, z (metres), kind (the ASPRS class), nth (which return) and light (its strength).
Needs numpy, laspy and lazrs.
"""
import argparse
import concurrent.futures
import io
import json
import math
import urllib.request

import numpy as np

EARTH = 6378137.0
LARGEST = 256 << 20  # bytes of one answer
MOST = 5000  # nodes of one question


class Safe(urllib.request.HTTPRedirectHandler):
    """A store may send us on, but not out of https."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def check(url):
    if not url.startswith("https://"):
        raise SystemExit(f"Refused {url}")


def _read(url):
    check(url)
    with urllib.request.build_opener(Safe).open(url, timeout=60) as answer:
        data = answer.read(LARGEST + 1)
    if len(data) > LARGEST:
        raise SystemExit(f"{url} is larger than {LARGEST >> 20} MB")
    return data


def mercator(lon, lat):
    lat = np.radians(lat)
    return EARTH * np.radians(lon), EARTH * np.log(np.tan(np.pi / 4 + lat / 2))


def degrees(x, y):
    return np.degrees(np.asarray(x) / EARTH), np.degrees(2 * np.arctan(np.exp(np.asarray(y) / EARTH)) - np.pi / 2)


def nodes(bounds, listing, boxes, workers=12):
    """{node: points} of every node that touches a box. `listing(node)` gives one page of the store's index."""
    size = bounds[3] - bounds[0]

    def touches(key):
        d, x, y, _ = map(int, key.split("-"))
        s = size / 2**d
        west, south = bounds[0] + x * s, bounds[1] + y * s
        return any(west <= b[2] and west + s >= b[0] and south <= b[3] and south + s >= b[1] for b in boxes)

    found, seen, todo = {}, set(), ["0-0-0-0"]
    with concurrent.futures.ThreadPoolExecutor(workers) as pool:
        while todo:
            seen |= set(todo)
            pages = list(pool.map(listing, todo))
            todo = []
            for page in pages:
                for key, count in page.items():
                    if not touches(key):
                        continue
                    # Minus one says that this branch goes on in a page of its own.
                    if count < 0:
                        if key not in seen:
                            todo.append(key)
                    elif count:
                        found[key] = count
            if len(found) + len(seen) + len(todo) > MOST:
                raise SystemExit(f"More than {MOST} nodes touch these boxes. Ask for less ground.")
    return found


def fetch(survey, boxes, workers=12):
    """Every point inside the boxes, each [west, south, east, north] in degrees."""
    import laspy

    survey = survey.removesuffix("/ept.json").rstrip("/")
    meta = json.loads(_read(survey + "/ept.json"))
    srs = meta.get("srs", {}).get("horizontal")
    if str(srs) != "3857" or meta["dataType"] != "laszip":
        raise SystemExit(f"Only web-mercator surveys in laszip are read, this one is {srs} in {meta['dataType']}")
    flat = [(*mercator(w, s), *mercator(e, n)) for w, s, e, n in boxes]
    keys = nodes(meta["bounds"], lambda k: json.loads(_read(f"{survey}/ept-hierarchy/{k}.json")), flat, workers)

    def points(key):
        las = laspy.read(io.BytesIO(_read(f"{survey}/ept-data/{key}.laz")))
        x, y = np.asarray(las.x), np.asarray(las.y)
        keep = np.zeros(len(x), bool)
        for b in flat:
            keep |= (x >= b[0]) & (x <= b[2]) & (y >= b[1]) & (y <= b[3])
        rest = (las.z, las.classification, las.return_number, las.intensity)
        return [x[keep], y[keep]] + [np.asarray(a)[keep] for a in rest]

    if not keys:
        raise SystemExit("The survey has nothing in these boxes. They are west, south, east, north in degrees.")
    with concurrent.futures.ThreadPoolExecutor(workers) as pool:
        x, y, z, kind, nth, light = map(np.concatenate, zip(*pool.map(points, keys)))
    lon, lat = degrees(x, y)
    return {"lon": lon, "lat": lat, "z": z, "kind": kind, "nth": nth, "light": light}


if __name__ == "__main__":
    ask = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ask.add_argument("survey")
    ask.add_argument("out")
    ask.add_argument("--box", type=float, nargs=4, action="append", required=True)
    a = ask.parse_args()
    got = fetch(a.survey, a.box)
    np.savez_compressed(a.out, **got)
    print(a.out, len(got["z"]), "points")
