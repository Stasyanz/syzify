// @vitest-environment happy-dom
import { BufferGeometry } from "three";
import { inked } from "./ink";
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
  expect(models.houses.length).toBe(8);
  for (const model of [...models.conifer, ...models.broadleaf, ...models.houses]) {
    // The far one is another shape, and a plainer one.
    expect(model.far).not.toBe(model.near);
    expect(model.far.getAttribute("position").count).toBeLessThan(model.near.getAttribute("position").count);
    for (const shape of [model.near, model.far]) {
      expect(shape.getAttribute("normal").count).toBe(shape.getAttribute("position").count);
      expect(shape.getAttribute("color").itemSize).toBe(3);
      expect(shape.getAttribute("color").count).toBe(shape.getAttribute("position").count);
      expect(Object.keys(shape.attributes).sort()).toEqual(["color", "glow", "leaf", "normal", "position"]);
      // Nothing of the natural style glows.
      expect(Array.from(shape.getAttribute("glow").array).every((g) => g === 0)).toBe(true);
      expect(shape.getAttribute("leaf").count).toBe(shape.getAttribute("position").count);
      // It stands on the ground at its origin, a metre a unit: no higher than a block of five floors.
      shape.computeBoundingBox();
      expect(shape.boundingBox!.max.y).toBeGreaterThan(4);
      expect(shape.boundingBox!.max.y).toBeLessThan(17);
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
  expect(models.houses.map((h) => Math.round(h.length * 10) / 10)).toEqual([9, 10.5, 15, 12, 17, 14, 18, 22]);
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
  // And which glow (#440): by the fourth part under 0.4. What glows is tinted as a leaf is.
  const glows = (shape: { getAttribute: (name: string) => { array: ArrayLike<number> } }) => Array.from(shape.getAttribute("glow").array);
  expect([glows(read.conifer[0].near), glows(read.broadleaf[0].near), glows(read.broadleaf[1].near)]).toEqual([[0, 0, 0], [0, 0, 0], [0, 0, 1]]);
  const neon = await readModels(glb([{ name: "sign", position: TRIANGLE, color: [1, 1, 1, 0.25, 1, 1, 1, 0.39, 1, 1, 1, 0.4] }]), { file: "t.glb", conifer: ["sign"], broadleaf: [], houses: [] });
  expect([glows(neon.conifer[0].near), leaves(neon.conifer[0].near)]).toEqual([[1, 1, 0], [1, 1, 1]]);
  // A colour of three parts has no fourth to read: the next corner's first part is not it.
  const three = await readModels(glb([{ name: "ash", position: TRIANGLE, color3: [0.9, 0.9, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9, 0.9] }]), { file: "t.glb", conifer: [], broadleaf: ["ash"], houses: [] });
  expect(leaves(three.broadleaf[0].near)).toEqual([0, 0, 0]);
  expect(Array.from(three.broadleaf[0].near.getAttribute("glow").array)).toEqual([0, 0, 0]);
  expect([...three.broadleaf[0].near.getAttribute("color").array].map((c) => Math.round(c * 10) / 10)).toEqual([0.9, 0.9, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9, 0.9]);
});

