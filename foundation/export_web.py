"""Export the same Godot scene with the single-thread WebGL2 template.

Each export holds three scene packs that differ only in their textures (see TIERS in
foundation/materials/surface.py), and Atum World's pack-select.js loads exactly one of them:

    index.pck          ordinary lossless images, for any WebGL2 browser
    unit.mobile.pck    ETC2 and EAC blocks
    unit.desktop.pck   S3TC and RGTC blocks

Each pack comes from its own clean project, so no import setting or cache is shared.

The standalone profile is one self-contained folder, BUILD/godot. It is the default
and the only profile that today's publication accepts.

The delivery profile is opt-in. It writes BUILD/delivery with a pre-compressed .br
sibling for every large file, the engine under engine/<id>, and a shell that loads
the engine from /engine/<id>/ and the scene pack from its own folder. See
session-logs/2026-12-22-t1ab-vessels-brotli.md.
"""

from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
import argparse
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import zipfile

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from foundation.habitat import pack as light  # noqa: E402
from foundation.kit import pack, privacy  # noqa: E402
from foundation.kit.budgets import MB, MEMORY, TRANSFER, page_packs  # noqa: E402
from foundation.materials import surface  # noqa: E402

ENGINE = {
    "index.js": "application/javascript",
    "index.wasm": "application/wasm",
    "index.audio.worklet.js": "application/javascript",
    "index.audio.position.worklet.js": "application/javascript",
}
STOCK = {"index.png", "index.icon.png", "index.apple-touch-icon.png"}
SCRIPTS = [
    "tour.gd",
    "host_web.gd",
    "handling.gd",
    "habitat.gd",
    "outlook.gd",
    "underfoot.gd",
    "walking/stride.gd",
    "walking/ground.gd",
    "walking/surface.gd",
    "walking/wayfinder.gd",
    "walking/walker.gd",
    "surfaces.gd",
    "tape.gd",
    "fit.gd",
    "marks.gd",
    "unit_frame.gd",
    "splat.gd",
    "feel_hooks.gd",
    "measure.gd",
    "sharp.gd",
    "audio.gd",
]
SHADERS = [
    "cloth.gdshaderinc",
    "drape.gdshader",
    "sheer.gdshader",
    "boxes.gdshaderinc",
    "roomlight.gdshaderinc",
    "surface.gdshader",
    "mirror.gdshader",
    "glazing.gdshader",
    "pano.gdshader",
    "sky.gdshader",
    "flank.gdshader",
    "outlook_far.gdshader",
    "outlook_ground.gdshader",
    "outlook_haze.gdshader",
    "outlook_near.gdshader",
    "outlook_near.gdshaderinc",
]
SKIES = ["sky0.bin", "sky1.bin", "sky2.bin"]
PACKS = {
    "index.pck": "portable",
    "unit.mobile.pck": "mobile",
    "unit.desktop.pck": "desktop",
}
FEEL = ["surfaces.bin", "audio.json", "audio_ogg.bin", "audio_wav.bin"]
DATA = ["unit_frame.json", "unit.bin", *FEEL, *SKIES]
SOURCES = [*SCRIPTS, *DATA, *SHADERS, "main.tscn"]
QUALITY, WINDOW = 11, 24

p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
p.add_argument("build", type=Path)
p.add_argument("template", type=Path)
p.add_argument(
    "--profile",
    choices=["standalone", "delivery", "both"],
    default="standalone",
    help="standalone writes BUILD/godot, delivery writes BUILD/delivery",
)
args = p.parse_args()
root = args.build.resolve()
template = args.template.resolve(strict=True)
src, dest, out = root / "MirasaAAA", root / "WebProject", root / "godot"


def digest(path):
    with open(path, "rb") as f:
        h = sha256()
        while block := f.read(1 << 20):
            h.update(block)
    return h.hexdigest()


