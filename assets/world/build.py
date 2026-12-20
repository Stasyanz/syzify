"""The 3D world's models (#437), built by Blender without its window:

    blender -b --python-exit-code 1 -P assets/world/build.py -- <out.glb>

or `npm run build:assets`. Everything is made here, by rule, from nothing:
no file of anyone else's goes in, so the models are the repository's own.

One model is one object, named `<kind>_<variant>` and, for the one drawn far
away, `<kind>_<variant>_far` (no dots: three.js takes them out of a name). A metre is a unit; a model stands on the ground
at its own origin; a house's long side lies along X. Colours are in the
corners of the faces, no textures, no materials.
"""

import math
import random
import sys

import bpy

Rgb = tuple[float, float, float]

# The fourth part of the colour of a leaf's or a needle's corner; the app takes under 0.75 for one.
LEAF = 0.5
# And of a corner that glows (#440): the app takes under 0.4 for one. What glows is tinted as a leaf is.
GLOW = 0.25


class Shape:
    """Faces with a colour each, gathered before they become a mesh."""

    def __init__(self) -> None:
        self.verts: list[tuple[float, float, float]] = []
        self.faces: list[list[int]] = []
        self.colors: list[Rgb] = []
        # Which faces are leaves or needles: the app repaints them by the season, and takes them off in winter.
        self.leaves: list[bool] = []
        # Which faces glow: the app draws them as bright in the dark as in the light.
        self.glows: list[bool] = []

    def face(self, points: list[tuple[float, float, float]], color: Rgb, leaf: bool = False, glow: bool = False) -> None:
        at = len(self.verts)
        self.verts.extend(points)
        self.faces.append(list(range(at, at + len(points))))
        self.colors.append(color)
        self.leaves.append(leaf)
        self.glows.append(glow)

    def frustum(self, sides: int, r0: float, r1: float, z0: float, z1: float, color: Rgb, cx: float = 0.0, cy: float = 0.0, turn: float = 0.0, closed: bool = False, lean: tuple[float, float] = (0.0, 0.0), leaf: bool = False, glow: bool = False) -> None:
        """A ring of faces from radius `r0` at `z0` to `r1` at `z1`; a cone where `r1` is 0.
        Its top stands `lean` aside of its foot: a branch, not a post."""
        tx, ty = cx + lean[0], cy + lean[1]
        ring = [(math.cos(turn + 2 * math.pi * i / sides), math.sin(turn + 2 * math.pi * i / sides)) for i in range(sides)]
        for i in range(sides):
            (ax, ay), (bx, by) = ring[i], ring[(i + 1) % sides]
            low = [(cx + ax * r0, cy + ay * r0, z0), (cx + bx * r0, cy + by * r0, z0)]
            if r1 == 0:
                self.face([*low, (tx, ty, z1)], color, leaf, glow)
            else:
                self.face([*low, (tx + bx * r1, ty + by * r1, z1), (tx + ax * r1, ty + ay * r1, z1)], color, leaf, glow)
        if closed:
            self.face([(cx + x * r0, cy + y * r0, z0) for x, y in reversed(ring)], color, leaf, glow)

    def blob(self, radius: float, center: tuple[float, float, float], color: Rgb, rng: random.Random, rough: float, fine: bool, squash: float = 0.85) -> None:
        """A crown: an icosahedron (cut once finer when `fine`), its corners pushed in and out."""
        t = (1 + math.sqrt(5)) / 2
        corners = [(-1, t, 0), (1, t, 0), (-1, -t, 0), (1, -t, 0), (0, -1, t), (0, 1, t), (0, -1, -t), (0, 1, -t), (t, 0, -1), (t, 0, 1), (-t, 0, -1), (-t, 0, 1)]
        faces = [(0, 11, 5), (0, 5, 1), (0, 1, 7), (0, 7, 10), (0, 10, 11), (1, 5, 9), (5, 11, 4), (11, 10, 2), (10, 7, 6), (7, 1, 8), (3, 9, 4), (3, 4, 2), (3, 2, 6), (3, 6, 8), (3, 8, 9), (4, 9, 5), (2, 4, 11), (6, 2, 10), (8, 6, 7), (9, 8, 1)]
        unit = [norm(c) for c in corners]
        tris = [(unit[a], unit[b], unit[c]) for a, b, c in faces]
        if fine:
            cut = []
            for a, b, c in tris:
                ab, bc, ca = norm(mid(a, b)), norm(mid(b, c)), norm(mid(c, a))
                cut += [(a, ab, ca), (b, bc, ab), (c, ca, bc), (ab, bc, ca)]
            tris = cut
        pushed: dict[tuple[float, float, float], float] = {}
        for tri in tris:
            for p in tri:
                key = (round(p[0], 4), round(p[1], 4), round(p[2], 4))
                if key not in pushed:
                    pushed[key] = 1 + (rng.random() - 0.5) * 2 * rough

        def placed(p: tuple[float, float, float]) -> tuple[float, float, float]:
            k = pushed[(round(p[0], 4), round(p[1], 4), round(p[2], 4))] * radius
            return (center[0] + p[0] * k, center[1] + p[1] * k, center[2] + p[2] * k * squash)

        for a, b, c in tris:
            # Lighter above, darker below: the sun is not the only shading a crown has.
            lit = 0.86 + 0.22 * ((a[2] + b[2] + c[2]) / 3)
            self.face([placed(a), placed(b), placed(c)], shade(color, lit), True)

    def box(self, x0: float, y0: float, z0: float, x1: float, y1: float, z1: float, color: Rgb, top: Rgb | None = None, bottom: bool = False) -> None:
        self.face([(x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1)], color)
        self.face([(x1, y0, z0), (x1, y1, z0), (x1, y1, z1), (x1, y0, z1)], color)
        self.face([(x1, y1, z0), (x0, y1, z0), (x0, y1, z1), (x1, y1, z1)], color)
        self.face([(x0, y1, z0), (x0, y0, z0), (x0, y0, z1), (x0, y1, z1)], color)
        self.face([(x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)], top or color)
        if bottom:
            self.face([(x0, y1, z0), (x1, y1, z0), (x1, y0, z0), (x0, y0, z0)], color)

    def add(self, name: str) -> None:
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(self.verts, [], self.faces)
        paint = mesh.color_attributes.new(name="Color", type="FLOAT_COLOR", domain="CORNER")
        at = 0
        for face, color, leaf, glow in zip(self.faces, self.colors, self.leaves, self.glows):
            for _ in face:
                # The colour's fourth part says what the face is: 1 is solid, LEAF a leaf, GLOW one that glows.
                paint.data[at].color = (*color, GLOW if glow else LEAF if leaf else 1.0)
                at += 1
        mesh.color_attributes.active_color = paint
        mesh.update()
        mesh.validate()
        bpy.context.scene.collection.objects.link(bpy.data.objects.new(name, mesh))


