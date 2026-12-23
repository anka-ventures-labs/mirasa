"""Closed mesh primitives in local metres, free of compiler state and output paths.

Every function returns pieces that weld into closed, outward-facing bodies with no
zero-area triangle. A caller places the pieces, batches them and writes the file.
"""

# Shared with other projects. A fault found here is mended in Atum World, see foundation/atum/sync.py.
from foundation.atum.solids import (
    MIN_WALL,
    Piece,
    Vessel,
    ball,
    disc,
    fan_faces,
    grid_faces,
    hollow_lathe,
    norm,
    prism,
    revolve,
    tube,
)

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
