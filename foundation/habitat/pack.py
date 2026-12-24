"""The light pages of a home: the shared atlas (foundation/atum/roomlight), and what only a home knows."""

import numpy as np

from foundation.atum.roomlight import atlas
from foundation.atum.roomlight.atlas import *  # noqa: F403

# Finishes that a room's shell is made of. They get the most texels.
STRUCTURE = ("emulsion", "honed_tile", "plank", "herringbone", "carpet")

# Beside an LED strip a few texels are a thousand times brighter than the ceiling above them.
# One scale serves a whole page, so they would leave the ceiling six of its 255 codes, and it
# would show as patches with hard edges. Lamps and pools are taken as they are up to the first
# number and never pass the second, which is white on any screen.
KNEE = {atlas.LAMP: (0.6, 1.5), atlas.POOL: (1.0, 2.0)}


def tame(light):
    """The same light, its glare bent under the limit of its channel.

    A page holds the brightest colour of a mixed light, so amber counts for more than white."""
    out, peak = light.copy(), atlas.brightest(light)
    for channel, (knee, limit) in KNEE.items():
        shown = peak[:, channel]
        over, room = np.maximum(shown - knee, 0), limit - knee
        bent = np.minimum(shown, knee) + room * over / (over + room)
        out[:, channel] *= bent / np.maximum(shown, 1e-9)
    return out


def grain(w, h):
    """An even spread of thresholds between 0 and 1 (interleaved gradient noise), three of them."""
    y, x = np.mgrid[:h, :w].astype("f8")
    lift = np.array([0.0, 5.588238, 11.176476])
    x, y = x[..., None] + lift, y[..., None] + lift
    return (52.9829189 * ((0.06711056 * x + 0.00583715 * y) % 1)) % 1


def repaint(charts, light, starts, tier, spec, pages):
    """The pages of one tier with their glare bent, and between two codes a mix of both.

    A chart's outer texels are rounded, because they must equal those across the seam."""
    light = tame(light)
    made = atlas.paint(charts, light, starts, tier, spec, pages)
    peak = atlas.brightest(light)[:, [atlas.SKY, atlas.LAMP, atlas.POOL]]
    for i, c in enumerate(charts):
        w, h = c.samples(tier)
        if min(w, h) < 5:
            continue
        x, y = c.rect[tier]
        page = made[c.page]
        raw = peak[starts[i] : starts[i] + w * h].reshape(h, w, 3) / np.array(page["scale"])
        code = np.sqrt(np.clip(raw, 0, 1)) * 255
        # Exact values, black above all, stay as they are.
        mixed = np.minimum(np.floor(code + np.clip(grain(w, h), 0.02, 0.98)), 255).astype("u1")
        page["light"][y + 1 : y + h - 1, x + 1 : x + w - 1, :3] = mixed[1:-1, 1:-1]
    return made


def stage(source, target):
    """Put one tier's pages into a project, lossless, linear and without mips."""
    from foundation.materials import surface

    made = {}
    target.mkdir(parents=True, exist_ok=True)
    for path in sorted(source.glob("*.png")):
        (target / path.name).write_bytes(path.read_bytes())
        (target / f"{path.name}.import").write_text(surface.recipe_file("data", None, mips=False))
        made[path.name] = dict(kind="light", vram=None)
    return made
