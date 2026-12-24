"""The unit, palette and photo schemas, and a checker for the subset they use.

The checker covers the JSON Schema keywords below and refuses any other, so a schema
cannot quietly ask for something that is not enforced.
"""

import math
import re

from foundation.exterior.town import KINDS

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


class Invalid(ValueError):
    pass


def is_type(value, name):
    if name in ("number", "integer"):
        real = isinstance(value, (int, float)) and not isinstance(value, bool)
        if name == "integer":
            return real and float(value).is_integer()
        return real
    return isinstance(value, TYPES[name])


def check(value, schema, at="$"):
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
            bad(f"expected {' or '.join(names)}, got {type(value).__name__}")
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
            bad(f"{value!r} does not match {schema['pattern']}")
        if not schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", 1e9):
            bad("text length out of range")
    if isinstance(value, list):
        if not schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", 1e9):
            bad(f"{len(value)} items are out of range")
        for i, item in enumerate(value):
            check(item, schema.get("items", {}), f"{at}[{i}]")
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
                bad(f"unknown field {key}")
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


ID = dict(type="string", pattern=r"^[a-z][a-z0-9_]{0,47}$")
UNIT_ID = dict(type="string", pattern=r"^[a-z0-9][a-z0-9-]{1,63}$")
ROLE = dict(type="string", pattern=r"^[a-z]+(\.[a-z_]+)?$")
TEXT = dict(type="string", minLength=1, maxLength=160)
NOTE = dict(type="string", minLength=1, maxLength=600)
BOTH = obj(["vi", "en"], vi=TEXT, en=TEXT)
POINT = arr(num(), 2, 2)
EYE = arr(num(), 3, 3)
RECT = obj(["min", "max"], min=POINT, max=POINT)
SIGN = dict(enum=[-1, 1])
SECONDS = arr(num(0, 36000), 1, 2)
FILE = dict(type="string", pattern=r"^[^/\\\x00]{1,160}$")

SOURCE = dict(
    anyOf=[
        obj(["photo"], photo=FILE, note=NOTE),
        obj(["video", "t"], video=FILE, t=SECONDS, note=NOTE),
        obj(["plan"], plan=TEXT, note=NOTE),
        obj(["note"], note=NOTE),
    ]
)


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
    if item.id in ("window", "slider"):
        soft = ARCHETYPES["curtain"]
        fields["curtain"] = obj(style=styles(soft), params=params(soft), finishes=finishes(soft))
    if item.id == "door":
        fields["landing"] = params(ARCHETYPES["landing"])
    return fields


ANCHOR = dict(
    anyOf=[
        obj(["feature", "near"], feature=ID, near=ID),
        obj(["feature", "far"], feature=ID, far=ID),
        obj(["feature", "side"], feature=ID, side=dict(enum=["left", "right"])),
    ]
)


def fixture(item):
    return dict(
        id=ID,
        style=styles(item),
        room=ID,
        label=TEXT,
        pos=POINT,
        size=arr(num(0.02, 12), 2, 2),
        yaw_deg=dict(enum=[-90, 0, 90, 180, 270]),
        mirror_x=dict(type="boolean"),
        anchors=arr(ANCHOR, 0, 8),
        finishes=finishes(item),
        params=params(item),
        loose=dict(type="boolean"),
    )


