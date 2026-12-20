// @vitest-environment happy-dom
import { BackSide, type BufferGeometry, Color, InstancedMesh, Matrix4, Mesh, type MeshBasicMaterial, type MeshLambertMaterial, Vector3 } from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { buildWorld, type World } from "./buildWorld";
import { square, vectorTile } from "../../../test/vectorTile";
import { TILE } from "./dem";
import { frameAt, tileX, tileY, toLat, toLon } from "./geo";
import { Cover } from "./places";
import { builtModels } from "../../../test/glb";
import { readModels } from "./models";
import { bared } from "./seasons";
import { SNOW } from "./ground";
import { NATURAL, STYLES, type Rgb, type Style } from "./style";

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
  // But for the lamps, the far hills, and a road and a verge to every chunk.
  const tiles = world.group.children.length - 2 - 2 * world.stats.chunks;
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
  // The road is told how wet it is, and the sky it mirrors (#439): every piece of it, and a colour of its own.
  const wet = roads.map((r) => (r.material as unknown as { userData: { wet: { wet: { value: number }; wetSky: { value: Color }; rain: { value: { toArray(): number[] } } } } }).userData.wet);
  expect(wet[1]).toBe(wet[0]);
  expect(wet[0].wet.value).toBe(0);
  const sky = new Color(0.2, 0.4, 0.6);
  world.wet(0.7, sky);
  expect([wet[0].wet.value, wet[0].wetSky.value.toArray()]).toEqual([0.7, sky.toArray()]);
  // And how much of the rain lands on it, with the rain's clock (#518): none unless told.
  expect(wet[0].rain.value.toArray()).toEqual([0, 0]);
  world.wet(0.7, sky, 0.5, 12.25);
  expect(wet[0].rain.value.toArray()).toEqual([0.5, 12.25]);
  expect(wet[0].wetSky.value).not.toBe(sky);
  world.wet(0, new Color(0, 0, 0));
  expect([wet[0].wet.value, wet[0].wetSky.value.getHexString()]).toEqual([0, "000000"]);
  const span = (m: Mesh) => {
    m.geometry.computeBoundingBox();
    return m.geometry.boundingBox!;
  };
  // 320 m a piece: the second begins at the station the first ends with.
  expect(span(roads[0]).max.x - span(roads[0]).min.x).toBeCloseTo(320, 0);
  expect(span(roads[1]).min.x).toBeCloseTo(span(roads[0]).max.x, 3);
  world.dispose();
});

