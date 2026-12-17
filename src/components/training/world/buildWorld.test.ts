// @vitest-environment happy-dom
import { InstancedMesh, Matrix4, Mesh, Vector3 } from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { buildWorld, type World } from "./buildWorld";
import { square, vectorTile } from "../../../test/vectorTile";
import { TILE } from "./dem";
import { frameAt, tileX, tileY, toLat, toLon } from "./geo";
import { Cover } from "./places";

// A world is a second of work here and four on the CI's machine, and some
// tests build two or three to compare them.
vi.setConfig({ testTimeout: 30_000 });

// A canvas that draws nowhere: the asphalt's pattern is painted on one.
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ fillStyle: "", fillRect: () => {} } as unknown as CanvasRenderingContext2D);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** 600 m east from 45° N, 7° E, at `height`. */
const course = (height: number): CourseSample[] =>
  Array.from({ length: 61 }, (_, i) => ({ distance_m: i * 10, lat: 45, lon: 7 + (i * 10) / 78_710, elevation_m: height, grade_pct: 0 }));
const tilesAt = (height: number) => vi.fn(async () => new Float32Array(TILE * TILE).fill(height));

it("builds the world of a course: the ground, the road, the trees (#434)", async () => {
  const fetchTile = tilesAt(500);
  const ready = vi.fn((w: World) => {
    // The road and the terrain stand; the meshes are still to come.
    expect(w.group.children.length).toBe(0);
    expect(w.road.n).toBe(121);
  });
  const world = (await buildWorld(course(500), fetchTile, 4, () => false, ready))!;
  expect(ready).toHaveBeenCalledWith(world);
  // Fine tiles around the road, coarse ones to the far hills' edge.
  expect(fetchTile).toHaveBeenCalledWith(13, expect.any(Number), expect.any(Number));
  expect(fetchTile).toHaveBeenCalledWith(10, expect.any(Number), expect.any(Number));
  expect(world.stats.tiles).toBe(fetchTile.mock.calls.length);
  expect(world.stats.roadKm).toBeCloseTo(0.605, 3);
  // 120 stations in pieces of 64.
  expect(world.stats.chunks).toBe(2);
  expect(world.stats.squares).toBeGreaterThan(100);
  expect(world.stats.trees).toBeGreaterThan(100);
  expect(world.stats.triangles).toBeGreaterThan(50_000);
  expect(world.stats.meshMs).toBeGreaterThan(0);
  // The road lies on the terrain; the ground under it is its bed.
  expect(world.road.y[60]).toBeCloseTo(500, 1);
  expect(world.ground.height(world.road.x[60], world.road.z[60])).toBeCloseTo(499.88, 1);

  const woods = world.group.children.filter((c): c is InstancedMesh => c instanceof InstancedMesh);
  const meshes = world.group.children.filter((c) => c instanceof Mesh && !(c instanceof InstancedMesh)) as Mesh[];
  // Two kinds of tree a piece; the far hills, the squares' tiles, a verge and a road a piece.
  expect(woods.length).toBe(4);
  expect(meshes.length).toBeGreaterThan(1 + 2 + 2);
  expect(woods.every((w) => w.castShadow)).toBe(true);
  expect(meshes.every((m) => m.receiveShadow)).toBe(true);

  // Only the woods near the camera are drawn.
  world.look(world.road.x[0], world.road.z[0]);
  expect(woods.every((w) => w.visible)).toBe(true);
  world.look(50_000, 0);
  expect(woods.some((w) => w.visible)).toBe(false);

  const disposed = vi.fn();
  meshes[0].geometry.addEventListener("dispose", disposed);
  (meshes[0].material as Mesh["material"] & { addEventListener: (type: string, f: () => void) => void }).addEventListener("dispose", disposed);
  world.dispose();
  expect(disposed).toHaveBeenCalledTimes(2);
});

it("plants nothing above the tree line, and stands as a plain where no tile comes", async () => {
  const none = vi.fn(async () => null);
  const world = (await buildWorld(course(2400), none, 1, () => false, () => {}))!;
  expect(world.stats.tiles).toBe(0);
  expect(world.stats.trees).toBe(0);
  expect(world.group.children.some((c) => c instanceof InstancedMesh)).toBe(false);
  // The road's own mean height everywhere.
  expect(world.ground.terrain(5000, 5000)).toBeCloseTo(2400, 3);
  world.dispose();
});

