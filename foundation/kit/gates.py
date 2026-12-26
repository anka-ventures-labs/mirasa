"""Unit gates B1 to B6 and H1 to H4, on a dry layout or on an exported build.

B1  the unit's files match their schemas
B2  rooms, openings and passages form one connected, consistent plan, and the view outside does not
    contradict what the photos show there
B3  every interior door and arch leaves a clear way through for the walker
B4  every room and every view can be reached on foot
B5  every declared walk is free of obstacles
B6  foundation/ and skills/ name no listing, brand or private path, units/ holds no code
H1  every handed feature has an explicit mirror_x, side or anchor
H2  each feature ends up on its declared side in the geometry itself
H3  every handed feature has an evidence row, and no weak row claims high confidence
H4  the review plan marks every handed feature

Godot's ``--test`` and ``--interactions`` repeat B3 to B5 in the player, with room
tracking, reach and picking.
"""

import json
import re
from pathlib import Path

import numpy as np

from foundation.atum.walkgrid import grid as walkgrid
from foundation.exterior import build as outside

from . import blueprint, pack
from foundation.atum.interior.registry import ARCHETYPES

ROOT = Path(__file__).resolve().parents[2]
RADIUS = 0.184
CELL = 0.05
CODE = {".py", ".gd", ".gdshader", ".gdshaderinc", ".json", ".tscn", ".godot"}
# Marks a home photo may show. The engine must not draw or name any of them.
BRANDS = "toshiba samsung panasonic electrolux bosch hafele daikin vinhomes ikea malloca"
PRIVATE = re.compile(r"/Users/|/Volumes/|/home/\w|/tmp/|[A-Za-z]:\\Users\\|~/(?!\.cache\b)\w|Path\.home\(\)")


# ---------- walking ----------


def floors(frame):
    """The rooms as walk_grid's floors. A room of several rectangles has several."""
    return [dict(id=r["id"], min=r["min"], max=r["max"], y=r.get("floor_y", 0.0)) for r in frame["rooms"]]


def free(points, frame):
    """Where the walker's body fits, by the rule of the player and of the walking grid."""
    return walkgrid.free(points[..., 0], points[..., 1], floors(frame), frame["colliders"], RADIUS)


def flood(open_cells, seeds):
    """Cells joined to the seeds through edges."""
    seen = open_cells & seeds
    while True:
        grown = seen.copy()
        grown[1:] |= seen[:-1]
        grown[:-1] |= seen[1:]
        grown[:, 1:] |= seen[:, :-1]
        grown[:, :-1] |= seen[:, 1:]
        grown &= open_cells
        if (grown == seen).all():
            return seen
        seen = grown


def room_at(frame, x, z):
    for r in frame["rooms"]:
        (a, c), (b, d) = r["min"], r["max"]
        if a <= x <= b and c <= z <= d:
            return r["id"]
    return ""


def ajar(frame, name):
    """The home with one inner door shut, or None when that door has no leaf of its own."""
    kept = [c for c in frame["colliders"] if not (c.get("owner") == name and c["kind"] == "door")]
    op = next((o for o in frame.get("openings", []) if o["id"] == name), None)
    if op is None or len(kept) == len(frame["colliders"]):
        return None
    size = [0.055, 2, op["width"]] if op["wall_axis"] == "x" else [op["width"], 2, 0.055]
    at = [op["wall_coord"], 1, op["center"]] if op["wall_axis"] == "x" else [op["center"], 1, op["wall_coord"]]
    return dict(frame, colliders=[*kept, dict(kind="door", owner=name, at=at, size=size)])


def inner_doors(unit):
    return [o["id"] for o in unit["openings"] if o["kind"] == "door" and o.get("to_room", "exterior") != "exterior"]


