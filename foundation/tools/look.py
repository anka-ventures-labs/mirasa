"""Exposure and white balance of the listing's photos against pictures of the tour.

    python foundation/tools/look.py <photos> <pictures> [--unit units/<id>]

Both folders hold the same views under the same names, the pictures taken from the photos' own cameras in a draft or
a full build. Prints what ``tour.look`` should be. The measuring is Atum World's (foundation/atum/pointing/look.py).
``--unit`` tells it with which look the pictures were drawn.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from foundation.atum.pointing.look import EXPOSURE, WARMTH, advise, compare  # noqa: E402, F401
from foundation.atum.pointing.look import main as measure  # noqa: E402


def drawn_with(args):
    """The arguments with ``--unit`` turned into the look of that unit."""
    if "--unit" not in args:
        return args
    i = args.index("--unit")
    unit = Path(args[i + 1]) / "blueprint.json"
    now = json.loads(unit.read_text()).get("tour", {}).get("look", {})
    return [*args[:i], *args[i + 2 :], *(str(v) for key in ("exposure", "warmth") for v in (f"--{key}", now.get(key, 1)))]


if __name__ == "__main__":
    sys.argv[1:] = drawn_with(sys.argv[1:])
    sys.exit(measure())
