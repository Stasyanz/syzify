import { expect, it, vi } from "vitest";
import { hole, square, vectorTile, type FeatureSpec } from "../../../test/vectorTile";
import type { CourseSample } from "../../../lib/types";
import { frameAt, tileX, tileY, toLat, toLon, toX, toZ } from "./geo";
import { BUILDING_REACH, COVER_CELL, Cover, CoverGrid, MapPlaces, PLACES_WAIT, PLACES_ZOOM, TerrainPlaces, fetchPlaces, heightBySize, readPlaces, type Lie, type Places, type PlacesTile } from "./places";
import { RoadIndex, layRoad } from "./road";

const f = frameAt(45, 7);
/** The tile the frame's middle is in, and where a point of its square is in the world. */
const TX = Math.floor(tileX(7, PLACES_ZOOM));
const TY = Math.floor(tileY(45, PLACES_ZOOM));
const n = 2 ** PLACES_ZOOM;
const worldOf = (u: number, v: number): [number, number] => [
  toX(f, ((TX + u) / n) * 360 - 180),
  toZ(f, (Math.atan(Math.sinh(Math.PI * (1 - (2 * (TY + v)) / n))) * 180) / Math.PI),
];
/** A square of the tile `side` metres wide around a place of the world. */
function around(x: number, z: number, side: number, ring = square) {
  const u = (tileX(toLon(f, x), PLACES_ZOOM) - TX) as number;
  const v = (tileY(toLat(f, z), PLACES_ZOOM) - TY) as number;
  const du = tileX(toLon(f, x + side / 2), PLACES_ZOOM) - TX - u;
  const dv = tileY(toLat(f, z + side / 2), PLACES_ZOOM) - TY - v;
  return ring(u - du, v - dv, u + du, v + dv);
}
/** The road: east along z = 0 through the tile, from its west edge on. */
const [west] = worldOf(0, 0.5);
const [, row] = worldOf(0.5, 0.5);
function roadIndex() {
  const pts: CourseSample[] = [west + 50, west + 1050].map((x, i) => ({ distance_m: i * 1000, lat: toLat(f, row), lon: toLon(f, x), elevation_m: 100, grade_pct: 0 }));
  return new RoadIndex(layRoad(pts, f));
}
const X = west + 500;
const tileOf = (layers: Record<string, FeatureSpec[]>) => vectorTile(Object.entries(layers).map(([name, features]) => ({ name, features, extent: 65536 })));

it("covers the cells whose middles lie in a shape, and not its holes (#436)", () => {
  const grid = new CoverGrid();
  expect(grid.at(0, 0)).toBe(Cover.None);
  // 40 m square with a 20 m hole in its middle.
  grid.fill([[0, 0, 40, 0, 40, 40, 0, 40], [10, 10, 10, 30, 30, 30, 30, 10]], Cover.Wood);
  expect(grid.at(4, 4)).toBe(Cover.Wood);
  expect(grid.at(36, 36)).toBe(Cover.Wood);
  expect(grid.at(20, 20)).toBe(Cover.None);
  expect(grid.at(44, 20)).toBe(Cover.None);
  expect(grid.at(20, -4)).toBe(Cover.None);
  let cells = 0;
  for (let x = -20; x < 60; x += COVER_CELL) for (let z = -20; z < 60; z += COVER_CELL) if (grid.at(x + 4, z + 4) === Cover.Wood) cells++;
  // 25 cells of the square, less the 9 of the hole.
  expect(cells).toBe(16);
});

it("keeps the greater cover where two are told of a place, whichever came first", () => {
  const grid = new CoverGrid();
  const patch = [0, 0, 16, 0, 16, 16, 0, 16];
  grid.fill([patch], Cover.Water);
  grid.fill([patch], Cover.Meadow);
  expect(grid.at(4, 4)).toBe(Cover.Water);
  const other = new CoverGrid();
  other.fill([patch], Cover.Meadow);
  other.fill([patch], Cover.Water);
  expect(other.at(4, 4)).toBe(Cover.Water);
});

it("covers on both sides of the world's middle, and takes a shape of any size and way round", () => {
  const grid = new CoverGrid();
  // Round the origin, anticlockwise, wider than a block of cells.
  grid.fill([[-600, -600, -600, 600, 600, 600, 600, -600]], Cover.Farmland);
  for (const [x, z] of [[-596, -596], [-4, -4], [4, 4], [596, 596], [-300, 500]]) expect(grid.at(x, z)).toBe(Cover.Farmland);
  expect(grid.at(-604, 0)).toBe(Cover.None);
  // A triangle: the row through it is filled only between its sides.
  const tri = new CoverGrid();
  tri.fill([[0, 0, 80, 0, 0, 80]], Cover.Sand);
  expect(tri.at(4, 4)).toBe(Cover.Sand);
  expect(tri.at(60, 12)).toBe(Cover.Sand);
  expect(tri.at(76, 12)).toBe(Cover.None);
  // A shape thinner than a cell covers nothing.
  const thin = new CoverGrid();
  thin.fill([[0, 1, 80, 1, 80, 3, 0, 3]], Cover.Sand);
  expect(thin.at(40, 2)).toBe(Cover.None);
});