def passages(unit, frame):
    """B3: a free way from one side of each opening to the other, inside its own width.

    An open leaf may stand before another door. A visitor then shuts it, as the residents do."""
    for op in unit["openings"]:
        if op["kind"] not in ("door", "arch") or op.get("to_room", "exterior") == "exterior":
            continue
        if not op.get("passage", True):
            continue  # Its rooms still have to be reached another way (B4).
        across = np.arange(-0.3, 0.3001, 0.02)
        along = np.linspace(-op["width"] / 2, op["width"] / 2, max(9, int(op["width"] / 0.02)))
        u, v = np.meshgrid(op["wall_coord"] + across, op["center"] + along, indexing="ij")
        grid = np.stack((u, v) if op["wall_axis"] == "x" else (v, u), axis=-1)

        def through(home):
            cells = free(grid, home)
            start = np.zeros_like(cells)
            start[0] = True
            return flood(cells, start)[-1].any()

        others = (ajar(frame, name) for name in inner_doors(unit) if name != op["id"])
        if not through(frame) and not any(home and through(home) for home in others):
            yield f"{op['id']}: no clear way through for a {RADIUS} m walk radius"


def reach(frame, unit=None):
    """B4: flood the plan from the first view, then look for every room and view.

    What lies behind an open leaf counts when that door can be shut from within reach."""
    a, c = np.floor(np.array(frame["bounds"]["min"]) / CELL).astype(int)
    b, d = np.ceil(np.array(frame["bounds"]["max"]) / CELL).astype(int)
    i, j = np.meshgrid(np.arange(a, b + 1), np.arange(c, d + 1), indexing="ij")
    grid = np.stack((i, j), axis=-1) * CELL
    cells = free(grid, frame)

    def cell(view):
        return tuple(np.round(np.array(view[1])[[0, 2]] / CELL).astype(int) - (a, c))

    start = np.zeros_like(cells)
    start[cell(frame["views"][0])] = True
    walked = flood(cells, start)
    if not walked.any():
        yield f"{frame['views'][0][0]}: the first view stands inside something"
        return
    # From where the visitor already is, shut one door and walk on. The way back opens it again.
    for name in inner_doors(unit) if unit else ():
        if home := ajar(frame, name):
            open_now = free(grid, home)
            walked = walked | flood(open_now, walked & open_now)
    ways = grid[walked]
    for id in dict.fromkeys(r["id"] for r in frame["rooms"]):
        inside = [
            ((ways >= r["min"]) & (ways <= r["max"])).all(1).any()
            for r in frame["rooms"]
            if r["id"] == id
        ]
        if not any(inside):
            yield f"{id}: cannot be reached on foot"
    for view in frame["views"]:
        spot = np.array(view[1])[[0, 2]]
        if not free(spot, frame):
            yield f"{view[0]}: the view stands inside something"
        elif np.linalg.norm(ways - spot, axis=1).min() > 2 * CELL:
            yield f"{view[0]}: the view cannot be reached on foot"


def walks(frame):
    """B5: every declared route, sampled each 2.5 cm."""
    for n, path in enumerate(frame.get("walks", [])):
        for a, b in zip(path, path[1:]):
            a, b = np.array(a, dtype=float), np.array(b, dtype=float)
            t = np.linspace(0, 1, max(2, int(np.linalg.norm(b - a) * 40) + 1))
            spots = a + (b - a) * t[:, None]
            hit = np.flatnonzero(~free(spots, frame))
            if len(hit):
                yield f"walk {n}: blocked at {np.round(spots[hit[0]], 2).tolist()}"
                break


def first_steps(unit, frame):
    """B5: a visit starts at the first view, and the first press forward has to lead somewhere.

    Only for views the unit names. The ones the compiler finds are for a first look."""
    if not unit.get("tour", {}).get("views"):
        return
    name, eye, target = frame["views"][0][:3]
    way = np.array([target[0] - eye[0], target[2] - eye[2]], dtype=float)
    way /= np.linalg.norm(way)
    hit = np.flatnonzero(~free(np.array([eye[0], eye[2]]) + way * np.linspace(0, 1, 41)[:, None], frame))
    # A step takes 0.62 m, and the visitor may start a little askew.
    if len(hit) and hit[0] < 36:
        yield f"{name}: the first view needs a metre of free floor ahead, and has {hit[0] / 40:.2f} m"


