// @vitest-environment happy-dom
import { BufferGeometry } from "three";
import { expect, it, vi } from "vitest";
import { builtModels, glb } from "../../../test/glb";
import { readModels } from "./models";
import { NATURAL, STYLES } from "./style";

const TRIANGLE = [0, 0, 0, 1, 0, 0, 0, 0, -1];

it("reads the natural style's models as built: every one it names, in two details (#437)", async () => {
  const names = NATURAL.models!;
  const models = await readModels(await builtModels(names.file), names);
  expect(models.conifer.length).toBe(3);
  expect(models.broadleaf.length).toBe(3);
  expect(models.houses.length).toBe(5);
  for (const model of [...models.conifer, ...models.broadleaf, ...models.houses]) {
    // The far one is another shape, and a plainer one.
    expect(model.far).not.toBe(model.near);
    expect(model.far.getAttribute("position").count).toBeLessThan(model.near.getAttribute("position").count);
    for (const shape of [model.near, model.far]) {
      expect(shape.getAttribute("normal").count).toBe(shape.getAttribute("position").count);
      expect(shape.getAttribute("color").itemSize).toBe(3);
      expect(shape.getAttribute("color").count).toBe(shape.getAttribute("position").count);
      expect(Object.keys(shape.attributes).sort()).toEqual(["color", "leaf", "normal", "position"]);
      expect(shape.getAttribute("leaf").count).toBe(shape.getAttribute("position").count);
      // It stands on the ground at its origin, a metre a unit: no higher than a tall tree.
      shape.computeBoundingBox();
      expect(shape.boundingBox!.max.y).toBeGreaterThan(4);
      expect(shape.boundingBox!.max.y).toBeLessThan(15);
      expect(Math.abs(shape.boundingBox!.min.x + shape.boundingBox!.max.x)).toBeLessThan(1.5);
    }
  }
  // A tree's foot is at the ground; its colours are green and brown, not white.
  const tree = models.conifer[0].near;
  expect(tree.boundingBox!.min.y).toBeCloseTo(0, 3);
  const colors = tree.getAttribute("color");
  let green = 0;
  for (let i = 0; i < colors.count; i++) if (colors.getY(i) > colors.getX(i) && colors.getY(i) > colors.getZ(i)) green++;
  expect(green / colors.count).toBeGreaterThan(0.8);
  // A house as the script draws it: the cottage 9 m by 7 m, its ridge 6.025 m
  // up, its long side along x, a plinth reaching under the ground.
  const cottage = models.houses[0];
  expect(cottage.length).toBeCloseTo(9, 3);
  expect(cottage.width).toBeCloseTo(7, 3);
  expect(cottage.height).toBeCloseTo(6.025, 3);
  expect(cottage.far.boundingBox!.min.y).toBeCloseTo(-1.5, 3);
  expect(models.houses.every((h) => Math.abs(h.plinth - 1.5) < 1e-3)).toBe(true);
  expect(models.houses.map((h) => Math.round(h.length * 10) / 10)).toEqual([9, 10.5, 15, 12, 17]);
  expect(models.houses.every((h) => h.length > h.width)).toBe(true);
});

it("has in every style's file of models every model the style names", async () => {
  for (const style of Object.values(STYLES)) {
    if (!style.models) continue;
    await expect(readModels(await builtModels(style.models.file), style.models)).resolves.toBeTruthy();
  }
});