it("draws one road for a course ridden there and back: the way back has no asphalt and no verge of its own (#476)", async () => {
  /** 600 m east, and back `aside` metres to the south. */
  const thereAndBack = (aside: number): CourseSample[] => {
    const out = course(500);
    const back = out.map((_, i) => ({ ...out[60 - i], lat: 45 - aside / 111_320, distance_m: 600 + aside + i * 10 }));
    return [...out, ...back];
  };
  const roadsOf = (world: World) => world.group.children.filter((c) => c instanceof Mesh && (c.material as { map?: unknown }).map) as Mesh[];
  const long = (meshes: Mesh[]) => meshes.reduce((sum, m) => sum + (m.geometry.getAttribute("position").count / 2 - 1) * 5, 0);
  // 60 m aside the way back is another road: 1.2 km of asphalt.
  const two = (await buildWorld(thereAndBack(60), tilesAt(500), 4, () => false, () => {}))!;
  expect(long(roadsOf(two))).toBeGreaterThan(1200);
  const verges = (world: World) => world.group.children.filter((c) => c instanceof Mesh && !(c instanceof InstancedMesh) && c.geometry.getAttribute("position").count % 16 === 0 && c.geometry.getAttribute("position").count <= 65 * 16).length;
  // 8 m aside it is the same road: its asphalt, and a few steps of the way back's at the turn.
  const one = (await buildWorld(thereAndBack(8), tilesAt(500), 4, () => false, () => {}))!;
  expect(long(roadsOf(one))).toBeGreaterThan(600);
  expect(long(roadsOf(one))).toBeLessThan(700);
  expect(one.road.joined[one.road.n - 20]).toBe(1);
  expect(verges(one)).toBeLessThan(verges(two));
  expect(one.stats.triangles).toBeLessThan(two.stats.triangles);
  // And half the lamps: the way out's light the road.
  expect(one.lamps.count).toBeLessThan(two.lamps.count * 0.7);
  two.dispose();
  one.dispose();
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
  const asphalt = world.group.children.map((c) => (c as Mesh).material as { map?: { addEventListener: (type: string, f: () => void) => void } | null }).find((m) => m?.map)!;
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
/** A town's long houses beyond the village, the height of none told: metres as the rest. */
const FLATS = [[40, 120, 100, 132], [120, 120, 190, 133], [40, 160, 110, 172]];
const FLATS_TOWN = [20, 100, 290, 190];
function country(zoom: number, tx: number, ty: number, flats: number[][] = []): Uint8Array {
  const u = (x: number) => tileX(toLon(mid, x), zoom) - tx;
  const v = (z: number) => tileY(toLat(mid, z), zoom) - ty;
  const ring = ([x0, z0, x1, z1]: number[]) => square(u(x0), v(z0), u(x1), v(z1));
  return vectorTile([
    { name: "landcover", extent: 65536, features: [{ type: 3, tags: { class: "wood" }, rings: [ring(WOOD)] }] },
    { name: "water", extent: 65536, features: [{ type: 3, tags: { class: "lake" }, rings: [ring(LAKE)] }] },
    { name: "landuse", extent: 65536, features: [{ type: 3, tags: { class: "residential" }, rings: [ring(TOWN), ...(flats.length > 0 ? [ring(FLATS_TOWN)] : [])] }] },
    { name: "building", extent: 65536, features: [{ type: 3, tags: { render_height: 8 }, rings: HOUSES.map(ring) }, ...(flats.length > 0 ? [{ type: 3, tags: {}, rings: flats.map(ring) }] : [])] },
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
  // The blocks are the ground's: cut at the water with it (#454).
  expect((cast[0].material as { clippingPlanes: unknown[] | null }).clippingPlanes).toHaveLength(1);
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
  // The houses were in, and nothing was built after them.
  expect(seen!.stats.buildings).toBe(6);
  const whole = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, async (zoom, x, y) => country(zoom, x, y)))!;
  expect(seen!.group.children.length).toBeLessThan(whole.group.children.length);
  whole.dispose();
});

it("builds the world from where the rider is, the road under the wheels first (#508)", async () => {
  /** 3 km east: ten stretches of the road. */
  const long: CourseSample[] = Array.from({ length: 301 }, (_, i) => ({ distance_m: i * 10, lat: 45, lon: 7 + (i * 10) / 78_710, elevation_m: 500, grade_pct: 0 }));
  /** The first stretch of the road built with the rider at `at`: where it is along the course, metres east. */
  const first = async (rider?: () => number) => {
    let seen: World | null = null;
    const gone = () => (seen?.stats.chunks ?? 0) > 0;
    expect(await buildWorld(long, tilesAt(500), 1, gone, (w) => (seen = w), null, {}, rider)).toBeNull();
    // The road's ribbon is the one mesh 6 m wide.
    const ribbons = seen!.group.children.filter((c): c is Mesh => {
      if (!(c instanceof Mesh) || c instanceof InstancedMesh) return false;
      c.geometry.computeBoundingBox();
      const box = c.geometry.boundingBox!;
      return box.max.z - box.min.z < 7;
    });
    expect(ribbons.length).toBe(1);
    const box = ribbons[0].geometry.boundingBox!;
    // The ground under it was built before it: under both its ends, whichever squares they are in.
    const grounds = seen!.group.children
      .filter((c): c is Mesh => c instanceof Mesh && !(c instanceof InstancedMesh) && c !== ribbons[0])
      .map((c) => {
        c.geometry.computeBoundingBox();
        return c.geometry.boundingBox!;
      })
      // A square of the ground is wide both ways; the far hills are wider than any square, and a verge is narrow.
      .filter((b) => b.max.z - b.min.z > 100 && b.max.x - b.min.x <= 1024 + 1);
    for (const x of [box.min.x, box.max.x]) expect(grounds.some((g) => g.min.x <= x + 0.01 && g.max.x >= x - 0.01 && g.min.z <= 0 && g.max.z >= 0)).toBe(true);
    return { from: box.min.x - seen!.road.x[0], to: box.max.x - seen!.road.x[0] };
  };
  // Told nothing, from the course's start: the stretch the place 150 m ahead is in.
  const atStart = await first();
  expect(atStart.from).toBeCloseTo(0, 0);
  expect(atStart.to).toBeCloseTo(320, 0);
  // With the rider 2 km in: the stretch they look at, not the first.
  const midway = await first(() => 2000);
  expect(midway.from).toBeLessThanOrEqual(2150);
  expect(midway.to).toBeGreaterThanOrEqual(2150);
  expect(midway.to - midway.from).toBeCloseTo(320, 0);
  // Past the course's end the last stretch.
  const past = await first(() => 9000);
  expect(past.to).toBeCloseTo(3000, 0);
});

it("builds the ground under a stretch of the road with it, where the stretch runs on into another square (#508)", async () => {
  // 3 km east: the squares of the ground are 1024 m, so some stretch of 320 m crosses from one into the next.
  const long: CourseSample[] = Array.from({ length: 301 }, (_, i) => ({ distance_m: i * 10, lat: 45, lon: 7 + (i * 10) / 78_710, elevation_m: 500, grade_pct: 0 }));
  // From the start, where a stretch's far end is in the square farther from the rider, and from the far end,
  // where its near end is.
  for (const at of [0, 3000]) {
    let seen: World | null = null;
    let checked = 0;
    let crossing = 0;
    const gone = () => {
      if (!seen) return false;
      const boxes = seen.group.children
        .filter((c): c is Mesh => c instanceof Mesh && !(c instanceof InstancedMesh))
        .map((c) => {
          c.geometry.computeBoundingBox();
          return c.geometry.boundingBox!;
        });
      const ribbons = boxes.filter((b) => b.max.z - b.min.z < 7);
      const grounds = boxes.filter((b) => b.max.z - b.min.z > 100 && b.max.x - b.min.x <= 1024 + 1);
      // Every stretch of the road that stands, stands on ground from end to end, at every moment of the build.
      for (const ribbon of ribbons.slice(checked)) {
        for (const x of [ribbon.min.x, ribbon.max.x]) expect(grounds.some((g) => g.min.x <= x + 0.01 && g.max.x >= x - 0.01)).toBe(true);
        if (Math.floor(ribbon.min.x / 1024) !== Math.floor(ribbon.max.x / 1024)) crossing++;
      }
      checked = ribbons.length;
      return false;
    };
    const world = (await buildWorld(long, tilesAt(500), 1, gone, (w) => (seen = w), null, {}, () => at))!;
    expect(checked).toBe(world.stats.chunks);
    expect(crossing).toBeGreaterThan(0);
    world.dispose();
  }
});

it("builds the block of buildings near the rider before one far off, on its ground (#508)", async () => {
  // Two houses 2.4 km apart along a course of 3 km: each in a block of its own.
  const long: CourseSample[] = Array.from({ length: 301 }, (_, i) => ({ distance_m: i * 10, lat: 45, lon: 7 + (i * 10) / 78_710, elevation_m: 500, grade_pct: 0 }));
  const middle = frameAt(45, 7 + 1500 / 78_710);
  const village = (zoom: number, tx: number, ty: number): Uint8Array => {
    const u = (x: number) => tileX(toLon(middle, x), zoom) - tx;
    const v = (z: number) => tileY(toLat(middle, z), zoom) - ty;
    const house = (x: number) => square(u(x), v(30), u(x + 12), v(42));
    return vectorTile([{ name: "building", extent: 65536, features: [{ type: 3, tags: { render_height: 8 }, rings: [house(-1200), house(1200)] }] }]);
  };
  for (const [at, near] of [
    [0, -1200],
    [2900, 1200],
  ]) {
    let seen: World | null = null;
    const gone = () => (seen?.stats.buildings ?? 0) > 0;
    expect(await buildWorld(long, tilesAt(500), 1, gone, (w) => (seen = w), async (zoom, x, y) => village(zoom, x, y), {}, () => at)).toBeNull();
    // One block stands, the near one, and the ground under it.
    expect(seen!.stats.buildings).toBe(1);
    const boxes = seen!.group.children
      .filter((c): c is Mesh => c instanceof Mesh && !(c instanceof InstancedMesh))
      .map((c) => {
        c.geometry.computeBoundingBox();
        return c.geometry.boundingBox!;
      });
    const block = boxes.filter((b) => b.max.x - b.min.x < 20 && b.max.z - b.min.z < 20);
    expect(block.length).toBe(1);
    expect((block[0].min.x + block[0].max.x) / 2).toBeCloseTo(near + 6, 0);
    expect(boxes.some((b) => b.max.z - b.min.z > 100 && b.max.x - b.min.x <= 1024 + 1 && b.min.x <= near && b.max.x >= near + 12)).toBe(true);
  }
});

it("builds from the course's start when told no place that is a number, and says how long the world took to be ready (#508)", async () => {
  const long: CourseSample[] = Array.from({ length: 301 }, (_, i) => ({ distance_m: i * 10, lat: 45, lon: 7 + (i * 10) / 78_710, elevation_m: 500, grade_pct: 0 }));
  let seen: World | null = null;
  let ready = -1;
  const gone = () => (seen?.stats.chunks ?? 0) > 0;
  expect(await buildWorld(long, tilesAt(500), 1, gone, (w) => ((seen = w), (ready = w.stats.readyMs)), null, {}, () => NaN)).toBeNull();
  const ribbon = seen!.group.children
    .filter((c): c is Mesh => c instanceof Mesh && !(c instanceof InstancedMesh))
    .map((c) => {
      c.geometry.computeBoundingBox();
      return c.geometry.boundingBox!;
    })
    .filter((b) => b.max.z - b.min.z < 7);
  expect(ribbon.length).toBe(1);
  expect(ribbon[0].min.x - seen!.road.x[0]).toBeCloseTo(0, 0);
  // Known when the world is handed over, and no less than the tiles took.
  expect(ready).toBeGreaterThan(0);
  expect(ready).toBeGreaterThanOrEqual(seen!.stats.tilesMs);
});

it("follows the rider while it builds: what is built next is by where they are now (#508)", async () => {
  const long: CourseSample[] = Array.from({ length: 301 }, (_, i) => ({ distance_m: i * 10, lat: 45, lon: 7 + (i * 10) / 78_710, elevation_m: 500, grade_pct: 0 }));
  let seen: World | null = null;
  // At the start until the first stretch stands, then at once 2.5 km on.
  const rider = () => ((seen?.stats.chunks ?? 0) === 0 ? 0 : 2500);
  const gone = () => (seen?.stats.chunks ?? 0) > 1;
  expect(await buildWorld(long, tilesAt(500), 1, gone, (w) => (seen = w), null, {}, rider)).toBeNull();
  const spans = seen!.group.children
    .filter((c): c is Mesh => c instanceof Mesh && !(c instanceof InstancedMesh))
    .map((c) => {
      c.geometry.computeBoundingBox();
      return c.geometry.boundingBox!;
    })
    .filter((box) => box.max.z - box.min.z < 7)
    .map((box) => Math.round(box.min.x - seen!.road.x[0]));
  // The first stretch, then the one about 2.65 km, with nothing of what lies between.
  expect(spans).toEqual([0, 2560]);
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

/** The natural style's models, as built. */
const natural = async () => readModels(await builtModels(NATURAL.models!.file), NATURAL.models!);
const faces = (g: BufferGeometry) => (g.index ? g.index.count : g.getAttribute("position").count) / 3;
const instanced = (world: World) => world.group.children.filter((c): c is InstancedMesh => c instanceof InstancedMesh);
const plainCast = (world: World) => world.group.children.filter((c) => c instanceof Mesh && !(c instanceof InstancedMesh) && c.castShadow) as Mesh[];

it("draws the trees and the houses with a style's models, in detail near the camera only (#437)", async () => {
  const models = await natural();
  const freed = vi.fn();
  models.houses[0].near.addEventListener("dispose", freed);
  const places = async (zoom: number, x: number, y: number) => country(zoom, x, y);
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: NATURAL, models: Promise.resolve(models) }))!;
  // The village's six houses are boxes of a house's size: all six are models, none a block.
  expect(world.stats.buildings).toBe(6);
  expect(world.stats.houses).toBe(6);
  expect(plainCast(world).length).toBe(0);

  const all = instanced(world);
  const nearOf = new Map([...models.conifer, ...models.broadleaf, ...models.houses].map((m) => [m.near, m]));
  const farOf = new Map([...models.conifer, ...models.broadleaf, ...models.houses].map((m) => [m.far, m]));
  const near = all.filter((mesh) => nearOf.has(mesh.geometry));
  const far = all.filter((mesh) => farOf.has(mesh.geometry));
  // Every mesh is of a model of the style, and each near one has its far one, of the same things.
  expect(near.length + far.length).toBe(all.length);
  expect(far.length).toBe(near.length);
  near.forEach((mesh) => {
    const other = all[all.indexOf(mesh) + 1];
    expect(other.geometry).toBe(nearOf.get(mesh.geometry)!.far);
    expect(other.count).toBe(mesh.count);
    const a = new Matrix4();
    const b = new Matrix4();
    mesh.getMatrixAt(mesh.count - 1, a);
    other.getMatrixAt(mesh.count - 1, b);
    expect(a.equals(b)).toBe(true);
  });
  const isHouse = (mesh: InstancedMesh) => models.houses.some((h) => h.near === mesh.geometry || h.far === mesh.geometry);
  const houseMeshes = near.filter(isHouse);
  const treeMeshes = near.filter((mesh) => !isHouse(mesh));
  expect(houseMeshes.reduce((sum, mesh) => sum + mesh.count, 0)).toBe(6);
  expect(treeMeshes.reduce((sum, mesh) => sum + mesh.count, 0)).toBe(world.stats.trees);
  // Every one of the three models of a kind is planted somewhere.
  for (const kind of [models.conifer, models.broadleaf]) {
    for (const model of kind) expect(treeMeshes.some((mesh) => mesh.geometry === model.near)).toBe(true);
  }
  // All cast shadows; the houses take them too.
  expect(all.every((mesh) => mesh.castShadow && !mesh.matrixAutoUpdate)).toBe(true);
  expect(all.filter(isHouse).every((mesh) => mesh.receiveShadow)).toBe(true);
  expect(all.filter((mesh) => !isHouse(mesh)).some((mesh) => mesh.receiveShadow)).toBe(false);
  // What is counted is what is drawn in detail.
  const drawn = near.reduce((sum, mesh) => sum + (mesh.geometry.index!.count / 3) * mesh.count, 0);
  const ground = world.group.children.filter((c) => c instanceof Mesh && !(c instanceof InstancedMesh)).reduce((sum, c) => sum + (c as Mesh).geometry.index!.count / 3, 0);
  expect(drawn).toBeGreaterThan(10_000);
  expect(world.stats.triangles).toBe(ground + drawn);

  // A house stands on its building: the village runs from x = 40 to x = 252.
  const m = new Matrix4();
  const spots: Vector3[] = [];
  for (const mesh of houseMeshes) {
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, m);
      spots.push(new Vector3().setFromMatrixPosition(m));
    }
  }
  expect(spots.map((p) => Math.round(p.x)).sort((a, b) => a - b)).toEqual([46, 86, 126, 166, 206, 246]);
  expect(spots.every((p) => Math.round(p.z) === 37 && Math.abs(p.y - 500) < 0.5)).toBe(true);

  // Before the first look: in detail. By the camera: in detail.
  const pairs = near.map((mesh) => ({ mesh, other: all[all.indexOf(mesh) + 1], house: isHouse(mesh) }));
  expect(pairs.every((p) => p.mesh.visible && !p.other.visible)).toBe(true);
  const village = pairs.find((p) => p.house)!;
  const { center, radius } = village.mesh.boundingSphere!;
  world.look(center.x, center.z);
  expect(village.mesh.visible).toBe(true);
  expect(village.other.visible).toBe(false);
  // 250 m from the houses' edge, not from their middle: plain beyond.
  world.look(center.x + radius + 245, center.z);
  expect([village.mesh.visible, village.other.visible]).toEqual([true, false]);
  world.look(center.x + radius + 255, center.z);
  expect([village.mesh.visible, village.other.visible]).toEqual([false, true]);
  // A wood: in detail to 150 m, plain to 2600 m, then not at all. A house is seen from any distance.
  const wood = pairs.find((p) => !p.house)!;
  const at = wood.mesh.boundingSphere!;
  world.look(at.center.x + at.radius + 145, at.center.z);
  expect([wood.mesh.visible, wood.other.visible]).toEqual([true, false]);
  world.look(at.center.x + at.radius + 155, at.center.z);
  expect([wood.mesh.visible, wood.other.visible]).toEqual([false, true]);
  world.look(at.center.x + at.radius + 2595, at.center.z);
  expect([wood.mesh.visible, wood.other.visible]).toEqual([false, true]);
  world.look(at.center.x + at.radius + 2605, at.center.z);
  expect([wood.mesh.visible, wood.other.visible]).toEqual([false, false]);
  world.look(60_000, 0);
  expect(pairs.filter((p) => !p.house).some((p) => p.mesh.visible || p.other.visible)).toBe(false);
  expect(pairs.filter((p) => p.house).every((p) => !p.mesh.visible && p.other.visible)).toBe(true);

  const gone = vi.fn();
  for (const mesh of all) mesh.addEventListener("dispose", gone);
  world.dispose();
  expect(gone).toHaveBeenCalledTimes(all.length);
  // The models are the world's to let go.
  expect(freed).toHaveBeenCalledTimes(1);
});