def swept(frame):
    """B5: nobody may stand in the way of a door where the visit starts."""
    name, eye = frame["views"][0][:2]
    here = np.array([eye[0], eye[2]], dtype=float)
    size = {c["id"]: c["size"] for c in frame["colliders"]}
    for item in frame.get("interactions", []):
        if item["kind"] != "door" or item.get("block") not in size:
            continue
        pivot = np.array(item["pivot"])[[0, 2]]
        leaf = next(np.array(c["at"])[[0, 2]] for c in frame["colliders"] if c["id"] == item["block"]) - pivot
        for turn in np.linspace(0, item["angle"], 25):
            tip = 2 * np.array([leaf[0] * np.cos(turn) + leaf[1] * np.sin(turn), leaf[1] * np.cos(turn) - leaf[0] * np.sin(turn)])
            along = np.clip((here - pivot) @ tip / (tip @ tip), 0, 1)
            if np.linalg.norm(here - pivot - along * tip) < RADIUS + 0.03:
                yield f"{name}: the first view stands where {item.get('owner', 'a door')} swings"
                break


# ---------- names ----------


def tokens(units, only="*"):
    """Words that would tie the engine to one listing, read from the units themselves."""
    found = set()
    for path in sorted(units.glob(f"{only}/blueprint.json")):
        data = json.loads(path.read_text())
        about, plan = data["unit"], data["evidence"]["plan"]
        if path.parent.name.startswith("_"):
            found |= {about["id"]}
            continue
        found |= {path.parent.name, about["id"]}
        found |= {str(v) for v in (about.get("building"), about.get("unit"), plan.get("stack")) if v}
        # A part such as a tower's code is a name. A part such as "studio" is a word.
        found |= {w for w in path.parent.name.split("-") if re.search(r"[a-z]\d|\d[a-z]", w)}
        found |= {w for w in (about.get("building") or "").split() if len(w) > 3}
    return {t.lower() for t in found}


TEXT = (".html", ".js", ".json", ".gd", ".gdshader", ".gdshaderinc", ".tscn", ".tres", ".import", ".remap",
        ".cfg", ".godot", ".svg", ".txt", ".webmanifest", ".log")  # fmt: skip
# Files that bring bytes of the engine or of pictures, where a short name turns up by chance.
LONG = 6


def private_text(unit, value):
    """Inspect public strings only. Geometry coordinates and content digests are not addresses."""
    number = unit["unit"].get("unit", "").strip()
    token = re.compile(rf"(?<![a-z0-9]){re.escape(number)}(?![a-z0-9])", re.I) if number else None

    def check(item):
        if isinstance(item, dict):
            return any(check(k) or check(v) for k, v in item.items())
        if isinstance(item, list):
            return any(map(check, item))
        return isinstance(item, str) and (PRIVATE.search(item) or (token and token.search(item)))

    if check(value):
        yield "public text contains a private path or the unit number"


