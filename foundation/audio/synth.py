"""Make every sound the player uses, from numbers alone. No recording, no licence.

    python -m foundation.audio.synth <folder>

Writes ``audio.json`` and two containers beside it. ``audio_ogg.bin`` holds Ogg Vorbis and
is what players use. ``audio_wav.bin`` holds the same clips as shorter, lower-rate 16-bit
PCM, for browsers that cannot decode Vorbis (Safari before 18.4). The manifest gives each
clip's byte range in both, its loop points and its playing level.

The same numpy and ffmpeg give the same bytes: noise is seeded per clip, and the Ogg stream
serial, which ffmpeg would draw at random, is fixed with ``-bitexact``. Loops are built as
periodic noise with a margin either side, so the loop points are seamless even though a
lossy encoder disturbs the first and last block.

A level in a file says nothing about what is heard. A phone's speaker gives almost nothing
below 400 Hz, and the ear little more, so levels are given as ``heard``: weighed for both.
The gain follows from that. A clip that would need more than ``LOUDEST`` lacks sound a phone
can play, and is refused.
"""

import argparse
import io
import json
import os
import subprocess
import wave
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
from zlib import crc32

import numpy as np

SCHEMA = "mirasa.audio/1"
OGG_LIMIT = 500_000
WAV_LIMIT = 700_000
SURFACES = ("wood", "tile", "stone", "balcony")
TAKES = 4
MARGIN = 0.1  # seconds of loop repeated before and after the loop points
LEVEL = -23.0  # dBFS RMS of every stored loop
QUALITY = 1
LOUDEST = 0.75  # highest peak a clip may play at, so that a few together do not clip


def rng(name):
    return np.random.default_rng(crc32(name.encode()))


def decibels(x):
    return 20 * np.log10(max(float(np.sqrt(np.mean(np.square(x)))), 1e-9))


def heard(x, rate):
    """Level in dBFS of the loudest 50 ms, A-weighted, out of a phone's speaker."""
    x = x.mean(axis=1) if x.ndim > 1 else x
    f = np.maximum(np.fft.rfftfreq(len(x), 1 / rate), 1.0)
    ear = 1.2589 * 12194**2 * f**4 / (f**2 + 20.6**2) / (f**2 + 12194**2)
    ear /= np.sqrt((f**2 + 107.7**2) * (f**2 + 737.9**2))
    speaker = 1 / np.sqrt(1 + (400 / f) ** 8)
    y = np.fft.irfft(np.fft.rfft(x) * ear * speaker, len(x))
    n = round(0.05 * rate)
    return 10 * np.log10(max(np.convolve(y**2, np.ones(n) / n, "valid").max(), 1e-12))


# ---------- building blocks ----------


def noise(gen, n, rate, shape):
    """Periodic noise of n samples whose spectrum follows ``shape(frequency)``."""
    f = np.fft.rfftfreq(n, 1 / rate)
    spectrum = shape(np.maximum(f, 1.0)) * np.exp(2j * np.pi * gen.random(len(f)))
    spectrum[0] = 0
    x = np.fft.irfft(spectrum, n)
    return x / np.sqrt(np.mean(x**2))


def band(low, high, slope=2):
    """A smooth band-pass, ``slope`` poles each side."""
    return lambda f: 1 / np.sqrt(1 + (low / f) ** (2 * slope)) / np.sqrt(1 + (f / high) ** (2 * slope))


def ring(t, frequency, decay, phase=0.0):
    return np.where(t >= 0, np.exp(-np.maximum(t, 0) / decay) * np.sin(2 * np.pi * frequency * t + phase), 0)


def burst(gen, t, at, attack, decay, rate, shape):
    s = t - at
    env = np.where(s < 0, 0, (1 - np.exp(-np.maximum(s, 0) / attack)) * np.exp(-np.maximum(s, 0) / decay))
    return env * noise(gen, len(t), rate, shape)


def swell(gen, n, terms=4):
    """A slow periodic gain between about 0.5 and 1.5, for wind and traffic."""
    t = np.arange(n) / n * 2 * np.pi
    x = sum(np.sin(k * t + gen.random() * 6.3) / k for k in range(1, terms + 1))
    return 1 + 0.5 * x / np.abs(x).max()


# ---------- clips ----------


def room(gen, n, rate):
    # An occupied flat with the windows shut: ventilation, a fridge two rooms away.
    x = noise(gen, n, rate, lambda f: band(45, 240)(f) / np.sqrt(f)) * swell(gen, n, 2) ** 0.3
    return x + 0.4 * noise(gen, n, rate, band(400, 1300, 1))


