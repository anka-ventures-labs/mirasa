"""Palette roles: from sampled colours to finishes and texture maps.

Kit code names *roles* such as ``joinery.dark``. A unit's ``palette.json`` says what each
role looks like. Roughness and texture behaviour come from the role's *class*, so a photo
only ever contributes a colour and a grain direction.

    python -m foundation.materials.palette sample --palette units/<id>/palette.json \\
        --photos <private folder> --sheet <private picture>
    python -m foundation.materials.palette match --palette units/<id>/palette.json \\
        --photos <private folder> --build <build> --marks <marks.json> [--write]

``sample`` measures the marked regions. A glossy floor, or a neutral in other light, makes
that number too pale. ``match`` compares the finished render with the same photo and
proposes the colour that closes the difference.
"""

import argparse
import inspect
import json
from hashlib import sha256
from pathlib import Path

import numpy as np

SCHEMA = "mirasa.palette/1"
# family: how the runtime shades it. uv: how a box lays the map on its sides.
# cell: longest edge between light samples in a bake. floor: footstep surface.
# chroma: the most saturated albedo a photo may give this class.
CLASSES = {
    "emulsion": dict(
        rough=0.86, scale=0.9, cell=0.105, chroma=0.35, map=dict(recipe="emulsion")
    ),
    "lacquer": dict(rough=0.27, chroma=0.8),
    "laminate": dict(rough=0.3, chroma=0.6),
    "veneer": dict(
        rough=0.36,
        scale=1.45,
        uv="upright",
        floor="wood",
        chroma=0.7,
        map=dict(recipe="scan", source="natural_walnut_veneer", tone=True),
    ),
    "timber": dict(
        rough=0.42,
        scale=1.3,
        floor="wood",
        chroma=0.7,
        map=dict(recipe="scan", source="natural_walnut_veneer", tone=True),
    ),
    "plank": dict(
        rough=0.4,
        scale=1.09,
        floor="wood",
        chroma=0.7,
        map=dict(
            recipe="plank",
            source="oak_wood_planks",
            gain=[0.95, 0.99, 1.08],
            tone=True,
        ),
    ),
    # Boards of six widths at right angles. A tile is two board lengths wide.
    "herringbone": dict(
        rough=0.4,
        scale=1.2,
        floor="wood",
        chroma=0.7,
        map=dict(
            recipe="herringbone",
            source="oak_wood_planks",
            gain=[0.95, 0.99, 1.08],
            tone=True,
        ),
    ),
    "honed_tile": dict(
        rough=0.47,
        scale=1.8,
        uv="tile",
        floor="tile",
        chroma=0.4,
        map=dict(recipe="stone", tone=True),
    ),
    "polished_stone": dict(
        rough=0.25,
        scale=1.4,
        floor="tile",
        chroma=0.3,
        map=dict(recipe="stone", figure="vein", tiles=0, tone=True),
    ),
    "fabric": dict(
        rough=0.9,
        scale=0.5,
        family="fabric",
        floor="carpet",
        chroma=0.6,
        map=dict(
            recipe="scan", source="cotton_jersey", gain=[1.14, 1.23, 1.31]
        ),
    ),
    # A picture or a print. Its map comes from the ``picture`` recipe and is named by the role.
    "print": dict(rough=0.8, chroma=0.9),
    "canvas": dict(
        rough=0.96,
        scale=0.55,
        family="fabric",
        chroma=0.6,
        map=dict(recipe="canvas"),
    ),
    "quilt": dict(
        rough=0.87,
        scale=0.64,
        family="fabric",
        chroma=0.4,
        map=dict(recipe="quilt"),
    ),
    "ceramic": dict(rough=0.15, floor="tile", chroma=0.7),
    "polished_metal": dict(rough=0.18, metal=0.93, chroma=0.5),
    "brushed_metal": dict(rough=0.31, metal=0.79, chroma=0.5),
    "coated_metal": dict(rough=0.33, metal=0.5, chroma=0.5),
    "gloss_panel": dict(rough=0.09, metal=0.38, chroma=0.5),
    "ground": dict(rough=0.95, floor="outdoor", chroma=0.5),
    # Fixed behaviour. The engine finds these by name.
    "glass": dict(rough=0.065, metal=0),
    "sheer": dict(rough=0.86, family="fabric"),
    "mirror": dict(rough=0.05, metal=1),
    "light": dict(rough=0.5),
    "film": dict(rough=0.19, metal=0.18, map=dict(recipe="panorama")),
    "glazing": dict(rough=0.23),
    # Obscured window glass, or with an opacity the sheer of a blind. It glows with the daylight behind it and goes dark at night.
    "frosted": dict(rough=0.4, chroma=0.3),
}
SYSTEM = ("glass", "sheer", "frosted", "mirror", "light", "display", "film")
DEFAULT = Path(__file__).with_name("default_palette.json")
ROLE_KEYS = {
    "class",
    "base_rgb",
    "grain_deg",
    "scale_m",
    "map",
    "same_as",
    "roughness",
    "metallic",
    "opacity",
    "emission",
    "sample",
    "confidence",
}


