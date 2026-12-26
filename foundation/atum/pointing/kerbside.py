"""Cars parked along the kerb, read off an aerial photograph, with where they stand, how long they are and of what colour.

    python3 -m tools.measuring.kerbside plan.json marks.json            everything found, as marks for along.py
    python3 -m tools.measuring.kerbside plan.json marks.json sheets/    and pictures of the kerbs with what was found drawn over them

plan.json is one of along.py, with its photo, step, line, from and zero, and besides:
  paint   metres from the middle of the road to the painted line at its edge, the same on both sides. The middle is where both lines are, so a line off
          the map that lies a metre beside the real road does no harm. Leave it out and the line is the middle
  kerbs   [{"side": "left" or "right", "road": metres from the middle to where the parking lane begins, "kerb": to the kerb}, ...], as seen going along the line
  drop    [[s, side], ...], found things that are no cars, each by a point within them
  add     [{"s", "side", "long"}, ...], cars that it did not find. What was found in their place goes. `off` and `colour` if you know better
  skip    [[from, to, side], ...], where nobody parks, such as a junction

A mark has `s` along the line, `off` from the middle of the road (or from the line, without `paint`), + to the left, `long` and `colour`, the paint as sRGB with the light of the day taken out, or none where the car lies in
shade. `turn` is 180 on the left and 0 on the right, as people park who drive on the right: say `"drive": "left"` for the other half of the world.

It looks for bodies 3.9 to 6.4 m long and 1.4 m wide that are unlike bare tar, end where they end, and have none of it towards the road. Bare tar is what is even, neither black nor
white, nearby. A crown of leaves is thrown out for its green. The shadow of a house looks like a row of black cars, and so does a hedge at night: look at the sheets, and drop them.
Places are good to a metre along the road and a third of one across: a car's own shadow looks like more of it. Silver on pale concrete is hardly to be seen, and is missed: `add` it.
The photograph wants 0.3 m a pixel or finer. A car there is fifteen by six.
"""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage

from tools.measuring import along
from tools.measuring.scattered import light, srgb

FINE = along.FINE
LONG = (3.9, 6.4)
SIDES = {"left": 1, "right": -1}
# Worn tar is a little warmer than grey.
TAR = np.array([0.106, 0.1, 0.09])
LUMA = np.array([0.2126, 0.7152, 0.0722])


def strip_of(plan, here, line, wide):
    """The photograph beside the whole line, pulled straight."""
    photo, corner, step = along.taken(plan, here, line, wide)
    return np.concatenate([along.straight(photo, corner, step, line, first, min(200, line.length - first), wide) for first in np.arange(0, line.length - 1, 200)], 1)


def key(plan, here, line, wide):
    """Another photograph, line or width is another strip."""
    shot = json.loads((here / plan["photo"]).read_text())
    # A file of one's own can become another one under the same name.
    files = [Path(one) for one in ([shot["photo"]] if isinstance(shot["photo"], str) else shot["photo"])]
    own = [[one.stat().st_size, one.stat().st_mtime_ns] for one in files if one.is_file()]
    of = [shot, own, plan.get("step", 0.3), wide, [list(p[:2]) for p in line.coords]]
    return hashlib.sha256(json.dumps(of, sort_keys=True).encode()).hexdigest()[:12]


def middle(strip, wide, paint):
    """How far to the left of the line the road's middle lies, for each column: halfway between its painted edges."""
    off, light_ = wide - (np.arange(len(strip)) + 0.5) / FINE, strip.mean(-1)
    n, seen, at = strip.shape[1], [], np.arange(0, strip.shape[1], 20 * FINE)
    tries = np.arange(-1.5, 1.51, 0.05)
    for i in at:
        row = np.median(light_[:, max(0, i - 30 * FINE): i + 30 * FINE], 1)
        value = lambda o: np.interp(o, off[::-1], row[::-1])
        # A painted line is brighter than what lies half a metre to either side.
        bright = [sum(value(m + g * paint) - (value(m + g * paint + 0.6) + value(m + g * paint - 0.6)) / 2 for g in (1, -1)) for m in tries]
        seen.append((tries[int(np.argmax(bright))], max(bright)))
    found, sure = np.array(seen).T
    # Where there is no paint, the next place that has some knows better.
    good = sure > max(0.35 * np.median(sure), 2)
    if not good.any(): raise SystemExit("No painted lines to be seen: leave out `paint`, and the line itself is the middle")
    found = np.interp(np.arange(len(at)), np.flatnonzero(good), found[good])
    return np.interp(np.arange(n), at, ndimage.gaussian_filter1d(ndimage.median_filter(found, 5, mode="nearest"), 1, mode="nearest"))


