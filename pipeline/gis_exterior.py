#!/usr/bin/env python3
"""OpenStreetMap building footprints -> a measured view corridor for a balcony.

Given where a unit is, which floor it is on and which compass bearing its
balcony faces, this fetches the surrounding building footprints from the
Overpass API and works out, by casting rays, how wide the open view is, where
the flanking buildings sit and how far away the first thing straight ahead is.
The result drops into `exterior.view_corridor` of a `mirasa.blueprint/1`, so
nobody has to guess whether towers block the view.

Local frame, shared with the blueprint: metres, origin at the viewpoint,
`-Z` along the balcony's view bearing, `+X` to the viewer's right.

Network use is bounded: a short mirror list, a strict timeout, a JSON cache on
disk, and a clean "unavailable" result when offline or rate-limited. Building
data is (c) OpenStreetMap contributors, ODbL.

CLI:
    python pipeline/gis_exterior.py --lat 20.9949 --lng 105.9445 --floor 16 --heading 0
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

OVERPASS_MIRRORS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.openstreetmap.fr/api/interpreter",
]
USER_AGENT = "blueprint-pipeline/1.0 (python-urllib)"
ATTRIBUTION = "Building footprints (c) OpenStreetMap contributors, ODbL 1.0"

FLOOR_HEIGHT_M = 3.0  # storey height used for building heights and the drop below the unit
EYE_HEIGHT_M = 1.5
NEAR_RANGE_M = 100.0  # a building this close frames or blocks the view; farther is skyline
CENTER_CONE_DEG = 10.0
RAY_STEP_DEG = 0.5
# A roof counts as in the way once it rises above the eye line dipped by this much.
EYE_LINE_DIP_DEG = 10.0
# Storeys assumed for building types that are low-rise wherever they appear.
LOW_RISE_LEVELS = {
    "house": 3, "detached": 3, "semidetached_house": 3, "terrace": 4, "bungalow": 1, "cabin": 1, "hut": 1,
    "garage": 1, "garages": 1, "shed": 1, "roof": 1, "kiosk": 1, "toilets": 1, "service": 1, "carport": 1,
    "kindergarten": 3, "school": 4, "retail": 2, "greenhouse": 1, "pavilion": 1,
}  # fmt: skip


def default_cache_dir() -> Path:
    if os.environ.get("MIRASA_PIPELINE_CACHE"):
        return Path(os.environ["MIRASA_PIPELINE_CACHE"])
    work = Path("/Volumes/AtumRelease57/mirasa-work")
    return work / "pipeline-cache" if work.is_dir() else Path.home() / ".cache" / "mirasa-pipeline"


def overpass_query(lat: float, lng: float, radius_m: float) -> str:
    around = f"(around:{radius_m:.0f},{lat:.6f},{lng:.6f})"
    return f'[out:json][timeout:25];(way["building"]{around};relation["building"]{around};);out body geom;'


def cache_file(cache_dir: Path, lat: float, lng: float, radius_m: float) -> Path:
    return Path(cache_dir) / f"osm_buildings_{lat:.5f}_{lng:.5f}_r{radius_m:.0f}.json"


def fetch_buildings(
    lat: float,
    lng: float,
    radius_m: float = 250.0,
    cache_dir: Path | None = None,
    offline: bool = False,
    mirrors: list[str] | None = None,
    timeout_sec: float = 25.0,
    attempts_per_mirror: int = 2,
    budget_sec: float = 75.0,
    opener=urllib.request.urlopen,
    sleep=time.sleep,
    clock=time.monotonic,
) -> tuple[dict | None, dict]:
    """Overpass JSON for the buildings around a point, and how it was obtained.

    Cache first. Then each mirror in turn, retrying a busy or timed-out one
    once after a short wait, and giving up altogether after `budget_sec`. Mirrors fail in untidy ways (HTTP 200 with an HTML error page,
    502 when at capacity, an empty database), so a reply only counts when it
    parses as JSON with an `elements` list; an empty list is kept as a last
    resort in case a later mirror has data. Returns `(None, source)` rather
    than raising when nothing works.
    """
    cache_dir = Path(cache_dir) if cache_dir else default_cache_dir()
    path = cache_file(cache_dir, lat, lng, radius_m)
    source = {"provider": "openstreetmap-overpass", "attribution": ATTRIBUTION, "cache_file": str(path), "errors": []}
    if path.exists():
        try:
            data = json.loads(path.read_text())
            if isinstance(data.get("elements"), list):
                source.update(status="cache", fetched_at=data.get("_fetched_at"), mirror=data.get("_mirror"))
                return data, source
        except (OSError, ValueError) as exc:
            source["errors"].append(f"cache unreadable: {exc}")
    if offline:
        source.update(status="unavailable", reason="offline mode and no cached footprints")
        return None, source

    body = urllib.parse.urlencode({"data": overpass_query(lat, lng, radius_m)}).encode()
    empty = None
    deadline = clock() + budget_sec
    for mirror in mirrors or OVERPASS_MIRRORS:
        for attempt in range(attempts_per_mirror):
            if clock() >= deadline:
                source["errors"].append(f"gave up after {budget_sec:.0f}s")
                break
            try:
                req = urllib.request.Request(mirror, data=body, headers={"User-Agent": USER_AGENT})
                with opener(req, timeout=timeout_sec) as resp:
                    data = json.loads(resp.read().decode("utf-8", "replace"))
                if not isinstance(data.get("elements"), list):
                    raise ValueError("reply has no elements list")
                if "remark" in data and not data["elements"]:
                    raise ValueError(f"overpass remark: {str(data['remark'])[:120]}")
                data["_mirror"] = mirror
                data["_fetched_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                if not data["elements"]:
                    empty = empty or data
                    source["errors"].append(f"{mirror}: no buildings returned")
                    break
                try:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(json.dumps(data))
                except OSError as exc:
                    source["errors"].append(f"cache not written: {exc}")
                source.update(status="network", fetched_at=data["_fetched_at"], mirror=mirror)
                return data, source
            except urllib.error.HTTPError as exc:
                exc.close()
                source["errors"].append(f"{mirror}: HTTP {exc.code}")
                if exc.code in (429, 502, 503, 504) and attempt + 1 < attempts_per_mirror:
                    sleep(2.0 * (attempt + 1))
                    continue
                break
            except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
                source["errors"].append(f"{mirror}: {type(exc).__name__}: {str(exc)[:120]}")
                timed_out = isinstance(exc, TimeoutError) or "timed out" in str(exc)
                if timed_out and attempt + 1 < attempts_per_mirror:
                    continue
                break
    if empty is not None:
        source.update(status="network", fetched_at=empty["_fetched_at"], mirror=empty["_mirror"])
        return empty, source
    source.update(status="unavailable", reason="no Overpass mirror answered")
    return None, source


# --------------------------------------------------------------------------
# Geometry
# --------------------------------------------------------------------------
def to_local(lat: float, lng: float, lat0: float, lng0: float, heading_deg: float) -> tuple[float, float]:
    """WGS84 -> local metres (x right, z back) for a viewer facing `heading_deg`."""
    east = math.radians(lng - lng0) * 6378137.0 * math.cos(math.radians(lat0))
    north = math.radians(lat - lat0) * 6378137.0
    h = math.radians(heading_deg)
    return east * math.cos(h) - north * math.sin(h), -(east * math.sin(h) + north * math.cos(h))


def _parse_metres(text) -> float | None:
    try:
        return float(str(text).lower().replace("m", "").replace(",", ".").strip())
    except ValueError:
        return None


def _height(tags: dict) -> tuple[float | None, int | None, str]:
    height = _parse_metres(tags["height"]) if "height" in tags else None
    levels = _parse_metres(tags["building:levels"]) if "building:levels" in tags else None
    if height:
        return height, int(levels) if levels else None, "height_tag"
    if levels:
        return levels * FLOOR_HEIGHT_M, int(levels), "levels_tag"
    kind = tags.get("building", "yes")
    if kind in LOW_RISE_LEVELS or tags.get("amenity") in ("shelter", "toilets"):
        guess = LOW_RISE_LEVELS.get(kind, 1)
        return guess * FLOOR_HEIGHT_M, guess, "type_default"
    return None, None, "unknown"


def _rings(element: dict) -> list[list[dict]]:
    if element["type"] == "way":
        return [element.get("geometry") or []]
    rings, open_parts = [], []
    for member in element.get("members", []):
        geom = member.get("geometry") or []
        if member.get("role") == "inner" or len(geom) < 2:
            continue
        if geom[0] == geom[-1]:
            rings.append(geom)
        else:
            open_parts.append(list(geom))
    while open_parts:  # stitch outer ways that share end nodes into a ring
        ring = open_parts.pop(0)
        grew = True
        while grew and ring[0] != ring[-1]:
            grew = False
            for k, part in enumerate(open_parts):
                if part[0] == ring[-1]:
                    ring += part[1:]
                elif part[-1] == ring[-1]:
                    ring += part[-2::-1]
                else:
                    continue
                open_parts.pop(k)
                grew = True
                break
        rings.append(ring)
    return rings


def parse_buildings(osm: dict, lat0: float, lng0: float, heading_deg: float) -> list[dict]:
    """Overpass elements -> buildings with footprints in local metres."""
    buildings = []
    for el in osm.get("elements", []):
        tags = el.get("tags", {})
        height, levels, height_source = _height(tags)
        for k, ring in enumerate(_rings(el)):
            poly = [to_local(p["lat"], p["lon"], lat0, lng0, heading_deg) for p in ring]
            if len(poly) > 1 and poly[0] == poly[-1]:
                poly = poly[:-1]
            if len(poly) < 3:
                continue
            buildings.append(
                {
                    "id": f"{el['type']}/{el['id']}" + (f"#{k}" if k else ""),
                    "name": tags.get("name"),
                    "kind": tags.get("building", "yes"),
                    "levels": levels,
                    "height_m": round(height, 1) if height is not None else None,
                    "height_source": height_source,
                    "polygon": poly,
                }
            )
    return buildings


def point_in_polygon(pt: tuple[float, float], poly: list) -> bool:
    x, z = pt
    inside = False
    for (x1, z1), (x2, z2) in zip(poly, poly[1:] + poly[:1]):
        if (z1 > z) != (z2 > z) and x < x1 + (z - z1) * (x2 - x1) / (z2 - z1):
            inside = not inside
    return inside


def ray_polygon_hits(origin: tuple[float, float], direction: tuple[float, float], poly: list) -> list[float]:
    """Distances along a unit ray at which it crosses the polygon's edges, ascending."""
    ox, oz = origin
    dx, dz = direction
    hits = []
    for (x1, z1), (x2, z2) in zip(poly, poly[1:] + poly[:1]):
        ex, ez = x2 - x1, z2 - z1
        denom = dx * ez - dz * ex
        if abs(denom) < 1e-12:
            continue
        t = ((x1 - ox) * ez - (z1 - oz) * ex) / denom
        u = ((x1 - ox) * dz - (z1 - oz) * dx) / denom
        if t > 1e-9 and 0.0 <= u <= 1.0:
            hits.append(t)
    return sorted(hits)


