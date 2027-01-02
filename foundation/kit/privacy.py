"""Gates on what the public may see: P1, P2, P3, P5 and P6. P4 is in budgets.py.

    P1  no picture carries a place, a time, a device or a second hidden picture
    P2  every gallery file is named by its digest and is exactly what photos.json asked for,
        with every area it hides blurred beyond recognition
    P3  the poster and the share image are cut from a real photo or a real video frame
    P5  no maker's name or mark in the scene or its labels
    P6  the engine's own splash and icons are off

A unit without photos has nothing for P1 to P3 to look at. That is said, never passed.
"""

import json
import re
import subprocess
from hashlib import sha256
from pathlib import Path

import numpy as np
from PIL import Image

from foundation.kit import gates, pack
from foundation.tools import poster

GATES = ["P1", "P2", "P3", "P5", "P6"]
ROOT = Path(__file__).resolve().parents[2]
INSPECT = ROOT / "ops/mirasa-ops/tools/check-delivery.mjs"
STOCK = ("index.png", "index.icon.png", "index.apple-touch-icon.png")
# docs/TURNKEY_ENGINE_PLAN.md 2.4, for each gallery photo.
PHOTO_BYTES, PHOTO_EDGE = 600_000, 2560
# How the engine stores the setting "false": eight bytes of a bool (type 1) with value 0.
OFF = bytes([8, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0])
NO_PHOTOS = "this unit has no owner photos"


def digest(path):
    return sha256(Path(path).read_bytes()).hexdigest()


def inspect(paths):
    """The same reader of JPEG segments that publishing uses."""
    if not paths:
        return []
    run = subprocess.run(["node", str(INSPECT), "--jpeg", *map(str, paths)], capture_output=True, text=True)
    if run.returncode:
        raise RuntimeError(f"The JPEG inspector failed: {run.stderr.strip()[-300:]}")
    return json.loads(run.stdout)


def dirty(paths):
    """What is wrong with these pictures, as one line each."""
    return [f"{Path(p['file']).name[:16]}: {'; '.join(p['findings']) or 'unreadable'}" for p in inspect(paths) if not p["clean"]]


def pixels(image, area):
    w, h = image.size
    x0, y0, x1, y1 = area
    return int(x0 * w), int(y0 * h), max(int(x0 * w) + 4, round(x1 * w)), max(int(y0 * h) + 4, round(y1 * h))


def smeared(image, area):
    """An area with nothing left but flat squares: four along its short side."""
    part = image.crop(pixels(image, area))
    cell = max(1, min(part.size) / 4)
    few = part.resize([max(1, round(n / cell)) for n in part.size], Image.Resampling.BOX)
    return few.resize(part.size, Image.Resampling.NEAREST)


def cover(image, area):
    image.paste(smeared(image, area), pixels(image, area)[:2])


def uncovered(image, areas):
    """The areas that still show more than their smear. A picture proves this by itself."""
    found = []
    for area in areas:
        now = np.asarray(image.crop(pixels(image, area)).convert("L"), "f4")
        left = np.abs(now - np.asarray(smeared(image, area).convert("L"), "f4"))
        if left.mean() > 4 or np.percentile(left, 99) > 24:
            found.append(area)
    return found


def p2(folder, build, frame, places, problems):
    wanted = json.loads((folder / "photos.json").read_text())["photos"] if (folder / "photos.json").is_file() else []
    listed = frame.get("photos", [])
    if [(p["label"]["en"], p["label"]["vi"], p["view"]) for p in wanted] != [
        (p["label"], p["label_vi"], p["view"]) for p in listed
    ]:
        problems.append(("P2", f"the build lists {len(listed)} photos, photos.json asks for {len(wanted)}"))
    for ask, item in zip(wanted, listed, strict=False):
        path = build / "web" / item["src"]
        if ask.get("hide") and path.is_file():
            with Image.open(path) as im:
                shown = uncovered(im.convert("RGB"), ask["hide"])
            if shown:
                problems.append(("P2", f"{path.name[:12]}… still shows {len(shown)} areas that photos.json hides"))
    names = {Path(p["src"]).name for p in listed}
    for place in places:
        held = {p.name: p for p in (place / "photos").glob("*")}
        if set(held) != names:
            problems.append(("P2", f"{place.relative_to(build)}/photos holds other files than the gallery"))
        for name, path in held.items():
            if name != f"{digest(path)}.jpg":
                problems.append(("P2", f"{path.relative_to(build)} is not named by its digest"))


