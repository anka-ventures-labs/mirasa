"""Copy the shared engine's files from one commit of Atum World, or check that nobody edited them here.

    python foundation/atum/sync.py                          # check
    python foundation/atum/sync.py <clone of atum-world> <commit>

revision.json records the commit and a digest of every file. Fix a fault in Atum World first,
then copy the merged commit. A change made here fails the test and is lost with the next copy.

TAKES names what Mirasa uses, and nothing else comes along: what Atum World adds to a folder later
never reaches a visitor's download by itself. foundation/mesh/test_shared.py keeps the list whole and short.
"""

import json
import subprocess
import sys
import tempfile
from hashlib import sha256
from pathlib import Path

HERE = Path(__file__).resolve().parent
RECORD = HERE / "revision.json"
SOURCE = "https://github.com/anka-ventures-labs/atum-world"
CODE = {".py", ".gd", ".gdshader", ".gdshaderinc", ".js"}
# A Python package imports all of itself. Of every other folder only the named files are used.
ALL = ".py"
# folder there: (folder here, files). Code only: the README of a part is read there.
# The Godot files keep their places to each other, because they name each other by them (../underfoot.gd).
TAKES = {
    "tools/solids": ("solids", ALL),
    "tools/roomlight": ("roomlight", ALL),
    "tools/interior": ("interior", ALL),
    "tools/outlook": ("outlook", ALL),
    "tools/walking": ("walkgrid", ALL),
    "tools/measuring": ("pointing", ("__init__.py", "look.py", "surfaces.py")),
    "tools/play/web": ("web", ("pack-select.js", "renderer.js")),
    "addons/anka_world": (".", ("underfoot.gd",)),
    "addons/anka_world/camera": ("camera", ("cutaway.gd",)),
    "addons/anka_world/display": ("display", ("ladder.gd", "panel.gd")),
    "addons/anka_world/walking": ("walking", ("ground.gd", "stride.gd", "surface.gd", "walker.gd", "wayfinder.gd")),
    "addons/anka_world/handling": ("handling", ("cloth.gdshaderinc", "drape.gdshader", "handling.gd", "sheer.gdshader")),
    "addons/anka_world/measuring": ("measuring", ("fit.gd", "marks.gd", "surfaces.gd", "tape.gd")),
    "addons/anka_world/roomlight": ("roomlight_view", ("boxes.gdshaderinc", "roomlight.gdshaderinc")),
    "addons/anka_world/outlook": (
        "outlook_view",
        ("outlook.gd", "outlook_far.gdshader", "outlook_ground.gdshader", "outlook_haze.gdshader",
         "outlook_near.gdshader", "outlook_near.gdshaderinc"),
    ),
}  # fmt: skip


def git(clone, *args):
    return subprocess.run(["git", "-C", str(clone), *args], check=True, capture_output=True).stdout


def code(folder):
    """The shared files in one folder here. Beside the folders lies this script, which is Mirasa's own."""
    own = {"sync.py", "__init__.py"} if folder == HERE else set()
    return sorted(p for p in folder.glob("*") if p.suffix in CODE and p.name not in own)


def held():
    return {
        path.relative_to(HERE).as_posix(): sha256(path.read_bytes()).hexdigest()
        for folder in sorted({here for here, _ in TAKES.values()})
        for path in code((HERE / folder).resolve())
    }


def whole(clone, commit, names):
    """Atum World's own check, from that commit, that no file is taken without one it loads."""
    with tempfile.TemporaryDirectory() as folder:
        tree = subprocess.run(["git", "-C", str(clone), "archive", commit, "tools", "addons/anka_world"], check=True, capture_output=True)
        subprocess.run(["tar", "-x", "-C", folder], input=tree.stdout, check=True)
        said = subprocess.run([sys.executable, "tools/play/files.py", "--check-set", *names], cwd=folder, capture_output=True, text=True)
    if said.returncode:
        raise SystemExit(f"SYNC_FAILED {said.stdout}{said.stderr}")
    print(said.stdout.strip())


def copy(clone, commit):
    commit = git(clone, "rev-parse", "--verify", f"{commit}^{{commit}}").decode().strip()
    if not git(clone, "branch", "-r", "--contains", commit, "--list", "origin/main").strip():
        raise SystemExit(f"SYNC_FAILED {commit} is not merged into Atum World's main")
    found, taken = {}, []
    for there, (here, files) in TAKES.items():
        names = git(clone, "ls-tree", "--name-only", f"{commit}:{there}").decode().split()
        wanted = [n for n in names if Path(n).suffix == ALL] if files is ALL else files
        gone = sorted(set(wanted) - set(names))
        if gone:
            raise SystemExit(f"SYNC_FAILED {there} no longer holds {', '.join(gone)}")
        for name in wanted:
            found[HERE / here / name] = git(clone, "show", f"{commit}:{there}/{name}")
            taken.append(f"{there}/{name}")
    whole(clone, commit, taken)
    # Only now, when nothing is missing, does anything change here.
    for here, _ in TAKES.values():
        for old in code((HERE / here).resolve()):
            old.unlink()
    for path, data in found.items():
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(data)
    RECORD.write_text(json.dumps(dict(source=SOURCE, commit=commit, files=held()), indent=2) + "\n")
    return commit


def check():
    """What differs from the recorded commit."""
    want, have = json.loads(RECORD.read_text())["files"], held()
    return sorted(name for name in want.keys() | have.keys() if want.get(name) != have.get(name))


if __name__ == "__main__":
    if len(sys.argv) == 3:
        copy(*sys.argv[1:])
    elif len(sys.argv) != 1:
        raise SystemExit(__doc__)
    changed = check()
    if changed:
        raise SystemExit(f"SYNC_FAILED differs from the recorded commit: {', '.join(changed)}")
    print(f"SYNC_OK {json.loads(RECORD.read_text())['commit']}")
