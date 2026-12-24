"""Give each loose fixture its own mesh node, so the measuring tool can hide it.

The compiler batches the interior by room (foundation/atum/interior/batch.py). This moves every piece
of a loose fixture, and of the fixed decor standing on it, into a batch of its own named
``<room batch>_Loose<N>_``. It runs before the light bake, so the lightmap, the span maps and
both tiers of the scene all follow. Geometry and finishes do not change.
"""

import numpy as np

HANGS = 0.05


def loose_sets(frame, boxes=None):
    """{loose fixture: every owner that goes with it}.

    Decor follows its carrier, except what hangs on the wall above it, such as an intercom
    over a console. ``boxes`` holds the drawn (low, high) corners of each owner.
    """
    boxes = boxes or {}
    found = {f["id"]: {f["id"]} for f in frame["fixtures"] if f.get("loose")}
    for prop in frame.get("props", []):
        carrier = prop.get("on", "").split(".")[0]
        if carrier not in found:
            continue
        if carrier in boxes and prop["id"] in boxes:
            if boxes[prop["id"]][0][1] > boxes[carrier][1][1] + HANGS:
                continue
        found[carrier].add(prop["id"])
    return found


def split(s, fixtures, props):
    """Give each loose fixture its own batch. List them in ``s.spec["loose"]``.

    ``fixtures`` hold ``id`` and ``loose``, ``props`` hold ``id`` and maybe ``on``."""
    from foundation.kit.scene import interior

    boxes, home = {}, {}
    for group, mats in s.parts.items():
        if not interior(group):
            continue
        for pieces in mats.values():
            for piece in pieces:
                if not piece.owner:
                    continue
                low, high = piece[0].min(0), piece[0].max(0)
                old = boxes.get(piece.owner, (low, high))
                boxes[piece.owner] = np.minimum(low, old[0]), np.maximum(high, old[1])
                home.setdefault(piece.owner, group)
    listed, moved = [], {}
    for fixture, members in loose_sets(dict(fixtures=fixtures, props=props), boxes).items():
        if fixture not in home:
            continue
        name = f"{home[fixture]}_Loose{len(listed) + 1}_"
        s.batches[name] = home[fixture]
        listed.append(dict(owner=fixture, node=name + "0"))
        moved.update(dict.fromkeys(members, name))
    place = {}
    # Groups keep their order, and each new one goes right after the interior.
    source = {g: s.parts.pop(g) for g in list(s.parts)}
    fresh = {name: {} for name in s.batches}
    for group in [g for g in source if interior(g)]:
        kept = {}
        for m, pieces in source[group].items():
            for piece in pieces:
                to = moved.get(piece.owner)
                (kept if to is None else fresh[to]).setdefault(m, []).append(piece)
                place[id(piece)] = to or group
        source[group] = kept
    rest = {g: source.pop(g) for g in [g for g in source if not interior(g)]}
    for group, mats in {**source, **fresh, **rest}.items():
        if mats:
            s.parts[group].update(mats)
    for basin in s.receptacles:
        basin["pieces"] = [(place.get(id(p), g), m, p) for g, m, p in basin["pieces"]]
    s.spec["loose"] = listed
    return [item["node"] for item in listed]