it("reads every region's houses as built: other houses in every region, and a town's blocks in all (#437)", async () => {
  const names = NATURAL.models!;
  const bytes = await builtModels(names.file);
  const regions = names.regions!;
  expect(regions.map((r) => r.name)).toEqual(["alpine", "mediterranean", "nordic"]);
  const blocks = ["block_three", "block_four", "block_five"];
  const own = new Set<string>();
  expect(names.town).toEqual({ from: 9, houses: blocks });
  for (const region of [{ name: "anywhere", houses: names.houses }, ...regions]) {
    for (const name of region.houses) {
      expect(blocks).not.toContain(name);
      // No house is in two regions.
      expect([name, own.has(name)]).toEqual([name, false]);
      own.add(name);
    }
    expect(region.houses.length).toBeGreaterThanOrEqual(4);
    const models = await readModels(bytes, { ...names, conifer: [], broadleaf: [], houses: region.houses });
    // The town's blocks after the region's own, and they alone for no building lower than the style says.
    expect(models.houses.length).toBe(region.houses.length + 3);
    expect(models.houses.map((h) => h.from)).toEqual([...region.houses.map(() => undefined), 9, 9, 9]);
    for (const house of models.houses) {
      expect(house.far).not.toBe(house.near);
      expect(house.far.getAttribute("position").count).toBeLessThan(house.near.getAttribute("position").count);
      // Stood as every house is: a plinth 1.5 m into the ground, the long side along x, no leaf on it.
      expect(house.plinth).toBeCloseTo(1.5, 3);
      expect(house.length).toBeGreaterThan(house.width);
      const leaf = house.near.getAttribute("leaf");
      for (let i = 0; i < leaf.count; i++) expect(leaf.getX(i)).toBe(0);
      house.near.computeBoundingBox();
      house.far.computeBoundingBox();
      // The far one is as long, as wide and as high but for what reaches past the walls: eaves, a balcony, a chimney.
      expect(Math.abs(house.near.boundingBox!.max.x - house.far.boundingBox!.max.x)).toBeLessThan(1);
      expect(house.near.boundingBox!.max.y - house.far.boundingBox!.max.y).toBeLessThan(0.7);
      expect(house.near.boundingBox!.max.y).toBeGreaterThanOrEqual(house.far.boundingBox!.max.y - 1e-3);
    }
  }
  // A block is higher than any house of the country: floors over shops, 3.4 m to 17.4 m up.
  const town = await readModels(bytes, { ...names, conifer: [], broadleaf: [], houses: blocks, town: undefined });
  expect(town.houses.map((h) => h.from)).toEqual([undefined, undefined, undefined]);
  expect(town.houses.map((h) => Math.round(h.height * 10) / 10)).toEqual([9.6, 12.5, 16.6]);
  // A flat roof is flat: the block's far shape has no corner over its parapet. A hipped one has a ridge shorter than the house.
  const flat = town.houses[0].far.getAttribute("position");
  const tops = new Set<number>();
  for (let i = 0; i < flat.count; i++) if (flat.getY(i) > 9) tops.add(Math.round(flat.getY(i) * 100) / 100);
  expect([...tops].sort()).toEqual([9.3, 9.6]);
  const hip = town.houses[2].far.getAttribute("position");
  let ridge = 0;
  for (let i = 0; i < hip.count; i++) if (hip.getY(i) > 16.5) ridge = Math.max(ridge, Math.abs(hip.getX(i)));
  expect(ridge).toBeCloseTo(11 - 6.5, 3);
});

/** A shape's triangles: each one's corners, the way it faces and its middle. */
function faces(shape: BufferGeometry): { n: number[]; c: number[]; wide: number; color: number[] }[] {
  const p = shape.getAttribute("position");
  const colors = shape.getAttribute("color");
  const at = (k: number) => (shape.index ? shape.index.getX(k) : k);
  const out = [];
  for (let k = 0; k < (shape.index ? shape.index.count : p.count); k += 3) {
    const [a, b, c] = [at(k), at(k + 1), at(k + 2)].map((i) => [p.getX(i), p.getY(i), p.getZ(i)]);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const long = Math.hypot(n[0], n[1], n[2]);
    out.push({ n: n.map((x) => x / long), wide: Math.max(a[0], b[0], c[0]) - Math.min(a[0], b[0], c[0]), c: [0, 1, 2].map((d) => (a[d] + b[d] + c[d]) / 3), color: [colors.getX(at(k)), colors.getY(at(k)), colors.getZ(at(k))] });
  }
  return out;
}

/** How many of a shape's triangles face down, or the house's own middle: seen from outside, they are not there. */
const unseen = (shape: BufferGeometry) => faces(shape).filter((f) => f.n[1] < -0.01 || f.n[0] * f.c[0] + f.n[2] * f.c[2] < -0.01).length;

