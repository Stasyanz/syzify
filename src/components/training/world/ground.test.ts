import { expect, it } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { HeightField, TILE } from "./dem";
import { frameAt, tileX, tileY, toLat, toLon } from "./geo";
import { BLEND_OUT, Ground, SHOULDER, TREE_CELL, WARP_IN, WARP_OUT, groundColor, treeIn, type Spot } from "./ground";
import { RoadIndex, layRoad, settle } from "./road";

const f = frameAt(45, 7);

/** A field of one tile around the frame's point, every pixel `h(x, z)` of
 * its own place... simply flat `height`, which is all these tests need. */
function flat(zoom: number, height: number): HeightField {
  const field = new HeightField(zoom, f);
  field.set(Math.floor(tileX(7, zoom)), Math.floor(tileY(45, zoom)), new Float32Array(TILE * TILE).fill(height));
  return field;
}

/** A straight road east through the frame's point at `y`, on terrain at `terrain`. */
function world(y: number, terrain: number, far = terrain) {
  const pts: CourseSample[] = [-400, 400].map((x, i) => ({ distance_m: i * 800, lat: toLat(f, 0), lon: toLon(f, x), elevation_m: y, grade_pct: 0 }));
  const road = layRoad(pts, f);
  const near = flat(13, terrain);
  const farField = flat(10, far);
  return { road, ground: new Ground(near, farField, road, new RoadIndex(road)), near, farField };
}

it("takes the terrain from the fine tiles, then the coarse, then the road's mean (#434)", () => {
  const { ground } = world(300, 310, 250);
  expect(ground.terrain(0, 100)).toBeCloseTo(310, 3);
  // 8 km west: off the fine tile, on the coarse one.
  expect(ground.terrain(-8000, 100)).toBeCloseTo(250, 3);
  // 100 km east: no tile at all.
  expect(ground.terrain(100_000, 0)).toBeCloseTo(300, 3);
});

it("moves the land to the road near it, and not at all 140 m away", () => {
  // The terrain stands 20 m above the road: its tiles do not know the road.
  const { ground } = world(300, 320);
  expect(ground.land(0, 0)).toBeCloseTo(300, 3);
  expect(ground.land(0, WARP_IN - 1)).toBeCloseTo(300, 3);
  const mid = ground.land(0, (WARP_IN + WARP_OUT) / 2);
  expect(mid).toBeGreaterThan(305);
  expect(mid).toBeLessThan(315);
  expect(ground.land(0, WARP_OUT + 1)).toBeCloseTo(320, 3);
  // The terrain itself is as its tiles give it.
  expect(ground.terrain(0, 0)).toBeCloseTo(320, 3);
});

/** A road east at `y` on terrain that climbs `rise` a metre to the south. */
function hillside(y: number, rise: number) {
  const pts: CourseSample[] = [-400, 400].map((x, i) => ({ distance_m: i * 800, lat: toLat(f, 0), lon: toLon(f, x), elevation_m: y, grade_pct: 0 }));
  const road = layRoad(pts, f);
  const near = new HeightField(13, f);
  const tx = Math.floor(tileX(7, 13));
  const ty = Math.floor(tileY(45, 13));
  // The row of the tile the frame's point is in, and metres a row.
  const row0 = (tileY(45, 13) - ty) * TILE - 0.5;
  const metres = (40_075_017 * Math.cos(Math.PI / 4)) / 2 ** 13 / TILE;
  near.set(tx, ty, Float32Array.from({ length: TILE * TILE }, (_, i) => y + (Math.floor(i / TILE) - row0) * metres * rise));
  return new Ground(near, flat(10, y), road, new RoadIndex(road));
}

it("cuts the roadbed into a slope: flat to the shoulder, a bank above, a fill below", () => {
  const ground = hillside(300, 0.5);
  // The land at the road is the road's own height.
  expect(ground.land(0, 0)).toBeCloseTo(300, 0);
  expect(ground.height(0, 0)).toBeCloseTo(299.88, 1);
  expect(ground.height(0, SHOULDER - 0.1)).toBeCloseTo(299.88, 1);
  expect(ground.height(0, -(SHOULDER - 0.1))).toBeCloseTo(299.88, 1);
  // Uphill of the road the bank rises to the slope, downhill the fill falls to it.
  expect(ground.height(0, 12)).toBeGreaterThan(300.5);
  expect(ground.height(0, 12)).toBeLessThan(ground.land(0, 12));
  expect(ground.height(0, -12)).toBeLessThan(299.5);
  expect(ground.height(0, -12)).toBeGreaterThan(ground.land(0, -12));
  expect(ground.height(0, BLEND_OUT + 1)).toBeCloseTo(ground.land(0, BLEND_OUT + 1), 3);
});

it("tells a spot's height, slope and distance to the road", () => {
  const ground = hillside(300, 0.5);
  const onBank = ground.spot(0, 15, 1.5);
  expect(onBank.road).toBeCloseTo(15, 1);
  expect(onBank.slope).toBeGreaterThan(0.3);
  // The bank rises away from the road (+z here): the normal leans back to it.
  expect(onBank.gz).toBeLessThan(0);
  const away = ground.spot(0, 200, 4);
  expect(away.road).toBe(BLEND_OUT);
  expect(away.slope).toBeCloseTo(0.5, 1);
});

const spot = (over: Partial<Spot>): Spot => ({ y: 600, slope: 0.1, gx: 0, gz: 0, road: BLEND_OUT, ...over });
const greener = (c: number[]) => c[1] > c[0] && c[1] > c[2];

