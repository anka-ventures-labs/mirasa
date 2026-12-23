"""Light of a room that stands still, baked into texels: sky, lamps and every bounce.

Needs numpy, Pillow and embreex when a scene is baked, and nothing at run time.
"""

from .atlas import TIERS, Chart, Hidden, Patch, decode, sample
from .bake import SPOT, Lightmap, lightmap, overcast

__all__ = ["SPOT", "TIERS", "Chart", "Hidden", "Lightmap", "Patch", "decode", "lightmap", "overcast", "sample"]