it("leaves as a block a building no house of the style fits, beside one that a house does", async () => {
  // A house of 12 m by 14 m, a hall of 60 m by 14 m, and an L.
  const mixed = async (zoom: number, tx: number, ty: number) => {
    const u = (x: number) => tileX(toLon(mid, x), zoom) - tx;
    const v = (z: number) => tileY(toLat(mid, z), zoom) - ty;
    const ell = [u(300), v(30), u(320), v(30), u(320), v(38), u(308), v(38), u(308), v(50), u(300), v(50)];
    return vectorTile([{ name: "building", extent: 65536, features: [{ type: 3, tags: { render_height: 6 }, rings: [square(u(100), v(30), u(112), v(44)), square(u(160), v(30), u(220), v(44)), ell] }] }]);
  };
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, mixed, { models: natural() }))!;
  expect(world.stats.buildings).toBe(3);
  expect(world.stats.houses).toBe(1);
  const blocks = plainCast(world);
  expect(blocks.length).toBe(1);
  blocks[0].geometry.computeBoundingBox();
  expect(blocks[0].geometry.boundingBox!.min.x).toBeCloseTo(160, 0);
  expect(blocks[0].geometry.boundingBox!.max.x).toBeCloseTo(320, 0);
  world.dispose();
});

it("draws by rule, as before, without a style's models or with ones that could not be read", async () => {
  const places = async (zoom: number, x: number, y: number) => country(zoom, x, y);
  const plain = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places))!;
  const looks = [() => ({ models: null }), () => ({ models: Promise.resolve(null) }), () => ({ models: Promise.reject(new Error("no such file")) }), () => ({ style: NATURAL })];
  for (const look of looks) {
    const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, look()))!;
    expect(world.stats.houses).toBe(0);
    expect(world.stats.buildings).toBe(6);
    expect(plainCast(world).length).toBe(1);
    expect(world.stats.trees).toBe(plain.stats.trees);
    expect(world.stats.triangles).toBe(plain.stats.triangles);
    // Two trees, each in one detail: one mesh a kind a piece, shown or not.
    const woods = instanced(world);
    expect(new Set(woods.map((w) => w.geometry)).size).toBe(2);
    expect(woods.length).toBe(instanced(plain).length);
    world.look(world.road.x[0], world.road.z[0]);
    expect(woods.every((w) => w.visible)).toBe(true);
    world.look(60_000, 0);
    expect(woods.some((w) => w.visible)).toBe(false);
    world.dispose();
  }
  plain.dispose();
});

it("lets a style's models go when the view is gone before the world stands", async () => {
  const freed = vi.fn();
  const mine = async () => {
    const models = await natural();
    models.conifer[0].near.addEventListener("dispose", freed);
    return models;
  };
  // Gone from the start.
  expect(await buildWorld(course(500), tilesAt(500), 1, () => true, () => {}, null, { models: mine() })).toBeNull();
  expect(freed).toHaveBeenCalledTimes(1);

  // Gone in a frame given while the places are read.
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 20));
  let closed = false;
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => {
    closed = true;
    setTimeout(() => f(clock));
    return 1;
  });
  const built = await buildWorld(course(500), tilesAt(500), 1, () => closed, () => {}, async (zoom, x, y) => country(zoom, x, y), { models: mine() });
  vi.unstubAllGlobals();
  expect(built).toBeNull();
  expect(freed).toHaveBeenCalledTimes(2);

  // Gone among the meshes: with the world.
  let seen: World | null = null;
  expect(await buildWorld(course(500), tilesAt(500), 1, () => seen !== null, (w) => (seen = w), null, { models: mine() })).toBeNull();
  expect(freed).toHaveBeenCalledTimes(3);
});

