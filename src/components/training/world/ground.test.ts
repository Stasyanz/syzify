import { expect, it } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { HeightField, TILE } from "./dem";
import { frameAt, tileX, tileY, toLat, toLon } from "./geo";
import { BED_EDGE, BLEND_OUT, Ground, SHOULDER, SNOW, TREE_CELL, WARP_IN, WARP_OUT, groundColor, snowAlong, snowLies, treeIn, type Spot } from "./ground";
import { NATURAL, type GroundPalette } from "./style";
import { Cover, type Places } from "./places";
import { HALF_WIDTH, RoadIndex, layRoad, settle } from "./road";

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
  // Under the asphalt the bed lies 12 cm below it; it comes up over the last 20 cm to the asphalt's edge, and
  // from the edge to the shoulder the ground is level with the road (#520).
  expect(ground.height(0, 0)).toBeCloseTo(299.88, 5);
  expect(BED_EDGE).toBe(0.2);
  for (const side of [-1, 1]) {
    expect(ground.height(0, side * (HALF_WIDTH - BED_EDGE))).toBeCloseTo(299.88, 5);
    expect(ground.height(0, side * (HALF_WIDTH - BED_EDGE / 2))).toBeCloseTo(299.94, 5);
    expect(ground.height(0, side * HALF_WIDTH)).toBeCloseTo(300, 5);
    expect(ground.height(0, side * (HALF_WIDTH + 0.4))).toBeCloseTo(300, 5);
    expect(ground.height(0, side * (SHOULDER - 0.01))).toBeCloseTo(300, 5);
  }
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
  // By a quay no tree stands on the terrain's sea, flat at 0 (#459): the road at -0.5 m has the water 1.5 m down, and the
  // sea at 0 is as high over it as a tree asks. A hand higher it is land, with its trees.
  const woods = (terrain: number) => {
    const { ground } = world(-0.5, terrain);
    let trees = 0;
    for (let cx = -30; cx < 30; cx++) for (let cz = 10; cz < 50; cz++) if (treeIn(cx, cz, ground)) trees++;
    return trees;
  };
  expect(world(-0.5, 0).ground.sea).toBeCloseTo(-1.5, 5);
  expect(woods(0)).toBe(0);
  expect(woods(0.06)).toBeGreaterThan(50);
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

/** Places that are one cover everywhere, with a house where `built` says. */
const placesOf = (cover: Cover, source: "osm" | "terrain" = "osm", built: (x: number, z: number) => boolean = () => false): Places => ({ source, coverAt: () => cover, builtAt: built, mapped: () => source === "osm", buildings: [] });

it("tells a spot's cover once the places are known (#436)", () => {
  const { ground } = world(600, 600);
  expect(ground.cover(0, 100)).toBeUndefined();
  expect(ground.spot(0, 100, 4).cover).toBeUndefined();
  ground.places = placesOf(Cover.Wood);
  expect(ground.cover(0, 100)).toBe(Cover.Wood);
  expect(ground.spot(0, 100, 4).cover).toBe(Cover.Wood);
});

