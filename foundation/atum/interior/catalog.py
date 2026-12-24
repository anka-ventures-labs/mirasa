"""Write CATALOG.md from the registry, so it cannot drift from the code.

    python3 -m tools.interior.catalog [--check]
"""

import argparse
import sys
from pathlib import Path

from .registry import ARCHETYPES

PATH = Path(__file__).with_name("CATALOG.md")
KINDS = {
    "fixture": "listed under `fixtures`, with `room`, `pos`, `yaw_deg` and optional `size`",
    "opening": "listed under `openings`, on a wall between two rooms",
    "prop": "listed under `props`, on a support or on a floor",
    "part": "drawn by another archetype, or listed under `fixtures` on its own",
    "shell": "drawn from the rooms and walls. Not listed by itself",
}


def bounds(spec):
    if "enum" in spec:
        return " · ".join(f"`{v}`" for v in spec["enum"])
    if spec.get("type") == "array":
        inner = bounds(spec.get("items", {}))
        return f"{spec.get('minItems', 0)} to {spec.get('maxItems', 'any')} of {inner or 'parts, see below'}"
    low, high = spec.get("minimum"), spec.get("maximum")
    if low is not None and high is not None:
        return f"{low} to {high}"
    kind = spec.get("type", "")
    return "true or false" if kind == "boolean" else kind if isinstance(kind, str) else ""


def value(v):
    if v is None:
        return "none"
    if isinstance(v, float):
        return f"{v:.4g}"
    if isinstance(v, list):
        return ", ".join(map(str, v)) or "none"
    return str(v).lower() if isinstance(v, bool) else str(v)


def features(item):
    """Handed features that some style or parameter choice turns on."""
    if not item.handed:
        return "none"
    here = item.features(item.fill())
    low, high = ("low", "high") if item.kind == "opening" else ("left", "right")
    return ", ".join(
        f"`{name}` ({high if here[name] > 0 else low} by default)"
        if name in here
        else f"`{name}` (with other parameters)"
        for name in item.handed
    )


def entry(item):
    p = item.fill()
    lines = [f"### `{item.id}`", "", item.doc, ""]
    if item.nominal:
        w, d, *_ = item.size(p)
        lines.append(f"- Footprint: {w:.3g} × {d:.3g} m (width × depth)")
    if len(item.styles) > 1 or "standard" not in item.styles:
        lines.append("- Styles: " + ", ".join(f"`{s}`" for s in item.styles))
    if item.handed:
        ends = "low or high end of the wall" if item.kind == "opening" else "facing the front"
        lines.append(f"- Handed features ({ends}): {features(item)}")
    slots = {}
    for style in item.styles:
        for name, at in item.places(item.fill(style)).items():
            w, _, cx, _ = item.size(item.fill(style))
            slots.setdefault(name, (round(at[1], 3), item.kind == "fixture" and at[0] - cx < -0.4 * w))
    if slots:
        text = ", ".join(
            f"`{n}` at {y} m" + (" (measured from its left end, at the wall)" if end else "")
            for n, (y, end) in slots.items()
        )
        lines.append(f"- Supports: {text}")
    if item.slots:
        text = ", ".join(f"`{slot}` = {role}" for slot, role in item.slots.items())
        lines.append(f"- Finish slots: {text}")
    if item.loose:
        lines.append("- Loose furniture")
    if item.params:
        lines += ["", "| Parameter | Default | Allowed | Meaning |", "|---|---|---|---|"]
        for name, spec in item.params.items():
            note = spec.get("description", "")
            lines.append(f"| `{name}` | {value(p[name])} | {bounds(spec)} | {note} |")
    if item.id == "assembly":
        lines += shapes()
    return [*lines, ""]


def shapes():
    """The solids of an assembly, with an example of each that the schema accepts."""
    from .props import NEEDS, SHAPES

    rows = ["", "A part has `shape`, `role`, and `at` as `[x, y, z]` from the middle of the object's foot, y up.",
            "Optional: `rotation_deg` as `[pitch, yaw, roll]`.", "",
            "| Shape | Needs | Also | |", "|---|---|---|---|"]  # fmt: skip
    notes = dict(
        box="`size` is width, height, depth. `at` is its centre", rod="Tapered with `radius_end`. `path` has two points",
        tube="A bent pipe through every point of `path`", ring="`radius` to the middle of the `tube`, round `axis`",
        disc="A cylinder. `at` is the middle of its foot", ball="An ellipsoid of `size`",
        hollow_lathe="A vessel: `profile` of `[radius, height]` from foot to lip, with a real wall",
        beam="A flat bar along `path`", cushion="A soft box",
    )  # fmt: skip
    for shape, fields in SHAPES.items():
        more = [f"`{f}`" for f in fields if f not in NEEDS[shape] and f != "at"]
        rows.append(f"| `{shape}` | {', '.join(f'`{f}`' for f in NEEDS[shape])} | {', '.join(more)} | {notes[shape]} |")
    return rows


HEAD = [
    "# What tools/interior can draw",
    "",
    "Written by `python3 -m tools.interior.catalog`. Do not edit by hand. [README.md](README.md) says how to use it.",
    "",
    "Sizes are metres before `size` scales them. Left and right are seen from in front of a fixture. Its handed",
    "features change sides with `mirror_x`. The footprint is given before turning, `size` in a description after it.",
]


def render(head=HEAD):
    """The catalogue under a heading of its own."""
    items = sorted(ARCHETYPES.values(), key=lambda a: (a.family, a.id))
    lines = [
        *head,
        "",
        f"{len(items)} archetypes.",
        "",
        "A prop's `offset` is `[x, y, z]` in metres from its support's point, in the fixture's own",
        "directions: x toward its right end (toward its left with `mirror_x`), y up, z toward its",
        "front. The point is the middle of the support unless the entry says otherwise.",
        "",
        "| Kind | Count | Where it goes |",
        "|---|---|---|",
    ]
    for kind, note in KINDS.items():
        count = sum(a.kind == kind for a in items)
        lines.append(f"| {kind} | {count} | {note} |")
    family = None
    for item in items:
        if item.family != family:
            family = item.family
            lines += ["", f"## {family}", ""]
        lines += entry(item)
    text = "\n".join(lines)
    while "\n\n\n" in text:
        text = text.replace("\n\n\n", "\n\n")
    return text.rstrip() + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--check", action="store_true", help="fail when the file is stale")
    if parser.parse_args().check:
        if not PATH.exists() or PATH.read_text() != render():
            sys.exit("CATALOG.md is stale. Run python3 -m tools.interior.catalog")
    else:
        PATH.write_text(render())
    print(f"{len(ARCHETYPES)} archetypes in {PATH.name}")


if __name__ == "__main__":
    main()
