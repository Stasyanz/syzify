import { Vector3, type BufferGeometry } from "three";
import { expect, it } from "vitest";
import { buildingBlocks, outlineArea, triangulate } from "./buildings";
import type { Building } from "./places";

const ring = (...points: number[]) => new Float32Array(points);
/** 10 m by 10 m, counter-clockwise seen from above (z is south). */
const SQUARE = ring(0, 0, 0, 10, 10, 10, 10, 0);
const CLOCKWISE = ring(0, 0, 10, 0, 10, 10, 0, 10);

/** A triangle's corners and its unit normal. */
function faces(g: BufferGeometry) {
  const p = g.getAttribute("position");
  const out = [];
  for (let t = 0; t < g.index!.count; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => new Vector3().fromBufferAttribute(p, g.index!.getX(t + k)));
    const normal = new Vector3().subVectors(b, a).cross(new Vector3().subVectors(c, a));
    out.push({ a, b, c, area: normal.length() / 2, normal: normal.clone().normalize(), middle: new Vector3().add(a).add(b).add(c).divideScalar(3) });
  }
  return out;
}

it("tells which way an outline runs (#436)", () => {
  expect(outlineArea(SQUARE)).toBe(-200);
  expect(outlineArea(CLOCKWISE)).toBe(200);
});

it("fills an outline with triangles that face up: a square, an L, a triangle", () => {
  const filled = (r: Float32Array) => {
    const tris = triangulate(r);
    let area = 0;
    for (let t = 0; t < tris.length; t += 3) {
      const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
      const cross = (r[b * 2] - r[a * 2]) * (r[c * 2 + 1] - r[a * 2 + 1]) - (r[b * 2 + 1] - r[a * 2 + 1]) * (r[c * 2] - r[a * 2]);
      // Counter-clockwise seen from above, each of them.
      expect(cross).toBeLessThan(0);
      area += -cross / 2;
    }
    return { count: tris.length / 3, area };
  };
  expect(filled(SQUARE)).toEqual({ count: 2, area: 100 });
  expect(filled(ring(0, 0, 0, 10, 10, 0))).toEqual({ count: 1, area: 50 });
  // An L: 20 by 20 less a 10 by 10 corner. No triangle covers the notch.
  const L = ring(0, 0, 0, 20, 20, 20, 20, 10, 10, 10, 10, 0);
  expect(filled(L)).toEqual({ count: 4, area: 300 });
  // A comb with three teeth, concave many times over.
  const comb = ring(0, 0, 0, 30, 50, 30, 50, 0, 40, 0, 40, 20, 30, 20, 30, 0, 20, 0, 20, 20, 10, 20, 10, 0);
  expect(filled(comb)).toEqual({ count: 10, area: 1500 - 2 * 200 });
});

it("closes an outline that crosses itself as it can, with as many triangles as it should have", () => {
  // A bow tie: no corner of it is a clean ear all the way.
  const bow = ring(0, 0, 10, 10, 10, 0, 0, 10);
  const tris = triangulate(bow);
  expect(tris.length).toBe(6);
  expect(Math.max(...tris)).toBe(3);
  // All on one line: nothing to cut, still closed.
  expect(triangulate(ring(0, 0, 5, 0, 10, 0, 15, 0)).length).toBe(6);
});

it("stands a block on its outline: walls that face out, a top that faces up, whichever way the map drew it", () => {
  for (const outline of [SQUARE, CLOCKWISE]) {
    const g = buildingBlocks([{ ring: outline, height: 9 }], () => 100);
    const all = faces(g);
    // Four walls of two triangles, a top of two.
    expect(all.length).toBe(10);
    const walls = all.filter((f) => Math.abs(f.normal.y) < 1e-6);
    const top = all.filter((f) => f.normal.y > 0.99);
    expect(walls.length).toBe(8);
    expect(top.length).toBe(2);
    for (const wall of walls) {
      // Away from the block's middle (5, ·, 5).
      const out = new Vector3(wall.middle.x - 5, 0, wall.middle.z - 5);
      expect(wall.normal.dot(out)).toBeGreaterThan(0);
    }
    expect(top.reduce((sum, f) => sum + f.area, 0)).toBeCloseTo(100, 4);
    expect(top.every((f) => f.a.y === 109)).toBe(true);
    // The normals the shape carries are the faces' own: a wall is lit flat.
    const n = g.getAttribute("normal");
    expect(Math.abs(n.getY(0))).toBeLessThan(1e-6);
    expect(n.getY(g.getAttribute("position").count - 1)).toBeCloseTo(1, 6);
  }
});