it("reads the map's covers as its own: woods, fields, water, a town", () => {
  const places = new MapPlaces(f, roadIndex());
  const cover = (kind: string, sub?: string): FeatureSpec => ({ type: 3, tags: sub ? { class: kind, subclass: sub } : { class: kind }, rings: [] });
  const at = (i: number): [number, number] => [X - 400 + (i % 6) * 150, row + 100 + Math.floor(i / 6) * 150];
  const landcover = [
    cover("wood", "forest"), cover("farmland"), cover("wetland"), cover("rock", "scree"), cover("sand"), cover("ice", "glacier"),
    cover("grass", "meadow"), cover("grass", "scrub"), cover("grass", "heath"), cover("grass", "park"), cover("grass", "garden"), cover("grass", "village_green"),
    cover("grass"), cover("something new"),
  ].map((feature, i) => ({ ...feature, rings: [around(...at(i), 60)] }));
  const landuse = [cover("residential"), cover("suburb"), cover("neighbourhood"), cover("industrial")].map((feature, i) => ({ ...feature, rings: [around(...at(18 + i), 60)] }));
  const water = [cover("lake"), cover("river"), cover("swimming_pool")].map((feature, i) => ({ ...feature, rings: [around(...at(24 + i), 60)] }));
  // A line and a point of water cover nothing.
  water.push({ type: 2, tags: { class: "river" }, rings: [around(...at(27), 60)] });
  places.addTile(PLACES_ZOOM, TX, TY, tileOf({ landcover, landuse, water }));
  const got = Array.from({ length: 28 }, (_, i) => places.coverAt(...at(i)));
  expect(got).toEqual([
    Cover.Wood, Cover.Farmland, Cover.Wetland, Cover.Rock, Cover.Sand, Cover.Ice,
    Cover.Meadow, Cover.Scrub, Cover.Scrub, Cover.Park, Cover.Park, Cover.Park,
    Cover.Meadow, Cover.None, Cover.None, Cover.None, Cover.None, Cover.None,
    Cover.Town, Cover.Town, Cover.Town, Cover.None, Cover.None, Cover.None,
    Cover.Water, Cover.Water, Cover.None, Cover.None,
  ]);
  expect(places.source).toBe("osm");
  expect(places.tiles).toBe(1);
  expect(places.buildings).toEqual([]);
  // Between the patches nothing is told.
  expect(places.coverAt(X - 400 + 75, row + 100)).toBe(Cover.None);
});

it("puts water over a wood and a wood over a town where the map's shapes overlap", () => {
  const places = new MapPlaces(f, roadIndex());
  const patch = (kind: string, side: number): FeatureSpec => ({ type: 3, tags: { class: kind }, rings: [around(X, row + 300, side)] });
  places.addTile(PLACES_ZOOM, TX, TY, tileOf({ water: [patch("lake", 60)], landcover: [patch("wood", 200)], landuse: [patch("residential", 400)] }));
  expect(places.coverAt(X, row + 300)).toBe(Cover.Water);
  expect(places.coverAt(X + 80, row + 300)).toBe(Cover.Wood);
  expect(places.coverAt(X + 180, row + 300)).toBe(Cover.Town);
});

