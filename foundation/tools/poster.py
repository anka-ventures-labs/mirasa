"""Cut the listing's poster and share image from a real photo or a real video frame.

    python foundation/tools/poster.py <build> --photo <sanitised.jpg> [--centre 0.5,0.45]
    python foundation/tools/poster.py <build> --video <walkthrough.mp4> --at 12.4

Writes BUILD/poster.jpg (16:9, at most 1600 wide) and BUILD/og.jpg (1200x630) for the
delivery export. Private files beside them include poster.json, the source picture
poster-source.* and, for a video frame, poster-video.mp4. Gate P3 cuts
both again and compares every byte. A render is never a poster.
"""

import argparse
import io
import json
import math
import shutil
import subprocess
import sys
from hashlib import sha256
from pathlib import Path

import PIL
from PIL import Image

SCHEMA = "mirasa.poster/1"
QUALITY = 86
OG = (1200, 630)
WIDE = 1600


def digest(path):
    with Path(path).open("rb") as stream:
        h = sha256()
        while chunk := stream.read(1 << 20):
            h.update(chunk)
        return h.hexdigest()


def video_frame(video, seconds):
    """Decode one local video frame, without reusing an old still on an out-of-range seek."""
    if not isinstance(seconds, (int, float)) or not math.isfinite(seconds) or seconds < 0:
        raise ValueError("invalid frame time")
    # ffmpeg also accepts a single image as a video, including a renamed render.
    packets = subprocess.check_output([
        "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-select_streams", "V:0",
        "-read_intervals", "%+#2", "-count_packets", "-show_entries", "stream=nb_read_packets",
        "-of", "csv=p=0", video,
    ])
    if packets.strip() != b"2":
        raise ValueError("a poster video needs more than one picture")
    data = subprocess.check_output([
        "ffmpeg", "-v", "error", "-nostdin", "-protocol_whitelist", "file", "-ss", str(seconds),
        "-i", video, "-map", "0:V:0", "-frames:v", "1", "-map_metadata", "-1",
        "-c:v", "png", "-f", "image2pipe", "pipe:1",
    ])
    if not data:
        raise ValueError("no video frame at that time")
    return data


def cut(image, shape, centre, width):
    """The largest crop of this shape around a point given as fractions of the picture."""
    w, h = image.size
    across, down = min(w, h * shape), min(h, w / shape)
    left = min(max(centre[0] * w - across / 2, 0), w - across)
    top = min(max(centre[1] * h - down / 2, 0), h - down)
    box = [round(v) for v in (left, top, left + across, top + down)]
    size = (width, round(width / shape))
    data = io.BytesIO()
    image.crop(box).resize(size, Image.Resampling.LANCZOS).save(
        data, "JPEG", quality=QUALITY, optimize=True, progressive=True, subsampling=0
    )
    return data.getvalue(), box


def pictures(source, centre):
    """Both files as bytes, made only from the source picture and the centre."""
    with Image.open(source) as im:
        image = im.convert("RGB")
    # Never invent detail: the poster is no wider than its crop.
    across = min(image.width, image.height * 16 / 9)
    poster, box = cut(image, 16 / 9, centre, min(WIDE, int(across)))
    og, og_box = cut(image, OG[0] / OG[1], centre, OG[0])
    return dict(poster=(poster, box), og=(og, og_box))


def make(build, source, centre, about):
    build = Path(build)
    kept = build / f"poster-source{Path(source).suffix.lower()}"
    for old in build.glob("poster-source.*"):
        if old.resolve() != Path(source).resolve():
            old.unlink()
    if kept.resolve() != Path(source).resolve():
        shutil.copyfile(source, kept)
    record = dict(
        schema=SCHEMA, **about, picture=dict(file=kept.name, sha256=digest(kept)),
        centre=list(centre), quality=QUALITY, encoder=f"Pillow {PIL.__version__}", outputs={},
    )  # fmt: skip
    for name, (data, box) in pictures(kept, centre).items():
        (build / f"{name}.jpg").write_bytes(data)
        record["outputs"][name] = dict(crop=box, bytes=len(data), sha256=sha256(data).hexdigest())
    (build / "poster.json").write_text(json.dumps(record, indent=1) + "\n")
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("build", type=Path)
    given = parser.add_mutually_exclusive_group(required=True)
    given.add_argument("--photo", type=Path)
    given.add_argument("--video", type=Path)
    parser.add_argument("--at", type=float, help="seconds into the video")
    parser.add_argument("--centre", default="0.5,0.5", help="middle of the crop, as fractions")
    args = parser.parse_args()
    centre = tuple(float(v) for v in args.centre.split(","))
    if len(centre) != 2 or not all(0 <= v <= 1 for v in centre):
        parser.error("--centre takes two fractions")
    if args.photo:
        about = dict(kind="photo", source=dict(sha256=digest(args.photo)))
        record = make(args.build, args.photo, centre, about)
    else:
        if args.at is None:
            parser.error("--video needs --at")
        still = args.build / "poster-source.png"
        # Keep the source privately beside poster.json, outside both public exports.
        video = args.build / "poster-video.mp4"
        if args.video.resolve() != video.resolve():
            shutil.copyfile(args.video, video)
        still.write_bytes(video_frame(video, args.at))
        about = dict(kind="video frame", source=dict(sha256=digest(video), seconds=args.at))
        record = make(args.build, still, centre, about)
    print("POSTER_OK", json.dumps(record))


if __name__ == "__main__":
    sys.exit(main())
