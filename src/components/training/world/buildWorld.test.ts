// @vitest-environment happy-dom
import { InstancedMesh, Mesh } from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { buildWorld, type World } from "./buildWorld";
import { TILE } from "./dem";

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