it("colours the ground and the blocks as the style says", async () => {
  const red: Rgb = [1, 0, 0];
  const style: Style = {
    ...NATURAL,
    ground: Object.fromEntries(Object.keys(NATURAL.ground).map((key) => [key, red])) as unknown as Style["ground"],
    buildings: { ...NATURAL.buildings, walls: [[0, 0, 1]], roofLow: [0, 1, 0], roofHigh: [1, 1, 1], tints: [[1, 1, 1]] },
    models: null,
  };
  const places = async (zoom: number, x: number, y: number) => country(zoom, x, y);
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style }))!;
  expect(world.ground.palette).toBe(style.ground);
  const meshes = world.group.children.filter((c) => c instanceof Mesh && !(c instanceof InstancedMesh)) as Mesh[];
  let ground = 0;
  for (const mesh of meshes) {
    const color = mesh.geometry.getAttribute("color");
    if (!color) continue;
    const parts = [...color.array];
    if (mesh.castShadow) {
      // The blocks: blue walls, darker by the ground and lighter in the coping, under green roofs.
      const seen = new Set<string>();
      for (let i = 0; i < parts.length; i += 3) seen.add(parts.slice(i, i + 3).map((p) => Math.round(p * 100) / 100).join());
      expect([...seen].sort()).toEqual(["0,0,0.82", "0,0,1", "0,0,1.1", "0,1,0"]);
      continue;
    }
    // The squares, the far hills, the verges: a palette of one red is red everywhere.
    ground++;
    for (let i = 0; i < parts.length; i += 3) expect(parts.slice(i, i + 3)).toEqual([1, 0, 0]);
  }
  expect(ground).toBeGreaterThan(5);
  world.dispose();
});

it("plants a conifer's model where a conifer grows and a broadleaf's where a broadleaf does", async () => {
  // Down low most trees are broadleaves (15 in 100 conifers), at 1400 m nearly all are conifers (95).
  const share = async (height: number) => {
    const models = await natural();
    const world = (await buildWorld(course(height), tilesAt(height), 1, () => false, () => {}, null, { models: Promise.resolve(models) }))!;
    let conifers = 0;
    for (const mesh of instanced(world)) if (models.conifer.some((m) => m.near === mesh.geometry)) conifers += mesh.count;
    const out = conifers / world.stats.trees;
    expect(world.stats.trees).toBeGreaterThan(100);
    world.dispose();
    return out;
  };
  expect(await share(300)).toBeLessThan(0.3);
  expect(await share(1400)).toBeGreaterThan(0.85);
});

it("tints the houses and the trees, and paints the road, as the style says", async () => {
  const style: Style = {
    ...NATURAL,
    buildings: { ...NATURAL.buildings, tints: [[1, 0, 0]] },
    trees: { tint: [[0, 0, 1], [0, 0, 1]] },
    road: { asphalt: "#102030", line: "#ffee00" },
  };
  const painted: string[] = [];
  const ctx = { fillStyle: "", fillRect: () => painted.push(ctx.fillStyle) };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  const models = await natural();
  const places = async (zoom: number, x: number, y: number) => country(zoom, x, y);
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style, models: Promise.resolve(models) }))!;
  expect(painted[0]).toBe("#102030");
  expect(painted[painted.length - 1]).toBe("#ffee00");
  const tint = new Color();
  let houses = 0;
  let trees = 0;
  for (const mesh of instanced(world)) {
    const house = models.houses.some((h) => h.near === mesh.geometry || h.far === mesh.geometry);
    for (let i = 0; i < mesh.count; i++) {
      mesh.getColorAt(i, tint);
      expect(tint.toArray()).toEqual(house ? [1, 0, 0] : [0, 0, 1]);
      if (house) houses++;
      else trees++;
    }
  }
  expect(houses).toBe(12);
  expect(trees).toBe(world.stats.trees * 2);
  world.dispose();
});

it("refuses a style that lacks what the world is drawn with, and lets its models go", async () => {
  const freed = vi.fn();
  const models = await natural();
  models.conifer[0].near.addEventListener("dispose", freed);
  const fetchTile = tilesAt(500);
  const broken = { ...NATURAL, id: "broken", sea: "wet", buildings: { ...NATURAL.buildings, tints: [] } } as Style;
  await expect(buildWorld(course(500), fetchTile, 1, () => false, () => {}, null, { style: broken, models: Promise.resolve(models) })).rejects.toThrow('The style "broken" lacks sea, buildings.tints');
  // Before a tile is asked for.
  expect(fetchTile).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(freed).toHaveBeenCalledTimes(1);
  // With no models, or ones that could not be read, there is nothing to let go.
  await expect(buildWorld(course(500), fetchTile, 1, () => false, () => {}, null, { style: broken })).rejects.toThrow("lacks sea");
  await expect(buildWorld(course(500), fetchTile, 1, () => false, () => {}, null, { style: broken, models: Promise.reject(new Error("no file")) })).rejects.toThrow("lacks sea");
});

it("draws by rule the kind of tree a style has no model of, beside the kind it has", async () => {
  const count = async (empty: "conifer" | "broadleaf" | null) => {
    const models = await natural();
    const mine = empty ? { ...models, [empty]: [] } : models;
    const world = (await buildWorld(course(900), tilesAt(900), 1, () => false, () => {}, null, { models: Promise.resolve(mine) }))!;
    const of = { conifer: 0, broadleaf: 0, ruled: 0 };
    const ruled = new Set<unknown>();
    for (const mesh of instanced(world)) {
      const kind = models.conifer.some((m) => m.near === mesh.geometry) ? "conifer" : models.broadleaf.some((m) => m.near === mesh.geometry) ? "broadleaf" : null;
      if (kind) of[kind] += mesh.count;
      else if (![...models.conifer, ...models.broadleaf].some((m) => m.far === mesh.geometry)) {
        of.ruled += mesh.count;
        ruled.add(mesh.geometry);
      }
    }
    // All of the trees are drawn, whatever with.
    expect(of.conifer + of.broadleaf + of.ruled).toBe(world.stats.trees);
    const gone = vi.fn();
    for (const g of ruled) (g as Mesh["geometry"]).addEventListener("dispose", gone);
    world.dispose();
    expect(gone).toHaveBeenCalledTimes(ruled.size);
    return { ...of, shapes: ruled.size };
  };
  const all = await count(null);
  expect(all.ruled).toBe(0);
  expect(all.conifer).toBeGreaterThan(50);
  expect(all.broadleaf).toBeGreaterThan(50);
  // Halfway up there are both kinds: each in turn is the rule's one tree, the other the style's.
  expect(await count("conifer")).toEqual({ conifer: 0, broadleaf: all.broadleaf, ruled: all.conifer, shapes: 1 });
  expect(await count("broadleaf")).toEqual({ conifer: all.conifer, broadleaf: 0, ruled: all.broadleaf, shapes: 1 });
});

it("cuts the ground at the water's sheet, 0.3 m over the sea's level, wherever the sea is (#454)", async () => {
  const cut = async (height: number) => {
    const world = (await buildWorld(course(height), tilesAt(height), 1, () => false, () => {}))!;
    type Cut = { clippingPlanes: { normal: Vector3; constant: number }[] | null; map?: unknown };
    const meshes = world.group.children.filter((c): c is Mesh => c instanceof Mesh && !(c instanceof InstancedMesh));
    const cuts = meshes.filter((m) => (m.material as Cut).clippingPlanes);
    // The far hills, the squares and the verges: one material, one cut. The road and the trees are not cut.
    expect(cuts.length).toBeGreaterThan(2);
    expect(new Set(cuts.map((m) => m.material)).size).toBe(1);
    expect(cuts.some((m) => (m.material as Cut).map)).toBe(false);
    // All but the road's own pieces: the verges beside them are cut too.
    expect(world.stats.chunks).toBeGreaterThan(0);
    expect(meshes.length - cuts.length).toBe(world.stats.chunks);
    const planes = (cuts[0].material as Cut).clippingPlanes!;
    expect(planes.length).toBe(1);
    const [plane] = planes;
    // What is kept is what is over the plane: up is the kept side.
    expect(plane.normal.toArray()).toEqual([0, 1, 0]);
    world.dispose();
    return [world.ground.sea, -plane.constant];
  };
  expect(await cut(500)).toEqual([0, 0.3]);
  // A polder: the sea, and the cut with it, well under the land.
  const [sea, level] = await cut(-3);
  expect(sea).toBe(-15);
  expect(level).toBeCloseTo(-14.7, 6);
});

