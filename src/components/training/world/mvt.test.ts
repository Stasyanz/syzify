import { expect, it } from "vitest";
import { bytesField, hole, numberField, square, varint, vectorTile } from "../../../test/vectorTile";
import { readTile, ringArea } from "./mvt";

const all = new Set(["water", "building", "landcover"]);

it("reads the wanted layers' features: their kind, their tags, their rings in the tile's square (#436)", () => {
  const tile = vectorTile([
    { name: "water", extent: 4096, features: [{ type: 3, tags: { class: "lake", id: 7 }, rings: [square(0.25, 0.25, 0.75, 0.5)] }] },
    { name: "transportation", features: [{ type: 2, tags: { class: "path" }, rings: [[0, 0, 1, 1]] }] },
    {
      name: "building",
      extent: 8192,
      features: [
        { type: 3, tags: { render_height: 9.5, hide_3d: false }, rings: [square(0.5, 0.5, 0.625, 0.625), hole(0.53125, 0.53125, 0.59375, 0.59375), square(0.75, 0.75, 0.875, 0.875)] },
        { type: 1, tags: {}, rings: [[0.5, 0.5]] },
      ],
    },
  ]);
  const got = readTile(tile, all);
  expect([...got.keys()]).toEqual(["water", "building"]);
  const lake = got.get("water")![0];
  expect(lake.type).toBe(3);
  expect(lake.tags).toEqual({ class: "lake", id: 7 });
  expect(lake.rings).toEqual([[0.25, 0.25, 0.75, 0.25, 0.75, 0.5, 0.25, 0.5]]);
  const [house, point] = got.get("building")!;
  expect(house.tags).toEqual({ render_height: 9.5, hide_3d: false });
  expect(house.rings.length).toBe(3);
  expect(house.rings[2]).toEqual([0.75, 0.75, 0.875, 0.75, 0.875, 0.875, 0.75, 0.875]);
  // An outside runs one way, a hole the other.
  expect(ringArea(house.rings[0])).toBeCloseTo(2 * 0.125 * 0.125, 9);
  expect(ringArea(house.rings[1])).toBeCloseTo(-2 * 0.0625 * 0.0625, 9);
  expect(point.type).toBe(1);
  expect(point.rings).toEqual([[0.5, 0.5]]);
});

it("reads every kind of value a tag may have, and points beyond the tile's edge", () => {
  const tags = { text: "wood", whole: 12, real: 2.5, single: { float: 0.5 }, signed: { sint: -3 }, plus: { sint: 4 }, unsigned: { uint: 300 }, yes: true, no: false, big: 5_000_000_000 };
  const tile = vectorTile([{ name: "landcover", features: [{ type: 3, tags, rings: [square(-0.015625, -0.015625, 1.015625, 0.5)] }] }]);
  const feature = readTile(tile, all).get("landcover")![0];
  expect(feature.tags).toEqual({ text: "wood", whole: 12, real: 2.5, single: 0.5, signed: -3, plus: 4, unsigned: 300, yes: true, no: false, big: 5_000_000_000 });
  expect(feature.rings[0].slice(0, 4)).toEqual([-0.015625, -0.015625, 1.015625, -0.015625]);
});

it("takes the keys and the values wherever they stand, and 4096 for a square whose size is not told", () => {
  for (const tablesFirst of [true, false]) {
    const tile = vectorTile([{ name: "water", tablesFirst, features: [{ type: 3, tags: { class: "river" }, rings: [square(0, 0, 0.5, 0.5)] }] }]);
    const feature = readTile(tile, all).get("water")![0];
    expect(feature.tags).toEqual({ class: "river" });
    expect(feature.rings[0][2]).toBe(2048 / 4096);
  }
});

it("gathers a layer that comes twice, and steps over what it does not know", () => {
  const one = vectorTile([{ name: "water", features: [{ type: 3, tags: { class: "lake" }, rings: [square(0, 0, 0.5, 0.5)] }] }]);
  // Before the layers: a number, 8 bytes, 4 bytes and a text the format does not have.
  // (Their bytes would be fields of no kind, were they not stepped over whole.)
  const unknown = [...numberField(9, 5), ...varint(10 * 8 + 1), 3, 3, 3, 3, 3, 3, 3, 3, ...bytesField(12, [3, 3]), ...varint(11 * 8 + 5), 3, 3, 3, 3];
  const got = readTile(new Uint8Array([...unknown, ...one, ...one]), all);
  expect(got.get("water")!.length).toBe(2);
  // A layer with no name is no layer that is wanted.
  expect(readTile(new Uint8Array(bytesField(3, numberField(15, 2))), all).size).toBe(0);
});

