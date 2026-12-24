"""Deterministic tileable relief with packed occlusion, roughness and metalness.

``render(maps, folder, assets)`` writes ``<name>.jpg``, ``<name>N.jpg`` and
``<name>ORM.jpg`` for each entry of a palette's ``maps`` block. An entry names a recipe
and its parameters. Every map draws from its own random stream, so editing one never
changes another. ``stream`` pins an exact generator position and defaults to a seed
made from the map's name.
"""

import json
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from math import pi
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from foundation.mesh import norm

N = 1024
# Each map holds about 200 MB while it is drawn.
WORKERS = 4
RECIPES = {}


def recipe(fn):
    RECIPES[fn.__name__] = fn
    return fn


def stream(spec):
    """A generator from ``pcg64:<state>:<increment>`` or from any other name."""
    if spec.startswith("pcg64:"):
        state, inc = (int(v, 16) for v in spec.split(":")[1:])
        rng = np.random.default_rng(0)
        rng.bit_generator.state = dict(
            bit_generator="PCG64",
            state=dict(state=state, inc=inc),
            has_uint32=0,
            uinteger=0,
        )
        return rng
    return np.random.default_rng(int(sha256(spec.encode()).hexdigest()[:16], 16))


class Canvas:
    """What a recipe draws with: tile coordinates, seeded noise and pinned scans."""

    def __init__(self, name, spec, assets):
        self.name, self.assets = name, assets
        self.y, self.x = np.mgrid[:N, :N] / N
        self.spec = spec
        self.rand = self.source("stream", name)

    def source(self, key, fallback):
        return stream(self.spec.get(key) or fallback)

    def noise(self, n, m=None, source=None):
        # Tileable value noise with n cells down and m cells across (square by default).
        m = m or n
        a = (source or self.rand).normal(size=(n, m)).astype("f")
        return np.asarray(
            Image.fromarray(np.pad(a, 1, mode="wrap")).resize(
                (N + 2 * (N // m), N + 2 * (N // n)), Image.Resampling.BICUBIC
            )
        )[N // n : -(N // n), N // m : -(N // m)]

    def image(self, name):
        return Image.open(self.assets(name), formats=["WEBP"]).convert("RGB")

    def scan(self, name):
        return np.array(self.image(name).resize((N, N))).astype(float)

    def octaves(self, source):
        """The shared cloud field behind stone and foliage."""
        return (
            self.noise(8, source=source)
            + 0.5 * self.noise(16, source=source)
            + 0.25 * self.noise(32, source=source)
            + 0.13 * self.noise(64, source=source)
            + 0.07 * self.noise(128, source=source)
            + 0.05 * self.noise(256, source=source)
        )


def write(folder, name, a):
    Image.fromarray(np.clip(a, 0, 255).astype("uint8")).save(
        folder / (name + ".jpg"), quality=94, subsampling=0
    )


def pack(folder, name, a, h, rough, ao=255, n=None):
    flat = np.zeros((N, N))
    if n is None:
        dx = np.roll(h, 1, 1) - np.roll(h, -1, 1)
        dy = np.roll(h, -1, 0) - np.roll(h, 1, 0)
        n = norm(np.stack([dx, dy, flat + 1], axis=-1)) * 127 + 128
    write(folder, name, a)
    write(folder, name + "N", n)
    write(
        folder, name + "ORM", np.stack([flat + ao, flat + rough, flat + 255], axis=-1)
    )


@recipe
def plank(c, source, tone, gain, boards=8, drift=(0.86, 1.1), stripe=0):
    """Scanned timber figure pulled to a sampled tone, one drift per board.

    ``stripe`` adds long pale and dark bands along each board, as walnut laminate shows them: 0.3 is bold."""
    a = c.scan(source + "_diff") * gain
    # Keep the scanned figure and pull its colour toward the sampled tone.
    grey = (a @ [0.3, 0.59, 0.11])[:, :, None]
    a = np.array(tone) * (0.25 + 0.75 * grey / grey.mean()) + 0.22 * (
        a - a.mean((0, 1))
    )
    width = N // boards
    if stripe:
        # Every board cuts its own piece out of a field that is long and narrow.
        bands = c.source("stripe_stream", c.name + ".stripe")
        field = c.noise(3 * boards, 2, bands) + 0.5 * c.noise(7 * boards, 3, bands) + 0.2 * c.noise(20 * boards, 5, bands)
        field = np.tanh(0.9 * field)
        a = a * (1 + stripe * (field - field.mean()))[:, :, None]
    for i in range(boards):
        a[i * width : (i + 1) * width] *= c.rand.uniform(*drift)
        a[i * width : i * width + 1] *= 0.65
    # A satin wear layer: glossier than oiled timber, dulled along the bevels.
    wear = c.source("wear_stream", c.name + ".wear")
    rough = 196 + c.noise(8, 64, wear) * 14 + c.noise(256, source=wear) * 5
    rough[::width] = 250
    return dict(
        a=a, rough=rough, ao=247 + c.noise(512) * 5, n=c.scan(source + "_nor_gl")
    )

@recipe
def herringbone(c, source, tone, gain, ratio=6, drift=(0.88, 1.1)):
    """Boards of ``ratio`` widths laid at right angles. One tile spans two board lengths.

    The boards run along the tile's own axes. Turn the finish by 45 degrees (``grain_deg``)
    to point the zigzag down the room."""
    n = 2 * int(ratio)
    # Which board a point lies on: a stair of lying boards, and one of standing boards.
    x, y = c.x * n, c.y * n
    i, j = np.floor(x).astype(int), np.floor(y).astype(int)
    lying = (i - j) % n < n // 2
    along = np.where(lying, (x - j) % n, (y - i - 1) % n)
    across = np.where(lying, y - j, x - i)
    number = np.where(lying, j % n, n + i % n)
    boards = c.rand.uniform(0, 1, (2 * n, 3))
    figure, bump = c.scan(source + "_diff") * gain, c.scan(source + "_nor_gl")
    # Every board is cut from its own place in the scan, inside one of its eight planks.
    u = ((along / n + boards[number, 0]) % 1 * N).astype(int)
    v = ((np.floor(boards[number, 1] * 8) + 0.08 + 0.84 * across) / 8 * N).astype(int) % N
    a, normal = figure[v, u], bump[v, u]
    grey = (a @ [0.3, 0.59, 0.11])[:, :, None]
    a = np.array(tone) * (0.35 + 0.65 * grey / grey.mean()) + 0.15 * (a - a.mean((0, 1)))
    a *= (drift[0] + (drift[1] - drift[0]) * boards[number, 2])[:, :, None]
    # Relief turns with the board: its own right is the tile's up for a standing one.
    turned = np.stack([255 - normal[:, :, 1], normal[:, :, 0], normal[:, :, 2]], -1)
    normal = np.where(lying[:, :, None], normal, turned)
    edge = np.minimum(np.minimum(across, 1 - across), np.minimum(along, n / 2 - along))
    seam = np.clip(1.6 - edge * N / n, 0, 1)
    a *= 1 - 0.4 * seam[:, :, None]
    wear = c.source("wear_stream", c.name + ".wear")
    rough = 200 + c.noise(32, source=wear) * 8 + c.noise(256, source=wear) * 5 + seam * 40
    return dict(a=a, rough=rough, ao=250 - 25 * seam, n=normal)


# ---------- generic pictures and prints ----------


def petals(pen, x, y, r, count, turn, fill, line, wide=0.42):
    """One open flower: ``count`` petals round (x, y), each a closed curve with veins."""
    for k in range(count):
        a = turn + 2 * pi * k / count
        t = np.linspace(0, pi, 24)
        out, side = r * np.sin(t / 2) ** 0.8 * (1 + 0.025 * np.cos(5 * t)), wide * r * np.sin(t)
        edge = [(o * np.cos(a) - s * np.sin(a), o * np.sin(a) + s * np.cos(a)) for o, s in zip(out, side)]
        edge += [(o * np.cos(a) + s * np.sin(a), o * np.sin(a) - s * np.cos(a)) for o, s in zip(out[::-1], side[::-1])]
        pen.polygon([(x + u, y + v) for u, v in edge], fill=fill, outline=line, width=3)
        for lean in (-0.22, 0, 0.22):
            pen.line([(x + 0.2 * r * np.cos(a), y + 0.2 * r * np.sin(a)),
                      (x + 0.72 * r * np.cos(a + lean), y + 0.72 * r * np.sin(a + lean))], fill=line, width=2)


def leaf(pen, x, y, r, turn, fill, line, slim=0.24, veins=0):
    """A pointed leaf from its stalk at (x, y), with an optional rib and side veins."""
    t = np.linspace(0, 1, 16)
    half = slim * r * np.sin(pi * t**0.8)
    c, s = np.cos(turn), np.sin(turn)
    at = lambda o, w: (x + o * c - w * s, y + o * s + w * c)  # noqa: E731
    pen.polygon([at(o * r, w) for o, w in zip(t, half)] + [at(o * r, -w) for o, w in zip(t[::-1], half[::-1])], fill=fill)
    if veins:
        pen.line([at(0, 0), at(0.95 * r, 0)], fill=line, width=max(2, int(r * 0.03)))
        for k in range(1, veins):
            o = k / veins
            w = 0.8 * slim * np.sin(pi * o**0.8)
            for e in (-1, 1):
                pen.line([at(o * r * 0.85, 0), at((o * 0.85 + 0.12) * r, e * w * r)], fill=line, width=max(2, int(r * 0.022)))


@recipe
def picture(c, motif, ground, colours, count=9, size=0.16, cloth=False, disc=0):
    """A generic picture or printed cloth, drawn from a motif, a ground and a few colours.

    It repeats without a seam, so one recipe serves a framed canvas and a printed cover.
    ``flowers``, ``leaves``, ``strokes``, ``hills``, ``dashes``, ``towers``, ``mane``, ``cables``
    and ``houndstooth`` copy no existing work. ``disc`` is the radius of a sun behind the hills. The three pictures among the last four fill one frame."""
    rng = c.rand
    paints = [tuple(int(v) for v in col) for col in colours]
    im = Image.new("RGB", (N, N), tuple(int(v) for v in ground))
    pen = ImageDraw.Draw(im)
    cloud = (c.noise(3) * 9 + c.noise(9) * 6 + c.noise(40) * 3)[:, :, None]

    def around(x, y, r, draw):
        # Whatever crosses an edge comes back in on the other side.
        for dx in (-N, 0, N):
            for dy in (-N, 0, N):
                if -r < x + dx < N + r and -r < y + dy < N + r:
                    draw(x + dx, y + dy)

    if motif in ("flowers", "leaves"):
        for k in range(count * (3 if motif == "flowers" else 1)):
            x, y = (float(v) * N for v in rng.uniform(0, 1, 2))
            r, turn = float(rng.uniform(0.7, 1.25)) * size * N, float(rng.uniform(0, 2 * pi))
            fill = paints[int(rng.integers(len(paints)))]
            dark = tuple(int(v * 0.6) for v in fill)
            if motif == "flowers":
                around(x, y, r, lambda a, b: leaf(pen, a, b, r, turn, fill, dark, 0.2, 4))  # noqa: B023
            else:
                blades = 5 if k % 2 else 9
                for i in range(blades):
                    lean = turn + (i - (blades - 1) / 2) * (0.5 if k % 2 else 0.3)
                    long = r * (1 - 0.08 * abs(i - (blades - 1) / 2))
                    around(x, y, r, lambda a, b: leaf(  # noqa: B023
                        pen, a, b, long, lean, fill, tuple(ground), 0.2 if k % 2 else 0.1, 4 if k % 2 else 0))  # noqa: B023
        if motif == "flowers":
            for k in range(count):
                # The first paint is for petals, the last for the hearts of the flowers.
                x, y = (((k % 3) + 0.5 + rng.uniform(-0.3, 0.3)) / 3 * N,
                        ((k // 3) + 0.5 + rng.uniform(-0.3, 0.3)) / max(1, -(-count // 3)) * N)
                r, turn = float(rng.uniform(0.8, 1.35)) * size * N, float(rng.uniform(0, 2 * pi))
                line = tuple(int(v * 0.72) for v in paints[0])
                n = int(rng.integers(5, 9))

                def flower(a, b):
                    petals(pen, a, b, r, n, turn, paints[0], line)  # noqa: B023
                    pen.ellipse([a - 0.17 * r, b - 0.17 * r, a + 0.17 * r, b + 0.17 * r], fill=paints[-1])  # noqa: B023
                    for d in np.arange(0, 2 * pi, 0.45):
                        u, v = a + 0.25 * r * np.cos(d), b + 0.25 * r * np.sin(d)  # noqa: B023
                        pen.ellipse([u - 4, v - 4, u + 4, v + 4], fill=paints[-1])

                around(x, y, r, flower)
    elif motif == "strokes":
        for k in range(count * 60):
            x, y = (float(v) * N for v in rng.normal(0.5, 0.3, 2) % 1)
            away = np.arctan2(y - 0.55 * N, x - 0.5 * N) + float(rng.normal(0, 0.35))
            r, wide = float(rng.uniform(0.3, 1)) * size * N, int(rng.uniform(8, 34))
            near = np.hypot(x - N / 2, y - 0.55 * N) / N + rng.normal(0, 0.12)
            fill = paints[int(np.clip(near * 1.6, 0, 0.999) * len(paints))]
            fill = tuple(int(np.clip(v * rng.uniform(0.85, 1.15), 0, 255)) for v in fill)
            pen.line([(x, y), (x + r * np.cos(away), y + r * np.sin(away))], fill=fill, width=wide)
    elif motif == "hills":
        if disc:
            pen.ellipse([(0.5 - disc) * N, (0.4 - disc) * N, (0.5 + disc) * N, (0.4 + disc) * N], fill=paints[-1])
        low = 0.5 if disc else 0.3
        for k in range(count):
            foot = (low + (1 - low) * k / count) * N
            waves = sum(float(rng.normal(0, 1)) * np.sin(2 * pi * f * c.x[0] + float(rng.uniform(0, 6))) / f for f in (1, 2, 3, 5))
            line = foot + waves * size * N * 0.6
            pen.polygon([(0, N), *zip(range(N), line.tolist()), (N, N)], fill=paints[k % len(paints)])
    elif motif == "dashes":
        step = N / max(2, round(1 / size))
        for i in range(round(N / step)):
            for j in range(round(N / step)):
                x, y = (i + 0.5 * (j % 2) + 0.5) * step % N, (j + 0.5) * step
                fill = paints[(i + j) % len(paints)]
                for e in (-1, 1):
                    pen.rectangle([x + e * 0.17 * step - 0.05 * step, y - 0.26 * step, x + e * 0.17 * step + 0.05 * step, y + 0.26 * step], fill=fill)
    elif motif == "towers":
        # A town laid on with a palette knife: upright slabs over a waterline, broken below it.
        shore = 0.66 * N
        for k in range(count * 9):
            x, wide = float(rng.normal(0.52, 0.2)) * N, float(rng.uniform(0.02, 0.07)) * N
            high = float(rng.uniform(0.25, 1)) * size * 4 * N * np.exp(-(((x / N - 0.55) / 0.3) ** 2))
            fill = np.array(paints[int(rng.integers(len(paints)))])
            for i in range(9):
                a, b = np.sort(rng.uniform(-0.05, 1, 2))
                tone = tuple(int(v) for v in np.clip(fill * rng.uniform(0.8, 1.2), 0, 255))
                left = x + float(rng.uniform(0, 0.7)) * wide
                pen.rectangle([left, shore - b * high, left + wide * float(rng.uniform(0.15, 0.5)), shore - a * high], fill=tone)
            for i in range(4):
                y, long = shore + float(rng.exponential(0.07)) * N, float(rng.uniform(0.3, 1.6)) * wide
                pen.rectangle([x - long / 2, y, x + long, y + float(rng.uniform(3, 14))], fill=tuple(int(v) for v in np.clip(fill * 1.1, 0, 255)))
    elif motif == "mane":
        # Long hair in the wind: strands leave a crest and bend together, the lit ones on top.
        for k in range(count * 90):
            s = float(rng.uniform(0, 1))
            x, y = (0.3 + 0.12 * np.sin(3 * s) + 0.05 * float(rng.normal())) * N, (0.04 + 0.86 * s) * N
            lit = k / (count * 90) * 0.75 + float(rng.uniform(0, 0.25))
            shade = float(rng.uniform(0.75, 1.15))
            fill = tuple(int(np.clip(v * shade, 0, 255)) for v in paints[int(np.clip((1 - lit) * len(paints), 0, len(paints) - 1))])
            way, path = -0.5 + 1.1 * s + 0.12 * float(rng.normal()), [(x, y)]
            for i in range(26):
                way += 0.075 * np.sin(i * 0.33 + 5 * s + 0.4 * float(rng.normal())) + 0.03
                step = size * N * 0.17 * float(rng.uniform(0.8, 1.1))
                x, y = x + step * np.cos(way), y + step * np.sin(way)
                path.append((x, y))
            pen.line(path, fill=fill, width=int(rng.uniform(2, 9)), joint="curve")
    elif motif == "cables":
        # Stays that fan down from a pylon seen from its foot.
        top = (0.5 * N, 0.62 * N)
        for e in (-1, 1):
            for k in range(count * 3):
                reach = (k + 0.5) / (count * 3)
                pen.line([top, (top[0] + e * (0.03 + 1.1 * reach**1.4) * N, -0.02 * N)], fill=paints[-1 if k % 3 else 0], width=3 + int(5 * (1 - reach)))
            pen.polygon([(top[0], top[1] - 0.05 * N), (top[0] + e * 0.07 * N, top[1] + 0.02 * N), (top[0] + e * 0.34 * N, N), (top[0] + e * 0.08 * N, N), (top[0], 0.8 * N)], fill=paints[0])
            pen.polygon([(top[0] + e * 0.07 * N, top[1] + 0.02 * N), (top[0] + e * 0.42 * N, 0.9 * N), (top[0] + e * 0.42 * N, N), (top[0] + e * 0.34 * N, N)], fill=paints[min(1, len(paints) - 1)])
    elif motif == "houndstooth":
        # Woven, not drawn: four dark and four light threads each way in a two-by-two twill.
        thread = 8 * max(1, round(1 / size))
        i, j = np.floor(c.x * thread).astype(int), np.floor(c.y * thread).astype(int)
        dark = np.where((i - j) % 4 < 2, i % 8 < 4, j % 8 < 4)
        im = Image.fromarray(np.where(dark[:, :, None], paints[0], ground).astype("u1"))
    else:
        raise ValueError(f"picture has no motif {motif}")
    threads = 220 if cloth else 128
    weave = np.sin(2 * pi * threads * c.x) * np.sin(2 * pi * threads * c.y)
    a = np.asarray(im, float) + cloud * (0.4 if cloth else 1) + weave[:, :, None] * 2
    # Colour only. Its relief is far too fine to see, and nine prints would fill a pack.
    return dict(a=a)


@recipe
def scan(c, source, gain, contrast=1, rough=(226, 6)):
    """A photographed cloth or veneer with a colour gain."""
    a = c.scan(source + "_diff") * gain
    if contrast != 1:
        a = 128 + (a - 128) * contrast
    r = rough[0] + c.noise(64) * rough[1]
    return dict(a=a, rough=r, ao=247 + c.noise(512) * 5, n=c.scan(source + "_nor_gl"))


def fragments(c, field, count=420):
    """Broken pieces of every size, each with its tone, and the pale seams between them."""
    half = N // 2
    bend = [np.asarray(Image.fromarray((c.noise(8, source=field) * 0.022 + c.noise(40, source=field) * 0.008).astype("f")).resize((half, half))) for _ in "xy"]
    x, y = ((c.x[:half, :half] * 2 + bend[0]) % 1).astype("f"), ((c.y[:half, :half] * 2 + bend[1]) % 1).astype("f")
    near, next_, tone = np.full((half, half), 9, "f"), np.full((half, half), 9, "f"), np.zeros((half, half), "f")
    spots = field.uniform(0, 1, (count, 2))
    grow, tones = field.uniform(0.0, 0.035, count) * (field.uniform(0, 1, count) < 0.3), field.normal(0, 1, count)
    for k in range(count):
        dx, dy = abs(x - spots[k, 0]), abs(y - spots[k, 1])
        d = np.hypot(np.minimum(dx, 1 - dx), np.minimum(dy, 1 - dy)) - grow[k]
        first = d < near
        next_ = np.where(first, near, np.minimum(next_, d))
        tone, near = np.where(first, tones[k], tone), np.where(first, d, near)
    seam = np.exp(-np.maximum(next_ - near, 0) * 330)
    full = lambda a: np.asarray(Image.fromarray(a.astype("f")).resize((N, N), Image.Resampling.BICUBIC))  # noqa: E731
    tone, seam = full(tone), full(seam)
    # The same pieces again at a third of the size fill the large ones, so no single size stands out.
    turns = np.arange(N) * 3 % N
    small_tone, small_seam = (np.roll(a, (N // 5, N // 3), (0, 1))[turns][:, turns] for a in (tone, seam))
    show = np.clip(0.35 + 0.6 * c.noise(6, source=field), 0, 1.2)
    dust = c.noise(48, source=field) * 2 + c.noise(128, source=field) * 3 + c.noise(256, source=field) * 3
    return tone * 3 + small_tone * 4 + dust + (seam * show + small_seam * 0.45 * np.clip(1.1 - show, 0, 1)) * 40


@recipe
def stone(c, base, figure="band", tiles=3, strength=1, relief=True, rows=0):
    """Honed stone. ``vein`` closes into marble figure, ``band`` drifts along a slab, ``cloud`` is concrete.
    ``trowel`` is mottled concrete with short dark drag marks, as printed papers show it. ``breccia``
    is broken stone: fragments of uneven tone in a net of pale veins. ``sweep`` is white marble with
    long veins that cross the slab at a slant and fade, bold at a high ``strength``. ``pietra`` is grey or
    brown marble: soft level drifts with a pale upper edge, crossed by thin, broken, nearly white cracks.

    ``tiles`` stand side by side in one map. ``rows`` sets how many lie above each other, for tiles
    that are not square. ``strength`` pales the figure, for a stone that is nearly plain. A polished slab has no
    ``relief``: it then costs one map in place of three."""
    field = c.source("field_stream", c.name + ".field")
    f = c.octaves(field)
    if figure == "vein":
        v = np.exp(-abs(f) * 22) + 0.25 * np.exp(-abs(f) * 4)
        marks = v * -75
    elif figure == "sweep":
        # A field drawn out one way, then sheared by a whole tile so that it still repeats.
        long = c.noise(2, 5, field) + 0.55 * c.noise(5, 11, field) + 0.2 * c.noise(16, 32, field) + 0.07 * c.noise(64, 128, field)
        body = np.clip(0.25 + 0.55 * c.noise(4, source=field), 0, 1)
        vein = np.exp(-abs(long) * 26) * body + 0.3 * np.exp(-abs(long + 0.25) * 60) + 0.35 * np.exp(-np.maximum(long, 0) * 6) * (long > 0) * body
        vein = np.take_along_axis(vein, (np.arange(N)[None] + np.arange(N)[:, None]) % N, 1)
        marks = vein * -62
    elif figure == "breccia":
        marks = fragments(c, field)
    elif figure == "trowel":
        blot = np.tanh(c.noise(14, 12, field) * 1.6) * 6.5 + c.noise(30, 26, field) * 6 + c.noise(64, 48, field) * 4
        grit = c.noise(120, source=field) * 2.5 + c.noise(256, source=field) * 2.5
        drag = c.noise(20, 5, field) + 0.3 * c.noise(60, 22, field) + 0.13 * c.noise(170, 110, field)
        nick = np.exp(-abs(drag) * 13) * np.clip(c.noise(24, 9, field) - 0.55, 0, 0.8)
        pit = np.clip(c.noise(70, source=field) + 0.5 * c.noise(16, source=field) - 2.4, 0, 1)
        marks = c.noise(4, source=field) * 3 + blot + grit - nick * 62 - pit * 45
    elif figure == "pietra":
        # Level layers, each with a pale torn upper edge, and hair cracks at a slant through them.
        layer = c.noise(4, 2, field) + 0.5 * c.noise(12, 5, field) + 0.2 * c.noise(40, 14, field) + 0.1 * c.noise(110, 50, field)
        within = (layer * 1.1) % 1
        torn = np.exp(-within * 11) * np.clip(0.1 + 0.7 * c.noise(7, 4, field), 0, 1)
        marks = (0.5 - within) * 9 + torn * 26 + c.noise(48, 24, field) * 2 + c.noise(180, source=field) * 2.5
        slant = (np.arange(N)[None] + np.arange(N)[:, None]) % N
        for cells in (4, 7):
            hair = c.noise(cells, 2 * cells, field) + 0.18 * c.noise(4 * cells, 6 * cells, field)
            hair = np.exp(-abs(hair) * 60) * np.clip(c.noise(3 * cells, source=field) * 0.9 - 0.25, 0, 1)
            marks = marks + np.take_along_axis(hair, slant, 1) * 60
    elif figure == "cloud":
        # Trowelled concrete or a paper that shows it: soft patches, and no direction.
        marks = c.noise(3, source=field) * 7 + c.noise(9, source=field) * 5 + c.noise(40, source=field) * 3
    else:
        # Contours of an isotropic field close into loops, so stretch it along the slab.
        drift = (
            c.noise(32, 2, field)
            + 0.6 * c.noise(64, 4, field)
            + 0.3 * c.noise(128, 8, field)
        )
        seam = c.noise(16, 2, field) + 0.5 * c.noise(32, 4, field) + 0.18 * f
        streak = np.exp(-abs(seam) * 34) * np.clip(
            0.55 + 0.6 * c.noise(4, source=field), 0, 1
        )
        marks = drift * 5 + streak * 30
    grout = 0
    if tiles:
        edge = np.minimum(
            abs((c.x * tiles + 0.5) % 1 - 0.5),
            abs((c.y * (rows or tiles) + 0.5) % 1 - 0.5) * tiles / (rows or tiles),
        )
        grout = np.clip(2.3 - edge * 450, 0, 1)
    a = (
        np.array(base) + (c.noise(512) * 3 + (f * 6 + marks) * strength + grout * 33)[:, :, None]
    )
    if not relief:
        return dict(a=a)
    return dict(
        a=a,
        h=f * 0.12 + c.noise(512) * 0.022 - grout * 0.4,
        rough=198 + f * 12 + grout * 45,
        ao=255 - 18 * grout,
    )


@recipe
def combed(c, base, strength=1):
    """Straight-grained or reconstituted veneer: fine lines along the board and no cathedral figure.

    A high ``strength`` gives the bold stripes of a dark striped wood."""
    lean = (c.y + c.noise(3, 2) * 0.004) % 1
    row = (lean * N).astype(int) % N
    lines = sum(c.noise(k, 1)[:, :1] * w for k, w in ((32, 5), (128, 7), (256, 6), (512, 4)))[:, 0]
    a = lines[row] * (0.75 + 0.25 * c.noise(12, 3)) + c.noise(256, 6) * 3 + c.noise(4, 2) * 2
    return dict(a=np.array(base) + (a * strength)[:, :, None])


@recipe
def emulsion(c):
    """Rolled paint: an even tone with faint cloudiness and an orange-peel stipple."""
    a = (
        np.array([255, 255, 255])
        + (c.noise(4) * 1.6 + c.noise(16) * 1.1 + c.noise(512) * 0.7 - 5)[:, :, None]
    )
    h = c.noise(128) * 0.05 + c.noise(256) * 0.07 + c.noise(512) * 0.05
    return dict(a=a, h=h, rough=232 + c.noise(32) * 8 + c.noise(256) * 5)


@recipe
def canvas(c, threads=170):
    """Slubbed threads both ways over a plain weave, with uneven dye."""
    turn = pi * 2 * threads
    warp = np.sin(turn * c.x + c.noise(4, 128) * 2.2) * (0.6 + 0.4 * c.noise(2, 256))
    weft = np.sin(turn * c.y + c.noise(128, 4) * 2.2) * (0.6 + 0.4 * c.noise(256, 2))
    slub = np.maximum(c.noise(6, 300), 0) ** 2 + np.maximum(c.noise(300, 6), 0) ** 2
    a = (
        np.array([232, 232, 232])
        + (
            c.noise(3) * 7
            + c.noise(12) * 4
            + (warp + weft) * 5
            + np.minimum(slub, 3) * 6
            + c.noise(512) * 4
        )[:, :, None]
    )
    h = (warp * weft) * 0.22 + np.minimum(slub, 3) * 0.3 + c.noise(512) * 0.1
    return dict(a=a, h=h, rough=240 + c.noise(64) * 8, ao=238 + (warp * weft) * 14)


@recipe
def quilt(c, stitches=20):
    """A quilted cover with diamond stitching."""
    turn = pi * stitches
    s = (np.sin(turn * (c.x + c.y)) * np.sin(turn * (c.x - c.y))) ** 2
    return dict(
        a=np.array([223, 222, 217])
        + ((s**0.28) * 24 + c.noise(512) * 5)[:, :, None],
        h=s**0.32 * 1.5 + c.noise(512) * 0.04,
        rough=235,
        ao=232 + s**0.3 * 22,
    )


@recipe
def panorama(c, source, longitude=0.5):
    """A perspective crop of a panorama, for a television picture."""
    im = c.image(source)
    u, t = np.meshgrid(np.linspace(-1, 1, 960), np.linspace(-0.5625, 0.5625, 540))
    return dict(
        a=np.array(im)[
            ((0.5 + np.arctan2(t, np.hypot(u, 1)) / pi) * im.height).astype(int),
            (((longitude + np.arctan(u) / (2 * pi)) % 1) * im.width).astype(int),
        ]
    )


CONTROL = ("recipe", "stream", "wear_stream", "field_stream", "stripe_stream")


def assets_of(spec):
    """The pinned assets one map reads."""
    source = spec.get("source")
    if not source:
        return []
    if spec["recipe"] == "panorama":
        return [source]
    return [source + "_diff", source + "_nor_gl"]


def fingerprint(name, spec):
    """Changes when the recipe code, its parameters or its sources change."""
    code = sha256(Path(__file__).read_bytes()).hexdigest()
    text = json.dumps([name, spec, code], sort_keys=True)
    return sha256(text.encode()).hexdigest()


def render(maps, folder, assets):
    """Write every map that ``folder`` does not already hold in this exact form.

    ``assets(name)`` returns the verified path of a pinned scan."""
    folder.mkdir(parents=True, exist_ok=True)
    ledger = folder / "maps.json"
    known = json.loads(ledger.read_text()) if ledger.exists() else {}
    marks = {name: fingerprint(name, spec) for name, spec in maps.items()}
    stale = [
        name
        for name in maps
        if known.get(name) != marks[name] or not (folder / (name + ".jpg")).exists()
    ]

    def draw(name):
        spec = maps[name]
        c = Canvas(name, spec, assets)
        parts = RECIPES[spec["recipe"]](
            c, **{k: v for k, v in spec.items() if k not in CONTROL}
        )
        if set(parts) == {"a"}:
            write(folder, name, parts["a"])
            for other in ("N", "ORM"):
                (folder / f"{name}{other}.jpg").unlink(missing_ok=True)
        else:
            pack(
                folder,
                name,
                parts["a"],
                parts.get("h"),
                parts["rough"],
                parts.get("ao", 255),
                parts.get("n"),
            )

    with ThreadPoolExecutor(WORKERS) as pool:
        list(pool.map(draw, stale))
    ledger.write_text(json.dumps(known | marks, indent=1, sort_keys=True))
    return stale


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
    made = {}

    def put(path, size, vram, mips=True):
        kind = kind_of(path.name)
        out = target / (path.stem + (path.suffix if not tier else ".png"))
        if tier and kind != "probe":
            shrink(path, out, size, kind)
        else:
            out.write_bytes(path.read_bytes())
        (target / (out.name + ".import")).write_text(recipe_file(kind, vram, mips))
        made[out.name] = dict(kind=kind, vram=vram)

    for name, known in maps.items():
        size = plan["hero" if name in heroes else "size"]
        put(source / f"{name}.jpg", size, plan["vram"])
        if known["normal"]:
            put(source / f"{name}N.jpg", size // 2 if name in softer else size, plan["vram"])
        if "rough" in known and plan["orm"] and not known["flat"]:
            put(source / f"{name}ORM.jpg", size, plan["vram"])
    if (source / "exterior.png").exists():
        put(source / "exterior.png", plan["exterior"], plan["vram"])
    probes = source / f"probe{plan['probe']}" if tier else source / "probe128"
    for path in sorted(probes.glob("probe*.png")):
        # Reflections are data with their own levels: no blocks, no mips, no surprises.
        put(path, 0, None, mips=False)
    return made