it("stands the lamps along the world's road, of the style's light, unlit until told, and frees them with the world (#438)", async () => {
  const seen: number[] = [];
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, (w) => seen.push(w.lamps.count), null, { style: { ...NATURAL, lamps: { light: "#ff0000" } } }))!;
  // 600 m of road: a lamp every 45 m. They are there when the world is handed over.
  expect(world.lamps.count).toBe(13);
  expect(seen).toEqual([13]);
  expect(world.group.children).toContain(world.lamps.group);
  expect(world.lamps.group.visible).toBe(false);
  world.lamps.lit(1);
  const head = (world.lamps.group.children[1] as Mesh).material as unknown as { color: Color };
  expect(head.color.getHexString()).toBe("ff0000");
  const gone = vi.fn();
  world.lamps.group.children[0].addEventListener("dispose", gone);
  world.dispose();
  expect(gone).toHaveBeenCalledTimes(1);
});

it("dresses the world for the season: the ground's colours and snow, bare and snowy trees in winter, coloured leaves in autumn (#438)", async () => {
  const build = async (season?: "spring" | "summer" | "autumn" | "winter", style: Style = NATURAL) => {
    const models = await natural();
    return { models, world: (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, null, { style, models: Promise.resolve(models), season }))! };
  };
  const leafShare = (mesh: InstancedMesh) => {
    const leaf = Array.from(mesh.geometry.getAttribute("leaf").array);
    return leaf.filter((l) => l === 1).length / leaf.length;
  };
  /** The corners of leaves by their colour: how many are grey, and the lightest of them. */
  const leafColours = (mesh: InstancedMesh) => {
    const leaf = mesh.geometry.getAttribute("leaf");
    const color = mesh.geometry.getAttribute("color");
    let grey = 0;
    let n = 0;
    let lightest = 0;
    for (let i = 0; i < leaf.count; i++) {
      if (leaf.getX(i) !== 1) continue;
      n++;
      if (color.getX(i) === color.getY(i) && color.getY(i) === color.getZ(i)) grey++;
      lightest = Math.max(lightest, Math.min(color.getX(i), color.getY(i), color.getZ(i)));
    }
    return { grey: grey / n, lightest };
  };
  const tints = (mesh: InstancedMesh) => {
    const c = new Color();
    return Array.from({ length: mesh.count }, (_, i) => (mesh.getColorAt(i, c), c.toArray()));
  };
  const redder = (meshes: InstancedMesh[]) => meshes.flatMap(tints).filter(([r, g]) => r > 1.4 * g).length;

  // Summer, told or not: the style as it is, the models' own shapes.
  for (const season of [undefined, "summer"] as const) {
    const { models, world } = await build(season);
    const own = new Set([...models.conifer, ...models.broadleaf].flatMap((m) => [m.near, m.far]));
    expect(world.stats.trees).toBeGreaterThan(20);
    for (const mesh of instanced(world)) expect(own.has(mesh.geometry)).toBe(true);
    expect(world.ground.palette).toBe(NATURAL.ground);
    expect(world.ground.snow).toBe(SNOW);
    expect(redder(instanced(world))).toBe(0);
    world.dispose();
  }

  const winter = await build("winter");
  const look = NATURAL.seasons!.winter!;
  expect(winter.world.ground.snow).toEqual(look.snow);
  expect(winter.world.ground.palette.snow).toEqual(look.ground!.snow);
  expect(winter.world.ground.palette.sand).toEqual(NATURAL.ground.sand);
  const own = new Set([...winter.models.conifer, ...winter.models.broadleaf].flatMap((m) => [m.near, m.far]));
  const meshes = instanced(winter.world);
  for (const mesh of meshes) expect(own.has(mesh.geometry)).toBe(false);
  // The broadleaves have no leaves; the conifers carry snow.
  const bare = meshes.filter((mesh) => leafShare(mesh) === 0);
  expect(bare.length).toBeGreaterThan(0);
  const snowy = meshes.filter((mesh) => leafShare(mesh) > 0);
  expect(snowy.length).toBeGreaterThan(0);
  for (const mesh of snowy) expect(leafColours(mesh).lightest).toBeGreaterThan(0.5);
  // A bare tree is the same wood near and far, boughs and all (#461): from afar a model is a trunk and a crown, and
  // a crown is a tree in leaf, which lost its leaves as the rider came near. One shape a model, then, drawn at
  // every distance, and no shape of a tree's far kind.
  const wood = new Map(winter.models.broadleaf.map((m) => [faces(bared(m.near)), faces(m.far)]));
  const drawn = new Set(bare.map((mesh) => mesh.geometry));
  expect(drawn.size).toBe(wood.size);
  for (const shape of drawn) expect(wood.has(faces(shape))).toBe(true);
  for (const mesh of bare) expect(mesh.visible).toBe(true);
  // The conifers have their two kinds as ever, the far one hidden until it is asked for.
  expect(snowy.filter((mesh) => !mesh.visible).length).toBe(snowy.length / 2);
  // And the wood is hardly more to draw than a far model was: under twice its faces.
  for (const [boughs, far] of wood) expect(boughs).toBeLessThan(far * 2);
  expect(redder(meshes)).toBe(0);
  // What was made for the season goes with the world.
  const gone = vi.fn();
  for (const mesh of meshes) mesh.geometry.addEventListener("dispose", gone);
  winter.world.dispose();
  expect(gone).toHaveBeenCalledTimes(new Set(meshes.map((mesh) => mesh.geometry)).size);

  // Autumn: the broadleaves' leaves are grey under a tint of one of the season's colours; the conifers are as they were.
  const autumn = await build("autumn");
  const theirs = new Set(autumn.models.conifer.flatMap((m) => [m.near, m.far]));
  const all = instanced(autumn.world);
  const conifers = all.filter((mesh) => theirs.has(mesh.geometry));
  const broadleaves = all.filter((mesh) => !theirs.has(mesh.geometry));
  expect(conifers.length).toBeGreaterThan(0);
  expect(broadleaves.length).toBeGreaterThan(0);
  for (const mesh of broadleaves) expect(leafColours(mesh).grey).toBe(1);
  expect(redder(conifers)).toBe(0);
  expect(redder(broadleaves)).toBeGreaterThan(0);
  expect(autumn.world.ground.snow).toBe(SNOW);
  expect(autumn.world.ground.palette.forest).toEqual(NATURAL.seasons!.autumn!.ground!.forest);
  autumn.world.dispose();

  // A season the style has not is drawn as summer; and one that only bares the trees leaves the rest alone.
  const plain: Style = { ...NATURAL, seasons: { winter: { bare: true, leaves: [[1, 0, 0]] } } };
  const none = await build("autumn", plain);
  const kept = new Set([...none.models.conifer, ...none.models.broadleaf].flatMap((m) => [m.near, m.far]));
  for (const mesh of instanced(none.world)) expect(kept.has(mesh.geometry)).toBe(true);
  expect(none.world.ground.palette).toBe(NATURAL.ground);
  none.world.dispose();
  const stripped = await build("winter", plain);
  const pines = new Set(stripped.models.conifer.flatMap((m) => [m.near, m.far]));
  expect(instanced(stripped.world).filter((mesh) => pines.has(mesh.geometry)).length).toBeGreaterThan(0);
  expect(instanced(stripped.world).filter((mesh) => leafShare(mesh) === 0).length).toBeGreaterThan(0);
  // Bare trees have no leaves to colour: the season's colours for them are not used.
  expect(redder(instanced(stripped.world))).toBe(0);
  expect(stripped.world.ground.snow).toBe(SNOW);
  expect(stripped.world.ground.palette).toBe(NATURAL.ground);
  stripped.world.dispose();
  // A winter of the south: the trees bare, and no snow on the ground or on the conifers.
  const south = await (async () => {
    const models = await natural();
    return { models, world: (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, null, { style: NATURAL, models: Promise.resolve(models), season: "winter", mild: true }))! };
  })();
  expect(south.world.ground.snow).toBe(SNOW);
  expect(south.world.ground.palette.grassA).toEqual(look.ground!.grassA);
  const firs = new Set(south.models.conifer.flatMap((m) => [m.near, m.far]));
  const stood = instanced(south.world);
  expect(stood.filter((mesh) => firs.has(mesh.geometry)).length).toBe(snowy.length);
  expect(stood.filter((mesh) => leafShare(mesh) === 0).length).toBe(bare.length);
  south.world.dispose();
  const { seasons: _none, ...without } = NATURAL;
  const never = await build("winter", without);
  expect(never.world.ground.snow).toBe(SNOW);
  never.world.dispose();
});