def grey(image, size=48):
    a = np.asarray(image.convert("L").resize((size, size), Image.Resampling.BOX), "f8")
    return (a - a.mean()) / (a.std() + 1e-9)


def alike(a, b):
    """Correlation of two small grey pictures: 1 for the same picture."""
    return float((grey(a) * grey(b)).mean())


def p3(build, frame, problems, report):
    record = build / "poster.json"
    if not record.is_file():
        problems.append(("P3", "nothing says where the poster comes from: run foundation/tools/poster.py"))
        return
    kept = json.loads(record.read_text())
    source = build / kept["picture"]["file"]
    if kept.get("schema") != poster.SCHEMA or kept["kind"] not in ("photo", "video frame"):
        problems.append(("P3", "poster.json is not a poster record"))
        return
    if not source.is_file() or digest(source) != kept["picture"]["sha256"]:
        problems.append(("P3", "the picture that the poster was cut from is missing or changed"))
        return
    approved = {Path(p["src"]).stem for p in frame.get("photos", [])}
    if kept["kind"] == "photo":
        if kept["source"]["sha256"] != kept["picture"]["sha256"] or kept["source"]["sha256"] not in approved:
            problems.append(("P3", "the poster's photo is not in the approved gallery"))
    else:
        video = build / "poster-video.mp4"
        if not video.is_file() or video.is_symlink() or poster.digest(video) != kept["source"].get("sha256"):
            problems.append(("P3", "the poster video is missing or changed"))
            return
        try:
            decoded = poster.video_frame(video, kept["source"].get("seconds"))
        except (ValueError, OSError, subprocess.CalledProcessError):
            problems.append(("P3", "cannot reproduce the video frame at the recorded time"))
            return
        if sha256(decoded).hexdigest() != kept["picture"]["sha256"]:
            problems.append(("P3", "the picture is not the recorded video frame"))
            return
    again = poster.pictures(source, kept["centre"])
    for name, (data, box) in again.items():
        for place in (build, build / "delivery"):
            path = place / f"{name}.jpg"
            if place != build and not (place / "godot").is_dir():
                continue
            if not path.is_file():
                problems.append(("P3", f"{path.relative_to(build)} is missing"))
            elif path.read_bytes() != data or box != kept["outputs"][name]["crop"]:
                problems.append(("P3", f"{path.relative_to(build)} is not what {kept['encoder']} cuts from its source"))
    # A second opinion that does not trust the record: no render may look more like it.
    if not (build / "poster.jpg").is_file():
        return
    with Image.open(build / "poster.jpg") as im:
        shown = im.convert("RGB")
    with Image.open(source) as im:
        real = alike(im.convert("RGB").crop(again["poster"][1]), shown)
    renders = [*(build / "shots").glob("*.png"), *(build / "web-shots").glob("*.png")]
    nearest = (0.0, None)
    for path in renders:
        with Image.open(path) as im:
            score = alike(im, shown)
            if score > nearest[0]:
                nearest = (score, path.name)
    report["poster"] = dict(kind=kept["kind"], like_source=round(real, 3), like_nearest_render=round(nearest[0], 3))
    if real < 0.98 or nearest[0] > 0.95:
        problems.append(("P3", f"the poster looks like {nearest[1] or 'something else'}, not like its source"))


def p5(folder, build, frame, problems, glb_json=None):
    unit = json.loads((folder / "blueprint.json").read_text())
    for f in unit["fixtures"]:
        if f.get("params", {}).get("badge"):
            problems.append(("P5", f"{f['id']} asks for a maker's mark"))
    if glb_json is None:
        data = (build / "web/unit.glb").read_bytes()
        glb_json = data[20 : 20 + int.from_bytes(data[12:16], "little")].decode()
    # The address is the owner's to publish. Everything else must name no maker.
    said = json.dumps({k: v for k, v in frame.items() if k not in ("site", "title", "photos")}, ensure_ascii=False)
    for brand in gates.BRANDS.split():
        if re.search(rf"(?<![a-z0-9]){brand}(?![a-z0-9])", (glb_json + said).lower()):
            problems.append(("P5", f"the scene or its labels name {brand}"))