it("takes the buildings by the road: their outline, their height, none of their yards", () => {
  const places = new MapPlaces(f, roadIndex());
  const house = (x: number, z: number, side: number, tags: FeatureSpec["tags"] = {}): FeatureSpec => ({ type: 3, tags, rings: [around(x, z, side)] });
  const building: FeatureSpec[] = [
    house(X, row + 40, 12, { render_height: 9, render_min_height: 0 }),
    // A yard inside it; and a second house in the same feature, as the map groups them.
    { type: 3, tags: { render_height: 21 }, rings: [around(X + 60, row + 40, 30), around(X + 60, row + 40, 10, hole), around(X + 120, row + 40, 14)] },
    // Its height is not told, is nothing, is no number; a part that begins above the ground.
    house(X - 60, row + 40, 12),
    house(X - 90, row + 40, 12, { render_height: 0 }),
    house(X - 120, row + 40, 12, { render_height: "tall" }),
    house(X - 150, row + 40, 12, { render_height: 30, render_min_height: 12 }),
    // A shed's height and a tower's are held to what a building may be.
    house(X - 180, row + 40, 12, { render_height: 1 }),
    house(X - 210, row + 40, 12, { render_height: 900 }),
    // Not drawn: hidden by the map; a kennel; on the road; far from it; a line.
    house(X + 200, row + 40, 12, { hide_3d: true }),
    house(X + 230, row + 40, 2),
    house(X + 260, row + 2, 12),
    house(X + 290, row + 9, 12),
    // A hall the road runs through: no corner of it is by the road, its middle is.
    house(X + 340, row + 1, 40),
    house(X, row + BUILDING_REACH + 60, 12),
    { type: 2, rings: [around(X + 320, row + 40, 12)] },
  ];
  places.addTile(PLACES_ZOOM, TX, TY, tileOf({ building }));
  const heights = places.buildings.map((b) => b.height);
  expect(heights).toEqual([9, 21, 21, 6, 6, 6, 18, 2.5, 150]);
  const first = places.buildings[0];
  // Four corners, some 12 m apart, round the place it was drawn at.
  expect(first.ring.length).toBe(8);
  expect(Math.hypot(first.ring[2] - first.ring[0], first.ring[3] - first.ring[1])).toBeCloseTo(12, 0);
  expect((first.ring[0] + first.ring[4]) / 2).toBeCloseTo(X, 0);
  expect((first.ring[1] + first.ring[5]) / 2).toBeCloseTo(row + 40, 0);
  // Where a building stands is known, for the trees to keep out.
  expect(places.builtAt(X, row + 40)).toBe(true);
  expect(places.builtAt(X + 30, row + 40)).toBe(false);
  expect(places.builtAt(X + 200, row + 40)).toBe(false);
});

it("takes a building cut by the tile's edge once from each tile, and an outline closed on itself", () => {
  const places = new MapPlaces(f, roadIndex());
  const [ex, ez] = worldOf(0, 0.5);
  // 20 m each way of the west edge, 60 m south of the road: its middle is on the edge itself, in this tile.
  const cut = around(ex + 300, ez + 60, 16);
  const closed = [...cut, cut[0], cut[1]];
  // One whose middle is in the tile to the west, and one to the north.
  const westward = square(-0.012, 0.52, -0.004, 0.53);
  const northward = square(0.3, -0.012, 0.31, -0.004);
  // Two corners and a third on the first: no outline.
  const flat = [cut[0], cut[1], cut[2], cut[3], cut[0], cut[1]];
  places.addTile(PLACES_ZOOM, TX, TY, tileOf({ building: [{ type: 3, tags: {}, rings: [closed, westward, northward, flat] }] }));
  expect(places.buildings.length).toBe(1);
  expect(places.buildings[0].ring.length).toBe(8);
});

/** A lie of the land from a function, the sea at 0. */
const lie = (land: (x: number, z: number) => number, sea = 0): Lie => ({ land, sea });

it("tells the places from the terrain alone: rock where it is steep, sand by the sea, water in a hollow", () => {
  // A slope of 1 in 1; one of 1 in 5 is a hillside like any other.
  expect(new TerrainPlaces(lie((x) => 500 + x)).coverAt(0, 0)).toBe(Cover.Rock);
  expect([Cover.Wood, Cover.Meadow]).toContain(new TerrainPlaces(lie((x) => 500 + x / 5)).coverAt(0, 0));
  // A beach: under 1.5 m over the sea, and over a sea that stands lower.
  expect(new TerrainPlaces(lie(() => 1)).coverAt(0, 0)).toBe(Cover.Sand);
  expect(new TerrainPlaces(lie(() => 1, -12)).coverAt(0, 0)).not.toBe(Cover.Sand);
  // A bowl 200 m across, 8 m deep, flat-bottomed.
  const bowl = lie((x, z) => 400 + Math.min(8, Math.max(0, (Math.hypot(x, z) - 60) / 5)));
  const places = new TerrainPlaces(bowl);
  expect(places.coverAt(0, 0)).toBe(Cover.Water);
  expect(places.coverAt(30, 30)).toBe(Cover.Water);
  // Its rim and the plain around are dry: flat, but nothing stands over them.
  expect(places.coverAt(400, 0)).not.toBe(Cover.Water);
  expect(new TerrainPlaces(lie(() => 400)).coverAt(0, 0)).not.toBe(Cover.Water);
  expect(places.source).toBe("terrain");
  expect(places.buildings).toEqual([]);
  expect(places.builtAt()).toBe(false);
});