def names(folder):
    """Every path below folder. Links are refused, since they can reach private files."""
    found = set()
    for path in folder.rglob("*"):
        if path.is_symlink():
            raise ValueError(f"Unexpected link: {path}")
        if path.is_file():
            found.add(path.relative_to(folder).as_posix())
    return found


def check(folder, ours):
    """Refuse a folder that holds a file this script would not have written."""
    if folder.is_symlink():
        raise ValueError(f"Unexpected link: {folder}")
    foreign = sorted(n for n in names(folder) if not ours(n))
    if foreign:
        raise ValueError(f"Move these files out of {folder} first: {foreign}")


def clear(folder, ours):
    """Remove an earlier export."""
    check(folder, ours)
    if folder.exists():
        shutil.rmtree(folder)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


PHOTO = re.compile(r"photos/[0-9a-f]{64}\.jpg")
FOLDER = {"index.html", "blueprint.png", *PACKS, *ENGINE}


def exported(name):
    return name in FOLDER | STOCK or bool(PHOTO.fullmatch(name))


def delivered(name):
    if name in ("engine_manifest.json", "web/unit_frame.json", "poster.jpg", "og.jpg", "tour-still.jpg"):
        return True
    top, _, rest = name.partition("/")
    if top == "engine":
        engine, _, rest = rest.partition("/")
        return bool(re.fullmatch("[0-9a-f]{64}", engine)) and (
            rest.removesuffix(".br") in ENGINE
        )
    return top == "godot" and (exported(rest) or rest.removesuffix(".br") in FOLDER)


def staged(name):
    return (
        name in SOURCES
        or name.removesuffix(".uid") in SOURCES
        or name in ("project.godot", "export_presets.cfg")
        or name.startswith((".godot/", "tex/"))
    )


# A fresh project each time: the preset packs every resource it finds, so a file left
# over from an earlier unit would be published inside index.pck.
if args.profile != "delivery":
    check(out, exported)
if args.profile != "standalone":
    check(root / "delivery", delivered)
frame = json.loads((src / "unit_frame.json").read_text())
# P1, here as well: an original with its place and time in it costs seconds, not an export.
unclean = privacy.dirty([root / "web" / photo["src"] for photo in frame.get("photos", [])])
if unclean:
    raise ValueError(f"Run mirasa-ops sanitize and compile again. Metadata in {unclean}")
# Godot gives a node without an id a random one, and the pack would differ every time.
scene, count = re.subn(
    r'(\[node name="Main" type="Node3D")\]',
    r"\1 unique_id=1]",
    (src / "main.tscn").read_text(),
)
if count != 1:
    raise ValueError("Unexpected main scene")
config = (src / "project.godot").read_text().split("[rendering]")[0]


def flag(value):
    return str(bool(value)).lower()


with zipfile.ZipFile(template) as _archive:
    TEMPLATE_ENGINE = {name: _archive.read(name.replace("index", "godot", 1)) for name in ENGINE}

_SKIES_SCALED = {}


def _stage_sky(name, limit):
    key = (name, limit)
    if key not in _SKIES_SCALED:
        with Image.open(src / name) as sky:
            if max(sky.size) > limit:
                sky.thumbnail((limit, limit), Image.Resampling.LANCZOS)
                buf = io.BytesIO()
                sky.save(buf, "WEBP", quality=90, method=6)
                _SKIES_SCALED[key] = buf.getvalue()
            else:
                _SKIES_SCALED[key] = None
    return _SKIES_SCALED[key]


