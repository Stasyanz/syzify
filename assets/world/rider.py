"""The 3D world's rider and road bike (#470), built by Blender without its window:

    blender -b -t 1 --factory-startup --python-exit-code 1 -P assets/world/rider.py -- <out.glb>

or `npm run build:assets`. The bike is made here, by rule, from nothing, as
the world's other models are (see build.py). The rider's body is a human's,
made by human.py (which see) and kept beside this as human.glb: it is read
here, dressed and seated.

The bike is in parts, each an object whose origin is the joint it turns
about, drawn as it lies at rest; the rider is one body on a skeleton (#562),
whose bones the app turns. The app puts each where the pedalling has it
(src/components/training/world/riderParts.ts, which has the same measures as
the ones below, and a test that holds the two together):

    bike     the frame, the bars, the saddle, the chain: stands on the ground
    wheel    one wheel, about its axle (the app draws it twice)
    cranks   both arms and the ring, about the bracket, the right arm up
    pedal    one pedal, about its axle, the right one (the left is it mirrored)
    body     the rider on the bike, both legs at rest as `REST` has them,
             and its skeleton (`bones` below names them)

A metre is a unit; X is
the rider's right, Y forward, Z up (the exporter turns it to three.js's).
Faces are smooth; colours are in their corners. A colour's fourth part says
whose the colour is: 1 the model's own, 0.5 the rider's kit, 0.25 the
frame's paint (the app paints those two: the model has them white).

With `--preview <out.png> [crank radians]` after the file's name the rider
is also put together and a picture of it rendered, to look at.
"""

import math
import os
import sys

import bmesh
import bpy
from mathutils import Matrix, Quaternion, Vector

Rgba = tuple[float, float, float, float]
Side = tuple[float, float]
# Which bones a point follows, and how much each: the shares add up to one.
Skin = dict[str, float]

KIT: Rgba = (1.0, 1.0, 1.0, 0.5)
# The kit's own colour, darker: a panel, a cuff.
TRIM: Rgba = (0.42, 0.42, 0.42, 0.5)
PAINT: Rgba = (1.0, 1.0, 1.0, 0.25)
SKIN: Rgba = (0.62, 0.37, 0.24, 1.0)
BIBS: Rgba = (0.012, 0.012, 0.016, 1.0)
BLACK: Rgba = (0.012, 0.012, 0.014, 1.0)
RUBBER: Rgba = (0.02, 0.02, 0.022, 1.0)
CARBON: Rgba = (0.035, 0.036, 0.042, 1.0)
STEEL: Rgba = (0.16, 0.17, 0.19, 1.0)
WHITE: Rgba = (0.86, 0.86, 0.84, 1.0)
LENS: Rgba = (0.02, 0.03, 0.06, 1.0)
# A helmet's foam, seen in the walls of its vents.
FOAM: Rgba = (0.2, 0.2, 0.21, 1.0)

# The measures the app's rider.ts has too: a point is metres forward of the bike's middle, and up.
WHEEL = 0.34
REAR: Side = (-0.5, WHEEL)
FRONT: Side = (0.52, WHEEL)
BRACKET: Side = (-0.06, 0.29)
CLUSTER: Side = (-0.2, 0.8)
SADDLE: Side = (-0.25, 1.01)
HEAD_TOP: Side = (0.36, 0.87)
HEAD_LOW: Side = (0.4, 0.74)
CLAMP: Side = (0.47, 0.93)
HOODS: Side = (0.58, 0.985)
HIP: Side = (-0.23, 1.1)
SHOULDER: Side = (0.2, 1.45)
HEAD: Side = (0.381, 1.687)
CRANK = 0.17
THIGH = 0.44
SHIN = 0.48
PEDAL_OUT = 0.12
HIP_OUT = 0.113
HAND_OUT = 0.2
# The wrist from the hood's top: behind it and level with its body, and out of the hood's line by
# `WRIST_OUT`, the palm lying against the hood's outer side.
WRIST: Side = (-0.092, -0.004)
WRIST_OUT = 0.026
SHOULDER_OUT = 0.216
# The ankle from the pedal's axle when the foot lies flat, and the elbow's hang.
ANKLE: Side = (-0.1, 0.1)
ELBOW = 0.09
CHAIN_OUT = 0.05


def at(p: Side, out: float = 0.0) -> Vector:
    """The side view's point, `out` metres to the rider's right."""
    return Vector((out, p[0], p[1]))


def lerp(a: Side, b: Side, share: float) -> Side:
    return (a[0] + (b[0] - a[0]) * share, a[1] + (b[1] - a[1]) * share)


class Part:
    """Faces with a colour each, gathered before they become an object."""

    def __init__(self) -> None:
        self.verts: list[Vector] = []
        self.faces: list[list[int]] = []
        self.colors: list[Rgba] = []
        # A point's bones, by the point's number: of a part that has a skeleton.
        self.skins: dict[int, Skin] = {}
        # Edges shown as edges, two points each: all others are smoothed over.
        self.sharp: set[frozenset[int]] = set()

    def follow(self, start: int, skin: Skin | None) -> None:
        """The points from `start` on follow `skin`."""
        if skin:
            for i in range(start, len(self.verts)):
                self.skins[i] = skin

    def take(self, verts: list[Vector], faces: list[list[int]], colors: list[Rgba], skins: dict[int, Skin]) -> None:
        """Points and faces made elsewhere, added to the part's own."""
        start = len(self.verts)
        self.verts += verts
        self.faces += [[start + i for i in face] for face in faces]
        self.colors += colors
        self.skins.update({start + i: skin for i, skin in skins.items()})

    def moved(self, start: int, matrix: Matrix) -> None:
        """The points from `start` on, put where `matrix` has them."""
        for i in range(start, len(self.verts)):
            self.verts[i] = matrix @ self.verts[i]

    def tube(self, path, radii, color, sides: int = 12, caps: str = "both", boxy: float = 1.0, first: Vector | None = None, skin: Skin | list[Skin] | None = None) -> None:
        """A skin over rings along `path`: a ring is an ellipse across the path, `radii[i]` its two
        halves (the first along `first`, which is the rider's right unless the path runs that way,
        then up). `color` is one colour, one a stretch, or a function of (stretch, side, sides).
        `caps` rounds the ends: "both", "start", "end", "none". `boxy` under 1 squares the half of
        the ring on the second half-axis's side: a sole. `skin` is the bones the tube follows: one
        for all of it, or one a ring of the path (an end's cap follows as its ring does)."""
        path = [Vector(p) for p in path]
        n = len(path)
        skins = skin if isinstance(skin, list) else [skin] * n
        radii = [(r, r) if isinstance(r, (int, float)) else r for r in (radii if isinstance(radii, list) else [radii] * n)]
        tangents = []
        for i in range(n):
            t = path[min(n - 1, i + 1)] - path[max(0, i - 1)]
            tangents.append(t.normalized())
        ref = first or (Vector((1, 0, 0)) if abs(tangents[0].x) < 0.9 else Vector((0, 0, 1)))
        frames = []
        for t in tangents:
            ref = (ref - t * ref.dot(t)).normalized()
            frames.append((ref.copy(), t.cross(ref)))

        def ring(center: Vector, frame, ra: float, rb: float, of: int) -> int:
            start = len(self.verts)
            for j in range(sides):
                a = 2 * math.pi * j / sides
                s = math.sin(a)
                if boxy != 1.0 and s > 0:
                    s = s**boxy
                self.verts.append(center + frame[0] * (ra * math.cos(a)) + frame[1] * (rb * s))
            self.follow(start, skins[of])
            return start

        def paint(stretch: int, j: int) -> Rgba:
            if callable(color):
                return color(stretch, j, sides)
            if isinstance(color, list):
                return color[min(len(color) - 1, max(0, stretch))]
            return color

        def join(a: int, b: int, stretch: int) -> None:
            for j in range(sides):
                k = (j + 1) % sides
                self.faces.append([a + j, a + k, b + k, b + j])
                self.colors.append(paint(stretch, j))

        def cap(i: int, way: int, base: int, stretch: int) -> None:
            # Two rings drawn in toward a pole, as a ball's end is.
            ra, rb = radii[i]
            deep = min(ra, rb)
            last = base
            for step in (1, 2):
                a = step * math.pi / 6
                made = ring(path[i] + tangents[i] * (way * deep * math.sin(a)), frames[i], ra * math.cos(a), rb * math.cos(a), i)
                join(last, made, stretch) if way > 0 else join(made, last, stretch)
                last = made
            pole = len(self.verts)
            self.verts.append(path[i] + tangents[i] * (way * deep * 0.92))
            self.follow(pole, skins[i])
            for j in range(sides):
                k = (j + 1) % sides
                self.faces.append([last + j, last + k, pole] if way > 0 else [last + k, last + j, pole])
                self.colors.append(paint(stretch, j))

        rings = [ring(path[i], frames[i], *radii[i], i) for i in range(n)]
        for i in range(n - 1):
            join(rings[i], rings[i + 1], i)
        if caps in ("both", "start"):
            cap(0, -1, rings[0], 0)
        if caps in ("both", "end"):
            cap(n - 1, 1, rings[-1], n - 2)

    def turned(self, profile: list[tuple[float, float]], color, center: Side = (0.0, 0.0), around: int = 40, closed: bool = True, angles: list[float] | None = None) -> None:
        """A profile turned about the axle through `center` across the bike: its points are
        (how far from the axle, how far to the right). It stands at `angles` round the axle
        (from the top, forward), else at `around` even ones. `color` is one colour, one a stretch
        of the profile, or a function of the step round the axle and the stretch."""
        start = len(self.verts)
        count = len(profile)
        if angles is None:
            angles = [2 * math.pi * i / around for i in range(around)]
        around = len(angles)
        for a in angles:
            for radius, right in profile:
                self.verts.append(Vector((right, center[0] + radius * math.sin(a), center[1] + radius * math.cos(a))))
        for i in range(around):
            k = (i + 1) % around
            for j in range(count if closed else count - 1):
                m = (j + 1) % count
                self.faces.append([start + i * count + j, start + i * count + m, start + k * count + m, start + k * count + j])
                self.colors.append(color(i, j) if callable(color) else color[j] if isinstance(color, list) else color)

    def add(self, name: str, origin: Vector | None = None) -> bpy.types.Object:
        """The object, its points counted from `origin`: the joint it turns about."""
        origin = origin or Vector((0, 0, 0))
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata([tuple(v - origin) for v in self.verts], [], self.faces)
        paint = mesh.color_attributes.new(name="Color", type="FLOAT_COLOR", domain="CORNER")
        corner = 0
        for face, color in zip(self.faces, self.colors):
            for _ in face:
                paint.data[corner].color = color
                corner += 1
        mesh.color_attributes.active_color = paint
        # Every face outward, whatever way it was wound, and smooth.
        shaped = bmesh.new()
        shaped.from_mesh(mesh)
        bmesh.ops.recalc_face_normals(shaped, faces=shaped.faces)
        for edge in shaped.edges:
            if frozenset(v.index for v in edge.verts) in self.sharp:
                edge.smooth = False
        shaped.to_mesh(mesh)
        shaped.free()
        for polygon in mesh.polygons:
            polygon.use_smooth = True
        mesh.update()
        mesh.validate()
        made = bpy.data.objects.new(name, mesh)
        bpy.context.scene.collection.objects.link(made)
        if self.skins:
            assert len(self.skins) == len(self.verts), f"{name}: {len(self.verts) - len(self.skins)} points follow no bone"
            for i, skin in self.skins.items():
                # The file has room for four a corner, and the exporter drops the rest without a word.
                assert len(skin) <= 4, f"{name}: a point follows {len(skin)} bones"
                whole = sum(skin.values())
                for bone, share in skin.items():
                    group = made.vertex_groups.get(bone) or made.vertex_groups.new(name=bone)
                    group.add([i], share / whole, "REPLACE")
        return made