it("stops when the view is gone: after the tiles, among the squares, among the pieces", async () => {
  const ready = vi.fn();
  const never = tilesAt(500);
  expect(await buildWorld(course(500), never, 1, () => true, ready)).toBeNull();
  expect(ready).not.toHaveBeenCalled();
  // Gone from the start: not one tile is asked for.
  expect(never).not.toHaveBeenCalled();

  // Gone once the road and the terrain stand: the first tile of squares is in, no more.
  let seen: World | null = null;
  expect(await buildWorld(course(500), tilesAt(500), 1, () => seen !== null, (w) => (seen = w))).toBeNull();
  expect(seen!.stats.squares).toBeGreaterThan(0);
  expect(seen!.stats.chunks).toBe(0);

  // Gone once the first piece of the road is in.
  seen = null;
  expect(await buildWorld(course(500), tilesAt(500), 1, () => (seen?.stats.chunks ?? 0) > 0, (w) => (seen = w))).toBeNull();
  expect(seen!.stats.chunks).toBe(1);
});

it("gives the browser a frame when a step has taken 10 ms", async () => {
  // A clock that runs 20 ms at every look: every step is a slow one.
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 20));
  const frames = vi.fn((f: FrameRequestCallback) => {
    setTimeout(() => f(clock));
    return 1;
  });
  vi.stubGlobal("requestAnimationFrame", frames);
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}))!;
  vi.unstubAllGlobals();
  // A frame after every tile of squares and every piece of the road.
  expect(frames.mock.calls.length).toBeGreaterThan(2 + 2);
  expect(world.stats.meshMs).toBeGreaterThan(20 * frames.mock.calls.length);
  world.dispose();
});

it("draws no squares in the corners of the map the road does not come near", async () => {
  // 3 km to the north-east: the box around the road has two empty corners.
  const diagonal: CourseSample[] = Array.from({ length: 31 }, (_, i) => ({ distance_m: i * 100, lat: 45 + (i * 70.7) / 111_320, lon: 7 + (i * 70.7) / 78_710, elevation_m: 2400, grade_pct: 0 }));
  const world = (await buildWorld(diagonal, vi.fn(async () => null), 1, () => false, () => {}))!;
  const tiles = world.group.children.length - 1 - 2 * world.stats.chunks;
  // The box is 5.1 km a side: 36 of the largest squares, not all of them drawn.
  expect(tiles).toBeGreaterThan(10);
  expect(tiles).toBeLessThan(36);
  world.dispose();
});

it("joins the road's pieces end to end, and sets a road with no fine tiles on the coarse ones", async () => {
  // Fine tiles do not come; the coarse ones stand 20 m over the course's own heights.
  const coarse = vi.fn(async (zoom: number) => (zoom === 10 ? new Float32Array(TILE * TILE).fill(520) : null));
  const world = (await buildWorld(course(500), coarse, 1, () => false, () => {}))!;
  expect(world.road.y[60]).toBeCloseTo(520, 1);
  const roads = world.group.children.filter((c) => c instanceof Mesh && (c.material as { map?: unknown }).map) as Mesh[];
  expect(roads.length).toBe(2);
  const span = (m: Mesh) => {
    m.geometry.computeBoundingBox();
    return m.geometry.boundingBox!;
  };
  // 320 m a piece: the second begins at the station the first ends with.
  expect(span(roads[0]).max.x - span(roads[0]).min.x).toBeCloseTo(320, 0);
  expect(span(roads[1]).min.x).toBeCloseTo(span(roads[0]).max.x, 3);
  world.dispose();
});

it("shows a wood by its own size, and lets the woods and the asphalt's picture go", async () => {
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}))!;
  const wood = world.group.children.find((c): c is InstancedMesh => c instanceof InstancedMesh)!;
  const { center, radius } = wood.boundingSphere!;
  expect(radius).toBeGreaterThan(50);
  // 2600 m is counted from the wood's edge, not from its middle.
  world.look(center.x + 2600 + radius - 5, center.z);
  expect(wood.visible).toBe(true);
  world.look(center.x + 2600 + radius + 5, center.z);
  expect(wood.visible).toBe(false);

  const gone = vi.fn();
  wood.addEventListener("dispose", gone);
  const asphalt = world.group.children.map((c) => (c as Mesh).material as { map?: { addEventListener: (type: string, f: () => void) => void } | null }).find((m) => m.map)!;
  asphalt.map!.addEventListener("dispose", gone);
  world.dispose();
  expect(gone).toHaveBeenCalledTimes(2);
});

