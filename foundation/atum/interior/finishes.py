"""Finishes: what each role of a builder looks like.

Builders name *roles* such as ``joinery.dark``. A place says what a role looks like: a class and a
colour, or another role that it copies. Roughness and texture come from the class, so nobody has to
know more than a colour. Whatever a place leaves out keeps the neutral default below.
"""

import inspect
import json
from difflib import get_close_matches
from hashlib import sha256

import numpy as np

# family: how a renderer may shade it. uv: how a box lays the map on its sides.
# floor: what steps on it sound like. scale: metres that one tile of its map covers.
CLASSES = {
    "emulsion": dict(rough=0.86, scale=0.9, map=dict(recipe="emulsion")),
    "lacquer": dict(rough=0.27),
    "laminate": dict(rough=0.3),
    "veneer": dict(rough=0.36, scale=1.45, uv="upright", floor="wood",
                   map=dict(recipe="scan", source="natural_walnut_veneer", tone=True)),
    "timber": dict(rough=0.42, scale=1.3, floor="wood",
                   map=dict(recipe="scan", source="natural_walnut_veneer", tone=True)),
    "plank": dict(rough=0.4, scale=1.09, floor="wood",
                  map=dict(recipe="plank", source="oak_wood_planks", gain=[0.95, 0.99, 1.08], tone=True)),
    # Boards of six widths at right angles. A tile is two board lengths wide.
    "herringbone": dict(rough=0.4, scale=1.2, floor="wood",
                        map=dict(recipe="herringbone", source="oak_wood_planks", gain=[0.95, 0.99, 1.08], tone=True)),
    "honed_tile": dict(rough=0.47, scale=1.8, uv="tile", floor="tile", map=dict(recipe="stone", tone=True)),
    "polished_stone": dict(rough=0.25, scale=1.4, floor="tile", map=dict(recipe="stone", figure="vein", tiles=0, tone=True)),
    "fabric": dict(rough=0.9, scale=0.5, family="fabric", floor="carpet",
                   map=dict(recipe="scan", source="cotton_jersey", gain=[1.14, 1.23, 1.31])),
    # A picture or a print. Its map comes from the ``picture`` recipe and is named by the role.
    "print": dict(rough=0.8),
    "canvas": dict(rough=0.96, scale=0.55, family="fabric", map=dict(recipe="canvas")),
    "quilt": dict(rough=0.87, scale=0.64, family="fabric", map=dict(recipe="quilt")),
    "ceramic": dict(rough=0.15, floor="tile"),
    "polished_metal": dict(rough=0.18, metal=0.93),
    "brushed_metal": dict(rough=0.31, metal=0.79),
    "coated_metal": dict(rough=0.33, metal=0.5),
    "gloss_panel": dict(rough=0.09, metal=0.38),
    "ground": dict(rough=0.95, floor="outdoor"),
    # Fixed behaviour. A renderer finds these by name.
    "glass": dict(rough=0.065, metal=0),
    "sheer": dict(rough=0.86, family="fabric"),
    "mirror": dict(rough=0.05, metal=1),
    "light": dict(rough=0.5),
    "film": dict(rough=0.19, metal=0.18),
    "glazing": dict(rough=0.23),
    # Obscured window glass. It glows with the daylight behind it and goes dark at night.
    "frosted": dict(rough=0.4),
}  # fmt: skip

# The scans that the classes name: their mean colour, and what a stand-in for them looks like.
SCANS = {
    "oak_wood_planks": ((162.2, 117.6, 83.6), "wood"),
    "natural_walnut_veneer": ((136.6, 126.0, 113.7), "wood"),
    "cotton_jersey": ((193.4, 170.7, 157.2), "cloth"),
}


def _role(kind, *rgb, **more):
    return {"class": kind, "base_rgb": list(rgb), **more}