def bike() -> None:
    part = Part()
    lean = (Vector(at(HEAD_TOP)) - Vector(at(HEAD_LOW))).normalized()
    # The frame's two triangles, painted.
    part.tube([at(BRACKET), at(lerp(BRACKET, HEAD_LOW, 0.5)), at(HEAD_LOW)], [(0.026, 0.032), (0.024, 0.03), (0.024, 0.028)], PAINT, caps="none")
    part.tube([at(BRACKET), at(CLUSTER)], [(0.02, 0.022), (0.018, 0.02)], PAINT, caps="none")
    part.tube([at(CLUSTER), at(lerp(CLUSTER, HEAD_TOP, 0.5)), at(HEAD_TOP)], [(0.016, 0.02), (0.016, 0.019), (0.018, 0.022)], PAINT, caps="none")
    part.tube([at(HEAD_LOW) - lean * 0.012, at(HEAD_TOP) + lean * 0.012], [(0.03, 0.03), (0.024, 0.024)], PAINT)
    part.tube([at((BRACKET[0], BRACKET[1]), -0.036), at(BRACKET, 0.036)], 0.026, PAINT)
    for side in (-1, 1):
        part.tube([at(BRACKET, side * 0.03), at(lerp(BRACKET, REAR, 0.5), side * 0.052), at(REAR, side * 0.066)], [(0.009, 0.014), (0.008, 0.012), (0.007, 0.009)], PAINT, sides=8)
        part.tube([at(CLUSTER, side * 0.016), at(lerp(CLUSTER, REAR, 0.45), side * 0.045), at(REAR, side * 0.066)], [0.008, 0.0075, 0.006], PAINT, sides=8)
        # A fork's blade: straight down the head tube's line, then forward to the axle.
        crown = at(HEAD_LOW, side * 0.04) - lean * 0.02
        part.tube([crown, at(lerp(HEAD_LOW, FRONT, 0.5), side * 0.047) - Vector((0, 0.012, 0)), at(FRONT, side * 0.052)], [(0.012, 0.018), (0.01, 0.014), (0.007, 0.008)], PAINT, sides=8)
    part.tube([at(HEAD_LOW, -0.044) - lean * 0.02, at(HEAD_LOW, 0.044) - lean * 0.02], (0.016, 0.02), PAINT, sides=8)
    # The seatpost and the saddle: wide behind, a nose ahead.
    part.tube([at(CLUSTER), at((SADDLE[0], SADDLE[1] - 0.01))], 0.0136, CARBON, sides=8)
    top = SADDLE[1] + 0.012
    part.tube([at((-0.385, top + 0.008)), at((-0.34, top + 0.006)), at((-0.27, top)), at((-0.19, top - 0.002)), at((-0.115, top))], [(0.03, 0.01), (0.072, 0.014), (0.062, 0.013), (0.028, 0.012), (0.018, 0.01)], BLACK)
    # The stem, and the bars: across, forward, down round the bend and back.
    part.tube([at(HEAD_TOP) + lean * 0.03, at(CLAMP)], (0.016, 0.018), CARBON, sides=8)
    part.tube([at(HEAD_TOP) + lean * 0.005, at(HEAD_TOP) + lean * 0.045], 0.019, CARBON, sides=8)
    f, u = CLAMP
    for side in (-1, 1):
        o = side * HAND_OUT
        bar = [at(CLAMP, 0), at(CLAMP, o * 0.8), at((f + 0.008, u), o * 0.95), at((f + 0.035, u + 0.002), o), at((f + 0.08, u + 0.004), o), at((f + 0.105, u - 0.02), o), at((f + 0.112, u - 0.07), o * 1.02), at((f + 0.09, u - 0.115), o * 1.04), at((f + 0.04, u - 0.138), o * 1.05), at((f - 0.03, u - 0.14), o * 1.05)]
        part.tube(bar, 0.0125, BLACK, sides=8, caps="end")
        # The hood, a hand's rest, and the lever under it.
        part.tube([at((f + 0.07, u + 0.012), o), at((f + 0.1, u + 0.03), o), at((HOODS[0] + 0.012, HOODS[1] + 0.012), o), at((HOODS[0] + 0.02, HOODS[1] + 0.03), o)], [(0.016, 0.018), (0.016, 0.022), (0.015, 0.02), (0.012, 0.013)], RUBBER, sides=10)
        part.tube([at((HOODS[0] + 0.022, HOODS[1] + 0.005), o), at((HOODS[0] + 0.03, HOODS[1] - 0.06), o), at((HOODS[0] + 0.015, HOODS[1] - 0.125), o)], [(0.005, 0.009), (0.004, 0.008), (0.004, 0.006)], STEEL, sides=6)
    # A bottle in its cage on the down tube.
    along = (Vector(at(HEAD_LOW)) - Vector(at(BRACKET))).normalized()
    inside = Vector((0, -along.z, along.y))
    foot = at(lerp(BRACKET, HEAD_LOW, 0.3)) + inside * 0.062
    part.tube([foot, foot + along * 0.14, foot + along * 0.165, foot + along * 0.2], [0.036, 0.036, 0.026, 0.02], [KIT, KIT, BLACK], sides=12)
    # The chain's side: the cogs at the wheel, the mech under them, the chain's two runs.
    part.turned([(0.012, CHAIN_OUT - 0.014), (0.054, CHAIN_OUT - 0.014), (0.034, CHAIN_OUT + 0.012), (0.012, CHAIN_OUT + 0.012)], STEEL, REAR, around=20)
    high: Side = (REAR[0] + 0.012, REAR[1] - 0.085)
    low: Side = (REAR[0] + 0.03, REAR[1] - 0.15)
    for wheel in (high, low):
        part.turned([(0.004, CHAIN_OUT - 0.004), (0.024, CHAIN_OUT - 0.004), (0.024, CHAIN_OUT + 0.004), (0.004, CHAIN_OUT + 0.004)], BLACK, wheel, around=10)
    part.tube([at(REAR, CHAIN_OUT + 0.016), at(high, CHAIN_OUT + 0.012), at(low, CHAIN_OUT + 0.012)], [(0.008, 0.014), (0.006, 0.01), (0.005, 0.008)], STEEL, sides=6)
    ring = 0.098
    chain = [at((BRACKET[0], BRACKET[1] + ring), CHAIN_OUT), at((REAR[0], REAR[1] + 0.05), CHAIN_OUT)]
    part.tube(chain, (0.003, 0.006), STEEL, sides=4, caps="none")
    part.tube([at((BRACKET[0], BRACKET[1] - ring), CHAIN_OUT), at((low[0], low[1] - 0.024), CHAIN_OUT)], (0.003, 0.006), STEEL, sides=4, caps="none")
    part.add("bike")


# The name on the rims, in dots seven high: a row a string, the top row first.
DOTS = {
    "S": ("01111", "10000", "10000", "01110", "00001", "00001", "11110"),
    "Y": ("10001", "10001", "01010", "00100", "00100", "00100", "00100"),
    "Z": ("11111", "00001", "00010", "00100", "01000", "10000", "11111"),
    "I": ("111", "010", "010", "010", "010", "010", "111"),
    "F": ("11111", "10000", "10000", "11110", "10000", "10000", "10000"),
}
NAME = "SYZIFY"
ROWS = 7
# A dot is this wide round the rim, radians: 5 mm where the name stands; it is 5.6 mm high.
DOT = 0.0172