it("reads a feature with fields of its own it does not know, tags that name nothing, and no shape", () => {
  // The feature: an id, tags (key 0 → value 0; key 5 → value 9, neither there; key 1 → value 9, the value not there; one left over), its kind, no shape.
  const feature = [...numberField(1, 77), ...bytesField(2, [0, 0, 5, 9, 1, 9, 1]), ...numberField(3, 3)];
  const value = [...bytesField(1, [...new TextEncoder().encode("lake")]), ...numberField(20, 1)];
  const layer = [...bytesField(1, [...new TextEncoder().encode("water")]), ...bytesField(2, feature), ...bytesField(3, [...new TextEncoder().encode("class")]), ...bytesField(3, [...new TextEncoder().encode("kind")]), ...bytesField(4, value)];
  const got = readTile(new Uint8Array(bytesField(3, layer)), all).get("water")!;
  expect(got).toEqual([{ type: 3, tags: { class: "lake" }, rings: [] }]);
  // A key whose value is not there is no tag, not a tag of nothing.
  expect(Object.keys(got[0].tags)).toEqual(["class"]);
});

it("starts a ring at a line that has no move before it, and lets a close be", () => {
  // Lines to (1, 1) and (2, 1) of a square of 4, a close, then a move to (3, 3).
  const shape = [...varint(2 * 8 + 2), 2, 2, 2, 0, ...varint(1 * 8 + 7), ...varint(1 * 8 + 1), 2, 4];
  const layer = [...bytesField(1, [...new TextEncoder().encode("water")]), ...bytesField(2, [...numberField(3, 2), ...bytesField(4, shape)]), ...numberField(5, 4)];
  const got = readTile(new Uint8Array(bytesField(3, layer)), all).get("water")![0];
  expect(got.rings).toEqual([[0.25, 0.25, 0.5, 0.25], [0.75, 0.75]]);
});

it("refuses what is no tile: cut short, a field of no kind, a pen command of no kind", () => {
  const tile = vectorTile([{ name: "water", features: [{ type: 3, tags: { class: "lake" }, rings: [square(0, 0, 0.5, 0.5)] }] }]);
  expect(() => readTile(tile.subarray(0, tile.length - 3), all)).toThrow("a tile cut short");
  // A number that never ends.
  expect(() => readTile(new Uint8Array([0x80, 0x80]), all)).toThrow("a tile cut short");
  // Wire kinds 3 and 4 (groups) are not in the format.
  expect(() => readTile(new Uint8Array([9 * 8 + 3]), all)).toThrow("a tile with a field of kind 3");
  const shape = [...varint(1 * 8 + 5), 2, 2];
  const layer = [...bytesField(1, [...new TextEncoder().encode("water")]), ...bytesField(2, bytesField(4, shape))];
  expect(() => readTile(new Uint8Array(bytesField(3, layer)), all)).toThrow("a tile with a pen command 5");
  // Not a tile at all, and nothing at all.
  expect(() => readTile(new TextEncoder().encode("<html>no such tile</html>"), all)).toThrow();
  expect(readTile(new Uint8Array(), all).size).toBe(0);
});

it("refuses a tile whose square has no size, or one no tile has", () => {
  const of = (extent: number) => vectorTile([{ name: "water", extent, features: [{ type: 3, tags: { class: "lake" }, rings: [square(0, 0, 0.5, 0.5)] }] }]);
  expect(() => readTile(of(0), all)).toThrow("a tile with a square of 0");
  expect(() => readTile(of(65537), all)).toThrow("a tile with a square of 65537");
  expect(readTile(of(1), all).get("water")!.length).toBe(1);
  expect(readTile(of(65536), all).get("water")!.length).toBe(1);
  // A layer that is not wanted is not looked at, whatever its square.
  expect(readTile(vectorTile([{ name: "other", extent: 0, features: [] }]), all).size).toBe(0);
});
