"""Read a Godot 4.7 scene pack: its files and what its textures cost in graphics memory.

The numbers come from the exported bytes, never from the settings that asked for them, so
an import that silently fell back to another format is seen.
"""

import re
import struct
from hashlib import md5
from pathlib import Path

# Image::Format of the pinned engine: name, bytes per 4x4 block or per pixel once uploaded.
# Three-channel textures are counted at four bytes, which is what drivers allocate.
PIXEL = {0: ("L8", 1), 1: ("LA8", 2), 2: ("R8", 1), 3: ("RG8", 2), 4: ("RGB8", 4), 5: ("RGBA8", 4)}
BLOCK = {
    17: ("DXT1", 8, "s3tc"),
    18: ("DXT3", 16, "s3tc"),
    19: ("DXT5", 16, "s3tc"),
    20: ("RGTC_R", 8, "rgtc"),
    21: ("RGTC_RG", 16, "rgtc"),
    22: ("BPTC_RGBA", 16, "bptc"),
    23: ("BPTC_RGBF", 16, "bptc"),
    24: ("BPTC_RGBFU", 16, "bptc"),
    25: ("ETC", 8, "etc2"),
    26: ("ETC2_R11", 8, "etc2"),
    27: ("ETC2_R11S", 8, "etc2"),
    28: ("ETC2_RG11", 16, "etc2"),
    29: ("ETC2_RG11S", 16, "etc2"),
    30: ("ETC2_RGB8", 8, "etc2"),
    31: ("ETC2_RGBA8", 16, "etc2"),
    32: ("ETC2_RGB8A1", 8, "etc2"),
    33: ("ETC2_RA_AS_RG", 16, "etc2"),
    34: ("DXT5_RA_AS_RG", 16, "s3tc"),
    35: ("ASTC_4x4", 16, "astc"),
    36: ("ASTC_4x4_HDR", 16, "astc"),
    37: ("ASTC_8x8", 16, "astc"),
    38: ("ASTC_8x8_HDR", 16, "astc"),
}


def entries(path):
    """Every file in the pack as {name: (offset, size)}, checked against its digest."""
    path = Path(path)
    with open(path, "rb") as f:
        head = f.read(112)
        if head[:4] != b"GDPC" or struct.unpack_from("<I", head, 4)[0] != 4:
            raise ValueError("Unexpected scene pack format")
        base = struct.unpack_from("<Q", head, 24)[0]
        f.seek(struct.unpack_from("<Q", head, 32)[0])
        listed = {}
        for _ in range(struct.unpack("<I", f.read(4))[0]):
            name = f.read(struct.unpack("<I", f.read(4))[0]).rstrip(b"\0").decode()
            offset, size, digest, _ = struct.unpack("<QQ16sI", f.read(36))
            listed[name.removeprefix("res://")] = (base + offset, size, digest)
        for name, (offset, size, digest) in listed.items():
            f.seek(offset)
            if md5(f.read(size), usedforsecurity=False).digest() != digest:
                raise ValueError(f"Damaged file in the scene pack: {name}")
    return {name: found[:2] for name, found in listed.items()}


def names(path):
    """The files a project put in its pack, without import caches and compiled suffixes."""
    found = {re.sub(r"\.gd(c|\.remap)$|\.remap$", lambda m: ".gd" if ".gd" in m[0] else "", n)
             for n in entries(path)}  # fmt: skip
    return {n.removesuffix(".import") for n in found if not n.startswith(".godot/")}


def size_of(form, w, h):
    if form in BLOCK:
        return ((w + 3) // 4) * ((h + 3) // 4) * BLOCK[form][1]
    return w * h * PIXEL[form][1]


def texture(data):
    """Describe one .ctex file."""
    if data[:4] != b"GST2":
        raise ValueError("Unexpected texture format")
    # Header, then the stored kind, width, height, mip count and pixel format.
    kind, w, h, mips, form = struct.unpack_from("<IHHII", data, 36)
    if form not in PIXEL and form not in BLOCK:
        raise ValueError(f"Unexpected pixel format {form}")
    total = sum(size_of(form, max(1, w >> i), max(1, h >> i)) for i in range(mips + 1))
    name = BLOCK[form][0] if form in BLOCK else PIXEL[form][0]
    family = BLOCK[form][2] if form in BLOCK else None
    return dict(format=name, family=family, width=w, height=h, mips=mips + 1, vram=total,
                lossless=kind in (1, 2))  # fmt: skip


def textures(path):
    """Every imported texture of a pack by its source name."""
    found = {}
    with open(path, "rb") as f:
        for name, (offset, size) in entries(path).items():
            if name.endswith(".ctex"):
                f.seek(offset)
                label = re.sub(r"-[0-9a-f]{32}(\.\w+)?\.ctex$", "", Path(name).name)
                if label in found:
                    raise ValueError(f"Two versions of {label} in one pack")
                found[label] = texture(f.read(size)) | dict(bytes=size)
    return found


def read(path, name):
    """One file of a pack."""
    offset, size = entries(path)[name]
    with open(path, "rb") as f:
        f.seek(offset)
        return f.read(size)


def sky_size(data):
    """Bytes of a sky panorama once decoded with its mips."""
    from io import BytesIO

    from PIL import Image

    with Image.open(BytesIO(data)) as im:
        w, h = im.size
    levels = max(w, h).bit_length()
    return sum(size_of(4, max(1, w >> i), max(1, h >> i)) for i in range(levels))


def memory(path):
    """What the pack's textures occupy once uploaded: maps, probes, pano and one sky."""
    made = textures(path)
    skies = [n for n in entries(path) if re.fullmatch(r"sky\d\.bin", n)]
    # The player keeps the sky on show and drops the one before it.
    sky = max((sky_size(read(path, n)) for n in skies), default=0)
    total = sum(t["vram"] for t in made.values()) + sky
    return dict(textures=made, sky=sky, total=total)
