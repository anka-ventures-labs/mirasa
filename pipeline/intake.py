"""Prepare the local handoff for a listing session. No external uploads."""

import argparse
import json
from pathlib import Path

FIELDS = ("address", "building", "floor", "unit")
TYPES = {
    "photos": {".jpeg", ".jpg", ".png", ".webp", ".heic", ".avif"},
    "videos": {".mov", ".mp4", ".m4v", ".webm"},
    "documents": {".pdf", ".dwg", ".dxf"},
}


def prepare(listing, media):
    site = listing.get("site", listing)
    trace = listing.get("trace", {})
    missing = [k for k in FIELDS if site.get(k) is None or not str(site[k]).strip()]
    if not media.is_dir():
        raise ValueError(f"Missing media folder {media}")
    files = sorted(
        f for f in media.rglob("*") if f.is_file() and not f.name.startswith(".")
    )
    inventory = {
        k: [str(f.relative_to(media)) for f in files if f.suffix.lower() in ext]
        for k, ext in TYPES.items()
    }
    conflicts = [
        k
        for k in ("owner_unit", "video_unit")
        if trace.get(k) and str(trace[k]) != str(site.get("unit"))
    ]
    status = (
        "collect_location"
        if missing
        else "resolve_identity"
        if conflicts
        else "lookup_plan"
        if not trace.get("source") or not trace.get("stack")
        else "verify_layout"
    )
    return {
        "model": "claude-opus",
        "step": status,
        "missing": missing,
        "location": {k: site.get(k) for k in FIELDS},
        "conflicts": conflicts,
        "plan_query": None
        if missing
        else f"{site['building']} {site['address']} mặt bằng tầng điển hình floor plan",
        "plan_source": trace.get("source"),
        "stack": trace.get("stack"),
        "media": inventory,
        "request_if_available": [k for k in ("photos", "videos") if not inventory[k]]
        + ([] if trace.get("source") or inventory["documents"] else ["floor plan"]),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("media", type=Path)
    parser.add_argument("--listing", type=Path)
    args = parser.parse_args()
    listing = json.loads(args.listing.read_text()) if args.listing else {}
    print(json.dumps(prepare(listing, args.media), ensure_ascii=False, indent=2))
