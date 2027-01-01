import { AlwaysStencilFunc, BackSide, BoxGeometry, NotEqualStencilFunc, ReplaceStencilOp, BufferAttribute, BufferGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, MeshLambertMaterial, Bone, Skeleton, SkinnedMesh, Vector3 } from "three";
import { expect, it, vi } from "vitest";
import { FIGURE_BIT, FIGURE_LINE, INK, inkFigure, inkMaterial, inked, inkedInstances } from "./ink";

const places = (g: BufferGeometry) => {
  const p = g.getAttribute("position");
  return Array.from({ length: p.count }, (_, i) => [p.getX(i), p.getY(i), p.getZ(i)]);
};

it("makes a shape's hull: every corner out by the line's width, the faces' corners kept together (#440)", () => {
  // A box of 2 by 4 by 6 about a place off the origin: its faces share no corners, as a model's do not.
  const box = new BoxGeometry(2, 4, 6).translate(10, 20, 30);
  const before = places(box);
  const hull = inked(box, 0.3);
  // The shape itself is not touched; the hull has its corners' places and its faces, and nothing else.
  expect(places(box)).toEqual(before);
  expect(Object.keys(hull.attributes)).toEqual(["position"]);
  expect(hull.index).toBe(box.index);
  const after = places(hull);
  expect(after.length).toBe(24);
  const out = 0.3 / Math.sqrt(3);
  before.forEach((p, i) => {
    // A corner of a box is pushed along the mean of its three faces' normals: as far along each axis, away from the middle.
    [10, 20, 30].forEach((middle, axis) => expect(after[i][axis] - p[axis]).toBeCloseTo(Math.sign(p[axis] - middle) * out, 5));
  });
  // The three corners that stood at one place stand at one place still: the hull has no gaps along its edges.
  const stood = new Map<string, Set<string>>();
  before.forEach((p, i) => stood.set(p.join(), (stood.get(p.join()) ?? new Set()).add(after[i].map((v) => v.toFixed(5)).join())));
  expect(stood.size).toBe(8);
  for (const ends of stood.values()) expect(ends.size).toBe(1);
  // No wider a line, no hull at all.
  expect(places(inked(box, 0))).toEqual(before);
});

it("makes the hull of a shape with no index, and pushes nothing by a face of no area or by a sheet's two sides", () => {
  // A triangle up, the same one turned over, and a face of no area at a place of its own.
  const flat = new BufferGeometry();
  const corners = [0, 0, 0, 1, 0, 0, 0, 0, -1, /* over */ 0, 0, 0, 0, 0, -1, 1, 0, 0, /* none */ 5, 5, 5, 5, 5, 5, 6, 5, 5];
  flat.setAttribute("position", new BufferAttribute(new Float32Array(corners), 3));
  const hull = inked(flat, 0.5);
  expect(hull.index).toBeNull();
  const after = places(hull).flat();
  expect(after.every(Number.isFinite)).toBe(true);
  // The sheet's sides push against each other, the face of no area not at all: all stays where it was.
  after.forEach((v, i) => expect(v).toBeCloseTo(corners[i], 6));

  // One side alone is pushed its own way: up.
  const up = new BufferGeometry();
  up.setAttribute("position", new BufferAttribute(new Float32Array(corners.slice(0, 9)), 3));
  expect(places(inked(up, 0.5)).map((p) => p[1])).toEqual([0.5, 0.5, 0.5]);
  // Corners a hair apart are one corner; a millimetre apart, two.
  const near = new BufferGeometry();
  near.setAttribute("position", new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, -1, 0.00002, 0, 0, 0, 1, 0, 1, 0, 0, 0.001, 0, 0, 0, 0, 1, 0, 1, 0]), 3));
  const [first, , , hair, , , apart] = places(inked(near, 1));
  // The first two faces' corners at the origin go the same way, up and north alike; the third's, its own way: west.
  expect([first[1], first[2]].map((v) => Math.round(v * 1000) / 1000)).toEqual([0.707, -0.707]);
  expect([hair[1], hair[2]].map((v) => Math.round(v * 1000) / 1000)).toEqual([0.707, -0.707]);
  expect(apart[0]).toBeCloseTo(-0.999, 3);
  expect(Math.hypot(apart[1], apart[2])).toBeLessThan(0.002);
});

it("draws a hull inside out, in the line's colour whatever the light", () => {
  const material = inkMaterial("#1d1830");
  expect(material).toBeInstanceOf(MeshBasicMaterial);
  expect(material.side).toBe(BackSide);
  // It fades into a fog as what it is drawn round does.
  expect(material.fog).toBe(true);
  expect(`#${material.color.getHexString()}`).toBe("#1d1830");
});