def project(tier, softer=()):
    """A clean project for one pack. Return the names of its textures."""
    plan = surface.TIERS[tier]
    s3tc, etc2 = plan["vram"] == "s3tc", plan["vram"] == "etc2"
    clear(dest, staged)
    dest.mkdir()
    for name in SOURCES:
        (dest / name).parent.mkdir(exist_ok=True)
        shutil.copy(src / name, dest / name)
    (dest / "main.tscn").write_text(scene)
    for name in SKIES:
        data = _stage_sky(name, plan["sky"])
        if data is not None:
            (dest / name).write_bytes(data)
    heroes = list(frame["heroes"])
    while True:
        made = surface.stage(root / "tex", dest / "tex", frame["maps"], heroes, tier, softer)
        if "lightmap" in frame:
            # Every pack takes the Web tier: its own pages, and the scene whose UV2 fits them.
            made |= light.stage(root / "light/web", dest / "tex")
        # Plain pictures weigh most. Where they pass the ceiling, the fallback gives up its large maps first.
        if tier != "portable" or not heroes or surface.plain_mb(dest / "tex") + 2 < MEMORY[tier][1]:
            break
        print(f"{tier}: {heroes.pop()} keeps the ordinary size, or the textures would pass their ceiling")
    if "lightmap" in frame:
        shutil.copy(root / "light/web/unit.glb", dest / "unit.bin")
    (dest / "project.godot").write_text(
        config.replace("[application]", "[application]\nboot_splash/show_image=false").replace(
            "[display]", '[display]\nwindow/stretch/aspect="expand"'
        )
        + f"""

[input_devices]
pointing/emulate_mouse_from_touch=false

[rendering]
renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
renderer/rendering_method.web="gl_compatibility"
lights_and_shadows/directional_shadow/size=2048
textures/vram_compression/import_s3tc_bptc={flag(s3tc)}
textures/vram_compression/import_etc2_astc={flag(etc2)}
"""
    )
    # Keep binary tokens uncompressed so Brotli can compress across scripts.
    # The January 2027 comparison saved 56–70 KB per delivered pack vs mode 2, at 464 KB more decoded.
    (dest / "export_presets.cfg").write_text(f'''[preset.0]
name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter="*.bin,*.json"
exclude_filter=""
script_export_mode=1

[preset.0.options]
custom_template/release="{template}"
variant/extensions_support=false
variant/thread_support=false
vram_texture_compression/for_desktop={flag(s3tc)}
vram_texture_compression/for_mobile={flag(etc2)}
html/canvas_resize_policy=2
html/focus_canvas_on_start=true
progressive_web_app/enabled=false
''')
    return {f"tex/{name}" for name in made}


def export(tier, folder, softer=()):
    """Export one pack with its page and engine, and check everything Godot wrote."""
    textures = project(tier, softer)
    folder.mkdir()
    for cmd in [["--import"], ["--export-release", "Web", str(folder / "index.html")]]:
        subprocess.run(["godot", "--headless", "--path", str(dest), *cmd], check=True)
    made = names(folder)
    if made != {"index.html", "index.pck", *ENGINE} | STOCK:
        raise ValueError(f"Unexpected Godot Web export: {sorted(made)}")
    for name in ENGINE:
        if TEMPLATE_ENGINE[name] != (folder / name).read_bytes():
            raise ValueError(f"Engine file differs from the template: {name}")
    with pack.Pack(folder / "index.pck") as pck:
        contents = pck.names()
        if contents != set(SOURCES) | {"project.binary"} | textures:
            odd = contents ^ (set(SOURCES) | {"project.binary"} | textures)
            raise ValueError(f"Unexpected files in the {tier} pack: {sorted(odd)}")
        used = pck.memory()
    wrong = {n: t["format"] for n, t in used["textures"].items()
             if t["family"] not in ALLOWED[tier]}  # fmt: skip
    if wrong:
        raise ValueError(f"Unexpected texture formats in the {tier} pack: {wrong}")
    print(f"{tier}: {used['total'] / 1e6:.1f} MB of textures in graphics memory")
    return used["textures"]


def version(*cmd):
    return subprocess.run(cmd, check=True, capture_output=True, text=True).stdout


@lru_cache(None)
def brotli():
    """The version, which a standalone export never asks for."""
    return version("brotli", "--version").split()[-1]


WORKERS = min(4, os.cpu_count() or 2)


def _brotli_cache_dir():
    base = os.environ.get("XDG_CACHE_HOME") or "~/.cache"
    return Path(base).expanduser() / "mirasa/brotli"


