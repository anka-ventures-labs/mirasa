"""What a view may hold, checked with plain words, and what is made up where a place says nothing."""

import json

import numpy as np

KEYS = ("about", "anchor", "height", "turn", "home", "windows", "boxes", "faces", "ground", "land", "local")
# Bays of a house front, and its paints.
BAYS = ("balcony", "panel", "recess", "window")
LANDS = ("country", "city")
MOST_FACES = 4
FARTHEST = 3000

# INVENTED. None of this is any place's own. Whoever knows better gives it under ``local``: which side people drive on, what
# drives there, what houses are made of and how they stand. Colours are linear, 0 to 1. ``about.invented`` of the result names those left as they are.
LOCAL = dict(
    drives="right",
    # Paint and how often. At most five.
    cars=[[0.72, 0.72, 0.70, 0.40], [0.42, 0.43, 0.45, 0.20], [0.05, 0.05, 0.06, 0.20], [0.42, 0.06, 0.04, 0.12], [0.50, 0.40, 0.08, 0.08]],
    # One vehicle in so many on a road is a bus.
    buses=0.08,
    # Narrow houses wall to wall, back to back between streets. Metres from and to, and storeys from and to.
    house=dict(wide=[4.2, 7.0], deep=[11, 15], street=[5, 8], storeys=[2, 5], storey_m=3.3),
    walls=[[0.62, 0.58, 0.48], [0.66, 0.65, 0.62], [0.55, 0.50, 0.40], [0.48, 0.52, 0.54], [0.60, 0.47, 0.36], [0.70, 0.68, 0.60]],
    # Whether a house has an open shop or a garage at its foot, dark, under an awning.
    shops=True,
    # Up to five flat roofs, then tiles and folded sheet, and how many in ten are of each kind.
    flat_roofs=[[0.40, 0.40, 0.41], [0.50, 0.49, 0.46], [0.33, 0.34, 0.36], [0.45, 0.41, 0.36], [0.30, 0.36, 0.30]],
    tiles=[0.42, 0.17, 0.11],
    sheet=[0.20, 0.29, 0.40],
    mixed=dict(flat=6, tiles=3, sheet=1),
    leaves=[[0.105, 0.165, 0.055], [0.075, 0.130, 0.060]],
    # Parcels of the open country, up to five.
    fields=[[0.13, 0.20, 0.07], [0.17, 0.22, 0.08], [0.10, 0.16, 0.06], [0.22, 0.22, 0.12], [0.08, 0.13, 0.05]],
)


def local(plan):
    """LOCAL with what the plan says in its place, and the names of what stays invented."""
    given = plan.get("local", {})
    found = LOCAL | given
    found["house"] = LOCAL["house"] | given.get("house", {})
    left = [k for k in LOCAL if k not in given or k == "house" and set(given[k]) != set(LOCAL[k])]
    return found, left


def convex(corners):
    a = np.roll(corners, -1, 0) - corners
    b = np.roll(a, -1, 0)
    bend = a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]
    # Once round, with every bend the same way.
    way = np.unwrap(np.arctan2(*np.vstack([a, a[:1]]).T))
    return (bend.min() > -1e-6 or bend.max() < 1e-6) and abs(way[-1] - way[0]) < 6.3