it("tints the ground by what covers it", () => {
  const of = (cover: Cover, over: Partial<Spot> = {}, x = 10) => groundColor(x, 20, spot({ cover, ...over }));
  const plain = groundColor(10, 20, spot({}));
  const sum = (c: number[]) => c[0] + c[1] + c[2];
  // A wood's floor is darker than a meadow, scrub between them.
  expect(sum(of(Cover.Wood))).toBeLessThan(sum(of(Cover.Scrub)));
  expect(sum(of(Cover.Scrub))).toBeLessThan(sum(plain));
  expect(greener(of(Cover.Wood))).toBe(true);
  expect(greener(of(Cover.Park))).toBe(true);
  expect(of(Cover.Park)[1]).toBeGreaterThan(plain[1]);
  expect(greener(of(Cover.Wetland))).toBe(true);
  // Meadow and what is not told of look as the terrain's own grass.
  expect(of(Cover.Meadow)).toEqual(plain);
  expect(of(Cover.None)).toEqual(plain);
  // Rock is grey, ice white, sand yellow, a town's yards greyer than grass.
  expect(Math.abs(of(Cover.Rock)[1] - of(Cover.Rock)[0])).toBeLessThan(0.06);
  expect(Math.min(...of(Cover.Ice))).toBeGreaterThan(0.8);
  expect(of(Cover.Sand)[0]).toBeGreaterThan(of(Cover.Sand)[2] + 0.15);
  expect(of(Cover.Town)[1] - of(Cover.Town)[0]).toBeLessThan(plain[1] - plain[0]);
  // Fields lie in strips of two crops.
  const crops = Array.from({ length: 30 }, (_, i) => of(Cover.Farmland, {}, i * 90 + 5)).map((c) => c[0] > c[1]);
  // One crop is yellow, the other green; some of each in 30 strips.
  expect(crops.filter(Boolean).length).toBeGreaterThan(5);
  expect(crops.filter((yellow) => !yellow).length).toBeGreaterThan(5);
  // Within a strip the crop is one.
  expect(of(Cover.Farmland, {}, 5)[0] > of(Cover.Farmland, {}, 5)[1]).toBe(of(Cover.Farmland, {}, 85)[0] > of(Cover.Farmland, {}, 85)[1]);
});

it("draws water blue away from the road and leaves the road's bank dry", () => {
  const blue = (c: number[]) => c[2] > c[0] && c[2] > c[1];
  expect(blue(groundColor(10, 20, spot({ cover: Cover.Water })))).toBe(true);
  expect(blue(groundColor(10, 20, spot({ cover: Cover.Water, road: 20 })))).toBe(true);
  expect(blue(groundColor(10, 20, spot({ cover: Cover.Water, road: 8 })))).toBe(false);
  expect(groundColor(10, 20, spot({ cover: Cover.Water, road: 2 }))).toEqual(groundColor(10, 20, spot({ road: 2 })));
});

it("plants trees as thick as the cover says: a wood, a park, a field, none in water", () => {
  const share = (cover: Cover) => {
    const { ground } = world(600, 600);
    ground.places = placesOf(cover);
    let planted = 0;
    for (let cx = -30; cx < 30; cx++) for (let cz = 10; cz < 50; cz++) if (treeIn(cx, cz, ground)) planted++;
    return planted / 2400;
  };
  expect(share(Cover.Wood)).toBeGreaterThan(0.8);
  expect(share(Cover.Scrub)).toBeGreaterThan(0.22);
  expect(share(Cover.Scrub)).toBeLessThan(0.38);
  expect(share(Cover.Park)).toBeGreaterThan(0.15);
  expect(share(Cover.Park)).toBeLessThan(0.29);
  expect(share(Cover.Town)).toBeGreaterThan(0.06);
  expect(share(Cover.Wetland)).toBeGreaterThan(0.06);
  expect(share(Cover.None)).toBeLessThan(0.09);
  expect(share(Cover.Meadow)).toBeLessThan(0.06);
  expect(share(Cover.Farmland)).toBeLessThan(0.03);
  for (const bare of [Cover.Water, Cover.Rock, Cover.Sand, Cover.Ice]) expect(share(bare)).toBe(0);
});

it("plants no tree in a building nor against its wall", () => {
  const { ground } = world(600, 600);
  // A hall from x = 0 east, 200 m to 400 m south of the road.
  const hall = (x: number, z: number) => x >= 0 && x < 300 && z >= 200 && z < 400;
  ground.places = placesOf(Cover.Wood, "osm", hall);
  const trees = [];
  for (let cx = -30; cx < 30; cx++) for (let cz = 10; cz < 50; cz++) trees.push(treeIn(cx, cz, ground));
  const planted = trees.filter((t) => t !== null);
  expect(planted.length).toBeGreaterThan(1000);
  expect(planted.some((t) => hall(t.x, t.z))).toBe(false);
  // Nor within 5 m of its walls.
  expect(planted.some((t) => t.x >= 0 && t.x < 300 && t.z >= 195 && t.z < 405)).toBe(false);
  expect(planted.some((t) => t.x >= -5 && t.x < 305 && t.z >= 200 && t.z < 400)).toBe(false);
  expect(planted.some((t) => t.x < -6 && t.x > -30)).toBe(true);
});

