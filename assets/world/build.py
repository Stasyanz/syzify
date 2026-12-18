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


class Shape:
    """Faces with a colour each, gathered before they become a mesh."""

    def __init__(self) -> None:
        self.verts: list[tuple[float, float, float]] = []
        self.faces: list[list[int]] = []
        self.colors: list[Rgb] = []
        # Which faces are leaves or needles: the app repaints them by the season, and takes them off in winter.
        self.leaves: list[bool] = []

    def face(self, points: list[tuple[float, float, float]], color: Rgb, leaf: bool = False) -> None:
        at = len(self.verts)
        self.verts.extend(points)
        self.faces.append(list(range(at, at + len(points))))
        self.colors.append(color)
        self.leaves.append(leaf)

    def frustum(self, sides: int, r0: float, r1: float, z0: float, z1: float, color: Rgb, cx: float = 0.0, cy: float = 0.0, turn: float = 0.0, closed: bool = False, lean: tuple[float, float] = (0.0, 0.0), leaf: bool = False) -> None:
        """A ring of faces from radius `r0` at `z0` to `r1` at `z1`; a cone where `r1` is 0.
        Its top stands `lean` aside of its foot: a branch, not a post."""
        tx, ty = cx + lean[0], cy + lean[1]
        ring = [(math.cos(turn + 2 * math.pi * i / sides), math.sin(turn + 2 * math.pi * i / sides)) for i in range(sides)]
        for i in range(sides):
            (ax, ay), (bx, by) = ring[i], ring[(i + 1) % sides]
            low = [(cx + ax * r0, cy + ay * r0, z0), (cx + bx * r0, cy + by * r0, z0)]
            if r1 == 0:
                self.face([*low, (tx, ty, z1)], color, leaf)
            else:
                self.face([*low, (tx + bx * r1, ty + by * r1, z1), (tx + ax * r1, ty + ay * r1, z1)], color, leaf)
        if closed:
            self.face([(cx + x * r0, cy + y * r0, z0) for x, y in reversed(ring)], color, leaf)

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
        for face, color, leaf in zip(self.faces, self.colors, self.leaves):
            for _ in face:
                # The colour's fourth part says what the face is: 1 is solid, LEAF a leaf.
                paint.data[at].color = (*color, LEAF if leaf else 1.0)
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


WALL: Rgb = (0.92, 0.9, 0.84)
PLINTH: Rgb = (0.5, 0.48, 0.45)
TILES: Rgb = (0.52, 0.24, 0.17)
GLASS: Rgb = (0.17, 0.23, 0.3)
FRAME: Rgb = (0.82, 0.8, 0.76)
DOOR: Rgb = (0.3, 0.2, 0.13)
TIMBER: Rgb = (0.36, 0.26, 0.17)


