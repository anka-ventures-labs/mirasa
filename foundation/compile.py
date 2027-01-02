"""Compile a unit directory into a Godot project and its verification files.

    python foundation/compile.py --unit units/<id> --out <build> [--draft | --bake]
                                 [--vertex-bake]

A unit is data only (see foundation/kit/schema.py). ``--bake`` computes the full light in
lightmap texels, ``--draft`` a coarse one in under a minute, and neither gives an unlit
geometry preview. ``--vertex-bake`` keeps the older light per vertex, only to compare with.
It can never pass the L gates of foundation/verify.py.

The build holds MirasaAAA/ (the project), web/ (public files), tex/ and light/ (sources
for foundation/export_web.py: full-size textures, lightmap pages per tier and the scene
with the Web tier's UV2) and, beside them, private review files: solids.json,
semantics.json, charts.json, plan-review.png and compile.json.

The view outside comes from the unit's exterior.json. A photographed one needs ``--media``
or an already reviewed atlas (``--exterior-pixels``). Without a valid privacy review the
build shows an illustration and says so.
"""

import argparse
import json
import math
import resource
import shutil
import sys
import time
import unicodedata
from itertools import product
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from foundation import kit  # noqa: E402
from foundation.assets import fetch  # noqa: E402
from foundation.audio import synth  # noqa: E402
from foundation.exterior import build as outside  # noqa: E402
from foundation.exterior import pano  # noqa: E402
from foundation.habitat import pack  # noqa: E402
from foundation.atum.interior import batch  # noqa: E402
from foundation.kit import blueprint  # noqa: E402
from foundation.atum.interior.assemble import assemble  # noqa: E402
from foundation.kit.scene import Scene, digest  # noqa: E402
from foundation.materials import palette as colours  # noqa: E402
from foundation.materials import surface  # noqa: E402
from foundation.nav import lattice, loose, surfaces  # noqa: E402
from pipeline.blueprint import render_blueprint_png, to_v1  # noqa: E402

HERE = Path(__file__).resolve().parent
PROJECT = "MirasaAAA"
SCENE = "unit.glb"
SKIES = [
    "kloofendal_overcast_puresky",
    "kloofendal_48d_partly_cloudy_puresky",
    "belfast_sunset_puresky",
]
RUNTIME = [
    "godot/tour.gd",
    "godot/host_web.gd",
    "godot/unit_frame.gd",
    "godot/feel_hooks.gd",
    "godot/measure.gd",
    "godot/audio.gd",
    "atum/camera/cutaway.gd",
    "atum/display/ladder.gd",
    "atum/display/panel.gd",
    "godot/surface.gdshader",
    "godot/pano.gdshader",
    "godot/sky.gdshader",
    "exterior/flank.gdshader",
    "atum/outlook_view/outlook.gd",
    "atum/outlook_view/outlook_far.gdshader",
    "atum/outlook_view/outlook_ground.gdshader",
    "atum/outlook_view/outlook_haze.gdshader",
    "atum/outlook_view/outlook_near.gdshader",
    "atum/outlook_view/outlook_near.gdshaderinc",
    "godot/mirror.gdshader",
    "godot/glazing.gdshader",
    "godot/splat.gd",
    "godot/main.tscn",
    "godot/project.godot",
    "atum/roomlight_view/roomlight.gdshaderinc",
    "atum/roomlight_view/boxes.gdshaderinc",
    "atum/handling/handling.gd",
    "atum/underfoot.gd",
    "atum/walking/stride.gd",
    "atum/walking/ground.gd",
    "atum/walking/surface.gd",
    "atum/walking/wayfinder.gd",
    "atum/walking/walker.gd",
    "atum/measuring/surfaces.gd",
    "atum/measuring/tape.gd",
    "atum/measuring/fit.gd",
    "atum/measuring/marks.gd",
    "atum/handling/cloth.gdshaderinc",
    "atum/handling/drape.gdshader",
    "atum/handling/sheer.gdshader",
    "habitat/habitat.gd",
    "habitat/check.gd",
]
DRAFT_RAYS = 16