def foreign(folder, build):
    """B6 on a build: no file that ships names another home. Whole words, any letter case."""
    folder, build = Path(folder).resolve(), Path(build)
    units = folder.parent
    own = tokens(units, only=folder.name)
    others = set().union(*(tokens(units, only=p.name) for p in units.iterdir() if p.is_dir() and p != folder))
    if folder.is_relative_to(ROOT):
        words = others - own
    else:
        words = (tokens(ROOT / "units") | others) - own
    unit = json.loads((folder / "blueprint.json").read_text())
    frame = (build / "web/unit_frame.json").read_bytes()

    def rule(words):
        # The decimals of a measure are no unit number: 2.1615 does not name a flat 1615.
        return re.compile(r"(?<![a-z0-9])(?<!\d\.)(" + "|".join(map(re.escape, sorted(words))) + r")(?![a-z0-9])")

    plain_words = sorted(words)
    long_words = sorted(w for w in words if len(w) >= LONG)
    plain = rule(plain_words or ["\0" * 32])
    binary = rule(long_words or ["\0" * 32])
    ascii_only = all(w.isascii() for w in long_words)

    def look(name, data):
        if name.endswith("unit_frame.json") and bytes(data) != frame:
            return f"{name}: differs from the checked public frame"
        if name.endswith(TEXT):
            text = bytes(data).decode("utf-8", "replace")
            if name.endswith(".html"):
                # Numeric constants in the engine and stylesheet are not apartment labels.
                markup = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", "", text, flags=re.I | re.S)
                if PRIVATE.search(text) or any(private_text(unit, markup)):
                    return f"{name}: contains private text"
            low = text.lower()
            if plain_words and any(w in low for w in plain_words):
                hit = plain.search(low)
                if hit:
                    return f"{name}: names another home, {hit.group(0)!r}"
            return None
        if not long_words:
            return None
        raw = bytes(data)
        if ascii_only:
            candidates = (raw.lower().decode("latin-1"),)
        else:
            # Preserve legacy Latin-1 matching and accept Unicode building names in UTF-8 packs.
            candidates = (raw.decode(enc, "replace").lower() for enc in ("latin-1", "utf-8"))
        for low in candidates:
            if any(w in low for w in long_words) and (hit := binary.search(low)):
                return f"{name}: names another home, {hit.group(0)!r}"
        return None

    for place in ("web", "MirasaAAA", "godot", "delivery"):
        for path in sorted((build / place).rglob("*")):
            if not path.is_file() or path.suffix in (".br", ".wasm") or ".godot" in path.parts:
                continue
            name = str(path.relative_to(build))
            found = [name] if plain.search(name.lower()) else []
            if path.suffix == ".pck":
                with pack.Pack(path) as pck:
                    for inner in pck.entries:
                        with pck.view(inner) as data:
                            found += filter(None, [look(f"{name}!{inner}", data)])
            else:
                found += filter(None, [look(name, path.read_bytes())])
            yield from found


def lint(root=ROOT):
    """B6 over the engine's code and data, and everything in the skill."""
    words = tokens(root / "units") | set(BRANDS.split())
    named = re.compile(
        r"(?<![a-z0-9])(" + "|".join(re.escape(w) for w in sorted(words)) + r")(?![a-z0-9])"
    )
    engine = root / "foundation"
    # The skill is for every listing too, and new units start from its templates.
    skill = [p for p in sorted((root / "skills").rglob("*")) if p.is_file()]
    for path in [*sorted(engine.rglob("*")), *skill]:
        if "node_modules" in path.parts or (path.suffix not in CODE and path not in skill):
            continue
        if path == Path(__file__).resolve():
            continue
        text = path.read_text()
        if not (named.search(text.lower()) or PRIVATE.search(text)):
            continue
        for n, line in enumerate(text.splitlines(), 1):
            hit = named.search(line.lower()) or PRIVATE.search(line)
            if hit:
                yield f"{path.relative_to(root)}:{n}: {hit.group(0)}"
    for path in sorted((root / "units").rglob("*")):
        if path.is_symlink() or (path.is_file() and path.suffix not in (".json", ".md")):
            yield f"{path.relative_to(root)}: a unit holds data only"


# ---------- handedness ----------


def centre_of(points):
    return (points.min(0) + points.max(0)) / 2


def sides(unit, frame, points):
    """H2: the side of every handed feature, measured on ``points(owner, feature)``."""
    moving = {i.get("owner"): i for i in frame["interactions"] if i["kind"] in ("door", "slider")}
    for kind, item, name, want in blueprint.handed(unit):
        if kind == "fixture":
            found = points(item["id"], name)
            if found is None or not len(found):
                yield f"{item['id']}: its {name} is not in the geometry"
                continue
            x, _, z = centre_of(found)
            a, b = blueprint.side_axis(item)
            got = (x - item["pos"][0]) * a + (z - item["pos"][1]) * b
            archetype, p = blueprint.model(item)
            if name in archetype.datum:
                got -= archetype.datum[name](p) * (-1 if item.get("mirror_x") else 1)
        else:
            axis = 2 if item["wall_axis"] == "x" else 0
            if item["kind"] == "door":
                got = moving[item["id"]]["pivot"][axis] - item["center"]
            elif item["kind"] == "slider":
                got = moving[item["id"]]["delta"][axis]
            else:
                found = points(item["id"], name)
                if found is None or not len(found):
                    yield f"{item['id']}: its {name} is not in the geometry"
                    continue
                got = centre_of(found)[axis] - item["center"]
        if got * want < 0.01:
            yield (
                f"{item['id']}: its {name} is at {got:+.3f} m, not on the "
                f"{blueprint.side_name(kind, want)} side"
            )


