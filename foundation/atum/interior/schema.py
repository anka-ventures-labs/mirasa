"""The form of a place, and a checker for the part of JSON Schema that it uses.

The checker refuses any keyword it does not know, so a schema cannot quietly ask for something that
is not enforced. Its messages say where, what was found and what may stand there.
"""

import math
import re
from difflib import get_close_matches
from functools import lru_cache

from .registry import ARCHETYPES

KEYWORDS = {
    "$schema", "$id", "title", "description", "default", "type", "properties",
    "required", "additionalProperties", "enum", "const", "items", "minItems",
    "maxItems", "minimum", "maximum", "exclusiveMinimum", "pattern", "anyOf",
    "minLength", "maxLength",
}  # fmt: skip
TYPES = {
    "object": dict,
    "array": list,
    "string": str,
    "boolean": bool,
    "null": type(None),
}
SAID = {dict: "an object", list: "a list", str: "text", bool: "true or false", int: "a number", float: "a number", type(None): "null"}


class Invalid(ValueError):
    pass


def is_type(value, name):
    if name in ("number", "integer"):
        real = isinstance(value, (int, float)) and not isinstance(value, bool)
        if name == "integer":
            return real and float(value).is_integer()
        return real
    return isinstance(value, TYPES[name])


def like(name, known):
    """The nearest known name for a slip, or everything that is known."""
    near = get_close_matches(str(name), known, 1, 0.5)
    return f"Did you mean {near[0]}?" if near else f"There are {', '.join(sorted(known))}"


def unlisted(value, options, bad):
    """Say so when none of the options has the kind of thing that is asked for."""
    kinds = [{(key, spec["const"]) for key, spec in o.get("properties", {}).items() if "const" in spec} for o in options]
    keys = {key for pairs in kinds for key, _ in pairs}
    if not all(kinds) or len(keys) != 1:
        return
    key = keys.pop()
    known = {name for pairs in kinds for _, name in pairs}
    if key not in value:
        bad(f"missing {key}")
    if value[key] not in known:
        bad(f"there is no {key} {value[key]!r}. {like(value[key], known)}")


def check(value, schema, at="place"):
    """Raise Invalid at the first place where ``value`` breaks ``schema``."""
    unknown = set(schema) - KEYWORDS
    if unknown:
        raise TypeError(f"Unsupported schema keywords {sorted(unknown)} at {at}")

    def bad(text):
        raise Invalid(f"{at}: {text}")

    if isinstance(value, float) and not math.isfinite(value):
        bad("number must be finite")
    if "anyOf" in schema:
        options = schema["anyOf"]
        # Name the branch that a discriminator picks, so the message is about it.
        if isinstance(value, dict):
            unlisted(value, options, bad)
            chosen = [
                o
                for o in options
                if any(
                    "const" in spec and value.get(key) == spec["const"]
                    for key, spec in o.get("properties", {}).items()
                )
            ]
            if len(chosen) == 1:
                return check(value, chosen[0], at)
        problems = []
        for option in options:
            try:
                check(value, option, at)
                break
            except Invalid as problem:
                problems.append(str(problem))
        else:
            bad("matches no allowed form. " + "; ".join(dict.fromkeys(problems)))
    if "type" in schema:
        names = schema["type"]
        names = [names] if isinstance(names, str) else names
        if not any(is_type(value, n) for n in names):
            bad(f"expected {' or '.join(names)}, got {SAID.get(type(value), type(value).__name__)}")
    # True equals 1 in Python, but not in JSON.
    if "const" in schema and (
        value != schema["const"] or isinstance(value, bool) != isinstance(schema["const"], bool)
    ):
        bad(f"expected {schema['const']!r}")
    if "enum" in schema and not any(
        value == e and isinstance(value, bool) == isinstance(e, bool)
        for e in schema["enum"]
    ):
        bad(f"{value!r} is not one of {schema['enum']}")
    if is_type(value, "number"):
        if value < schema.get("minimum", -math.inf):
            bad(f"{value} is below {schema['minimum']}")
        if value > schema.get("maximum", math.inf):
            bad(f"{value} is above {schema['maximum']}")
        if value <= schema.get("exclusiveMinimum", -math.inf):
            bad(f"{value} must exceed {schema['exclusiveMinimum']}")
    if isinstance(value, str):
        if "pattern" in schema and not re.search(schema["pattern"], value):
            bad(f"{value!r} is not {schema.get('title') or 'of the form ' + schema['pattern']}")
        if not schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", 1e9):
            bad("text length out of range")
    if isinstance(value, list):
        if not schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", 1e9):
            bad(f"{len(value)} items are out of range")
        for i, item in enumerate(value):
            named = isinstance(item, dict) and isinstance(item.get("id"), str)
            check(item, schema.get("items", {}), f"{at}.{item['id']}" if named else f"{at}[{i}]")
    if isinstance(value, dict):
        fields = schema.get("properties", {})
        for key in schema.get("required", []):
            if key not in value:
                bad(f"missing {key}")
        extra = schema.get("additionalProperties", True)
        for key, item in value.items():
            if key in fields:
                check(item, fields[key], f"{at}.{key}")
            elif extra is False:
                bad(f"unknown field {key}. {like(key, fields)}")
            elif isinstance(extra, dict):
                check(item, extra, f"{at}.{key}")


