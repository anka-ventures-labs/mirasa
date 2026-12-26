"""A smooth solid from a rule: how far a point is from its surface, negative inside.

For moulded and pressed things whose edges are all rounded and whose parts flow into each other, which boards, turned bodies and tubes
cannot be. Write the rule from measures, with `cut` where two limits meet in a rounded edge, and `mesh` walks along its surface.

    body = lambda x, y, z: cut(cut(abs(x) - .3, abs(z) - .1, .02), abs(y - .5) - .5, .01)
    v, n, f = mesh(body, (-.32, -.02, -.12), (.32, 1.02, .12), .003)

Metres. `step` may differ along x, y and z: a long straight thing needs few along it. A wall must be thicker than a step or it tears.
Edges tighter than about one step come out as chamfers, so give `fine` the seams and hems: [(axis, where, reach, step), ...] walks
with shorter steps within `reach` of a place along x, y or z (0, 1, 2). Thin the result: it has a point for every step.
"""

import numpy as np


def cut(a, b, r=0.0):
    """What is inside both, their common edge rounded by r."""
    if not np.any(r):
        return np.maximum(a, b)
    return np.minimum(np.maximum(a, b), -r) + np.hypot(np.maximum(a + r, 0), np.maximum(b + r, 0))


def join(a, b, r=0.0):
    """What is inside either, the corner between them filled by r."""
    return -cut(-a, -b, r)


def slope(rule, p, h=2e-4):
    g = np.stack([rule(*(p + e).T) - rule(*(p - e).T) for e in np.eye(3) * h], 1)
    return g / np.maximum(np.linalg.norm(g, axis=1, keepdims=True), 1e-12), np.linalg.norm(g, axis=1) / (2 * h)


def steps(low, high, step, fine=()):
    """Places from low to beyond high, a step apart, or less near the places in `fine`."""
    out = [low]
    while out[-1] < high:
        x = out[-1]
        s = min([step] + [q for at, reach, q in fine if abs(x - at) < reach + 1e-9])
        # Not over the start of a finer stretch.
        ahead = [at - reach for at, reach, q in fine if q < s and x < at - reach - 1e-9 < x + s]
        out.append(min(ahead) if ahead else x + s)
    return np.array(out)


def mesh(rule, low, high, step, settle=6, fine=()):
    """(points, directions, triangles), counterclockwise from outside. The box must hold the whole body with a step to spare."""
    low, high = np.asarray(low, float), np.asarray(high, float)
    step = np.broadcast_to(step, 3)
    axes = [steps(low[k], high[k], step[k], [f[1:] for f in fine if f[0] == k]) for k in range(3)]
    n = np.array([len(a) for a in axes])
    # A slab at a time: the whole box would take gigabytes.
    d = np.empty(n, np.float32)
    y, z = np.meshgrid(axes[1], axes[2], indexing="ij")
    for i, x in enumerate(axes[0]):
        d[i] = rule(np.full(y.shape, x), y, z)
    inside = d < 0
    for k in range(3):
        if np.take(inside, [0, -1], k).any():
            raise ValueError("the body reaches out of its box")
    corner = np.stack(np.meshgrid([0, 1], [0, 1], [0, 1], indexing="ij"), -1).reshape(-1, 3)
    many = sum(inside[c[0] : n[0] - 1 + c[0], c[1] : n[1] - 1 + c[1], c[2] : n[2] - 1 + c[2]].astype(np.uint8) for c in corner)
    cells = np.argwhere((many > 0) & (many < 8))
    if not len(cells):
        raise ValueError("nothing is inside")
    number = np.full(n, -1, np.int64)
    number[tuple(cells.T)] = np.arange(len(cells))
    # Each cell's point starts in the middle of where its edges are crossed, then goes down onto the surface.
    total, hits = np.zeros((len(cells), 3)), np.zeros(len(cells))
    for a in corner:
        for k in range(3):
            if a[k]:
                continue
            b = a + np.eye(3, dtype=int)[k]
            p, q = d[tuple((cells + a).T)], d[tuple((cells + b).T)]
            on = (p < 0) != (q < 0)
            at = a + np.eye(3)[k] * np.where(on, p / np.where(on, p - q, 1), 0)[:, None]
            total += at * on[:, None]
            hits += on
    start = np.stack([axes[k][cells[:, k]] for k in range(3)], 1)
    wide = np.stack([np.diff(axes[k])[cells[:, k]] for k in range(3)], 1)
    middle, near = start + wide / 2, wide.min(1) / 2
    v = start + total / hits[:, None] * wide
    for _ in range(settle):
        g, steep = slope(rule, v)
        v = v - g * np.clip(rule(*v.T) / np.maximum(steep, 0.3), -near, near)[:, None]
        v = np.clip(v, middle - wide, middle + wide)
    faces = []
    for k in range(3):
        i, j = (k + 1) % 3, (k + 2) % 3
        head = np.take(inside, range(n[k] - 1), k)
        tail = np.take(inside, range(1, n[k]), k)
        edges = np.argwhere(head != tail)
        out = head[tuple(edges.T)]
        ei, ej = np.eye(3, dtype=int)[i], np.eye(3, dtype=int)[j]
        q = np.stack([number[tuple((edges - s).T)] for s in (ei + ej, ej, 0 * ei, ei)], 1)
        q[~out] = q[~out][:, ::-1]
        faces += [q[:, [0, 1, 2]], q[:, [0, 2, 3]]]
    return v, slope(rule, v)[0], np.vstack(faces)


def bare(body, hidden):
    """Without the triangles that lie inside another part. `hidden` is a rule for points, like `lambda x, y, z: z < .1`."""
    v, n, f = body
    return v, n, f[~hidden(*v.T)[f].all(1)]


def slab(corners, x, y, r=0.0):
    """How far (x, y) is from a flat shape that bulges everywhere, negative inside. Corners run counterclockwise."""
    d = None
    for (ax, ay), (bx, by) in zip(corners, corners[1:] + corners[:1]):
        e = ((x - ax) * (by - ay) - (y - ay) * (bx - ax)) / np.hypot(bx - ax, by - ay)
        d = e if d is None else cut(d, e, r)
    return d


def bar(corners, r, rows, turns=4):
    """An upright bar of that flat shape (x, z) with rounded edges, open at both ends. `rows` are the heights it has points at: shading is
    kept at points, so a long bar needs some between its ends."""
    c = np.array(corners, float)
    ahead = np.roll(c, -1, 0) - c
    ahead /= np.linalg.norm(ahead, axis=1, keepdims=True)
    out = np.c_[ahead[:, 1], -ahead[:, 0]]
    P, N = [], []
    for i in range(len(c)):
        a, b = out[i - 1], out[i]
        turn = np.arctan2(a[0] * b[1] - a[1] * b[0], a @ b)
        middle = c[i] - (a + b) * r / (1 + a @ b)
        for q in np.linspace(0, turn, turns):
            n = np.array([a[0] * np.cos(q) - a[1] * np.sin(q), a[0] * np.sin(q) + a[1] * np.cos(q)])
            P.append(middle + n * r)
            N.append(n)
    k, m = len(P), len(rows)
    v = np.array([[x, y, z] for y in rows for x, z in P])
    n = np.array([[x, 0, z] for _ in rows for x, z in N])
    i = np.arange(k * m).reshape(m, k)
    a, b, d, e = i[:-1], np.roll(i[:-1], -1, 1), i[1:], np.roll(i[1:], -1, 1)
    f = np.vstack([np.stack([a, d, b], -1).reshape(-1, 3), np.stack([b, d, e], -1).reshape(-1, 3)])
    return v, n, f