def norm(p: tuple[float, float, float]) -> tuple[float, float, float]:
    length = math.sqrt(p[0] ** 2 + p[1] ** 2 + p[2] ** 2)
    return (p[0] / length, p[1] / length, p[2] / length)


def mid(a: tuple[float, float, float], b: tuple[float, float, float]) -> tuple[float, float, float]:
    return ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2)


def shade(color: Rgb, by: float) -> Rgb:
    return (min(1.0, color[0] * by), min(1.0, color[1] * by), min(1.0, color[2] * by))


TRUNK: Rgb = (0.22, 0.15, 0.09)
NEEDLES: Rgb = (0.1, 0.27, 0.14)
LEAVES: Rgb = (0.21, 0.39, 0.12)


def conifer(name: str, seed: int, height: float, width: float, tiers: int, far: bool) -> None:
    rng = random.Random(seed)
    shape = Shape()
    bare = height * 0.2
    sides = 5 if far else 8
    shape.frustum(3 if far else 5, width * 0.1, width * 0.07, 0, bare + 0.3, TRUNK)
    if far:
        # Far away: one cone and a second for the top's own slope.
        shape.frustum(sides, width, 0, bare, height * 0.72, shade(NEEDLES, 0.95), leaf=True)
        shape.frustum(sides, width * 0.62, 0, height * 0.45, height, shade(NEEDLES, 1.15), leaf=True)
    else:
        for tier in range(tiers):
            part = tier / tiers
            z0 = bare + (height - bare) * part * 0.92
            z1 = min(height, z0 + (height - bare) / tiers * 1.75)
            radius = width * (1 - part * 0.78) * (0.94 + rng.random() * 0.12)
            # A skirt that droops, then the cone over it.
            shape.frustum(sides, radius, radius * 0.72, z0 - 0.18, z0 + 0.12, shade(NEEDLES, 0.82 + part * 0.25), turn=rng.random(), leaf=True)
            shape.frustum(sides, radius * 0.72, 0, z0 + 0.12, z1, shade(NEEDLES, 0.95 + part * 0.3), turn=rng.random(), leaf=True)
    shape.add(name)


def broadleaf(name: str, seed: int, height: float, width: float, crowns: int, far: bool) -> None:
    rng = random.Random(seed)
    shape = Shape()
    stem = height * 0.38
    main = width * 0.78
    # The trunk ends in the middle of the crown, not under it: no daylight between them.
    heart = stem + (height - stem) * 0.5 if far else height - main * 0.85
    shape.frustum(3 if far else 6, width * 0.085, width * 0.05, 0, heart, TRUNK)
    if far:
        shape.blob(width, (0, 0, heart), LEAVES, rng, 0.1, False, (height - stem) / (2 * width))
    else:
        shape.blob(main, (0, 0, heart), LEAVES, rng, 0.14, True)
        for i in range(crowns):
            a = 2 * math.pi * (i + rng.random() * 0.5) / crowns
            r = main * (0.5 + rng.random() * 0.14)
            reach = width - r * 0.8
            at = (math.cos(a) * reach, math.sin(a) * reach, stem + r * 0.75 + rng.random() * 0.8)
            shape.blob(r, at, shade(LEAVES, 0.9 + rng.random() * 0.25), rng, 0.16, False)
            # A branch from the trunk into this crown: it begins inside the trunk and ends inside the leaves.
            shape.frustum(4, width * 0.05, width * 0.03, stem * 0.7, at[2], TRUNK, lean=(at[0] * 0.85, at[1] * 0.85))
    shape.add(name)


STIPE: Rgb = (0.4, 0.33, 0.25)
FROND: Rgb = (0.2, 0.4, 0.13)


