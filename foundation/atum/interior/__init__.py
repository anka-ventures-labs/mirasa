"""Rooms from numbers: walls, openings, joinery, furniture and small things, drawn from a description.

    from tools.interior import read, save
    data = save(read("flat.json"), "out", name="flat", light="draft")

README.md says what goes in and comes out, CATALOG.md what there is.
"""

from . import bath, cafe, decor, furniture, guest, hotel, joinery, kitchen, openings, props, shell  # noqa: E402, F401
from .build import bake, describe, draw, read, save, unreached  # noqa: E402
from .place import validate  # noqa: E402
from .registry import ARCHETYPES, archetype, get  # noqa: E402
from .scene import Scene  # noqa: E402
from .schema import Invalid  # noqa: E402

__all__ = ["ARCHETYPES", "Invalid", "Scene", "archetype", "bake", "describe", "draw", "get", "read", "save", "unreached", "validate"]
