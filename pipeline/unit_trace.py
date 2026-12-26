"""Turn a plan traced in pixels into a unit's blueprint.json.

    python pipeline/unit_trace.py <trace.json> units/<id>/blueprint.json [--keep]

A trace (`mirasa.unit-trace/1`) is a blueprint whose plan positions are still pixels of the
straightened sheet. It uses the names of `mirasa.unit-blueprint/2`, and nothing is added that
it does not say, except an `assumed` evidence row for each side that has none.
skills/mirasa-apartment-reconstruction/references/trace.md explains it.

``--keep`` moves the walls and fixtures of a reviewed blueprint and leaves the rest alone.
(`trace_plan.py` reads the older trace of the first home.)
"""

import argparse
import json
import sys
from copy import deepcopy
from math import hypot, isfinite, sqrt
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from pipeline.trace_plan import GEOMETRY, _merge, _rows, dump  # noqa: E402

SCHEMA = "mirasa.unit-trace/1"
TOP = {"schema", "trace", "unit", "evidence", "shell", "rooms", "openings", "fixtures", "props", "tour"}


def fail(text):
    raise ValueError(text)


def scale_of(trace, rooms):
    """(metres per pixel, evidence.scale) from exactly one reference."""
    given = trace.get("scale", {})
    dimensions = given.get("dimensions", "estimated")
    keys = set(given) - {"dimensions"}
    if keys == {"area_m2"}:
        # The sheet's usable area, so every traced room counts, indoors and out.
        pixels = sum((b[2] - b[0]) * (b[3] - b[1]) for r in rooms for b in r["boxes"])
        value, method = sqrt(given["area_m2"] / pixels), "area_fit"
    elif keys == {"line", "metres"}:
        (x0, z0), (x1, z1) = given["line"]
        length = hypot(x1 - x0, z1 - z0) or fail("trace.scale.line has no length")
        value, method = given["metres"] / length, "measured" if dimensions == "measured" else "sheet"
    elif keys == {"metres_per_pixel"}:
        value, method = given["metres_per_pixel"], "assumed"
    else:
        fail("trace.scale needs one of: area_m2, line with metres, metres_per_pixel")
    if not isfinite(value) or value <= 0:
        fail("trace.scale gives no usable scale")
    if dimensions == "measured" and method != "measured":
        fail("measured dimensions need a measured line and metres")
    said = dict(method=method, dimensions=dimensions,
                metres_per_pixel=round(value, 7))
    if method == "area_fit":
        said["area_m2"] = given["area_m2"]
    return value, said


def box(item, at):
    x0, z0, x1, z1 = item.pop("box")
    if x1 <= x0 or z1 <= z0:
        fail(f"{at}: a box is [left, top, right, bottom] in pixels")
    return x0, z0, x1, z1