# Neutral finishes for every role that a builder names.
ROLES = {
    "wall.paint": _role("emulsion", 238, 236, 230),
    "floor.main": _role("plank", 150, 126, 102),
    "joinery.white": _role("lacquer", 243, 237, 226),
    "joinery.light": _role("laminate", 226, 214, 196),
    "joinery.trim": _role("laminate", 180, 166, 152),
    "joinery.mid": _role("laminate", 143, 131, 119),
    "joinery.dark": _role("veneer", 110, 82, 62),
    "joinery.deep": _role("veneer", 74, 58, 48),
    "timber.frame": _role("timber", 158, 116, 78),
    "stone.counter": _role("polished_stone", 236, 235, 231),
    "tile.warm": _role("honed_tile", 176, 164, 148),
    "tile.cool": _role("honed_tile", 160, 162, 164),
    "tile.floor": _role("honed_tile", 190, 186, 180),
    "ceramic.white": _role("ceramic", 251, 249, 245),
    "metal.black": _role("coated_metal", 37, 39, 43),
    "metal.graphite": _role("coated_metal", 68, 68, 73),
    "metal.chrome": _role("polished_metal", 215, 215, 213),
    "metal.steel": _role("brushed_metal", 153, 152, 151),
    "metal.brass": _role("brushed_metal", 194, 147, 85),
    "appliance.steel": _role("brushed_metal", 77, 85, 98),
    "panel.black": _role("gloss_panel", 19, 24, 28),
    "textile.seat": _role("canvas", 128, 124, 116),
    "textile.light": _role("fabric", 200, 192, 180),
    "textile.curtain": _role("fabric", 142, 142, 140),
    "textile.throw": _role("fabric", 136, 118, 102),
    "textile.runner": _role("fabric", 92, 98, 106),
    "textile.sheet": _role("quilt", 232, 231, 228),
    "textile.mattress": _role("quilt", 120, 118, 114),
    "accent.splash": _role("lacquer", 205, 208, 204),
    "accent.cool": _role("ceramic", 74, 96, 112),
    "accent.warm": _role("ceramic", 134, 92, 74),
    "accent.leaf": _role("lacquer", 78, 104, 66, roughness=0.55),
    "accent.art": _role("print", 255, 255, 255, map="art"),
    # A café and its court: earth in a pot, a cast foot, grout, what was baked, and a board to write on.
    "accent.soil": _role("ground", 58, 46, 38),
    "accent.concrete": _role("emulsion", 168, 166, 160),
    "accent.grout": _role("emulsion", 196, 196, 190),
    "accent.bake": _role("emulsion", 196, 142, 76),
    "accent.crust": _role("emulsion", 132, 84, 44),
    "accent.board": _role("emulsion", 52, 84, 66),
    # A small hotel: the green shade of a desk lamp, a key's tag, veined stone round a fire, soot, logs and their flame, cane.
    "accent.shade": _role("ceramic", 38, 96, 70),
    "accent.tag": _role("lacquer", 150, 44, 40),
    "accent.marble": _role("polished_stone", 150, 96, 80),
    "accent.soot": _role("emulsion", 24, 22, 21),
    "accent.log": _role("timber", 86, 62, 44),
    "accent.fire": _role("light", 255, 150, 60, emission=1),
    "accent.wicker": _role("lacquer", 236, 232, 222, roughness=0.6),
    "glass": _role("glass", 181, 217, 228, opacity=0.115),
    "sheer": _role("sheer", 255, 253, 250, opacity=0.46),
    "frosted": _role("frosted", 232, 238, 240, emission=1),
    # The sheer stripes of a blind. No lamp lights them, so they glow with the day behind them.
    "textile.voile": _role("frosted", 250, 251, 252, opacity=0.5, emission=0.85),
    "mirror": _role("mirror", 217, 224, 226),
    "light": _role("light", 255, 229, 190, emission=1),
    "display": _role("light", 155, 218, 202, emission=0.9, roughness=0.5),
    # What a television shows.
    "film": _role("film", 255, 255, 255, emission=0.8, map="film"),
}
MAPS = {
    "art": dict(recipe="picture", motif="hills", ground=[238, 236, 230],
                colours=[[196, 202, 204], [206, 192, 166], [140, 152, 160]], count=5, size=0.18),
    "film": dict(recipe="picture", motif="hills", ground=[150, 186, 214],
                 colours=[[104, 134, 150], [84, 112, 96], [62, 88, 62], [240, 226, 190]], count=4, size=0.14, disc=0.07),
}  # fmt: skip


