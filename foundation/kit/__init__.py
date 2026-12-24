"""What a home adds to the shared kit: its schema, its bake and export, and its gates.

The archetypes, the surface they draw on and the assembly of rooms are Atum World's tools/interior, in
foundation/atum/interior. Mend or extend them there (foundation/atum/sync.py).
"""

VERSION = "2.0.0"
ENGINE = "4.7.2"
UNIT_SCHEMA = "mirasa.unit-blueprint/2"
FRAME_SCHEMA = "mirasa.unit-frame/2"

from foundation.atum.interior.registry import ARCHETYPES, get  # noqa: E402

from .scene import Scene  # noqa: E402

__all__ = ["ARCHETYPES", "ENGINE", "FRAME_SCHEMA", "Scene", "UNIT_SCHEMA", "VERSION", "get"]
