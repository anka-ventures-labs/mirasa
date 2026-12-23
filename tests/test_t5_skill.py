"""The agent skill says only what is true of the engine, and says all of it.

Run: python -m unittest tests.test_t5_skill
"""

import json
import re
import unittest
from pathlib import Path

from foundation import verify
from foundation.acceptance import run
from foundation.kit import catalog, gates, schema

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / "skills/mirasa-apartment-reconstruction"
TEXT = (SKILL / "SKILL.md").read_text()


class SkillTest(unittest.TestCase):
    def test_front_matter(self):
        head = re.match(r"---\n(.*?)\n---\n", TEXT, re.S)
        fields = dict(line.split(": ", 1) for line in head[1].splitlines())
        self.assertEqual({"name", "description"}, set(fields))
        self.assertEqual(SKILL.name, fields["name"])
        self.assertRegex(fields["name"], r"^[a-z0-9-]{1,64}$")
        self.assertLessEqual(len(fields["description"]), 1024)
        self.assertLess(len(TEXT.splitlines()), 500)

    def test_rules_phases_modes_and_stops(self):
        rules = TEXT.split("## Hard rules")[1].split("\n## ")[0]
        self.assertEqual([str(n) for n in range(1, 7)], re.findall(r"^(\d)\. \*\*", rules, re.M))
        self.assertEqual(list("12345"), re.findall(r"^## Phase (\d)", TEXT, re.M))
        for title in ("## Choose a mode", "## Stop and ask"):
            self.assertIn(title, TEXT)
        for mode in ("New unit", "Replay", "Correction"):
            self.assertIn(f"| {mode} |", TEXT)

    def test_it_names_no_model(self):
        for path in SKILL.rglob("*"):
            if path.is_file():
                self.assertIsNone(re.search(r"\b(astra|gpt|claude|opus|gemini|codex)\b", path.read_text(), re.I), path)

    def test_every_file_and_link_exists(self):
        for path in SKILL.rglob("*.md"):
            for link in re.findall(r"\]\(([^)#]+)\)", path.read_text()):
                self.assertTrue((path.parent / link).is_file(), (path.name, link))
            for name in re.findall(r"\b(?:foundation|pipeline|ops|skills|docs)/[\w./-]+\.\w+", path.read_text()):
                self.assertTrue((ROOT / name).is_file(), (path.name, name))

    def test_every_command_exists(self):
        steps = {s.name for s in run.STEPS}
        for only in re.findall(r"--only ([\w,-]+)", TEXT):
            self.assertLessEqual(set(only.split(",")), steps)
        for script, flags in re.findall(r"python (foundation/[\w/]+\.py)([^`]*)`", TEXT):
            source = (ROOT / script).read_text()
            for flag in re.findall(r"--[a-z-]+", flags):
                self.assertIn(f'"{flag}"', source, script)


class PitfallsTest(unittest.TestCase):
    text = (SKILL / "references/pitfalls.md").read_text()

    def test_every_one_has_a_number_symptom_cause_and_check(self):
        entries = re.split(r"^### ", self.text, flags=re.M)[1:]
        self.assertEqual(list(range(1, len(entries) + 1)), sorted(int(e.split(".")[0]) for e in entries))
        for entry in entries:
            for part in ("Symptom", "Cause", "Check"):
                self.assertEqual(1, entry.count(f"- **{part}:** "), entry.splitlines()[0])

    def test_checks_are_real(self):
        named = set(re.findall(r"\b([BHSLGPWC]\d{1,2})\b", self.text + TEXT))
        self.assertLessEqual(named, set(verify.EVERY))
        self.assertLessEqual(set(re.findall(r"step `(\w+)`", self.text)), {s.name for s in run.STEPS})

    def test_the_gates_are_those_of_the_plan(self):
        plan = (ROOT / "docs/TURNKEY_ENGINE_PLAN.md").read_text()
        section = plan.split("## 3. Quality gate")[1].split("\n## 4.")[0]
        self.assertEqual(set(re.findall(r"^\| ([A-Z]\d+) \|", section, re.M)), set(verify.EVERY) - {"C1"})


class SchemaTest(unittest.TestCase):
    text = (SKILL / "references/schema.md").read_text()

    def test_examples_are_valid(self):
        unit = schema.unit_schema()
        whole = dict(palette=schema.palette_schema(), exterior=schema.exterior_schema(), photos=schema.photos_schema())
        examples = re.findall(r"```json (\S+)\n(.*?)```", self.text, re.S)
        self.assertGreaterEqual(len(examples), 10)
        for name, body in examples:
            wanted = whole.get(name)
            if wanted is None:
                wanted = unit
                for part in name.split("."):
                    wanted = wanted["properties"][part]
            with self.subTest(name):
                schema.check(json.loads(body), wanted)

    def test_every_field_is_explained(self):
        """Fields of the pano description are explained beside its code."""
        told = set(re.findall(r"`\"?([\w.]+)\"?`", self.text)) | set(re.findall(r'"(\w+)":', self.text))

        def fields(spec):
            for key, value in spec.get("properties", {}).items():
                yield key
                if key not in ("params", "finishes", "landing", "far", "ground", "wings", "sources"):
                    yield from fields(value)
            for option in spec.get("anyOf", []):
                yield from fields(option)
            for inner in ("items", "additionalProperties"):
                if isinstance(spec.get(inner), dict):
                    yield from fields(spec[inner])

        unit = schema.unit_schema()
        # Each archetype's own parameters are in the generated catalog.
        own = {name for item in schema.ARCHETYPES.values() for name in item.params}
        asked = set(fields(unit)) | set(fields(schema.palette_schema())) | set(fields(schema.photos_schema()))
        asked |= {k for option in schema.exterior_schema()["anyOf"] for k in option["properties"]}
        self.assertEqual(set(), asked - own - told)


class CatalogAndTemplates(unittest.TestCase):
    def test_catalog_cannot_drift(self):
        self.assertEqual(SKILL / "references/kit-catalog.md", catalog.PATH)
        self.assertEqual(catalog.render(), catalog.PATH.read_text())

    def test_templates_and_request(self):
        names = {p.name for p in (SKILL / "templates/unit").iterdir()}
        self.assertEqual({"blueprint.json", "palette.json", "exterior.json", "photos.json"}, names)
        request = (SKILL / "references/owner-request.vi.md").read_text()
        halves = request.split("**English**")
        for half in halves:
            self.assertEqual(list("1234567"), re.findall(r"^(\d)\. ", half, re.M))
        report = (SKILL / "templates/report.md").read_text()
        for word in ("assumed", "Pending", "iPhone", "Android", "Poster", "SHA-256"):
            self.assertIn(word.lower(), report.lower())

    def test_the_skill_names_no_listing(self):
        self.assertEqual([], [t for t in gates.lint() if t.startswith("skills/")])


if __name__ == "__main__":
    unittest.main()