def check(plan):
    """Raise a ValueError that lists everything wrong with a plan. Return remarks on what is allowed but may look odd."""
    from .town import FLAT, KINDS, ROOF_KINDS, within

    wrong, odd = [], []

    def numbers(value, n, name):
        try:
            v = np.array(value, float)
            good = v.shape == (n,) and bool(np.isfinite(v).all()) and not any(isinstance(one, (str, bool)) for one in value)
        except (TypeError, ValueError):
            good = False
        if not good:
            wrong.append(f"{name}: {f'{n} numbers are' if n > 1 else 'a number is'} needed, not {json.dumps(value[0] if n == 1 and isinstance(value, list) else value, default=str)[:60]}")
        return good

    def span(value, name, low="low", high="high"):
        if not numbers(value, 2, name):
            return False
        if value[0] >= value[1]:
            wrong.append(f"{name}: goes from {low} to {high}, and {value[0]} is not below {value[1]}")
            return False
        return True

    def among(value, those, name):
        if value not in those:
            wrong.append(f"{name}: {json.dumps(value, default=str)} is not known. There are {', '.join(map(str, those))}")

    def only(item, those, name):
        if not isinstance(item, dict):
            wrong.append(f"{name}: names and values are needed, not {json.dumps(item, default=str)[:60]}")
            return False
        for key in sorted(set(item) - set(those)):
            wrong.append(f"{name}: {key} is not known. There are {', '.join(those)}")
        return True

    def listed(key, where=plan, name=None):
        value = where.get(key, [])
        if isinstance(value, list):
            return value
        wrong.append(f"{name or key}: a list is needed")
        return []

    def outline(value, name, least=3):
        if not isinstance(value, (list, tuple)) or len(value) < least:
            wrong.append(f"{name}: at least {least} corners [x, z] are needed")
            return None
        if not all([numbers(p, 2, f"{name}, corner {i}") for i, p in enumerate(value)]):
            return None
        c = np.array(value, float)
        turned = np.roll(c, -1, 0)
        if abs((c[:, 0] * turned[:, 1] - c[:, 1] * turned[:, 0]).sum()) / 2 < 0.5:
            wrong.append(f"{name}: its corners enclose nothing")
            return None
        if not convex(c):
            wrong.append(f"{name}: the corners go once round an outline without a bend inwards. Draw another shape as several pieces")
            return None
        return c

    def tones(value, most, wide, name):
        if not isinstance(value, list) or not 1 <= len(value) <= most:
            wrong.append(f"{name}: one to {most} colours are needed")
            return
        for i, tone in enumerate(value):
            if numbers(tone, wide, f"{name} {i}") and (min(tone) < 0 or max(tone[:3]) > 1):
                wrong.append(f"{name} {i}: a colour is linear, 0 to 1")

    if not only(plan, KEYS, "plan"):
        raise ValueError(wrong[0])
    numbers(plan.get("anchor"), 3, "anchor, where the eyes are")
    height = plan.get("height")
    tall = isinstance(height, (int, float)) and not isinstance(height, bool) and np.isfinite(height) and 3 <= height <= 600
    if not tall:
        wrong.append(f"height, of the anchor above the ground outside: 3 to 600 metres are needed, not {json.dumps(height, default=str)}")
        height = 3
    numbers([plan.get("turn", 0)], 1, "turn, in degrees")
    if "home" in plan:
        home = outline(plan["home"], "home")
        if home is not None and np.linalg.norm(home, axis=1).max() > 150:
            wrong.append("home: its corners are measured from the anchor, and one is more than 150 m away")
    for i, window in enumerate(listed("windows")):
        if only(window, ("at", "way"), f"windows {i}"):
            numbers(window.get("at"), 2, f"windows {i}, at")
            if numbers(window.get("way"), 2, f"windows {i}, way") and not np.any(window["way"]):
                wrong.append(f"windows {i}: way says where it looks, and [0, 0] is nowhere")
    if plan.get("windows") == []:
        wrong.append("windows: the list is empty. Leave it out for a view to all sides")
    among(plan.get("land", "country"), LANDS, "land")

    faces = listed("faces")
    if len(faces) > MOST_FACES:
        wrong.append(f"faces: there is room for {MOST_FACES}")
    from .pictures import PAINT

    for i, face in enumerate(faces):
        name = f"faces {i}"
        if not only(face, ("storey_m", "width_m", "bays", "paint", "bands", "fins", "about"), name):
            continue
        good = numbers([face.get("storey_m")], 1, f"{name}, storey_m") and numbers([face.get("width_m")], 1, f"{name}, width_m")
        if good and not (2 <= face["storey_m"] <= 12 and 2 <= face["width_m"] <= 200):
            wrong.append(f"{name}: a storey is 2 to 12 metres high and the piece of front that repeats 2 to 200 wide")
        if not isinstance(face.get("bays"), list):
            wrong.append(f"{name}: bays, a list, says where its windows are")
            continue
        for k, bay in enumerate(face["bays"]):
            if only(bay, ("kind", "x"), f"{name}, bays {k}"):
                among(bay.get("kind"), BAYS, f"{name}, bays {k}, kind")
                if span(bay.get("x"), f"{name}, bays {k}, x", "left", "right") and good and not (0 <= bay["x"][0] and bay["x"][1] <= face["width_m"]):
                    wrong.append(f"{name}, bays {k}: lies outside the {face['width_m']} metres of the front")
        for k, fin in enumerate(listed("fins", face, f"{name}, fins")):
            span(fin, f"{name}, fins {k}", "left", "right")
        if not only(face.get("paint", {}), tuple(PAINT), f"{name}, paint"):
            continue
        for paint, tone in face.get("paint", {}).items():
            if numbers(tone, 3, f"{name}, paint {paint}") and not (0 <= min(tone) and max(tone) <= 255):
                wrong.append(f"{name}, paint {paint}: 0 to 255 as in a photograph")

    solid = []
    for i, box in enumerate(listed("boxes")):
        name = f"boxes {i}"
        if not only(box, ("x", "y", "z", "face", "roof", "about"), name):
            continue
        # A list, so that everything wrong is said at once.
        if all([span(box.get(k), f"{name}, {k}") for k in "xyz"]):
            if box["y"][1] <= 1 - height and tall:
                wrong.append(f"{name}: its top lies {-box['y'][1]} m below the anchor, and the ground {height}. y is measured from the anchor")
            elif box["y"][0] > 1 - height:
                odd.append(f"{name}: hangs {box['y'][0] + height:.0f} m above the ground. Nothing hides that unless something stands below it")
            if box["x"][0] < 0 < box["x"][1] and box["z"][0] < 0 < box["z"][1]:
                wrong.append(f"{name}: stands around the anchor, which would look out from inside it")
            for k, other in solid:
                over = [min(box[a][1], other[a][1]) - max(box[a][0], other[a][0]) for a in "xz"]
                if min(over) > 0 and abs(box["y"][1] - other["y"][1]) < 0.02:
                    odd.append(f"boxes {k} and {i}: overlap and are equally high, so their roofs flicker. Make one 0.1 m lower")
            solid.append((i, box))
        if "face" in box and box["face"] not in range(max(1, len(faces))):
            wrong.append(f"{name}: there is no face {box['face']}")
        if "roof" in box and only(box["roof"], ("tone", "rise", "ridges"), f"{name}, roof"):
            roof = box["roof"]
            among(roof.get("tone", "grey"), tuple(ROOF_KINDS)[:-1], f"{name}, roof, tone")
            if numbers([roof.get("rise", 0)], 1, f"{name}, roof, rise") and roof.get("rise", 0) < 0:
                wrong.append(f"{name}, roof: rise is not below 0")
            if not isinstance(roof.get("ridges", 1), int) or not 1 <= roof.get("ridges", 1) <= 40:
                wrong.append(f"{name}, roof: 1 to 40 ridges")

    for i, item in enumerate(listed("ground")):
        name = f"ground {i}"
        if not only(item, ("kind", "corners", "height", "roofs", "storeys", "about"), name):
            continue
        among(item.get("kind"), KINDS, f"{name}, kind")
        corners = outline(item.get("corners"), f"{name}, {item.get('kind')}")
        if corners is not None and np.linalg.norm(corners, axis=1).max() > FARTHEST:
            wrong.append(f"{name}: a corner is more than {FARTHEST} m away, where only painted hills are")
        if "height" in item and (item.get("kind") != "road" or corners is not None and len(corners) != 4):
            wrong.append(f"{name}: height is for a road with four corners, which then stands on piers")
        elif "height" in item and numbers([item["height"]], 1, f"{name}, height") and item["height"] < 0:
            wrong.append(f"{name}: height is not below 0")
        if "roofs" in item:
            among(item["roofs"], tuple(ROOF_KINDS), f"{name}, roofs")
        if "storeys" in item:
            _storeys(item["storeys"], f"{name}, storeys", wrong)
        if corners is not None and item.get("kind") in FLAT and within([[0, 0]], corners)[0] and "home" in plan and item["kind"] != "lawn":
            odd.append(f"{name}: the {item['kind']} runs under the home")

    given = plan.get("local", {})
    if only(given, tuple(LOCAL), "local"):
        if "drives" in given:
            among(given["drives"], ("left", "right"), "local, drives")
        for key, most, wide in (("cars", 5, 4), ("walls", 6, 3), ("flat_roofs", 5, 3), ("leaves", 2, 3), ("fields", 5, 3)):
            if key in given:
                tones(given[key], most, wide, f"local, {key}")
        for key in ("tiles", "sheet"):
            if key in given:
                tones([given[key]], 1, 3, f"local, {key}")
        if "cars" in given and isinstance(given["cars"], list) and not wrong and sum(c[3] for c in given["cars"]) <= 0:
            wrong.append("local, cars: the last number of each is how often it comes, and all are 0")
        if "buses" in given and numbers([given["buses"]], 1, "local, buses") and not 0 <= given["buses"] <= 1:
            wrong.append("local, buses: a share from 0 to 1")
        if "house" in given and only(given["house"], tuple(LOCAL["house"]), "local, house"):
            for key, value in given["house"].items():
                if key == "storeys":
                    _storeys(value, "local, house, storeys", wrong)
                elif key == "storey_m":
                    if numbers([value], 1, "local, house, storey_m") and not 2 <= value <= 12:
                        wrong.append("local, house: a storey is 2 to 12 metres high")
                elif span(value, f"local, house, {key}") and value[0] < 2:
                    wrong.append(f"local, house, {key}: 2 metres at least")
        if "mixed" in given and only(given["mixed"], ("flat", "tiles", "sheet"), "local, mixed"):
            counts = list(given["mixed"].values())
            if not counts or not all(isinstance(n, int) and n >= 0 for n in counts) or not 1 <= sum(counts) <= 100:
                wrong.append("local, mixed: whole numbers, how many roofs are of each kind")
    if wrong:
        raise ValueError("\n".join(wrong))
    return odd


def _storeys(value, name, wrong):
    if not (isinstance(value, (list, tuple)) and len(value) == 2 and all(isinstance(v, int) for v in value) and 1 <= value[0] <= value[1] <= 60):
        wrong.append(f"{name}: the fewest and the most, whole numbers from 1 to 60")