/** The frame `buildWorld` makes for `course(...)`: its middle. */
const mid = frameAt(45, 7 + 300 / 78_710);
/** A tile of places that tells, whatever tile is asked, of the same country:
 * a wood north of the road, a lake south of it, a village of six houses
 * along it in a town's ground. Metres of the world, x from, z from, x to, z to. */
const WOOD = [-300, -400, 0, -100];
const LAKE = [-200, 150, 0, 350];
const TOWN = [20, 10, 290, 90];
const HOUSES = Array.from({ length: 6 }, (_, i) => [40 + i * 40, 30, 52 + i * 40, 44]);
function country(zoom: number, tx: number, ty: number): Uint8Array {
  const u = (x: number) => tileX(toLon(mid, x), zoom) - tx;
  const v = (z: number) => tileY(toLat(mid, z), zoom) - ty;
  const ring = ([x0, z0, x1, z1]: number[]) => square(u(x0), v(z0), u(x1), v(z1));
  return vectorTile([
    { name: "landcover", extent: 65536, features: [{ type: 3, tags: { class: "wood" }, rings: [ring(WOOD)] }] },
    { name: "water", extent: 65536, features: [{ type: 3, tags: { class: "lake" }, rings: [ring(LAKE)] }] },
    { name: "landuse", extent: 65536, features: [{ type: 3, tags: { class: "residential" }, rings: [ring(TOWN)] }] },
    { name: "building", extent: 65536, features: [{ type: 3, tags: { render_height: 8 }, rings: HOUSES.map(ring) }] },
  ]);
}
const within = ([x0, z0, x1, z1]: number[], x: number, z: number) => x >= x0 && x < x1 && z >= z0 && z < z1;
/** Where the world's trees stand. */
function treesOf(world: World): Vector3[] {
  const out: Vector3[] = [];
  const m = new Matrix4();
  for (const wood of world.group.children.filter((c): c is InstancedMesh => c instanceof InstancedMesh)) {
    for (let i = 0; i < wood.count; i++) {
      wood.getMatrixAt(i, m);
      out.push(new Vector3().setFromMatrixPosition(m));
    }
  }
  return out;
}

it("places a course's world from the map: a wood, a village and water where they are (#436)", async () => {
  const places = vi.fn(async (zoom: number, x: number, y: number) => country(zoom, x, y));
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places))!;
  expect(world.places.source).toBe("osm");
  // The tiles of places are asked at their own zoom, once each.
  expect(places).toHaveBeenCalledWith(14, expect.any(Number), expect.any(Number));
  expect(world.stats.placeTiles).toBe(places.mock.calls.length);
  expect(world.stats.placeTiles).toBeGreaterThan(0);
  expect(world.places.coverAt(-150, -250)).toBe(Cover.Wood);
  expect(world.places.coverAt(-100, 250)).toBe(Cover.Water);
  expect(world.places.coverAt(150, 80)).toBe(Cover.Town);
  expect(world.places.coverAt(150, -250)).toBe(Cover.None);

  // The village: its six houses, each once whatever tiles told of it, drawn and casting shadows.
  expect(world.places.buildings.length).toBe(6);
  expect(world.stats.buildings).toBe(6);
  const cast = world.group.children.filter((c) => c instanceof Mesh && !(c instanceof InstancedMesh) && c.castShadow) as Mesh[];
  expect(cast.length).toBe(1);
  const blocks = cast[0].geometry;
  blocks.computeBoundingBox();
  expect(blocks.boundingBox!.min.x).toBeCloseTo(40, 0);
  expect(blocks.boundingBox!.max.x).toBeCloseTo(252, 0);
  // On the ground at 500 m, 8 m high.
  expect(blocks.boundingBox!.max.y).toBeCloseTo(508, 0);
  expect(blocks.boundingBox!.min.y).toBeLessThan(500);

  // The trees: thick in the wood, none in the lake nor in a house, few on the open ground.
  const trees = treesOf(world);
  expect(trees.length).toBe(world.stats.trees);
  const inWood = trees.filter((t) => within(WOOD, t.x, t.z)).length;
  const open = trees.filter((t) => within([0, -400, 300, -100], t.x, t.z)).length;
  // 90 000 m² of wood in cells of 121 m²: some 740 cells, well over half of them planted.
  expect(inWood).toBeGreaterThan(350);
  expect(open).toBeLessThan(80);
  expect(trees.filter((t) => within(LAKE, t.x, t.z)).length).toBe(0);
  expect(trees.filter((t) => HOUSES.some((h) => within(h, t.x, t.z))).length).toBe(0);
  world.dispose();
});