def prop(item):
    return dict(
        id=ID,
        style=styles(item),
        label=dict(type="string", pattern=r"^[a-z][a-z ]{0,40}$"),
        on=dict(type="string", pattern=r"^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$"),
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


def unit_schema():
    room = obj(
        ["id", "name", "kind", "indoors"],
        id=ID,
        name=BOTH,
        kind=dict(
            enum=[
                "living", "dining", "kitchen", "bedroom", "bathroom", "hall",
                "study", "storage", "balcony", "loggia", "other",
            ]
        ),  # fmt: skip
        min=POINT,
        max=POINT,
        rects=arr(RECT, 1, 24),
        floor_y=num(-0.5, 0.5),
        soffits=arr(obj(["min", "max", "height"], min=POINT, max=POINT, height=num(1.9, 6), finish=ROLE), 0, 16),
        accents=arr(obj(["axis", "at", "finish"], axis=dict(enum=["x", "z"]), at=num(), finish=ROLE,
                        bottom=num(0, 6), top=num(0.1, 6), **{"from": num(), "to": num()}), 1, 24),
        cornice=dict(type="boolean"),
        baseboard=obj(height=num(0, 0.3), finish=ROLE),
        indoors=dict(type="boolean"),
        label_pos=POINT,
        finishes=obj(
            floor=ROLE, walls=ROLE, wall_tile=dict(anyOf=[ROLE, dict(type="null")])
        ),
        lighting=obj(
            downlights=dict(
                anyOf=[dict(enum=["auto", "none"]), arr(POINT, 0, 64)]
            ),
            strips=arr(
                obj(
                    ["from", "to"],
                    **{"from": EYE, "to": EYE},
                    reach=num(0.3, 6),
                    power=num(0.01, 3),
                    aim=dict(enum=["down", "up"]),
                    color=dict(type="string", pattern="^#[0-9a-fA-F]{6}$"),
                ),
                0,
                16,
            ),
        ),
        audio=obj(floor=dict(enum=["wood", "tile", "balcony", "carpet"])),
    )
    evidence = obj(
        ["plan", "handedness"],
        measured=arr(obj(["items", "sources"], items=arr(ID, 1, 64), sources=arr(SOURCE, 1, 12), doubt_m=num(0, 1), note=NOTE), 1, 24),
        plan=obj(
            ["status"],
            status=dict(enum=["verified", "estimated"]),
            source=dict(type="string", pattern="^https://", maxLength=400),
            sheet=TEXT,
            stack=TEXT,
            crop_xywh=arr(num(0, 100000), 4, 4),
            checked_at=dict(type="string", pattern=r"^\d{4}-\d{2}-\d{2}$"),
            identity_confirmed=dict(type="boolean"),
        ),
        scale=obj(
            ["method", "dimensions"],
            method=dict(enum=["area_fit", "measured", "sheet", "assumed"]),
            dimensions=dict(enum=["measured", "estimated"]),
            area_m2=num(1, 2000),
            metres_per_pixel=num(0, 10),
        ),
        handedness=arr(
            obj(
                ["feature", "side", "sources", "confidence"],
                fixture=ID,
                opening=ID,
                feature=ID,
                side=dict(enum=["left", "right", "low", "high"]),
                anchor=ID,
                sources=arr(SOURCE, 1, 12),
                confidence=dict(enum=["high", "medium", "assumed"]),
            )
        ),
        assumptions=arr(NOTE, 0, 32),
    )
    view = obj(
        ["id", "eye", "target", "fov", "label"],
        id=dict(type="string", pattern=r"^[\w-]{1,48}$"),
        eye=EYE,
        target=EYE,
        fov=num(20, 110),
        label=BOTH,
    )
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": "mirasa.unit-blueprint/2",
        **obj(
            ["schema", "unit", "evidence", "shell", "rooms", "openings", "fixtures"],
            schema=dict(const="mirasa.unit-blueprint/2"),
            unit=obj(
                ["id", "title"],
                id=UNIT_ID,
                title=BOTH,
                building=TEXT,
                address=TEXT,
                region=ID,
                unit=TEXT,
                floor=num(-5, 200),
                elevation_m=num(-50, 1000),
            ),
            evidence=evidence,
            shell=obj(
                ["ceiling_height"],
                ceiling_height=num(2, 6),
                ceiling_finish=ROLE,
                wall_thickness=num(0.06, 0.4),
                baseboard=obj(height=num(0, 0.3), finish=ROLE),
                lamp_color=dict(type="string", pattern=r"^[0-9a-f]{6}$"),
                downlight=dict(enum=["deep", "flush"]),
                cornice=obj(["height"], height=num(0, 0.3), depth=num(0.02, 0.3), finish=ROLE),
            ),
            rooms=arr(room, 1, 64),
            openings=arr(by_kind("kind", pick("opening"),
                ["id", "wall_axis", "wall_coord", "center", "width", "from_room"],
                opening), 0, 128),
            fixtures=arr(by_kind("type", pick("fixture", "part"),
                ["id", "room", "pos"], fixture), 0, 256),
            props=arr(by_kind("type", pick("prop"), ["id"], prop), 0, 256),
            tour=obj(
                views=arr(view, 0, 64),
                walks=arr(arr(POINT, 2, 64), 0, 32),
                splat=dict(type="string", pattern=r"^[\w-]{1,64}$"),
                start=obj(curtains=dict(enum=["open", "drawn"]), television=dict(enum=["on", "off"]), lamps=dict(enum=["on", "off"])),
                look=obj(exposure=num(0.7, 1.8), warmth=num(0.6, 1.4)),
                sun=obj(north_deg=num(-180, 180), sky=dict(enum=["clear", "hazy", "overcast"])),
            ),
        ),
    }