def _decode_sha(path):
    with subprocess.Popen(["brotli", "-dc", path], stdout=subprocess.PIPE) as run:
        h = sha256()
        while block := run.stdout.read(1 << 20):
            h.update(block)
    return None if run.returncode else h.hexdigest()


def compress(path, raw_sha):
    """Write path.br and prove that it decodes to the same bytes. Nothing is compressed twice.

    ``known`` holds what this run has proven, and ``cached`` what earlier runs left, which is proven again."""
    packed = path.with_name(path.name + ".br")
    known = Path(work.name) / f"{raw_sha}.br"
    cache_dir = _brotli_cache_dir()
    cached = cache_dir / f"{raw_sha}-v{brotli()}-q{QUALITY}-w{WINDOW}.br"
    if known.is_file():
        shutil.copyfile(known, packed)
    elif cached.is_file() and _decode_sha(cached) == raw_sha:
        shutil.copyfile(cached, packed)
        shutil.copyfile(packed, known)
    else:
        subprocess.run(
            ["brotli", f"--quality={QUALITY}", f"--lgwin={WINDOW}", "--no-copy-stat", "-o", packed, path],
            check=True,
        )
        if _decode_sha(packed) != raw_sha:
            raise ValueError(f"Brotli round trip failed: {path.name}")
        shutil.copyfile(packed, known)
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            tmp = cache_dir / f".{raw_sha}.{os.getpid()}.{threading.get_ident()}.tmp"
            shutil.copyfile(packed, tmp)
            os.replace(tmp, cached)
        except OSError:
            pass
    # brotli leaves the file readable by its owner alone, which a web server is not.
    packed.chmod(0o644)
    return packed


def spared(tier, folder, textures, softer):
    """Add to ``softer`` what a pack has to give up to keep its transfer budget. False when it stays as it is."""
    over = (folder / "index.pck.br").stat().st_size - TRANSFER[tier][0] * MB
    spare = sorted((n for n, known in frame["maps"].items() if known["normal"] and n not in softer),
                   key=lambda n: (frame["maps"][n].get("area", 0), n))  # fmt: skip
    if over <= 0 or not spare:
        return False
    while over > 0 and spare:
        name = spare.pop(0)
        softer.append(name)
        # Three quarters of its texels go, and what is left compresses a little.
        over -= 0.6 * next(t["bytes"] for n, t in textures.items() if n.split(".")[0] == f"{name}N")
        print(f"{tier}: the relief of {name} keeps half its size, or the pack would pass its {TRANSFER[tier][0]} MB")
    return True


def fitted(folders):
    """Export the packs, tier to folder, so that each keeps its transfer budget.

    Relief compresses worst, about 1.3 MB for each large map. A home with many finishes gives up
    half the size of it, first where a finish covers least. What is still too large fails in G2."""
    softer = {tier: [] for tier in folders}
    left = list(folders)
    while left:
        textures = {tier: export(tier, folders[tier], softer[tier]) for tier in left}
        # Only a delivery carries Brotli files, and only they tell what a visit transfers.
        if args.profile == "standalone":
            return
        packs = [folders[tier] / "index.pck" for tier in left]
        with ThreadPoolExecutor(WORKERS) as pool:
            list(pool.map(lambda path: compress(path, digest(path)), packs))
        left = [tier for tier in left if spared(tier, folders[tier], textures[tier], softer[tier])]
        for tier in left:
            shutil.rmtree(folders[tier])


ALLOWED = {
    "portable": {None},
    "mobile": {None, "etc2"},
    "desktop": {None, "s3tc", "rgtc"},
}

work = tempfile.TemporaryDirectory(dir=root, prefix=".export-")
stage = Path(work.name) / "godot"
fitted({tier: stage if tier == "portable" else Path(work.name) / tier for tier in PACKS.values()})
(stage / "index.pck.br").unlink(missing_ok=True)
for name, tier in PACKS.items():
    if tier != "portable":
        (Path(work.name) / tier / "index.pck").rename(stage / name)
        shutil.rmtree(Path(work.name) / tier)