it("dresses the trees made by rule for the season too, one shape for near and far (#438)", async () => {
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, null, { style: NATURAL, models: null, season: "winter" }))!;
  const meshes = instanced(world);
  expect(meshes.length).toBeGreaterThan(0);
  // A trunk alone where a broadleaf stood: seen near, whatever the distance.
  const leafless = meshes.filter((mesh) => Array.from(mesh.geometry.getAttribute("leaf").array).every((l) => l === 0));
  expect(leafless.length).toBeGreaterThan(0);
  expect(leafless.length).toBeLessThan(meshes.length);
  // No second shape for far away where the model has one: as many meshes as in summer.
  const summer = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, null, { style: NATURAL, models: null }))!;
  expect(meshes.length).toBe(instanced(summer).length);
  summer.dispose();
  world.dispose();
});

it("draws the houses with a material of their own: a house's tint is all of it, a tree's its leaves' (#438)", async () => {
  const models = await natural();
  const places = async (zoom: number, x: number, y: number) => country(zoom, x, y);
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: NATURAL, models: Promise.resolve(models) }))!;
  const houses = new Set(models.houses.flatMap((m) => [m.near, m.far]));
  const all = instanced(world);
  const ofHouses = new Set(all.filter((mesh) => houses.has(mesh.geometry)).map((mesh) => mesh.material));
  const ofTrees = new Set(all.filter((mesh) => !houses.has(mesh.geometry)).map((mesh) => mesh.material));
  expect([ofHouses.size, ofTrees.size]).toEqual([1, 1]);
  const [house] = ofHouses as Set<{ customProgramCacheKey: () => string; addEventListener: (type: string, f: () => void) => void }>;
  const [tree] = ofTrees as Set<{ customProgramCacheKey: () => string; addEventListener: (type: string, f: () => void) => void }>;
  expect(tree).not.toBe(house);
  expect(tree.customProgramCacheKey()).toBe("tree");
  expect(house.customProgramCacheKey()).not.toBe("tree");
  const gone = vi.fn();
  house.addEventListener("dispose", gone);
  tree.addEventListener("dispose", gone);
  world.dispose();
  expect(gone).toHaveBeenCalledTimes(2);
});

it("builds a style that glows with materials that glow, and a road whose lines are alight (#440)", async () => {
  const cyber = STYLES.cyberpunk;
  const places = async (zoom: number, x: number, y: number) => country(zoom, x, y);
  const built = async (style: Style) => {
    const models = await readModels(await builtModels(style.models!.file), style.models!);
    return (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style, models: Promise.resolve(models) }))!;
  };
  type Glowing = { userData: { glowing?: { value: number } }; customProgramCacheKey: () => string };
  const materials = (world: World) => [...new Set(instanced(world).map((m) => m.material as unknown as Glowing))];
  const road = (world: World) => world.group.children.map((c) => (c as Mesh).material as { map?: unknown; emissiveMap?: { addEventListener: (type: string, f: () => void) => void } | null; emissiveIntensity?: number }).find((m) => m?.map)!;

  const neon = await built(cyber);
  expect(neon.stats.houses).toBe(6);
  // Two materials, the trees' and the houses': both glow, by the style's own measure.
  expect(materials(neon).map((m) => m.customProgramCacheKey()).sort()).toEqual(["glow", "tree-glow"]);
  expect(materials(neon).map((m) => m.userData.glowing)).toEqual([{ value: cyber.glow }, { value: cyber.glow }]);
  expect(road(neon).emissiveIntensity).toBe(cyber.road.glow);
  // The lines' own picture goes with the world.
  const gone = vi.fn();
  road(neon).emissiveMap!.addEventListener("dispose", gone);
  neon.dispose();
  expect(gone).toHaveBeenCalledTimes(1);

  // The natural style: nothing glows, the road has no light of its own.
  const plain = await built(NATURAL);
  expect(materials(plain).length).toBe(2);
  expect(materials(plain).map((m) => m.userData.glowing)).toEqual([undefined, undefined]);
  expect(materials(plain).map((m) => m.customProgramCacheKey()).filter((key) => key.includes("glow"))).toEqual([]);
  expect(road(plain).emissiveMap).toBeNull();
  plain.dispose();
});

it("draws a line round the models near the camera in a style that has one: a hull a model, where the models stand (#440)", async () => {
  const toon = STYLES.cartoon;
  const places = async (zoom: number, x: number, y: number) => country(zoom, x, y);
  const built = async (style: Style) => {
    const models = await readModels(await builtModels(style.models!.file), style.models!);
    return { models, world: (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style, models: Promise.resolve(models) }))! };
  };
  const lines = (mesh: InstancedMesh) => mesh.children.filter((c): c is InstancedMesh => c instanceof InstancedMesh);
  const { models, world } = await built(toon);
  expect(world.stats.houses).toBe(6);
  const all = instanced(world);
  const nearOf = new Set([...models.conifer, ...models.broadleaf, ...models.houses].map((m) => m.near));
  const near = all.filter((mesh) => nearOf.has(mesh.geometry));
  const far = all.filter((mesh) => !nearOf.has(mesh.geometry));
  expect(near.length).toBeGreaterThan(3);
  expect(far.length).toBe(near.length);
  // Far away there is no line: it would be thinner than a pixel.
  for (const mesh of far) expect(lines(mesh)).toEqual([]);
  const hulls = new Map<BufferGeometry, BufferGeometry>();
  for (const mesh of near) {
    const [line, ...others] = lines(mesh);
    expect(others).toEqual([]);
    expect(line.name).toBe("ink");
    // As many, where they stand: the very same list.
    expect(line.count).toBe(mesh.count);
    expect(line.instanceMatrix).toBe(mesh.instanceMatrix);
    // One hull a model, however many pieces of the world draw it.
    expect(hulls.get(mesh.geometry) ?? line.geometry).toBe(line.geometry);
    hulls.set(mesh.geometry, line.geometry);
    // The hull is the model, the line's width fatter and no more.
    const [own, fat] = [mesh.geometry.getAttribute("position"), line.geometry.getAttribute("position")];
    expect(fat.count).toBe(own.count);
    let most = 0;
    for (let i = 0; i < own.count; i++) most = Math.max(most, Math.hypot(fat.getX(i) - own.getX(i), fat.getY(i) - own.getY(i), fat.getZ(i) - own.getZ(i)));
    expect(most).toBeCloseTo(toon.ink!.width, 5);
  }
  expect(new Set(hulls.values()).size).toBe(hulls.size);
  // All in one material: inside out, in the line's colour.
  const inks = new Set(near.map((mesh) => lines(mesh)[0].material as MeshBasicMaterial));
  expect(inks.size).toBe(1);
  const [ink] = inks;
  expect([ink.side, `#${ink.color.getHexString()}`]).toEqual([BackSide, toon.ink!.color]);
  // A piece seen far away shows no line: the line is the near model's own.
  world.look(1e6, 1e6);
  expect(near.every((mesh) => !mesh.visible)).toBe(true);
  expect(lines(near[0])[0].parent).toBe(near[0]);

  // The hulls and their material go with the world; the lines too.
  const gone = vi.fn();
  for (const hull of hulls.values()) hull.addEventListener("dispose", gone);
  ink.addEventListener("dispose", gone);
  const linesGone = vi.fn();
  for (const mesh of near) lines(mesh)[0].addEventListener("dispose", linesGone);
  world.dispose();
  expect(gone).toHaveBeenCalledTimes(hulls.size + 1);
  expect(linesGone).toHaveBeenCalledTimes(near.length);

  // Winter: a bare tree is one model near and far, seen as far as trees are; its line near the camera only.
  const models2 = await readModels(await builtModels(toon.models!.file), toon.models!);
  const winter = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: toon, models: Promise.resolve(models2), season: "winter" }))!;
  const trees = instanced(winter).filter((mesh) => lines(mesh).length > 0);
  expect(trees.length).toBeGreaterThan(3);
  const single = trees.filter((mesh) => {
    winter.look(mesh.boundingSphere!.center.x + mesh.boundingSphere!.radius + 1000, mesh.boundingSphere!.center.z);
    return mesh.visible;
  });
  // Some pieces are still drawn a kilometre off: the bare trees. None of them with its line.
  expect(single.length).toBeGreaterThan(0);
  for (const mesh of single) {
    winter.look(mesh.boundingSphere!.center.x + mesh.boundingSphere!.radius + 1000, mesh.boundingSphere!.center.z);
    expect([mesh.visible, lines(mesh)[0].visible]).toEqual([true, false]);
    // Just inside the detail's reach the line is drawn; just outside, not.
    winter.look(mesh.boundingSphere!.center.x + mesh.boundingSphere!.radius + 149, mesh.boundingSphere!.center.z);
    expect([mesh.visible, lines(mesh)[0].visible]).toEqual([true, true]);
    winter.look(mesh.boundingSphere!.center.x + mesh.boundingSphere!.radius + 151, mesh.boundingSphere!.center.z);
    expect([mesh.visible, lines(mesh)[0].visible]).toEqual([true, false]);
  }
  // The lines' triangles are counted with the models': the same world with no line has that many fewer.
  const models3 = await readModels(await builtModels(toon.models!.file), toon.models!);
  const unlined = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: { ...toon, ink: undefined }, models: Promise.resolve(models3), season: "winter" }))!;
  const inLines = trees.reduce((sum, mesh) => sum + faces(lines(mesh)[0].geometry) * mesh.count, 0);
  expect(inLines).toBeGreaterThan(0);
  expect(winter.stats.triangles - unlined.stats.triangles).toBe(inLines);
  unlined.dispose();
  winter.dispose();

  // The natural style has no line: nothing stands on what stands.
  const plain = await built(NATURAL);
  expect(instanced(plain.world).length).toBeGreaterThan(3);
  for (const mesh of instanced(plain.world)) expect(mesh.children).toEqual([]);
  plain.world.dispose();
});