def palette_schema():
    from foundation.materials.palette import CLASSES
    from foundation.materials.surface import RECIPES

    ratio = num(0, 1)
    colour = arr(num(0, 255), 3, 3)
    region = arr(arr(ratio, 2, 2), 3, 32)
    common = dict(
        grain_deg=num(-180, 180),
        scale_m=num(0.02, 10),
        map=ID,
        roughness=ratio,
        metallic=ratio,
        opacity=ratio,
        emission=num(0, 4),
        sample=dict(
            anyOf=[
                dict(type="null"),
                obj(["photo", "polygon"], photo=FILE, polygon=region, neutral=region,
                    t=num(0, 36000), reviewed=dict(type="boolean")),
            ]
        ),
        confidence=dict(enum=["high", "medium", "low", "migrated"]),
    )
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": "mirasa.palette/1",
        **obj(
            ["schema", "roles"],
            schema=dict(const="mirasa.palette/1"),
            note=NOTE,
            maps=obj(
                extra=obj(
                    ["recipe"], extra=True, recipe=dict(enum=sorted(RECIPES))
                )
            ),
            roles=obj(
                extra=dict(
                    anyOf=[
                        obj(["same_as"], same_as=ROLE),
                        obj(
                            ["class", "base_rgb"],
                            **{"class": dict(enum=sorted(CLASSES))},
                            base_rgb=colour,
                            **common,
                        ),
                    ]
                )
            ),
        ),
    }


def photos_schema():
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": "mirasa.photos/2",
        **obj(
            ["schema", "site", "photos"],
            schema=dict(const="mirasa.photos/2"),
            site=UNIT_ID,
            photos=arr(
                obj(
                    ["file", "label", "view"],
                    file=FILE,
                    label=BOTH,
                    view=dict(type="string", pattern=r"^[\w-]{1,48}$"),
                    hide=dict(
                        arr(arr(num(0, 1), 4, 4), 1, 16),
                        description="Areas to blur: left, top, right, bottom as fractions.",
                    ),
                ),
                0,
                128,
            ),
        ),
    }