def linear(rgb):
    """The engine's display-to-linear transfer, on 0 to 255 values."""
    return (np.asarray(rgb, dtype=float) / 255) ** 2.2


def display(value):
    return 255 * np.clip(value, 0, 1) ** (1 / 2.2)


def merge(palette):
    """The unit's palette over the kit's neutral one, with the roles it left open."""
    base = json.loads(DEFAULT.read_text())
    if palette is None:
        return base, sorted(base["roles"])
    if palette.get("schema") != SCHEMA:
        raise ValueError("Unsupported palette schema")
    roles = {**base["roles"], **palette["roles"]}
    unknown = sorted(set(palette["roles"]) - set(base["roles"]) - custom(palette))
    if unknown:
        raise ValueError(f"Unknown palette roles {unknown}")
    maps = {**base.get("maps", {}), **palette.get("maps", {})}
    return dict(palette, roles=roles, maps=maps), sorted(
        set(base["roles"]) - set(palette["roles"]) - set(SYSTEM)
    )


def custom(palette):
    # A unit may add accents of its own. Everything structural keeps a fixed vocabulary.
    return {r for r in palette["roles"] if r.startswith(("accent.", "textile."))}


def known(name, spec):
    """Refuse a map that its recipe could not draw, long before a bake reaches it."""
    from . import surface

    drawn = inspect.signature(surface.RECIPES[spec["recipe"]]).parameters if spec["recipe"] in surface.RECIPES else None
    if drawn is None:
        raise ValueError(f"{name}: no recipe {spec['recipe']}. Choose from {', '.join(sorted(surface.RECIPES))}")
    given = {k for k in spec if k not in surface.CONTROL}
    if odd := given - set(drawn):
        raise ValueError(f"{name}: {spec['recipe']} does not take {', '.join(sorted(odd))}")
    if lacking := [k for k, v in list(drawn.items())[1:] if v.default is v.empty and k not in given]:
        raise ValueError(f"{name}: {spec['recipe']} needs {', '.join(lacking)}")


def resolve(palette):
    """Return (finishes, classes, maps) for a merged palette.

    A finish is ``(linear rgb, roughness, metalness, map, scale, opacity, emission)``."""
    roles, maps = palette["roles"], dict(palette.get("maps", {}))
    for name, spec in maps.items():
        known(name, spec)
    finishes, classes, used = {}, {}, {}
    for role in roles:
        at, seen = role, {role}
        while "same_as" in roles[at]:
            at = roles[at]["same_as"]
            if at in seen or at not in roles:
                raise ValueError(f"{role}: same_as does not reach a finish")
            seen.add(at)
        item = roles[at]
        kind = CLASSES[item["class"]]
        tint, texture = item["base_rgb"], item.get("map", "")
        if texture and texture not in maps:
            raise ValueError(f"{role}: unknown map {texture}")
        if not texture and kind.get("map") and item.get("map") is None:
            texture, tint = synthesise(item, kind["map"], maps)
        if texture:
            used[texture] = maps[texture]
        finishes[role] = (
            np.round(linear(tint), 5).tolist(),
            item.get("roughness", kind["rough"]),
            item.get("metallic", kind.get("metal", 0)),
            texture,
            item.get("scale_m", kind.get("scale", 1)),
            item.get("opacity", 1),
            item.get("emission", 0),
        )
        classes[role] = dict(
            kind, name=item["class"], grain=item.get("grain_deg") or 0
        )
    return finishes, classes, used


VENEER = (136.6, 126.0, 113.7)


def synthesise(item, recipe, maps):
    """A map for one sampled colour. Toned recipes carry the colour, others tint white."""
    spec = {k: v for k, v in recipe.items() if k != "tone"}
    tint = item["base_rgb"]
    if recipe.get("tone"):
        rgb = [round(float(v), 1) for v in tint]
        if spec["recipe"] == "stone":
            spec["base"] = rgb
        elif spec["recipe"] in ("plank", "herringbone"):
            spec["tone"] = rgb
        else:
            # The mean of natural_walnut_veneer_diff before its gain.
            spec["gain"] = [
                round(v / mean, 4) for v, mean in zip(rgb, VENEER)
            ]
        tint = [255, 255, 255]
    mark = sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()[:8]
    name = f"{spec['recipe']}-{mark}"
    maps[name] = spec
    return name, tint


