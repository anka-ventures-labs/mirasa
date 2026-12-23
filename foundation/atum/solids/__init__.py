"""Closed meshes in metres with NumPy only: bars, boards, tubes, turned bodies and hollow vessels.

Every builder returns pieces that weld into one closed, outward-facing body with no flat
triangle. ``check`` proves it, and ``save`` writes a GLB that Godot opens.
"""

from .check import check, describe, foreign, merge
from .glb import save
from .lathe import Vessel, ball, disc, hollow_lathe, revolve
from .piece import MIN_WALL, Piece, fan_faces, grid_faces, norm
from .prism import prism
from .tube import tube

__all__ = ["MIN_WALL", "Piece", "Vessel", "ball", "check", "describe", "disc", "fan_faces", "foreign", "grid_faces",
           "hollow_lathe", "merge", "norm", "prism", "revolve", "save", "tube"]