def dotted(word: str) -> list[str]:
    """The word's rows of dots, bold: a dot is drawn twice, itself and one to its right, so a
    letter's upright strokes are two dots thick. A column of none between the letters."""

    def bold(row: str) -> str:
        return "".join("1" if "1" in (row + "0")[max(0, k - 1) : k + 1] else "0" for k in range(len(row) + 1))

    for letter in word:
        assert len(DOTS[letter]) == ROWS and len({len(row) for row in DOTS[letter]}) == 1, letter
    return ["0".join(bold(DOTS[letter][row]) for letter in word) for row in range(ROWS)]


def wheel() -> None:
    part = Part()
    # The tyre, round; the rim, 55 mm deep, coming to an edge inside.
    tyre = [(WHEEL - 0.0125 + 0.0125 * math.cos(a), 0.0125 * math.sin(a)) for a in (2 * math.pi * k / 8 for k in range(8))]
    part.turned(tyre, RUBBER)
    # The rim's side, from the tyre in: its bed, under the tyre, so that nothing shows between the two; its
    # hook; then the wall, in as many rows as the name is high; (how far in from the tyre's tread, how far
    # out to the side). The wall is straight for 45 mm in, then comes to the rim's edge.
    rows = dotted(NAME)
    wide = lambda off: 0.012 - 0.006 * max(0.0, off - 0.045) / 0.023
    band = [0.027 + (0.066 - 0.027) * k / ROWS for k in range(ROWS + 1)]
    side = [(0.0225, 0.004), (0.019, 0.0115)] + [(off, wide(off)) for off in band]
    first = 2
    profile = [(WHEEL - off, out) for off, out in side] + [(WHEEL - 0.076, 0.0)] + [(WHEEL - off, -out) for off, out in reversed(side)]
    # Round the axle: a step a dot where the name stands, at the top and at the bottom, and 9° at most between.
    columns = len(rows[0])
    angles: list[float] = []
    column: list[int | None] = []
    for middle in (0.0, math.pi):
        start = middle - columns * DOT / 2
        for k in range(columns):
            angles.append(start + k * DOT)
            column.append(k)
        rest = math.pi - columns * DOT
        steps = math.ceil(rest / math.radians(9))
        for k in range(steps):
            angles.append(start + columns * DOT + rest * k / steps)
            column.append(None)
    last = len(profile) - 2

    def paint(step: int, stretch: int) -> Rgba:
        """White where a dot of the name is: read from either side with its top to the tyre, so
        on the left wall the columns run the other way."""
        k = column[step]
        right = first <= stretch < first + ROWS
        left = first <= last - stretch < first + ROWS
        if k is None or not (right or left):
            return CARBON
        row = (stretch if right else last - stretch) - first
        return WHITE if rows[row][k if right else columns - 1 - k] == "1" else CARBON

    part.turned(profile, paint, closed=False, angles=angles)
    part.tube([Vector((-0.05, 0, 0)), Vector((-0.032, 0, 0)), Vector((0, 0, 0)), Vector((0.032, 0, 0)), Vector((0.05, 0, 0))], [0.012, 0.024, 0.014, 0.024, 0.012], CARBON, sides=10)
    spokes = 20
    for i in range(spokes):
        a = 2 * math.pi * i / spokes
        side = 1 if i % 2 else -1
        # Laid a little aslant of the wheel's own spoke lines, as a laced wheel's are.
        b = a + side * 0.22
        hub = Vector((side * 0.032, 0.022 * math.sin(b), 0.022 * math.cos(b)))
        rim = Vector((0, (WHEEL - 0.072) * math.sin(a), (WHEEL - 0.072) * math.cos(a)))
        part.tube([hub, rim], 0.0016, CARBON, sides=3, caps="none")
    part.add("wheel")


def cranks() -> None:
    part = Part()
    part.tube([Vector((-0.075, 0, 0)), Vector((0.075, 0, 0))], 0.013, CARBON, sides=10)
    for side in (-1, 1):
        # The right arm up, the left down: a flat arm, wider at the axle.
        tip = Vector((side * 0.088, 0, side * CRANK))
        part.tube([Vector((side * 0.066, 0, 0)), Vector((side * 0.076, 0, side * CRANK * 0.5)), tip], [(0.009, 0.02), (0.008, 0.015), (0.008, 0.013)], CARBON, sides=8)
    # The ring, on the right, and its five arms.
    part.turned([(0.098, CHAIN_OUT - 0.003), (0.098, CHAIN_OUT + 0.003), (0.078, CHAIN_OUT + 0.003), (0.078, CHAIN_OUT - 0.003)], CARBON, around=32)
    for i in range(5):
        a = 2 * math.pi * i / 5 + 0.3
        part.tube([Vector((CHAIN_OUT, 0.02 * math.sin(a), 0.02 * math.cos(a))), Vector((CHAIN_OUT, 0.082 * math.sin(a), 0.082 * math.cos(a)))], [(0.004, 0.012), (0.003, 0.008)], CARBON, sides=6, caps="none", first=Vector((1, 0, 0)))
    part.add("cranks")


def pedal() -> None:
    part = Part()
    part.tube([Vector((-0.036, 0, 0)), Vector((0, 0, 0))], 0.006, STEEL, sides=6)
    part.tube([Vector((0, -0.04, 0)), Vector((0, -0.02, 0)), Vector((0, 0.025, 0)), Vector((0, 0.045, 0))], [(0.016, 0.006), (0.026, 0.008), (0.028, 0.008), (0.018, 0.006)], BLACK, sides=8)
    part.add("pedal")


def elbow_at(shoulder: Side, hand: Side) -> Side:
    dx, dy = hand[0] - shoulder[0], hand[1] - shoulder[1]
    far = math.hypot(dx, dy)
    return ((shoulder[0] + hand[0]) / 2 + dy / far * ELBOW, (shoulder[1] + hand[1]) / 2 - dx / far * ELBOW)


def arm(side: int) -> tuple[Vector, Vector, Vector]:
    """An arm's shoulder, elbow and hand, on the rider's right (1) or left (-1)."""
    joint: Side = (SHOULDER[0], SHOULDER[1] - 0.012)
    hand: Side = (HOODS[0] + WRIST[0], HOODS[1] + WRIST[1])
    return at(joint, side * SHOULDER_OUT * 0.9), at(elbow_at(joint, hand), side * (HAND_OUT + 0.02 + WRIST_OUT)), at(hand, side * (HAND_OUT + WRIST_OUT))


# The spine from the hips to the neck's root, and the body's girth at each of its points.
SPINE: list[Side] = [(-0.238, 1.094), (-0.225, 1.115), (-0.17, 1.175), (-0.1, 1.245), (-0.02, 1.32), (0.07, 1.39), (0.15, 1.445), (0.2, 1.482), (0.225, 1.502), (0.245, 1.52)]
NECK: list[Side] = [(0.301, 1.512), (0.336, 1.553), (0.371, 1.594)]
# The legs are modelled, and their bones rest, as the right leg is with the cranks this far on from the top:
# the knee is then bent midway between its most and its least, and no turn of the cranks pulls the skin far.
REST = 1.5


def pedal_at(crank: float) -> Side:
    return (BRACKET[0] + CRANK * math.sin(crank), BRACKET[1] + CRANK * math.cos(crank))


def ankle_at(axle: Side, pitch: float) -> Side:
    return (axle[0] + ANKLE[0] * math.cos(pitch) + ANKLE[1] * math.sin(pitch), axle[1] - ANKLE[0] * math.sin(pitch) + ANKLE[1] * math.cos(pitch))


def leg(crank: float, side: int) -> tuple[Vector, Vector, Vector, float]:
    """A leg's hip, knee and ankle, and how far its toe points down, its crank `crank` on from the top."""
    pitch = foot_pitch(crank)
    ankle = ankle_at(pedal_at(crank), pitch)
    return at(HIP, side * HIP_OUT), at(knee_at(HIP, ankle), side * PEDAL_OUT), at(ankle, side * PEDAL_OUT), pitch


def bones() -> list[tuple[str, Vector, Vector, str | None]]:
    """The skeleton: a bone's name, where it starts and ends at rest, and the bone it hangs from. The names
    and the rest are the app's to know (riderParts.ts): it turns the legs' bones with the cranks, and the
    hips', the back's, the neck's and the arms' as the rider stands out of the saddle."""
    out: list[tuple[str, Vector, Vector, str | None]] = [
        ("pelvis", at(HIP), at(SPINE[2]), None),
        ("spine", at(SPINE[2]), at(SPINE[5]), "pelvis"),
        ("chest", at(SPINE[5]), at(SPINE[8]), "spine"),
        ("neck", at(NECK[0]), at(NECK[2]), "chest"),
        ("head", at(NECK[2]), at((HEAD[0], HEAD[1] + 0.1)), "neck"),
    ]
    for side, s in ((1, "R"), (-1, "L")):
        shoulder, elbow, hand = arm(side)
        out.append((f"upper_arm_{s}", shoulder, elbow, "chest"))
        out.append((f"forearm_{s}", elbow, hand, f"upper_arm_{s}"))
        out.append((f"hand_{s}", hand, hand + Vector((0, 0.07, -0.04)), f"forearm_{s}"))
        hip, knee, ankle, pitch = leg(REST, side)
        out.append((f"thigh_{s}", hip, knee, "pelvis"))
        out.append((f"shin_{s}", knee, ankle, f"thigh_{s}"))
        out.append((f"foot_{s}", ankle, ankle + Matrix.Rotation(-pitch, 3, "X") @ Vector((0, 0.16, -0.07)), f"shin_{s}"))
    return out