it("draws a line round every one of the things that stand in the world: their hull, where they stand, seen when they are", () => {
  const shape = new BoxGeometry(1, 1, 1);
  const things = new InstancedMesh(shape, new MeshLambertMaterial(), 3);
  for (let i = 0; i < 3; i++) things.setMatrixAt(i, new Matrix4().makeTranslation(i * 10, 0, 0));
  things.computeBoundingSphere();
  const hull = inked(shape, 0.1);
  const material = inkMaterial("#000000");
  const line = inkedInstances(things, hull, material);
  expect([line.name, line.count, line.geometry, line.material]).toEqual([INK, 3, hull, material]);
  // Where the things stand, by the very same list: one moved, its line moved.
  expect(line.instanceMatrix).toBe(things.instanceMatrix);
  expect(line.boundingSphere).toBe(things.boundingSphere);
  expect(line.boundingSphere!.radius).toBeGreaterThan(10);
  // The things' own child: hidden with them. It stands where they do and is not moved by itself; it casts no shadow of its own.
  expect(line.parent).toBe(things);
  expect([line.matrixAutoUpdate, line.castShadow, line.visible]).toEqual([false, false, true]);
});

it("draws a line round a figure: a hull to each of its meshes, one a shape, and takes them off again", () => {
  const wheel = new BoxGeometry(1, 1, 1);
  const frame = new BoxGeometry(2, 1, 1);
  const paint = new MeshLambertMaterial();
  const figure = new Group();
  const front = new Mesh(wheel, paint);
  const rear = new Mesh(wheel, paint);
  const bike = new Mesh(frame, paint);
  // A part of a part, and a part that is no mesh.
  const inner = new Group();
  inner.add(rear);
  bike.add(inner);
  figure.add(front, bike);
  const off = inkFigure(figure, 0.02, "#1d1830");
  const lineOf = (part: Mesh) => part.children.filter((c) => c.name === INK) as Mesh[];
  const material = lineOf(front)[0].material as MeshBasicMaterial;
  expect([material.side, `#${material.color.getHexString()}`, material.fog]).toEqual([BackSide, "#1d1830", true]);
  // The line is round the figure as a whole: the figure marks where it is drawn, in a bit of the stencil that is
  // its own, wherever it is seen; its lines are drawn after it, where it is not, and mark nothing.
  expect([paint.stencilWrite, paint.stencilWriteMask, paint.stencilFunc, paint.stencilRef, paint.stencilZPass]).toEqual([true, FIGURE_BIT, AlwaysStencilFunc, FIGURE_BIT, ReplaceStencilOp]);
  expect([material.stencilWrite, material.stencilWriteMask, material.stencilFunc, material.stencilRef, material.stencilFuncMask]).toEqual([true, 0, NotEqualStencilFunc, FIGURE_BIT, FIGURE_BIT]);
  expect(FIGURE_BIT).toBe(0x80);
  for (const part of [front, rear, bike]) {
    expect(lineOf(part).length).toBe(1);
    expect(lineOf(part)[0].material).toBe(material);
    expect(lineOf(part)[0].renderOrder).toBeGreaterThan(part.renderOrder + 1);
    // The part's own child: it moves as the part moves. It casts no shadow of its own.
    expect(lineOf(part)[0].parent).toBe(part);
    expect(lineOf(part)[0].castShadow).toBe(false);
  }
  // A line has no line of its own, and what is no mesh has none.
  expect(lineOf(lineOf(front)[0]).length).toBe(0);
  expect(inner.children).toEqual([rear]);
  // One hull a shape: the two wheels share theirs. It is the shape, the line's width fatter.
  expect(lineOf(front)[0].geometry).toBe(lineOf(rear)[0].geometry);
  expect(lineOf(bike)[0].geometry).not.toBe(lineOf(front)[0].geometry);
  const hull = lineOf(bike)[0].geometry;
  hull.computeBoundingBox();
  expect(hull.boundingBox!.max.x).toBeCloseTo(1 + 0.02 / Math.sqrt(3), 5);

  // A part said to be plain has no line, and marks where it is drawn as the others do: their lines go round it too.
  const tyre = new Mesh(wheel, new MeshLambertMaterial());
  tyre.name = "tyre";
  const cart = new Group();
  const box = new Mesh(frame, new MeshLambertMaterial());
  cart.add(tyre, box);
  const offCart = inkFigure(cart, 0.02, "#000000", (part) => part.name === "tyre");
  expect([lineOf(tyre).length, lineOf(box).length]).toEqual([0, 1]);
  expect([(tyre.material as MeshLambertMaterial).stencilWrite, (box.material as MeshLambertMaterial).stencilWrite]).toEqual([true, true]);
  expect((tyre.material as MeshLambertMaterial).stencilRef).toBe(FIGURE_BIT);
  offCart();
  expect([(tyre.material as MeshLambertMaterial).stencilWrite, (box.material as MeshLambertMaterial).stencilWrite]).toEqual([false, false]);

  // Asked again, the figure's meshes have a second line each, and the lines none: a line is no part of the figure.
  const again = inkFigure(figure, 0.02, "#000000");
  for (const part of [front, rear, bike]) {
    expect(lineOf(part).length).toBe(2);
    for (const line of lineOf(part)) expect(lineOf(line).length).toBe(0);
  }
  again();
  for (const part of [front, rear, bike]) expect(lineOf(part).length).toBe(1);

  const freed = vi.fn();
  hull.addEventListener("dispose", freed);
  material.addEventListener("dispose", freed);
  lineOf(front)[0].geometry.addEventListener("dispose", freed);
  const shapes = vi.fn();
  paint.addEventListener("dispose", shapes);
  wheel.addEventListener("dispose", shapes);
  frame.addEventListener("dispose", shapes);
  off();
  for (const part of [front, rear, bike]) expect(lineOf(part).length).toBe(0);
  expect(bike.children).toEqual([inner]);
  // The hulls are let go of, each once, and the lines' material; the figure's own shapes and material are the figure's.
  expect(freed).toHaveBeenCalledTimes(3);
  expect(shapes).not.toHaveBeenCalled();
  expect(paint.stencilWrite).toBe(false);
  // A figure's line is a third of a style's.
  expect(FIGURE_LINE).toBeCloseTo(1 / 3, 9);
});