it("puts woods in patches below, meadow between them, rock and ice up high", () => {
  const share = (height: number) => {
    const places = new TerrainPlaces(lie(() => height));
    const seen = new Map<Cover, number>();
    for (let x = 0; x < 4000; x += 80) for (let z = 0; z < 4000; z += 80) seen.set(places.coverAt(x, z), (seen.get(places.coverAt(x, z)) ?? 0) + 1);
    return (cover: Cover) => (seen.get(cover) ?? 0) / 2500;
  };
  const low = share(600);
  expect(low(Cover.Wood)).toBeGreaterThan(0.2);
  expect(low(Cover.Meadow)).toBeGreaterThan(0.2);
  expect(low(Cover.Wood) + low(Cover.Meadow)).toBe(1);
  // Over the tree line: no woods.
  expect(share(2300)(Cover.Wood)).toBe(0);
  expect(share(2300)(Cover.Meadow)).toBeGreaterThan(0.9);
  expect(share(2800)(Cover.Rock)).toBeGreaterThan(0.9);
  expect(share(3400)(Cover.Ice)).toBe(1);
});

it("reads a place of the terrain once", () => {
  const land = vi.fn(() => 600);
  const places = new TerrainPlaces(lie(land));
  const first = places.coverAt(100, 100);
  const asked = land.mock.calls.length;
  expect(asked).toBeGreaterThan(0);
  // The same cell again, from anywhere in it.
  expect(places.coverAt(103, 98)).toBe(first);
  expect(land.mock.calls.length).toBe(asked);
  places.coverAt(100 + COVER_CELL, 100);
  expect(land.mock.calls.length).toBeGreaterThan(asked);
});

it("asks for the tiles a few at a time, takes those that come, and stops when the view is gone", async () => {
  let open = 0;
  let most = 0;
  const fetchTile = vi.fn(async (_zoom: number, x: number, _y: number) => {
    most = Math.max(most, ++open);
    await Promise.resolve();
    open--;
    if (x === 3) throw new Error("offline");
    return x % 2 === 0 ? new Uint8Array([x]) : null;
  });
  const tiles = new Set(Array.from({ length: 9 }, (_, i) => `${i}/7`));
  const came = await fetchPlaces(tiles, fetchTile, 3);
  expect(fetchTile).toHaveBeenCalledWith(PLACES_ZOOM, 8, 7);
  expect(most).toBe(3);
  expect(came.map(([x, y, bytes]) => [x, y, bytes[0]]).sort()).toEqual([[0, 7, 0], [2, 7, 2], [4, 7, 4], [6, 7, 6], [8, 7, 8]]);

  let asked = 0;
  const counted = vi.fn(async () => {
    asked++;
    return new Uint8Array([1]);
  });
  expect((await fetchPlaces(tiles, counted, 2, () => asked >= 4)).length).toBe(4);
  // With nothing said of how many at once or of leaving: all of them.
  expect((await fetchPlaces(tiles, counted)).length).toBe(9);
});

it("reads the places of the tiles that are tiles, and tells when none is", async () => {
  const index = roadIndex();
  const wood = tileOf({ landcover: [{ type: 3, tags: { class: "wood" }, rings: [around(X, row + 300, 100)] }] });
  const junk = new TextEncoder().encode("<html>Bad gateway</html>");
  const breathe = vi.fn(async () => {});
  const places = (await readPlaces(f, index, [[TX, TY, junk], [TX, TY, wood]], null, breathe))!;
  // A breath after every tile, a tile or not.
  expect(breathe).toHaveBeenCalledTimes(2);
  expect(places.tiles).toBe(1);
  expect(places.coverAt(X, row + 300)).toBe(Cover.Wood);
  expect(await readPlaces(f, index, [[TX, TY, junk]])).toBeNull();
  expect(await readPlaces(f, index, [])).toBeNull();
});

it("leaves a valley's flat floor dry, and fills only a bowl closed on every side", () => {
  // A valley along x: a floor 300 m wide, sides of 0.3. Roads run on such floors.
  const valley = new TerrainPlaces(lie((_x, z) => 300 + Math.max(0, Math.abs(z) - 150) * 0.3));
  for (const z of [0, 60, 100, 130, -100, -130]) expect(valley.coverAt(500, z)).not.toBe(Cover.Water);
  // A bowl with one side open (to the east) drains.
  const open = new TerrainPlaces(lie((x, z) => 400 + (Math.hypot(x, z) > 100 && !(x > 0 && Math.abs(z) < 60) ? 10 : 0)));
  expect(open.coverAt(0, 0)).not.toBe(Cover.Water);
  // What makes a bowl: its rim 2.5 m over it, 120 m away, its floor nearly level.
  const bowl = (deep: number, radius = 100, tilt = 0) => new TerrainPlaces(lie((x, z) => 400 + tilt * x + (Math.hypot(x, z) > radius ? deep : 0))).coverAt(0, 0);
  expect(bowl(2.6)).toBe(Cover.Water);
  expect(bowl(2.4)).not.toBe(Cover.Water);
  // (The cell read is the one whose middle is at 4, 4.)
  expect(bowl(10, 110)).toBe(Cover.Water);
  expect(bowl(10, 125)).not.toBe(Cover.Water);
  expect(bowl(10, 100, 0.05)).toBe(Cover.Water);
  expect(bowl(10, 100, 0.07)).not.toBe(Cover.Water);
});

