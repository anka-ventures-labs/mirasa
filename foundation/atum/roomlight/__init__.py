"""Light of a room that stands still, baked into texels: sky, lamps and every bounce.

Needs numpy, Pillow and embreex when a scene is baked, and nothing at run time.
"""

from .atlas import KNEE, TIERS, Chart, Hidden, Patch, decode, sample
from .bake import SPOT, Lightmap, hue, lightmap, overcast
from .check import check

__all__ = ["KNEE", "SPOT", "TIERS", "Chart", "Hidden", "Lightmap", "Patch", "check", "decode", "hue", "lightmap", "overcast", "sample"]
