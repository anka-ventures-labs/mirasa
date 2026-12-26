"""Which reflection boxes of a room belong together, for addons/anka_world/roomlight/boxes.gdshaderinc."""


def neighbours(probes, rooms):
    """Give each reflection box those of the same room that touch it, the longest joint first.

    ``probes`` are dicts with ``pos``, the middle, and ``size``, three numbers each. ``rooms`` names the room of
    each. A box gets ``beside``, the numbers of up to three others. No wall stands between them, so the player
    mixes them there."""
    ends = [[(q["pos"][i] - q["size"][i] / 2, q["pos"][i] + q["size"][i] / 2) for i in (0, 2)] for q in probes]
    for i, probe in enumerate(probes):
        joints = []
        for j in range(len(probes)):
            shared = [min(a[1], b[1]) - max(a[0], b[0]) for a, b in zip(ends[i], ends[j])]
            if j != i and rooms[i] == rooms[j] and min(shared) > -1e-3 and max(shared) > 0.05:
                joints.append((-max(shared), j))
        if joints:
            probe["beside"] = [j for _, j in sorted(joints)[:3]]
