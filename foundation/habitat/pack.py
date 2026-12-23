"""The light pages of a home: the shared atlas (foundation/atum/roomlight), and what only a home knows."""

from foundation.atum.roomlight.atlas import *  # noqa: F403

# Finishes that a room's shell is made of. They get the most texels.
STRUCTURE = ("emulsion", "honed_tile", "plank", "herringbone", "carpet")


def stage(source, target):
    """Put one tier's pages into a project, lossless, linear and without mips."""
    from foundation.materials import surface

    made = {}
    target.mkdir(parents=True, exist_ok=True)
    for path in sorted(source.glob("*.png")):
        (target / path.name).write_bytes(path.read_bytes())
        (target / f"{path.name}.import").write_text(surface.recipe_file("data", None, mips=False))
        made[path.name] = dict(kind="light", vram=None)
    return made