it("builds every house the way it is seen: its roof's kind and pitch, what is on its walls, and every face outward (#437)", async () => {
  const names = NATURAL.models!;
  const bytes = await builtModels(names.file);
  const read = (houses: string[]) => readModels(bytes, { ...names, conifer: [], broadleaf: [], houses, town: undefined });
  // What each is: its height (the roof's kind and pitch are in it), and how many triangles near and far (what is on its walls).
  const built: Record<string, [high: number[], near: number[], far: number[], unseenNear: number[]]> = {
    own: [[6, 9.1, 5.7, 11.8, 6.4], [74, 102, 90, 154, 52], [24, 24, 24, 24, 24], [8, 8, 8, 8, 4]],
    alpine: [[8.2, 5.1, 11.4, 6.2, 5.1], [172, 90, 272, 52, 122], [32, 24, 32, 24, 24], [14, 8, 14, 4, 8]],
    mediterranean: [[7.6, 4.4, 7.9, 6.7, 10.6, 4.5, 4.6], [126, 106, 180, 128, 178, 74, 138], [24, 24, 24, 20, 24, 24, 24], [2, 8, 8, 8, 2, 2, 8]],
    nordic: [[6.6, 9.9, 9.7, 6.2, 7.3], [74, 102, 118, 90, 52], [24, 24, 24, 24, 24], [8, 8, 8, 8, 4]],
    town: [[9.6, 12.5, 16.6], [136, 236, 326], [20, 20, 24], [8, 8, 2]],
  };
  const sets: Record<string, string[]> = { own: names.houses, town: names.town!.houses };
  for (const region of names.regions!) sets[region.name] = region.houses;
  const count = (shape: BufferGeometry) => shape.index!.count / 3;
  const hiddenNear: Record<string, number[]> = {};
  for (const [name, [high, near, far]] of Object.entries(built)) {
    const models = (await read(sets[name])).houses;
    expect([name, models.map((h) => Math.round(h.height * 10) / 10)]).toEqual([name, high]);
    expect([name, models.map((h) => count(h.near))]).toEqual([name, near]);
    expect([name, models.map((h) => count(h.far))]).toEqual([name, far]);
    // From afar a house is its walls and its roof: no face of it looks down or inward.
    expect([name, models.map((h) => unseen(h.far))]).toEqual([name, models.map(() => 0)]);
    // Near, only what is meant to: under the eaves and a balcony, a chimney's and a parapet's inner sides.
    hiddenNear[name] = models.map((h) => unseen(h.near));
  }
  expect(hiddenNear).toEqual(Object.fromEntries(Object.entries(built).map(([name, of]) => [name, of[3]])));
  const [chalet] = (await read(["alpine_chalet"])).houses;
  const [casa] = (await read(["med_casa"])).houses;
  // Timber over stone: over the ground floor the chalet's walls are larch, its gables too, and stone under.
  const walls = faces(chalet.far).filter((f) => Math.abs(f.n[1]) < 0.01);
  const brown = (f: { color: number[] }) => f.color[0] < 0.5 && f.color[0] > f.color[2] * 2;
  expect(walls.filter((f) => f.c[1] > 3.4).every(brown)).toBe(true);
  expect(walls.filter((f) => f.c[1] > 3.4 && Math.abs(f.n[0]) > 0.99 && f.c[1] > 6.3).length).toBe(2);
  expect(walls.filter((f) => f.c[1] > 0.5 && f.c[1] < 3.4).some(brown)).toBe(false);
  expect(walls.filter((f) => f.c[1] > 0.5 && f.c[1] < 3.4).length).toBe(8);
  // Its balcony is on its front, a metre out; the eaves reach 0.9 m either way.
  for (const shape of [chalet.near, chalet.far]) shape.computeBoundingBox();
  expect(chalet.near.boundingBox!.max.z - chalet.far.boundingBox!.max.z).toBeCloseTo(1, 3);
  expect(chalet.far.boundingBox!.min.z - chalet.near.boundingBox!.min.z).toBeCloseTo(0.9, 3);
  // A block's ground floor is shops on its front: windows nearly a bay wide, and none such on its back or higher.
  const [block] = (await read(["block_three"])).houses;
  const shops = faces(block.near).filter((f) => Math.abs(f.n[2]) > 0.99 && f.wide > 2 && f.wide < 3 && f.color[2] > f.color[0]);
  expect(shops.length).toBe(6);
  expect(shops.every((f) => f.n[2] > 0 && f.c[1] < 3.4)).toBe(true);
  // A hipped roof's ridge is shorter than the house by the roof's run, but no shorter than four tenths of it.
  const top = faces(casa.far).reduce((y, f) => Math.max(y, f.c[1]), 0);
  const p = casa.far.getAttribute("position");
  let ridge = 0;
  for (let i = 0; i < p.count; i++) if (p.getY(i) > top) ridge = Math.max(ridge, Math.abs(p.getX(i)));
  expect(ridge).toBeCloseTo(5 - 3, 3);
});