it("lets the terrain tell where no tile of the map did, and not where one did", async () => {
  const rest: Places = { source: "terrain", coverAt: () => Cover.Scrub, builtAt: () => false, mapped: () => false, buildings: [] };
  const places = new MapPlaces(f, roadIndex(), rest);
  const [inX, inZ] = worldOf(0.5, 0.25);
  const [eastX, eastZ] = worldOf(1.5, 0.25);
  const [northX, northZ] = worldOf(0.5, -0.5);
  // Before any tile: the terrain everywhere.
  expect(places.mapped(inX, inZ)).toBe(false);
  expect(places.coverAt(inX, inZ)).toBe(Cover.Scrub);
  places.addTile(PLACES_ZOOM, TX, TY, tileOf({ landcover: [{ type: 3, tags: { class: "wood" }, rings: [around(X, row + 300, 100)] }] }));
  // In the tile the map is believed, also where it tells of nothing.
  expect(places.mapped(inX, inZ)).toBe(true);
  expect(places.coverAt(inX, inZ)).toBe(Cover.None);
  expect(places.coverAt(X, row + 300)).toBe(Cover.Wood);
  // Up to the tile's very edges, and not past them.
  for (const [u, v, told] of [[0.001, 0.001, true], [0.999, 0.999, true], [-0.001, 0.5, false], [1.001, 0.5, false], [0.5, -0.001, false], [0.5, 1.001, false]] as const) {
    expect(places.mapped(...worldOf(u, v))).toBe(told);
  }
  expect(places.coverAt(eastX, eastZ)).toBe(Cover.Scrub);
  expect(places.coverAt(northX, northZ)).toBe(Cover.Scrub);
  // The next tile comes: now it is the map's.
  places.addTile(PLACES_ZOOM, TX + 1, TY, tileOf({}));
  expect(places.coverAt(eastX, eastZ)).toBe(Cover.None);
  expect(places.coverAt(northX, northZ)).toBe(Cover.Scrub);
  // With no one to tell the rest, nothing is told of it.
  const alone = new MapPlaces(f, roadIndex());
  expect(alone.coverAt(eastX, eastZ)).toBe(Cover.None);
  expect(new TerrainPlaces(lie(() => 600)).mapped()).toBe(false);
  // The tiles' reader hands the rest on.
  const read = (await readPlaces(f, roadIndex(), [[TX, TY, tileOf({})]], rest))!;
  expect(read.coverAt(eastX, eastZ)).toBe(Cover.Scrub);
});

it("keeps a shape gone astray to its tile's surroundings, and is done with it at once", () => {
  const places = new MapPlaces(f, roadIndex());
  // A square four million tiles wide.
  const astray = vectorTile([{ name: "water", extent: 1, features: [{ type: 3, tags: { class: "lake" }, rings: [[-4194304, -4194304, 4194304, -4194304, 4194304, 4194304, -4194304, 4194304]] }] }]);
  const began = performance.now();
  places.addTile(PLACES_ZOOM, TX, TY, astray);
  expect(performance.now() - began).toBeLessThan(2000);
  expect(places.coverAt(...worldOf(0.5, 0.5))).toBe(Cover.Water);
  // A quarter of a tile out on each side, no farther.
  for (const [u, v] of [[-0.2, 0.5], [1.2, 0.5], [0.5, -0.2], [0.5, 1.2]]) expect(places.coverAt(...worldOf(u, v))).toBe(Cover.Water);
  for (const [u, v] of [[-0.3, 0.5], [1.3, 0.5], [0.5, -0.3], [0.5, 1.3]]) expect(places.coverAt(...worldOf(u, v))).toBe(Cover.None);
});