it("reads a mesh where its node stands, with white for no colour and normals of its own for none", async () => {
  const file = glb([
    { name: "pine", position: TRIANGLE, at: [10, 2, -3] },
    { name: "oak", position: TRIANGLE, normal: [0, 0, 1, 0, 0, 1, 0, 0, 1], color: [0.1, 0.2, 0.3, 1, 0.4, 0.5, 0.6, 1, 0.7, 0.8, 0.9, 1] },
    { name: "hut", position: [-4, -1, -3, 4, 5, -3, 4, -1, 3] },
    { name: "hut_far", position: [-5, -1, -2, 5, 6, -2, 5, -1, 2] },
  ]);
  const models = await readModels(file, { file: "test.glb", conifer: ["pine"], broadleaf: ["oak"], houses: ["hut"] });
  const pine = models.conifer[0];
  // No far one in the file: the near one stands for it.
  expect(pine.far).toBe(pine.near);
  expect([...pine.near.getAttribute("position").array]).toEqual([10, 2, -3, 11, 2, -3, 10, 2, -4]);
  expect([...pine.near.getAttribute("color").array]).toEqual(Array(9).fill(1));
  // The triangle lies flat, wound to face up.
  expect([...pine.near.getAttribute("normal").array].map((n) => Math.round(n))).toEqual([0, 1, 0, 0, 1, 0, 0, 1, 0]);
  const oak = models.broadleaf[0];
  expect([...oak.near.getAttribute("normal").array]).toEqual([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  expect([...oak.near.getAttribute("color").array].map((c) => Math.round(c * 10) / 10)).toEqual([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]);
  // A house's size is its far model's.
  const hut = models.houses[0];
  expect(hut.far).not.toBe(hut.near);
  expect([hut.length, hut.width, hut.height, hut.plinth]).toEqual([10, 4, 6, 1]);

  let freed = 0;
  for (const shape of [pine.near, oak.near, hut.near, hut.far]) shape.addEventListener("dispose", () => freed++);
  models.dispose();
  expect(freed).toBe(4);
});

it("refuses a file that lacks a model the style names, and one that is no file of models", async () => {
  const file = glb([{ name: "pine", position: TRIANGLE }]);
  // What was read of it is let go.
  const freed: BufferGeometry[] = [];
  const dispose = BufferGeometry.prototype.dispose;
  const spy = vi.spyOn(BufferGeometry.prototype, "dispose").mockImplementation(function (this: BufferGeometry) {
    freed.push(this);
    dispose.call(this);
  });
  await expect(readModels(file, { file: "test.glb", conifer: ["pine"], broadleaf: ["oak"], houses: [] })).rejects.toThrow('no model "oak" in test.glb');
  // The pine as the world would draw it: with a colour of three parts a corner.
  expect(freed.filter((g) => g.getAttribute("color")?.itemSize === 3).length).toBe(1);
  spy.mockRestore();

  // Two nodes of one name: the loader names the second anew, and both are read.
  const two = glb([{ name: "pine", position: TRIANGLE }, { name: "pine", position: TRIANGLE, at: [5, 0, 0] }]);
  const both = await readModels(two, { file: "two.glb", conifer: ["pine", "pine_1"], broadleaf: [], houses: [] });
  expect(both.conifer[1].near.getAttribute("position").getX(0)).toBe(5);
  // A house with no plinth under the ground has none; one that floats has none either.
  const floating = await readModels(glb([{ name: "hut", position: [-4, 2, -3, 4, 5, -3, 4, 2, 3] }]), { file: "f.glb", conifer: [], broadleaf: [], houses: ["hut"] });
  expect(floating.houses[0].plinth).toBe(0);
  await expect(readModels(new TextEncoder().encode("not a model at all").buffer as ArrayBuffer, NATURAL.models!)).rejects.toThrow();
});

it("reads which corners of a model are leaves: the build marks them in the colour's fourth part (#438)", async () => {
  const names = NATURAL.models!;
  const models = await readModels(await builtModels(names.file), names);
  const leaves = (shape: { getAttribute: (name: string) => { array: ArrayLike<number> } }) => Array.from(shape.getAttribute("leaf").array);
  for (const tree of [...models.conifer, ...models.broadleaf]) {
    for (const shape of [tree.near, tree.far]) {
      // A tree is leaves and wood, and nothing between.
      const marks = leaves(shape);
      expect(new Set(marks)).toEqual(new Set([0, 1]));
      // More of it is leaves than wood.
      expect(marks.filter((m) => m === 1).length).toBeGreaterThan(marks.length / 2);
    }
  }
  // A leaf is green and wood is not: the marks are on the right faces.
  const oak = models.broadleaf[0].near;
  const color = oak.getAttribute("color");
  leaves(oak).forEach((mark, i) => expect([i, color.getY(i) > color.getX(i)]).toEqual([i, mark === 1]));
  for (const house of models.houses) expect(new Set([...leaves(house.near), ...leaves(house.far)])).toEqual(new Set([0]));
  // By the fourth part under 0.75; a colour of three parts, or none, marks nothing.
  const file = glb([
    { name: "pine", position: TRIANGLE },
    { name: "oak", position: TRIANGLE, color: [0.1, 0.2, 0.3, 0.5, 0.4, 0.5, 0.6, 1, 0.7, 0.8, 0.9, 0.74] },
    { name: "elm", position: TRIANGLE, color: [0.1, 0.2, 0.3, 0.76, 0.4, 0.5, 0.6, 0.75, 0.7, 0.8, 0.9, 0] },
  ]);
  const read = await readModels(file, { file: "t.glb", conifer: ["pine"], broadleaf: ["oak", "elm"], houses: [] });
  expect(leaves(read.conifer[0].near)).toEqual([0, 0, 0]);
  expect(leaves(read.broadleaf[0].near)).toEqual([1, 0, 1]);
  expect(leaves(read.broadleaf[1].near)).toEqual([0, 0, 1]);
  // A colour of three parts has no fourth to read: the next corner's first part is not it.
  const three = await readModels(glb([{ name: "ash", position: TRIANGLE, color3: [0.9, 0.9, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9, 0.9] }]), { file: "t.glb", conifer: [], broadleaf: ["ash"], houses: [] });
  expect(leaves(three.broadleaf[0].near)).toEqual([0, 0, 0]);
  expect([...three.broadleaf[0].near.getAttribute("color").array].map((c) => Math.round(c * 10) / 10)).toEqual([0.9, 0.9, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9, 0.9]);
});