it("trusts the map's woods above the tree line, and keeps the line where the terrain alone tells", () => {
  const count = (source: "osm" | "terrain") => {
    const { ground } = world(2300, 2300);
    ground.places = placesOf(Cover.Wood, source);
    let planted = 0;
    for (let cx = -30; cx < 30; cx++) for (let cz = 10; cz < 50; cz++) if (treeIn(cx, cz, ground)) planted++;
    return planted;
  };
  expect(count("osm")).toBeGreaterThan(1500);
  expect(count("terrain")).toBe(0);
});

it("keeps the tree line in a square the map did not tell of, though the places are the map's", () => {
  const { ground } = world(2300, 2300);
  // The map's places, with the terrain telling of this square: a wood, by its rule.
  ground.places = { source: "osm", coverAt: () => Cover.Wood, builtAt: () => false, mapped: () => false, buildings: [] };
  let planted = 0;
  for (let cx = -30; cx < 30; cx++) for (let cz = 10; cz < 50; cz++) if (treeIn(cx, cz, ground)) planted++;
  expect(planted).toBe(0);
});

it("colours the ground from the style's palette: each of its colours where the natural one has its own (#437)", () => {
  // The natural style's, unless told another.
  expect(groundColor(10, 20, spot({}))).toEqual(groundColor(10, 20, spot({}), 0, NATURAL.ground));
  // A palette with one colour changed draws differently just where that colour is used.
  const where: Record<keyof GroundPalette, Partial<Spot>> = {
    grassA: {},
    grassB: {},
    dry: { y: 2300 },
    rock: { slope: 1.2 },
    snow: { y: 3600 },
    verge: { road: 3.2 },
    sand: { y: 0.2 },
    forest: { cover: Cover.Wood },
    fieldA: { cover: Cover.Farmland },
    fieldB: { cover: Cover.Farmland },
    lawn: { cover: Cover.Park },
    yard: { cover: Cover.Town },
    marsh: { cover: Cover.Wetland },
    water: { cover: Cover.Water, road: 30 },
  };
  const purple: [number, number, number] = [1, 0, 1];
  for (const key of Object.keys(where) as (keyof GroundPalette)[]) {
    const palette = { ...NATURAL.ground, [key]: purple };
    // Fields lie in strips of two crops: one of several places shows each.
    const seen = [10, 100, 190, 280, 370, 460].some((x) => {
      const mine = groundColor(x, 20, spot(where[key]), 0, palette);
      const natural = groundColor(x, 20, spot(where[key]), 0, NATURAL.ground);
      return mine[0] + mine[2] - mine[1] > natural[0] + natural[2] - natural[1] + 0.2;
    });
    expect([key, seen]).toEqual([key, true]);
  }
  expect(Object.keys(where).sort()).toEqual(Object.keys(NATURAL.ground).sort());
});