# ---------- building blocks ----------


def obj(required=(), extra=False, **fields):
    spec = dict(type="object", properties=fields, additionalProperties=extra)
    if required:
        spec["required"] = list(required)
    return spec


def arr(items, low=0, high=512):
    return dict(type="array", items=items, minItems=low, maxItems=high)


def num(low=-1000, high=1000):
    return dict(type="number", minimum=low, maximum=high)


ID = dict(type="string", title="an id such as front_door", pattern=r"^[a-z][a-z0-9_]{0,47}$")
ROLE = dict(type="string", title="a role such as joinery.dark", pattern=r"^[a-z]+(\.[a-z_]+)?$")
TEXT = dict(type="string", minLength=1, maxLength=160)
NOTE = dict(type="string", minLength=1, maxLength=600)
POINT = arr(num(), 2, 2)
EYE = arr(num(), 3, 3)
RECT = obj(["min", "max"], min=POINT, max=POINT)


def finishes(item):
    return obj(**{slot: ROLE for slot in item.slots})


def params(item):
    return obj(**item.params)


def by_kind(key, items, required, shared):
    """One closed object per archetype, picked by its ``key``."""
    return dict(
        anyOf=[
            obj([key, *required], **{key: dict(const=item.id)}, **shared(item))
            for item in items
        ]
    )


def pick(*kinds):
    return sorted(
        (a for a in ARCHETYPES.values() if a.kind in kinds), key=lambda a: a.id
    )


def styles(item):
    return dict(enum=list(item.styles))


def opening(item):
    fields = dict(
        id=ID,
        style=styles(item),
        wall_axis=dict(enum=["x", "z"]),
        wall_coord=num(),
        center=num(),
        width=num(0.3, 12),
        from_room=ID,
        to_room=ID,
        finishes=finishes(item),
        **item.params,
    )
    # An arch may open into a bay that a house's front draws: its curtains hang on the room's side all the same.
    if item.id in ("window", "slider", "arch"):
        soft = ARCHETYPES["curtain"]
        fields["curtain"] = obj(style=styles(soft), params=params(soft), finishes=finishes(soft))
    if item.id == "door":
        fields["landing"] = params(ARCHETYPES["landing"])
    return fields


def fixture(item):
    return dict(
        id=ID,
        style=styles(item),
        room=ID,
        pos=POINT,
        size=arr(num(0.02, 12), 2, 2),
        yaw_deg=dict(enum=[-90, 0, 90, 180, 270]),
        mirror_x=dict(type="boolean"),
        finishes=finishes(item),
        params=params(item),
        loose=dict(type="boolean"),
    )