def p6(player, problems):
    shell = (player / "index.html").read_text()
    for name in (*STOCK, "status-splash"):
        # index.png is written beside the page by the exporter. The page must not ask for it.
        if re.search(rf"[\"'(/]{re.escape(name)}[\"')?]", shell):
            problems.append(("P6", f"{player.parent.name}/{player.name}: the page still uses {name}"))
    for name in (n for n in ("index.pck", "unit.mobile.pck", "unit.desktop.pck") if (player / n).is_file()):
        settings = pack.read(player / name, "project.binary")
        at = settings.find(b"application/boot_splash/show_image")
        value = settings[at + len(b"application/boot_splash/show_image") :]
        if at < 0 or not value.startswith(OFF):
            problems.append(("P6", f"{name}: the engine's splash is not switched off"))


def built(folder, build, frame, glb_json=None):
    """Every gate here that the build has material for."""
    folder, build = Path(folder), Path(build)
    problems, skipped, absent, report = [], {}, {}, {}
    photos = frame.get("photos", [])
    asked = (folder / "photos.json").is_file() and json.loads((folder / "photos.json").read_text())["photos"]
    places = [build / "web", *(p for p in (build / "godot", build / "delivery/godot") if p.is_dir())]
    public = [p / n for p in (build, build / "delivery") for n in ("poster.jpg", "og.jpg") if (p / n).is_file()]
    problems += [("P1", text) for text in dirty(public)]
    if not photos and any(any((p / "photos").glob("*")) for p in places):
        problems.append(("P2", "gallery files present without a gallery in the frame"))
    if asked or photos:
        files = [build / "web" / p["src"] for p in photos]
        gone = [p.name for p in files if not p.is_file()]
        if asked and not photos:
            skipped["P1"] = skipped["P2"] = "compile with --media to stage the gallery"
        elif gone:
            problems.append(("P1", f"{len(gone)} gallery files are missing"))
        else:
            problems += [("P1", text) for text in dirty(files)]
            p2(folder, build, frame, places, problems)
            for path in files:
                with Image.open(path) as im:
                    edge = max(im.size)
                if path.stat().st_size > PHOTO_BYTES or edge > PHOTO_EDGE:
                    problems.append(("G2", f"photo {path.name[:12]}… is {path.stat().st_size:,} bytes, {edge} px: "
                                     f"the budget is {PHOTO_BYTES:,} and {PHOTO_EDGE}"))  # fmt: skip
    else:
        absent["P2"] = NO_PHOTOS
        if not public:
            absent["P1"] = NO_PHOTOS
    if public or (build / "poster.json").is_file():
        p3(build, frame, problems, report)
    elif asked:
        skipped["P3"] = "needs foundation/tools/poster.py"
    else:
        absent["P3"] = f"{NO_PHOTOS}, and a render must never stand in for one"
    p5(folder, build, frame, problems, glb_json=glb_json)
    # The Mac app starts from the project itself, without a page to cover the engine.
    mac = build / "MirasaAAA/project.godot"
    if mac.is_file():
        section = ""
        splash = None
        for line in mac.read_text().splitlines():
            line = line.strip()
            if line.startswith("["):
                section = line
            key, _, value = line.partition("=")
            if section == "[application]" and key.strip() == "boot_splash/show_image":
                splash = value.strip()
        if splash != "false":
            problems.append(("P6", "MirasaAAA: the engine's splash is not switched off"))
    exports = [p for p in (build / "godot", build / "delivery/godot") if (p / "index.html").is_file()]
    for player in exports:
        p6(player, problems)
    if not exports:
        skipped["P6"] = "needs an export"
    return dict(problems=problems, skipped=skipped, absent=absent, report=report)