def placed(name):
    """Where a file of RUNTIME lies in the project. Atum World's walking finds ../underfoot.gd from its own folder."""
    path = Path(name)
    return Path("walking", path.name) if path.parent.name == "walking" else Path(path.name)


# ---------- frame ----------


# What a 68 degree camera shows to each side at 16:9 (50 degrees), a little inside the edge.
SEEN = math.radians(48)


def free_view(room, colliders, furniture=()):
    """A standing view of a room for a unit that lists none, toward most of its furniture."""
    (a, c), (b, d) = room["min"], room["max"]
    steps = [i / 20 for i in range(1, 20)]
    spots = [(a + (b - a) * u, c + (d - c) * v) for u in steps for v in steps]
    middle = (a + b) / 2, (c + d) / 2
    for x, z in sorted(spots, key=lambda p: (p[0] - middle[0]) ** 2 + (p[1] - middle[1]) ** 2):
        if all(
            abs(x - o["at"][0]) >= o["size"][0] / 2 + 0.19
            or abs(z - o["at"][2]) >= o["size"][2] / 2 + 0.19
            for o in colliders
        ):
            # Look at the wall or corner with the most furniture around it, else the farther.
            inside = [
                math.atan2(px - x, pz - z)
                for px, pz in furniture
                if a <= px <= b and c <= pz <= d
            ]

            def worth(end):
                way = math.atan2(end[0] - x, end[1] - z)
                seen = [abs(math.remainder(way - f, math.tau)) < SEEN for f in inside]
                return sum(seen), math.hypot(end[0] - x, end[1] - z)

            tx, tz = max([(x, c), (x, d), (a, z), (b, z), *product((a, b), (c, d))], key=worth)
            return [x, room["floor_y"] + 1.57, z], [tx, room["floor_y"] + 1.3, tz]
    return None


def views(unit, rects, colliders):
    """The unit's own views, or one for each room, as tuples and bilingual labels."""
    given = unit.get("tour", {}).get("views", [])
    if given:
        return (
            [[v["id"], v["eye"], v["target"], v["fov"]] for v in given],
            {v["id"]: v["label"] for v in given},
        )
    names = {r["id"]: r["name"] for r in unit["rooms"]}
    found, labels = [], {}
    size = lambda r: (r["max"][0] - r["min"][0]) * (r["max"][1] - r["min"][1])  # noqa: E731
    for rect in sorted(rects, key=size, reverse=True):
        if rect["id"] in labels:
            continue
        spot = free_view(rect, colliders, [f["pos"] for f in unit.get("fixtures", [])])
        if spot:
            found.append([rect["id"], *spot, 68])
            labels[rect["id"]] = names[rect["id"]]
    if not found:
        raise blueprint.UnitError("No unobstructed camera position")
    return found, labels


def footstep(room, rect, classes):
    """The surface a step sounds like: given, open air, or the floor's own material."""
    given = room.get("audio", {}).get("floor")
    if given:
        return given
    if not room["indoors"]:
        return "balcony"
    kind = classes[rect["floor"]].get("floor")
    return kind if kind in ("wood", "tile", "carpet") else "tile"