def spans(build, nodes, digest):
    """A ``points`` lookup over the exported file, through the private semantic map."""
    data = json.loads((Path(build) / "semantics.json").read_text())
    if data.get("schema") != "mirasa.semantics/1" or data.get("glb_sha256") != digest:
        raise ValueError("semantics.json does not describe this GLB")

    def points(owner, feature):
        found = [
            nodes[s["node"]][s["finish"]]["p"][
                np.unique(nodes[s["node"]][s["finish"]]["i"][s["first"] : s["first"] + s["count"]])
            ]
            for s in data["owners"].get(owner, {}).get(feature, [])
        ]
        return np.concatenate(found) if found else None

    return points


# ---------- entry points ----------


def expected(unit):
    """Vessels, basins and movable bodies that a unit's data promises."""
    want = {}

    def add(label, n):
        if n:
            want[label] = want.get(label, 0) + n

    for fx in unit["fixtures"]:
        item, p = blueprint.model(fx)
        for label, n in item.expects(p).items():
            add(label, n)
    for prop in unit.get("props", []):
        item = ARCHETYPES[prop["type"]]
        name = prop.get("label") or blueprint.humanise(prop["id"])
        inside = item.expects(item.fill(prop.get("style"), prop.get("params")))
        own = blueprint.humanise(item.id)
        for label, n in inside.items():
            add(name if label == own else label, n)
        if not inside and prop.get("movable"):
            add(name, 1)
    return want


def record(problems, check, found):
    problems += [(check, text) for text in found]


def data_gate(folder):
    """B1, B2, H1 and H3. Return the unit, or None with the problem listed."""
    problems = []
    try:
        unit, palette, photos = blueprint.load(folder)
        view = blueprint.exterior(folder)
    except ValueError as problem:
        text = str(problem)
        named = re.match(r"(H[123])\b", text)
        shape = isinstance(problem, blueprint.schema.Invalid)
        problems.append((named.group(1) if named else "B1" if shape else "B2", text))
        return None, None, problems
    about = unit["unit"]
    fields = [about["id"], about["title"], unit.get("tour", {}).get("splat")]
    if photos:
        fields.extend(p["label"] for p in photos["photos"])
    record(problems, "B6", private_text(unit, fields))
    record(problems, "B2", outside.contradicted(unit, view, bool(photos and photos["photos"])))
    return unit, palette, problems


def asleep(frame, aspect=1.6):
    """Mirrors that none of the listed views brings to life, by the rule of tour.gd (facing_mirror).

    Judged in the desktop window of web_check.mjs, which checks it again on the export (W7)."""
    walls = [(np.array(c["at"])[[0, 2]] - np.array(c["size"])[[0, 2]] / 2, np.array(c["at"])[[0, 2]] + np.array(c["size"])[[0, 2]] / 2)
             for c in frame["colliders"] if c.get("kind") == "wall"]  # fmt: skip

    def walled(a, b):
        way = b - a
        way = np.where(abs(way) < 1e-9, 1e-9, way)
        for low, high in walls:
            near, far = np.sort([(low - a) / way, (high - a) / way], 0)
            if max(near.max(), 0) <= min(far.min(), 1):
                return True
        return False

    woken, tall = set(), np.tan(np.radians(40))
    for _, eye, target, _ in frame["views"]:
        here = room_at(frame, eye[0], eye[2])
        floor = next((r["floor_y"] for r in frame["rooms"] if r["id"] == here), 0)
        eye = np.array([eye[0], floor + 1.57, eye[2]])
        ahead = np.array(target) - eye
        ahead /= np.linalg.norm(ahead)
        right = np.cross(ahead, [0, 1, 0])
        right /= max(np.linalg.norm(right), 1e-9)
        up = np.cross(right, ahead)
        best = None
        for i, m in enumerate(frame["mirrors"]):
            yaw, at = np.radians(m["yaw"]), np.array(m["pos"], float)
            along, out = np.array([np.cos(yaw), 0, -np.sin(yaw)]), np.array([np.sin(yaw), 0, np.cos(yaw)])
            q = eye - at
            if not 0.08 < q @ out < 9 or abs(q @ along) >= 4:
                continue
            half, rise = m["width"] / 2, m.get("height", 0.917) / 2
            if all(walled(eye[[0, 2]], (at + along * half * 0.98 * k + out * 0.03)[[0, 2]]) for k in (-1, -0.5, 0, 0.5, 1)):
                continue
            seen = [at, *(at + along * half * a + np.array([0, rise * b, 0]) for a in (-1, 1) for b in (-1, 1))]
            if not any((p - eye) @ ahead > 0.05 and abs((p - eye) @ right) < (p - eye) @ ahead * tall * aspect
                       and abs((p - eye) @ up) < (p - eye) @ ahead * tall for p in seen):  # fmt: skip
                continue
            score = np.linalg.norm(q) + (0 if m.get("room") == here else 2.5)
            if best is None or score < best[0]:
                best = score, i
        if best:
            woken.add(best[1])
    return [m["owner"] for i, m in enumerate(frame["mirrors"]) if i not in woken]