it("tells how much snow lies on the road at a distance of the course, counted from where its stretch begins (#478)", async () => {
  // 600 m at the height where the snow begins, 1000 m into a longer course: more of it here, less there.
  const from = course(2975).map((p) => ({ ...p, distance_m: p.distance_m + 1000 }));
  const world = (await buildWorld(from, tilesAt(2975), 1, () => false, () => {}, null, { style: NATURAL, models: null }))!;
  expect(world.road.start).toBe(1000);
  const [near, far] = (world.group.children.filter((c) => c instanceof Mesh && (c.material as { map?: unknown }).map) as Mesh[]).map((r) => Array.from(r.geometry.getAttribute("snow").array));
  // A station's snow, as its two corners of the asphalt have it: the first piece ends where the second begins.
  const at = (s: number) => (s <= 64 ? near[s * 2] : far[(s - 64) * 2]);
  expect(near.length).toBe(65 * 2);
  expect(at(64)).toBe(far[0]);
  const last = world.road.n - 1;
  let k = 0;
  for (let s = 1; s < last && k === 0; s++) if (Math.abs(at(s) - at(0)) > 0.05 && Math.abs(at(s) - at(last)) > 0.05) k = s;
  expect(k).toBeGreaterThan(0);
  expect(world.snow(1000 + k * 5)).toBeCloseTo(at(k), 6);
  expect(world.snow(1000 + k * 5 + 2.5)).toBeCloseTo((at(k) + at(k + 1)) / 2, 6);
  // Before the stretch and past it, its first and last stations'.
  expect(world.snow(0)).toBeCloseTo(at(0), 6);
  expect(world.snow(1000)).toBeCloseTo(at(0), 6);
  expect(world.snow(50_000)).toBeCloseTo(at(last), 6);
});

it("lays snow on the road where it lies on the ground about it, in the colour of the verge's (#478)", async () => {
  const roadsOf = (world: World) => world.group.children.filter((c) => c instanceof Mesh && (c.material as { map?: unknown }).map) as Mesh[];
  const tint = (world: World) => {
    const shader = { uniforms: {} as Record<string, { value: Color }>, vertexShader: "", fragmentShader: "" };
    ((roadsOf(world)[0].material as MeshLambertMaterial).onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
    return shader.uniforms.snowTint.value.toArray().map((v) => Math.round(v * 100) / 100);
  };
  const snowOn = (world: World) => roadsOf(world).flatMap((r) => Array.from(r.geometry.getAttribute("snow").array));

  // Summer at 500 m: none on the road, none at any distance of the course.
  const summer = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, null, { style: NATURAL, models: null }))!;
  expect(snowOn(summer).length).toBeGreaterThan(100);
  expect(snowOn(summer).every((s) => s === 0)).toBe(true);
  expect([summer.snow(0), summer.snow(250), summer.snow(9000)]).toEqual([0, 0, 0]);
  expect(tint(summer)).toEqual(NATURAL.ground.snow.map((v) => Math.round(v * 100) / 100));

  // Winter: the ground is under snow, and so is every station of the road. Its snow is as grey with the road's
  // dirt as the verge's beside it: the winter's verge, and not the clean snow of the fields.
  const winter = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, null, { style: NATURAL, models: null, season: "winter" }))!;
  expect(snowOn(winter).every((s) => s === 1)).toBe(true);
  expect([winter.snow(-50), winter.snow(250), winter.snow(9000)]).toEqual([1, 1, 1]);
  expect(tint(winter)).toEqual(NATURAL.seasons!.winter!.ground!.verge!.map((v) => Math.round(v * 100) / 100));
  expect(tint(winter)).not.toEqual(NATURAL.seasons!.winter!.ground!.snow!.map((v) => Math.round(v * 100) / 100));
  expect(tint(winter)).not.toEqual(tint(summer));

  // A style whose winter has snow and no verge of its own: its verge is gravel still, and the road's snow is the ground's.
  const { verge: _own, ...others } = NATURAL.seasons!.winter!.ground!;
  const plain: Style = { ...NATURAL, seasons: { ...NATURAL.seasons, winter: { ...NATURAL.seasons!.winter!, ground: others } } };
  const gravel = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, null, { style: plain, models: null, season: "winter" }))!;
  expect(snowOn(gravel).every((s) => s === 1)).toBe(true);
  expect(tint(gravel)).toEqual(NATURAL.seasons!.winter!.ground!.snow!.map((v) => Math.round(v * 100) / 100));

  // A winter of the south, without its snow: the road is bare too.
  const mild = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, null, { style: NATURAL, models: null, season: "winter", mild: true }))!;
  expect(snowOn(mild).every((s) => s === 0)).toBe(true);
  // Its verge is no snow: what little may lie on a road up high is the ground's snow.
  expect(tint(mild)).toEqual(NATURAL.seasons!.winter!.ground!.snow!.map((v) => Math.round(v * 100) / 100));
  expect(mild.snow(250)).toBe(0);

  // Summer on the heights, where the snow begins: more of it the higher the road is, read between its stations.
  const high = (await buildWorld(course(2975), tilesAt(2975), 1, () => false, () => {}, null, { style: NATURAL, models: null }))!;
  const some = snowOn(high);
  expect(some.some((s) => s > 0.05 && s < 0.95)).toBe(true);
  const { road } = high;
  const between = high.snow(road.start + 12.5);
  const [a, c] = [high.snow(road.start + 10), high.snow(road.start + 15)];
  expect(between).toBeCloseTo((a + c) / 2, 5);
  expect(a).toBeCloseTo(Array.from(roadsOf(high)[0].geometry.getAttribute("snow").array)[4], 5);
});

