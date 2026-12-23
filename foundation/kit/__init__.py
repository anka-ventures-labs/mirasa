"""Parametric kit: archetypes, the scene they draw into, and the unit schema."""

VERSION = "2.0.0"
ENGINE = "4.7.2"
UNIT_SCHEMA = "mirasa.unit-blueprint/2"
FRAME_SCHEMA = "mirasa.unit-frame/2"

from . import bath, decor, furniture, joinery, kitchen, openings, props, shell  # noqa: E402
from .registry import ARCHETYPES, get  # noqa: E402
from .scene import Scene  # noqa: E402

__all__ = [
    "ARCHETYPES",
    "ENGINE",
    "FRAME_SCHEMA",
    "Scene",
    "UNIT_SCHEMA",
    "VERSION",
    "bath",
    "decor",
    "furniture",
    "get",
    "joinery",
    "kitchen",
    "openings",
    "props",
    "shell",
]