def layout(unit, palette, frame, points, problems):
    record(problems, "B3", passages(unit, frame))
    record(problems, "B4", reach(frame, unit))
    record(problems, "B5", walks(frame))
    record(problems, "B5", first_steps(unit, frame))
    if unit.get("tour", {}).get("views"):
        record(problems, "B5", swept(frame))
    record(problems, "H2", sides(unit, frame, points))


def assumed(unit):
    return [
        f"{r.get('fixture') or r['opening']}.{r['feature']}"
        for r in unit["evidence"]["handedness"]
        if r["confidence"] == "assumed"
    ]


def static(folder):
    """Every gate that needs no build: the data, the lint and a dry layout."""
    from foundation import compile as compiler

    unit, palette, problems = data_gate(folder)
    record(problems, "B6", lint())
    if unit is None:
        return dict(problems=problems, ok=False)
    s, rects, _ = compiler.draw(unit, palette)
    compiler.project_frame(s, unit, rects)

    def points(owner, feature):
        found = [
            piece[0]
            for _, _, piece, _ in s.walk()
            if piece.owner == owner and piece.part == feature
        ]
        return np.concatenate(found) if found else None

    layout(unit, palette, s.spec, points, problems)
    if blind := asleep(s.spec):
        problems.append(("W7", f"no listed view shows these mirrors: {', '.join(blind)}. Aim one at each"))
    return dict(problems=problems, assumed=assumed(unit), ok=not problems)


def built(folder, build, nodes, digest, frame=None):
    """The same gates on a build, with H2 on its exported vertices and H4."""
    build = Path(build)
    unit, palette, problems = data_gate(folder)
    record(problems, "B6", lint())
    if unit is None:
        return dict(problems=problems, ok=False)
    if frame is None:
        frame = json.loads((build / "web/unit_frame.json").read_text())
    record(problems, "B6", private_text(unit, frame))
    kept = json.loads((build / "compile.json").read_text())
    if frame["site"]["id"] != unit["unit"]["id"] or kept["glb_sha256"] != digest:
        problems.append(("B1", "this build was not made from this unit"))
        return dict(problems=problems, ok=False)
    current = blueprint.digests(folder)
    if kept["data"] != current:
        problems.append(("B1", "the unit's data changed after this build"))
    layout(unit, palette, frame, spans(build, nodes, digest), problems)
    marked = {tuple(m) for m in kept.get("marks", [])}
    for _, item, name, _ in blueprint.handed(unit):
        if (item["id"], name) not in marked:
            problems.append(("H4", f"{item['id']}: the review plan does not mark its {name}"))
    if not (build / "plan-review.png").is_file():
        problems.append(("H4", "no plan-review.png"))
    record(problems, "B6", foreign(folder, build))
    return dict(problems=problems, assumed=assumed(unit), ok=not problems)