def bath(gen, n, rate):
    # Smaller and harder: the extractor's blades and a brighter hiss.
    x = 0.8 * noise(gen, n, rate, band(110, 420)) + 0.34 * noise(gen, n, rate, band(900, 2600, 1))
    t = np.arange(n) / rate
    whole = lambda f: round(f * n / rate) * rate / n  # noqa: E731  whole cycles per loop
    return x + 0.12 * np.sin(2 * np.pi * whole(118) * t) + 0.05 * np.sin(2 * np.pi * whole(236) * t)


def breeze(gen, n, rate):
    # Air past a high rail, with the city as a low bed far below. Stereo.
    low = noise(gen, n, rate, lambda f: band(40, 180)(f) / np.sqrt(f))
    sides = []
    for _ in range(2):
        air = noise(gen, n, rate, lambda f: band(160, 900, 1)(f) / np.sqrt(f)) * swell(gen, n, 5)
        leaves = noise(gen, n, rate, band(1500, 4200, 1)) * swell(gen, n, 6) ** 2
        sides.append(0.55 * low + 0.8 * air + 0.10 * leaves)
    return np.stack(sides, axis=1)


def tap(gen, n, rate):
    # A thin stream on ceramic: hiss, and bubbles ringing at scattered pitches.
    x = 0.7 * noise(gen, n, rate, band(900, 5200, 1))
    drops = np.zeros(n)
    t = np.arange(int(0.05 * rate)) / rate
    for _ in range(int(70 * n / rate)):
        at = gen.integers(n)
        drop = ring(t, gen.uniform(500, 2300), gen.uniform(0.004, 0.014)) * gen.uniform(0.2, 1)
        drops[(at + np.arange(len(t))) % n] += drop
    return x + 0.8 * drops / np.sqrt(np.mean(drops**2)) * 0.6


def shower(gen, n, rate):
    x = noise(gen, n, rate, band(500, 5600, 1)) * (0.93 + 0.07 * swell(gen, n, 9))
    return x + 0.35 * noise(gen, n, rate, band(120, 420))


def step(gen, t, rate, surface):
    """Heel, then sole. Socks and slippers indoors, so nothing clicks."""
    second = gen.uniform(0.055, 0.075)
    tune = gen.uniform(0.94, 1.06)
    if surface == "wood":
        # A floating floor: a hollow thump under a soft tap.
        x = 0.5 * ring(t, 92 * tune, 0.030) + 0.34 * ring(t, 187 * tune, 0.021)
        # The knock of the board itself, which is all that a phone can play of it.
        x += 0.34 * ring(t, 455 * tune, 0.013) + 0.16 * ring(t, 760 * tune, 0.008)
        x += 0.34 * burst(gen, t, 0, 0.002, 0.012, rate, band(350, 1700))
        x += 0.18 * ring(t - second, 118 * tune, 0.022) + 0.12 * ring(t - second, 520 * tune, 0.010)
        return x + 0.20 * burst(gen, t, second, 0.004, 0.022, rate, band(450, 2400))
    if surface == "tile":
        x = 0.55 * ring(t, 128 * tune, 0.014) + 0.5 * burst(gen, t, 0, 0.001, 0.009, rate, band(700, 3200))
        x += 0.10 * ring(t, 1240 * tune, 0.010)
        return x + 0.30 * burst(gen, t, second, 0.003, 0.018, rate, band(900, 4200))
    if surface == "stone":
        x = 0.7 * ring(t, 104 * tune, 0.016) + 0.36 * burst(gen, t, 0, 0.001, 0.013, rate, band(400, 2100))
        return x + 0.24 * burst(gen, t, second, 0.004, 0.026, rate, band(600, 2800))
    # Balcony: outdoor tile with grit under the sole.
    x = 0.45 * ring(t, 122 * tune, 0.013) + 0.4 * burst(gen, t, 0, 0.001, 0.010, rate, band(600, 2900))
    grit = burst(gen, t, second * 0.5, 0.012, 0.045, rate, band(2200, 6500, 1))
    return x + 0.26 * grit * (0.4 + 0.6 * (gen.random(len(t)) > 0.55))


def latch(gen, t, rate):
    x = np.zeros(len(t))
    for at, gain, pitch in ((0.0, 0.7, 1), (0.055, 1.0, 0.86)):
        s = t - at
        x += gain * (0.5 * ring(s, 2150 * pitch, 0.006) + 0.35 * ring(s, 960 * pitch, 0.011))
        x += gain * 0.6 * ring(s, 170, 0.020)
        x += gain * 0.5 * burst(gen, t, at, 0.0005, 0.004, rate, band(800, 5000))
    return x


