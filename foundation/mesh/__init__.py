"""Closed mesh primitives in local metres, free of compiler state and output paths.

Every function returns pieces that weld into closed, outward-facing bodies with no
zero-area triangle. A caller places the pieces, batches them and writes the file.
"""

from .lathe import Vessel, ball, disc, hollow_lathe, revolve
from .piece import MIN_WALL, Piece, fan_faces, grid_faces, norm
from .prism import prism
from .tube import tube

__all__ = [
    "MIN_WALL",
    "Piece",
    "Vessel",
    "ball",
    "disc",
    "fan_faces",
    "grid_faces",
    "hollow_lathe",
    "norm",
    "prism",
    "revolve",
    "tube",
]