def project_frame(s, unit, rects):
    """Fill the public frame. Address, floor, evidence and media names stay out of it."""
    rooms = {r["id"]: r for r in unit["rooms"]}
    spec = s.spec
    listed, labels = views(unit, rects, spec["colliders"])
    tour, evidence = unit.get("tour", {}), unit["evidence"]
    spec.update(
        schema=kit.FRAME_SCHEMA,
        title=unit["unit"]["title"]["vi"],
        titles=unit["unit"]["title"],
        site=dict(id=unit["unit"]["id"], title=unit["unit"]["title"]["vi"]),
        scene=SCENE,
        skies=[f"sky{i}.bin" for i in range(len(SKIES))],
        views=listed,
        view_labels=labels,
        walks=tour.get("walks", []),
        splat=tour.get("splat"),
        start=tour.get("start", {}),
        sun=tour.get("sun", {}),
        look=tour.get("look", {}),
        plan=dict(
            status=evidence["plan"]["status"],
            dimensions=evidence.get("scale", {}).get("dimensions", "estimated"),
        ),
        groups=s.groups(),
        materials=s.finishes_used(),
        rooms=[
            dict(
                id=r["id"],
                name=rooms[r["id"]]["name"]["en"],
                names=rooms[r["id"]]["name"],
                kind=rooms[r["id"]]["kind"],
                min=r["min"],
                max=r["max"],
                floor_y=r["floor_y"],
                indoors=r["indoors"],
                audio=dict(floor=footstep(rooms[r["id"]], r, s.classes)),
            )
            for r in rects
        ],
        openings=[
            dict(
                {
                    k: op[k]
                    for k in ("id", "kind", "wall_axis", "wall_coord", "center", "width",
                              "from_room")  # fmt: skip
                },
                to_room=op.get("to_room", "exterior"),
                **({} if op.get("passage", True) else {"passage": False}),
            )
            for op in unit["openings"]
        ],
        fixtures=[
            dict(
                id=fx["id"],
                type=fx["type"],
                room=fx["room"],
                pos=fx["pos"],
                size=fx.get("size") or blueprint.nominal_size(fx),
                yaw=fx.get("yaw_deg", 0),
                loose=fx.get("loose", kit.get(fx["type"]).loose),
            )
            for fx in unit["fixtures"]
        ],
        props=[
            dict(
                id=item["id"],
                type=item["type"],
                **({"on": item["on"]} if "on" in item else {"room": item["room"]}),
                movable=item.get("movable", False),
                loose=kit.get(item["type"]).loose,
            )
            for item in unit.get("props", [])
        ],
    )
    # A low soffit can cover a whole room even after the door heads have been cut away.
    soffits = [q["height"] for room in unit["rooms"] for q in room.get("soffits", [])]
    if soffits:
        spec["plan"]["lowest_soffit"] = min(soffits)


# ---------- plans ----------


def plans(s, unit, root):
    """The cropped public plan, and a private one with every handed feature marked (H4)."""
    from PIL import Image

    sized = dict(
        unit,
        fixtures=[
            dict(f, size=f.get("size") or blueprint.nominal_size(f)) for f in unit["fixtures"]
        ],
    )
    bp = to_v1(sized)
    centres = s.feature_centres()
    marks = []
    for kind, item, name, side in blueprint.handed(unit):
        at = centres.get((item["id"], name))
        if at is None and kind == "opening":
            # Hinges and moving panels sit at an end of their opening.
            end = item["center"] + side * item["width"] / 2
            at = (item["wall_coord"], 0, end)
            at = at if item["wall_axis"] == "x" else at[::-1]
        if at is not None:
            marks.append((item["id"], name, float(at[0]), float(at[2])))
    labels = [(x, z, name) for _, name, x, z in marks]
    render_blueprint_png(bp, root / "plan-review.png", show_shelves=True, marks=labels)
    path = root / "web/blueprint.png"
    render_blueprint_png(bp, path, show_shelves=True)
    # Crop to the apartment for legibility on a phone, on the renderer's own metre grid.
    a, c = s.spec["bounds"]["min"]
    b, d = s.spec["bounds"]["max"]
    with Image.open(path) as im:
        scale = min((im.width - 140) / (b - a + 4.8), (im.height - 170) / (d - c + 5))
        cx, cz = im.width / 2, im.height / 2 + 10 + 1.1 * scale
        dx, dz = (b - a) * scale / 2, (d - c) * scale / 2
        pad = 42
        box = (cx - dx, cz - dz, cx + dx, cz + dz)
        crop = im.crop([round(v) + e for v, e in zip(box, (-pad, -pad, pad, pad))])
    crop.save(path)
    s.spec["mapInset"] = [pad / crop.width, pad / crop.height]
    return [[owner, name] for owner, name, _, _ in marks]