it("knows a house smaller than a cell, wherever in the cells it stands", () => {
  const grid = new CoverGrid();
  // 6 m by 6 m between the cells' middles (4, 12, 20…): no middle is in it.
  const small = [5, 5, 11, 5, 11, 11, 5, 11];
  grid.fill([small], Cover.Town);
  expect(grid.at(8, 8)).toBe(Cover.None);
  grid.trace(small, Cover.Town);
  for (const [x, z] of [[6, 6], [10, 6], [10, 10], [6, 10]]) expect(grid.at(x, z)).toBe(Cover.Town);
  expect(grid.at(20, 6)).toBe(Cover.None);
  expect(grid.at(6, 20)).toBe(Cover.None);
  // A long wall: every cell along it, also on the far side of the world's middle.
  const wall = new CoverGrid();
  wall.trace([-30, -3, 30, 27], Cover.Town);
  for (let x = -30; x <= 30; x += 1) expect(wall.at(x, 12 + x / 2)).toBe(Cover.Town);
  expect(wall.at(-30, 27)).toBe(Cover.None);
  // A single corner is its own cell.
  const dot = new CoverGrid();
  dot.trace([3, 3], Cover.Town);
  expect(dot.at(3, 3)).toBe(Cover.Town);

  // In the map's places: a 7 m house anywhere by the road is known to stand.
  const places = new MapPlaces(f, roadIndex());
  const houses = Array.from({ length: 12 }, (_, i) => [X + i * 31.3, row + 40 + i * 2.7] as const);
  places.addTile(PLACES_ZOOM, TX, TY, tileOf({ building: [{ type: 3, rings: houses.map(([x, z]) => around(x, z, 7)) }] }));
  expect(places.buildings.length).toBe(12);
  for (const [x, z] of houses) expect(places.builtAt(x, z)).toBe(true);
});

it("waits for the places no longer than it is told to, and takes no tile that comes later", async () => {
  vi.useFakeTimers();
  try {
    const slow: (() => void)[] = [];
    const fetchTile = vi.fn((_zoom: number, x: number) => (x < 3 ? Promise.resolve(new Uint8Array([x])) : new Promise<Uint8Array>((done) => slow.push(() => done(new Uint8Array([x]))))));
    const tiles = new Set(Array.from({ length: 12 }, (_, i) => `${i}/7`));
    let done: PlacesTile[] | null = null;
    void fetchPlaces(tiles, fetchTile, 2, () => false, 500).then((came) => (done = came));
    await vi.advanceTimersByTimeAsync(499);
    expect(done).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    // Two are still out; those that came are taken.
    expect(done!.every(([x]) => x < 3)).toBe(true);
    const asked = fetchTile.mock.calls.length;
    // The slow ones come at last: not added, and no more are asked for.
    for (const come of slow) come();
    await vi.advanceTimersByTimeAsync(0);
    expect(done!.every(([x]) => x < 3)).toBe(true);
    expect(fetchTile.mock.calls.length).toBe(asked);
    // All in good time: the wait is not sat out.
    const quick = fetchPlaces(new Set(["1/1"]), async () => new Uint8Array([1]));
    await vi.advanceTimersByTimeAsync(0);
    expect((await quick).length).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(PLACES_WAIT).toBe(8000);
  } finally {
    vi.useRealTimers();
  }
});

/** A rectangle of the world, metres, as a ring of the tile (TX, TY). */
function rect(x0: number, z0: number, x1: number, z1: number) {
  const u = (x: number) => tileX(toLon(f, x), PLACES_ZOOM) - TX;
  const v = (z: number) => tileY(toLat(f, z), PLACES_ZOOM) - TY;
  return square(u(x0), v(z0), u(x1), v(z1));
}

it("fills the rows of cells by their middles: a side on a middle takes the row it begins, not the one it ends", () => {
  const grid = new CoverGrid();
  // From z = 4 to z = 20: the middles of rows 0 and 2.
  grid.fill([[0, 4, 40, 4, 40, 20, 0, 20]], Cover.Wood);
  expect(grid.at(20, 4)).toBe(Cover.Wood);
  expect(grid.at(20, 12)).toBe(Cover.Wood);
  expect(grid.at(20, 20)).toBe(Cover.None);
  expect(grid.at(20, -4)).toBe(Cover.None);
  // Two shapes that share that side leave no row between them, and none twice.
  grid.fill([[0, 20, 40, 20, 40, 36, 0, 36]], Cover.Sand);
  expect(grid.at(20, 20)).toBe(Cover.Sand);
  expect(grid.at(20, 28)).toBe(Cover.Sand);
  expect(grid.at(20, 12)).toBe(Cover.Wood);
  expect(grid.at(20, 36)).toBe(Cover.None);
});

it("takes no building a road runs through, though every corner of it stands clear", () => {
  const places = new MapPlaces(f, roadIndex());
  const building: FeatureSpec[] = [
    // A shed 10 m wide and 80 m long across the road, the road 25 m from its middle.
    { type: 3, rings: [rect(X - 5, row - 15, X + 5, row + 65)] },
    // The same beside the road, its wall 8 m from the road's middle: it stands.
    { type: 3, rings: [rect(X + 100, row + 8, X + 110, row + 88)] },
    // A house 16 m wide across the road, its corners and the middles of its
    // walls 5.75 m off: a wall looked at every 12 m would miss the road.
    { type: 3, rings: [rect(X + 200, row - 5.75, X + 216, row + 17.25)] },
    // Along the road, its long wall 4 m from the road's middle, its corners beyond the road's end.
    { type: 3, rings: [rect(west - 40, row + 4, west + 140, row + 14)] },
  ];
  places.addTile(PLACES_ZOOM, TX, TY, tileOf({ building }));
  expect(places.buildings.length).toBe(1);
  expect(places.buildings[0].ring[0]).toBeCloseTo(X + 100, 0);
});

