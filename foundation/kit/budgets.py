"""Gates on an export and its pictures: G1 to G3, W1, W7 and P4.

    G1  every pack's textures: real formats, mips, families and bytes once uploaded
    G2  what a first and a repeat visit transfer for each pack, from the Brotli files
    G3  triangles, scene size, draw calls, and no texture left inside the scene file
    W1  every pack started in a browser without errors (foundation/exterior/web_check.mjs)
    W7  every interior surface has its room's reflections, and the browser drew them
    P4  the photographed view outside is the one that a person reviewed, and nothing of the home itself
        walls up a window or the air over a rail

Sizes are decimal megabytes. A check that could not run is listed in ``skipped``. Every
budget is final: a build beyond one fails. Between the aim and the ceiling for textures in
graphics memory a build passes with a notice.
"""

import json
import os
import re
import subprocess
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path

import numpy as np
from PIL import Image

from foundation.exterior import build as outside
from foundation.exterior import pano
from foundation.atum.solids.check import cast
from foundation.kit import blueprint, pack
from foundation.atum.interior.registry import get

GATES = {"G": ["G1", "G2", "G3"], "W": ["W1", "W7"], "P": ["P4"]}
MB = 1_000_000
PACKS = {"index.pck": "portable", "unit.mobile.pck": "mobile", "unit.desktop.pck": "desktop"}
# Asset textures in graphics memory: aim and ceiling.
MEMORY = {"portable": (48, 64), "mobile": (48, 64), "desktop": (96, 128)}
FAMILIES = {"portable": set(), "mobile": {"etc2"}, "desktop": {"s3tc", "rgtc"}}
# Final transfer budgets: pack, and first visit without the gallery.
TRANSFER = {"portable": (16, 24), "mobile": (16, 24), "desktop": (24, 32)}
ENGINE = ("index.js", "index.wasm", "index.audio.worklet.js", "index.audio.position.worklet.js")
ENGINE_TRANSFER = 7.5
TRIANGLES = 450_000
SCENE_BYTES = 14
# The worst view of the last build before rooms were split drew 1910 on the same Mac.
DRAWS = 1500
# Share of a window or of the air over a rail that has to be free. Frames and sashes take the rest.
CLEAR = 0.4
MEDIA = {".jpg", ".jpeg", ".png", ".heic", ".webp", ".mp4", ".mov"}


def digest(path):
    return sha256(Path(path).read_bytes()).hexdigest()


def mips(width, height):
    return max(width, height).bit_length()


def page_packs():
    """What tells Atum World's pack-select.js the names of our packs. It has to stand in the page before it."""
    return f"window.atumWeb = {json.dumps({'packs': {tier: name for name, tier in PACKS.items()}})};"


def tested_formats(shell):
    """The formats that the page itself uploads and samples before it picks a pack, by the name of that pack."""
    told = re.search(r"window\.atumWeb = (\{.*\});", shell)
    at = json.loads(told[1])["packs"] if told else {}
    found = {}
    for name, file in at.items():
        if not FAMILIES.get(name):
            continue
        block = re.search(rf"\n    {name}: \{{(.*?)\n    \}},", shell, re.S)
        found[file] = set(re.findall(r"^        (\w+): \[0x", block[1], re.M)) if block else set()
    return found