# The rider's bare body, as human.py made it (which see): a human standing, on a skeleton of its own.
HUMAN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "human.glb")
# How far forward of upright the hips and the three parts of the back lean, each from the lean that is found
# for the whole back: degrees. The hips least, the shoulders most: a rider's back is rounded.
BENT = {"pelvis": -16.0, "spine_01": -8.0, "spine_02": 2.0, "spine_03": 10.0}
# Where the kit ends, as shares of a limb from its upper joint: the shorts and their hem on the thigh, the
# sleeve and its hem on the upper arm, the sock's top on the shin and where the leg goes into the shoe, the
# collar's top on the neck.
SHORTS = (0.7, 0.745)
SLEEVE = (0.54, 0.62)
SOCK = (0.69, 0.95)
# Where the glove's cuff is on the forearm.
CUFF = 0.93
COLLAR = (0.38, 0.52)
# How far forward of upright the neck leans and the head is held, degrees; and how far each joint of a finger,
# and of a thumb, is closed round the bar, degrees from the knuckle out.
NECK_LEANT = 20.0
HEAD_HELD = 4.0
GRIP = {"finger": (60.0, 75.0, 45.0), "thumb": (30.0, 30.0, 40.0)}
# How a hand holds its hood: which way its fingers point (forward and up), and how far its palm, turned
# to the bike's middle, is tipped down (a share of straight inward).
PALM = {"reach": (1.0, -0.2), "tipped": 0.45}
# The hand so closed, as the app's `FIST` has it: where its hollow is from the wrist, forward, up and out,
# and the way that runs, from the first finger to the last.
FINGERS = ("index", "middle", "ring", "pinky")
FIST = {"hollow": (0.0928, -0.0417, -0.0109), "runs": (-0.032, -0.0525, 0.03)}
# How far over the hips' joints the jersey's own hem is, in metres.
WAIST = 0.1
# The human's seat and the backs of its thighs are slight for a cyclist's. They are made fuller as it stands, so
# that they are seated with the rest: the thigh most at `down` of the way from the hip to the knee and not at all
# `reach` of that way from there, the seat round a point `back` of the hip's joint and `up` from it; `out` metres at most.
THIGH_FULLER = {"down": 0.15, "reach": 0.5, "out": 0.03}
SEAT_FULLER = {"back": 0.08, "up": -0.03, "reach": 0.17, "out": 0.018}
# Seated by turning its bones, the human has its thighs' skin turned into its hips': a pleat at the side of
# each hip, and a hollow under it. Seven steps take them out, in this order; each works within `reach` metres
# of a hip's joint, and the less the nearer that edge, so that none shows where it ends.
# As the bones turn it, the skin is evened against how it lay as the human stood, `times` over.
HIP_SEATED = {"reach": 0.3, "times": 120, "by": 0.9}
# It is evened again, as seated, round a point `down` of the way from the hip to the knee, and no nearer the
# body's middle than `inner` metres: a point goes `by` of the way to the middle of those beside it and then
# `back`, `times` over, which takes the bumps and leaves the thigh as thick as it was.
HIP_EVENED = {"down": 0.08, "reach": 0.27, "inner": 0.05, "times": 60, "by": 0.5, "back": 0.52}
# Between the legs the skin hangs in a knob, seen from behind as the rider stands: it is evened round a point
# this far `forward` of the hips and `up` from them.
FORK = {"forward": 0.0, "up": -0.1, "reach": 0.1, "times": 4, "by": 0.5}
# An edge still folded by more than `over` degrees is opened, with the points `wider` edges round it. More
# times than these, and the groin is scooped out and the thigh grows thin.
HIP_OPENED = {"reach": 0.4, "over": 45.0, "wider": 2, "times": 3, "each": 3, "by": 0.5}
# Evening draws the skin in to the joint; flesh holds it off. It lies `thick` metres round a line across the
# body, `from` to `to` metres from its middle, this far `forward` of the joint and `up` from it.
HIP_FLESH = {"from": 0.05, "to": 0.14, "forward": 0.0, "up": 0.0, "thick": 0.1, "soft": 0.02, "times": 6}
# What is a furrow ahead of the joint still is filled, `times` over, and then evened `after` times: in a band
# along the furrow, no further than `across` metres from it up the belly or down the thigh. A wider band
# fills the thigh's own front too, and the leg looks pumped up.
HIP_FILLED = {"reach": 0.26, "across": 0.1, "times": 70, "by": 0.5, "after": 8}
# And what each point follows is passed on to those beside it: a thigh lifted to the top of the pedal's round
# turns the skin over a hand's breadth and more, and does not fold it anew.
HIP_EASED = {"reach": 0.28, "times": 120, "by": 0.6}
# Which of the rider's bones a bone of the human's is: the rider has one for a hand where the human has
# sixteen, one for a foot where it has two. `{}` is the side, R or L.
BONE = {"Root": "pelvis", "pelvis": "pelvis", "spine_01": "spine", "spine_02": "spine", "spine_03": "chest", "clavicle": "chest", "neck_01": "neck", "head": "head", "upperarm": "upper_arm_{}", "lowerarm": "forearm_{}", "thigh": "thigh_{}", "calf": "shin_{}", "foot": "foot_{}", "ball": "foot_{}"}


