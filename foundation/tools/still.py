"""Take the picture that invites into the tour, from inside the tour.

    python foundation/tools/still.py <build> [--view living_dining] [--out PICTURE.jpg]

Writes BUILD/delivery/tour-still.jpg, 1600x900. The player draws it with the renderer visitors
get in their browser, so the picture promises nothing the tour does not show. It is a render, and
the listing page says so. The poster stays a real photo (poster.py), and the two never mix.
Run it after verify.py, which refuses a file in the delivery that it does not know. `--view` takes
any view of the unit, with `_morning`, `_sunset` or `_night` after it for another time of day.
"""

import argparse
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

SIZE, QUALITY = (1600, 900), 86


def draw(build, view, folder):
    """One view at 1920x1080, as the browser's renderer shows it."""
    answer = subprocess.run(
        ["godot", "--path", str(build / "MirasaAAA"), "--rendering-method", "gl_compatibility",
         "--resolution", "1920x1080", "--", "--capture", str(folder), view],
        capture_output=True, text=True, timeout=300, check=False,
    )
    picture = Path(folder) / f"{view}.png"
    if answer.returncode or not picture.is_file():
        raise SystemExit(f"no picture of {view}: {answer.stderr.strip()[-400:] or 'is it a view of this unit?'}")
    return picture


def cut(picture, target):
    """The middle of a picture as a 16:9 JPEG without any metadata."""
    target = Path(target)
    if target.is_symlink():
        raise SystemExit(f"{target} is a link")
    with Image.open(picture) as image:
        image = image.convert("RGB")
    width = min(image.width, round(image.height * SIZE[0] / SIZE[1]))
    height = min(image.height, round(width * SIZE[1] / SIZE[0]))
    if width < 1280:
        raise SystemExit(f"{image.width}x{image.height} is too small for the page")
    left, top = (image.width - width) // 2, (image.height - height) // 2
    image = image.crop((left, top, left + width, top + height)).resize(SIZE, Image.LANCZOS)
    image.save(target, quality=QUALITY, optimize=True, progressive=True)
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("build", type=Path)
    parser.add_argument("--view", default="living_dining")
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as folder:
        made = cut(draw(args.build, args.view, folder), args.out or args.build / "delivery/tour-still.jpg")
    print(f"{made}: {made.stat().st_size} bytes")
