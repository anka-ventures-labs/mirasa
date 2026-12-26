"""python3 -m tools.outlook PLAN.json OUT     writes OUT.glb.bin, OUT.webp.bin and OUT.json"""

import json
import sys
from pathlib import Path

from . import outlook, save

if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    try:
        view = outlook(json.loads(Path(sys.argv[1]).read_text()))
    except ValueError as problem:
        raise SystemExit(f"OUTLOOK_FAILED\n{problem}") from None
    save(view, sys.argv[2])
    for remark in view.about["remarks"]:
        print("LOOK", remark)
    if view.about["invented"]:
        print("INVENTED, see LOCAL in tools/outlook/plan.py:", ", ".join(view.about["invented"]))
    print(f"OUTLOOK_OK {sum(view.triangles.values())} triangles, atlas {view.picture.shape[1]} by {view.picture.shape[0]}")