def lane(strip, wide, mid, side, near, far):
    """The strip between two distances from the middle of the road, the nearer first."""
    out = np.arange(near, far, 1 / FINE)
    row = np.rint((wide - (mid[None] + side * out[:, None])) * FINE - 0.5).astype(int)
    return out, strip[row.clip(0, len(strip) - 1), np.arange(strip.shape[1])[None]].astype("f4")


def tar(band):
    """The logarithm of how light bare tar is, for each column, and its tint."""
    lum = band.mean(-1)
    log = np.log(lum + 12)
    rough = np.hypot(ndimage.sobel(log, 0), ndimage.sobel(log, 1)) / 8
    calm = (ndimage.maximum_filter(rough, 5) < 0.05) & (lum > 48) & (lum < 165)
    n, here = band.shape[1], np.full(band.shape[1], np.nan)
    for i in range(0, n, FINE):
        for reach in (12, 25, 50):
            part = slice(max(0, i - reach * FINE), i + reach * FINE)
            if calm[:, part].sum() > reach * FINE * 2:
                here[i] = np.median(log[:, part][calm[:, part]])
                break
    known = ~np.isnan(here)
    if not known.any(): raise SystemExit("No bare tar to be seen along this kerb")
    tint = (band[..., 0] - band[..., 2]) / (lum + 1)
    return log, rough, np.interp(np.arange(n), np.flatnonzero(known), here[known]), np.median(tint[calm]), calm


def cars(strip, wide, mid, side, road, kerb):
    """[(from, to, how far out its middle is), ...] in columns, those that together explain the picture best."""
    out, band = lane(strip, wide, mid, side, road - 0.9, kerb + 0.8)
    log, rough, bare, tint, calm = tar(band)
    lum = band.mean(-1)
    odd = np.clip((np.abs(log - bare[None]) - 0.22) / 0.35, 0, 1) * 0.8 + np.clip(rough / 0.12, 0, 1) * 0.25
    # A red or a blue car can be just as light as tar.
    dyed = np.abs((band[..., 0] - band[..., 2]) / (lum + 1) - tint)
    odd = np.maximum(odd, np.clip((dyed - 0.5) / 0.3, 0, 1) * 0.6) + np.clip((dyed - 0.18) / 0.2, 0, 1) * 0.4
    odd = ndimage.gaussian_filter1d(odd, 1.2, axis=1)
    green = np.clip((band[..., 1] - np.maximum(band[..., 0], band[..., 2])) / (lum + 8) - 0.03, 0, 0.2) * 6
    where, value = np.arange(road + 0.9, kerb - 0.75, 0.15), []
    for middle_ in where:
        body, before = np.abs(out - middle_) < 0.7, (out > middle_ - 1.7) & (out < middle_ - 1.15)
        value.append(odd[body].mean(0) - 0.7 * odd[before].mean(0) - 1.2 * ndimage.gaussian_filter1d(green[body].mean(0), 4))
    value = np.stack(value)
    n, gap = value.shape[1], int(0.4 * FINE)
    long = np.arange(int(LONG[0] * FINE), int(LONG[1] * FINE))
    usual = -(((long / FINE - 4.75) / 0.6) ** 2) * 1.2
    total = np.concatenate([np.zeros((len(where), 1)), np.cumsum(value - 0.36, 1)], 1)
    best, came = np.zeros(n + 1), [None] * (n + 1)
    for i in range(1, n + 1):
        best[i] = best[i - 1]
        fits = long[long <= i]
        if not len(fits): continue
        begin = i - fits
        # Behind it and before it there is less than on it.
        ends = -(value[:, min(i, n - 1)][:, None] + value[:, np.maximum(begin - 1, 0)]) * 4.5
        score = best[np.maximum(begin - gap, 0)][None] + total[:, i][:, None] - total[:, begin] + usual[None, : len(fits)] + ends - 2.4
        k = np.unravel_index(np.argmax(score), score.shape)
        if score[k] > best[i]: best[i], came[i] = score[k], (int(fits[k[1]]), float(where[k[0]]))
    found, i = [], n
    while i > 0:
        if came[i]:
            found.append((i - came[i][0], i, came[i][1]))
            i = max(i - came[i][0] - gap, 0)
        else: i -= 1
    return found[::-1]