it("sets a block's top level over its highest corner and its foot under its lowest", () => {
  // A slope: 1 m up for every metre east.
  const g = buildingBlocks([{ ring: SQUARE, height: 6 }], (x) => 200 + x);
  const p = g.getAttribute("position");
  let low = Infinity;
  let high = -Infinity;
  for (let i = 0; i < p.count; i++) {
    low = Math.min(low, p.getY(i));
    high = Math.max(high, p.getY(i));
  }
  expect(high).toBe(216);
  expect(low).toBe(198.5);
});

it("draws many blocks as one shape: a tiled roof on a house, a grey one on a tall block, walls of a few shades", () => {
  const houses: Building[] = Array.from({ length: 12 }, (_, i) => ({ ring: SQUARE.map((v, k) => v + (k % 2 === 0 ? i * 37 : i * 11)), height: 7 }));
  const tower: Building = { ring: SQUARE.map((v) => v + 900), height: 40 };
  const g = buildingBlocks([...houses, tower], () => 0);
  expect(faces(g).length).toBe(13 * 10);
  const color = g.getAttribute("color");
  const rgb = (i: number) => [color.getX(i), color.getY(i), color.getZ(i)].map((c) => c.toFixed(2)).join(" ");
  // A block's corners: 16 of its walls, then 4 of its top.
  const roofOf = (block: number) => rgb(block * 20 + 16);
  expect(roofOf(0)).toBe("0.42 0.20 0.15");
  expect(roofOf(12)).toBe("0.40 0.40 0.42");
  const walls = new Set(houses.map((_, i) => rgb(i * 20 + 1)));
  expect(walls.size).toBeGreaterThan(1);
  expect(walls.size).toBeLessThanOrEqual(4);
  // Darker at the foot than under the eaves.
  expect(color.getX(0)).toBeLessThan(color.getX(1));
  expect(buildingBlocks([], () => 0).index!.count).toBe(0);
});

it("fills an outline with corners on a straight wall and a corner told twice", () => {
  // A 10 m square: a corner in the middle of each side, and one corner twice.
  const ring = new Float32Array([0, 0, 0, 5, 0, 10, 5, 10, 10, 10, 10, 10, 10, 5, 10, 0, 5, 0]);
  const tris = triangulate(ring);
  expect(tris.length).toBe((ring.length / 2 - 2) * 3);
  let area = 0;
  for (let t = 0; t < tris.length; t += 3) {
    const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
    const cross = (ring[b * 2] - ring[a * 2]) * (ring[c * 2 + 1] - ring[a * 2 + 1]) - (ring[b * 2 + 1] - ring[a * 2 + 1]) * (ring[c * 2] - ring[a * 2]);
    // None turned over: nothing of the roof is drawn twice.
    expect(cross).toBeLessThanOrEqual(0);
    area += -cross / 2;
  }
  expect(area).toBe(100);
});

it("colours the blocks as a style says: its walls, its roofs (#437)", () => {
  const look = { walls: [[0, 0, 1]], roofLow: [0, 1, 0], roofHigh: [1, 0, 0], tints: [] } as unknown as Parameters<typeof buildingBlocks>[2];
  const g = buildingBlocks([{ ring: SQUARE, height: 7 }, { ring: SQUARE.map((v) => v + 900), height: 40 }] as Building[], () => 0, look);
  const color = g.getAttribute("color");
  const rgb = (i: number) => [color.getX(i), color.getY(i), color.getZ(i)].map((c) => c.toFixed(2)).join(" ");
  expect(rgb(1)).toBe("0.00 0.00 1.00");
  expect(rgb(16)).toBe("0.00 1.00 0.00");
  expect(rgb(21)).toBe("0.00 0.00 1.00");
  expect(rgb(36)).toBe("1.00 0.00 0.00");
});