it("reads the cartoon style's models as built: trees with leaves to repaint and wood under them, houses of the natural ones' sizes (#440)", async () => {
  const names = STYLES.cartoon.models!;
  const models = await readModels(await builtModels(names.file), names);
  const natural = await readModels(await builtModels(NATURAL.models!.file), { ...NATURAL.models!, regions: undefined });
  expect([models.conifer.length, models.broadleaf.length, models.houses.length]).toEqual([3, 3, 8]);
  const marks = (shape: BufferGeometry, name: string) => new Set(Array.from(shape.getAttribute(name).array));
  for (const model of [...models.conifer, ...models.broadleaf, ...models.houses]) {
    expect(model.far).not.toBe(model.near);
    expect(model.far.getAttribute("position").count).toBeLessThan(model.near.getAttribute("position").count);
    // Nothing of it glows.
    for (const shape of [model.near, model.far]) expect(marks(shape, "glow")).toEqual(new Set([0]));
  }
  // A tree is leaves and wood, near and far: a season repaints the one and leaves the other.
  for (const tree of [...models.conifer, ...models.broadleaf]) for (const shape of [tree.near, tree.far]) expect(marks(shape, "leaf")).toEqual(new Set([0, 1]));
  for (const house of models.houses) expect(marks(house.near, "leaf")).toEqual(new Set([0]));
  // A house is the natural one it stands for: as long, as wide, its plinth as deep, a block from as high.
  const size = (h: { length: number; width: number; plinth: number; from?: number }) => [h.length, h.width, h.plinth, h.from].map((n) => (n === undefined ? n : Math.round(n * 100) / 100));
  expect(models.houses.map(size)).toEqual(natural.houses.map(size));
  // And a tree about as tall as the natural one.
  const high = (m: { near: BufferGeometry }) => {
    m.near.computeBoundingBox();
    return m.near.boundingBox!.max.y;
  };
  models.conifer.forEach((fir, i) => expect(Math.abs(high(fir) - high(natural.conifer[i]))).toBeLessThan(1.5));
  models.broadleaf.forEach((tree, i) => expect(Math.abs(high(tree) - high(natural.broadleaf[i]))).toBeLessThan(1.5));
  // A line can be drawn round every one of them (#440): along its top, where it stands against the sky, every
  // corner is pushed out by the line's whole width. A sheet seen from both sides there would push nowhere.
  for (const model of [...models.conifer, ...models.broadleaf, ...models.houses]) {
    const own = model.near.getAttribute("position");
    const fat = inked(model.near, 0.06).getAttribute("position");
    model.near.computeBoundingBox();
    const top = model.near.boundingBox!.max.y;
    let corners = 0;
    for (let i = 0; i < own.count; i++) {
      if (own.getY(i) < top - 0.001) continue;
      corners++;
      expect(Math.hypot(fat.getX(i) - own.getX(i), fat.getY(i) - own.getY(i), fat.getZ(i) - own.getZ(i))).toBeCloseTo(0.06, 5);
    }
    expect(corners).toBeGreaterThan(0);
  }
  // Brighter than the natural ones: a crown's green has more colour in it.
  const greenest = (shape: BufferGeometry) => {
    const color = shape.getAttribute("color");
    let most = 0;
    for (let i = 0; i < color.count; i++) most = Math.max(most, color.getY(i) - Math.min(color.getX(i), color.getZ(i)));
    return most;
  };
  expect(greenest(models.broadleaf[0].near)).toBeGreaterThan(greenest(natural.broadleaf[0].near) * 1.5);
  models.dispose();
  natural.dispose();
});

it("reads the cyberpunk style's models as built: poles and holograms for the trees, blocks of the houses' own sizes, all alight (#440)", async () => {
  const names = STYLES.cyberpunk.models!;
  const models = await readModels(await builtModels(names.file), names);
  const natural = await readModels(await builtModels(NATURAL.models!.file), { ...NATURAL.models!, regions: undefined });
  expect([models.conifer.length, models.broadleaf.length, models.houses.length]).toEqual([3, 3, 8]);
  const glows = (shape: BufferGeometry) => Array.from(shape.getAttribute("glow").array);
  const leaves = (shape: BufferGeometry) => Array.from(shape.getAttribute("leaf").array);
  for (const model of [...models.conifer, ...models.broadleaf, ...models.houses]) {
    expect(model.far).not.toBe(model.near);
    expect(model.far.getAttribute("position").count).toBeLessThan(model.near.getAttribute("position").count);
    for (const shape of [model.near, model.far]) {
      // Some of it glows and some is dark; what glows is tinted as a leaf is, and nothing else is.
      expect(new Set(glows(shape))).toEqual(new Set([0, 1]));
      expect(leaves(shape)).toEqual(glows(shape));
      // What glows is white, for a thing's tint to be its neon's colour; what does not is dark.
      const color = shape.getAttribute("color");
      glows(shape).forEach((glow, i) => {
        const bright = Math.max(color.getX(i), color.getY(i), color.getZ(i));
        if (glow) expect([color.getX(i), color.getY(i)]).toEqual([color.getZ(i), color.getZ(i)]);
        else expect(bright).toBeLessThan(0.12);
      });
      shape.computeBoundingBox();
      expect(shape.boundingBox!.min.y).toBeLessThanOrEqual(0);
    }
  }
  // Every face outward: none is seen from inside the thing.
  for (const house of models.houses) {
    // From afar every face is outward. Near, the only ones that are not are a roof's own: the
    // parapet's inner side and the mast, over the deck 0.3 m under the top; and a sign's side, off the wall.
    expect(unseen(house.far)).toBe(0);
    const inward = faces(house.near).filter((f) => f.n[1] < -0.01 || f.n[0] * f.c[0] + f.n[2] * f.c[2] < -0.01);
    expect(inward.length).toBeGreaterThan(0);
    for (const f of inward) expect(f.c[1] > house.height - 0.3 || Math.abs(f.c[2]) > house.width / 2 - 0.001).toBe(true);
  }
  // A block is the natural house it stands for: as long, as wide, of the same floors, its plinth as deep.
  const size = (h: { length: number; width: number; plinth: number; from?: number }) => [h.length, h.width, h.plinth, h.from].map((n) => (n === undefined ? n : Math.round(n * 100) / 100));
  expect(models.houses.map(size)).toEqual(natural.houses.map(size));
  // A flat roof behind a parapet: 0.9 m over its floors of 2.9 m.
  expect(models.houses.map((h) => Math.round(h.height * 100) / 100)).toEqual([1, 2, 1, 3, 1, 3, 4, 5].map((floors) => Math.round((0.9 + floors * 2.9) * 100) / 100));
  // A tree's stand-in is no taller than the tree: a pole as a conifer, a hologram as a broadleaf.
  const high = (m: { near: BufferGeometry }) => {
    m.near.computeBoundingBox();
    return m.near.boundingBox!.max.y;
  };
  models.conifer.forEach((pole, i) => expect(Math.abs(high(pole) - high(natural.conifer[i]))).toBeLessThan(1.5));
  models.broadleaf.forEach((holo, i) => expect(Math.abs(high(holo) - high(natural.broadleaf[i]))).toBeLessThan(1.5));
  models.dispose();
  natural.dispose();
});