def tone(strip, wide, mid, side, first, last, off):
    """What a car's roof and bonnet give back against bare tar, which gives back a tenth of the light, and how white they are in the photograph. None for a car in the shade."""
    out, band = lane(strip, wide, mid, side, off - 0.55, off + 0.56)
    seen = band[:, first + 2: max(last - 2, first + 3)].reshape(-1, 3)
    around = lane(strip, wide, mid, side, off - 3.0, off + 0.8)[1][:, max(0, first - 60): last + 60]
    lum = around.mean(-1)
    bare = light(around[(lum > 48) & (lum < 165)])
    if len(bare) < 50: return None
    some = seen[seen.mean(1) >= np.percentile(seen.mean(1), 45)]
    return np.median(light(some), 0) / np.median(bare, 0) * TAR, float(np.median(some.max(1)))


def colours(found, near=24):
    """The paint of every car, from what `tone` saw. Clear varnish mirrors the sky into the lens: the darkest cars show little else, so that much is taken off all of them. Most light cars are white or silver: the middle of the nearest ones is the photograph's own cast there. What is too bright for the photograph has lost its colour, and a faint tint is no paint."""
    seen = [one for one in found if one.get("tone")]
    if seen:
        paints = np.array([one["tone"][0] for one in seen])
        paints = np.maximum(paints - np.percentile(paints, 5, axis=0) * 0.9, 0.004)
        grey = paints @ LUMA
        at = np.array([one["s"] for one in seen])
        pale = np.flatnonzero(grey > 0.2)
    for i, one in enumerate(seen):
        bright = one["tone"][1]
        paint, lum = paints[i], grey[i]
        if len(pale) >= 5:
            by = pale[np.argsort(np.abs(at[pale] - at[i]))[:near]]
            paint = paint / np.median(paints[by] / grey[by, None], 0)
            paint = paint * lum / (paint @ LUMA)
        strong = 1 - paint.min() / paint.max()
        kept = np.clip((248 - bright) / 40, 0, 1) * np.clip((strong - 0.15) / 0.25, 0, 1)
        # Under this much light a dark car's tint is the noise of the picture.
        kept *= np.clip((lum - 0.008) / 0.02, 0, 1)
        one["colour"] = srgb(np.clip(lum + (paint - lum) * kept, 0.004, 0.86))
    for one in found: one.pop("tone", None)


