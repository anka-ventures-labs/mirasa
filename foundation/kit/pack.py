"""Read a Godot 4.7 scene pack: its files and what its textures cost in graphics memory.

The numbers come from the exported bytes, never from the settings that asked for them, so
an import that silently fell back to another format is seen.
"""

import mmap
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
_SUFFIX = re.compile(r"\.gd(c|\.remap)$|\.remap$")
_CTEX = re.compile(r"-[0-9a-f]{32}(\.\w+)?\.ctex$")
_SKY = re.compile(r"sky\d\.bin")


class Pack:
    """One verified Godot 4.7 scene pack, read and MD5-checked once."""

    def __init__(self, path):
        self.path = Path(path)
        self._file = open(self.path, "rb")
        try:
            if self.path.stat().st_size < 112:
                raise ValueError("Unexpected scene pack format")
            self._mm = mmap.mmap(self._file.fileno(), 0, access=mmap.ACCESS_READ)
            self._mv = memoryview(self._mm)
            self.entries = self._parse()
        except Exception:
            self.close()
            raise

    def _parse(self):
        mv = self._mv
        if mv[:4] != b"GDPC" or struct.unpack_from("<I", mv, 4)[0] != 4:
            raise ValueError("Unexpected scene pack format")
        base, at = struct.unpack_from("<QQ", mv, 24)
        (count,) = struct.unpack_from("<I", mv, at)
        at += 4
        listed = {}
        for _ in range(count):
            (nlen,) = struct.unpack_from("<I", mv, at)
            at += 4
            name = bytes(mv[at : at + nlen]).rstrip(b"\0").decode()
            at += nlen
            offset, size, digest, _ = struct.unpack_from("<QQ16sI", mv, at)
            at += 36
            listed[name.removeprefix("res://")] = (base + offset, size, digest)
        for name, (offset, size, digest) in listed.items():
            if md5(mv[offset : offset + size], usedforsecurity=False).digest() != digest:
                raise ValueError(f"Damaged file in the scene pack: {name}")
        return {name: found[:2] for name, found in listed.items()}

    def view(self, name):
        offset, size = self.entries[name]
        return self._mv[offset : offset + size]

    def read(self, name):
        return bytes(self.view(name))

    def names(self):
        found = {_SUFFIX.sub(lambda m: ".gd" if ".gd" in m[0] else "", n) for n in self.entries}
        return {n.removesuffix(".import") for n in found if not n.startswith(".godot/")}

    def textures(self):
        found = {}
        for name, (offset, size) in self.entries.items():
            if name.endswith(".ctex"):
                label = _CTEX.sub("", Path(name).name)
                if label in found:
                    raise ValueError(f"Two versions of {label} in one pack")
                # Tracebacks keep parser arguments alive. Release each view before closing the mmap.
                with self._mv[offset : offset + min(size, 52)] as header:
                    found[label] = texture(header) | dict(bytes=size)
        return found

    def memory(self):
        made = self.textures()
        sky = 0
        for name in self.entries:
            if _SKY.fullmatch(name):
                with self.view(name) as data:
                    sky = max(sky, sky_size(data))
        return dict(textures=made, sky=sky, total=sum(t["vram"] for t in made.values()) + sky)

    def close(self):
        if hasattr(self, "_mv"):
            self._mv.release()
            del self._mv
        if hasattr(self, "_mm"):
            self._mm.close()
            del self._mm
        if hasattr(self, "_file"):
            self._file.close()
            del self._file

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


def entries(path):
    """Every file in the pack as {name: (offset, size)}, checked against its digest."""
    with Pack(path) as p:
        return p.entries


def names(path):
    """The files a project put in its pack, without import caches and compiled suffixes."""
    with Pack(path) as p:
        return p.names()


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
    with Pack(path) as p:
        return p.textures()


def read(path, name):
    """One file of a pack."""
    with Pack(path) as p:
        return p.read(name)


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
    with Pack(path) as p:
        return p.memory()
