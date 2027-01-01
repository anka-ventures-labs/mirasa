"""The shared shapes are the ones that Atum World holds, byte for byte."""

import re
import unittest
from pathlib import Path
from unittest.mock import patch

from foundation.atum import sync

ENGINE = Path(__file__).resolve().parents[1]
ATUM = ENGINE / "atum"
GODOT = (".gd", ".gdshader", ".gdshaderinc")


def asked_for(path):
    """The files that a script or shader names by their place beside it. Comments do not count."""
    text = "\n".join(line for line in path.read_text().splitlines() if not line.lstrip().startswith(("#include_", "##", "//")))
    names = re.findall(r'(?:pre)?load\("([^":]+)"\)|^\s*#include "([^":]+)"', text, re.M)
    return {(path.parent / (a or b)).resolve() for a, b in names}


class Shared(unittest.TestCase):
    def test_nobody_edited_them_here(self):
        self.assertEqual(sync.check(), [], "mend it in Atum World, then run foundation/atum/sync.py")

    def test_an_edit_is_noticed(self):
        held = sync.held()
        changed = dict(held, **{"solids/tube.py": "0" * 64, "solids/extra.py": "1" * 64})
        del changed["solids/lathe.py"]
        with patch.object(sync, "held", lambda: changed):
            self.assertEqual(sync.check(), ["solids/extra.py", "solids/lathe.py", "solids/tube.py"])

    def test_the_engine_keeps_no_copy_of_its_own(self):
        own = {p.name for p in (Path(__file__).parent).glob("*.py")}
        self.assertFalse(own & {Path(name).name for name in sync.held()} - {"__init__.py"})

    def test_the_player_takes_every_shared_file_it_needs_and_no_other(self):
        """What Atum World adds to a folder must not ride along into a visitor's download."""
        from foundation.compile import RUNTIME

        staged = {ENGINE / name for name in RUNTIME if name.startswith("atum/")}
        shared = {ATUM / name for name in sync.held() if name.endswith(GODOT)}
        self.assertEqual(shared, staged)
        needed = set().union(*(asked_for(path) for path in staged))
        self.assertLessEqual({p for p in needed if p.is_relative_to(ATUM)}, staged)
        self.assertIn(ATUM / "underfoot.gd", needed)
        # Whatever no shared file asks for, one of Mirasa's own asks for by name.
        own = "".join(p.read_text() for place in ("godot", "habitat") for p in (ENGINE / place).glob("*.gd*"))
        for path in staged - needed:
            self.assertIn(path.name, own)

    def test_the_exporter_lists_what_the_compiler_stages(self):
        from foundation.compile import RUNTIME, placed

        text = (ENGINE / "export_web.py").read_text()
        for name in RUNTIME:
            if name.startswith("atum/"):
                self.assertIn(f'"{placed(name).as_posix()}"', text)


if __name__ == "__main__":
    unittest.main()
