"""Create the data files of a new unit.

    python foundation/tools/new_unit.py <unit-id> [--units <folder>]

The files come from skills/mirasa-apartment-reconstruction/templates/unit. The result is a
valid one-room draft that compiles as it is. Replace its room, openings
and evidence with the real plan. An existing unit is never changed.
"""

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from foundation.kit import blueprint  # noqa: E402
from pipeline.trace_plan import dump  # noqa: E402

TEMPLATES = ROOT / "skills/mirasa-apartment-reconstruction/templates/unit"
NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,63}")
README = """# {id}

A draft made by `foundation/tools/new_unit.py`.

1. Replace the room and the entrance in `blueprint.json` with the real plan, or trace it in
   pixels and convert it with `pipeline/unit_trace.py`; the format is in
   `skills/mirasa-apartment-reconstruction/references/trace.md`.
2. Choose archetypes, styles and props from
   `skills/mirasa-apartment-reconstruction/references/kit-catalog.md`.
3. Record a photo, video time or plan source for every handed feature under
   `evidence.handedness`. Leave `assumed` where there is none.
4. Mark sample regions in `palette.json`, then run
   `python -m foundation.materials.palette sample --palette units/{id}/palette.json --photos <folder>`.
5. List the gallery in `photos.json` and describe the view in `exterior.json`.

The whole procedure is `skills/mirasa-apartment-reconstruction/SKILL.md`.

Build with `python foundation/compile.py --unit units/{id} --out <build> --draft`.
Photos and video stay outside the repository.
"""


def template(id):
    """The files of a new unit, read from the skill's templates."""
    title = id.replace("-", " ").capitalize()

    def fill(value):
        if isinstance(value, dict):
            return {k: fill(v) for k, v in value.items()}
        if isinstance(value, list):
            return [fill(v) for v in value]
        return {"UNIT-ID": id, "UNIT-TITLE": title}.get(value, value) if isinstance(value, str) else value

    return {p.name: fill(json.loads(p.read_text())) for p in sorted(TEMPLATES.glob("*.json"))}


def create(id, units):
    if not NAME.fullmatch(id):
        raise ValueError("Use 2 to 64 lower-case letters, digits and hyphens for the unit id")
    folder = Path(units) / id
    # Fails when anything is there already, so nothing can be overwritten.
    folder.mkdir(parents=True, exist_ok=False)
    for name, data in template(id).items():
        (folder / name).write_text(dump(data))
    (folder / "README.md").write_text(README.format(id=id))
    blueprint.load(folder)
    return folder


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("id")
    parser.add_argument("--units", type=Path, default=ROOT / "units")
    args = parser.parse_args()
    try:
        folder = create(args.id, args.units)
    except FileExistsError:
        sys.exit(f"UNIT_EXISTS {args.units / args.id} is already there and was left alone")
    except ValueError as problem:
        sys.exit(f"UNIT_REFUSED {problem}")
    print(f"UNIT_CREATED {folder}")


if __name__ == "__main__":
    main()
