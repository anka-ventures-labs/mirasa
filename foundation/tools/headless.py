"""Build one home on a machine without a screen, such as a cloud session, and judge what can be judged there.

    python foundation/tools/headless.py units/<id> OUT [--media CLEAN --poster photo.jpg] [--draft]

It runs the commands of the skill one after the other: compile, poster, export, the acceptance steps that a software renderer can
do, and the gate. Takes some 45 minutes for a full build on four cores, 5 for a draft. Needs xvfb-run, Godot with its web export template,
`npm ci --prefix foundation`, and a Chromium: MIRASA_CHROME, or the one that a cloud session of Claude Code brings.

**It never says that a home passes.** L6, L7, W1 to W6 and W8 to W10 need a graphics card or a live site, and are listed as not judged.
"""

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CLOUD = Path("/opt/pw-browsers/chromium")
TEMPLATE = Path("~/.local/share/godot/export_templates/4.7.2.stable/web_nothreads_release.zip").expanduser()
DRAFT = "import,walk,actions"
FULL = "import,walk,actions,wire,packs,shots-compat,shots-metal"


def plan(unit, out, media=None, poster=None, draft=False, template=TEMPLATE):
    """The commands, in order, each without the interpreter."""
    pictures = ["--media", str(media)] if media else []
    steps = [["foundation/compile.py", "--unit", str(unit), "--out", str(out), "--draft" if draft else "--bake", *pictures]]
    if poster and not draft:
        steps.append(["foundation/tools/poster.py", str(out), "--photo", str(Path(media) / poster)])
    if not draft:
        steps.append(["foundation/export_web.py", str(out), str(template), "--profile", "both"])
    steps.append(["foundation/acceptance/run.py", str(out), "--only", DRAFT if draft else FULL])
    steps.append(["foundation/verify.py", "--unit", str(unit), "--build", str(out), "--no-run"])
    return steps


def verdict(text):
    """Gates by how they stand: passed, failed, not judged here, and those that do not concern this home."""
    found = dict(re.findall(r"^([BHSLGPWC]\d+) (pass|FAIL|not run|not applicable)", text, re.M))
    return {how: [g for g, h in found.items() if h == how] for how in ("pass", "FAIL", "not run", "not applicable")}


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("unit", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--media", type=Path, help="the cleaned photos")
    parser.add_argument("--poster", help="name of the photo for the poster")
    parser.add_argument("--draft", action="store_true")
    parser.add_argument("--template", type=Path, default=TEMPLATE)
    args = parser.parse_args()
    if args.poster and not args.media:
        parser.error("--poster is a photo in --media")
    env = dict(os.environ)
    env.setdefault("MIRASA_PATIENCE", "3")
    if CLOUD.exists():
        env.setdefault("MIRASA_CHROME", str(CLOUD))
    said = ""
    for step in plan(args.unit.resolve(), args.out.resolve(), args.media and args.media.resolve(), args.poster, args.draft, args.template):
        print("::", " ".join(step[:1]), flush=True)
        run = subprocess.run([sys.executable, *step], cwd=ROOT, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        said = run.stdout
        print("\n".join(line[:240] for line in said.splitlines() if re.search(r"_OK|FAIL|\b[A-Za-z]*[Ee]rror\b|: ok", line) and " case " not in line and "savepack" not in line), flush=True)
        # The gate and the steps before it may fail and still tell something. Without a build nothing can.
        if run.returncode and step[0].endswith(("compile.py", "export_web.py")):
            print("\n".join(said.splitlines()[-15:]))
            return 1
    stands = verdict(said)
    print(f"HEADLESS {len(stands['pass'])} pass, {len(stands['FAIL'])} fail ({' '.join(stands['FAIL'])}), "
          f"{len(stands['not run'])} not judged on this machine ({' '.join(stands['not run'])}), "
          f"{len(stands['not applicable'])} not applicable ({' '.join(stands['not applicable'])})")  # fmt: skip
    return 1 if stands["FAIL"] else 0


if __name__ == "__main__":
    sys.exit(main())