it("takes a building whose middle is on the tile's west edge, and leaves one on its east edge to the next tile", () => {
  // 1/128 of the tile wide (some 13 m), a little south of the road; their middles exactly on an edge.
  const onWest = square(-0.00390625, 0.5078125, 0.00390625, 0.515625);
  const onEast = square(0.99609375, 0.5078125, 1.00390625, 0.515625);
  const eastEnd = (() => {
    const [x] = worldOf(1, 0.5);
    const pts: CourseSample[] = [x - 500, x + 500].map((px, i) => ({ distance_m: i * 1000, lat: toLat(f, row), lon: toLon(f, px), elevation_m: 100, grade_pct: 0 }));
    return new RoadIndex(layRoad(pts, f));
  })();
  const here = new MapPlaces(f, roadIndex());
  here.addTile(PLACES_ZOOM, TX, TY, tileOf({ building: [{ type: 3, rings: [onWest] }] }));
  expect(here.buildings.length).toBe(1);
  const east = new MapPlaces(f, eastEnd);
  east.addTile(PLACES_ZOOM, TX, TY, tileOf({ building: [{ type: 3, rings: [onEast] }] }));
  expect(east.buildings.length).toBe(0);
  // The next tile has it on its own west edge.
  east.addTile(PLACES_ZOOM, TX + 1, TY, tileOf({ building: [{ type: 3, rings: [onWest] }] }));
  expect(east.buildings.length).toBe(1);
  // North and south alike.
  const onNorth = square(0.5, -0.00390625, 0.5078125, 0.00390625);
  const northEnd = (() => {
    const [x, z] = worldOf(0.5, 0);
    const pts: CourseSample[] = [x - 500, x + 500].map((px, i) => ({ distance_m: i * 1000, lat: toLat(f, z - 30), lon: toLon(f, px), elevation_m: 100, grade_pct: 0 }));
    return new RoadIndex(layRoad(pts, f));
  })();
  const north = new MapPlaces(f, northEnd);
  north.addTile(PLACES_ZOOM, TX, TY - 1, tileOf({ building: [{ type: 3, rings: [square(0.5, 0.99609375, 0.5078125, 1.00390625)] }] }));
  expect(north.buildings.length).toBe(0);
  north.addTile(PLACES_ZOOM, TX, TY, tileOf({ building: [{ type: 3, rings: [onNorth] }] }));
  expect(north.buildings.length).toBe(1);
});

it("draws a building from 12 m² up, by its area", () => {
  const places = new MapPlaces(f, roadIndex());
  const sides = [3.2, 4.2, 5];
  places.addTile(PLACES_ZOOM, TX, TY, tileOf({ building: [{ type: 3, rings: sides.map((side, i) => around(X + i * 30, row + 40, side)) }] }));
  // 10 m² is a kennel; 17 m² and 25 m² are sheds.
  expect(places.buildings.length).toBe(2);
});

it("holds the terrain's rules where they are: rock from 0.7 of slope, a wood where its noise is over half", () => {
  const sloped = (slope: number) => new TerrainPlaces(lie((x) => 500 + x * slope)).coverAt(0, 0);
  expect(sloped(0.75)).toBe(Cover.Rock);
  expect(sloped(0.65)).not.toBe(Cover.Rock);
  const places = new TerrainPlaces(lie(() => 600));
  let woods = 0;
  for (let x = 0; x < 4000; x += 80) for (let z = 0; z < 4000; z += 80) if (places.coverAt(x, z) === Cover.Wood) woods++;
  // As the rule gives it, to the cell: a rule moved is seen here.
  expect(woods).toBe(1151);
});

it("asks for the tiles in the order they are named, the course's: those by the start come first", async () => {
  vi.useFakeTimers();
  try {
    const order: number[] = [];
    // One at a time, 100 ms each: three are in before 350 ms are over.
    const fetchTile = (_zoom: number, x: number) => {
      order.push(x);
      return new Promise<Uint8Array>((done) => setTimeout(() => done(new Uint8Array([x])), 100));
    };
    const tiles = new Set(["5/1", "6/1", "7/1", "8/1", "9/1"]);
    const run = fetchPlaces(tiles, fetchTile, 1, () => false, 350);
    await vi.advanceTimersByTimeAsync(350);
    expect((await run).map(([x]) => x)).toEqual([5, 6, 7]);
    expect(order).toEqual([5, 6, 7, 8]);
  } finally {
    vi.useRealTimers();
  }
});