def _distance_to_polygon(pt: tuple[float, float], poly: list) -> float:
    best = math.inf
    for (x1, z1), (x2, z2) in zip(poly, poly[1:] + poly[:1]):
        ex, ez = x2 - x1, z2 - z1
        length2 = ex * ex + ez * ez
        u = 0.0 if length2 == 0 else max(0.0, min(1.0, ((pt[0] - x1) * ex + (pt[1] - z1) * ez) / length2))
        best = min(best, math.hypot(pt[0] - (x1 + u * ex), pt[1] - (z1 + u * ez)))
    return best


def _bearing(x: float, z: float) -> float:
    """Angle off the view axis in degrees: 0 straight ahead (-Z), positive to the right (+X)."""
    return math.degrees(math.atan2(x, -z))


def compute_view_corridor(buildings: list[dict], floor: int, radius_m: float = 250.0, near_range_m: float = NEAR_RANGE_M) -> dict:
    """Cast rays across the front half-plane and summarise what stands in the view.

    The viewpoint is the supplied coordinate, moved forward to the facade when
    that coordinate falls inside a footprint. Rays are cast every half degree
    from 90 left to 90 right. A building is in the way where its roof rises
    above the eye line dipped by `EYE_LINE_DIP_DEG`; one of unknown height is
    counted as in the way and flagged, so an unverified tower is never waved
    through as open sky.
    """
    eye_m = floor * FLOOR_HEIGHT_M + EYE_HEIGHT_M
    viewpoint = (0.0, 0.0)
    forward = (0.0, -1.0)
    home = next((b for b in buildings if point_in_polygon((0.0, 0.0), b["polygon"])), None)
    warnings = []
    if home:
        exits = ray_polygon_hits((0.0, 0.0), forward, home["polygon"])
        if exits:
            viewpoint = (0.0, -(exits[0] + 0.5))
    else:
        nearest = min(buildings, key=lambda b: _distance_to_polygon((0.0, 0.0), b["polygon"]), default=None)
        where = f"; nearest is {nearest['name'] or nearest['id']} at {_distance_to_polygon((0.0, 0.0), nearest['polygon']):.0f} m" if nearest else ""
        warnings.append(f"The coordinate is not inside any mapped building footprint{where}. Check lat/lng and heading before trusting this corridor.")

    def blocks(b: dict, dist: float) -> bool:
        if b["height_m"] is None:
            return True
        return b["height_m"] >= eye_m - dist * math.tan(math.radians(EYE_LINE_DIP_DEG))

    angles = [k * RAY_STEP_DEG - 90.0 for k in range(int(180 / RAY_STEP_DEG) + 1)]
    profile = []  # (angle, distance, building) of the first thing in the way per ray
    for ang in angles:
        direction = (math.sin(math.radians(ang)), -math.cos(math.radians(ang)))
        best = None
        for b in buildings:
            for dist in ray_polygon_hits(viewpoint, direction, b["polygon"]):
                if b is home and dist < 1.0:
                    continue  # the unit's own facade right behind the viewpoint
                if blocks(b, dist):
                    if best is None or dist < best[0]:
                        best = (dist, b)
                    break
        profile.append((ang, best[0] if best else None, best[1] if best else None))

    half = 90.0
    for ang, dist, _ in profile:
        if dist is not None and dist <= near_range_m:
            half = min(half, abs(ang))
    near_hits = [(ang, dist, b) for ang, dist, b in profile if dist is not None and dist <= near_range_m]
    # Each flank starts at the near hit closest to the axis on that side; its
    # sideways offset is where the framing building begins. With the axis
    # itself blocked there is no corridor for anything to flank.
    left_x = right_x = None
    if half >= 1.0:
        left = min((h for h in near_hits if h[0] < 0), key=lambda h: -h[0], default=None)
        right = min((h for h in near_hits if h[0] > 0), key=lambda h: h[0], default=None)
        left_x = round(abs(left[1] * math.sin(math.radians(left[0]))), 1) if left else None
        right_x = round(abs(right[1] * math.sin(math.radians(right[0]))), 1) if right else None
    centre = [(dist, b) for ang, dist, b in profile if abs(ang) <= CENTER_CONE_DEG and dist is not None]
    nearest_centre = min(centre, key=lambda h: h[0]) if centre else None

    blockers = {id(b): [] for _, _, b in profile if b is not None}
    for ang, _, b in profile:
        if b is not None:
            blockers[id(b)].append(ang)
    nearby = []
    for b in buildings:
        rel = [(x - viewpoint[0], z - viewpoint[1]) for x, z in b["polygon"]]
        cx, cz = sum(p[0] for p in rel) / len(rel), sum(p[1] for p in rel) / len(rel)
        dist = 0.0 if b is home else _distance_to_polygon(viewpoint, b["polygon"])
        seen = blockers.get(id(b), [])
        if b is home:
            role = "home"
        elif not seen:
            role = "behind" if cz > 0 else "not_in_view"
        elif min(abs(a) for a in seen) <= CENTER_CONE_DEG:
            role = "center_near" if dist <= near_range_m else "center_skyline"
        else:
            side = "left" if sum(seen) < 0 else "right"
            role = f"flank_{side}" if dist <= near_range_m else f"skyline_{side}"
        nearby.append(
            {
                "id": b["id"],
                "name": b["name"],
                "kind": b["kind"],
                "levels": b["levels"],
                "height_m": b["height_m"],
                "height_source": b["height_source"],
                "role": role,
                "distance_m": round(dist, 1),
                "bearing_deg": round(_bearing(cx, cz), 1),
                "visible_span_deg": [min(seen), max(seen)] if seen else None,
                "centroid_local": [round(cx, 1), round(cz, 1)],
                "footprint_local": [[round(x, 1), round(z, 1)] for x, z in rel],
            }
        )
    nearby.sort(key=lambda n: n["distance_m"])
    unknown = [n["name"] or n["id"] for n in nearby if n["height_source"] == "unknown" and n["visible_span_deg"]]
    if unknown:
        warnings.append(f"Height unknown, counted as blocking: {', '.join(unknown[:6])}.")

    flank = min(v for v in (left_x, right_x) if v is not None) if (left_x is not None or right_x is not None) else None
    if half >= 90.0:
        summary = f"No building within {near_range_m:.0f} m anywhere across the front 180 degrees."
    elif half < 1.0:
        summary = f"A building within {near_range_m:.0f} m sits on the view axis itself."
    else:
        summary = f"Open for {half:.1f} degrees either side of the view axis before a building within {near_range_m:.0f} m intrudes."
    if nearest_centre:
        summary += f" Straight ahead, the first building is {nearest_centre[1]['name'] or nearest_centre[1]['id']} at {nearest_centre[0]:.0f} m."
    else:
        summary += f" Straight ahead nothing is mapped within {radius_m:.0f} m."

    return {
        "status": "measured",
        "clear_center_half_angle_deg": round(half, 1),
        "flanking_wing_offset_x_m": flank,
        "flanking_left_offset_x_m": left_x,
        "flanking_right_offset_x_m": right_x,
        "nearest_center_blocker_m": round(nearest_centre[0], 1) if nearest_centre else None,
        "nearest_center_blocker": (nearest_centre[1]["name"] or nearest_centre[1]["id"]) if nearest_centre else None,
        "distant_skyline_min_dist_m": round(nearest_centre[0], 1) if nearest_centre else float(radius_m),
        "courtyard_drop_m": round(floor * FLOOR_HEIGHT_M, 1),
        "eye_height_m": round(eye_m, 1),
        "near_range_m": near_range_m,
        "search_radius_m": radius_m,
        "home_building": (home["name"] or home["id"]) if home else None,
        "viewpoint_local": [round(viewpoint[0], 1), round(viewpoint[1], 1)],
        "ray_profile": [[ang, round(dist, 1) if dist is not None else None] for ang, dist, _ in profile if abs(ang % 5.0) < 1e-9],
        "nearby_buildings": nearby,
        "warnings": warnings,
        "notes": summary,
    }