# ---------- photos ----------


def stage_photos(root, manifest, media):
    """Copy the listing's own JPEGs under content names and list them in both frames."""
    from PIL import Image

    path = root / "web/unit_frame.json"
    frame = json.loads(path.read_text())
    if manifest["site"] != frame["site"]["id"]:
        raise blueprint.UnitError("The photo manifest belongs to another listing")
    known = {v[0] for v in frame["views"]}
    sources = {
        unicodedata.normalize("NFC", p.name): p
        for p in Path(media).iterdir()
        if p.is_file() and not p.is_symlink()
    }
    listed, copies = [], []
    for item in manifest["photos"]:
        photo = sources.get(unicodedata.normalize("NFC", item["file"]))
        if photo is None or item["view"] not in known:
            raise blueprint.UnitError(f"Missing photo or unknown view: {item['file']}")
        with Image.open(photo) as image:
            if image.format != "JPEG":
                raise blueprint.UnitError(f"Expected an original JPEG: {item['file']}")
            image.verify()
        src = f"photos/{digest(photo)}.jpg"
        copies.append((photo, src))
        listed.append(
            dict(
                src=src, label=item["label"]["en"], label_vi=item["label"]["vi"],
                view=item["view"],
            )
        )  # fmt: skip
    (root / "web/photos").mkdir(exist_ok=True)
    for photo, src in copies:
        shutil.copyfile(photo, root / "web" / src)
    frame["photos"] = listed
    path.write_text(json.dumps(frame, indent=1, ensure_ascii=False))
    shutil.copyfile(path, root / PROJECT / "unit_frame.json")
    return len(listed)


# ---------- project ----------


def ours(root):
    """Refuse to build over a folder that something else made, so nothing is lost."""
    project = root / PROJECT
    if not project.is_dir() or not any(project.iterdir()):
        return
    if (root / "compile.json").is_file():
        return
    raise blueprint.UnitError(f"{project} was not made by this compiler. Choose another --out")


def textures(root, s, cache, maps, atlas):
    """Gather every full-size texture once and describe it in the frame."""
    folder = root / "tex"
    if folder.exists():
        shutil.rmtree(folder)
    folder.mkdir()
    known = {name: surface.facts(cache, name) for name in maps}
    for name, found in known.items():
        for tail in ("", *(["N"] if found["normal"] else []), *(["ORM"] if "rough" in found else [])):
            shutil.copyfile(cache / f"{name}{tail}.jpg", folder / f"{name}{tail}.jpg")
    (folder / "exterior.png").write_bytes(pano.png(atlas))
    count = 0
    if s.light or s.atlas:
        from foundation.materials import probes

        count = probes.render(s, cache, folder)
    area = s.covered()
    for name in known:
        known[name]["area"] = round(area.get(name, 0.0), 2)
    s.spec["maps"], s.spec["heroes"] = known, s.heroes()
    return count


def stage(root, skies, frame):
    """Everything the player loads, and nothing left over from an earlier build."""
    project = root / PROJECT
    keep = {".godot", "addons"}
    for old in project.iterdir() if project.is_dir() else ():
        # Godot writes .uid and .import files beside sources. They follow their source.
        if old.is_file() and old.name not in keep:
            old.unlink()
    if (project / "walking").exists():
        shutil.rmtree(project / "walking")
    project.mkdir(parents=True, exist_ok=True)
    for name in RUNTIME:
        (project / placed(name)).parent.mkdir(exist_ok=True)
        shutil.copyfile(HERE / name, project / placed(name))
    shutil.copyfile(root / "web" / SCENE, project / "unit.bin")
    shutil.copyfile(root / "web/unit_frame.json", project / "unit_frame.json")
    shutil.copyfile(root / "web" / surfaces.FILE, project / surfaces.FILE)
    synth.stage(project)
    for i, name in enumerate(SKIES):
        shutil.copyfile(skies[name], project / f"sky{i}.bin")
    if (project / "tex").exists():
        shutil.rmtree(project / "tex")
    made = surface.stage(root / "tex", project / "tex", frame["maps"], frame["heroes"])
    if "lightmap" in frame:
        made |= pack.stage(root / "light" / best(frame), project / "tex")
    return made