def roll(gen, t, rate):
    # Rollers in an aluminium track, then the soft stop.
    long = t[-1]
    env = np.clip(t / 0.10, 0, 1) * np.clip((long * 0.86 - t) / 0.16, 0, 1)
    x = env * noise(gen, len(t), rate, band(130, 900, 1)) * (0.75 + 0.25 * np.sin(2 * np.pi * 23 * t))
    x += 0.35 * env * noise(gen, len(t), rate, band(1400, 3600, 1))
    s = t - long * 0.84
    return x + 1.4 * ring(s, 96, 0.035) + 0.7 * burst(gen, t, long * 0.84, 0.001, 0.02, rate, band(200, 1800))


def swish(gen, t, rate):
    long = t[-1]
    env = np.sin(np.pi * np.clip(t / long, 0, 1)) ** 1.4
    x = env * noise(gen, len(t), rate, band(900, 5200, 1))
    hooks = sum(ring(t - at, gen.uniform(2600, 3800), 0.007) for at in np.linspace(0.08, long * 0.8, 9))
    return x + 0.16 * hooks


# name: maker, seconds, Vorbis rate, PCM seconds and rate, level at the ear in dBFS
# The three beds are what a quiet home sounds like, and nobody should notice them: ``room`` is ventilation and
# a fridge, ``bath`` an extractor, ``breeze`` the street. Good headphones play the low half that a phone's
# speaker drops, so a bed that a phone brings out clearly is a loud hum in them.
LOOPS = {
    "room": (room, 8.0, 16000, 4.0, 8000, -56),
    "bath": (bath, 8.0, 16000, 4.0, 8000, -50),
    "breeze": (breeze, 12.0, 22050, 4.0, 11025, -32),
    "tap": (tap, 3.0, 22050, 1.6, 16000, -25),
    "shower": (shower, 4.0, 22050, 1.8, 16000, -22),
}
# name: maker, seconds, Vorbis rate, PCM rate, stored peak, level at the ear in dBFS
SHOTS = {
    "latch": (latch, 0.22, 32000, 16000, 0.7, -25),
    "roll": (roll, 0.95, 32000, 11025, 0.7, -25),
    "swish": (swish, 0.90, 32000, 11025, 0.6, -28),
} | {
    f"step_{s}_{i}": (lambda g, t, r, s=s: step(g, t, r, s), 0.26, 32000, 16000, 0.7, -28)
    for s in SURFACES
    for i in range(TAKES)
}
def gain(name, x, rate, level):
    """What brings a clip to ``level`` at the ear, in dB."""
    db = round(float(level - heard(x, rate)), 1)
    peak = np.abs(x).max() * 10 ** (db / 20)
    if peak > LOUDEST:
        raise ValueError(f"{name} would peak at {peak:.2f} to be heard at {level} dBFS: it is too low or too short")
    return db


def make_loop(name, seconds, rate):
    n = round(seconds * rate)
    x = LOOPS[name][0](rng(name), n, rate)
    x = x * 10 ** ((LEVEL - decibels(x)) / 20)
    margin = round(MARGIN * rate)
    return np.take(x, np.arange(-margin, n + margin), axis=0, mode="wrap")


def make_shot(name, rate):
    maker, seconds, *_, peak, _ = SHOTS[name]
    t = np.arange(round(seconds * rate)) / rate
    x = maker(rng(name), t, rate)
    x = x * np.clip((t[-1] - t) / 0.02, 0, 1)
    return x * peak / np.abs(x).max()


# ---------- containers ----------


def pcm(x, rate):
    samples = (np.clip(x, -1, 1) * 32767).round().astype("<i2")
    out = io.BytesIO()
    with wave.open(out, "wb") as f:
        f.setnchannels(1 if x.ndim == 1 else x.shape[1])
        f.setsampwidth(2)
        f.setframerate(rate)
        f.writeframes(samples.tobytes())
    return out.getvalue()


