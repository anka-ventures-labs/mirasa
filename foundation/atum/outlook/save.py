"""Write a view for the player: NAME.glb.bin, NAME.webp.bin and NAME.json. Read them as they are: Godot's import would round the places of
thin layers of ground until they flicker."""

import json
from pathlib import Path

from PIL import Image

from ..solids.glb import save as glb
from .build import GROUPS

SHOWN = {f"outlook.{group}": (1, 1, 1, 1, 0) for group in GROUPS}


def save(view, path):
    """``path`` without an ending. Each group is a surface of one mesh, and its material's name says which."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    glb(path.with_name(path.name + ".glb.bin"), "Outlook", [p for pieces in view.parts.values() for p in pieces], SHOWN)
    Image.fromarray(view.picture, "RGBA").save(path.with_name(path.name + ".webp.bin"), "WEBP", quality=90, method=6, exact=True)
    path.with_name(path.name + ".json").write_text(json.dumps(view.about, indent=1) + "\n")
