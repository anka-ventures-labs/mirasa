"""From the description of a place to a model and the data that makes it usable.

``draw`` gives the Scene. ``save`` writes NAME.glb and NAME.json, and if asked the baked light. The data
is what addons/anka_world/handling and addons/anka_world/walking take, see the README.
"""

import json
from pathlib import Path

from . import finishes, surface
from .assemble import assemble
from .batch import split
from .place import footprint, read, validate
from .registry import get
from .scene import Scene

SCHEMA = "anka.interior/1"
# A walker of this girth and stride, as in tools/walking.
WALKER = dict(radius=0.184, step=0.2, cell=0.05)


def draw(place, scene=Scene):
    """Check a place and draw it. Return the scene, its floor rectangles and the maps of its finishes."""
    colours, classes, maps = finishes.resolve(validate(place))
    s = scene()
    s.paint(colours, classes)
    rects = assemble(s, place)
    # What belongs to one thing stays together. Walls and openings go to the room they face.
    split(s, rects, {item["id"] for item in [*place.get("fixtures", []), *place.get("props", [])]})
    worn = {m for mats in s.parts.values() for m in mats}
    named = {s.materials[m][3] for m in worn} - {""}
    return s, rects, {name: maps[name] for name in sorted(named)}


def usable(spec):
    """Interactions and curtains as addons/anka_world/handling takes them."""
    things, cloths = [], []
    for item in spec["interactions"]:
        # A door to the outside is drawn shut, one between rooms open.
        things.append(dict(item, shut=item["entry"]) if item["kind"] == "door" else item)
    for c in spec["curtains"]:
        # ``inward`` is signed in the wall's own frame, which is mirrored for a wall of constant x.
        kept = {k: v for k, v in c.items() if k not in ("inward", "stretch", "weave")}
        cloths.append(dict(kept, front=-c["inward"] if c["axis"] == "z" else c["inward"], finish=c["weave"]))
    return things, cloths


def role(group):
    """What a node is: part (moves), curtain, landing (beyond the entrance) or interior."""
    for name in ("Part", "Curtain", "Landing"):
        if group.startswith(name):
            return name.lower()
    return "interior"


def describe(s, rects, place):
    """Everything a game needs to know beside the model, as plain lists and numbers."""
    spec = s.spec
    things, cloths = usable(spec)
    leaves = [item["block"] for item in things if "block" in item]
    used = dict.fromkeys(m for mats in s.parts.values() for m in mats)
    data = dict(
        schema=SCHEMA,
        ceiling_height=spec["ceiling_height"],
        floors=[
            dict(id=r["id"], min=r["min"], max=r["max"], y=r["floor_y"], indoors=r["indoors"], sound=s.look(r["floor"]).get("floor", "tile"))
            for r in rects
        ],
        blocks={b["id"]: {k: v for k, v in b.items() if k != "id"} for b in spec["colliders"]},
        moving=leaves,
        interactions=things,
        curtains=cloths,
        surfaces=spec["surfaces"],
        mirrors=spec["mirrors"],
        rails=spec["rails"],
        lamps=dict(spots=spec["spots"], strips=spec.get("strips", []), color=spec.get("lamp_color", "#fff0dc")),
        probes=spec["probes"],
        nodes={name + str(i): role(name) for name in s.parts for i in range(len(s.copies.get(name, [0])))},
        finishes={
            m: dict({"class": s.look(m).get("name", m)}, **({"family": s.look(m)["family"]} if "family" in s.look(m) else {}),
                    **({"map": s.materials[m][3]} if s.materials[m][3] else {}))
            for m in used
        },
        fixtures=[
            dict(id=fx["id"], type=fx["type"], room=fx["room"], pos=fx["pos"], size=footprint(fx), yaw_deg=fx.get("yaw_deg", 0),
                 loose=fx.get("loose", get(fx["type"]).loose))
            for fx in place.get("fixtures", [])
        ],
    )  # fmt: skip
    if "start" in place:
        data["start"] = place["start"]
        data["grid"] = grid(data)
    return data


def grid(data):
    """Where one can walk from the start, as addons/anka_world/walking takes it."""
    from ..walking import walk_grid

    return walk_grid([{k: f[k] for k in ("id", "min", "max", "y")} for f in data["floors"]],
                     [dict(b, id=name) for name, b in data["blocks"].items()], data["start"], data["moving"], **WALKER)  # fmt: skip


def unreached(data):
    """Rooms into which nobody gets from the start, with every door open."""
    if "grid" not in data:
        return []
    inside = {data["grid"]["floors"][i - 1]["id"] for i in data["grid"]["floor"][::2] if i}
    return sorted({f["id"] for f in data["floors"]} - inside)


def bake(s, folder=None, draft=False, **options):
    """The baked light of a scene by tools/roomlight. ``folder`` holds the drawn maps, for their colours."""
    from ..roomlight import lightmap

    patches, lit, structure = s.patches()
    # A strip's colour is its ``hue`` there. A baker that does not know it yet bakes white.
    strips = [dict(item, hue=item["color"]) if "color" in item else item for item in s.spec.get("strips", [])]
    made, _ = lightmap(patches, lit, structure, s.tones(folder), s.spec["spots"], strips, draft, **options)
    return made


def save(place, folder, name="place", light=None, maps=False, scans=None, knee=None):
    """Write a place into a folder. Return its data.

    ``light`` also bakes, and writes ``NAME_light/light0.png`` and so on: "draft" is coarse and quick,
    "web" has pages of 2048 for browsers and phones, "native" of 4096. ``maps``
    draws the pictures of the finishes and puts them into the GLB. ``scans`` is a folder that
    ``tools/polyhaven.py get`` filled, for real wood and cloth. ``knee`` bends the glare beside lamps and
    fires under a limit (``tools.roomlight.atlas.KNEE``): without it one texel beside a flame sets the scale
    of the whole page, and the walls keep a dozen of its 255 steps, which shows as patches after dark."""
    if light not in (None, "draft", "web", "native"):
        raise ValueError(f"light is draft, web or native, not {light}")
    tier = "native" if light == "native" else "web"
    folder = Path(folder)
    s, rects, wanted = draw(place)
    data = describe(s, rects, place)
    folder.mkdir(parents=True, exist_ok=True)
    pictures = folder / f"{name}_maps" if maps else None
    if maps:
        assets = surface.scans(scans) if scans else None
        surface.render(wanted, pictures, assets)
        data["standins"] = surface.missing(wanted, assets)
    made = None
    if light:
        made = bake(s, pictures, light == "draft", **({"knee": knee} if knee else {}))
        made.save(folder / f"{name}_light", tier)
        told = made.public()
        data["light"] = dict(folder=f"{name}_light", pages={group + "0": page for group, page in told["pages"].items()}, **told["tiers"][tier])
        data["finishes"] = {m: dict(looks, baked=s.shaded(m)) for m, looks in data["finishes"].items()}
    data["model"] = f"{name}.glb"
    data["sha256"] = s.write(folder / data["model"], made, tier, pictures)
    (folder / f"{name}.json").write_text(json.dumps(data, separators=(",", ":")) + "\n")
    return data


__all__ = ["bake", "describe", "draw", "read", "save", "unreached"]