def vorbis(x, rate):
    # ffmpeg's own Vorbis encoder is stereo only, so a mono clip is stored twice and the
    # coupling makes the second copy nearly free. Its own upmix would lose 3 dB.
    x = np.stack([x, x], axis=1) if x.ndim == 1 else x
    run = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "wav", "-i", "pipe:0", "-map_metadata", "-1"]
        + ["-c:a", "vorbis", "-strict", "-2", "-q:a", str(QUALITY)]
        + ["-fflags", "+bitexact", "-flags:a", "+bitexact", "-f", "ogg", "pipe:1"],
        input=pcm(x, rate),
        capture_output=True,
    )
    if run.returncode or run.stdout[:4] != b"OggS":
        raise RuntimeError(f"ffmpeg could not write Ogg Vorbis: {run.stderr.decode()[-300:]}")
    return run.stdout


def _render_loop(entry):
    name, (_, seconds, rate, short, small, level) = entry
    x, y = make_loop(name, seconds, rate), make_loop(name, short, small)
    item = dict(
        loop=dict(ogg=[MARGIN, MARGIN + seconds], wav=[MARGIN, MARGIN + short]),
        gain_db=gain(name, x, rate, level),
    )
    return name, item, vorbis(x, rate), pcm(y, small)


def _render_shot(entry):
    name, (_, _, rate, small, _, level) = entry
    x = make_shot(name, rate)
    return name, dict(gain_db=gain(name, x, rate, level)), vorbis(x, rate), pcm(make_shot(name, small), small)


def render():
    """Return the manifest and the two containers."""
    clips, ogg, wav = {}, bytearray(), bytearray()

    def store(name, item, first, second):
        for key, blob, data in (("ogg", ogg, first), ("wav", wav, second)):
            item[key] = [len(blob), len(data)]
            blob.extend(data)
        clips[name] = item

    workers = min(4, os.cpu_count() or 2)
    with ThreadPoolExecutor(workers) as pool:
        loop_rows = list(pool.map(_render_loop, LOOPS.items()))
        shot_rows = list(pool.map(_render_shot, SHOTS.items()))
    for row in (*loop_rows, *shot_rows):
        store(*row)
    manifest = dict(
        schema=SCHEMA,
        files={
            key: dict(file=f"audio_{key}.bin", bytes=len(blob), sha256=sha256(blob).hexdigest())
            for key, blob in (("ogg", ogg), ("wav", wav))
        },
        takes=TAKES,
        surfaces=list(SURFACES),
        clips=clips,
    )
    if len(ogg) > OGG_LIMIT or len(wav) > WAV_LIMIT:
        raise ValueError(f"Over budget: {len(ogg)} bytes of Vorbis, {len(wav)} of PCM")
    return manifest, bytes(ogg), bytes(wav)


def _audio_cache_key():
    ff = subprocess.run(["ffmpeg", "-version"], capture_output=True, text=True).stdout.splitlines()
    code = sha256(Path(__file__).read_bytes()).hexdigest()
    return sha256(f"{code}:{ff[0] if ff else ''}:{np.__version__}".encode()).hexdigest()[:24]


def stage(folder):
    """Write the three files into a Godot project folder. Return the manifest."""
    base = os.environ.get("XDG_CACHE_HOME") or "~/.cache"
    cache_dir = Path(base).expanduser() / "mirasa/audio" / _audio_cache_key()
    manifest = ogg = wav = None
    if (cache_dir / "audio.json").is_file():
        try:
            cand = json.loads((cache_dir / "audio.json").read_text())
            o = (cache_dir / "audio_ogg.bin").read_bytes()
            w = (cache_dir / "audio_wav.bin").read_bytes()
            if (
                cand.get("schema") == SCHEMA
                and sha256(o).hexdigest() == cand["files"]["ogg"]["sha256"]
                and sha256(w).hexdigest() == cand["files"]["wav"]["sha256"]
            ):
                manifest, ogg, wav = cand, o, w
        except (OSError, ValueError, KeyError):
            pass
    if manifest is None:
        manifest, ogg, wav = render()
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            for name, data in (
                ("audio_ogg.bin", ogg),
                ("audio_wav.bin", wav),
                ("audio.json", json.dumps(manifest, separators=(",", ":")).encode()),
            ):
                tmp = cache_dir / f".{name}.{os.getpid()}.tmp"
                tmp.write_bytes(data)
                os.replace(tmp, cache_dir / name)
        except OSError:
            pass
    folder = Path(folder)
    (folder / "audio_ogg.bin").write_bytes(ogg)
    (folder / "audio_wav.bin").write_bytes(wav)
    (folder / "audio.json").write_text(json.dumps(manifest, separators=(",", ":")))
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("folder", type=Path)
    files = stage(parser.parse_args().folder)["files"]
    print(json.dumps(files))


if __name__ == "__main__":
    main()
