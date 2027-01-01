"""The 3D world's rider and road bike (#470), built by Blender without its window:

    blender -b --python-exit-code 1 -P assets/world/rider.py -- <out.glb>

or `npm run build:assets`. Made here, by rule, from nothing, as the world's
other models are (see build.py): the file is the repository's own.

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
import sys

import bmesh
import bpy
from mathutils import Matrix, Vector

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
METAL: Rgba = (0.42, 0.44, 0.47, 1.0)
STEEL: Rgba = (0.16, 0.17, 0.19, 1.0)
WHITE: Rgba = (0.86, 0.86, 0.84, 1.0)
LENS: Rgba = (0.02, 0.03, 0.06, 1.0)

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
HEAD: Side = (0.33, 1.62)
CRANK = 0.17
THIGH = 0.44
SHIN = 0.48
PEDAL_OUT = 0.12
HIP_OUT = 0.09
HAND_OUT = 0.2
SHOULDER_OUT = 0.17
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

    def follow(self, start: int, skin: Skin | None) -> None:
        """The points from `start` on follow `skin`."""
        if skin:
            for i in range(start, len(self.verts)):
                self.skins[i] = skin

    def moved(self, start: int, matrix: Matrix) -> None:
        """The points from `start` on, put where `matrix` has them."""
        for i in range(start, len(self.verts)):
            self.verts[i] = matrix @ self.verts[i]

    def tube(self, path, radii, color, sides: int = 12, caps: str = "both", boxy: float = 1.0, first: Vector | None = None, skin: Skin | list[Skin] | None = None, fuller: list[float] | None = None) -> None:
        """A skin over rings along `path`: a ring is an ellipse across the path, `radii[i]` its two
        halves (the first along `first`, which is the rider's right unless the path runs that way,
        then up). `color` is one colour, one a stretch, or a function of (stretch, side, sides).
        `caps` rounds the ends: "both", "start", "end", "none". `boxy` under 1 squares the half of
        the ring on the second half-axis's side: a sole. `skin` is the bones the tube follows: one
        for all of it, or one a ring of the path (an end's cap follows as its ring does). `fuller` makes
        a ring's half that is against its second half-axis (a leg's front) that share fuller: a kneecap."""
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
                if fuller and s < 0:
                    s *= 1 + fuller[of]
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
            if fuller:
                # A limb's skin: where the path bends more sharply than the limb is thick, a ring cuts the
                # next one on the inside of the bend, and the skin folds there. (Not asked of two rings a few
                # millimetres apart, which are a step in the skin: a hem, a sock's top.)
                run = path[i + 1] - path[i]
                folded = [j for j in range(sides) if (self.verts[rings[i + 1] + j] - self.verts[rings[i] + j]).dot(run) <= 0]
                assert run.length < 0.01 or not folded, f"the rings {i} and {i + 1} of a limb cut one another"
        if caps in ("both", "start"):
            cap(0, -1, rings[0], 0)
        if caps in ("both", "end"):
            cap(n - 1, 1, rings[-1], n - 2)

    def ball(self, center: Vector, radii: tuple[float, float, float], color, around: int = 16, rings: int = 10, shape=None, along: bool = False, skin: Skin | None = None) -> None:
        """An ellipsoid; `shape` moves a point of it (given the point, returns one); `color` may be
        a function of the point on the unit ball. Its poles are up and down, or with `along` fore
        and aft: its faces then run in lanes down its length."""
        start = len(self.verts)
        units = []
        for i in range(rings + 1):
            lat = math.pi * i / rings - math.pi / 2
            for j in range(around):
                lon = 2 * math.pi * j / around
                u = Vector((math.cos(lat) * math.cos(lon), math.cos(lat) * math.sin(lon), math.sin(lat)))
                units.append(Vector((u.x, u.z, u.y)) if along else u)
        for u in units:
            p = Vector(center) + Vector((u.x * radii[0], u.y * radii[1], u.z * radii[2]))
            self.verts.append(shape(p) if shape else p)
        self.follow(start, skin)
        for i in range(rings):
            for j in range(around):
                k = (j + 1) % around
                a, b = start + i * around, start + (i + 1) * around
                self.faces.append([a + j, a + k, b + k, b + j])
                middle = (units[i * around + j] + units[(i + 1) * around + k]) / 2
                self.colors.append(color(middle) if callable(color) else color)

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


def weld(made: bpy.types.Object, onto: list[range], limbs: list[range]) -> None:
    """Make one skin of shells that run into one another: the `limbs` and what they are joined `onto`, both
    as ranges of the object's points. What of each was inside the other is gone, and where they met the
    skin is smooth across: no line shows there, as it does between two shells that only cut one another."""
    mesh = made.data
    of_limb = {i for r in limbs for i in r}
    of_any = of_limb | {i for r in onto for i in r}
    for polygon in mesh.polygons:
        polygon.hide = not all(v in of_any for v in polygon.vertices)
        polygon.select = not polygon.hide and all(v in of_limb for v in polygon.vertices)
    for vertex in mesh.vertices:
        vertex.hide = vertex.index not in of_any
        vertex.select = vertex.index in of_limb
    for edge in mesh.edges:
        edge.hide = not all(v in of_any for v in edge.vertices)
        edge.select = all(v in of_limb for v in edge.vertices)
    before = len(mesh.polygons)
    bpy.context.view_layer.objects.active = made
    made.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.intersect_boolean(operation="UNION", use_self=True, solver="EXACT")
    bpy.ops.mesh.reveal(select=False)
    bpy.ops.object.mode_set(mode="OBJECT")
    made.select_set(False)
    assert len(mesh.polygons) != before, "the shells were not joined"
    # The points made where the shells met follow no bone yet: each is given what the points round it follow,
    # the four bones it follows most.
    beside: dict[int, set[int]] = {}
    for edge in mesh.edges:
        a, b = edge.vertices
        beside.setdefault(a, set()).add(b)
        beside.setdefault(b, set()).add(a)
    boneless = {v.index for v in mesh.vertices if not v.groups}
    seam = set(boneless)
    # The join is of the trunk with both legs, not of one leg with the other only: shells drawn apart would
    # pass for joined otherwise, and a Blender that gave the new points their bones would leave no join to ease.
    whose = {group.index: group.name for group in made.vertex_groups}
    met = [{whose[g.group] for g in mesh.vertices[j].groups} for i in sorted(seam) for j in sorted(beside[i] - seam)]
    assert any(not by & {"thigh_R", "thigh_L"} for by in met), "the trunk is not in the join"
    for thigh in ("thigh_R", "thigh_L"):
        assert any(thigh in by for by in met), f"the leg of {thigh} is not in the join"
    while boneless:
        found: dict[int, dict[int, float]] = {}
        for i in sorted(boneless):
            share: dict[int, float] = {}
            for j in sorted(beside[i] - boneless):
                for g in mesh.vertices[j].groups:
                    share[g.group] = share.get(g.group, 0.0) + g.weight
            if share:
                found[i] = dict(sorted(share.items(), key=lambda item: (-item[1], item[0]))[:4])
        assert found, "points of the joined skin are beside none that follows a bone"
        for i, share in found.items():
            whole = sum(share.values())
            for group, weight in share.items():
                made.vertex_groups[group].add([i], weight / whole, "REPLACE")
        boneless -= set(found)
    # Across the join the skin passes from the one shell's bones to the other's by degrees: the points within
    # a few edges of it each take on part of what those round them follow, over and over. Left as they were,
    # the two sides would pull apart at the join as the limb turns, and the skin between them tear into teeth.
    near = set(seam)
    for _ in range(3):
        near |= {j for i in near for j in beside[i]}
    # And the join itself is eased out: where two rounded shells met there was a groove, and the points by it
    # are drawn toward the middle of those round them until it is a hollow with no edge.
    # Only points in cloth of one colour are moved: an edge between two colours stays where it was drawn.
    paint = mesh.color_attributes["Color"].data
    worn: dict[int, set[tuple[float, ...]]] = {}
    for polygon in mesh.polygons:
        for corner in polygon.loop_indices:
            worn.setdefault(mesh.loops[corner].vertex_index, set()).add(tuple(round(c, 3) for c in paint[corner].color))
    plain = {i for i in near if len(worn[i]) == 1}
    # A step toward the middle, then a step back from it, a little longer: the first alone would draw every
    # rounded shape in with the groove, and the second gives the shapes back what the first took.
    for step in range(16):
        at_rest = {i: mesh.vertices[i].co.copy() for i in near | {j for i in near for j in beside[i]}}
        for i in sorted(plain):
            middle = sum((at_rest[j] for j in sorted(beside[i])), Vector((0, 0, 0))) / len(beside[i])
            mesh.vertices[i].co = at_rest[i].lerp(middle, 0.5 if step % 2 == 0 else -0.53)
    # Down the middle, where the two thighs met one another, the groove is filled besides: steps toward the
    # middle only, the stronger the nearer the middle. A deep, sharp cleft there takes the shadow of the one
    # side and shows it as a dark wedge.
    cleft = 0.035
    for _ in range(10):
        at_rest = {i: mesh.vertices[i].co.copy() for i in near | {j for i in near for j in beside[i]}}
        for i in sorted(plain):
            if abs(at_rest[i].x) < cleft:
                middle = sum((at_rest[j] for j in sorted(beside[i])), Vector((0, 0, 0))) / len(beside[i])
                mesh.vertices[i].co = at_rest[i].lerp(middle, 0.6 * (1 - abs(at_rest[i].x) / cleft))
    follows = {i: {g.group: g.weight for g in mesh.vertices[i].groups} for i in near | {j for i in near for j in beside[i]}}
    for _ in range(14):
        eased = {}
        for i in sorted(near):
            share = {group: weight / 2 for group, weight in follows[i].items()}
            for j in sorted(beside[i]):
                for group, weight in follows[j].items():
                    share[group] = share.get(group, 0.0) + weight / (2 * len(beside[i]))
            eased[i] = share
        follows.update(eased)
    for i in sorted(near):
        kept = dict(sorted(follows[i].items(), key=lambda item: (-item[1], item[0]))[:4])
        whole = sum(kept.values())
        for group in made.vertex_groups:
            if group.index in kept:
                group.add([i], kept[group.index] / whole, "REPLACE")
            else:
                group.remove([i])
    for polygon in mesh.polygons:
        polygon.use_smooth = True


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
    hand: Side = (HOODS[0] - 0.012, HOODS[1] + 0.022)
    return at(joint, side * SHOULDER_OUT * 0.9), at(elbow_at(joint, hand), side * (HAND_OUT + 0.02)), at(hand, side * HAND_OUT)


# The spine from the hips to the neck's root, and the body's girth at each of its points.
SPINE: list[Side] = [(-0.238, 1.094), (-0.225, 1.115), (-0.17, 1.175), (-0.1, 1.245), (-0.02, 1.32), (0.07, 1.39), (0.15, 1.445), (0.2, 1.482), (0.225, 1.502), (0.245, 1.52)]
GIRTH = [(0.06, 0.045), (0.122, 0.088), (0.148, 0.11), (0.146, 0.108), (0.15, 0.11), (0.166, 0.116), (0.186, 0.112), (0.172, 0.09), (0.095, 0.066), (0.064, 0.062)]
NECK: list[Side] = [(0.225, 1.5), (0.275, 1.548), (0.31, 1.588)]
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


def hung(start: Vector, end: Vector) -> Matrix:
    """What puts a limb drawn hanging down from the origin, a unit long, between `start` and `end`."""
    turn = Vector((0, 0, -1)).rotation_difference((end - start).normalized()).to_matrix().to_4x4()
    return Matrix.Translation(start) @ turn @ Matrix.Diagonal((1, 1, (end - start).length, 1))


def bones() -> list[tuple[str, Vector, Vector, str | None]]:
    """The skeleton: a bone's name, where it starts and ends at rest, and the bone it hangs from. The names
    and the rest are the app's to know (riderParts.ts): it turns the legs' bones with the cranks, and the
    hips', the back's, the neck's and the arms' as the rider stands out of the saddle."""
    out: list[tuple[str, Vector, Vector, str | None]] = [
        ("pelvis", at(HIP), at(SPINE[2]), None),
        ("spine", at(SPINE[2]), at(SPINE[5]), "pelvis"),
        ("chest", at(SPINE[5]), at(SPINE[8]), "spine"),
        ("neck", at(SPINE[8]), at(NECK[2]), "chest"),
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


def body() -> None:
    """The rider: one body on a skeleton (#562). Its points follow the bones, a joint's points the two
    bones that meet in it, so a knee bends with no seam."""
    part = Part()
    # The hips in bib shorts and the back in a jersey, bent over the bike: rings along the spine.

    def jersey(stretch: int, j: int, sides: int) -> Rgba:
        if stretch < 2:
            return BIBS
        # The collar is darker.
        return TRIM if stretch > 7 else KIT

    back: list[Skin] = [{"pelvis": 1}, {"pelvis": 1}, {"pelvis": 1, "spine": 1}, {"spine": 1}, {"spine": 1}, {"spine": 1, "chest": 1}, {"chest": 1}, {"chest": 1}, {"chest": 1, "neck": 1}, {"neck": 1}]
    trunk = len(part.verts)
    part.tube([at(p) for p in SPINE], GIRTH, jersey, sides=20, skin=back)
    joined = [range(trunk, len(part.verts))]
    limbs: list[range] = []
    # The neck, and the head: a skull with a jaw under its front.
    part.tube([at(p) for p in NECK], [(0.05, 0.052), (0.045, 0.047), (0.045, 0.05)], SKIN, sides=10, caps="none", skin=[{"neck": 1}, {"neck": 1, "head": 1}, {"head": 1}])
    head: Skin = {"head": 1}

    def jaw(p: Vector) -> Vector:
        # Under the eyes the head draws in to a chin, ahead of its middle.
        under = max(0.0, HEAD[1] - 0.01 - p.z)
        return Vector((p.x * (1 - under * 3.2), p.y + under * 0.42, p.z))

    part.ball(at(HEAD), (0.075, 0.092, 0.108), SKIN, around=16, rings=12, shape=jaw, skin=head)
    part.ball(at((HEAD[0] + 0.1, HEAD[1] - 0.03)), (0.01, 0.014, 0.02), SKIN, around=8, rings=6, skin=head)
    # The helmet: a shell longer than wide, cut level under, with vents down its length.
    crown = at((HEAD[0] - 0.02, HEAD[1] + 0.05))
    floor = HEAD[1] + 0.022

    def cut(p: Vector) -> Vector:
        # Level over the brow, a little lower behind.
        level = floor - max(0.0, crown.y - p.y) * 0.22
        return Vector((p.x, p.y, max(p.z, level)))

    def vents(u: Vector) -> Rgba:
        # Slots down the shell's length, two a side, the outer ones shorter.
        lane = abs(math.atan2(u.x, u.z))
        if 0.16 < lane < 0.42 and -0.62 < u.y < 0.7:
            return BLACK
        return BLACK if 0.68 < lane < 0.94 and -0.45 < u.y < 0.5 else WHITE

    part.ball(crown, (0.098, 0.138, 0.088), vents, around=36, rings=14, shape=cut, along=True, skin=head)
    # Glasses: a band round the face from ear to ear.
    eye = HEAD[1] + 0.004
    band = [at((HEAD[0] - 0.01, eye + 0.004), -0.078), at((HEAD[0] + 0.05, eye), -0.07), at((HEAD[0] + 0.088, eye), -0.04), at((HEAD[0] + 0.1, eye), 0), at((HEAD[0] + 0.088, eye), 0.04), at((HEAD[0] + 0.05, eye), 0.07), at((HEAD[0] - 0.01, eye + 0.004), 0.078)]
    part.tube(band, [(0.006, 0.005), (0.018, 0.006), (0.022, 0.006), (0.016, 0.006), (0.022, 0.006), (0.018, 0.006), (0.006, 0.005)], [BLACK, LENS, LENS, LENS, LENS, BLACK], sides=8, first=Vector((0, 0, 1)), skin=head)
    hand_down: Side = (HOODS[0] - 0.012, HOODS[1] + 0.022)
    for side, which in ((-1, "L"), (1, "R")):
        upper, fore, fist = f"upper_arm_{which}", f"forearm_{which}", f"hand_{which}"
        # The arm: a sleeve to past the upper arm's middle, the forearm, a glove on the hood.
        s, e, h = arm(side)
        hem = s.lerp(e, 0.62)
        part.tube([s, s.lerp(e, 0.3), s.lerp(e, 0.54), hem], [(0.06, 0.064), (0.053, 0.056), (0.049, 0.051), (0.048, 0.05)], [KIT, KIT, TRIM], sides=12, skin=[{"chest": 1, upper: 1}, {upper: 1}, {upper: 1}, {upper: 1}])
        # The elbow, as the knee: the arm's line curves through it, and the rings go over from the one bone
        # to the other by degrees, so an arm bent further has no corner.
        above, below = e + (s - e).normalized() * 0.06, e + (h - e).normalized() * 0.06
        shares = (0.08, 0.29, 0.5, 0.71, 0.92)
        elbow = [(1 - u) ** 2 * above + 2 * u * (1 - u) * e + u * u * below for u in shares]
        part.tube(
            [hem, *elbow, e.lerp(h, 0.42), e.lerp(h, 0.75), h],
            [0.044, 0.0415, 0.041, 0.0405, 0.0415, 0.0425, 0.042, 0.034, 0.029],
            SKIN,
            sides=12,
            skin=[{upper: 1}, *({upper: 1 - u, fore: u} for u in shares), {fore: 1}, {fore: 1}, {fore: 1, fist: 1}],
        )
        # The glove: the hand closed round the hood.
        part.ball(at((hand_down[0] + 0.018, hand_down[1] - 0.012), side * HAND_OUT), (0.034, 0.048, 0.036), BLACK, around=12, rings=8, skin={fist: 1})
        part.tube([at((hand_down[0] + 0.02, hand_down[1] - 0.02), side * (HAND_OUT - 0.02)), at((hand_down[0] + 0.05, hand_down[1] - 0.045), side * (HAND_OUT - 0.012))], 0.013, BLACK, sides=6, skin={fist: 1})

        # The leg, one skin from the hip to the ankle, as it rests. Each half is drawn hanging down from its
        # joint, as long as one, and put between its joints.
        thigh, shin, foot = f"thigh_{which}", f"shin_{which}", f"foot_{which}"
        hip, knee, ankle, pitch = leg(REST, side)
        # The thigh: fullest a quarter down, the muscle to the front; shorts to three quarters. A ring is how far
        # down the thigh it is (a share of it), how far to the front, and its girth.
        upper = [(0.0, -0.012, (0.08, 0.09)), (0.05, -0.013, (0.09, 0.103)), (0.13, -0.01, (0.094, 0.109)), (0.3, 0.002, (0.085, 0.098)), (0.5, 0.005, (0.075, 0.084)), (0.7, 0.004, (0.067, 0.073)), (0.745, 0.004, (0.066, 0.071))]
        # The hip's ball moves with the hips as much as with the thigh.
        upper_skin: list[Skin] = [{"pelvis": 2, thigh: 1}, {"pelvis": 1, thigh: 1}, {"pelvis": 1, thigh: 2}, {"pelvis": 1, thigh: 6}] + [{thigh: 1}] * 3
        # The knee: the leg's line does not turn a corner in it but curves from a hand above it to a hand under,
        # so its rings fan round the bend. It curves gently: bent more sharply than the leg is thick behind
        # it, the rings would cut one another there and the skin fold. The kneecap is the rings' own front,
        # drawn fuller. Ring by ring the skin passes from the thigh's bone to the shin's.
        reach = 0.1
        # The curve is drawn only part of the way in from the bones' own corner: all the way in, a leg put
        # straight has a bump above the knee and a hollow under it, where the curve was.
        tuck = 0.55
        above = knee + (hip - knee).normalized() * reach
        under = knee + (ankle - knee).normalized() * reach
        bend, bend_girth, bend_skin, cap = [], [], [], []
        for step, shin_share in enumerate((0.04, 0.16, 0.32, 0.5, 0.68, 0.84, 0.96)):
            u = step / 6
            curved = above * (1 - u) ** 2 + knee * (2 * u * (1 - u)) + under * u**2
            straight = above.lerp(knee, 2 * u) if u < 0.5 else knee.lerp(under, 2 * u - 1)
            bend.append(straight.lerp(curved, tuck))
            bend_girth.append((0.0645 + (0.051 - 0.0645) * u, 0.069 + (0.057 - 0.069) * u))
            bend_skin.append({thigh: 1 - shin_share, shin: shin_share})
            cap.append(0.1 * math.sin(math.pi * u) ** 2)
        # The shin: the calf behind it, fullest a third down and drawn in sharply to the heel's cord; the sock
        # over the ankle. A ring is how far down the shin, how far to the front (the calf is behind), its girth.
        lower = [(0.275, -0.007, (0.052, 0.059)), (0.34, -0.015, (0.054, 0.063)), (0.4, -0.018, (0.052, 0.062)), (0.48, -0.013, (0.047, 0.054)), (0.57, -0.01, (0.041, 0.047)), (0.69, -0.004, (0.036, 0.04)), (0.7, -0.004, (0.038, 0.042)), (0.85, 0.0, (0.034, 0.038)), (1.0, 0.0, (0.033, 0.037))]
        lower_skin: list[Skin] = [{shin: 1}] * 8 + [{shin: 1, foot: 1}]
        path = [hung(hip, knee) @ Vector((-side * max(0.0, 0.024 - 0.08 * share), fore_, -share)) for share, fore_, _ in upper] + bend + [hung(knee, ankle) @ Vector((0, fore_, -share)) for share, fore_, _ in lower]
        girth = [g for _, _, g in upper] + bend_girth + [g for _, _, g in lower]
        # Bib shorts to three quarters down the thigh, their hem darker; skin to the sock.
        wears = [BIBS] * 5 + [TRIM] + [SKIN] * (len(path) - 10) + [WHITE] * 3
        limb = len(part.verts)
        part.tube(path, girth, wears, sides=16, skin=upper_skin + bend_skin + lower_skin, fuller=[0.0] * len(upper) + cap + [0.0] * len(lower))
        limbs.append(range(limb, len(part.verts)))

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
    made = part.add("body")
    weld(made, joined, limbs)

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