def linear(rgb):
    """Display colour to linear light, on 0 to 255 values."""
    return (np.asarray(rgb, dtype=float) / 255) ** 2.2


def merge(roles=None, maps=None):
    """A place's roles and maps over the neutral ones. Only accents and cloth may be new."""
    roles, base = roles or {}, ROLES
    for name in roles:
        if name not in base and not name.startswith(("accent.", "textile.")):
            near = get_close_matches(name, base, 1)
            hint = f"Did you mean {near[0]}? " if near else ""
            raise ValueError(f"finishes: there is no role {name}. {hint}New ones begin with accent. or textile.")
    return dict(roles={**base, **roles}, maps={**MAPS, **(maps or {})})


def known(name, spec):
    """Refuse a map that its recipe could not draw, long before a bake reaches it."""
    from . import surface

    drawn = inspect.signature(surface.RECIPES[spec["recipe"]]).parameters if spec.get("recipe") in surface.RECIPES else None
    if drawn is None:
        raise ValueError(f"{name}: no recipe {spec.get('recipe')}. Choose from {', '.join(sorted(surface.RECIPES))}")
    given = {k for k in spec if k not in surface.CONTROL}
    if odd := given - set(drawn):
        raise ValueError(f"{name}: {spec['recipe']} does not take {', '.join(sorted(odd))}")
    if lacking := [k for k, v in list(drawn.items())[1:] if v.default is v.empty and k not in given]:
        raise ValueError(f"{name}: {spec['recipe']} needs {', '.join(lacking)}")


def resolve(palette):
    """Return (finishes, classes, maps) for a merged palette, as ``Scene.paint`` takes the first two.

    A finish is ``(linear rgb, roughness, metalness, map, scale, opacity, emission)``."""
    roles, maps = palette["roles"], dict(palette.get("maps", {}))
    for name, spec in maps.items():
        known(name, spec)
    finishes, classes, used = {}, {}, {}
    for role in roles:
        at, seen = role, {role}
        while "same_as" in roles[at]:
            at = roles[at]["same_as"]
            if at in seen or at not in roles:
                raise ValueError(f"{role}: same_as does not reach a finish")
            seen.add(at)
        item = roles[at]
        kind = CLASSES[item["class"]]
        tint, texture = item["base_rgb"], item.get("map", "")
        if texture and texture not in maps:
            raise ValueError(f"{role}: unknown map {texture}")
        if not texture and kind.get("map") and item.get("map") is None:
            texture, tint = synthesise(item, kind["map"], maps)
        if texture:
            used[texture] = maps[texture]
        finishes[role] = (
            np.round(linear(tint), 5).tolist(),
            item.get("roughness", kind["rough"]),
            item.get("metallic", kind.get("metal", 0)),
            texture,
            item.get("scale_m", kind.get("scale", 1)),
            item.get("opacity", 1),
            item.get("emission", 0),
        )
        classes[role] = dict(kind, name=item["class"], grain=item.get("grain_deg") or 0)
    return finishes, classes, used


def synthesise(item, recipe, maps):
    """A map for one colour. Toned recipes carry the colour, others tint white."""
    spec = {k: v for k, v in recipe.items() if k != "tone"}
    tint = item["base_rgb"]
    if recipe.get("tone"):
        rgb = [round(float(v), 1) for v in tint]
        if spec["recipe"] == "stone":
            spec["base"] = rgb
        elif spec["recipe"] in ("plank", "herringbone"):
            spec["tone"] = rgb
        else:
            spec["gain"] = [round(v / mean, 4) for v, mean in zip(rgb, SCANS[spec["source"]][0])]
        tint = [255, 255, 255]
    mark = sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()[:8]
    name = f"{spec['recipe']}-{mark}"
    maps[name] = spec
    return name, tint