def seated() -> tuple[list[Vector], list[list[int]], list[Rgba], dict[int, Skin]]:
    """The human of human.glb made the rider: as tall as the rider, its kit cut into its skin and painted,
    seated on the bike as the rider's skeleton rests, and each point following the rider's bones. Its feet
    are left off: the rider's are shoes, drawn by hand."""
    there = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=HUMAN)
    came = [o for o in bpy.data.objects if o not in there]
    rig = next(o for o in came if o.type == "ARMATURE")
    skin = next(o for o in came if o.type == "MESH" and o.parent == rig)
    for other in [o for o in came if o not in (rig, skin)]:
        bpy.data.objects.remove(other)
    # Facing forward (the file faces back), and grown until its hips are as far apart as the rider's.
    grown = HIP_OUT / abs(rig.data.bones["thigh_r"].head_local.x)
    rig.matrix_world = Matrix.Rotation(math.pi, 4, "Z") @ Matrix.Diagonal((grown, grown, grown, 1))
    bpy.context.view_layer.update()
    for o in bpy.data.objects:
        o.select_set(o in (rig, skin))
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    joint = {bone.name: bone.head_local.copy() for bone in rig.data.bones}
    right = "r" if joint["thigh_r"].x > 0 else "l"
    letters = {right: "R", "l" if right == "r" else "r": "L"}

    def ours(name: str) -> str:
        """The rider's bone for the human's."""
        if name in BONE:
            return BONE[name]
        stem, letter = name.rsplit("_", 1)
        # A finger's bone has its joint's number before the side.
        return BONE.get(stem, "hand_{}").format(letters[letter])

    # Fuller behind. The hands hang by the thighs as the human stands, and are left alone: a point goes by as
    # much as it follows the thigh and the hips.
    lower = {group.index for group in skin.vertex_groups if group.name.startswith(("Root", "pelvis", "thigh", "calf"))}
    fuller = {}
    for v in skin.data.vertices:
        letter = right if v.co.x > 0 else "l" if right == "r" else "r"
        top, knee = joint[f"thigh_{letter}"], joint[f"calf_{letter}"]
        share = (v.co - top).dot(knee - top) / (knee - top).length_squared
        off = (v.co - top.lerp(knee, share)).normalized()
        thigh = max(0.0, 1 - ((share - THIGH_FULLER["down"]) / THIGH_FULLER["reach"]) ** 2) ** 2 * max(0.0, -off.y)
        heart = top + Vector((0, -SEAT_FULLER["back"], SEAT_FULLER["up"]))
        seat_by = max(0.0, 1 - ((v.co - heart).length / SEAT_FULLER["reach"]) ** 2) ** 2 * max(0.0, -v.normal.y)
        own = sum(g.weight for g in v.groups if g.group in lower)
        fuller[v.index] = (off * thigh * THIGH_FULLER["out"] + v.normal * seat_by * SEAT_FULLER["out"]) * own
    for i, out in fuller.items():
        skin.data.vertices[i].co += out

    # The kit is cut into the skin as it stands, where a limb is straight and a cut across it a ring: each
    # cut is a plane across the limb, through the faces that are mostly that limb's.
    cut = bmesh.new()
    cut.from_mesh(skin.data)
    follows = cut.verts.layers.deform.verify()
    named = [group.name for group in skin.vertex_groups]

    def mostly(face: bmesh.types.BMFace) -> str:
        """The bone of the human's that the face's corners follow most."""
        share: dict[int, float] = {}
        for corner in face.verts:
            for group, weight in corner[follows].items():
                share[group] = share.get(group, 0.0) + weight
        return named[max(sorted(share), key=lambda group: share[group])]

    def across(bones: set[str], start: Vector, end: Vector, share: float) -> None:
        faces = [face for face in cut.faces if mostly(face) in bones]
        geom = list({item for face in faces for item in (*face.verts, *face.edges)}) + faces
        bmesh.ops.bisect_plane(cut, geom=geom, dist=1e-5, plane_co=start.lerp(end, share), plane_no=(end - start).normalized())

    waist = joint["thigh_r"] + Vector((0, 0, WAIST))
    across({"Root", "pelvis", "spine_01", "spine_02", "spine_03"}, waist, waist + Vector((0, 0, 1)), 0.0)
    throat = {"neck_01", "head", "spine_03", "clavicle_l", "clavicle_r"}
    for share in COLLAR:
        across(throat, joint["neck_01"], joint["head"], share)
    for letter in letters:
        for share in SHORTS:
            across({f"thigh_{letter}"}, joint[f"thigh_{letter}"], joint[f"calf_{letter}"], share)
        for share in SOCK:
            across({f"calf_{letter}", f"foot_{letter}", f"ball_{letter}"}, joint[f"calf_{letter}"], joint[f"foot_{letter}"], share)
        for share in SLEEVE:
            across({f"upperarm_{letter}"}, joint[f"upperarm_{letter}"], joint[f"lowerarm_{letter}"], share)
        across({f"lowerarm_{letter}", f"hand_{letter}"}, joint[f"lowerarm_{letter}"], joint[f"hand_{letter}"], CUFF)

    def along(face: bmesh.types.BMFace, start: str, end: str) -> float:
        return (face.calc_center_median() - joint[start]).dot(joint[end] - joint[start]) / (joint[end] - joint[start]).length_squared

    def wears(face: bmesh.types.BMFace) -> Rgba | None:
        """What the face wears; nothing, if it is of a foot."""
        bone = mostly(face)
        stem, letter = bone.rsplit("_", 1) if bone[-2:] in ("_l", "_r") else (bone, "")
        if bone in throat and along(face, "neck_01", "head") > COLLAR[0]:
            return TRIM if along(face, "neck_01", "head") < COLLAR[1] else SKIN
        if stem == "thigh":
            share = along(face, bone, f"calf_{letter}")
            return BIBS if share < SHORTS[0] else TRIM if share < SHORTS[1] else SKIN
        if stem in ("calf", "foot", "ball"):
            share = along(face, f"calf_{letter}", f"foot_{letter}")
            return None if share > SOCK[1] else WHITE if share > SOCK[0] else SKIN
        if stem == "upperarm":
            share = along(face, bone, f"lowerarm_{letter}")
            return KIT if share < SLEEVE[0] else TRIM if share < SLEEVE[1] else SKIN
        if stem in ("lowerarm", "hand"):
            return SKIN if along(face, f"lowerarm_{letter}", f"hand_{letter}") < CUFF else BLACK
        # Of the head's own faces these are what is left under the collar: the throat.
        if stem in ("clavicle", "neck_01", "head"):
            return KIT
        if stem in ("Root", "pelvis", "spine_01", "spine_02", "spine_03"):
            return KIT if face.calc_center_median().z > waist.z else BIBS
        # A glove: the hand and its fingers.
        return BLACK

    # The skull's middle from the joint the head turns about, as the human stands: the helmet is drawn round
    # the rider's head, and the human's is put there.
    skull = [v.co for v in cut.verts if v[follows].get(named.index("head"), 0.0) > 0.95 and v.co.z > joint["head"].z + 0.03]
    crown = Vector((0, (min(p.y for p in skull) + max(p.y for p in skull)) / 2, (min(p.z for p in skull) + max(p.z for p in skull)) / 2)) - joint["head"]
    palette: list[Rgba] = []
    worn = cut.faces.layers.int.new("worn")
    bare = []
    for face in cut.faces:
        color = wears(face)
        if color is None:
            bare.append(face)
            continue
        if color not in palette:
            palette.append(color)
        face[worn] = palette.index(color)
    bmesh.ops.delete(cut, geom=bare, context="FACES")
    cut.to_mesh(skin.data)
    cut.free()

    # The seat. A bone is put by where it is to start, which way it is turned from how it rests, and how
    # long it is made: the rider's limbs are not the human's lengths exactly.
    for bone in rig.data.bones:
        bone.inherit_scale = "NONE"
    pose = rig.pose.bones

    def put(name: str, turn: Matrix, stretch: float = 1.0, start: Vector | None = None) -> None:
        bone = pose[name]
        bpy.context.view_layer.update()
        start = start if start is not None else bone.head.copy()
        bone.matrix = Matrix.Translation(start) @ (turn.to_3x3() @ bone.bone.matrix_local.to_3x3()).to_4x4() @ Matrix.Diagonal((1, stretch, 1, 1))
        bpy.context.view_layer.update()

    def toward(name: str, end: Vector) -> None:
        """The bone pointed from where it starts at `end`, and made to reach it."""
        bone = pose[name]
        bpy.context.view_layer.update()
        way = end - bone.head
        rests = bone.bone.matrix_local.to_3x3() @ Vector((0, 1, 0))
        put(name, rests.rotation_difference(way.normalized()).to_matrix(), way.length / bone.bone.length)

    hip, _, _, _ = leg(REST, 1)
    shoulder, _, _ = arm(1)

    def back(lean: float, stretch: float) -> Vector:
        """The back with this lean (degrees) and this stretch, the hips' joints where the rider's are; where
        the middle of the shoulders comes."""
        start = None
        for _ in range(2):
            for name, more in BENT.items():
                own = name == "pelvis"
                put(name, Matrix.Rotation(-math.radians(lean + more), 3, "X"), 1.0 if own else stretch, start if own else None)
            middle = (pose["thigh_r"].head + pose["thigh_l"].head) / 2
            start = pose["pelvis"].head + Vector((0, hip.y - middle.y, hip.z - middle.z))
        return (pose["upperarm_r"].head + pose["upperarm_l"].head) / 2

    # The lean and the stretch that bring the shoulders where the rider's are, found by trying.
    lean, stretch = 50.0, 1.1
    for _ in range(12):
        now = back(lean, stretch)
        off = Vector((shoulder.y - now.y, shoulder.z - now.z))
        if off.length < 1e-6:
            break
        by_lean = (back(lean + 0.5, stretch) - now) / 0.5
        by_stretch = (back(lean, stretch + 0.01) - now) / 0.01
        det = by_lean.y * by_stretch.z - by_lean.z * by_stretch.y
        lean += (off.x * by_stretch.z - off.y * by_stretch.y) / det
        stretch += (by_lean.y * off.y - by_lean.z * off.x) / det
    now = back(lean, stretch)
    assert (Vector((shoulder.y, shoulder.z)) - Vector((now.y, now.z))).length < 0.001, "the human's shoulders are not where the rider's are"
    assert abs(abs(pose["upperarm_r"].head.x) - abs(shoulder.x)) < 0.004, f"the human's shoulders are {abs(pose['upperarm_r'].head.x):.4f} out, the rider's {abs(shoulder.x):.4f}"
    held = Matrix.Rotation(-math.radians(HEAD_HELD), 3, "X")
    put("neck_01", Matrix.Rotation(-math.radians(NECK_LEANT), 3, "X"))
    put("head", held)
    bpy.context.view_layer.update()
    # The rider's own measures say where the neck starts, where the head turns and where its middle is: the
    # helmet is drawn there, and the app's bones are. They are to be the human's.
    found = {"the neck's root": (pose["neck_01"].head, at(NECK[0])), "the head's joint": (pose["head"].head, at(NECK[2])), "the head": (pose["head"].head + held @ crown, at(HEAD))}
    off = [f"{name} is at ({is_at.y:.3f}, {is_at.z:.3f}), and the measures have it at ({said.y:.3f}, {said.z:.3f})" for name, (is_at, said) in found.items() if (is_at - said).length > 0.002]
    assert not off, "; ".join(off)
    for letter, which in letters.items():
        side = 1 if which == "R" else -1
        _, knee, ankle, _ = leg(REST, side)
        toward(f"thigh_{letter}", knee)
        toward(f"calf_{letter}", ankle)
        _, elbow, hand = arm(side)
        toward(f"upperarm_{letter}", elbow)
        toward(f"lowerarm_{letter}", hand)
        # The hand, as the human stands, points down with its palm to the thigh. It is turned to hold the
        # hood: the fingers forward, the palm to the bike's middle and a little down, the thumb on top.
        rests = pose[f"hand_{letter}"].bone.matrix_local.to_3x3()
        fingers = (rests @ Vector((0, 1, 0))).normalized()
        # Which way the palm faces is read off the hand itself: square to the fingers and to the line of
        # the knuckles, on the side the thumb is.
        across = (pose[f"pinky_01_{letter}"].bone.head_local - pose[f"index_01_{letter}"].bone.head_local).normalized()
        palm = fingers.cross(across).normalized()
        if palm.dot(pose[f"thumb_03_{letter}"].bone.head_local - pose[f"index_01_{letter}"].bone.head_local) < 0:
            palm = -palm
        reach = Vector((0, PALM["reach"][0], PALM["reach"][1])).normalized()
        down = Vector((-side, 0, -PALM["tipped"]))
        down = (down - reach * down.dot(reach)).normalized()
        was = Matrix((fingers, palm, fingers.cross(palm))).transposed()
        now_is = Matrix((reach, down, reach.cross(down))).transposed()
        put(f"hand_{letter}", now_is @ was.transposed())
        # A finger closes toward the palm; the thumb toward the palm and across it. Which way a bone's own
        # axes lie says nothing of that (they are as the file's reader left them), so the axis a finger
        # closes about is found from the hand: square to the finger and to where it is to go.
        for finger in ("index", "middle", "ring", "pinky", "thumb"):
            first = pose[f"{finger}_01_{letter}"].bone
            way = (first.tail_local - first.head_local).normalized()
            about = way.cross((palm + across).normalized() if finger == "thumb" else palm).normalized()
            for knuckle, closed in enumerate(GRIP["thumb" if finger == "thumb" else "finger"]):
                bone = pose[f"{finger}_0{knuckle + 1}_{letter}"]
                bone.rotation_mode = "QUATERNION"
                bone.rotation_quaternion = Quaternion(bone.bone.matrix_local.to_3x3().inverted() @ about, math.radians(closed))
    bpy.context.view_layer.update()
    # The app puts the closed hand round the drops by where its hollow is and which way that runs: it has
    # the fingers' bones no more, so the measures it goes by are held to the hand as it is closed here. A
    # closed finger is a ring, its middle the middle of its joints and its tip; the hollow is the middle of
    # the four rings, and runs from the first finger's to the last's.
    for letter, which in letters.items():
        side = 1 if which == "R" else -1
        rings = [sum([pose[f"{finger}_0{k}_{letter}"].head for k in (1, 2, 3)] + [pose[f"{finger}_03_{letter}"].tail], Vector((0, 0, 0))) / 4 for finger in FINGERS]
        hollow = sum(rings, Vector((0, 0, 0))) / len(rings) - pose[f"hand_{letter}"].head
        for name, found_at, said in (("hollow", hollow, FIST["hollow"]), ("run", rings[-1] - rings[0], FIST["runs"])):
            off = Vector((found_at.y, found_at.z, side * found_at.x)) - Vector(said)
            assert off.length < 0.001, f"the {which} fist's {name} is ({found_at.y:.4f}, {found_at.z:.4f}, {side * found_at.x:.4f}) forward, up and out, and the measures have it {said}"
    # Seated as the human's own skin follows its bones, the thigh's skin is turned into the hips' and lies
    # over it in a pleat. Blender has a tool for that: after the bones have turned the skin, it is evened
    # against how it lay as the human stood, round the hips' joints and less the further from them.
    stood = skin.data
    roots = [rig.matrix_world @ rig.data.bones[f"thigh_{letter}"].head_local for letter in letters]
    seat = skin.vertex_groups.new(name="seat")
    for v in stood.vertices:
        share = min((skin.matrix_world @ v.co - root).length for root in roots) / HIP_SEATED["reach"]
        if share < 1:
            seat.add([v.index], min(1.0, 2 * (1 - share)), "REPLACE")
    even = skin.modifiers.new("seat", "CORRECTIVE_SMOOTH")
    even.vertex_group = seat.name
    even.iterations = HIP_SEATED["times"]
    even.factor = HIP_SEATED["by"]
    even.smooth_type = "LENGTH_WEIGHTED"
    even.rest_source = "ORCO"
    for o in bpy.data.objects:
        o.select_set(o == skin)
    bpy.context.view_layer.objects.active = skin
    # Both at once: applied one after the other, the evening would hold the seated skin to itself.
    depsgraph = bpy.context.evaluated_depsgraph_get()
    sat = bpy.data.meshes.new_from_object(skin.evaluated_get(depsgraph), preserve_all_data_layers=True, depsgraph=depsgraph)
    skin.modifiers.clear()
    skin.data = sat
    skin.vertex_groups.remove(skin.vertex_groups["seat"])

    mesh = skin.data
    hips = [leg(REST, side)[0] for side in (1, -1)]
    joined: dict[int, set[int]] = {}
    for edge in mesh.edges:
        a, b = edge.vertices
        joined.setdefault(a, set()).add(b)
        joined.setdefault(b, set()).add(a)
    hearts = [leg(REST, side)[0].lerp(leg(REST, side)[1], HIP_EVENED["down"]) for side in (1, -1)]
    far = {v.index: min((v.co - heart).length for heart in hearts) / HIP_EVENED["reach"] for v in mesh.vertices if abs(v.co.x) > HIP_EVENED["inner"]}
    folded = sorted(i for i, share in far.items() if share < 1)
    for step in range(HIP_EVENED["times"]):
        rests = {i: mesh.vertices[i].co.copy() for i in set(folded) | {j for i in folded for j in joined[i]}}
        for i in folded:
            middle = sum((rests[j] for j in sorted(joined[i])), Vector((0, 0, 0))) / len(joined[i])
            mesh.vertices[i].co = rests[i].lerp(middle, (HIP_EVENED["by"] if step % 2 == 0 else -HIP_EVENED["back"]) * min(1.0, 2 * (1 - far[i])))

    def evener(points: dict[int, float], times: int) -> None:
        """Each point goes its share of the way to the middle of those beside it, `times` over."""
        for _ in range(times):
            rests = {i: mesh.vertices[i].co.copy() for i in points.keys() | {j for i in points for j in joined[i]}}
            for i, by in points.items():
                mesh.vertices[i].co = rests[i].lerp(sum((rests[j] for j in sorted(joined[i])), Vector((0, 0, 0))) / len(joined[i]), by)

    # Between the legs the seat's skin hangs in a knob, seen from behind when the rider is off the saddle.
    fork = sum(hips, Vector((0, 0, 0))) / 2 + Vector((0, FORK["forward"], FORK["up"]))
    knob = {v.index: min(1.0, 2 * (1 - (v.co - fork).length / FORK["reach"])) * FORK["by"] for v in mesh.vertices if (v.co - fork).length < FORK["reach"]}
    evener(knob, FORK["times"])
    # What is still folded sharp round a hip is opened where it is, and nowhere else: the points of an edge
    # whose two faces turn from one another by more than `over` degrees, and those `wider` edges round them.
    near_by = {v.index: min((v.co - joint_at).length for joint_at in hips) / HIP_OPENED["reach"] for v in mesh.vertices}
    for _ in range(HIP_OPENED["times"]):
        mesh.update()
        turned: dict[tuple[int, int], list[Vector]] = {}
        for p in mesh.polygons:
            for a, b in zip(p.vertices, list(p.vertices[1:]) + [p.vertices[0]]):
                if near_by[a] < 1 and near_by[b] < 1:
                    turned.setdefault((min(a, b), max(a, b)), []).append(p.normal.copy())
        ring = {i for edge, normals in turned.items() if len(normals) == 2 and normals[0].angle(normals[1]) > math.radians(HIP_OPENED["over"]) for i in edge}
        if not ring:
            break
        share = {i: HIP_OPENED["by"] for i in ring}
        for step in range(HIP_OPENED["wider"]):
            ring = {j for i in ring for j in joined[i]} - share.keys()
            share.update({i: HIP_OPENED["by"] * (1 - (step + 1) / (HIP_OPENED["wider"] + 1)) for i in ring})
        evener({i: share[i] for i in sorted(share)}, HIP_OPENED["each"])
    # There is flesh round the joint, and the skin lies on it: a point nearer than `thick` to a line across
    # the joint is put out to it, and one a little further a little less, so that it shows no edge.
    lifted: dict[int, float] = {}
    for v in mesh.vertices:
        side = 1 if v.co.x > 0 else -1
        joint_at = hips[0 if side > 0 else 1]
        core = Vector((side * min(HIP_FLESH["to"], max(HIP_FLESH["from"], abs(v.co.x))), joint_at.y + HIP_FLESH["forward"], joint_at.z + HIP_FLESH["up"]))
        off = v.co - core
        over = off.length - HIP_FLESH["thick"]
        out = (math.hypot(over, HIP_FLESH["soft"]) - over) / 2
        # Ahead of the joint only: behind it is the seat, and under it the thigh.
        out *= min(1.0, max(0.0, off.normalized().dot(Vector((0, 0.8, 0.6))) * 2))
        if out > 0.001:
            v.co = v.co + off.normalized() * out
            lifted[v.index] = min(0.5, out * 50)
    evener(lifted, HIP_FLESH["times"])
    # The groin is a furrow still, and shows as a dark nick under the jersey's corner. A point that lies
    # lower than two beside it, on either side of it, comes out toward the middle of those two.
    def depth(i: int) -> float:
        outward = mesh.vertices[i].normal
        around = [mesh.vertices[j].co - mesh.vertices[i].co for j in sorted(joined[i])]
        flat = [(a - outward * a.dot(outward)).normalized() for a in around]
        return max(((a + b).dot(outward) / 2 for n, a in enumerate(around) for m, b in enumerate(around) if m > n and flat[n].dot(flat[m]) < -0.5), default=0.0)

    groin = {}
    # The furrow lies half way between the thigh and the back: this is the way across it.
    thigh_runs = (leg(REST, 1)[1] - hips[0]) * Vector((0, 1, 1))
    over_it = (thigh_runs.normalized() - ((arm(1)[0] - hips[0]) * Vector((0, 1, 1))).normalized()).normalized()
    for v in mesh.vertices:
        joint_at = hips[0 if v.co.x > 0 else 1]
        off = max((v.co - joint_at).length / HIP_FILLED["reach"], abs((v.co - joint_at).dot(over_it)) / HIP_FILLED["across"])
        ahead = (v.co - joint_at).normalized().dot(Vector((0, 0.8, 0.6)))
        if off < 1 and ahead > 0:
            groin[v.index] = min(1.0, 2 * (1 - off)) * min(1.0, 2 * ahead) * HIP_FILLED["by"]
    for _ in range(HIP_FILLED["times"]):
        mesh.update()
        rises = {i: mesh.vertices[i].normal * depth(i) * by for i, by in groin.items()}
        for i, rise in rises.items():
            mesh.vertices[i].co += rise
    evener({i: by / 2 for i, by in groin.items()}, HIP_FILLED["after"])

    verts = [v.co.copy() for v in mesh.vertices]
    faces = [list(p.vertices) for p in mesh.polygons]
    colors = [palette[item.value] for item in mesh.attributes["worn"].data]
    skins: dict[int, Skin] = {}
    for v in mesh.vertices:
        share: Skin = {}
        for g in v.groups:
            share[ours(named[g.group])] = share.get(ours(named[g.group]), 0.0) + g.weight
        # Four bones a point at most: the file has room for no more.
        skins[v.index] = dict(sorted(share.items(), key=lambda item: (-item[1], item[0]))[:4])
    beside: dict[int, set[int]] = {}
    for face in faces:
        for a, b in zip(face, face[1:] + face[:1]):
            beside.setdefault(a, set()).add(b)
            beside.setdefault(b, set()).add(a)
    near = sorted(i for i, v in enumerate(verts) if min((v - joint_at).length for joint_at in hips) < HIP_EASED["reach"])
    for _ in range(HIP_EASED["times"]):
        eased = {}
        for i in near:
            # The nearer the reach's edge, the less: no step shows where the easing ends.
            by = HIP_EASED["by"] * min(1.0, 2 * (1 - min((verts[i] - joint_at).length for joint_at in hips) / HIP_EASED["reach"]))
            share = {bone: weight * (1 - by) for bone, weight in skins[i].items()}
            for j in sorted(beside[i]):
                whole = sum(skins[j].values())
                for bone, weight in skins[j].items():
                    share[bone] = share.get(bone, 0.0) + by * weight / whole / len(beside[i])
            eased[i] = dict(sorted(share.items(), key=lambda item: (-item[1], item[0]))[:4])
        skins.update(eased)
    for o in (skin, rig):
        bpy.data.objects.remove(o)
    return verts, faces, colors, skins


