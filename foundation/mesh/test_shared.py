"""The shared shapes are the ones that Atum World holds, byte for byte."""

import unittest
from pathlib import Path
from unittest.mock import patch

from foundation.atum import sync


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


if __name__ == "__main__":
    unittest.main()