def walkable(root, frame=None, owners=None):
    """Add what walking, pointing and measuring need: surfaces.bin and two frame entries."""
    path = root / "web/unit_frame.json"
    if frame is None:
        frame = json.loads(path.read_text())
    made = surfaces.build(root, frame=frame, owners=owners, write_frame=False)
    frame["nav"] = lattice.lattice(frame)
    path.write_text(json.dumps(frame, indent=1, ensure_ascii=False))
    return dict(made, loose=len(frame["loose"]), cells=sum(frame["nav"]["mask"][1::2]))


def best(frame):
    """The tier of the native player. A draft has only one."""
    tiers = frame["lightmap"]["tiers"]
    return "native" if "native" in tiers else "web"


def lighten(root, s, cache, draft):
    """Bake the lightmaps and keep both tiers beside the build."""
    folder = root / "light"
    if folder.exists():
        shutil.rmtree(folder)
    if s.carrier != "atlas":
        (root / "charts.json").unlink(missing_ok=True)
        return None
    s.atlas, _ = s.lightmap(cache, draft)
    for tier in s.atlas.tiers:
        s.atlas.save(folder / tier, tier)
    s.spec["lightmap"] = s.atlas.public()
    # The scene for the Web packs differs in UV2 only.
    s.write(folder / "web" / SCENE, cache, "web")
    return dict(s.atlas.facts, density=s.atlas.plan)


def draw(unit, chosen, mode="preview", vertex=False):
    """Assemble a validated unit. Return the scene, its room rectangles and its maps."""
    merged, unset = colours.merge(chosen)
    finishes, classes, maps = colours.resolve(merged)
    s = Scene()
    s.paint(finishes, classes)
    if mode != "preview":
        s.spec["baked_daylight"] = True
        s.spec["_rays"] = DRAFT_RAYS if mode == "draft" else None
        s.carrier = "vertex" if vertex else "atlas"
    rects = assemble(s, unit)
    s.spec["bounds"] = {
        key: [fn(r[key][i] for r in rects) for i in range(2)]
        for key, fn in (("min", min), ("max", max))
    }
    return s, rects, dict(maps=maps, unset=unset)


def movable(unit):
    """Ids of everything a visitor may pick up or put out of sight."""
    kept = {f["id"] for f in unit["fixtures"] if f.get("loose", kit.get(f["type"]).loose)}
    return kept | {item["id"] for item in unit.get("props", [])}


