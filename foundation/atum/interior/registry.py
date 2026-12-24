"""The archetype registry: what the kit can build, and what each thing promises.

A builder is a function ``build(s, p)``. ``s`` is the Scene, already standing in the
fixture's own frame, and ``p`` holds validated parameters with every default filled in.
It never sees the place around it. Colours are palette roles, never values.
"""

from collections import Counter
from dataclasses import dataclass, field

ARCHETYPES = {}
KINDS = ("shell", "opening", "fixture", "prop", "part")


def num(default, low, high, note=""):
    spec = dict(type="number", minimum=low, maximum=high, default=default)
    return dict(spec, description=note) if note else spec


def whole(default, low, high, note=""):
    return dict(num(default, low, high, note), type="integer")


def flag(default, note=""):
    spec = dict(type="boolean", default=default)
    return dict(spec, description=note) if note else spec


def pick(default, *options, note=""):
    """One of ``options``, which name the default too."""
    assert default in options, default
    spec = dict(enum=list(options), default=default)
    return dict(spec, description=note) if note else spec


def side(default, note):
    return pick(default, "left", "right", note=note + " Facing the front.")


def sign(which):
    """Local X direction of a side as seen from the front."""
    return {"left": -1, "right": 1}[which]


@dataclass
class Archetype:
    id: str
    family: str
    kind: str
    build: object
    doc: str
    # Style name to the parameter defaults it changes. The first one is the default.
    styles: dict = field(default_factory=lambda: {"standard": {}})
    params: dict = field(default_factory=dict)
    # Slot name to the palette role it takes unless a placement overrides it.
    slots: dict = field(default_factory=dict)
    # (width, depth, centre x, centre z) in the model's own axes, or a function of p.
    nominal: object = None
    # Feature to a function of p: +1 on the right, -1 on the left, 0 when absent.
    handed: dict = field(default_factory=dict)
    # Feature to a function of p: metres from the middle, to the right, of what its side is measured from.
    datum: dict = field(default_factory=dict)
    # Named places that carry props: slot to (x, y, z) in the model's axes.
    supports: object = None
    # Heights on which a carried prop may be set down.
    landing: object = None
    # Vessels, basins and movable bodies that must reach the export: p to {label: n}.
    inventory: object = None
    # Follows the ceiling height, relative to a 2.8 m room.
    tall: bool = False
    # Keeps its working heights and fills up to the ceiling, which the builder finds in ``p["_top"]``.
    to_ceiling: bool = False
    # Fixed to the ceiling and drawn with its room's slab.
    ceiling: bool = False
    # Furniture that people move, for tools that try another piece in its place.
    loose: bool = False
    # Extra ground the model covers beyond its cabinet: p to (x, z, w, d) or None.
    reach: object = None
    collides: bool = True
    # Default grip height above the base of a movable prop.
    grip: float = 0.05

    def fill(self, style=None, params=None):
        """Parameters with the style's and the archetype's defaults."""
        style = style or next(iter(self.styles))
        if style not in self.styles:
            raise ValueError(
                f"{self.id} has no style {style}. Known: {', '.join(self.styles)}"
            )
        given = params or {}
        unknown = sorted(set(given) - set(self.params))
        if unknown:
            raise ValueError(f"{self.id}: unknown parameters {unknown}")
        p = {k: v.get("default") for k, v in self.params.items()}
        p.update(self.styles[style])
        p.update(given)
        p["style"] = style
        return p

    def size(self, p):
        return self.nominal(p) if callable(self.nominal) else self.nominal

    def places(self, p):
        found = self.supports(p) if callable(self.supports) else self.supports
        return found or {}

    def features(self, p):
        """The handed features present with these parameters: {name: +1 or -1}."""
        found = {name: fn(p) for name, fn in self.handed.items()}
        return {name: at for name, at in found.items() if at}

    def expects(self, p):
        return Counter(self.inventory(p) if self.inventory else {})

    def heights(self, p):
        found = self.landing(p) if callable(self.landing) else self.landing
        return found or ()


def archetype(id, family, kind, **options):
    if kind not in KINDS:
        raise ValueError(f"Unknown kind {kind}")

    def register(build):
        if id in ARCHETYPES:
            raise ValueError(f"Duplicate archetype {id}")
        ARCHETYPES[id] = Archetype(
            id, family, kind, build, " ".join((build.__doc__ or "").split()), **options
        )
        return build

    return register


def get(id, *kinds):
    item = ARCHETYPES.get(id)
    if item is None or (kinds and item.kind not in kinds):
        known = sorted(a.id for a in ARCHETYPES.values() if not kinds or a.kind in kinds)
        raise ValueError(f"Unknown archetype {id}. Known: {', '.join(known)}")
    return item


def finish(item, chosen):
    """Map each of an archetype's default roles to the role a placement chose."""
    unknown = sorted(set(chosen or {}) - set(item.slots))
    if unknown:
        raise ValueError(
            f"{item.id}: unknown finish slots {unknown}. Known: {', '.join(item.slots)}"
        )
    return {item.slots[slot]: role for slot, role in (chosen or {}).items()}