# The helmet: an ellipsoid round `up` and `back` of the head's middle, half as wide, long and high as `size`,
# cut level `brow` under that middle. Its vents run fore and aft, `deep` metres into it: each lane is how far
# round from the top its middle is, how far it is from there to its edge (radians), and where its vents start and
# end (shares of the half length, from behind).
HELMET = {"back": 0.012, "up": -0.008, "size": (0.108, 0.148, 0.098), "brow": 0.032, "deep": 0.018}
VENTS = ((0.3, 0.13, ((-0.84, -0.08), (0.06, 0.7))), (0.84, 0.13, ((-0.74, -0.08), (0.06, 0.58))))
# The glasses: one lens from temple to temple, bowed round a point `ahead` of the head's middle, `wide` to each
# side and `deep` forward; it reaches `over` and `under` the eyes' line, which is `down` from the head's middle,
# and is cut out over the nose by `nose`. All of it is `tilted` about the nose's bridge, degrees: the lens in to
# the cheeks, the arms up to the tops of the ears.
GLASSES = {"down": 0.07, "ahead": 0.045, "wide": 0.077, "deep": 0.072, "over": 0.026, "under": 0.03, "nose": 0.02, "thick": 0.002, "tilted": 8.5}
# Where an arm goes from there, forward and up from the head's middle and out: nearly straight, over the root of
# the ear, between it and the head, and bent a little down behind it, close to the head. The human's ears are so:
# another human has others.
BEHIND_EAR = ((-0.009, -0.0385, 0.079), (-0.023, -0.0405, 0.0785), (-0.036, -0.0445, 0.076), (-0.048, -0.0495, 0.0725))