def build(
    unit_dir, out, mode="preview", cache=None, media=None, offline=None, pixels=None, vertex=False
):
    """Compile one unit. Return its private build record."""
    clock = time.time()
    root = Path(out).resolve()
    unit, chosen, photos = blueprint.load(unit_dir)
    ours(root)
    web = root / "web"
    web.mkdir(parents=True, exist_ok=True)
    s, rects, paint = draw(unit, chosen, mode, vertex)
    owned = {item["id"] for item in [*unit["fixtures"], *unit.get("props", [])]}
    batch.split(s, rects, owned)
    loose.split(
        s,
        [dict(id=f["id"], loose=f.get("loose", kit.get(f["type"]).loose)) for f in unit["fixtures"]],
        unit.get("props", []),
    )
    if s.carrier == "atlas":
        s.settle(rects, movable(unit))
    atlas, view = outside.stage(s, unit, blueprint.exterior(unit_dir), media, pixels)
    draft = view.pop("draft", None)
    if draft is not None:
        # Private: what a reviewer has to look at. It enters no project and no export.
        (root / "exterior-unreviewed.png").write_bytes(pano.png(draft))

    # Only maps that something wears are made, and only their scans are needed.
    worn = {m for mats in s.parts.values() for m in mats}
    named = {s.materials[m][3] for m in worn} - {""}
    used = {name: paint["maps"][name] for name in sorted(named)}
    needed = sorted({a for spec in used.values() for a in surface.assets_of(spec)})
    files = fetch.ensure([*needed, *SKIES], offline=offline)
    cache = Path(cache) if cache else root / "pbr-cache"
    drawn = surface.render(used, cache, files.__getitem__)

    project_frame(s, unit, rects)
    marks = plans(s, unit, root)
    before = time.time()
    baked = lighten(root, s, cache, mode == "draft")
    digest_of_scene = s.write(web / SCENE, cache, "native" if baked and mode == "bake" else "web")
    spent = time.time() - before
    reflections = textures(root, s, cache, sorted(used), atlas)
    s.describe(web, digest_of_scene)
    pointing = walkable(root)
    if baked:
        (root / "charts.json").write_text(json.dumps(s.charts(digest_of_scene), separators=(",", ":")))
    record = dict(
        schema="mirasa.compile/1",
        unit=unit["unit"]["id"],
        mode=mode,
        kit=kit.VERSION,
        engine=kit.ENGINE,
        glb_sha256=digest_of_scene,
        data=blueprint.digests(unit_dir),
        exterior=view,
        probes=reflections,
        default_roles=paint["unset"],
        marks=marks,
        assumed=[
            f"{r.get('fixture') or r['opening']}.{r['feature']}"
            for r in unit["evidence"]["handedness"]
            if r["confidence"] == "assumed"
        ],
        maps_drawn=len(drawn),
        feel=pointing,
        light=dict(carrier=s.carrier, **(baked or {})),
    )
    stage(root, files, s.spec)
    record["cost"] = dict(
        light_seconds=round(spent, 1),
        seconds=round(time.time() - clock, 1),
        peak_mb=round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1e6 if sys.platform == "darwin" else 1e3)),
    )
    (root / "compile.json").write_text(json.dumps(record, indent=1) + "\n")
    if media:
        if photos is None:
            raise blueprint.UnitError("--media needs the unit's photos.json")
        record["photos"] = stage_photos(root, photos, media)
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--unit", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    light = parser.add_mutually_exclusive_group()
    light.add_argument("--draft", action="store_const", dest="mode", const="draft")
    light.add_argument("--bake", action="store_const", dest="mode", const="bake")
    parser.add_argument("--vertex-bake", action="store_true",
                        help="light per vertex, only to compare with the lightmaps")  # fmt: skip
    parser.add_argument("--cache", type=Path, help="texture map cache (default <out>/pbr-cache)")
    parser.add_argument("--media", type=Path, help="private folder with the listing's photos")
    parser.add_argument("--exterior-pixels", type=Path, metavar="PNG",
                        help="a sanitised view that was already reviewed, in place of --media")  # fmt: skip
    parser.add_argument("--offline", action="store_true", default=None,
                        help="never download a pinned asset")  # fmt: skip
    args = parser.parse_args()
    if args.vertex_bake and not args.mode:
        parser.error("--vertex-bake needs --draft or --bake")
    if args.mode == "bake":
        # Seconds here, or a quarter of an hour later in the full gate.
        from foundation.kit import gates

        found = gates.static(args.unit)["problems"]
        if found:
            raise ValueError("fix these before a bake: " + "; ".join(map(" ".join, found)))
    record = build(
        args.unit, args.out, args.mode or "preview", args.cache, args.media, args.offline,
        args.exterior_pixels, args.vertex_bake,
    )  # fmt: skip
    print("COMPILE_OK", json.dumps(record))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, RuntimeError) as problem:
        sys.exit(f"COMPILE_FAILED {problem}")
