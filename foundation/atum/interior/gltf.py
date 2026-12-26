"""A small glTF 2.0 binary writer and reader. No scene knowledge."""

import json
import struct
from hashlib import sha256

TYPES = {1: "SCALAR", 2: "VEC2", 3: "VEC3", 4: "VEC4"}


def read(path):
    """Return (document, binary chunk) of a self-contained GLB."""
    data = path.read_bytes()
    magic, version, size, n, tag = struct.unpack_from("<4sIII4s", data)
    if (magic, version, size, tag) != (b"glTF", 2, len(data), b"JSON"):
        raise ValueError(f"Not a glTF 2.0 binary: {path}")
    return json.loads(data[20 : 20 + n]), data[28 + n :]


class Writer:
    def __init__(self, generator="Atum World"):
        self.buf, self.pictures = bytearray(), {}
        self.doc = dict(
            asset=dict(version="2.0", generator=generator),
            scene=0,
            scenes=[dict(nodes=[])],
            nodes=[],
            meshes=[],
            materials=[],
            bufferViews=[],
            accessors=[],
        )

    def chunk(self, b):
        views = self.doc["bufferViews"]
        views.append(dict(buffer=0, byteOffset=len(self.buf), byteLength=len(b)))
        self.buf.extend(b)
        self.buf.extend(bytes(-len(self.buf) % 4))
        return len(views) - 1

    def attr(self, a):
        wide = 1 if a.ndim == 1 else a.shape[1]
        desc = dict(
            bufferView=self.chunk(a.tobytes()),
            componentType=5125 if a.ndim == 1 else 5126,
            count=len(a),
            type=TYPES[wide],
        )
        if wide == 3:
            desc.update(min=a.min(0).tolist(), max=a.max(0).tolist())
        self.doc["accessors"].append(desc)
        return len(self.doc["accessors"]) - 1

    def material(self, item):
        self.doc["materials"].append(item)
        return len(self.doc["materials"]) - 1

    def picture(self, path):
        """A texture from a JPEG or PNG file, which goes into the GLB. The same file is stored once."""
        doc, known = self.doc, self.pictures
        if path not in known:
            kind = "image/png" if path.suffix == ".png" else "image/jpeg"
            images, textures = doc.setdefault("images", []), doc.setdefault("textures", [])
            images.append(dict(name=path.stem, mimeType=kind, bufferView=self.chunk(path.read_bytes())))
            textures.append(dict(source=len(images) - 1))
            known[path] = len(textures) - 1
        return known[path]

    def primitive(self, material, index, attributes):
        return dict(
            material=material,
            indices=self.attr(index),
            attributes={k: self.attr(v) for k, v in attributes.items()},
        )

    def mesh(self, name, prims, copies):
        doc = self.doc
        for i, at in enumerate(copies):
            doc["scenes"][0]["nodes"].append(len(doc["nodes"]))
            doc["nodes"].append(
                dict(name=name + str(i), mesh=len(doc["meshes"]), translation=at)
            )
        doc["meshes"].append(dict(name=name, primitives=prims))

    def save(self, path):
        self.doc["buffers"] = [dict(byteLength=len(self.buf))]
        js = json.dumps(self.doc, separators=(",", ":")).encode()
        js += b" " * (-len(js) % 4)
        total = 28 + len(js) + len(self.buf)
        head = struct.pack("<4sIII4s", b"glTF", 2, total, len(js), b"JSON")
        tail = struct.pack("<I4s", len(self.buf), b"BIN")
        with path.open("wb") as f:
            for part in (head, js, tail, self.buf):
                f.write(part)
        h = sha256()
        for part in (head, js, tail, self.buf):
            h.update(part)
        return h.hexdigest()
