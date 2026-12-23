"""Pinned source assets: verify, cache, mirror and fetch.

    python foundation/assets/fetch.py                     fill the cache
    python foundation/assets/fetch.py --from <folder>     fill it from local copies
    python foundation/assets/fetch.py --offline           prove that nothing is missing
    python foundation/assets/fetch.py --mirror <folder>   write a folder for another machine

Every file is addressed by the SHA-256 in manifest.json and checked on each use. The
cache is $MIRASA_ASSET_CACHE, or ~/.cache/mirasa/assets. A local folder comes from --from
or $MIRASA_ASSET_MIRROR. Only a file that neither of them has is downloaded, and
$MIRASA_OFFLINE=1 forbids that. No other location is ever read.
"""

import argparse
import json
import os
import shutil
import sys
import tempfile
import urllib.request
from hashlib import sha256
from pathlib import Path

HERE = Path(__file__).resolve().parent
MANIFEST = json.loads((HERE / "manifest.json").read_text())["assets"]
GODOT = HERE.parent / "godot"


class MissingAsset(RuntimeError):
    pass


def digest(path):
    return sha256(Path(path).read_bytes()).hexdigest()


def cache_dir(cache=None):
    cache = cache or os.environ.get("MIRASA_ASSET_CACHE")
    if cache:
        return Path(cache)
    base = os.environ.get("XDG_CACHE_HOME") or "~/.cache"
    return Path(base).expanduser() / "mirasa/assets"


def store(data, item, target):
    if sha256(data).hexdigest() != item["sha256"]:
        raise MissingAsset(f"{item['file']} does not match its pinned digest")
    target.parent.mkdir(parents=True, exist_ok=True)
    # Move a finished file into place, so an interrupted run leaves nothing half written.
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as part:
        part.write(data)
    os.chmod(part.name, 0o644)
    os.replace(part.name, target)


def ensure(names=None, cache=None, source=None, offline=None):
    """Return {name: verified path} for the named assets, or for all of them."""
    cache = cache_dir(cache)
    source = source or os.environ.get("MIRASA_ASSET_MIRROR")
    if offline is None:
        offline = os.environ.get("MIRASA_OFFLINE") == "1"
    found = {}
    for name in MANIFEST if names is None else names:
        item = MANIFEST.get(name)
        if item is None:
            raise MissingAsset(f"{name} is not in foundation/assets/manifest.json")
        target = cache / item["sha256"]
        if not target.is_file() or digest(target) != item["sha256"]:
            # A mirror holds the original file names, or is a copy of another cache.
            local = [Path(source) / item[k] for k in ("file", "sha256")] if source else []
            local = [p for p in local if p.is_file()]
            if local:
                store(local[0].read_bytes(), item, target)
            elif offline:
                raise MissingAsset(
                    f"{name} is not cached in {cache} and downloads are off. Run "
                    "foundation/assets/fetch.py once online, or with --from <folder>."
                )
            else:
                if not item["url"].startswith("https://"):
                    raise MissingAsset(f"{name} has no https source")
                with urllib.request.urlopen(item["url"], timeout=60) as reply:
                    store(reply.read(), item, target)
        found[name] = target
    return found


def stride():
    """The vendored momentum module, after checking it against its lock."""
    lock = json.loads((GODOT / "stride.lock.json").read_text())
    path = GODOT / lock["file"]
    if digest(path) != lock["sha256"]:
        raise MissingAsset(f"{path.name} differs from stride.lock.json")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--from", dest="source", type=Path, metavar="FOLDER")
    parser.add_argument("--mirror", type=Path, metavar="FOLDER")
    parser.add_argument("--offline", action="store_true", default=None)
    args = parser.parse_args()
    stride()
    found = ensure(cache=args.cache, source=args.source, offline=args.offline)
    if args.mirror:
        args.mirror.mkdir(parents=True, exist_ok=True)
        for name, path in found.items():
            shutil.copyfile(path, args.mirror / MANIFEST[name]["file"])
    print(f"ASSETS_OK {len(found)} files and stride.gd in {cache_dir(args.cache)}")


if __name__ == "__main__":
    try:
        main()
    except (MissingAsset, OSError) as problem:
        sys.exit(f"ASSETS_FAILED {problem}")
