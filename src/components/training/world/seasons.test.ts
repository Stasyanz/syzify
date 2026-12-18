import { BufferAttribute, BufferGeometry } from "three";
import { expect, it } from "vitest";
import { bared, frosted, mildAt, recoloured, seasonAt } from "./seasons";

const on = (iso: string, lat: number) => seasonAt(new Date(iso), lat);

it("tells the season from the month, the other way round in the south, and none between the tropics (#438)", () => {
  const months = Array.from({ length: 12 }, (_, m) => `2026-${String(m + 1).padStart(2, "0")}-15T12:00:00Z`);
  expect(months.map((m) => on(m, 45))).toEqual(["winter", "winter", "spring", "spring", "spring", "summer", "summer", "summer", "autumn", "autumn", "autumn", "winter"]);
  expect(months.map((m) => on(m, -34))).toEqual(["summer", "summer", "autumn", "autumn", "autumn", "winter", "winter", "winter", "spring", "spring", "spring", "summer"]);
  for (const m of months) expect([on(m, 10), on(m, -23.4), on(m, 0)]).toEqual(["summer", "summer", "summer"]);
  // The tropic itself is the first of the seasons' lands.
  expect([on(months[0], 23.44), on(months[0], -23.44)]).toEqual(["winter", "summer"]);
  // By Greenwich's month: a season does not turn on the machine's hour.
  expect(on("2026-02-28T23:59:59Z", 45)).toBe("winter");
  expect(on("2026-03-01T00:00:00Z", 45)).toBe("spring");
  expect(on("2026-11-30T23:59:59Z", 45)).toBe("autumn");
  expect(on("2026-12-01T00:00:00Z", 45)).toBe("winter");
  // Nor on the machine's zone: an hour and a half either side of the month's turn, whatever the zone.
  expect([on("2026-02-28T22:30:00Z", 45), on("2026-03-01T01:30:00Z", 45)]).toEqual(["winter", "spring"]);
  expect([on("2026-08-31T12:30:00Z", 45), on("2026-09-01T11:30:00Z", 45)]).toEqual(["summer", "autumn"]);
});

it("knows a winter without snow: nearer the equator than 42°", () => {
  expect([41.99, -41.99, 39.6, 28.3, 0].map(mildAt)).toEqual([true, true, true, true, true]);
  expect([42, -42, 46.5, -54, 89].map(mildAt)).toEqual([false, false, false, false, false]);
});

/** A tree of four faces: wood, a dark leaf turned up, a light leaf turned aside, a leaf turned down. */
function tree(indexed = false) {
  const g = new BufferGeometry();
  const faces = [
    { color: [0.2, 0.1, 0.05], leaf: 0, up: 0 },
    { color: [0.1, 0.2, 0.1], leaf: 1, up: 1 },
    { color: [0.3, 0.6, 0.3], leaf: 1, up: 0.15 },
    { color: [0.2, 0.4, 0.2], leaf: 1, up: -1 },
  ];
  const position: number[] = [];
  const normal: number[] = [];
  const color: number[] = [];
  const leaf: number[] = [];
  faces.forEach((face, f) => {
    for (let corner = 0; corner < 3; corner++) {
      position.push(f, corner, f * 10 + corner);
      normal.push(0, face.up, 0);
      color.push(...face.color);
      leaf.push(face.leaf);
    }
  });
  g.setAttribute("position", new BufferAttribute(new Float32Array(position), 3));
  g.setAttribute("normal", new BufferAttribute(new Float32Array(normal), 3));
  g.setAttribute("color", new BufferAttribute(new Float32Array(color), 3));
  g.setAttribute("leaf", new BufferAttribute(new Float32Array(leaf), 1));
  if (indexed) g.setIndex(Array.from({ length: 12 }, (_, i) => i));
  return g;
}
const corner = (g: BufferGeometry, name: string, i: number) => {
  const a = g.getAttribute(name);
  return Array.from({ length: a.itemSize }, (_, k) => Math.round(a.array[i * a.itemSize + k] * 1e4) / 1e4);
};
const BRIGHT = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

it("takes the colour out of a tree's leaves and leaves them their shade, for a tint to colour", () => {
  for (const indexed of [false, true]) {
    const from = tree(indexed);
    const worn = recoloured(from);
    expect(worn).not.toBe(from);
    expect(worn.index).toBeNull();
    expect(worn.getAttribute("position").count).toBe(12);
    // The leaves' brightnesses are as 1, 3 and 2: about their mean they are a half, one and a half, and one.
    expect(corner(worn, "color", 3)).toEqual([0.5, 0.5, 0.5]);
    expect(corner(worn, "color", 6)).toEqual([1.5, 1.5, 1.5]);
    expect(corner(worn, "color", 9)).toEqual([1, 1, 1]);
    // The wood is as it was: the tint is not its own.
    expect(corner(worn, "color", 0)).toEqual([0.2, 0.1, 0.05]);
    // Where it stands and what is a leaf are as they were; the model is not touched.
    expect(corner(worn, "position", 7)).toEqual([2, 1, 21]);
    expect(corner(worn, "leaf", 0).concat(corner(worn, "leaf", 3))).toEqual([0, 1]);
    expect(corner(from, "color", 3)).toEqual([0.1, 0.2, 0.1]);
  }
  // A leaf's brightness is the eye's, most of it the green: two leaves as bright in red and in green are not as bright.
  const two = tree();
  two.getAttribute("color").array.set([0.4, 0, 0, 0.4, 0, 0, 0.4, 0, 0, 0, 0.4, 0, 0, 0.4, 0, 0, 0.4, 0, 0, 0.4, 0, 0, 0.4, 0, 0, 0.4, 0], 9);
  const mean = (BRIGHT([0.4, 0, 0]) + 2 * BRIGHT([0, 0.4, 0])) / 3;
  expect(corner(recoloured(two), "color", 3)[0]).toBeCloseTo(BRIGHT([0.4, 0, 0]) / mean, 3);
  expect(corner(recoloured(two), "color", 6)[0]).toBeCloseTo(BRIGHT([0, 0.4, 0]) / mean, 3);
  // A tree of wood alone is as it was.
  expect(corner(recoloured(bared(tree())), "color", 0)).toEqual([0.2, 0.1, 0.05]);
});

