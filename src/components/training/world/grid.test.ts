import { expect, it } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { frameAt, toLat, toLon } from "./geo";
import { CELLS, FINEST, ROOT, leavesIn, rootsAround, type Leaf } from "./grid";
import { RoadIndex, layRoad } from "./road";

const f = frameAt(45, 7);
/** A road east from (100, 300) for 2 km. */
function straight() {
  const pts: CourseSample[] = [100, 2100].map((x, i) => ({ distance_m: i * 2000, lat: toLat(f, 300), lon: toLon(f, x), elevation_m: 500, grade_pct: 0 }));
  const road = layRoad(pts, f);
  return { road, index: new RoadIndex(road) };
}
const REACH = 1500;
const all = () => {
  const { road, index } = straight();
  const leaves: Leaf[] = [];
  for (const root of rootsAround(road, REACH)) leavesIn(root.x, root.z, index, REACH, ROOT, leaves);
  return { road, index, leaves };
};
const holds = (l: Leaf, x: number, z: number) => x >= l.x && x < l.x + l.size && z >= l.z && z < l.z + l.size;

it("covers every place within reach of the road once, with squares of the world's own grid (#434)", () => {
  const { leaves } = all();
  for (const l of leaves) {
    // A power of two of the smallest, on its own size's grid.
    expect(Math.log2(l.size / FINEST) % 1).toBe(0);
    expect(l.size).toBeLessThanOrEqual(ROOT);
    expect(Math.abs(l.x % l.size)).toBe(0);
    expect(Math.abs(l.z % l.size)).toBe(0);
  }
  for (const [x, z] of [[100, 300], [1100, 300], [2100, 300], [1100, 1790], [1100, -1190], [-1390, 300], [3590, 300], [700.5, 9.25]]) {
    expect(leaves.filter((l) => holds(l, x, z)).length).toBe(1);
  }
  // And nothing far beyond it.
  expect(leaves.some((l) => holds(l, 1100, 4000))).toBe(false);
});

it("draws small squares by the road and large ones far from it", () => {
  const { leaves } = all();
  const at = (x: number, z: number) => leaves.find((l) => holds(l, x, z))!;
  // On the road and 60 m beside it: 4 m cells.
  expect(at(1100, 300).size / CELLS).toBe(4);
  expect(at(1100, 360).size / CELLS).toBe(4);
  // No square but the smallest comes within the reach of the road's shaping of the ground.
  for (const l of leaves) {
    if (l.size === FINEST) continue;
    const nearestZ = Math.max(l.z, Math.min(300, l.z + l.size));
    const nearestX = Math.max(l.x, Math.min(Math.max(100, Math.min(2100, l.x)), l.x + l.size));
    expect(Math.hypot(nearestX - Math.max(100, Math.min(2100, nearestX)), nearestZ - 300)).toBeGreaterThan(40);
  }
  expect(at(1100, 700).size).toBeGreaterThanOrEqual(256);
  expect(at(1100, 1700).size).toBeGreaterThanOrEqual(512);
  // Far fewer squares than the smallest alone would take.
  expect(leaves.length).toBeLessThan(1200);
});

it("lists the largest squares from the road's start outward", () => {
  const { road } = straight();
  const roots = rootsAround(road, REACH);
  expect(roots[0]).toEqual({ x: 0, z: 0 });
  const far = (r: { x: number; z: number }) => Math.hypot(r.x + ROOT / 2 - 100, r.z + ROOT / 2 - 300);
  for (let i = 1; i < roots.length; i++) expect(far(roots[i])).toBeGreaterThanOrEqual(far(roots[i - 1]));
  // The road's box and the reach around it: x −1400…3600, z −1200…1800.
  expect(roots.length).toBe(6 * 4);
});