# ---------- sampling ----------


def pixels(image, polygon):
    """Linear pixels inside a polygon given in 0 to 1 image coordinates."""
    from PIL import Image, ImageDraw

    if any(not 0 <= v <= 1 for point in polygon for v in point):
        raise ValueError("A sample region needs fractions of the upright picture, from 0 to 1")
    mask = Image.new("1", image.size)
    ImageDraw.Draw(mask).polygon(
        [(x * image.width, y * image.height) for x, y in polygon], fill=1
    )
    inside = np.asarray(mask)
    if inside.sum() < 64:
        raise ValueError("A sample region needs at least 64 pixels")
    return linear(np.asarray(image.convert("RGB")))[inside]


def grain(image, polygon):
    """Dominant line direction in degrees from the image's horizontal, and its strength."""
    from PIL import Image

    xs, ys = zip(*polygon)
    box = (
        int(min(xs) * image.width),
        int(min(ys) * image.height),
        int(max(xs) * image.width),
        int(max(ys) * image.height),
    )
    a = np.asarray(image.crop(box).convert("L").resize((256, 256), Image.BICUBIC), "f")
    gy, gx = np.gradient(a)
    xx, yy, xy = (gx * gx).mean(), (gy * gy).mean(), (gx * gy).mean()
    # The gradient crosses the lines, so the lines lie at a right angle to it.
    angle = np.degrees(0.5 * np.arctan2(2 * xy, xx - yy)) + 90
    strength = np.hypot(xx - yy, 2 * xy) / max(xx + yy, 1e-9)
    return round(float((angle + 90) % 180 - 90), 1), round(float(strength), 3)


def sample(image, polygon, neutral=None, kind="lacquer"):
    """Median albedo of a region with the light's colour removed.

    Returns base_rgb and whether the white balance came from a marked neutral."""
    colour = np.median(pixels(image, polygon), axis=0)
    if neutral:
        light = np.median(pixels(image, neutral), axis=0)
        # Painted ceilings and doors reflect about 85 percent.
        colour = colour / np.maximum(light, 1e-3) * 0.85
    else:
        light = linear(np.asarray(image.convert("RGB").resize((64, 64)))).mean((0, 1))
        colour = colour / np.maximum(light / light.mean(), 1e-3)
    luma = np.array([0.2126, 0.7152, 0.0722])
    y = max(float(colour @ luma), 1e-4)
    colour = colour * np.clip(y, 0.03, 0.85) / y
    # Saturation is capped by class, pulling toward the grey of equal luminance.
    y, top = float(colour @ luma), float(colour.max())
    spread = (top - colour.min()) / max(top, 1e-6)
    limit = CLASSES[kind].get("chroma", 1)
    if spread > limit:
        colour = y + (colour - y) * limit / spread
    return [round(float(v), 1) for v in display(colour)], bool(neutral)


def balanced(image, mark):
    """The colour of a marked region against its neutral, linear and without any cap."""
    light = np.median(pixels(image, mark["neutral"]), axis=0)
    return np.median(pixels(image, mark["polygon"]), axis=0) / np.maximum(light, 1e-3)


def corrected(base, photo, render, kind):
    """The base colour that would make a render match its photo.

    The same wall is the neutral in both, so the light, the lens and most of the tone curve
    cancel. One step is held to a factor of 2.5 per channel."""
    step = np.clip(photo / np.maximum(render, 1e-4), 0.4, 2.5)
    want = np.clip(linear(base) * step, 0, 0.9)
    luma = np.array([0.2126, 0.7152, 0.0722])
    y, top = float(want @ luma), float(want.max())
    spread, limit = (top - want.min()) / max(top, 1e-6), CLASSES[kind].get("chroma", 1)
    if spread > limit:
        want = y + (want - y) * limit / spread
    return [round(float(v), 1) for v in display(want)]


def picture(folder, mark):
    """A marked photo, or the frame of a marked video at its second ``t``."""
    import io
    import subprocess

    from PIL import Image, ImageOps

    name = mark["photo"]
    path = folder / name
    if Path(name).name != name or path.is_symlink() or not path.is_file():
        raise ValueError(f"no plain photo named {name}")
    if "t" not in mark:
        with Image.open(path) as image:
            return ImageOps.exif_transpose(image).convert("RGB")
    shot = subprocess.run(
        ["ffmpeg", "-v", "error", "-ss", str(mark["t"]), "-i", str(path), "-frames:v", "1"]
        + ["-f", "image2pipe", "-vcodec", "png", "-"], capture_output=True,
    )  # fmt: skip
    if not shot.stdout:
        raise ValueError(f"{name} has no frame at {mark['t']} s")
    return Image.open(io.BytesIO(shot.stdout)).convert("RGB")