def resolve_exterior(
    lat: float,
    lng: float,
    floor: int,
    heading_deg: float = 0.0,
    radius_m: float = 250.0,
    cache_dir: Path | None = None,
    offline: bool = False,
    **fetch_kwargs,
) -> dict:
    """The `exterior` block of a blueprint: `{"view_corridor": {...}, "source": {...}}`."""
    osm, source = fetch_buildings(lat, lng, radius_m, cache_dir, offline, **fetch_kwargs)
    site = {"lat": lat, "lng": lng, "floor": floor, "heading_deg": heading_deg, "radius_m": radius_m}
    if osm is None:
        corridor = {
            "status": "unavailable",
            "clear_center_half_angle_deg": None,
            "flanking_wing_offset_x_m": None,
            "nearest_center_blocker_m": None,
            "courtyard_drop_m": round(floor * FLOOR_HEIGHT_M, 1),
            "nearby_buildings": [],
            "warnings": [f"No building footprints: {source.get('reason', 'unknown')}. Exterior is unverified."],
            "notes": "GIS unavailable. Do not invent flanking or facing buildings; mark the exterior as unverified.",
        }
    else:
        corridor = compute_view_corridor(parse_buildings(osm, lat, lng, heading_deg), floor, radius_m)
        corridor["buildings_in_radius"] = len(corridor["nearby_buildings"])
        # The same sums for every compass point, so a wrong heading shows up
        # against what the photos actually look out on.
        corridor["heading_scan"] = []
        for bearing in range(0, 360, 45):
            scan = compute_view_corridor(parse_buildings(osm, lat, lng, float(bearing)), floor, radius_m)
            corridor["heading_scan"].append(
                {
                    "heading_deg": bearing,
                    "clear_center_half_angle_deg": scan["clear_center_half_angle_deg"],
                    "nearest_center_blocker_m": scan["nearest_center_blocker_m"],
                    "nearest_center_blocker": scan["nearest_center_blocker"],
                }
            )
    return {"view_corridor": corridor, "source": {**source, "query": site}}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--lat", type=float, required=True)
    ap.add_argument("--lng", type=float, required=True)
    ap.add_argument("--floor", type=int, required=True)
    ap.add_argument("--heading", type=float, default=0.0, help="compass bearing the balcony faces, degrees (0 = north)")
    ap.add_argument("--radius", type=float, default=250.0)
    ap.add_argument("--cache", type=Path)
    ap.add_argument("--offline", action="store_true")
    ap.add_argument("--out", type=Path, help="write the exterior JSON here instead of stdout")
    args = ap.parse_args(argv)
    exterior = resolve_exterior(args.lat, args.lng, args.floor, args.heading, args.radius, args.cache, args.offline)
    text = json.dumps(exterior, indent=2, ensure_ascii=False)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text)
    else:
        print(text)
    vc = exterior["view_corridor"]
    print(f"GIS_EXTERIOR_{vc['status'].upper()} source={exterior['source']['status']} clear_half_angle={vc['clear_center_half_angle_deg']} buildings={len(vc['nearby_buildings'])}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
