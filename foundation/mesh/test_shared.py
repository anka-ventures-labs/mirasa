"""The shared shapes are the ones that Atum World holds, byte for byte."""

import ast
import posixpath
import re
import unittest
from pathlib import Path
from unittest.mock import patch

from foundation.atum import sync

ENGINE = Path(__file__).resolve().parents[1]
ATUM = ENGINE / "atum"
GODOT = (".gd", ".gdshader", ".gdshaderinc")


def asked_for(source, staged):
    """Resolve literal dependencies where Godot sees them, including habitat's base class."""
    for line in source.read_text().splitlines():
        if line.lstrip().startswith(("#", "//")) and not line.lstrip().startswith("#include "):
            continue
        for name in re.findall(r'(?:\b(?:pre)?load\(\s*|^\s*(?:extends|#include)\s+)"([^"]+)"', line):
            if name.startswith("res://addons/gdgs/"):  # Optional native scan viewer.
                continue
            if name.endswith(GODOT):
                yield name[6:] if name.startswith("res://") else posixpath.normpath(staged.parent / name)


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
        from foundation.compile import RUNTIME, placed

        staged = {placed(name).as_posix(): ENGINE / name for name in RUNTIME}
        self.assertEqual(len(staged), len(RUNTIME), "two files staged at the same path")
        needed, pending = set(), ["tour.gd"]
        while pending:
            name = pending.pop()
            if name in needed:
                continue
            needed.add(name)
            for dep in asked_for(staged[name], Path(name)):
                self.assertIn(dep, staged, f"{name} needs {dep}")
                pending.append(dep)
        self.assertEqual(needed, {name for name in staged if name.endswith(GODOT)})
        self.assertEqual({ATUM / name for name in sync.held() if name.endswith(GODOT)},
                         {staged[name] for name in needed if staged[name].is_relative_to(ATUM)})

    def test_the_exporter_lists_what_the_compiler_stages(self):
        from foundation.compile import RUNTIME, placed

        # Importing the exporter starts a build. Read only its two literal file lists.
        tree = ast.parse((ENGINE / "export_web.py").read_text())
        exports = [name for stmt in tree.body if isinstance(stmt, ast.Assign)
                   and getattr(stmt.targets[0], "id", None) in {"SCRIPTS", "SHADERS"}
                   for name in ast.literal_eval(stmt.value)]
        staged = [placed(name).as_posix() for name in RUNTIME if name.endswith(GODOT)]
        staged.remove("check.gd")  # Native interaction test only.
        self.assertCountEqual(exports, staged)


if __name__ == "__main__":
    unittest.main()