def sheet(rows, path):
    """One line per role: each picture with its region (red) and neutral (blue), then swatches."""
    from PIL import Image, ImageDraw, ImageFont

    high, wide = 220, 330
    page = Image.new("RGB", (190 + 2 * (wide + 8) + 3 * 150, max(1, len(rows)) * (high + 8)), "#1d1917")
    pen = ImageDraw.Draw(page)
    font = ImageFont.load_default(14)
    for n, (role, shots, swatches) in enumerate(rows):
        y = n * (high + 8)
        pen.text((8, y + 8), role, "#f2ebe0", font)
        for k, (image, mark) in enumerate(shots):
            tile = image.copy()
            draw = ImageDraw.Draw(tile)
            for region, colour in ((mark["polygon"], "#ff4040"), (mark.get("neutral"), "#40a0ff")):
                if region:
                    dots = [(u * tile.width, v * tile.height) for u, v in region]
                    draw.line([*dots, dots[0]], fill=colour, width=max(2, tile.width // 160))
            tile.thumbnail((wide, high))
            page.paste(tile, (190 + k * (wide + 8), y))
        for k, (name, rgb) in enumerate(swatches):
            x = 190 + 2 * (wide + 8) + k * 150
            pen.rectangle([x, y, x + 142, y + high - 40], fill=tuple(int(round(v)) for v in rgb))
            pen.text((x + 4, y + high - 34), f"{name}\n{[int(round(v)) for v in rgb]}", "#f2ebe0", font)
    page.save(path, quality=88)


def main():
    from PIL import Image

    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("command", choices=["sample", "match"])
    parser.add_argument("--palette", type=Path, required=True)
    parser.add_argument("--photos", type=Path, required=True)
    parser.add_argument("--sheet", type=Path, help="a private picture of every region and its colours")
    parser.add_argument("--build", type=Path, help="match: the build whose pictures are compared")
    parser.add_argument("--marks", type=Path, help="match: where each role is in a picture of the build")
    parser.add_argument("--write", action="store_true", help="match: put the corrected colours into the palette")
    parser.add_argument("--again", action="store_true", help="sample: also roles that were reviewed")
    args = parser.parse_args()
    palette = json.loads(args.palette.read_text())
    if args.command == "match" and not (args.build and args.marks):
        parser.error("match needs --build and --marks")
    marks = json.loads(args.marks.read_text()) if args.command == "match" else {}
    if args.command == "match" and (not isinstance(marks, dict) or not marks):
        parser.error("match needs a non-empty object of roles in --marks")
    unknown = [r for r in marks if not palette["roles"].get(r, {}).get("sample")]
    if unknown:
        parser.error(f"no sample region in the palette for {unknown}")
    rows, change = [], False
    for role, item in palette["roles"].items():
        mark = item.get("sample")
        if not mark or (marks and role not in marks):
            continue
        try:
            photo = picture(args.photos, mark)
            if marks:
                where = marks[role]
                if not mark.get("neutral") or not where.get("neutral"):
                    raise ValueError("mark the same neutral in the photo and in the render")
                with Image.open(args.build / where["picture"]) as im:
                    render = im.convert("RGB")
                pair = [balanced(photo, mark), balanced(render, where)]
                was, new = item["base_rgb"], corrected(item["base_rgb"], *pair, item["class"])
                off = display(pair[1]) - display(pair[0])
                rows.append((role, [(photo, mark), (render, where)], [("photo", display(pair[0])), ("render", display(pair[1])), ("proposed", new)]))
                print(f"{role}: render minus photo {np.round(off).astype(int).tolist()}, base_rgb {was} -> {new}")
                if args.write:
                    item["base_rgb"], change = new, True
                    mark["reviewed"] = True
                continue
            rgb, white = sample(photo, mark["polygon"], mark.get("neutral"), item["class"])
        except (ValueError, OSError) as problem:
            raise SystemExit(f"{role}: {problem}") from None
        kept = mark.get("reviewed") and not args.again
        rows.append((role, [(photo, mark)], [("sampled", rgb), ("in the palette", item["base_rgb"] if kept else rgb)]))
        print(role, rgb, "" if white else "no neutral", f"kept the reviewed {item['base_rgb']}" if kept else "")
        if not kept:
            item["base_rgb"], change = rgb, True
            mark.pop("reviewed", None)
            if not white:
                item["confidence"] = "low"
    if args.sheet:
        sheet(rows, args.sheet)
        print("LOOK", args.sheet)
    if change:
        args.palette.write_text(json.dumps(palette, indent=1, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