it("draws a warm coast's palms with the grove's models, the same the year round, and as broadleaves where the style has none (#516)", async () => {
  const names = NATURAL.models!;
  const read = async (palm: string[]) => readModels(await builtModels(names.file), names, palm);
  const places = async (zoom: number, x: number, y: number) => country(zoom, x, y);
  const counted = (world: World, shapes: Set<unknown>) => instanced(world).filter((mesh) => shapes.has(mesh.geometry)).reduce((sum, mesh) => sum + mesh.count, 0);
  const nearOf = (models: Awaited<ReturnType<typeof read>>, kind: "palm" | "broadleaf" | "conifer") => new Set<unknown>(models[kind].map((m) => m.near));

  // No palms grow about the course: none drawn, though the style has the models.
  const withPalms = await read(names.groves![0].palm);
  const north = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: NATURAL, models: Promise.resolve(withPalms) }))!;
  expect(counted(north, nearOf(withPalms, "palm"))).toBe(0);
  const broadleaves = counted(north, nearOf(withPalms, "broadleaf"));
  const conifers = counted(north, nearOf(withPalms, "conifer"));
  expect(broadleaves + conifers).toBe(north.stats.trees);
  north.dispose();

  // They grow, up to 600 m: the village's trees and the park's are palms, in two details as the rest.
  const models = await read(names.groves![0].palm);
  const warm = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: NATURAL, models: Promise.resolve(models), palms: { below: 600 } }))!;
  const palms = counted(warm, nearOf(models, "palm"));
  // Each of the grove's palms is drawn somewhere, not one of them everywhere.
  expect(models.palm.map((m) => counted(warm, new Set<unknown>([m.near])) > 0)).toEqual([true, true, true]);
  expect(palms).toBeGreaterThan(0);
  expect(counted(warm, new Set<unknown>(models.palm.map((m) => m.far)))).toBe(palms);
  // The same trees as before: a palm stands where a broadleaf or a conifer stood.
  expect(warm.stats.trees).toBe(north.stats.trees);
  expect(palms + counted(warm, nearOf(models, "broadleaf")) + counted(warm, nearOf(models, "conifer"))).toBe(warm.stats.trees);
  expect(counted(warm, nearOf(models, "broadleaf"))).toBeLessThan(broadleaves);
  // They cast shadows and take none, as trees do.
  const palmMeshes = instanced(warm).filter((mesh) => nearOf(models, "palm").has(mesh.geometry));
  expect(palmMeshes.every((mesh) => mesh.castShadow && !mesh.receiveShadow)).toBe(true);
  const tints = (world: World, of: Set<unknown>) => {
    const c = new Color();
    return instanced(world).filter((mesh) => of.has(mesh.geometry)).flatMap((mesh) => Array.from({ length: mesh.count }, (_, i) => (mesh.getColorAt(i, c), c.toArray().map((v) => Math.round(v * 1e4)))));
  };
  const summer = tints(warm, nearOf(models, "palm"));
  expect(summer.length).toBe(palms);
  warm.dispose();

  // Too high for them: none.
  const high = await read(names.groves![0].palm);
  const cool = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: NATURAL, models: Promise.resolve(high), palms: { below: 200 } }))!;
  expect(counted(cool, nearOf(high, "palm"))).toBe(0);
  cool.dispose();

  // A style with no palm to draw: the palms are broadleaves as the rest.
  const none = await read([]);
  const plain = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: NATURAL, models: Promise.resolve(none), palms: { below: 600 } }))!;
  expect(counted(plain, nearOf(none, "broadleaf")) + counted(plain, nearOf(none, "conifer"))).toBe(plain.stats.trees);
  expect(counted(plain, nearOf(none, "broadleaf"))).toBeGreaterThan(counted(warm, nearOf(models, "broadleaf")));
  plain.dispose();

  // Autumn: a palm's leaves do not turn: the models themselves, in the summer's own tints; the broadleaves' do.
  const turned = await read(names.groves![0].palm);
  const autumn = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: NATURAL, models: Promise.resolve(turned), palms: { below: 600 }, season: "autumn" }))!;
  expect(counted(autumn, nearOf(turned, "palm"))).toBe(palms);
  expect(tints(autumn, nearOf(turned, "palm"))).toEqual(summer);
  expect(counted(autumn, nearOf(turned, "broadleaf"))).toBe(0);
  autumn.dispose();
  // Winter: they keep their fronds, and no frost lies on them: the models themselves again, while the
  // conifers are shapes of their own under the snow.
  const cold = await read(names.groves![0].palm);
  const winter = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: NATURAL, models: Promise.resolve(cold), palms: { below: 600 }, season: "winter" }))!;
  expect(counted(winter, nearOf(cold, "palm"))).toBe(palms);
  expect(tints(winter, nearOf(cold, "palm"))).toEqual(summer);
  expect(counted(winter, nearOf(cold, "conifer"))).toBe(0);
  winter.dispose();
});

it("draws a town's long houses by rule: floors by their size, windows that light at night, the style's line round them near (#483)", async () => {
  const places = async (zoom: number, x: number, y: number) => country(zoom, x, y, FLATS);
  const blocksOf = (world: World) => world.group.children.filter((c): c is Mesh => c instanceof Mesh && !(c instanceof InstancedMesh) && c.geometry.getAttribute("pane") !== undefined);
  const world = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: NATURAL }))!;
  // No house of the style is 60 m long: the three are blocks, of three floors at the least.
  const long = world.places.buildings.filter((b) => b.height !== 8);
  expect(long.length).toBe(3);
  for (const b of long) expect([10, 13, 16]).toContain(b.height);
  const blocks = blocksOf(world);
  expect(blocks.length).toBeGreaterThan(0);
  const material = blocks[0].material as MeshLambertMaterial;
  expect(blocks.every((mesh) => mesh.material === material && mesh.castShadow && mesh.receiveShadow)).toBe(true);
  // Not the ground's material, and cut at the water as the ground is.
  const ground = world.group.children.find((c): c is Mesh => c instanceof Mesh && !(c instanceof InstancedMesh) && c.geometry.getAttribute("pane") === undefined && c.geometry.getAttribute("color") !== undefined)!;
  expect(material).not.toBe(ground.material);
  expect(material.clippingPlanes).toBe((ground.material as MeshLambertMaterial).clippingPlanes);
  // The night is told to the windows.
  const panes = material.userData.panes as { night: { value: number } };
  world.night(0.75);
  expect(panes.night.value).toBe(0.75);
  // No line in a style that has none.
  expect(blocks.every((mesh) => mesh.children.length === 0)).toBe(true);
  const freed = vi.spyOn(material, "dispose");
  world.dispose();
  expect(freed).toHaveBeenCalled();

  // The cartoon style: a line round the blocks, their hull, seen near the camera only.
  const toon = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: STYLES.cartoon }))!;
  const inked = blocksOf(toon);
  expect(inked.length).toBeGreaterThan(0);
  for (const mesh of inked) {
    expect(mesh.children.length).toBe(1);
    const line = mesh.children[0] as Mesh;
    expect(line.name).toBe("ink");
    expect(line.geometry.getAttribute("position").count).toBe(mesh.geometry.getAttribute("position").count);
    const { center, radius } = mesh.geometry.boundingSphere!;
    toon.look(center.x, center.z);
    expect([mesh.visible, line.visible]).toEqual([true, true]);
    toon.look(center.x + radius + 249, center.z);
    expect([mesh.visible, line.visible]).toEqual([true, true]);
    toon.look(center.x + radius + 251, center.z);
    expect([mesh.visible, line.visible]).toEqual([true, false]);
  }
  // The line's triangles are counted, and its shape is let go with the world.
  // (Every line of the world: round the models, one a model that stands, and round the blocks.)
  let hullTriangles = 0;
  toon.group.traverse((o) => {
    if (o.name !== "ink") return;
    const line = o as Mesh | InstancedMesh;
    const each = line.geometry.index ? line.geometry.index.count / 3 : line.geometry.getAttribute("position").count / 3;
    hullTriangles += each * (line instanceof InstancedMesh ? line.count : 1);
  });
  expect(inked.reduce((sum, mesh) => sum + (mesh.children[0] as Mesh).geometry.index!.count / 3, 0)).toBeGreaterThan(0);
  const plain = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: { ...STYLES.cartoon, ink: undefined } }))!;
  expect(toon.stats.triangles - plain.stats.triangles).toBe(hullTriangles);
  plain.dispose();
  const freedHulls = inked.map((mesh) => vi.spyOn((mesh.children[0] as Mesh).geometry, "dispose"));
  toon.dispose();
  for (const hull of freedHulls) expect(hull).toHaveBeenCalled();

  // A style that glows: its windows' lights that many times over.
  const cyber = (await buildWorld(course(500), tilesAt(500), 1, () => false, () => {}, places, { style: STYLES.cyberpunk }))!;
  const neon = blocksOf(cyber)[0].material as MeshLambertMaterial;
  const shader = { uniforms: {} as Record<string, { value: unknown }>, vertexShader: "", fragmentShader: "" };
  neon.onBeforeCompile(shader as never, null as never);
  const first = (shader.uniforms.paneLights.value as Vector3[])[0];
  expect(STYLES.cyberpunk.glow).toBeGreaterThan(1);
  expect(first.x).toBeCloseTo(STYLES.cyberpunk.buildings.windows.lit[0][0] * STYLES.cyberpunk.glow!, 6);
  cyber.dispose();
});