def helmet(part: Part, skin: Skin) -> None:
    """The shell, with its vents cut into it: a net of lines down its length and rings across, the lines
    drawn aside round each vent, whose faces are sunk."""
    start = len(part.verts)
    size = HELMET["size"]
    middle = at((HEAD[0] - HELMET["back"], HEAD[1] + HELMET["up"]))
    along = [-0.985, -0.95, -0.9, -0.84, -0.74, -0.6, -0.45, -0.3, -0.18, -0.08, 0.06, 0.16, 0.3, 0.45, 0.58, 0.7, 0.8, 0.88, 0.94, 0.98]

    def opened(y: float, vents) -> float:
        """How wide a lane's vent is here, as a share of its widest: rounded to its ends."""
        for first, last in vents:
            if first <= y <= last:
                return 0.4 + 0.6 * math.sqrt(math.sin(math.pi * (y - first) / (last - first)) + 1e-9)
        return 0.4

    def lines(y: float) -> list[float]:
        """Where the lines down the shell are at `y`, radians from the top to the right, and all round."""
        half = []
        for at_, wide, vents in VENTS:
            half += [at_ - wide * opened(y, vents), at_, at_ + wide * opened(y, vents)]
        half = half[:3] + [(VENTS[0][0] + VENTS[1][0]) / 2] + half[3:] + [1.14, 1.32, 1.5, 1.7, 1.9, 2.2, 2.6]
        return [0.0, *half, math.pi, *(-a for a in reversed(half))]

    def put(y: float, a: float, sunk: float = 0.0) -> Vector:
        r = math.sqrt(1 - y * y)
        u = Vector((r * math.sin(a), y, r * math.cos(a)))
        out = Vector((u.x / size[0], u.y / size[1], u.z / size[2])).normalized()
        p = middle + Vector((u.x * size[0], u.y * size[1], u.z * size[2])) - out * sunk
        # Cut level over the brow, a little lower behind.
        return Vector((p.x, p.y, max(p.z, HEAD[1] - HELMET["brow"] - max(0.0, middle.y - p.y) * 0.22)))

    around = len(lines(0.0))
    part.verts += [put(y, a) for y in along for a in lines(y)]
    # The vents' faces: by ring and line, as the net's own are.
    vented = {}
    for lane, (_, _, vents) in enumerate(VENTS):
        # The line its left edge is, on the right side and on the left.
        for edge in (1 + lane * 4, around - 3 - lane * 4):
            for first, last in vents:
                for i in range(along.index(first), along.index(last)):
                    for j in (edge, edge + 1):
                        vented[i, j] = (edge, along.index(first), along.index(last))
    for i in range(len(along) - 1):
        for j in range(around):
            if (i, j) not in vented:
                k = (j + 1) % around
                part.faces.append([start + i * around + j, start + i * around + k, start + (i + 1) * around + k, start + (i + 1) * around + j])
                part.colors.append(WHITE)
    for edge, first, last in sorted(set(vented.values())):
        floor = len(part.verts)
        part.verts += [put(along[i], lines(along[i])[j], HELMET["deep"]) for i in range(first, last + 1) for j in range(edge, edge + 3)]
        for i in range(last - first):
            for j in range(2):
                part.faces.append([floor + i * 3 + j, floor + i * 3 + j + 1, floor + i * 3 + j + 4, floor + i * 3 + j + 3])
                part.colors.append(BLACK)
        # The rim, once round, and the wall down from it.
        rim = [(0, 0), (0, 1)] + [(i, 2) for i in range(last - first)] + [(last - first, 2), (last - first, 1)] + [(i, 0) for i in range(last - first, 0, -1)]
        for (i, j), (m, n) in zip(rim, rim[1:] + rim[:1]):
            over = [start + (first + i) * around + edge + j, start + (first + m) * around + edge + n]
            under = [floor + i * 3 + j, floor + m * 3 + n]
            part.faces.append([over[0], over[1], under[1], under[0]])
            part.colors.append(FOAM)
            part.sharp |= {frozenset(over), frozenset(under)}
    # The two ends.
    for ring, y in ((0, -1.0), (len(along) - 1, 1.0)):
        pole = len(part.verts)
        part.verts.append(put(y, 0.0))
        for j in range(around):
            part.faces.append([start + ring * around + j, start + ring * around + (j + 1) % around, pole])
            part.colors.append(WHITE)
    part.follow(start, skin)


def glasses(part: Part, skin: Skin) -> None:
    """One bowed lens before both eyes, a thin bar over it, and an arm to each ear and a little way behind it."""
    start = len(part.verts)
    eye = HEAD[1] - GLASSES["down"]
    steps = 24

    def put(step: float, up: float, out: float = 0.0) -> Vector:
        """A point of the lens: `step` from its left end, `up` from its lower edge to its upper (0 to 1)."""
        share = 2 * step / steps - 1
        a = share * math.radians(80)
        top = eye + GLASSES["over"] - 0.009 * share * share
        low = eye - GLASSES["under"] * (1 - 0.85 * abs(share) ** 4) + GLASSES["nose"] * math.exp(-((share / 0.17) ** 2))
        return at((HEAD[0] + GLASSES["ahead"] + (GLASSES["deep"] + out) * math.cos(a), low + (top - low) * up), (GLASSES["wide"] + out) * math.sin(a))

    # Its outside and its inside, four points up each, sewn round the edge.
    for out in (GLASSES["thick"], 0.0):
        part.verts += [put(step, up / 3, out) for step in range(steps + 1) for up in range(4)]
    inner = (steps + 1) * 4
    for step in range(steps):
        for up in range(3):
            a = start + step * 4 + up
            part.faces += [[a, a + 4, a + 5, a + 1], [a + inner, a + inner + 1, a + inner + 5, a + inner + 4]]
            part.colors += [LENS, LENS]
    rim = [step * 4 for step in range(steps)] + [steps * 4 + up for up in range(3)] + [step * 4 + 3 for step in range(steps, 0, -1)] + [3, 2, 1]
    for a, b in zip(rim, rim[1:] + rim[:1]):
        part.faces.append([start + a, start + b, start + b + inner, start + a + inner])
        part.colors.append(LENS)
        part.sharp |= {frozenset((start + a, start + b)), frozenset((start + a + inner, start + b + inner))}
    part.follow(start, skin)
    up = Vector((0, 0, 1))
    part.tube([put(step, 1.0, 0.001) for step in range(0, steps + 1, 2)], (0.0022, 0.002), BLACK, sides=6, first=up, skin=skin)
    bridge = at((HEAD[0] + GLASSES["ahead"] + GLASSES["deep"], eye))
    tilt = Matrix.Translation(bridge) @ Matrix.Rotation(-math.radians(GLASSES["tilted"]), 4, "X") @ Matrix.Translation(-bridge)
    part.moved(start, tilt)
    for side in (-1, 1):
        arm = [tilt @ put(steps if side > 0 else 0, 0.8), *(at((HEAD[0] + ahead, HEAD[1] + over), side * out) for ahead, over, out in BEHIND_EAR)]
        part.tube(arm, [(0.0045, 0.0015), *[(0.003, 0.0015)] * len(BEHIND_EAR)], BLACK, sides=6, first=up, skin=skin)