def g1(player, report, problems):
    shell = (player / "index.html").read_text()
    tested = tested_formats(shell)
    packs = report["packs"] = {}
    kinds, scenes = [], set()
    for name, tier in PACKS.items():
        if not (player / name).is_file():
            problems.append(("G1", f"{name} is missing"))
            continue
        with pack.Pack(player / name) as pck:
            used = pck.memory()
            kinds.append({n for n in pck.names() if not n.startswith("tex/")})
            if "unit.bin" in pck.entries:
                scenes.add(sha256(pck.view("unit.bin")).hexdigest())
        aim, ceiling = MEMORY[tier]
        total = used["total"] / MB
        formats = {}
        for label, t in used["textures"].items():
            formats[t["format"]] = formats.get(t["format"], 0) + 1
            # Reflections and lightmaps hold numbers, not pictures.
            probe = label.startswith(("probe", "light", "tint"))
            if t["family"] and t["family"] not in FAMILIES[tier]:
                problems.append(("G1", f"{name}: {label} is {t['format']}"))
            if probe and (t["family"] or t["mips"] != 1 or not t["lossless"]):
                problems.append(("G1", f"{name}: {label} must be plain, lossless and without mips"))
            if not probe and t["mips"] != mips(t["width"], t["height"]):
                problems.append(("G1", f"{name}: {label} has {t['mips']} mips"))
            if not probe and not t["family"] and tier != "portable":
                problems.append(("G1", f"{name}: {label} was not compressed"))
            if tier == "portable" and not t["lossless"]:
                problems.append(("G1", f"{name}: {label} is not a lossless image"))
        blocks = {t["format"] for t in used["textures"].values() if t["family"]}
        if not blocks <= tested.get(name, set()):
            problems.append(("G1", f"{name}: the page does not test {sorted(blocks - tested.get(name, set()))}"))
        if total > ceiling:
            problems.append(("G1", f"{name}: {total:.1f} MB of textures, ceiling {ceiling}"))
        elif total > aim:
            report.setdefault("notices", []).append(f"G1 {name}: {total:.1f} MB of textures, aim {aim}")
        # The engine's own count takes three-channel pictures, the sky among them, at three bytes.
        wide = sum(t["vram"] for t in used["textures"].values() if t["format"] == "RGB8") + used["sky"]
        packs[name] = dict(textures_mb=round(total, 2), sky_mb=round(used["sky"] / MB, 2),
                           counted_mb=round(total - wide / 4 / MB, 2),
                           count=len(used["textures"]), formats=dict(sorted(formats.items())))  # fmt: skip
    if set(packs) == set(PACKS):
        # One scene and one set of code. Only textures may differ.
        if len(scenes) != 1 or kinds[0] != kinds[1] or kinds[0] != kinds[2]:
            problems.append(("G1", "the packs do not hold the same scene"))
    return scenes


def uploads(browser, report, problems):
    """A format that the engine had to expand would show as memory only one pack needs."""
    rest = {}
    for name in ("desktop", "mobile_pack", "portable_pack"):
        case = browser.get(name, {})
        if "stats" in case and case.get("file") in report["packs"]:
            used = case["stats"]["textures"] / MB
            report["packs"][case["file"]]["browser_mb"] = round(used, 2)
            rest[case["file"]] = used - report["packs"][case["file"]]["counted_mb"]
    for file, extra in rest.items():
        # What is left is render targets, shadows and the sky's radiance: the same for all.
        if extra - min(rest.values()) > 6:
            problems.append(("G1", f"{file}: {extra:.1f} MB beyond its textures, others {min(rest.values()):.1f}"))


def decoded(path):
    with subprocess.Popen(["brotli", "-dc", str(path)], stdout=subprocess.PIPE) as run:
        h = sha256()
        while block := run.stdout.read(1 << 20):
            h.update(block)
    return None if run.returncode else h.hexdigest()


def g2(player, report, problems):
    """Everything a visit asks for before the first frame, as the wire carries it."""
    shell = (player / "index.html").read_text()
    backdrop = re.search(r'<img id="tour-backdrop"[^>]*\ssrc="(photos/[0-9a-f]{64}\.jpg)"', shell)
    names = ("index.html", *PACKS, *ENGINE)
    for name in names:
        if not (player / f"{name}.br").is_file():
            problems.append(("G2", f"{name}.br is missing"))
            return

    def _check(name):
        small = player / f"{name}.br"
        return name, decoded(small) == digest(player / name), small.stat().st_size

    workers = min(4, os.cpu_count() or 2)
    with ThreadPoolExecutor(workers) as pool:
        checked = list(pool.map(_check, names))
    size = {}
    for name, ok, sz in checked:
        if not ok:
            problems.append(("G2", f"{name}.br does not decode to {name}"))
        size[name] = sz
    plain = ["blueprint.png", *([backdrop[1]] if backdrop else [])]
    engine = sum(size[n] for n in ENGINE)
    page = size["index.html"] + sum((player / n).stat().st_size for n in plain)
    if engine > ENGINE_TRANSFER * MB:
        problems.append(("G2", f"the engine transfers {engine / MB:.2f} MB, budget {ENGINE_TRANSFER}"))
    report["engine_transfer"] = engine
    for name, tier in PACKS.items():
        warm = size[name] + page
        cold = warm + engine
        raw = sum((player / n).stat().st_size for n in ("index.html", name, *ENGINE, *plain))
        report["packs"].setdefault(name, {}).update(
            raw=(player / name).stat().st_size, transfer=size[name], cold=cold, warm=warm, identity=raw
        )
        for what, got, budget in (("pack", size[name], TRANSFER[tier][0]), ("first visit", cold, TRANSFER[tier][1])):
            if got > budget * MB:
                problems.append(("G2", f"{name}: {what} transfers {got / MB:.2f} MB, budget {budget}"))