def marks(plan, strip, wide):
    n = strip.shape[1]
    painted = "paint" in plan
    mid = middle(strip, wide, plan["paint"]) if painted else np.zeros(n)
    found, right = [], plan.get("drive", "right") == "right"
    for kerb in plan["kerbs"]:
        name, side = kerb["side"], SIDES[kerb["side"]]
        rows = [[a / FINE, b / FINE, off, None] for a, b, off in cars(strip, wide, mid, side, kerb["road"], kerb["kerb"])]
        for s, of in plan.get("drop", []):
            if of != name: continue
            hit = [row for row in rows if row[0] <= s <= row[1]]
            if not hit: raise SystemExit(f"Nothing to drop at {s} on the {of}")
            rows.remove(hit[0])
        for a, b, of in plan.get("skip", []):
            if of == name: rows = [row for row in rows if row[1] <= a or row[0] >= b]
        for one in plan.get("add", []):
            if one["side"] != name: continue
            a, b = one["s"] - one.get("long", 4.7) / 2, one["s"] + one.get("long", 4.7) / 2
            if not 0 <= one["s"] <= n / FINE: raise SystemExit(f"Nothing to add at {one['s']} on the {name}: the picture has {n / FINE:.0f} m")
            rows = [row for row in rows if row[1] <= a + 0.8 or row[0] >= b - 0.8]
            rows.append([a, b, one.get("off", kerb["kerb"] - 1.1), one.get("colour")])
        for a, b, off, known in rows:
            # One that stands across the end of the picture is seen in part.
            i, j = max(round(a * FINE), 0), min(round(b * FINE), n)
            dye = {"colour": known} if known else {"tone": tone(strip, wide, mid, side, i, j, off)}
            found.append({"s": round((a + b) / 2, 1), "off": round(side * off, 2), "turn": 180 if (side > 0) == right else 0, "long": round(b - a, 1), "side": name} | dye)
    colours(found)
    return sorted(found, key=lambda one: (one["s"], one["off"])), mid


def draw(plan, strip, wide, mid, found, folder, row=145, big=13):
    from PIL import Image, ImageDraw
    folder.mkdir(parents=True, exist_ok=True)
    rows, made = [], []
    for first in range(0, strip.shape[1] // FINE + 1, row):
        for kerb in plan["kerbs"]:
            out, band = lane(strip, wide, mid, SIDES[kerb["side"]], kerb["road"] - 0.6, kerb["kerb"] + 0.6)
            part = band[:, first * FINE: (first + row) * FINE]
            if part.shape[1] < 2: continue
            picture = Image.fromarray(part.astype("u1")).resize((part.shape[1] * big // FINE, len(out) * big // FINE), Image.BICUBIC)
            pen = ImageDraw.Draw(picture)
            for one in found:
                if one["side"] != kerb["side"] or not first <= one["s"] < first + row: continue
                x, y = (one["s"] - first) * big, (abs(one["off"]) - out[0]) * big
                pen.rectangle([x - one["long"] / 2 * big, y - 0.9 * big, x + one["long"] / 2 * big, y + 0.9 * big], outline=(255, 230, 0))
            for s in range(first, first + row, 10):
                pen.line([((s - first) * big, 0), ((s - first) * big, 5)], fill=(255, 0, 0))
                if s % 50 == 0 or s == first: pen.text(((s - first) * big + 2, 0), f"{s} {kerb['side']}" if s == first else str(s), fill=(255, 0, 0))
            rows.append(picture)
    for k in range(0, len(rows), 20):
        some = rows[k: k + 20]
        sheet = Image.new("RGB", (row * big, sum(one.height + 3 for one in some)))
        y = 0
        for one in some:
            sheet.paste(one, (0, y))
            y += one.height + 3
        made.append(folder / f"kerbside-{len(made)}.png")
        sheet.save(made[-1])
    return made


if __name__ == "__main__":
    if len(sys.argv) not in (3, 4): raise SystemExit(__doc__)
    file = Path(sys.argv[1])
    plan = json.loads(file.read_text())
    line, wide = along.line_of(plan, file.parent), max(kerb["kerb"] for kerb in plan["kerbs"]) + 4
    # The network is slow and the photograph stays the same.
    kept = Path(sys.argv[3]) / f"strip-{key(plan, file.parent, line, wide)}.npy" if len(sys.argv) == 4 else None
    if kept and kept.exists(): strip = np.load(kept)
    else:
        strip = strip_of(plan, file.parent, line, wide)
        if kept:
            kept.parent.mkdir(parents=True, exist_ok=True)
            np.save(kept, strip)
    found, mid = marks(plan, strip, wide)
    Path(sys.argv[2]).write_text("[\n" + ",\n".join(" " + json.dumps(one) for one in found) + "\n]\n")
    print(f"{len(found)} cars: " + ", ".join(f"{sum(one['side'] == kerb['side'] for one in found)} on the {kerb['side']}" for kerb in plan["kerbs"]))
    if kept:
        for one in draw(plan, strip, wide, mid, found, kept.parent): print(one)