def body() -> None:
    """The rider: one body on a skeleton (#562). Its points follow the bones, a joint's points the two
    bones that meet in it, so a knee bends with no seam."""
    part = Part()
    head: Skin = {"head": 1}
    helmet(part, head)
    glasses(part, head)
    for side, which in ((-1, "L"), (1, "R")):
        foot = f"foot_{which}"
        _, _, ankle, pitch = leg(REST, side)
        # The foot in its shoe, drawn lying flat with the ankle at the origin and the pedal's axle under the
        # ball of the foot: how far forward, how wide, the sole and the top.
        first = len(part.verts)
        sole = -ANKLE[1] + 0.012
        rings = [(-0.075, 0.018, sole + 0.018, -0.03), (-0.055, 0.029, sole, 0.0), (-0.02, 0.033, sole, 0.022), (0.02, 0.035, sole, 0.012), (0.06, 0.04, sole, -0.022), (0.1, 0.044, sole, -0.04), (0.15, 0.04, sole + 0.002, -0.052), (0.19, 0.028, sole + 0.006, -0.058)]

        def shoe(stretch: int, j: int, sides: int) -> Rgba:
            # The sole, the under side of the ring; a strap over the instep.
            a = 2 * math.pi * (j + 0.5) / sides
            if math.sin(a) > 0.62:
                return BLACK
            return KIT if stretch == 3 and math.sin(a) < -0.2 else WHITE

        part.tube([Vector((0, y, (low + high) / 2)) for y, _, low, high in rings], [(wide, (high - low) / 2) for _, wide, low, high in rings], shoe, sides=14, boxy=0.45, skin={foot: 1})
        # The sock's top in the shoe's mouth.
        part.tube([Vector((0, -0.004, 0.03)), Vector((0, 0, -0.01))], [(0.033, 0.037), (0.03, 0.034)], WHITE, sides=12, caps="none", skin={foot: 1})
        part.moved(first, Matrix.Translation(ankle) @ Matrix.Rotation(-pitch, 4, "X"))
    # The body itself: a human's, seated and dressed.
    part.take(*seated())
    made = part.add("body")

    # The skeleton, and the body hung on it.
    data = bpy.data.armatures.new("skeleton")
    rig = bpy.data.objects.new("skeleton", data)
    bpy.context.scene.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode="EDIT")
    drawn = {}
    for name, start, end, parent in bones():
        bone = data.edit_bones.new(name)
        bone.head, bone.tail = start, end
        if parent:
            bone.parent = drawn[parent]
        drawn[name] = bone
    bpy.ops.object.mode_set(mode="OBJECT")
    boneless = [group.name for group in made.vertex_groups if group.name not in data.bones]
    assert not boneless, f"points follow bones the skeleton has not: {boneless}"
    made.parent = rig
    made.modifiers.new("skeleton", "ARMATURE").object = rig


PARTS = [bike, wheel, cranks, pedal, body]


def knee_at(hip: Side, foot_at: Side) -> Side:
    dx, dy = foot_at[0] - hip[0], foot_at[1] - hip[1]
    far = math.hypot(dx, dy)
    d = min(THIGH + SHIN, max(abs(THIGH - SHIN), far))
    cos = min(1.0, max(-1.0, (THIGH * THIGH + d * d - SHIN * SHIN) / (2 * THIGH * d)))
    sin = math.sqrt(1 - cos * cos)
    ux, uy = dx / far, dy / far
    return (hip[0] + THIGH * (ux * cos - uy * sin), hip[1] + THIGH * (uy * cos + ux * sin))


def foot_pitch(crank: float) -> float:
    """How far the toe points down, radians: most as the pedal comes up behind."""
    return 0.3 + 0.17 * math.cos(crank - 3.9)


def preview(out: str, crank: float) -> None:
    """Put the rider together as the app does and render a picture of it."""
    scene = bpy.context.scene
    objects = {o.name: o for o in bpy.data.objects}

    def copy(name: str) -> bpy.types.Object:
        made = objects[name].copy()
        scene.collection.objects.link(made)
        return made

    objects["wheel"].location = at(REAR)
    copy("wheel").location = at(FRONT)
    objects["cranks"].matrix_world = Matrix.Translation(at(BRACKET)) @ Matrix.Rotation(-crank, 4, "X")
    rig = objects["skeleton"]

    def turned(name: str, to: Vector, turn: Matrix) -> None:
        """The bone at `to`, turned by `turn` from how it rests."""
        bone = rig.pose.bones[name]
        bone.matrix = Matrix.Translation(to) @ (turn @ bone.bone.matrix_local.to_3x3()).to_4x4()
        # A bone hung from it is put by where this one is now.
        bpy.context.view_layer.update()

    def swung(a: Vector, b: Vector, c: Vector, d: Vector) -> Matrix:
        """The turn that takes the way from `a` to `b` to the way from `c` to `d`."""
        return (b - a).normalized().rotation_difference((d - c).normalized()).to_matrix()

    for side, which in ((1, "R"), (-1, "L")):
        angle = crank if side > 0 else crank + math.pi
        pedal = objects["pedal"] if side > 0 else copy("pedal")
        hip, knee, ankle, pitch = leg(angle, side)
        hip0, knee0, ankle0, pitch0 = leg(REST, side)
        pedal.matrix_world = Matrix.Translation(at(pedal_at(angle), side * PEDAL_OUT)) @ Matrix.Rotation(-pitch, 4, "X") @ Matrix.Diagonal((side, 1, 1, 1))
        turned(f"thigh_{which}", hip, swung(hip0, knee0, hip, knee))
        turned(f"shin_{which}", knee, swung(knee0, ankle0, knee, ankle))
        turned(f"foot_{which}", ankle, Matrix.Rotation(pitch0 - pitch, 3, "X"))
    # The kit and the paint, as the app would have them.
    for o in list(scene.collection.objects):
        if o.type != "MESH":
            continue
        o.data = o.data.copy()
        for corner in o.data.color_attributes.active_color.data:
            r, g, b, whose = corner.color
            if whose < 0.4:
                corner.color = (0.012 * r, 0.11 * g, 0.13 * b, 1)
            elif whose < 0.75:
                corner.color = (0.74 * r, 0.16 * g, 0.05 * b, 1)
    ground = bpy.data.meshes.new("ground")
    ground.from_pydata([(-6, -6, 0), (6, -6, 0), (6, 6, 0), (-6, 6, 0)], [], [[0, 1, 2, 3]])
    floor = ground.color_attributes.new(name="Color", type="FLOAT_COLOR", domain="CORNER")
    for corner in floor.data:
        corner.color = (0.05, 0.05, 0.06, 1)
    scene.collection.objects.link(bpy.data.objects.new("ground", ground))
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.display.shading.light = "STUDIO"
    scene.display.shading.color_type = "VERTEX"
    scene.display.shading.show_shadows = False
    scene.display.shading.show_cavity = True
    scene.render.film_transparent = False
    scene.world = bpy.data.worlds.new("sky")
    scene.world.color = (0.5, 0.62, 0.78)
    scene.render.resolution_x, scene.render.resolution_y = 1500, 1000
    stem = out.rsplit(".", 1)[0]
    # A picture's name, where its eye is, and what it looks at: the whole of the rider, the head, the knees' backs.
    whole, face, knees = Vector((0, 0.02, 0.9)), Vector((0, 0.3, 1.57)), Vector((0, -0.1, 0.62))
    for name, eye, aim in (("side", (4.4, 0.05, 0.95), whole), ("behind", (1.3, -4.0, 2.2), whole), ("ahead", (2.3, 3.4, 1.5), whole), ("head", (0.9, 1.1, 1.82), face), ("knees", (0.35, -1.7, 0.95), knees)):
        camera = bpy.data.objects.new(name, bpy.data.cameras.new(name))
        camera.data.lens = 60
        scene.collection.objects.link(camera)
        camera.location = eye
        look = aim - Vector(eye)
        camera.rotation_euler = look.to_track_quat("-Z", "Y").to_euler()
        scene.camera = camera
        scene.render.filepath = f"{stem}-{name}.png"
        bpy.ops.render.render(write_still=True)


def build(out: str, shot: list[str]) -> None:
    # The exporter's options below are of this Blender and later.
    assert bpy.app.version >= (4, 2), f"Blender 4.2 or later is needed, this is {bpy.app.version_string}"
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for part in PARTS:
        part()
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
        export_skins=True,
        export_def_bones=False,
        export_rest_position_armature=True,
        export_animations=False,
        export_cameras=False,
        export_lights=False,
        export_extras=False,
    )
    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    triangles = sum(sum(len(p.vertices) - 2 for p in o.data.polygons) for o in meshes)
    print(f"world assets: {len(meshes)} parts of a rider, {triangles} triangles -> {out}")
    if shot:
        preview(shot[0], float(shot[1]) if len(shot) > 1 else 0.9)


if __name__ == "__main__":
    args = sys.argv[sys.argv.index("--") + 1 :]
    build(args[0], args[args.index("--preview") + 1 :] if "--preview" in args else [])