it("lays the snow where a season says: from a height up, on ground no steeper than it says (#438)", () => {
  const at = (y: number, slope: number, snow?: { from: number; steep: number }) => groundColor(10, 20, spot({ y, slope }), 0, NATURAL.ground, snow);
  const white = (c: number[]) => Math.min(...c) > 0.85;
  // Not told: on the heights, as ever.
  expect(at(500, 0)).toEqual(groundColor(10, 20, spot({ y: 500, slope: 0 })));
  expect(white(at(500, 0))).toBe(false);
  expect(white(at(3600, 0))).toBe(true);
  // A winter: everywhere but on the steep.
  const winter = { from: -2000, steep: 0.42 };
  expect(white(at(500, 0, winter))).toBe(true);
  expect(white(at(5, 0.42, winter))).toBe(true);
  expect(white(at(500, 0.92, winter))).toBe(false);
  expect(at(500, 0.92, winter)).toEqual(at(500, 0.92));
  // Half of it halfway up the steepness it thins out over, and halfway up the 350 m it comes in over.
  const half = at(500, 0.67, winter);
  const bare = at(500, 0.67);
  half.forEach((c, k) => expect(c).toBeCloseTo((bare[k] + NATURAL.ground.snow[k]) / 2, 5));
  expect(white(at(700, 0, { from: 1000, steep: 0.9 }))).toBe(false);
  // It comes in over 350 m: that many heights, a metre apart, have some of it and not all.
  let partly = 0;
  const none = at(1000, 0, { from: 5000, steep: 0.9 });
  const all = at(1000, 0, { from: -5000, steep: 0.9 });
  for (let from = 400; from < 1400; from++) {
    const some = at(1000, 0, { from, steep: 0.9 });
    if (some[0] > none[0] + 1e-9 && some[0] < all[0] - 1e-9) partly++;
  }
  expect(partly).toBeGreaterThanOrEqual(348);
  expect(partly).toBeLessThanOrEqual(350);
  // By the sea there is none: under 30 m over it none, from 60 m all of it, half of it at 45 m.
  const coast = { from: -2000, steep: 0.42, shore: 30 };
  expect(at(30, 0, coast)).toEqual(at(30, 0));
  expect(at(12, 0, coast)).toEqual(at(12, 0));
  expect(at(60, 0, coast)).toEqual(at(60, 0, winter));
  const some = at(45, 0, coast);
  some.forEach((c, k) => expect(c).toBeCloseTo((at(45, 0)[k] + NATURAL.ground.snow[k]) / 2, 5));
  // Whatever the height the style names: under it none, from twice it all; and it comes in eased, not straight:
  // a quarter of the way up, 0.15625 of it.
  const far = { from: -2000, steep: 0.42, shore: 100 };
  expect(at(100, 0, far)).toEqual(at(100, 0));
  expect(at(200, 0, far)).toEqual(at(200, 0, winter));
  at(125, 0, far).forEach((c, k) => expect(c).toBeCloseTo(at(125, 0)[k] + (NATURAL.ground.snow[k] - at(125, 0)[k]) * 0.15625, 5));
  // Over the sea as the world has it: a polder's sea is under its land.
  const over = (y: number, sea: number) => groundColor(10, 20, spot({ y, slope: 0 }), sea, NATURAL.ground, coast);
  expect(white(over(50, -12))).toBe(true);
  expect(white(over(50, 0))).toBe(false);
  expect(white(over(-3, -70))).toBe(true);
  // Unless a season says another, on the heights: from 2800 m, on ground no steeper than 0.9.
  expect(SNOW).toEqual({ from: 2800, steep: 0.9 });
  expect(white(at(1600, 0, { from: 1000, steep: 0.9 }))).toBe(true);
});