it("reads a grove's palms as built, near and far, with leaves that are theirs the year round (#516)", async () => {
  for (const style of [NATURAL, STYLES.cartoon]) {
    const names = style.models!;
    const palm = names.groves![0].palm;
    const models = await readModels(await builtModels(names.file), names, palm);
    expect(models.palm.length).toBe(3);
    for (const model of models.palm) {
      expect(model.far).not.toBe(model.near);
      expect(model.far.getAttribute("position").count).toBeLessThan(model.near.getAttribute("position").count);
      for (const shape of [model.near, model.far]) {
        // A trunk that is wood and a head that is leaves: more leaf than wood, and both there.
        const leaf = shape.getAttribute("leaf");
        let leaves = 0;
        for (let i = 0; i < leaf.count; i++) leaves += leaf.getX(i);
        expect(leaves).toBeGreaterThan(leaf.count / 2);
        expect(leaves).toBeLessThan(leaf.count);
        // It stands on the ground, 6 m to 11 m tall with its fronds, and no wider than a broadleaf's crown.
        shape.computeBoundingBox();
        const box = shape.boundingBox!;
        expect(box.min.y).toBeCloseTo(0, 3);
        expect(box.max.y).toBeGreaterThan(6);
        expect(box.max.y).toBeLessThan(14);
        expect(Math.max(box.max.x, -box.min.x, box.max.z, -box.min.z)).toBeLessThan(5);
        // Near, every face is turned outward: no two faces run along an edge the same way. A face turned inward does,
        // and the line a style draws round a model, its hull, is pushed the wrong way by it.
        const position = shape.getAttribute("position");
        const corner = (i: number) => {
          const at = shape.index ? shape.index.getX(i) : i;
          return [position.getX(at), position.getY(at), position.getZ(at)].map((v) => Math.round(v * 1e4)).join(",");
        };
        const corners = shape.index ? shape.index.count : position.count;
        const edges = new Map<string, number>();
        for (let i = 0; i < corners; i += 3) {
          for (let k = 0; k < 3; k++) {
            const edge = `${corner(i + k)}>${corner(i + ((k + 1) % 3))}`;
            edges.set(edge, (edges.get(edge) ?? 0) + 1);
          }
        }
        // Far away a frond is a sheet of two sides, and no line is drawn there.
        if (shape === model.near) expect([...edges.values()].filter((n) => n > 1).length).toBe(0);
      }
    }
    // No palms asked for, none read: the style's own trees are what they were.
    const plain = await readModels(await builtModels(names.file), names);
    expect(plain.palm).toEqual([]);
    expect(plain.broadleaf.length).toBe(3);
  }
  // A palm the file has not is said, as any model.
  await expect(readModels(await builtModels(NATURAL.models!.file), NATURAL.models!, ["palm_z"])).rejects.toThrow('no model "palm_z" in natural.glb');
});