it("draws the line of a part on a skeleton on the part's own bones: it bends as the part does (#562)", () => {
  // A box whose every corner follows the second of two bones.
  const shape = new BoxGeometry(1, 1, 1);
  const corners = shape.getAttribute("position").count;
  shape.setAttribute("skinIndex", new BufferAttribute(new Uint16Array(corners * 4).map((_, i) => (i % 4 === 0 ? 1 : 0)), 4));
  shape.setAttribute("skinWeight", new BufferAttribute(new Float32Array(corners * 4).map((_, i) => (i % 4 === 0 ? 1 : 0)), 4));
  const root = new Bone();
  const limb = new Bone();
  root.add(limb);
  const figure = new Group();
  figure.add(root);
  const part = new SkinnedMesh(shape, new MeshLambertMaterial());
  part.frustumCulled = false;
  figure.add(part);
  figure.updateMatrixWorld(true);
  part.bind(new Skeleton([root, limb]));
  const plain = new Mesh(new BoxGeometry(1, 1, 1), part.material);
  figure.add(plain);
  // The line is drawn round a part whose bones are not at rest: bound as the part was, not as the bones are now.
  limb.position.set(0, 0.7, 0);
  figure.updateMatrixWorld(true);
  const off = inkFigure(figure, 0.03, "#000000");
  const line = part.children.find((c) => c.name === INK) as SkinnedMesh;
  expect(line).toBeInstanceOf(SkinnedMesh);
  // The part's bones, bound as the part is; and seen whenever the part is.
  expect(line.skeleton).toBe(part.skeleton);
  expect(line.bindMatrix.equals(part.bindMatrix)).toBe(true);
  expect(line.frustumCulled).toBe(false);
  // Its corners follow the bones the part's do, in numbers of its own: either shape may be let go of.
  for (const what of ["skinIndex", "skinWeight"]) {
    expect(line.geometry.getAttribute(what)).not.toBe(shape.getAttribute(what));
    expect(line.geometry.getAttribute(what).array).toEqual(shape.getAttribute(what).array);
  }
  // A part on no skeleton has a line that is a shape and no more.
  const other = plain.children.find((c) => c.name === INK) as Mesh;
  expect(other).not.toBeInstanceOf(SkinnedMesh);
  expect(other.geometry.getAttribute("skinIndex")).toBeUndefined();
  // The bone moves, and the line's corner with the part's: the line's width further out.
  limb.position.set(0, 2, 0);
  figure.updateMatrixWorld(true);
  const of = part.getVertexPosition(0, new Vector3());
  const lined = line.getVertexPosition(0, new Vector3());
  expect(of.y).toBeCloseTo(shape.getAttribute("position").getY(0) + 2, 6);
  expect(lined.distanceTo(of)).toBeCloseTo(0.03, 6);
  off();
  expect(part.children.length).toBe(0);
});