def prop(item):
    return dict(
        id=ID,
        style=styles(item),
        label=dict(type="string", title="a name in small letters", pattern=r"^[a-z][a-z ]{0,40}$"),
        on=dict(type="string", title="a fixture and its support, such as table.top", pattern=r"^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$"),
        room=ID,
        pos=POINT,
        offset=EYE,
        yaw_deg=num(-360, 360),
        fit=dict(enum=["metric", "support"]),
        movable=dict(type="boolean"),
        grip=num(0, 2),
        finishes=finishes(item),
        params=params(item),
    )


COLOUR = dict(type="string", title="a colour such as #ffc060", pattern="^#[0-9a-fA-F]{6}$")


def shell():
    """What holds for all rooms."""
    return obj(
        ["ceiling_height"],
        ceiling_height=num(2, 6),
        ceiling_finish=ROLE,
        wall_thickness=num(0.06, 0.4),
        baseboard=obj(height=num(0, 0.3), finish=ROLE),
        lamp_color=COLOUR,
        downlight=dict(enum=["deep", "flush"]),
        cornice=obj(["height"], height=num(0, 0.3), depth=num(0.02, 0.3), finish=ROLE),
    )


def room():
    """The fields of one room."""
    strip = obj(["from", "to"], **{"from": EYE, "to": EYE}, **ARCHETYPES["led_strip"].params)
    return dict(
        id=ID,
        name=TEXT,
        min=POINT,
        max=POINT,
        rects=arr(RECT, 1, 24),
        indoors=dict(type="boolean"),
        floor_y=num(-0.5, 0.5),
        soffits=arr(obj(["min", "max", "height"], min=POINT, max=POINT, height=num(1.9, 6), finish=ROLE), 0, 16),
        accents=arr(obj(["axis", "at", "finish"], axis=dict(enum=["x", "z"]), at=num(), finish=ROLE,
                        bottom=num(0, 6), top=num(0.1, 6), **{"from": num(), "to": num()}), 1, 24),
        cornice=dict(type="boolean"),
        baseboard=obj(height=num(0, 0.3), finish=ROLE),
        finishes=obj(floor=ROLE, walls=ROLE, ceiling=ROLE, wall_tile=dict(anyOf=[ROLE, dict(type="null")])),
        lighting=obj(downlights=dict(anyOf=[dict(enum=["auto", "none"]), arr(POINT, 0, 64)]), strips=arr(strip, 0, 16)),
    )  # fmt: skip


def role():
    """One finish."""
    from .finishes import CLASSES

    share = num(0, 1)
    return dict(anyOf=[
        obj(["same_as"], same_as=ROLE),
        obj(["class", "base_rgb"], **{"class": dict(enum=sorted(CLASSES))}, base_rgb=arr(num(0, 255), 3, 3), grain_deg=num(-180, 180),
            scale_m=num(0.02, 10), map=dict(type="string", pattern="^([a-z][a-z0-9_]*)?$"), roughness=share, metallic=share, opacity=share, emission=num(0, 4)),
    ])  # fmt: skip


def openings():
    return arr(by_kind("kind", pick("opening"), ["id", "wall_axis", "wall_coord", "center", "width", "from_room"], opening), 0, 128)


def fixtures():
    return arr(by_kind("type", pick("fixture", "part"), ["id", "room", "pos"], fixture), 0, 256)


def props():
    return arr(by_kind("type", pick("prop"), ["id"], prop), 0, 256)


def place():
    """The whole form of a place, with every archetype there is by now. Treat it as read only."""
    return _place(tuple(ARCHETYPES))


@lru_cache(None)
def _place(_names):
    return obj(
        ["shell", "rooms"],
        note=NOTE,
        shell=shell(),
        rooms=arr(obj(["id"], **room()), 1, 64),
        openings=openings(),
        fixtures=fixtures(),
        props=props(),
        finishes=obj(extra=role()),
        maps=obj(extra=obj(["recipe"], extra=True, recipe=TEXT)),
        start=POINT,
    )