# The last project is a cache of what is now inside the packs.
clear(dest, staged)

# The Godot player owns its HUD independently of the legacy Three.js viewer.
web = Path(__file__).resolve().parents[1] / "web"
select = Path(__file__).resolve().parent / "atum/web/pack-select.js"
css = (web / "godot-hud.css").read_text()
controls = (web / "godot-hud.html").read_text()
path = stage / "index.html"
shell = path.read_text()
# Remove the stock artwork before parsing, including the browser tab icon.
photos = frame.get("photos", [])
status = frame["plan"]["status"]
if status not in ("verified", "estimated"):
    raise ValueError("The frame does not say how sure its floor plan is")
backdrop = ""
if photos and re.fullmatch(r"photos/[0-9a-f]{64}\.jpg", photos[0]["src"]):
    backdrop = f'<img id="tour-backdrop" alt="" src="{photos[0]["src"]}">'
loader = f"""
{backdrop}
<div class="tour-loading" role="status">
  <svg id="enfilade" viewBox="0 0 512 512" width="64" height="64" aria-hidden="true">
    <rect width="512" height="512" fill="#33211a"/>
    <path fill="#743923" d="M64 64H448V448H64Z"/>
    <path fill="#bd6b36" d="M160 128H416V448H160Z"/>
    <path fill="#fbe6b4" d="M256 192H384V544H160L256 448Z"/>
  </svg>
  <strong>Mirasa</strong>
  <div class="tour-progress"><span data-copy="opening"></span><span id="percent"></span></div>
  <div class="tour-track"><div id="tour-fill"></div></div>
  <small data-copy="{status}"></small>
</div>
<span id="tour-caption" data-copy="caption" hidden></span>
"""
shell, count = re.subn(r'<img id="status-splash"[^>]*>', loader, shell)
engine_script = '<script src="index.js"></script>'
if count != 1 or "statusOverlay.remove();" not in shell or engine_script not in shell:
    raise ValueError("Unexpected Godot Web shell")
shell = re.sub(r'<link [^>]*rel="(?:apple-touch-)?icon"[^>]*>', "", shell)
shell = shell.replace(
    "statusOverlay.remove();", "/* attachTour dismisses the curtain */"
)

shell = shell.replace(
    "</head>",
    f"""<link rel="icon" href="data:,"><style>{css}
#tour[hidden] {{display:none}}
</style></head>""",
)
shell = shell.replace(
    engine_script,
    f"""<div id="tour" hidden>{controls}</div>
<script>{(web / "godot-controls.js").read_text()}</script>
<script>{page_packs()}</script>
<script>{select.read_text()}</script>{engine_script}""",
)
found = re.findall(r"^const GODOT_CONFIG = (\{.*\});$", shell, re.M)
start = "const engine = new Engine(GODOT_CONFIG);"
failure = "function displayFailureNotice(err) {"
if len(found) != 1 or shell.count(start) != 1 or shell.count(failure) != 1:
    raise ValueError("Unexpected Godot Web shell")
settings = json.loads(found[0])
sizes = {n: (stage / n).stat().st_size for n in (*PACKS, "index.wasm")}
if settings["fileSizes"] != {n: sizes[n] for n in ("index.pck", "index.wasm")}:
    raise ValueError("Unexpected Godot loader settings")
settings |= {"mainPack": "index.pck", "fileSizes": sizes}
shell = shell.replace(found[0], canonical(settings))
shell = shell.replace(start, "GODOT_CONFIG.mainPack = atumPack.pick();\n" + start)
shell = shell.replace(failure, failure + "\n\t\tif (atumPack.failed()) return;")
path.write_text(shell)
shutil.copy(root / "web/blueprint.png", stage)
for photo in photos:
    original = root / "web" / photo["src"]
    if (
        original.resolve().parent != (root / "web/photos").resolve()
        or original.is_symlink()
    ):
        raise ValueError("Photo outside the listing gallery")
    if photo["src"] != f"photos/{digest(original)}.jpg":
        raise ValueError("Original photo digest mismatch")
    (stage / "photos").mkdir(exist_ok=True)
    shutil.copyfile(original, stage / photo["src"])