def convert(source, kept=None):
    """`mirasa.unit-blueprint/2` from a trace, unvalidated."""
    if source.get("schema") != SCHEMA:
        fail(f"This is not a {SCHEMA}")
    if set(source) - TOP:
        fail(f"A trace has no {sorted(set(source) - TOP)}")
    unit = deepcopy(source)
    trace = unit.pop("trace")
    if set(trace) - {"origin", "scale", "note"}:
        fail(f"trace has no {sorted(set(trace) - {'origin', 'scale', 'note'})}")
    for room in unit["rooms"]:
        for b in room.get("boxes") or fail(f"{room.get('id')}: a traced room needs boxes"):
            box(dict(box=b), room["id"])
    scale, said = scale_of(trace, unit["rooms"])
    origin = trace.get("origin", [0, 0])

    def coord(v, axis):
        return round((v - origin[axis]) * scale, 5)

    def point(p):
        return [coord(p[0], 0), coord(p[1], 1)]

    def eye(p):
        # The middle number is a height in metres.
        return [coord(p[0], 0), p[1], coord(p[2], 1)]

    for room in unit["rooms"]:
        rects = [dict(min=point(b[:2]), max=point(b[2:])) for b in room.pop("boxes")]
        room.update(rects[0] if len(rects) == 1 else dict(rects=rects))
        if "label_pos" in room:
            room["label_pos"] = point(room["label_pos"])
        for part in room.get("soffits", []):
            part.update(min=point(part["min"]), max=point(part["max"]))
        light = room.get("lighting", {})
        if isinstance(light.get("downlights"), list):
            light["downlights"] = [point(p) for p in light["downlights"]]
        for strip in light.get("strips", []):
            strip.update({"from": eye(strip["from"]), "to": eye(strip["to"])})
    for op in unit.get("openings", []):
        if "span" not in op or "wall_coord" not in op:
            fail(f"{op.get('id')}: a traced opening needs wall_coord and span")
        i = "xz".index(op["wall_axis"])
        lo, hi = op.pop("span")
        if hi <= lo:
            fail(f"{op['id']}: span runs from the low end of the wall to the high end")
        a, b = coord(lo, 1 - i), coord(hi, 1 - i)
        op.update(wall_coord=coord(op["wall_coord"], i), center=round((a + b) / 2, 5), width=round(b - a, 5))
    for fx in unit.get("fixtures", []):
        if ("box" in fx) == ("at" in fx):
            fail(f"{fx.get('id')}: give box in pixels, or at in pixels with an optional size in metres")
        if "box" in fx:
            if "size" in fx:
                fail(f"{fx['id']}: box already gives the size")
            x0, z0, x1, z1 = box(fx, fx["id"])
            fx.update(pos=point([(x0 + x1) / 2, (z0 + z1) / 2]),
                      size=[round((x1 - x0) * scale, 5), round((z1 - z0) * scale, 5)])
        else:
            fx["pos"] = point(fx.pop("at"))
    for prop in unit.get("props", []):
        if "at" in prop:
            prop["pos"] = point(prop.pop("at"))
    tour = unit.setdefault("tour", {})
    for view in tour.get("views", []):
        view.update(eye=eye(view["eye"]), target=eye(view["target"]))
    tour["walks"] = [[point(p) for p in walk] for walk in tour.get("walks", [])]
    unit["schema"] = "mirasa.unit-blueprint/2"
    unit.setdefault("openings", [])
    unit.setdefault("fixtures", [])
    if kept:
        # 'at' alone moves a reviewed fixture without resetting its size to the
        # catalog default. A box or an explicit size supplies a new footprint.
        old = {fx["id"]: fx for fx in kept["fixtures"]}
        for fx in unit["fixtures"]:
            prior = old.get(fx["id"], {})
            if "size" in prior and "size" not in fx:
                fx["size"] = prior["size"]
        reviewed = set(old) | {op["id"] for op in kept["openings"]}
        added = [row for row in unit.get("evidence", {}).get("handedness", [])
                 if (row.get("fixture") or row.get("opening")) not in reviewed]
        moved = {part: _merge(unit[part], kept[part], fields) for part, fields in GEOMETRY.items()}
        unit = {**unit, **deepcopy(kept), **moved}
        unit["evidence"]["handedness"].extend(added)
    evidence = unit.setdefault("evidence", {})
    evidence.setdefault("plan", dict(status="estimated"))
    evidence["scale"] = said
    rows = {(r.get("fixture") or r.get("opening"), r["feature"]) for r in evidence.get("handedness", [])}
    missing = []
    for row in _rows(unit):
        if (row.get("fixture") or row.get("opening"), row["feature"]) not in rows:
            row["sources"] = [dict(note="Not seen in the media, or not recorded yet.")]
            missing.append(row)
    evidence["handedness"] = [*evidence.get("handedness", []), *missing]
    order = ("schema", "unit", "evidence", "shell", "rooms", "openings", "fixtures", "props", "tour")
    return {k: unit[k] for k in order if k in unit}, missing


def main():
    from foundation.kit import blueprint

    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("trace", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--keep", action="store_true", help="refresh the geometry of the blueprint at OUT")
    args = parser.parse_args()
    palette = args.out.parent / "palette.json"
    try:
        kept = blueprint.read(args.out) if args.keep else None
        unit, missing = convert(blueprint.read(args.trace), kept)
        beside = [blueprint.read(p) if p.exists() else None for p in (palette, args.out.parent / "photos.json")]
        stats = blueprint.validate(unit, *beside)
    except KeyError as gap:
        sys.exit(f"TRACE_REFUSED a field {gap} is missing")
    except (ValueError, AssertionError) as problem:
        sys.exit(f"TRACE_REFUSED {problem}")
    args.out.write_text(dump(unit))
    print(f"TRACE_OK {args.out} {json.dumps(stats)}")
    print(f"One pixel is {unit['evidence']['scale']['metres_per_pixel'] * 1000:.1f} mm")
    for row in missing:
        side = f"on the {row['side']}" if "fixture" in row else f"at the {row['side']} end"
        print(f"ASSUMED {row.get('fixture') or row['opening']}.{row['feature']} {side}: find proof")


if __name__ == "__main__":
    main()