it("makes a building as high as its kind where the map knows no height: a hall, a town's long house; a house and a shed as told (#483)", () => {
  const box = (x: number, z: number, long: number, deep: number) => new Float32Array([x, z, x, z + deep, x + long, z + deep, x + long, z]);
  // Whatever may be one of a style's houses (no longer than 30 m) is as the map guessed, in town or out of it.
  for (const [long, deep] of [[12, 12], [18, 9], [25, 12], [30, 10], [30, 30]]) {
    expect(heightBySize(box(0, 0, long, deep), 5, true)).toEqual({ height: 5 });
    expect(heightBySize(box(0, 0, long, deep), 5, false)).toEqual({ height: 5 });
  }
  // A hall: one high floor, however long, in town or out of it; no lower than told.
  expect(heightBySize(box(0, 0, 60, 30), 5, false)).toEqual({ height: 7, floors: 1 });
  expect(heightBySize(box(0, 0, 31, 22.5), 6, true)).toEqual({ height: 7, floors: 1 });
  // Just 22 m deep it is none; nor is an L of two wings, however wide the box round it: in town a house of flats.
  expect(heightBySize(box(0, 0, 60, 22), 5, false)).toEqual({ height: 5 });
  const wings = new Float32Array([0, 0, 0, 40, 12, 40, 12, 12, 60, 12, 60, 0]);
  expect(heightBySize(wings, 5, false)).toEqual({ height: 5 });
  expect([10, 13, 16]).toContain(heightBySize(wings, 5, true).height);
  // A row of garages, a long shed, a greenhouse: as told, wherever they stand. From 9 m wide a house of flats.
  for (const [long, deep] of [[40, 6], [60, 6], [100, 8.9]]) expect(heightBySize(box(0, 0, long, deep), 5, true)).toEqual({ height: 5 });
  expect(heightBySize(box(0, 0, 100, 9), 5, true).height).toBeGreaterThan(9);
  // Out of town a long house is as told.
  expect(heightBySize(box(0, 0, 60, 12), 6, false)).toEqual({ height: 6 });
  // In town: three to five floors, by its place, and the same whichever way its outline runs.
  const heights = new Set<number>();
  for (let i = 0; i < 40; i++) {
    const ring = box(i * 97, i * 31, 60, 12);
    const { height, floors } = heightBySize(ring, 5, true);
    expect([10, 13, 16]).toContain(height);
    expect(floors).toBeUndefined();
    expect(heightBySize(new Float32Array([6, 4, 2, 0].flatMap((k) => [ring[k], ring[k + 1]])), 5, true).height).toBe(height);
    heights.add(height);
  }
  expect([...heights].sort()).toEqual([10, 13, 16]);
});

it("takes a long house's height from the map where it tells one, and from its kind where it tells none (#483)", () => {
  /** A house 60 m by 12 m, its north-west corner at a place of the world. */
  const long = (x: number, z: number, tags: FeatureSpec["tags"] = {}): FeatureSpec => {
    const u = (at: number) => (tileX(toLon(f, at), PLACES_ZOOM) - TX) as number;
    const v = (at: number) => (tileY(toLat(f, at), PLACES_ZOOM) - TY) as number;
    return { type: 3, tags, rings: [square(u(x), v(z), u(x + 60), v(z + 12))] };
  };
  const places = new MapPlaces(f, roadIndex());
  const building: FeatureSpec[] = [
    // In the town. Told: 9 m; a part that begins above the ground, the tiles' guess its top.
    long(X, row + 40, { render_height: 9 }),
    long(X, row + 60, { render_height: 5, render_min_height: 2 }),
    // Not told: no height, the tiles' guess, nothing, no number.
    long(X, row + 80),
    long(X, row + 100, { render_height: 5 }),
    long(X, row + 120, { render_height: 0 }),
    long(X, row + 140, { render_height: "tall" }),
    // Out of the town, not told: as the map guessed.
    long(X + 200, row + 40, { render_height: 5 }),
    // A hall, out of the town: one floor.
    { type: 3, tags: {}, rings: [around(X + 300, row + 80, 40)] },
  ];
  const landuse: FeatureSpec[] = [{ type: 3, tags: { class: "residential" }, rings: [around(X + 30, row + 100, 160)] }];
  places.addTile(PLACES_ZOOM, TX, TY, tileOf({ landuse, building }));
  const told = places.buildings.map((b) => [b.height, b.floors]);
  expect(told.slice(0, 2)).toEqual([[9, undefined], [3, undefined]]);
  for (const [height, floors] of told.slice(2, 6)) {
    expect([10, 13, 16]).toContain(height);
    expect(floors).toBeUndefined();
  }
  expect(told.slice(6)).toEqual([[5, undefined], [7, 1]]);
});