def facts(path, sha=None):
    return {"bytes": path.stat().st_size, "sha256": sha or digest(path)}


def deliver(folder):
    """The same export, with the engine on its own path and a .br beside each large file."""
    player = folder / "godot"
    shutil.copytree(stage, player, ignore=shutil.ignore_patterns(*STOCK))
    identities = {name: digest(player / name) for name in ENGINE}
    engine = sha256(canonical(identities).encode()).hexdigest()
    base = f"/engine/{engine}/index"

    page = (player / "index.html").read_text()
    found = re.findall(r"^const GODOT_CONFIG = (\{.*\});$", page, re.M)
    if len(found) != 1 or page.count(engine_script) != 1:
        raise ValueError("Unexpected Godot Web shell")
    settings = json.loads(found[0])
    if settings["executable"] != "index" or settings["fileSizes"] != sizes:
        raise ValueError("Unexpected Godot loader settings")
    settings["executable"] = base
    settings["fileSizes"] = {
        (base + ".wasm" if name == "index.wasm" else name): size
        for name, size in sizes.items()
    }
    page = page.replace(found[0], canonical(settings))
    page = page.replace(engine_script, f'<script src="{base}.js"></script>')
    (player / "index.html").write_text(page)

    raw_shas = identities | {n: digest(player / n) for n in ("index.html", *PACKS)}
    large = sorted(
        [(player / n, raw_shas[n]) for n in ("index.html", *PACKS, *ENGINE)],
        key=lambda item: -item[0].stat().st_size,
    )
    with ThreadPoolExecutor(WORKERS) as pool:
        list(pool.map(lambda item: compress(*item), large))

    shared = folder / "engine" / engine
    shared.mkdir(parents=True)
    br_facts = {}
    for name in ENGINE:
        for file in (name, name + ".br"):
            shutil.copyfile(player / file, shared / file)
        br_facts[name] = facts(player / (name + ".br"))
    manifest = {
        "schema": "mirasa.engine/1",
        "engine_id": engine,
        "godot_version": version("godot", "--version").strip(),
        "template_sha256": digest(template),
        "brotli": {
            "version": brotli(),
            "quality": QUALITY,
            "lgwin": WINDOW,
        },
        "files": {
            name: facts(player / name, identities[name])
            | {"content_type": kind, "br": br_facts[name]}
            for name, kind in ENGINE.items()
        },
    }
    (folder / "engine_manifest.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    )
    # What mirasa-ops reads beside the player.
    (folder / "web").mkdir()
    shutil.copyfile(src / "unit_frame.json", folder / "web/unit_frame.json")
    for name in ("poster.jpg", "og.jpg"):
        if (root / name).is_file() and not (root / name).is_symlink():
            shutil.copyfile(root / name, folder / name)
    for name in (*PACKS, *ENGINE):
        raw, small = (player / name).stat().st_size, (player / (name + ".br")).stat().st_size
        print(f"{name}: {raw} bytes, {small} with Brotli")


# Compose everything first, so a failure leaves the previous export in place.
ready = []
if args.profile != "standalone":
    deliver(Path(work.name) / "delivery")
    ready.append((Path(work.name) / "delivery", root / "delivery", delivered))
if args.profile != "delivery":
    ready.append((stage, out, exported))
for made, target, ours in ready:
    extra = sorted(n for n in names(made) if not ours(n))
    if extra:
        raise ValueError(f"Unexpected files in the export: {extra}")
for made, target, ours in ready:
    clear(target, ours)
    made.rename(target)
work.cleanup()
