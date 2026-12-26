"""The pictures of a home's finishes in each pack: their sizes, their formats and their import files.

The pictures themselves, wood, stone, cloth, paint and prints from recipes, are drawn by Atum World's
tools/interior (foundation/atum/interior/surface.py). ``render`` takes the pinned scans of foundation/assets.
"""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

from foundation.atum.interior.surface import (  # noqa: F401
    CONTROL,
    N,
    RECIPES,
    WORKERS,
    Canvas,
    assets_of,
    render,
)
from foundation.mesh import norm

# ---------- tiers ----------

# What each pack holds. ``vram`` is a block format family, or None for plain RGBA8.
# Sizes are the long edge of an ordinary map, of the few hero maps, and of a sky.
TIERS = {
    "portable": dict(size=256, hero=512, orm=False, vram=None, probe=64, sky=1024, exterior=1024),
    "mobile": dict(size=512, hero=1024, orm=True, vram="etc2", probe=64, sky=1024, exterior=2048),
    "desktop": dict(size=1024, hero=1024, orm=True, vram="s3tc", probe=128, sky=2048, exterior=2048),
}
# A channel whose spread stays under this many of 255 steps is a constant.
FLAT = 6


def facts(folder, name):
    """Which maps exist, and scalars that can stand in for the packed one."""
    found = dict(normal=(folder / f"{name}N.jpg").exists())
    packed = folder / f"{name}ORM.jpg"
    if packed.exists():
        with Image.open(packed) as im:
            a = np.asarray(im.convert("RGB"), "f4")
        low, high = np.percentile(a, [2, 98], axis=(0, 1))
        ao, rough, metal = (a.mean((0, 1), dtype="f8") / 255).round(4).tolist()
        found.update(ao=ao, rough=rough, metal=metal, flat=bool((high - low < FLAT).all()))
    return found


def shrink(source, target, size, kind="colour"):
    """Resample a map by area. Colours average in linear light, normals stay unit length."""
    with Image.open(source) as im:
        im = im if im.mode in ("RGB", "RGBA") else im.convert("RGB")
        scale = size / max(im.size)
        if scale >= 1:
            im.save(target)
            return
        w, h = (max(4, round(v * scale)) for v in im.size)
        a = np.asarray(im, "f4") / 255
    if kind == "colour":
        a[..., :3] = a[..., :3] ** 2.2
    bands = [
        np.asarray(Image.fromarray(a[..., k]).resize((w, h), Image.Resampling.BOX))
        for k in range(a.shape[-1])
    ]
    a = np.stack(bands, -1)
    if kind == "colour":
        a[..., :3] = a[..., :3] ** (1 / 2.2)
    elif kind == "normal":
        a = norm(a * 2 - 1) / 2 + 0.5
    Image.fromarray((np.clip(a, 0, 1) * 255 + 0.5).astype("u1")).save(target)


def recipe_file(kind, vram, mips=True):
    """Godot's import settings for one texture. Nothing is left to a default that may move.

    ``kind`` is colour, normal or data. High quality stays off, because it would pick ASTC
    or BPTC, and automatic 3D detection stays off, because it would change the format."""
    return f"""[remap]

importer="texture"
type="CompressedTexture2D"

[params]

compress/mode={2 if vram else 0}
compress/high_quality=false
compress/lossy_quality=0.7
compress/uastc_level=0
compress/rdo_quality_loss=0.0
compress/hdr_compression=0
compress/normal_map={1 if kind == "normal" else 2}
compress/channel_pack=0
mipmaps/generate={str(mips).lower()}
mipmaps/limit=-1
roughness/mode=1
roughness/src_normal=""
process/channel_remap/red=0
process/channel_remap/green=1
process/channel_remap/blue=2
process/channel_remap/alpha=3
process/fix_alpha_border=false
process/premult_alpha=false
process/normal_map_invert_y=false
process/hdr_as_srgb=false
process/hdr_clamp_exposure=false
process/size_limit=0
detect_3d/compress_to=0
"""


def kind_of(name):
    """How a staged texture's channels are used, from its file name."""
    stem = Path(name).stem
    if stem.startswith("probe"):
        return "probe"
    return "normal" if stem.endswith("N") else "data" if stem.endswith("ORM") else "colour"


def plain_mb(folder):
    """What uncompressed textures of a staged project take once uploaded."""
    total = 0
    for path in Path(folder).glob("*.png"):
        with Image.open(path) as im:
            w, h = im.size
        data = path.stem.startswith(("probe", "light", "tint"))
        total += w * h * 4 * (1 if data else 4 / 3)
    return total / 2**20


def stage(source, target, maps, heroes, tier=None, softer=()):
    """Write one project's textures with explicit import settings. Return what was made.

    ``source`` holds the full-size originals. Without a tier they are copied as they are,
    for the native player. The relief of the maps in ``softer`` keeps half its size."""
    plan = TIERS[tier] if tier else dict(size=1024, hero=1024, orm=True, vram=None, exterior=2048)
    target.mkdir(parents=True, exist_ok=True)
    jobs, made = [], {}

    def queue(path, size, vram, mips=True):
        kind = kind_of(path.name)
        out = target / (path.stem + (path.suffix if not tier else ".png"))
        jobs.append((path, out, size, kind, vram, mips))
        made[out.name] = dict(kind=kind, vram=vram)

    def put(job):
        path, out, size, kind, vram, mips = job
        if tier and kind != "probe":
            shrink(path, out, size, kind)
        else:
            out.write_bytes(path.read_bytes())
        (target / (out.name + ".import")).write_text(recipe_file(kind, vram, mips))

    for name, known in maps.items():
        size = plan["hero" if name in heroes else "size"]
        queue(source / f"{name}.jpg", size, plan["vram"])
        if known["normal"]:
            queue(source / f"{name}N.jpg", size // 2 if name in softer else size, plan["vram"])
        if "rough" in known and plan["orm"] and not known["flat"]:
            queue(source / f"{name}ORM.jpg", size, plan["vram"])
    if (source / "exterior.png").exists():
        queue(source / "exterior.png", plan["exterior"], plan["vram"])
    probes = source / f"probe{plan['probe']}" if tier else source / "probe128"
    for path in sorted(probes.glob("probe*.png")):
        # Reflections are data with their own levels: no blocks, no mips, no surprises.
        queue(path, 0, None, mips=False)
    if len(jobs) > 1 and tier:
        with ThreadPoolExecutor(WORKERS) as pool:
            list(pool.map(put, jobs))
    else:
        for job in jobs:
            put(job)
    return made