it("colors the ground by height, slope and the road", () => {
  expect(greener(groundColor(10, 20, spot({})))).toBe(true);
  // Rock where it is steep: grey, not green.
  const rock = groundColor(10, 20, spot({ slope: 1.2 }));
  expect(Math.abs(rock[1] - rock[0])).toBeLessThan(0.05);
  // Snow up high, but not on a wall.
  expect(Math.min(...groundColor(10, 20, spot({ y: 3600 })))).toBeGreaterThan(0.85);
  expect(Math.min(...groundColor(10, 20, spot({ y: 3600, slope: 1.6 })))).toBeLessThan(0.5);
  // Gravel on the verge, sand at the sea's level.
  const verge = groundColor(10, 20, spot({ road: 3.2 }));
  [0.47, 0.42, 0.33].forEach((c, i) => expect(verge[i]).toBeCloseTo(c, 6));
  expect(groundColor(10, 20, spot({ y: 0.2 }))[0]).toBeGreaterThan(0.6);
});

it("plants trees by rule: none by the road, in the sea, or above the tree line", () => {
  const cells = (ground: Ground, z0: number) => {
    const out = [];
    for (let cx = -30; cx < 30; cx++) for (let cz = z0; cz < z0 + 40; cz++) out.push(treeIn(cx, cz, ground));
    return out.filter((t) => t !== null);
  };
  const low = world(600, 600).ground;
  const trees = cells(low, 10);
  expect(trees.length).toBeGreaterThan(50);
  for (const t of trees) {
    // In its own cell, standing on the ground, a little sunk.
    expect(t.y).toBeCloseTo(599.7, 1);
    expect(t.scale).toBeGreaterThanOrEqual(0.7);
    expect(t.scale).toBeLessThan(1.5);
  }
  // The same cell gives the same tree.
  expect(treeIn(3, 12, low)).toEqual(treeIn(3, 12, low));
  // By the road (z within 9 m): none.
  expect(cells(low, 0).filter((t) => Math.abs(t.z) < 9)).toEqual([]);
  // At 600 m few conifers; at 1600 m nearly all.
  const share = (list: typeof trees) => list.filter((t) => t.conifer).length / list.length;
  expect(share(trees)).toBeLessThan(0.4);
  expect(share(cells(world(1600, 1600).ground, 10))).toBeGreaterThan(0.85);
  // Above the tree line and in the sea: nothing.
  expect(cells(world(2300, 2300).ground, 10)).toEqual([]);
  expect(cells(world(1, 1).ground, 10)).toEqual([]);
  // The cell's side is what the planting grid uses.
  expect(Math.floor(trees[0].x / TREE_CELL)).toBeGreaterThanOrEqual(-30);
});

it("plants nothing on a steep slope", () => {
  // A wall: the fine field rises 1 m a metre to the south.
  const { road, farField } = world(600, 600);
  const steep = new HeightField(13, f);
  const tx = Math.floor(tileX(7, 13));
  const ty = Math.floor(tileY(45, 13));
  steep.set(tx, ty, Float32Array.from({ length: TILE * TILE }, (_, i) => 600 + Math.floor(i / TILE) * 14));
  settle(road, () => NaN);
  const ground = new Ground(steep, farField, road, new RoadIndex(road));
  let planted = 0;
  for (let cx = -20; cx < 20; cx++) for (let cz = 8; cz < 40; cz++) if (treeIn(cx, cz, ground)) planted++;
  expect(planted).toBe(0);
});

it("keeps the sea under a road that goes below its level", () => {
  // A road by the shore: the sea is at 0.
  expect(world(4, 4).ground.sea).toBe(0);
  expect(world(600, 600).ground.sea).toBe(0);
  // A polder, 3 m under the sea's level: land all the same, with its grass and its trees.
  const polder = world(-3, -3).ground;
  expect(polder.sea).toBeCloseTo(-15, 5);
  let planted = 0;
  for (let cx = -30; cx < 30; cx++) for (let cz = 10; cz < 50; cz++) if (treeIn(cx, cz, polder)) planted++;
  expect(planted).toBeGreaterThan(50);
  expect(greener(groundColor(10, 20, spot({ y: -3 }), polder.sea))).toBe(true);
  // Counted from the sea at 0 it would be sand.
  expect(greener(groundColor(10, 20, spot({ y: -3 })))).toBe(false);
});

it("keeps the sea by a road along the shore: its bed is no land", () => {
  // A quay at 0.3 m; the terrain around is the sea's bed, 6 m down.
  const { ground } = world(0.3, -6);
  expect(ground.sea).toBeCloseTo(-0.7, 5);
  let planted = 0;
  for (let cx = -30; cx < 30; cx++) for (let cz = 20; cz < 50; cz++) if (treeIn(cx, cz, ground)) planted++;
  expect(planted).toBe(0);
  expect(greener(groundColor(10, 300, spot({ y: -6 }), ground.sea))).toBe(false);
  // Up to 1 m over the sea's level and just under it alike; lower is a polder.
  expect(world(1.1, 1.1).ground.sea).toBe(0);
  expect(world(1, 1).ground.sea).toBeCloseTo(0, 5);
  expect(world(-0.5, -0.5).ground.sea).toBeCloseTo(-1.5, 5);
  expect(world(-0.6, -0.6).ground.sea).toBeCloseTo(-12.6, 5);
});