it("bares a tree: its leaves are gone and its wood stands", () => {
  for (const indexed of [false, true]) {
    const near = bared(tree(indexed));
    expect(near.getAttribute("position").count).toBe(3);
    for (const name of ["normal", "color", "leaf"]) expect(near.getAttribute(name).count).toBe(3);
    expect(corner(near, "position", 2)).toEqual([0, 2, 2]);
    expect(corner(near, "color", 1)).toEqual([0.2, 0.1, 0.05]);
    expect(corner(near, "leaf", 0)).toEqual([0]);
  }
});

it("lays snow on a conifer's needles, more of it the more a face is turned up, and none on its wood", () => {
  const snow: [number, number, number] = [0.9, 0.9, 1];
  const worn = frosted(tree(true), snow);
  expect(worn.getAttribute("position").count).toBe(12);
  expect(corner(worn, "color", 0)).toEqual([0.2, 0.1, 0.05]);
  // Turned full up: 0.8 of the way to the snow's colour.
  expect(corner(worn, "color", 3)).toEqual([0.74, 0.76, 0.82]);
  // Turned 0.15 up, halfway between none (−0.1) and full (0.4): 0.4 of the way.
  expect(corner(worn, "color", 6)).toEqual([0.54, 0.72, 0.58]);
  // Turned down: none.
  expect(corner(worn, "color", 9)).toEqual([0.2, 0.4, 0.2]);
});

it("takes a model that says nothing of leaves for one that has none", () => {
  const plain = tree();
  plain.deleteAttribute("leaf");
  expect(bared(plain).getAttribute("position").count).toBe(12);
  expect(corner(frosted(plain, [1, 1, 1]), "color", 3)).toEqual([0.1, 0.2, 0.1]);
  expect(corner(bared(plain), "leaf", 5)).toEqual([0]);
});

it("leaves what glows alight in every season: a light is marked a leaf for its tint, and is none (#440)", () => {
  // The tree, and a fifth face that glows, turned up: marked a leaf as the models' reader marks it.
  const lit = () => {
    const g = tree();
    const more = (name: string, size: number, values: number[]) => {
      const had = g.getAttribute(name).array as Float32Array;
      g.setAttribute(name, new BufferAttribute(new Float32Array([...had, ...values, ...values, ...values]), size));
    };
    more("position", 3, [4, 0, 40]);
    more("normal", 3, [0, 1, 0]);
    more("color", 3, [1, 1, 1]);
    more("leaf", 1, [1]);
    g.setAttribute("glow", new BufferAttribute(new Float32Array([...new Array(12).fill(0), 1, 1, 1]), 1));
    return g;
  };
  // Bare: the leaves go, the wood and the light stand.
  const bare = bared(lit());
  expect(bare.getAttribute("position").count).toBe(6);
  expect(Array.from(bare.getAttribute("glow").array)).toEqual([0, 0, 0, 1, 1, 1]);
  expect(Array.from(bare.getAttribute("leaf").array)).toEqual([0, 0, 0, 1, 1, 1]);
  expect(corner(bare, "color", 3)).toEqual([1, 1, 1]);
  // Recoloured: the light keeps its white, and the leaves' brightness is counted without it — as the tree's with no light.
  const turned = recoloured(lit());
  const plain = recoloured(tree());
  expect(corner(turned, "color", 12)).toEqual([1, 1, 1]);
  for (const i of [0, 3, 6, 9]) expect(corner(turned, "color", i)).toEqual(corner(plain, "color", i));
  expect(Array.from(turned.getAttribute("glow").array)).toEqual([...new Array(12).fill(0), 1, 1, 1]);
  // Frosted: no snow on a light, though it is turned up; snow on the leaf turned up.
  const snowy = frosted(lit(), [0.9, 0.9, 0.95]);
  expect(corner(snowy, "color", 12)).toEqual([1, 1, 1]);
  expect(corner(snowy, "color", 3)).not.toEqual([0.1, 0.2, 0.1]);
  expect(Array.from(snowy.getAttribute("glow").array)).toEqual([...new Array(12).fill(0), 1, 1, 1]);
  // A model that says nothing of what glows: nothing of it does.
  for (const worn of [bared(tree()), recoloured(tree()), frosted(tree(), [1, 1, 1])]) expect(Array.from(worn.getAttribute("glow").array).every((g) => g === 0)).toBe(true);
});