it("places the world from the terrain alone where the map is not asked or tells nothing", async () => {
  const unasked = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}))!;
  expect(unasked.places.source).toBe("terrain");
  expect(unasked.stats.placeTiles).toBe(0);
  expect(unasked.stats.buildings).toBe(0);
  expect(unasked.ground.places).toBe(unasked.places);
  unasked.dispose();
  // Not allowed, or offline: no tile comes. And what comes is no tile.
  for (const nothing of [async () => null, async () => new TextEncoder().encode("Bad gateway")]) {
    const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, nothing))!;
    expect(world.places.source).toBe("terrain");
    expect(world.stats.buildings).toBe(0);
    expect(world.stats.trees).toBeGreaterThan(100);
    world.dispose();
  }
});

it("stops among the buildings when the view is gone", async () => {
  let seen: World | null = null;
  const gone = () => (seen?.stats.buildings ?? 0) > 0;
  expect(await buildWorld(course(500), tilesAt(500), 1, gone, (w) => (seen = w), async (zoom, x, y) => country(zoom, x, y))).toBeNull();
  // The houses were in; no piece of the road yet.
  expect(seen!.stats.buildings).toBe(6);
  expect(seen!.stats.chunks).toBe(0);
});

/** The ground's meshes that carry colours: the far hills first, then the squares and the verges. */
function grounds(world: World): Mesh[] {
  const all = world.group.children.filter((c): c is Mesh => c instanceof Mesh && !(c instanceof InstancedMesh) && !c.castShadow && c.geometry.hasAttribute("color"));
  return all.filter((m) => m.material === all[0].material);
}

it("asks for the places as far out as the ground is drawn, and lets the terrain tell where no tile came", async () => {
  const tileOf = (x: number, z: number) => `${Math.floor(tileX(toLon(mid, x), 14))}/${Math.floor(tileY(toLat(mid, z), 14))}`;
  const home = tileOf(150, 0);
  const asked = new Set<string>();
  const places = async (zoom: number, x: number, y: number) => {
    asked.add(`${x}/${y}`);
    // Only the tile the road is in comes.
    return `${x}/${y}` === home ? country(zoom, x, y) : null;
  };
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places))!;
  // 1500 m to each side of the road: the ground's own corridor.
  for (const z of [-1450, -1000, 0, 1000, 1450]) for (const x of [-1450, 0, 300, 1750]) expect(asked.has(tileOf(x, z))).toBe(true);
  expect(world.stats.placeTiles).toBe(1);
  expect(world.places.source).toBe("osm");
  // In the tile that came the map is believed: open ground where it tells of nothing.
  expect(world.places.mapped(150, -250)).toBe(true);
  expect(world.places.coverAt(150, -250)).toBe(Cover.None);
  // Elsewhere the terrain tells: a wood or a meadow at 500 m, never nothing.
  let far = 0;
  for (let x = -20000; x <= 20000; x += 2500) {
    for (let z = -20000; z <= 20000; z += 2500) {
      if (world.places.mapped(x, z)) continue;
      far++;
      expect([Cover.Wood, Cover.Meadow]).toContain(world.places.coverAt(x, z));
    }
  }
  expect(far).toBeGreaterThan(200);
  world.dispose();
});

