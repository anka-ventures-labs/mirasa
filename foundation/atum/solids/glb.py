"""Write pieces as a binary glTF: one node, one surface per finish."""

import json
import struct
from pathlib import Path

import numpy as np


def save(path, name, pieces, finishes=None):
    """``finishes`` maps a finish to (r, g, b, roughness, metallic), linear colour, 0 to 1."""
    blob, views, accessors, surfaces, materials = b"", [], [], [], []

    def put(array, kind, wide, target):
        nonlocal blob
        raw = array.astype(kind).tobytes()
        views.append(dict(buffer=0, byteOffset=len(blob), byteLength=len(raw), target=target))
        item = dict(bufferView=len(views) - 1, componentType={"<f4": 5126, "<u4": 5125}[kind],
                    count=array.size // int(wide[-1] if wide != "SCALAR" else 1), type=wide)
        if target == 34962 and wide == "VEC3":
            flat = array.astype("<f4").reshape(-1, 3)
            item.update(min=flat.min(0).tolist(), max=flat.max(0).tolist())
        accessors.append(item)
        blob += raw + bytes(-len(raw) % 4)
        return len(accessors) - 1

    for finish in dict.fromkeys(piece.finish for piece in pieces):
        mine = [piece for piece in pieces if piece.finish == finish]
        at = np.cumsum([0] + [len(piece[0]) for piece in mine])
        r, g, b, rough, metal = (finishes or {}).get(finish, (0.6, 0.6, 0.6, 0.5, 0.0))
        materials.append(dict(name=str(finish), pbrMetallicRoughness=dict(
            baseColorFactor=[r, g, b, 1], roughnessFactor=rough, metallicFactor=metal)))
        surfaces.append(dict(material=len(materials) - 1, attributes=dict(
            POSITION=put(np.concatenate([piece[0] for piece in mine]), "<f4", "VEC3", 34962),
            NORMAL=put(np.concatenate([piece[1] for piece in mine]), "<f4", "VEC3", 34962),
            TEXCOORD_0=put(np.concatenate([piece[2] for piece in mine]), "<f4", "VEC2", 34962)),
            indices=put(np.concatenate([piece[3].ravel() + k for piece, k in zip(mine, at)]), "<u4", "SCALAR", 34963)))
    text = json.dumps(dict(asset=dict(version="2.0"), scene=0, scenes=[dict(nodes=[0])],
                           nodes=[dict(name=name, mesh=0)], meshes=[dict(name=name, primitives=surfaces)],
                           materials=materials, accessors=accessors, bufferViews=views,
                           buffers=[dict(byteLength=len(blob))])).encode()
    text += b" " * (-len(text) % 4)
    size = 12 + 8 + len(text) + 8 + len(blob)
    Path(path).write_bytes(struct.pack("<4sII", b"glTF", 2, size) + struct.pack("<I4s", len(text), b"JSON") + text
                           + struct.pack("<I4s", len(blob), b"BIN\0") + blob)