it("tells how much snow lies at a place, as the ground is coloured by it: the road asks the same (#478)", () => {
  // On the heights only, unless a season says another.
  expect(snowLies(10, 20, 500, 0, 0, SNOW)).toBe(0);
  expect(snowLies(10, 20, 3600, 0, 0, SNOW)).toBe(1);
  // A winter: everywhere but where it is steep, and by the sea.
  const winter = { from: -2000, steep: 0.42, shore: 30 };
  expect(snowLies(10, 20, 500, 0, 0, winter)).toBe(1);
  expect(snowLies(10, 20, 500, 1, 0, winter)).toBe(0);
  expect(snowLies(10, 20, 20, 0, 0, winter)).toBe(0);
  expect(snowLies(10, 20, 45, 0, 0, winter)).toBeCloseTo(0.5, 5);
  // Over a sea that stands higher, the shore is higher too.
  expect(snowLies(10, 20, 45, 0, 30, winter)).toBe(0);
  // Where it begins it lies in patches: at one height, more here and less there.
  const edge = Array.from({ length: 40 }, (_, i) => snowLies(i * 250, i * 90, 2975, 0, 0, SNOW));
  expect(Math.max(...edge) - Math.min(...edge)).toBeGreaterThan(0.3);
  expect(snowLies(0, 0, 2975, 0, 0, SNOW)).not.toBe(snowLies(0, 2000, 2975, 0, 0, SNOW));

  // A road's stations ask the same, each at its own place and height, the sea where it is; a road is not steep.
  const road = { n: 4, x: [0, 0, 2500, 10], y: [2975, 2975, 2975, 45], z: [0, 2000, 900, 20] };
  expect(Array.from(snowAlong(road, { sea: 0, snow: SNOW }))).toEqual([0, 2000, 900].map((z, i) => Math.fround(snowLies(road.x[i], z, 2975, 0, 0, SNOW))).concat(0));
  const byWinter = snowAlong(road, { sea: 0, snow: winter });
  expect(Array.from(byWinter)).toEqual([1, 1, 1, 0.5]);
  expect(Array.from(snowAlong(road, { sea: 30, snow: winter }))).toEqual([1, 1, 1, 0]);
  expect(Array.from(snowAlong({ ...road, n: 2 }, { sea: 0, snow: winter }))).toEqual([1, 1]);
  // Steep ground beside it has none; the road has.
  expect(snowLies(0, 0, 500, 1, 0, winter)).toBe(0);
  expect(snowAlong({ n: 1, x: [0], y: [500], z: [0] }, { sea: 0, snow: winter })[0]).toBe(1);
  // The ground's colour there is that much of the way to the snow's.
  const spot: Spot = { y: 45, gx: 0, gz: 0, slope: 0, road: BLEND_OUT };
  const bare = groundColor(10, 20, { ...spot, y: 20 }, 0, NATURAL.ground, winter);
  const half = groundColor(10, 20, spot, 0, NATURAL.ground, winter);
  const none = groundColor(10, 20, spot, 0, NATURAL.ground, { from: 9000, steep: 0.42 });
  expect(bare.some((c, k) => Math.abs(c - NATURAL.ground.snow[k]) > 0.2)).toBe(true);
  half.forEach((c, k) => expect(c).toBeCloseTo((none[k] + NATURAL.ground.snow[k]) / 2, 5));
});

it("makes palms of a warm coast's trees: in a town and a park, none in a wood, none high up, none where none grow (#516)", () => {
  const trees = (cover: Cover, palms: { below: number } | null, height = 20) => {
    const { ground } = world(height, height);
    ground.places = placesOf(cover);
    ground.palms = palms;
    const out = [];
    for (let cx = -40; cx < 40; cx++) for (let cz = 10; cz < 70; cz++) out.push(treeIn(cx, cz, ground));
    return out.filter((t) => t !== null);
  };
  const share = (of: ReturnType<typeof trees>) => of.filter((t) => t.palm).length / of.length;
  const warm = { below: 200 };
  // Six in ten of a town's trees and of a park's.
  const town = trees(Cover.Town, warm);
  expect(town.length).toBeGreaterThan(300);
  expect(share(town)).toBeGreaterThan(0.55);
  expect(share(town)).toBeLessThan(0.65);
  expect(share(trees(Cover.Park, warm))).toBeGreaterThan(0.5);
  // A palm is no conifer, and the rest of the trees are what they were.
  expect(town.some((t) => t.palm && t.conifer)).toBe(false);
  expect(town.some((t) => !t.palm && t.conifer)).toBe(true);
  // The same trees stand where they stood with no palms: only what they are has changed.
  const cold = trees(Cover.Town, null);
  expect(cold.map((t) => [t.x, t.z, t.scale])).toEqual(town.map((t) => [t.x, t.z, t.scale]));
  expect(cold.some((t) => "palm" in t)).toBe(false);
  // Not in a wood nor a marsh, and not on open ground far from any sea.
  for (const cover of [Cover.Wood, Cover.Wetland, Cover.None, Cover.Meadow, Cover.Scrub]) expect([cover, share(trees(cover, warm))]).toEqual([cover, 0]);
  // No higher than the grove's palms grow: to the metre.
  expect(share(trees(Cover.Town, warm, 150))).toBeGreaterThan(0.5);
  expect(share(trees(Cover.Town, warm, 260))).toBe(0);
  expect(share(trees(Cover.Town, { below: 300 }, 260))).toBeGreaterThan(0.5);
});