def g3(build, nodes, browser, report, problems, glb_info=None):
    if glb_info is None:
        data = (build / "web/unit.glb").read_bytes()
        doc, glb_size = json.loads(data[20 : 20 + int.from_bytes(data[12:16], "little")]), len(data)
    else:
        doc, glb_size = glb_info
    if doc.get("images") or doc.get("textures"):
        problems.append(("G3", "the scene file still holds textures"))
    count = sum(len(p["i"]) for prims in nodes.values() for p in prims.values())
    report["triangles"], report["scene_bytes"] = count, glb_size
    if count > TRIANGLES:
        problems.append(("G3", f"{count:,} triangles, limit {TRIANGLES:,}"))
    if glb_size > SCENE_BYTES * MB:
        problems.append(("G3", f"the scene is {glb_size / MB:.1f} MB, budget {SCENE_BYTES}"))
    views = [v for case in browser.values() for v in case.get("views", {}).items()]
    if views:
        name, worst = max(views, key=lambda v: v[1]["draws"])
        report["draws"] = dict(view=name, **worst)
        if worst["draws"] > DRAWS:
            problems.append(("G3", f"{worst['draws']} draw calls at {name}, limit {DRAWS}"))


def w7(build, frame, nodes, browser, report, problems):
    """Static: every lit interior batch names a box, and each box has a usable atlas."""
    if not frame.get("baked_daylight"):
        return "this build has no light"
    boxes = frame["probes"]
    named, daylit = {}, False
    for i, box in enumerate(boxes):
        if "atlas" not in box:
            problems.append(("W7", f"reflection box {i} has no picture"))
            continue
        named[box.get("group")] = box
        low = np.array(box["pos"]) - np.array(box["size"]) / 2
        high = np.array(box["pos"]) + np.array(box["size"]) / 2
        if not ((box["capture"] > low) & (box["capture"] < high)).all():
            problems.append(("W7", f"{box['atlas']} was seen from outside its box"))
        for n in (64, 128):
            path = build / "tex" / f"probe{n}" / f"{box['atlas']}.png"
            with Image.open(path) as im:
                a = np.asarray(im.convert("RGB"), "f4") / 255
            want = (2 * (n + 4 + n // 2 + 4), 6 * (n + 4))
            if a.shape[0] != want[0] or a.shape[1] < want[1]:
                problems.append(("W7", f"{path.name} at {n} is {a.shape[1]}x{a.shape[0]}"))
                continue
            shows = [
                float((a[k * want[0] // 2 :][: n + 4] ** 2 * box[f"scale{n}"][k]).mean()) for k in (0, 1)
            ]
            daylit = daylit or shows[0] > 1e-3
            # A bathroom without a window has no sky in it, but something must light it.
            if max(shows) < 1e-3:
                problems.append(("W7", f"{box['atlas']} at {n} is black"))
    if frame["daylight"] and not daylit:
        problems.append(("W7", "no room reflects any daylight"))
    static = {n for n in nodes if re.match(r"Apartment(_|$)", n)}
    for name in sorted(static):
        group = re.sub(r"\d+$", "", name)
        # A loose fixture's own batch mirrors the room it came from.
        if frame["groups"].get(group, {}).get("batch", group) not in {*named, *frame["open_air"]}:
            problems.append(("W7", f"{name} belongs to no reflection box"))
    report["reflection_boxes"] = len(boxes)
    full = {k: c for k, c in browser.items() if "views" in c}
    if not full:
        return "needs web_check.mjs"
    for name, case in full.items():
        if len(case.get("mirrors", [])) != len(frame["mirrors"]):
            dark = [m["owner"] for i, m in enumerate(frame["mirrors"]) if i not in case.get("mirrors", [])]
            problems.append(("W7", f"{name}: no listed view brings these mirrors to life: {', '.join(dark)}"))
        if set(case["stats"]["without"]) - set(frame["open_air"]) or len(case["stats"]["boxes"]) != len(boxes):
            problems.append(("W7", f"{name}: some surfaces drew without a reflection box"))
    return None


def png_chunks(data):
    at, found = 8, []
    while at < len(data):
        size = int.from_bytes(data[at : at + 4], "big")
        found.append(data[at + 4 : at + 8].decode("latin1"))
        at += 12 + size
    return found


def clear_share(unit, op, nodes, reach=(0.35, 1.2)):
    """Share of an opening that nothing solid of the home itself stands in, seen straight on."""
    p = get(op["kind"], "opening").fill(op.get("style"), {k: v for k, v in op.items() if k in get(op["kind"], "opening").params})
    top = unit["shell"]["ceiling_height"]
    low, high = (p["height"], top) if op["kind"] == "balcony_rail" else (p.get("sill", 0), p["height"])
    across = 0 if op["wall_axis"] == "x" else 2
    room = next(r for r in unit["rooms"] if r["id"] == op["from_room"])
    inside = np.mean([(np.array(r["min"]) + r["max"]) / 2 for r in room.get("rects", [room])], 0)[across // 2]
    out = 1.0 if op["wall_coord"] > inside else -1.0
    # Scattered rays, because safety wires are as regular as any grid.
    i = np.arange(400)
    a = (i * 0.7548776662 % 1 - 0.5) * 0.92 * op["width"] + op["center"]
    y = low + 0.12 + (i * 0.5698402910 % 1) * (high - low - 0.24)
    start, way = np.zeros((a.size, 3)), np.zeros((a.size, 3))
    start[:, across], start[:, 2 - across], start[:, 1] = op["wall_coord"] - out * reach[0], a.ravel(), y.ravel()
    way[:, across] = out
    box = np.array([start.min(0), start.max(0) + way[0] * sum(reach)])
    box = box.min(0) - 0.05, box.max(0) + 0.05
    near = []
    for name, prims in nodes.items():
        for finish, prim in prims.items() if name.startswith(("Apartment", "Part")) else ():
            if not finish.startswith("glass"):
                t = prim["p"][prim["i"]]
                near.append(t[((t.max(1) > box[0]) & (t.min(1) < box[1])).all(1)])
    near = np.concatenate(near) if near else np.zeros((0, 3, 3))
    if not len(near):
        return 1.0
    far, _, _ = cast(start, way, near.reshape(-1, 3), np.arange(near.size // 3).reshape(-1, 3))
    return float((far > sum(reach)).mean())


def walled_up(unit, nodes):
    """Openings that ought to show the world and show a wall of the home instead."""
    for op in unit["openings"]:
        if op["id"] in outside.looks_out(unit) and op["kind"] != "louver" and not op.get("frosted"):
            if (share := clear_share(unit, op, nodes)) < CLEAR:
                yield f"{op['id']}: something of the home itself fills this opening, {share:.0%} of it is clear"


def p4(folder, build, frame, nodes, report, problems):
    """The view outside is an illustration that says so, or exactly the reviewed picture."""
    view = frame["exterior"]
    data = (build / "tex/exterior.png").read_bytes()
    odd = set(png_chunks(data)) - {"IHDR", "IDAT", "IEND"}
    if odd:
        problems.append(("P4", f"the picture outside carries extra data: {sorted(odd)}"))
    spec = blueprint.exterior(folder)
    problems += [("P4", text) for text in walled_up(json.loads((Path(folder) / "blueprint.json").read_text()), nodes)]
    with Image.open(build / "tex/exterior.png") as im:
        rgba = np.asarray(im.convert("RGBA"))
    if view["mode"] != "pano":
        if not view["illustrative"] or not all(view["caption"].get(k) for k in ("vi", "en")):
            problems.append(("P4", "an illustrated view must say so in both languages"))
        # An unreviewed photograph falls back to a view that knows nothing of this home.
        drawn = outside.picture(spec if spec and spec["mode"] == view["mode"] else None)
        if not np.array_equal(rgba, drawn):
            problems.append(("P4", "an illustrated view must show exactly what its own numbers draw, or the generic atlas"))
        report["exterior"] = view["mode"]
    elif why := outside.cleared(spec, rgba) if spec else "the unit describes no view outside":
        problems.append(("P4", why))
    else:
        # A window without its own picture shows blank sky. Somebody must have decided that.
        said = {item["opening"] for item in spec.get("illustrated", [])}
        blank = sorted(k for k, v in view["openings"].items() if v != "pano" and k not in said)
        if blank:
            problems.append(("P4", f"these openings show no photographed view: {', '.join(blank)}. "
                             "Add a side to exterior.json, or list them under illustrated with the reason"))
        report["exterior"] = dict(mode="pano", reviewed_by=spec["review"]["reviewed_by"],
                                  reviewed_at=spec["review"]["reviewed_at"],
                                  pixels_sha256=pano.pixel_digest(rgba))  # fmt: skip
    # Originals and unreviewed drafts are private. No public folder may hold one.
    # The gallery is the owner's own choice in photos.json. It is not masked, so say when it
    # shows what the view outside hides.
    gallery = {Path(p["src"]).name for p in frame.get("photos", [])}
    plain = lambda t: unicodedata.normalize("NFC", t)  # noqa: E731
    # One picture lists its photos under sources. Side views each name their own footage.
    sides = (spec or {}).get("sides", [])
    sources = [*(spec or {}).get("sources", {}).values(), *(side["source"] for side in sides if "source" in side)]
    private = {plain(v["file"]) for v in sources}, {v["sha256"] for v in sources}
    for place in ("web", "godot", "delivery", "MirasaAAA"):
        for path in (build / place).rglob("*") if (build / place).is_dir() else ():
            if not path.is_file():
                continue
            media = path.suffix.lower() in MEDIA
            if path.parent.name == "photos" and path.name in gallery:
                if digest(path) in private[1] and path.name not in report.setdefault("gallery", []):
                    report["gallery"].append(path.name)
                    report["notices"].append(
                        f"P4 the gallery publishes {path.name[:12]}…, an unmasked source of the view outside"
                    )
                continue
            if (
                plain(path.name) in private[0]
                or path.name.startswith(("exterior-unreviewed", "review-"))
                or (media and digest(path) in private[1])
            ):
                problems.append(("P4", f"{path.relative_to(build)} must not be there"))


def built(folder, build, nodes, frame=None, glb_info=None):
    """Run every gate that this build has material for."""
    build = Path(build)
    problems, skipped = [], {}
    report = dict(packs={}, notices=[])
    if frame is None:
        frame = json.loads((build / "web/unit_frame.json").read_text())
    player = build / "godot"
    wire = build / "delivery/godot"
    browser = {}
    record = build / "web-check.json"
    ready = (player / "index.pck").is_file()
    if ready:
        held = g1(player, report, problems)
        checked = build / "light/web/unit.glb"
        if checked.is_file() and report["packs"]:
            if held != {digest(checked)}:
                problems.append(("G1", "the packs hold another scene than the one that was checked"))
    else:
        skipped["G1"] = "needs an export"
    pack_digests = {}
    if (wire / "index.pck").is_file():
        g2(wire, report, problems)
        if ready:
            pack_digests = {n: digest(player / n) for n in PACKS if (player / n).is_file()}
            if any(digest(wire / n) != pack_digests[n] for n in pack_digests):
                problems.append(("G2", "the delivery export holds other packs than the standalone one"))
    else:
        skipped["G2"] = "needs a delivery export"
    if record.is_file() and ready:
        kept = json.loads(record.read_text())
        current = pack_digests or {n: digest(player / n) for n in PACKS if (player / n).is_file()}
        if kept["packs"] == current:
            browser = kept["cases"]
        else:
            problems.append(("W1", "web-check.json is about another export"))
    for name, case in browser.items():
        problems += [("W1", f"{name}: {text}") for text in case["problems"]]
    uploads(browser, report, problems)
    if not browser:
        skipped["W1"] = "needs web_check.mjs"
    g3(build, nodes, browser, report, problems, glb_info=glb_info)
    reason = w7(build, frame, nodes, browser, report, problems)
    if reason:
        skipped["W7"] = reason
    p4(folder, build, frame, nodes, report, problems)
    return dict(problems=problems, skipped=skipped, report=report)
