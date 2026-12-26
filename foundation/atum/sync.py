"""Copy the shared engine's files from one commit of Atum World, or check that nobody edited them here.

    python foundation/atum/sync.py                          # check
    python foundation/atum/sync.py <clone of atum-world> <commit>

revision.json records the commit and a digest of every file. Fix a fault in Atum World first,
then copy the merged commit. A change made here fails the test and is lost with the next copy.
"""

import json
import subprocess
import sys
from hashlib import sha256
from pathlib import Path

HERE = Path(__file__).resolve().parent
RECORD = HERE / "revision.json"
SOURCE = "https://github.com/anka-ventures-labs/atum-world"
# folder there: folder here. Code only: the README of a part is read there.
TAKES = {
    "tools/solids": "solids",
    "tools/roomlight": "roomlight",
    "addons/anka_world/roomlight": "roomlight_view",
    "addons/anka_world/handling": "handling",
    "tools/walking": "walkgrid",
    "addons/anka_world/walking": "walking",
    "tools/measuring": "pointing",
    "addons/anka_world/measuring": "measuring",
    "tools/interior": "interior",
    "tools/outlook": "outlook",
    "addons/anka_world/outlook": "outlook_view",
}
CODE = {".py", ".gd", ".gdshader", ".gdshaderinc"}


def git(clone, *args):
    return subprocess.run(["git", "-C", str(clone), *args], check=True, capture_output=True).stdout


def code(folder):
    return sorted(p for p in folder.glob("*") if p.suffix in CODE)


def held():
    return {
        path.relative_to(HERE).as_posix(): sha256(path.read_bytes()).hexdigest()
        for folder in sorted(TAKES.values())
        for path in code(HERE / folder)
    }


def copy(clone, commit):
    commit = git(clone, "rev-parse", "--verify", f"{commit}^{{commit}}").decode().strip()
    if not git(clone, "branch", "-r", "--contains", commit, "--list", "origin/main").strip():
        raise SystemExit(f"SYNC_FAILED {commit} is not merged into Atum World's main")
    for there, here in TAKES.items():
        names = git(clone, "ls-tree", "--name-only", f"{commit}:{there}").decode().split()
        (HERE / here).mkdir(exist_ok=True)
        for old in code(HERE / here):
            old.unlink()
        for name in (n for n in names if Path(n).suffix in CODE):
            (HERE / here / name).write_bytes(git(clone, "show", f"{commit}:{there}/{name}"))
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