it("colours the ground by its cover, the squares by the road and the far hills alike", async () => {
  // A wood over all the country north of the road, whatever tile tells of it.
  const wooded = async (zoom: number, tx: number, ty: number) => {
    const u = (x: number) => tileX(toLon(mid, x), zoom) - tx;
    const v = (z: number) => tileY(toLat(mid, z), zoom) - ty;
    return vectorTile([{ name: "landcover", extent: 65536, features: [{ type: 3, tags: { class: "wood" }, rings: [square(u(-9000), v(-9000), u(9000), v(-200))] }] }]);
  };
  const plain = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}))!;
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, wooded))!;
  const before = grounds(plain);
  const after = grounds(world);
  expect(after.length).toBe(before.length);
  expect(after.length).toBeGreaterThan(2);
  /** Of a mesh's corners in the wood: how many, and how many are darker than without the map. */
  const darker = (i: number) => {
    const p = after[i].geometry.getAttribute("position");
    const was = before[i].geometry.getAttribute("color");
    const now = after[i].geometry.getAttribute("color");
    let inWood = 0;
    let dark = 0;
    for (let k = 0; k < p.count; k++) {
      if (Math.abs(p.getX(k)) > 1400 || p.getZ(k) > -300 || p.getZ(k) < -1400) continue;
      inWood++;
      const sum = (c: typeof now) => c.getX(k) + c.getY(k) + c.getZ(k);
      // Never lighter: where the terrain had a wood of its own, the same.
      expect(sum(now)).toBeLessThanOrEqual(sum(was) + 1e-6);
      if (sum(now) < sum(was) - 0.02) dark++;
    }
    return { inWood, dark };
  };
  // The far hills.
  const hills = darker(0);
  expect(hills.inWood).toBeGreaterThan(3);
  expect(hills.dark).toBeGreaterThan(hills.inWood * 0.25);
  // The squares by the road.
  const squares = after.slice(1).map((_, i) => darker(i + 1)).filter((s) => s.inWood > 0);
  expect(squares.length).toBeGreaterThan(0);
  const all = squares.reduce((sum, s) => ({ inWood: sum.inWood + s.inWood, dark: sum.dark + s.dark }), { inWood: 0, dark: 0 });
  expect(all.dark).toBeGreaterThan(all.inWood * 0.25);
  plain.dispose();
  world.dispose();
});

it("draws the buildings in pieces of the country, each its own shape", async () => {
  // Two houses 500 m apart along the road's line: on either side of a piece's edge.
  const two = async (zoom: number, tx: number, ty: number) => {
    const u = (x: number) => tileX(toLon(mid, x), zoom) - tx;
    const v = (z: number) => tileY(toLat(mid, z), zoom) - ty;
    const house = (x: number) => square(u(x), v(30), u(x + 12), v(44));
    return vectorTile([{ name: "building", extent: 65536, features: [{ type: 3, tags: {}, rings: [house(100), house(600)] }] }]);
  };
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, two))!;
  expect(world.stats.buildings).toBe(2);
  const cast = world.group.children.filter((c) => c instanceof Mesh && !(c instanceof InstancedMesh) && c.castShadow);
  expect(cast.length).toBe(2);
  world.dispose();
});

it("gives the browser its frames while the tiles of places are read", async () => {
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 20));
  const frames = vi.fn((f: FrameRequestCallback) => {
    setTimeout(() => f(clock));
    return 1;
  });
  vi.stubGlobal("requestAnimationFrame", frames);
  const before = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}))!;
  const without = frames.mock.calls.length;
  frames.mockClear();
  // No houses in these tiles: the build itself is as long as without them.
  const empty = async () => vectorTile([{ name: "water", features: [] }]);
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, empty))!;
  vi.unstubAllGlobals();
  // A frame after each tile read, over those the rest of the build takes.
  expect(world.stats.placeTiles).toBeGreaterThan(0);
  expect(frames.mock.calls.length).toBe(without + world.stats.placeTiles);
  before.dispose();
  world.dispose();
});

it("stops when the view closes in a frame given while the places are read", async () => {
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 20));
  let closed = false;
  let frames = 0;
  // The terrain's tiles need no frame: the first one is given among the tiles of places.
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => {
    frames++;
    closed = true;
    setTimeout(() => f(clock));
    return 1;
  });
  const ready = vi.fn();
  const built = await buildWorld(course(500), tilesAt(500), 1, () => closed, ready, async (zoom, x, y) => country(zoom, x, y));
  vi.unstubAllGlobals();
  expect(built).toBeNull();
  // Nothing was handed to a view that is gone.
  expect(ready).not.toHaveBeenCalled();
  expect(frames).toBeGreaterThan(0);
});