it("makes palms of the trees by the sea's shore on open ground, and of none farther in (#516)", () => {
  // Land at 20 m, and the terrain's sea from 300 m south of the road on.
  const zoom = 13;
  const metres = (40_075_016.7 * Math.cos((45 * Math.PI) / 180)) / 2 ** zoom / TILE;
  const row = Math.floor((tileY(45, zoom) % 1) * TILE) + Math.round(300 / metres);
  const heights = new Float32Array(TILE * TILE).fill(20);
  heights.fill(0, row * TILE);
  const near = new HeightField(zoom, f);
  near.set(Math.floor(tileX(7, zoom)), Math.floor(tileY(45, zoom)), heights);
  const pts: CourseSample[] = [-400, 400].map((x, i) => ({ distance_m: i * 800, lat: toLat(f, 0), lon: toLon(f, x), elevation_m: 20, grade_pct: 0 }));
  const road = layRoad(pts, f);
  const ground = new Ground(near, flat(10, 20), road, new RoadIndex(road));
  // The shore is where the tile has it, to a pixel or two.
  expect(ground.terrain(0, 200)).toBeCloseTo(20, 1);
  expect(ground.terrain(0, 400)).toBeCloseTo(0, 1);
  // The sea is looked for at 100 m and at 200 m round a place.
  expect(ground.shoreNear(0, 0, 200)).toBe(false);
  expect(ground.shoreNear(0, 80, 200)).toBe(false);
  expect(ground.shoreNear(0, 130, 200)).toBe(true);
  expect(ground.shoreNear(0, 230, 200)).toBe(true);
  expect(ground.shoreNear(0, -300, 200)).toBe(false);
  ground.places = placesOf(Cover.Scrub);
  ground.palms = { below: 200 };
  const trees = [];
  for (let cx = -40; cx < 40; cx++) for (let cz = -30; cz < 26; cz++) trees.push(treeIn(cx, cz, ground));
  const planted = trees.filter((t) => t !== null);
  const by = planted.filter((t) => t.z > 140);
  const inland = planted.filter((t) => t.z < 70);
  expect(by.length).toBeGreaterThan(100);
  expect(inland.length).toBeGreaterThan(100);
  // Three in four of a seafront's trees; behind it none.
  expect(by.filter((t) => t.palm).length / by.length).toBeGreaterThan(0.72);
  expect(by.filter((t) => t.palm).length / by.length).toBeLessThan(0.81);
  expect(inland.some((t) => t.palm)).toBe(false);
  // A wood by the sea is a wood, and a marsh a marsh: no palms in either, the shore or no.
  for (const cover of [Cover.Wood, Cover.Wetland]) {
    ground.places = placesOf(cover);
    const there = [];
    for (let cx = -40; cx < 40; cx++) for (let cz = 13; cz < 26; cz++) there.push(treeIn(cx, cz, ground));
    const stood = there.filter((t) => t !== null);
    expect(stood.length).toBeGreaterThan(50);
    expect([cover, stood.some((t) => t.palm)]).toEqual([cover, false]);
  }
  // A town by the sea has a town's share of them, not a seafront's.
  ground.places = placesOf(Cover.Town);
  const front = [];
  for (let cx = -120; cx < 120; cx++) for (let cz = 13; cz < 26; cz++) front.push(treeIn(cx, cz, ground));
  const lived = front.filter((t) => t !== null);
  expect(lived.length).toBeGreaterThan(150);
  expect(lived.filter((t) => t.palm).length / lived.length).toBeLessThan(0.69);
  // Where the places are not known the shore alone tells.
  ground.places = null;
  const bare = [];
  for (let cx = -40; cx < 40; cx++) for (let cz = -30; cz < 26; cz++) bare.push(treeIn(cx, cz, ground));
  const alone = bare.filter((t) => t !== null);
  expect(alone.some((t) => t.palm && t.z > 140)).toBe(true);
  expect(alone.some((t) => t.palm && t.z < 70)).toBe(false);
});