def house(name: str, length: float, width: float, floors: int, pitch: float, roof: Rgb, wall: Rgb = WALL, chimney: bool = True, barn: bool = False, far: bool = False) -> None:
    """A house with a gabled roof, its ridge along X. `pitch` is the roof's rise over its run."""
    shape = Shape()
    hx, hy = length / 2, width / 2
    storey = 2.9
    eaves = 0.5 + floors * storey if not barn else 4.2
    ridge = eaves + hy * pitch
    over = 0.0 if far else 0.45
    # The plinth, then the walls; the gables' triangles with the walls.
    shape.box(-hx, -hy, -1.5, hx, hy, 0.5, PLINTH)
    for y, flip in ((-hy, False), (hy, True)):
        wall_face = [(-hx, y, 0.5), (hx, y, 0.5), (hx, y, eaves), (-hx, y, eaves)]
        shape.face(wall_face[::-1] if flip else wall_face, wall)
    for x, flip in ((hx, False), (-hx, True)):
        gable = [(x, -hy, 0.5), (x, hy, 0.5), (x, hy, eaves), (x, 0, ridge), (x, -hy, eaves)]
        shape.face(gable[::-1] if flip else gable, shade(wall, 0.96))
    # The roof: two slopes that reach past the walls, with a thickness seen from below.
    drop = over * pitch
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

    def opening(x: float, z: float, w: float, h: float, side: int, color: Rgb, frame: Rgb | None = FRAME) -> None:
        """A window or a door on a long wall (`side` -1 or 1), a little proud of it."""
        y = (hy + 0.03) * side
        quad = [(x - w / 2, y, z), (x + w / 2, y, z), (x + w / 2, y, z + h), (x - w / 2, y, z + h)]
        if frame:
            rim = 0.09
            around = [(x - w / 2 - rim, y - 0.01 * side, z - rim), (x + w / 2 + rim, y - 0.01 * side, z - rim), (x + w / 2 + rim, y - 0.01 * side, z + h + rim), (x - w / 2 - rim, y - 0.01 * side, z + h + rim)]
            shape.face(around if side < 0 else around[::-1], frame)
        shape.face(quad if side < 0 else quad[::-1], color)

    def gable_opening(z: float, w: float, h: float, end: int, color: Rgb) -> None:
        x = (hx + 0.03) * end
        quad = [(x, -w / 2, z), (x, w / 2, z), (x, w / 2, z + h), (x, -w / 2, z + h)]
        shape.face(quad if end > 0 else quad[::-1], color)

    if barn:
        opening(0, 0.5, 3.4, 3.2, -1, TIMBER, None)
        for x in (-hx * 0.6, hx * 0.6):
            opening(x, 2.4, 0.9, 0.7, -1, GLASS)
            opening(x, 2.4, 0.9, 0.7, 1, GLASS)
        gable_opening(eaves - 0.4, 1.2, 1.0, 1, TIMBER)
    else:
        bays = max(2, round(length / 3.2))
        for floor in range(floors):
            sill = 0.5 + floor * storey + 0.95
            for bay in range(bays):
                x = -hx + length * (bay + 0.5) / bays
                for side in (-1, 1):
                    if floor == 0 and side < 0 and bay == bays // 2:
                        opening(x, 0.5, 1.0, 2.1, side, DOOR)
                    else:
                        opening(x, sill, 1.05, 1.25, side, GLASS)
            for end in (-1, 1):
                gable_opening(sill, 1.0, 1.25, end, GLASS)
        if hy * pitch > 2.2:
            # A window under the ridge.
            gable_opening(eaves + 0.3, 0.8, 0.9, 1, GLASS)
            gable_opening(eaves + 0.3, 0.8, 0.9, -1, GLASS)
    if chimney:
        cx, cy = hx * 0.45, hy * 0.35
        shape.box(cx - 0.3, cy - 0.3, eaves, cx + 0.3, cy + 0.3, ridge + 0.6, shade(PLINTH, 1.1), top=shade(PLINTH, 0.5))
    shape.add(name)


def build(out: str) -> None:
    # The exporter's options below are of this Blender and later.
    assert bpy.app.version >= (4, 2), f"Blender 4.2 or later is needed, this is {bpy.app.version_string}"
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for far in (False, True):
        tail = "_far" if far else ""
        conifer("conifer_a" + tail, 11, 9.6, 2.3, 4, far)
        conifer("conifer_b" + tail, 12, 12.5, 2.0, 5, far)
        conifer("conifer_c" + tail, 13, 7.2, 2.5, 3, far)
        broadleaf("broadleaf_a" + tail, 21, 7.6, 3.0, 3, far)
        broadleaf("broadleaf_b" + tail, 22, 9.4, 3.6, 4, far)
        broadleaf("broadleaf_c" + tail, 23, 6.0, 2.6, 2, far)
        house("house_cottage" + tail, 9.0, 7.0, 1, 0.75, TILES, far=far)
        house("house_two" + tail, 10.5, 8.0, 2, 0.7, TILES, far=far)
        house("house_long" + tail, 15.0, 7.5, 1, 0.6, shade(TILES, 0.9), far=far)
        house("house_three" + tail, 12.0, 9.5, 3, 0.55, shade(TILES, 0.85), far=far)
        house("house_barn" + tail, 17.0, 9.0, 1, 0.5, (0.42, 0.36, 0.33), wall=(0.74, 0.62, 0.48), chimney=False, barn=True, far=far)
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