def exterior_schema():
    """What may stand outside. Everything is measured from the anchor, in unit axes."""
    span = arr(num(-200, 200), 2, 2)
    box = arr(num(), 4, 4)
    mark = dict(type="string", pattern=r"^[0-9a-f]{64}$")
    colour = arr(num(0, 255), 3, 3)
    size = arr(dict(type="integer", minimum=16, maximum=16384), 2, 2)
    pose = arr(num(), 4, 4)
    still = obj(
        ["file", "sha256", "camera"],
        file=FILE,
        sha256=mark,
        camera=obj(
            ["size", "focal_px", "yaw_deg", "pitch_deg", "roll_deg"],
            size=size,
            focal_px=num(10, 20000),
            k=arr(num(-1, 1), 2, 2),
            yaw_deg=num(-180, 180),
            pitch_deg=num(-90, 90),
            roll_deg=num(-180, 180),
        ),
    )
    clip = obj(
        ["file", "sha256", "size", "start_s", "rate", "focal_px", "frames"],
        file=FILE,
        sha256=mark,
        size=size,
        start_s=num(0, 36000),
        rate=num(0.1, 60),
        focal_px=num(10, 20000),
        frames=arr(pose, 1, 120),
    )
    layer = obj(
        ["source"],
        source=dict(enum=["still", "pan", "tilt"]),
        tone=dict(type="boolean"),
        quantile=num(0, 1),
        least=dict(type="integer", minimum=1, maximum=120),
        above=num(-90, 90),
        azimuth=span,
    )
    far = obj(
        ["azimuth", "elevation", "distance_m", "layers", "behind_wings", "skyline"],
        azimuth=span,
        elevation=span,
        distance_m=num(100, 1000),
        layers=arr(layer, 1, 8),
        clone=arr(obj(["box", "from"], box=box, **{"from": num(-180, 180)}), 0, 32),
        haze=arr(box, 0, 16),
        behind_wings=arr(span, 0, 4),
        skyline=arr(arr(num(-180, 180), 2, 2), 2, 256),
        towers=arr(box, 0, 6),
        **{
            "continue": arr(
                obj(
                    ["from", "to", "above"],
                    to=num(-180, 180),
                    above=num(-90, 90),
                    lower_deg=num(-10, 10),
                    mirror=dict(type="boolean"),
                    **{"from": span},
                ),
                0,
                8,
            )
        },
    )
    plane = obj(
        ["x", "z"],
        x=arr(num(), 2, 2),
        z=arr(num(), 2, 2),
        cover=arr(box, 0, 64),
        walls=arr(obj(["side", "line"], side=SIGN, line=arr(POINT, 2, 64)), 0, 4),
    )
    paints = ("wall", "panel", "slab", "white", "cream", "frame", "glass", "rail",
              "podium", "podium_slab")  # fmt: skip
    wing = obj(
        ["x", "z", "base_y", "podium_y", "podium_storeys", "top_y", "storey_m", "paint",
         "bays", "bands", "fins", "boxes"],
        side=dict(enum=["left", "right"]),
        x=num(),
        z=POINT,
        base_y=num(),
        podium_y=num(),
        podium_storeys=dict(type="integer", minimum=1, maximum=12),
        top_y=num(),
        storey_m=num(2, 6),
        paint=obj(paints, **{k: colour for k in paints}),
        bays=arr(
            obj(
                ["kind", "z"],
                kind=dict(enum=["window", "balcony", "recess", "panel"]),
                z=POINT,
            ),
            1,
            128,
        ),
        bands=arr(POINT, 0, 64),
        fins=arr(POINT, 0, 64),
        boxes=arr(POINT, 0, 64),
    )  # fmt: skip
    front = dict(wing["properties"])
    front.pop("side")
    front.pop("z")
    side = obj(
        ["openings", "heading_deg", "anchor", "photographed", "source", "azimuth",
         "elevation", "distance_m", "haze"],
        openings=arr(TEXT, 1, 8),
        heading_deg=dict(enum=[0, 90, -90, 180]),
        anchor=EYE,
        photographed=NOTE,
        source=obj(clip["required"], **dict(clip["properties"], bars_below=num(10, 200),
                                               mask=arr(arr(num(0), 4, 6), 1, 64))),
        azimuth=span,
        elevation=span,
        distance_m=num(100, 1000),
        haze=arr(num(-30, 30), 2, 2),
        exposure=num(0.3, 3),
        cover=arr(arr(num(-90, 90), 4, 4), 1, 64),
        skyline=arr(arr(num(-90, 90), 2, 2), 2, 64),
        towers=arr(box, 0, 6),
        foot_deg=num(1, 20),
        wide=dict(const=True),
        facade=obj(
            [k for k in wing["required"] if k != "z"] + ["distance_m"],
            **dict(front, x=POINT, distance_m=num(3, 130), bays=arr(
                obj(["kind", "x"], kind=front["bays"]["items"]["properties"]["kind"], x=POINT), 1, 128)),
        ),
    )  # fmt: skip
    # The same front seen from another wall: one picture, its own openings and eye.
    side = dict(anyOf=[side, obj(
        ["openings", "heading_deg", "anchor", "like"],
        openings=arr(TEXT, 1, 8),
        heading_deg=dict(enum=[0, 90, -90, 180]),
        anchor=EYE,
        like=dict(type="integer", minimum=0, maximum=2),
    )])  # fmt: skip
    review = obj(
        ["reviewed_by", "reviewed_at", "note", "spec_sha256", "pixels_sha256"],
        reviewed_by=TEXT,
        reviewed_at=dict(type="string", pattern=r"^\d{4}-\d\d-\d\d$"),
        note=NOTE,
        spec_sha256=mark,
        pixels_sha256=mark,
    )
    shared = dict(schema=dict(const="mirasa.unit-exterior/1"), note=NOTE, anchor=EYE)
    face = obj(
        ["storey_m", "width_m", "bays"],
        storey_m=num(2, 6),
        width_m=num(4, 60),
        paint=obj([], **{k: colour for k in paints}),
        bays=arr(obj(["kind", "x"], kind=front["bays"]["items"]["properties"]["kind"], x=POINT), 1, 64),
        fins=arr(POINT, 0, 16),
        bands=dict(type="boolean"),
    )
    seen = obj(["opening", "shows"], opening=TEXT, photo=TEXT, note=NOTE,
               shows=dict(enum=["buildings", "city", "open", "unseen"]),
               below=arr(dict(enum=list(KINDS)), 0, len(KINDS)))  # fmt: skip
    ground = obj(["kind", "corners"], kind=dict(enum=list(KINDS)), corners=arr(POINT, 3, 12), height=num(3, 25),
                 roofs=dict(enum=["mixed", "red", "blue", "grey"]), storeys=arr(dict(type="integer", minimum=1, maximum=8), 2, 2))  # fmt: skip
    roof = obj(["rise"], rise=num(0.5, 20), ridges=dict(type="integer", minimum=1, maximum=12), tone=dict(enum=["red", "blue", "grey"]))
    drawn = dict(land=dict(enum=["country", "city"]), seen=arr(seen, 0, 32), ground=arr(ground, 1, 48))
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": "mirasa.unit-exterior/1",
        "anyOf": [
            obj(
                ["schema", "mode", "anchor", "drop_m", "covers", "sources", "far",
                 "ground", "wings"],
                mode=dict(const="pano"),
                drop_m=num(1, 600),
                covers=obj(["azimuth", "photographed"], azimuth=span, photographed=NOTE),
                sources=obj(["still"], still=still, pan=clip, tilt=clip),
                far=far,
                ground=obj(["near", "field"], near=plane, field=plane),
                wings=arr(wing, 0, 2),
                sides=arr(side, 0, 2),
                illustrated=arr(obj(["opening", "why"], opening=TEXT, why=NOTE), 0, 16),
                review=review,
                **shared,
            ),
            obj(
                ["schema", "mode", "drop_m", "sides"],
                mode=dict(const="strips"),
                drop_m=num(1, 600),
                sides=arr(side, 1, 4),
                illustrated=arr(obj(["opening", "why"], opening=TEXT, why=NOTE), 0, 16),
                review=review,
                **shared,
            ),
            obj(
                ["schema", "mode", "anchor", "boxes"],
                mode=dict(const="massing"),
                source=NOTE,
                boxes=arr(obj(["x", "z", "y"], x=POINT, z=POINT, y=POINT, face=dict(enum=[0, 1, 2, 3]), roof=roof), 1, 128),
                faces=arr(face, 1, 4),
                **drawn,
                **shared,
            ),
            obj(["schema", "mode"], mode=dict(const="generic"), **drawn, **shared),
        ],
    }  # fmt: skip