def palm(name: str, seed: int, height: float, reach: float, fronds: int, far: bool, stipe: Rgb = STIPE, green: Rgb = FROND, thick: float = 1.0, broad: float = 0.22) -> None:
    """A palm (#516): a bare trunk with a bend in it, and a head of fronds that rise, arch out and hang.
    A frond is `reach` long and `broad` of that wide; its faces are leaves, and it keeps them all year."""
    rng = random.Random(seed)
    shape = Shape()
    bend = (rng.random() - 0.5) * height * 0.22
    way = rng.random() * 2 * math.pi

    def trunk(share: float) -> tuple[float, float, float]:
        return (math.cos(way) * bend * share * share, math.sin(way) * bend * share * share, height * share)

    parts = 2 if far else 5
    for i in range(parts):
        a, b = trunk(i / parts), trunk((i + 1) / parts)
        # Thick at the foot, and a ring darker, a ring lighter up it.
        r0 = (0.3 if i == 0 else 0.2 - 0.07 * i / parts) * thick
        r1 = (0.2 - 0.07 * (i + 1) / parts) * thick
        shape.frustum(3 if far else 6, r0, r1, a[2], b[2], shade(stipe, 0.88 + 0.2 * (i % 2)), cx=a[0], cy=a[1], lean=(b[0] - a[0], b[1] - a[1]))
    top = trunk(1.0)
    # The heart the fronds come out of.
    shape.frustum(3 if far else 6, 0.3 * thick, 0, top[2] - 0.25, top[2] + 0.6, shade(green, 0.75), cx=top[0], cy=top[1], leaf=True)

    def up(points: list[tuple[float, float, float]], out: tuple[float, float]) -> list[tuple[float, float, float]]:
        """The face turned to the sky and away from the trunk."""
        (ax, ay, az), (bx, by, bz), (cx, cy, cz) = points[0], points[1], points[2]
        ux, uy, uz = bx - ax, by - ay, bz - az
        vx, vy, vz = cx - ax, cy - ay, cz - az
        n = (uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
        return points if n[0] * out[0] * 0.3 + n[1] * out[1] * 0.3 + n[2] > 0 else list(reversed(points))

    count = max(5, fronds * 2 // 3) if far else fronds
    steps = 2 if far else 4
    for i in range(count):
        a = 2 * math.pi * (i + rng.random() * 0.5) / count
        out = (math.cos(a), math.sin(a))
        side = (-out[1], out[0])
        length = reach * (0.85 + rng.random() * 0.3)
        # Every other frond stands higher: a head, not a wheel.
        rise = (0.75 if i % 2 else 0.3) + rng.random() * 0.2
        hang = 0.45 + rng.random() * 0.25
        lit = shade(green, 0.85 + rng.random() * 0.3)
        rows = []
        for s in range(steps + 1):
            share = s / steps
            far_out = 0.15 * thick + length * share * (1 - 0.2 * share)
            z = top[2] + 0.2 + length * (rise * share - (rise + hang) * share * share)
            wide = length * broad * (0.12 + 0.88 * (4 * share * (1 - share)) ** 0.6) * (0 if s == steps else 1)
            mid_ = (top[0] + out[0] * far_out, top[1] + out[1] * far_out, z)
            left = (mid_[0] + side[0] * wide, mid_[1] + side[1] * wide, z - (0 if far else wide * 0.4))
            right = (mid_[0] - side[0] * wide, mid_[1] - side[1] * wide, z - (0 if far else wide * 0.4))
            rows.append((left, mid_, right))
        for s in range(steps):
            (l0, m0, r0_), (l1, m1, r1_) = rows[s], rows[s + 1]
            last = s == steps - 1
            flat = [l0, r0_, m1] if last else [l0, r0_, r1_, l1]
            # The underside, darker: a frond is seen from below as often as not.
            shape.face(list(reversed(up(flat, out))), shade(lit, 0.62), True)
            if far:
                # Far away a frond is a sheet.
                shape.face(up(flat, out), lit, True)
                continue
            # Near, it is a body with a ridge along its middle and that underside: closed, so the line a style
            # draws round its models goes round the frond and not through it.
            for strip in ([l0, m0, m1] if last else [l0, m0, m1, l1], [m0, r0_, m1] if last else [m0, r0_, r1_, m1]):
                shape.face(up(strip, out), lit, True)
            if s == 0:
                # Its end at the trunk, turned to the trunk.
                shape.face(up([l0, m0, r0_], (-out[0] * 100, -out[1] * 100)), shade(lit, 0.62), True)
    shape.add(name)


WALL: Rgb = (0.92, 0.9, 0.84)
PLINTH: Rgb = (0.5, 0.48, 0.45)
TILES: Rgb = (0.52, 0.24, 0.17)
GLASS: Rgb = (0.17, 0.23, 0.3)
FRAME: Rgb = (0.82, 0.8, 0.76)
DOOR: Rgb = (0.3, 0.2, 0.13)
TIMBER: Rgb = (0.36, 0.26, 0.17)


def house(
    name: str,
    length: float,
    width: float,
    floors: int,
    pitch: float,
    roof: Rgb,
    wall: Rgb = WALL,
    chimney: bool = True,
    barn: bool = False,
    far: bool = False,
    kind: str = "gable",
    over: float = 0.45,
    upper: Rgb | None = None,
    shutters: Rgb | None = None,
    balcony: bool = False,
    frame: Rgb = FRAME,
    shop: bool = False,
    glass: Rgb = GLASS,
    door: Rgb = DOOR,
    parapet: float = 0.0,
) -> None:
    """A house, its long side and its ridge along X. `pitch` is the roof's rise over its run.

    `kind` is the roof's: "gable" (two slopes), "hip" (four) or "flat" (none, behind a parapet).
    `over` is how far the roof reaches past the walls. `upper` is the walls' colour over the
    ground floor, where it is another (timber over stone). `shutters` is their colour, by every
    window of the long walls; `balcony` puts one along the front of the first floor; `shop`
    makes the front of the ground floor a row of shop windows. `parapet` is how thick a flat
    roof's parapet is: with none it is a sheet, and a line drawn round the model (#440) has
    nothing to stand on along the roof's edge."""
    shape = Shape()
    hx, hy = length / 2, width / 2
    storey = 2.9
    eaves = 0.5 + floors * storey if not barn else 4.2
    flat = kind == "flat"
    # A flat roof lies behind a parapet; a pitched one rises to a ridge.
    top = eaves + 0.4 if flat else eaves + hy * pitch
    ridge = top
    over = 0.0 if far else over
    # The plinth, then the walls: in two bands where the upper floors are of another stuff.
    shape.box(-hx, -hy, -1.5, hx, hy, 0.5, PLINTH)
    walls_to = top if flat else eaves
    split = 0.5 + storey if upper and floors > 1 else walls_to
    bands = [(0.5, split, wall)] + ([(split, walls_to, upper)] if upper and split < walls_to else [])
    last = bands[-1][2]
    for z0, z1, color in bands:
        for y, flip in ((-hy, False), (hy, True)):
            face = [(-hx, y, z0), (hx, y, z0), (hx, y, z1), (-hx, y, z1)]
            shape.face(face[::-1] if flip else face, color)
        for x, flip in ((hx, False), (-hx, True)):
            face = [(x, -hy, z0), (x, hy, z0), (x, hy, z1), (x, -hy, z1)]
            shape.face(face[::-1] if flip else face, shade(color, 0.96))
    drop = over * pitch
    if flat:
        # The roof a little under the parapet's top, and the parapet's inner sides over it.
        deck = eaves + 0.1
        shape.face([(-hx, -hy, deck), (hx, -hy, deck), (hx, hy, deck), (-hx, hy, deck)], roof)
        if not far:
            ix, iy = hx - parapet, hy - parapet
            for y, flip in ((-iy, True), (iy, False)):
                face = [(-ix, y, deck), (ix, y, deck), (ix, y, top), (-ix, y, top)]
                shape.face(face[::-1] if flip else face, shade(last, 0.8))
            for x, flip in ((ix, True), (-ix, False)):
                face = [(x, -iy, deck), (x, iy, deck), (x, iy, top), (x, -iy, top)]
                shape.face(face[::-1] if flip else face, shade(last, 0.8))
            if parapet > 0:
                # The parapet's top, round the roof.
                shape.face([(-hx, -hy, top), (hx, -hy, top), (ix, -iy, top), (-ix, -iy, top)], last)
                shape.face([(hx, -hy, top), (hx, hy, top), (ix, iy, top), (ix, -iy, top)], last)
                shape.face([(hx, hy, top), (-hx, hy, top), (-ix, iy, top), (ix, iy, top)], last)
                shape.face([(-hx, hy, top), (-hx, -hy, top), (-ix, -iy, top), (-ix, iy, top)], last)
    elif kind == "hip":
        # Four slopes: the ridge is shorter than the house by the roof's run at either end.
        inset = min(hy, hx * 0.6)
        low = eaves - drop
        a, b = (-hx - over, -hy - over, low), (hx + over, -hy - over, low)
        c, d = (hx + over, hy + over, low), (-hx - over, hy + over, low)
        r1, r2 = (-hx + inset, 0, ridge), (hx - inset, 0, ridge)
        shape.face([a, b, r2, r1], roof)
        shape.face([r1, r2, c, d], shade(roof, 0.9))
        shape.face([b, c, r2], shade(roof, 0.95))
        shape.face([d, a, r1], shade(roof, 0.85))
        if not far and over > 0:
            # What is seen of the roof from under its eaves.
            shape.face([(a[0], a[1], low - 0.02), (d[0], d[1], low - 0.02), (c[0], c[1], low - 0.02), (b[0], b[1], low - 0.02)], shade(roof, 0.55))
    else:
        # The gables' triangles, then two slopes that reach past the walls, with a thickness seen from below.
        for x, flip in ((hx, False), (-hx, True)):
            gable = [(x, -hy, eaves), (x, hy, eaves), (x, 0, ridge)]
            shape.face(gable[::-1] if flip else gable, shade(last, 0.96))
        for side in (-1, 1):
            low = (hy + over) * side
            slope = [(-hx - over, low, eaves - drop), (hx + over, low, eaves - drop), (hx + over, 0, ridge), (-hx - over, 0, ridge)]
            shape.face(slope if side < 0 else slope[::-1], shade(roof, 1.0 if side < 0 else 0.9))
            if not far:
                under = [(x, y, z - 0.14) for x, y, z in slope]
                shape.face(under[::-1] if side < 0 else under, shade(roof, 0.55))
                edge = [slope[0], (slope[0][0], slope[0][1], slope[0][2] - 0.14), (slope[1][0], slope[1][1], slope[1][2] - 0.14), slope[1]]
                shape.face(edge if side < 0 else edge[::-1], shade(roof, 0.7))
    if far:
        shape.add(name)
        return

    def opening(x: float, z: float, w: float, h: float, side: int, color: Rgb, rim_of: Rgb | None = frame, shut: bool = False) -> None:
        """A window or a door on a long wall (`side` -1 or 1), a little proud of it."""
        y = (hy + 0.03) * side
        quad = [(x - w / 2, y, z), (x + w / 2, y, z), (x + w / 2, y, z + h), (x - w / 2, y, z + h)]
        if rim_of:
            rim = 0.09
            around = [(x - w / 2 - rim, y - 0.01 * side, z - rim), (x + w / 2 + rim, y - 0.01 * side, z - rim), (x + w / 2 + rim, y - 0.01 * side, z + h + rim), (x - w / 2 - rim, y - 0.01 * side, z + h + rim)]
            shape.face(around if side < 0 else around[::-1], rim_of)
        shape.face(quad if side < 0 else quad[::-1], color)
        if shut and shutters:
            # A shutter open flat on the wall at either side.
            leaf = w * 0.48
            for at in (x - w / 2 - 0.09 - leaf, x + w / 2 + 0.09):
                board = [(at, y, z), (at + leaf, y, z), (at + leaf, y, z + h), (at, y, z + h)]
                shape.face(board if side < 0 else board[::-1], shutters)

    def gable_opening(z: float, w: float, h: float, end: int, color: Rgb) -> None:
        x = (hx + 0.03) * end
        quad = [(x, -w / 2, z), (x, w / 2, z), (x, w / 2, z + h), (x, -w / 2, z + h)]
        shape.face(quad if end > 0 else quad[::-1], color)

    if barn:
        opening(0, 0.5, 3.4, 3.2, -1, TIMBER, None)
        for x in (-hx * 0.6, hx * 0.6):
            opening(x, 2.4, 0.9, 0.7, -1, glass)
            opening(x, 2.4, 0.9, 0.7, 1, glass)
        gable_opening(eaves - 0.4, 1.2, 1.0, 1, TIMBER)
    else:
        bays = max(2, round(length / 3.2))
        for floor in range(floors):
            sill = 0.5 + floor * storey + 0.95
            for bay in range(bays):
                x = -hx + length * (bay + 0.5) / bays
                for side in (-1, 1):
                    if floor == 0 and side < 0 and bay == bays // 2:
                        opening(x, 0.5, 1.0, 2.1, side, door)
                    elif floor == 0 and side < 0 and shop:
                        # A shop's window: nearly the bay's width, from the plinth up.
                        opening(x, 0.75, length / bays * 0.78, 2.0, side, shade(glass, 0.8))
                    else:
                        opening(x, sill, 1.05, 1.25, side, glass, shut=True)
            for end in (-1, 1):
                gable_opening(sill, 1.0, 1.25, end, glass)
        if kind == "gable" and hy * pitch > 2.2:
            # A window under the ridge.
            gable_opening(eaves + 0.3, 0.8, 0.9, 1, glass)
            gable_opening(eaves + 0.3, 0.8, 0.9, -1, glass)
    if balcony and floors > 1:
        # Along the front of the first floor: its floor, and a rail of boards.
        z0 = 0.5 + storey + 0.1
        shape.box(-hx * 0.8, -hy - 1.0, z0, hx * 0.8, -hy, z0 + 0.12, shade(TIMBER, 0.8), bottom=True)
        shape.box(-hx * 0.8, -hy - 1.0, z0 + 0.12, hx * 0.8, -hy - 0.92, z0 + 0.95, TIMBER)
    if chimney:
        cx, cy = hx * 0.45, hy * 0.35
        foot = eaves if not flat else eaves + 0.1
        shape.box(cx - 0.3, cy - 0.3, foot, cx + 0.3, cy + 0.3, ridge + 0.6, shade(PLINTH, 1.1), top=shade(PLINTH, 0.5))
    shape.add(name)


# The regions' houses (#437): what is built where, by its roof, its walls and what is on them.
SLATE: Rgb = (0.3, 0.28, 0.27)
STONE: Rgb = (0.82, 0.8, 0.74)
LARCH: Rgb = (0.4, 0.27, 0.16)
TERRACOTTA: Rgb = (0.66, 0.36, 0.22)
STUCCO: Rgb = (0.93, 0.88, 0.76)
LIME: Rgb = (0.94, 0.93, 0.88)
OCHRE: Rgb = (0.9, 0.74, 0.48)
FALU: Rgb = (0.5, 0.13, 0.1)
TAR: Rgb = (0.2, 0.2, 0.22)
WHITE: Rgb = (0.95, 0.95, 0.93)
GREEN: Rgb = (0.2, 0.36, 0.22)
BLUE: Rgb = (0.2, 0.35, 0.55)


def regional(tail: str, far: bool) -> None:
    # Alpine: a wide roof of a low pitch far over the walls, timber over stone, a balcony, shutters.
    house("alpine_chalet" + tail, 11.0, 9.0, 2, 0.42, SLATE, STONE, far=far, over=0.9, upper=LARCH, shutters=GREEN, balcony=True)
    house("alpine_small" + tail, 8.5, 7.5, 1, 0.45, SLATE, STONE, far=far, over=0.8, shutters=(0.5, 0.16, 0.14))
    house("alpine_large" + tail, 14.0, 11.0, 3, 0.4, shade(SLATE, 0.9), STONE, far=far, over=0.9, upper=LARCH, shutters=GREEN, balcony=True)
    house("alpine_barn" + tail, 15.0, 9.0, 1, 0.45, SLATE, LARCH, chimney=False, barn=True, far=far, over=0.7)
    house("alpine_long" + tail, 15.0, 7.5, 1, 0.45, SLATE, STONE, far=far, over=0.8, shutters=GREEN)
    # Mediterranean: stucco and lime, terracotta of a low pitch on four slopes, or a flat roof; shutters.
    house("med_casa" + tail, 10.0, 8.0, 2, 0.32, TERRACOTTA, STUCCO, chimney=False, far=far, kind="hip", over=0.3, shutters=GREEN)
    house("med_low" + tail, 12.0, 7.0, 1, 0.3, TERRACOTTA, LIME, far=far, over=0.3, shutters=BLUE)
    house("med_villa" + tail, 14.0, 10.0, 2, 0.32, shade(TERRACOTTA, 0.92), OCHRE, chimney=False, far=far, kind="hip", over=0.35, shutters=GREEN, balcony=True)
    house("med_flat" + tail, 9.0, 8.0, 2, 0.0, (0.8, 0.77, 0.7), LIME, chimney=False, far=far, kind="flat", shutters=BLUE)
    house("med_tall" + tail, 11.0, 9.0, 3, 0.3, TERRACOTTA, (0.9, 0.8, 0.66), chimney=False, far=far, kind="hip", over=0.3, shutters=(0.4, 0.26, 0.18))
    # The low ones of one floor, which most of a village is: a small one, and a long one (a farm, a row).
    house("med_small" + tail, 9.0, 7.5, 1, 0.3, TERRACOTTA, STUCCO, chimney=False, far=far, kind="hip", over=0.3, shutters=GREEN)
    house("med_long" + tail, 18.0, 8.0, 1, 0.3, shade(TERRACOTTA, 0.92), LIME, far=far, over=0.3, shutters=BLUE)
    # Nordic: painted boards, white frames, a steep dark roof.
    house("nordic_red" + tail, 9.0, 7.0, 1, 0.9, TAR, FALU, far=far, over=0.3, frame=WHITE)
    house("nordic_yellow" + tail, 10.5, 8.0, 2, 0.9, TAR, (0.86, 0.7, 0.3), far=far, over=0.3, frame=WHITE)
    house("nordic_white" + tail, 12.0, 8.0, 2, 0.85, (0.24, 0.24, 0.26), (0.92, 0.92, 0.9), far=far, over=0.3, frame=(0.5, 0.52, 0.55))
    house("nordic_long" + tail, 15.0, 7.0, 1, 0.8, TAR, FALU, far=far, over=0.3, frame=WHITE)
    house("nordic_barn" + tail, 16.0, 9.0, 1, 0.7, TAR, FALU, chimney=False, barn=True, far=far, over=0.3)
    # A town's blocks, anywhere: floors over shops, a flat roof or a low one.
    house("block_three" + tail, 14.0, 11.0, 3, 0.0, (0.5, 0.48, 0.46), (0.7, 0.62, 0.55), chimney=False, far=far, kind="flat", shop=True)
    house("block_four" + tail, 18.0, 12.0, 4, 0.0, (0.5, 0.48, 0.46), (0.78, 0.74, 0.68), chimney=False, far=far, kind="flat", shop=True)
    house("block_five" + tail, 22.0, 13.0, 5, 0.25, (0.36, 0.36, 0.4), (0.8, 0.76, 0.66), chimney=False, far=far, kind="hip", over=0.3, shop=True)


# The cyberpunk style's models (#440): the same kinds of thing, standing where the natural ones stand.
# What glows is white: a thing's own tint, given by the app, is its neon's colour.
NIGHT: Rgb = (0.035, 0.04, 0.065)
STEEL: Rgb = (0.07, 0.08, 0.11)
PANE: Rgb = (0.02, 0.03, 0.05)
NEON: Rgb = (1.0, 1.0, 1.0)


def light_pole(name: str, seed: int, height: float, rings: int, far: bool) -> None:
    """Where a conifer stands: a dark pole with rings of light up it and a light at its top."""
    rng = random.Random(seed)
    shape = Shape()
    sides = 3 if far else 6
    shape.frustum(sides, 0.16, 0.1, 0, height, STEEL)
    if far:
        # Far away: the upper third alight, and no more.
        shape.frustum(4, 0.34, 0.2, height * 0.66, height, NEON, glow=True)
    else:
        for ring in range(rings):
            z = height * (0.35 + 0.5 * ring / max(1, rings - 1)) + (rng.random() - 0.5) * 0.3
            shape.frustum(8, 0.5, 0.42, z, z + 0.16, NEON, glow=True)
            shape.frustum(8, 0.42, 0.5, z - 0.16, z, shade(NEON, 0.7), glow=True)
        shape.frustum(6, 0.3, 0, height - 0.1, height + 0.9, NEON, glow=True)
    shape.add(name)


def hologram(name: str, seed: int, height: float, width: float, far: bool) -> None:
    """Where a broadleaf stands: a tree that is not there, drawn in rings of light over a projector."""
    rng = random.Random(seed)
    shape = Shape()
    stem = height * 0.3
    # The projector: a low dark drum, and the beam's foot alight on it.
    shape.frustum(3 if far else 6, 0.45, 0.3, 0, 0.35, STEEL, closed=False)
    shape.frustum(3 if far else 6, 0.22, 0.0, 0.35, 0.6, shade(NEON, 0.8), glow=True)
    rings = 3 if far else 7
    sides = 5 if far else 10
    thick = 0.3 if far else 0.14
    for ring in range(rings):
        part = (ring + 0.5) / rings
        z = stem + (height - stem) * part
        # A crown's outline: widest a little under its middle.
        radius = width * math.sin(math.pi * (0.12 + 0.88 * part)) ** 0.8 * (1 if far else 0.94 + rng.random() * 0.12)
        shape.frustum(sides, radius, radius * 0.9, z, z + thick, shade(NEON, 0.75 + 0.25 * part), turn=rng.random(), glow=True)
        if not far:
            shape.frustum(sides, radius * 0.9, radius, z - thick, z, shade(NEON, 0.55 + 0.2 * part), turn=rng.random(), glow=True)
    shape.add(name)


def neon_block(name: str, length: float, width: float, floors: int, far: bool, seed: int, sign: bool = False) -> None:
    """A house as a block of the night: dark walls of the house's own floors, a strip of lit
    windows along each, a line of light round its roof. Its long side along X."""
    rng = random.Random(seed)
    shape = Shape()
    hx, hy = length / 2, width / 2
    storey = 2.9
    eaves = 0.5 + floors * storey
    top = eaves + 0.4
    shape.box(-hx, -hy, -1.5, hx, hy, 0.5, STEEL)

    def band(z0: float, z1: float, color: Rgb, glow: bool = False) -> None:
        for y, flip in ((-hy, False), (hy, True)):
            face = [(-hx, y, z0), (hx, y, z0), (hx, y, z1), (-hx, y, z1)]
            shape.face(face[::-1] if flip else face, color, glow=glow)
        for x, flip in ((hx, False), (-hx, True)):
            face = [(x, -hy, z0), (x, hy, z0), (x, hy, z1), (x, -hy, z1)]
            shape.face(face[::-1] if flip else face, shade(color, 0.9), glow=glow)

    def panes(z0: float, z1: float) -> None:
        """A strip of windows round the block: some lit, some dark, a dark post between two."""
        for y, flip, a, b in ((-hy, False, -hx, hx), (hy, True, -hx, hx)):
            bays = max(2, round((b - a) / 2.4))
            for bay in range(bays):
                x0 = a + (b - a) * bay / bays
                x1 = a + (b - a) * (bay + 1) / bays
                lit = rng.random() < 0.62
                post = [(x0, y, z0), (x0 + 0.22, y, z0), (x0 + 0.22, y, z1), (x0, y, z1)]
                shape.face(post[::-1] if flip else post, NIGHT)
                pane = [(x0 + 0.22, y, z0), (x1, y, z0), (x1, y, z1), (x0 + 0.22, y, z1)]
                shape.face(pane[::-1] if flip else pane, shade(NEON, 0.55 + rng.random() * 0.45) if lit else PANE, glow=lit)
        for x, flip in ((hx, False), (-hx, True)):
            bays = max(2, round(width / 2.4))
            for bay in range(bays):
                y0 = -hy + width * bay / bays
                y1 = -hy + width * (bay + 1) / bays
                lit = rng.random() < 0.62
                post = [(x, y0, z0), (x, y0 + 0.22, z0), (x, y0 + 0.22, z1), (x, y0, z1)]
                shape.face(post[::-1] if flip else post, NIGHT)
                pane = [(x, y0 + 0.22, z0), (x, y1, z0), (x, y1, z1), (x, y0 + 0.22, z1)]
                shape.face(pane[::-1] if flip else pane, shade(NEON, 0.5 + rng.random() * 0.4) if lit else PANE, glow=lit)

    for floor in range(floors):
        z = 0.5 + floor * storey
        band(z, z + 1.0, NIGHT)
        if far:
            # Far away the strip is one light, dimmer by the dark windows in it.
            band(z + 1.0, z + 2.2, shade(NEON, 0.45), glow=True)
        else:
            panes(z + 1.0, z + 2.2)
        band(z + 2.2, z + storey, NIGHT)
    # The parapet, and the line of light round its top.
    band(eaves, top - 0.14, NIGHT)
    band(top - 0.14, top, NEON, glow=True)
    deck = eaves + 0.1
    shape.face([(-hx, -hy, deck), (hx, -hy, deck), (hx, hy, deck), (-hx, hy, deck)], PANE)
    if not far:
        for y, flip in ((-hy, True), (hy, False)):
            face = [(-hx, y, deck), (hx, y, deck), (hx, y, top), (-hx, y, top)]
            shape.face(face[::-1] if flip else face, PANE)
        for x, flip in ((hx, True), (-hx, False)):
            face = [(x, -hy, deck), (x, hy, deck), (x, hy, top), (x, -hy, top)]
            shape.face(face[::-1] if flip else face, PANE)
        # A door alight on the front, and on the roof a mast with a light at its top.
        door = [(-0.6, -hy - 0.03, 0.5), (0.6, -hy - 0.03, 0.5), (0.6, -hy - 0.03, 2.6), (-0.6, -hy - 0.03, 2.6)]
        shape.face(door, shade(NEON, 0.8), glow=True)
        mx, my = hx * 0.5, hy * 0.3
        shape.frustum(4, 0.08, 0.04, deck, top + 2.2 + floors * 0.4, STEEL, cx=mx, cy=my)
        shape.frustum(4, 0.16, 0.0, top + 2.2 + floors * 0.4, top + 2.6 + floors * 0.4, NEON, cx=mx, cy=my, glow=True)
        if sign:
            # A sign down the front's corner, the height of the upper floors.
            x0, x1 = -hx + 0.5, -hx + 1.3
            y = -hy - 0.35
            shape.box(x0, y, 0.5 + storey, x1, -hy, eaves - 0.3, STEEL, bottom=True)
            plate = [(x0 + 0.08, y - 0.02, 0.5 + storey + 0.15), (x1 - 0.08, y - 0.02, 0.5 + storey + 0.15), (x1 - 0.08, y - 0.02, eaves - 0.45), (x0 + 0.08, y - 0.02, eaves - 0.45)]
            shape.face(plate, NEON, glow=True)
    shape.add(name)


def cyberpunk() -> None:
    for far in (False, True):
        tail = "_far" if far else ""
        light_pole("pole_a" + tail, 41, 9.5, 3, far)
        light_pole("pole_b" + tail, 42, 12.5, 4, far)
        light_pole("pole_c" + tail, 43, 7.0, 2, far)
        hologram("holo_a" + tail, 51, 7.6, 3.0, far)
        hologram("holo_b" + tail, 52, 9.4, 3.6, far)
        hologram("holo_c" + tail, 53, 6.0, 2.6, far)
        # Of the natural houses' sizes and floors, so a building is the model it would be there.
        neon_block("neon_one" + tail, 9.0, 7.0, 1, far, 61)
        neon_block("neon_two" + tail, 10.5, 8.0, 2, far, 62, sign=True)
        neon_block("neon_long" + tail, 15.0, 7.5, 1, far, 63)
        neon_block("neon_three" + tail, 12.0, 9.5, 3, far, 64, sign=True)
        neon_block("neon_hall" + tail, 17.0, 9.0, 1, far, 65)
        neon_block("neon_block_three" + tail, 14.0, 11.0, 3, far, 66, sign=True)
        neon_block("neon_block_four" + tail, 18.0, 12.0, 4, far, 67, sign=True)
        neon_block("neon_block_five" + tail, 22.0, 13.0, 5, far, 68, sign=True)


# The cartoon style's models (#440): the same kinds of thing, standing where the natural ones stand, in
# few big shapes and bright colours. The app draws a dark line round them.
BARK: Rgb = (0.5, 0.31, 0.17)
FIR: Rgb = (0.1, 0.52, 0.32)
CROWN: Rgb = (0.4, 0.74, 0.2)
PANES: Rgb = (0.45, 0.78, 0.95)
CREAM: Rgb = (1.0, 0.94, 0.78)
CHERRY: Rgb = (0.86, 0.2, 0.18)
SKY: Rgb = (0.5, 0.78, 0.95)
SUN: Rgb = (1.0, 0.8, 0.25)
ROSE: Rgb = (0.98, 0.62, 0.66)
MINT: Rgb = (0.62, 0.9, 0.72)
NAVY: Rgb = (0.2, 0.3, 0.62)
PLUM: Rgb = (0.5, 0.26, 0.56)
TANGERINE: Rgb = (0.96, 0.5, 0.14)
TEAL: Rgb = (0.1, 0.55, 0.55)
COCOA: Rgb = (0.42, 0.24, 0.14)


def toon_fir(name: str, seed: int, height: float, width: float, tiers: int, far: bool) -> None:
    """Where a conifer stands: a thick trunk and a few fat cones, one over another."""
    rng = random.Random(seed)
    shape = Shape()
    bare = height * 0.16
    shape.frustum(4 if far else 8, width * 0.17, width * 0.13, 0, bare + 0.5, BARK)
    sides = 6 if far else 10
    tiers = 2 if far else tiers
    for tier in range(tiers):
        part = tier / tiers
        z0 = bare + (height - bare) * part * 0.8
        z1 = height if tier == tiers - 1 else z0 + (height - bare) / tiers * 1.5
        radius = width * (1 - part * 0.6)
        turn = rng.random()
        # A rounded skirt, then the cone over it.
        shape.frustum(sides, radius * 0.8, radius, z0 - 0.3, z0, shade(FIR, 0.8 + part * 0.2), turn=turn, leaf=True, closed=not far)
        shape.frustum(sides, radius, 0, z0, z1, shade(FIR, 0.95 + part * 0.25), turn=turn, leaf=True)
    shape.add(name)


def toon_tree(name: str, seed: int, height: float, width: float, crowns: int, far: bool) -> None:
    """Where a broadleaf stands: a thick trunk and round crowns, nearly smooth."""
    rng = random.Random(seed)
    shape = Shape()
    stem = height * 0.34
    main = width * 0.86
    heart = height - main * 0.84
    shape.frustum(4 if far else 8, width * 0.15, width * 0.1, 0, heart, BARK)
    if far:
        shape.blob(width, (0, 0, stem + (height - stem) * 0.5), CROWN, rng, 0.03, False, (height - stem) / (2 * width))
    else:
        shape.blob(main, (0, 0, heart), CROWN, rng, 0.04, True, 0.92)
        for i in range(crowns):
            a = 2 * math.pi * (i + rng.random() * 0.4) / crowns
            r = main * (0.55 + rng.random() * 0.1)
            reach = width - r * 0.75
            at = (math.cos(a) * reach, math.sin(a) * reach, stem + r * 0.8 + rng.random() * 0.5)
            shape.blob(r, at, shade(CROWN, 0.92 + rng.random() * 0.16), rng, 0.04, True, 0.92)
            # A bough into this crown: seen when the leaves are gone.
            shape.frustum(5, width * 0.07, width * 0.045, stem * 0.75, at[2], BARK, lean=(at[0] * 0.85, at[1] * 0.85))
    shape.add(name)


def cartoon() -> None:
    for far in (False, True):
        tail = "_far" if far else ""
        toon_fir("toon_fir_a" + tail, 71, 9.6, 2.5, 3, far)
        toon_fir("toon_fir_b" + tail, 72, 12.5, 2.3, 4, far)
        toon_fir("toon_fir_c" + tail, 73, 7.2, 2.6, 2, far)
        toon_tree("toon_tree_a" + tail, 81, 7.6, 3.0, 2, far)
        toon_tree("toon_tree_b" + tail, 82, 9.4, 3.6, 3, far)
        toon_tree("toon_tree_c" + tail, 83, 6.0, 2.6, 1, far)
        # Where a palm stands: a fat trunk and a few broad fronds.
        toon = {"stipe": BARK, "green": CROWN, "thick": 1.7, "broad": 0.36}
        palm("toon_palm_a" + tail, 91, 8.0, 2.8, 6, far, **toon)
        palm("toon_palm_b" + tail, 92, 10.0, 3.0, 7, far, **toon)
        palm("toon_palm_c" + tail, 93, 6.0, 2.5, 6, far, **toon)
        look = {"far": far, "over": 0.7, "frame": WHITE, "glass": PANES, "door": COCOA}
        # Of the natural houses' sizes and floors, so a building is the model it would be there.
        house("toon_cottage" + tail, 9.0, 7.0, 1, 0.85, CHERRY, CREAM, shutters=TEAL, **look)
        house("toon_two" + tail, 10.5, 8.0, 2, 0.8, NAVY, SUN, shutters=WHITE, **look)
        house("toon_long" + tail, 15.0, 7.5, 1, 0.7, TANGERINE, SKY, shutters=WHITE, **look)
        house("toon_three" + tail, 12.0, 9.5, 3, 0.65, PLUM, ROSE, shutters=WHITE, **look)
        house("toon_barn" + tail, 17.0, 9.0, 1, 0.6, (0.3, 0.3, 0.36), CHERRY, chimney=False, barn=True, **look)
        flat = {**look, "over": 0.3, "chimney": False, "shop": True}
        house("toon_block_three" + tail, 14.0, 11.0, 3, 0.0, (0.55, 0.5, 0.6), MINT, kind="flat", parapet=0.25, **flat)
        house("toon_block_four" + tail, 18.0, 12.0, 4, 0.0, (0.55, 0.5, 0.6), ROSE, kind="flat", parapet=0.25, **flat)
        house("toon_block_five" + tail, 22.0, 13.0, 5, 0.3, TEAL, CREAM, kind="hip", **flat)


def natural() -> None:
    for far in (False, True):
        tail = "_far" if far else ""
        conifer("conifer_a" + tail, 11, 9.6, 2.3, 4, far)
        conifer("conifer_b" + tail, 12, 12.5, 2.0, 5, far)
        conifer("conifer_c" + tail, 13, 7.2, 2.5, 3, far)
        broadleaf("broadleaf_a" + tail, 21, 7.6, 3.0, 3, far)
        broadleaf("broadleaf_b" + tail, 22, 9.4, 3.6, 4, far)
        broadleaf("broadleaf_c" + tail, 23, 6.0, 2.6, 2, far)
        palm("palm_a" + tail, 31, 8.5, 2.8, 10, far)
        palm("palm_b" + tail, 32, 11.0, 3.1, 11, far)
        palm("palm_c" + tail, 33, 6.0, 2.5, 9, far)
        house("house_cottage" + tail, 9.0, 7.0, 1, 0.75, TILES, far=far)
        house("house_two" + tail, 10.5, 8.0, 2, 0.7, TILES, far=far)
        house("house_long" + tail, 15.0, 7.5, 1, 0.6, shade(TILES, 0.9), far=far)
        house("house_three" + tail, 12.0, 9.5, 3, 0.55, shade(TILES, 0.85), far=far)
        house("house_barn" + tail, 17.0, 9.0, 1, 0.5, (0.42, 0.36, 0.33), wall=(0.74, 0.62, 0.48), chimney=False, barn=True, far=far)
        regional(tail, far)


# A style's models are those of the function of its name: the file is `<style>.glb`.
STYLES = {"natural": natural, "cyberpunk": cyberpunk, "cartoon": cartoon}


def build(out: str) -> None:
    # The exporter's options below are of this Blender and later.
    assert bpy.app.version >= (4, 2), f"Blender 4.2 or later is needed, this is {bpy.app.version_string}"
    style = out.replace("\\", "/").rsplit("/", 1)[-1].rsplit(".", 1)[0]
    assert style in STYLES, f"no style \"{style}\": one of {sorted(STYLES)}"
    bpy.ops.wm.read_factory_settings(use_empty=True)
    STYLES[style]()
    bpy.ops.export_scene.gltf(
        filepath=out,
        export_format="GLB",
        export_yup=True,
        export_apply=True,
        export_normals=True,
        export_texcoords=False,
        export_materials="NONE",
        export_vertex_color="ACTIVE",
        export_active_vertex_color_when_no_material=True,
        export_animations=False,
        export_cameras=False,
        export_lights=False,
        export_extras=False,
    )
    triangles = sum(sum(len(p.vertices) - 2 for p in o.data.polygons) for o in bpy.data.objects)
    print(f"world assets: {len(bpy.data.objects)} models, {triangles} triangles -> {out}")


if __name__ == "__main__":
    build(sys.argv[sys.argv.index("--") + 1])
