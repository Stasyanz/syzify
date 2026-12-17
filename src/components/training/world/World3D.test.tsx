// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { Group, LightShadow, type Camera, type Object3D, type Scene } from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CourseSample } from "../../../lib/types";
import type { World } from "./buildWorld";
import { frameAt, toLat, toLon } from "./geo";
import { layRoad } from "./road";

const h = vi.hoisted(() => ({
  noWebGL: false,
  renderers: [] as { frames: number; scene: unknown; camera: unknown; disposed: boolean; lost: boolean; domElement: HTMLCanvasElement; setSize: (w: number, h: number) => void }[],
  build: (..._args: unknown[]): Promise<unknown> => Promise.resolve(null),
  fetchTerrarium: (_url: string): Promise<Float32Array | null> => Promise.resolve(null),
  /** Every pose the rider's model was given: the cranks' angle, the metres rolled. */
  poses: [] as [number, number][],
  ridersFreed: 0,
}));

// No WebGL in a test: a renderer that counts its frames.
vi.mock("three", async (original) => {
  const three = await original<typeof import("three")>();
  class WebGLRenderer {
    domElement = document.createElement("canvas");
    shadowMap = { enabled: false, type: 0 };
    toneMapping = 0;
    info = { render: { calls: 7, triangles: 1234 } };
    capabilities = { getMaxAnisotropy: () => 8 };
    frames = 0;
    scene: unknown = null;
    camera: unknown = null;
    disposed = false;
    lost = false;
    setSize = vi.fn();
    constructor() {
      if (h.noWebGL) throw new Error("no WebGL here");
      h.renderers.push(this);
    }
    setPixelRatio() {}
    render(scene: unknown, camera: unknown) {
      this.frames++;
      this.scene = scene;
      this.camera = camera;
    }
    dispose() {
      this.disposed = true;
    }
    forceContextLoss() {
      this.lost = true;
    }
  }
  return { ...three, WebGLRenderer };
});
// The real rider, with its poses written down.
vi.mock("./rider", async (original) => {
  const rider = await original<typeof import("./rider")>();
  return {
    ...rider,
    riderModel: () => {
      const model = rider.riderModel();
      return {
        group: model.group,
        pose(crank: number, rolled: number) {
          h.poses.push([crank, rolled]);
          model.pose(crank, rolled);
        },
        dispose() {
          h.ridersFreed++;
          model.dispose();
        },
      };
    },
  };
});
vi.mock("./buildWorld", () => ({ buildWorld: (...args: unknown[]) => h.build(...args) }));
vi.mock("./dem", async (original) => ({ ...(await original<typeof import("./dem")>()), fetchTerrarium: (url: string) => h.fetchTerrarium(url) }));

import World3D from "./World3D";

const f = frameAt(45, 7);
/** 300 m east along z = 0 at 100 m. */
const points: CourseSample[] = [0, 300].map((x) => ({ distance_m: x, lat: toLat(f, 0), lon: toLon(f, x), elevation_m: 100, grade_pct: 0 }));
const span = { start: 0, finish: 300 };

let groundY = 0;
let seaLevel = 0;
let placesFrom: "osm" | "terrain" = "terrain";
function fakeWorld() {
  const world = {
    group: new Group(),
    road: layRoad(points, f),
    ground: { height: () => groundY, sea: seaLevel },
    places: { source: placesFrom },
    stats: { tiles: 3, tilesMs: 12, meshMs: 34, triangles: 2_500_000, trees: 99, chunks: 2, squares: 40, roadKm: 0.3 },
    look: vi.fn(),
    dispose: vi.fn(),
  };
  return world as unknown as World & { look: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> };
}
/** A build that is ready at once and done a moment later. */
function builds(world: World) {
  h.build = (...args) => {
    (args[4] as (w: World) => void)(world);
    return Promise.resolve(world);
  };
}

let clock = 0;
let frame: FrameRequestCallback | null = null;
const cancelled = vi.fn();
/** The next frame, `ms` later. */
const step = (ms: number) =>
  act(() => {
    clock += ms;
    const run = frame!;
    frame = null;
    run(clock);
  });
const settle = () => act(async () => {});
const renderer = () => h.renderers[h.renderers.length - 1];
const camera = () => renderer().camera as Camera;
const bike = () => (renderer().scene as Scene).children.find((c: Object3D) => c.name === "rider")!;
const note = () => document.querySelector("pre")!.textContent!;
const lastPose = () => h.poses[h.poses.length - 1];

beforeEach(() => {
  clock = 1000;
  groundY = 0;
  seaLevel = 0;
  placesFrom = "terrain";
  frame = null;
  h.noWebGL = false;
  h.renderers.length = 0;
  h.poses.length = 0;
  h.ridersFreed = 0;
  h.build = () => new Promise(() => {});
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => {
    frame = f;
    return 7;
  });
  vi.stubGlobal("cancelAnimationFrame", cancelled);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  cancelled.mockClear();
  delete (globalThis as { __world?: unknown }).__world;
  delete (globalThis as { __worldSnap?: unknown }).__worldSnap;
});

it("says why when the world cannot be drawn here, and draws nothing for a course of one point (#434)", () => {
  h.noWebGL = true;
  const onFail = vi.fn();
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={onFail} />);
  expect(onFail).toHaveBeenCalledWith("no WebGL here");
  expect(frame).toBeNull();
  h.noWebGL = false;
  cleanup();
  render(<World3D points={points.slice(0, 1)} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={onFail} />);
  expect(h.renderers.length).toBe(0);
});

it("draws the sky and the sea while the world is being built, as a card or the whole screen", async () => {
  const asked = vi.fn((..._args: unknown[]) => new Promise(() => {}));
  h.build = asked;
  const card = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  expect(screen.getByTestId("world-3d").style.height).toBe("360px");
  expect(screen.getByTestId("world-3d").querySelector("canvas")).toBe(renderer().domElement);
  expect(renderer().setSize).toHaveBeenCalled();
  // The course, the app's own tiles, the renderer's sharpest texture filter.
  expect(asked.mock.calls[0][0]).toBe(points);
  expect(asked.mock.calls[0][2]).toBe(8);
  expect((asked.mock.calls[0][3] as () => boolean)()).toBe(false);
  const tile = vi.fn(async (_url: string) => null);
  h.fetchTerrarium = tile;
  await (asked.mock.calls[0][1] as (zoom: number, x: number, y: number) => Promise<unknown>)(13, 4, 5);
  expect(tile.mock.calls[0][0]).toMatch(/dem\/13\/4\/5\.png$/);

  await step(16);
  expect(renderer().frames).toBe(1);
  expect(note()).toBe("");
  card.unmount();
  // Told the build it is gone.
  expect((asked.mock.calls[0][3] as () => boolean)()).toBe(true);
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} fill />);
  expect(screen.getByTestId("world-3d").style.height).toBe("100%");
});

it("puts the rider in the right lane and the camera behind and above them", async () => {
  const world = fakeWorld();
  builds(world);
  render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  expect((globalThis as { __world?: unknown }).__world).toBe(world);
  await step(16);
  expect((renderer().scene as Scene).children).toContain(world.group);
  // Going east the right is south: 1.5 m of +z.
  expect(bike().position.x).toBeCloseTo(100, 1);
  expect(bike().position.y).toBeCloseTo(100, 1);
  expect(bike().position.z).toBeCloseTo(1.5, 3);
  // 10 m behind, 3.6 m over the road, looking down the road.
  expect(camera().position.x).toBeCloseTo(90, 1);
  expect(camera().position.y).toBeCloseTo(103.6, 3);
  expect(camera().position.z).toBeCloseTo(1.5, 3);
  expect(world.look).toHaveBeenLastCalledWith(camera().position.x, camera().position.z);
  // What it draws and what the world is made of.
  expect(note()).toBe("63 fps · 7 calls · 1k tris · script 0.0 ms\n0.3 km · 2 chunks · 40 squares · 2.50M tris · 99 trees · 3 tiles\ntiles 12 ms · meshes 34 ms");
});

it("lifts the camera over ground that stands behind the rider, eased", async () => {
  builds(fakeWorld());
  render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  expect(camera().position.y).toBeCloseTo(103.6, 3);
  // A bank 10 m over the road behind: 1.6 m clear of it, not in a frame.
  groundY = 110;
  await step(16);
  expect(camera().position.y).toBeGreaterThan(103.6);
  expect(camera().position.y).toBeLessThan(105);
  for (let i = 0; i < 100; i++) await step(16);
  expect(camera().position.y).toBeCloseTo(111.6, 2);
});

it("moves the rider with the ride's reports, and on between them", async () => {
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 36 }} onFail={() => {}} />);
  await settle();
  await step(16);
  // 36 km/h: half a second on, 5 m.
  for (let i = 0; i < 5; i++) await step(100);
  expect(bike().position.x).toBeCloseTo(105.2, 0);
  // A report from elsewhere on the course: there at once.
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 250, speed_kmh: 36 }} onFail={() => {}} />);
  await step(16);
  expect(bike().position.x).toBeCloseTo(250.2, 0);
  // The same world: a report does not build another.
  expect(h.renderers.length).toBe(1);
});

it("flies the course and reports what the flight measured", async () => {
  const world = fakeWorld();
  builds(world);
  const onFlown = vi.fn();
  const said = vi.spyOn(console, "info").mockImplementation(() => {});
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} fly={100} onFlown={onFlown} />);
  await settle();
  // 100 m/s in frames of 100 ms: 10 m a frame.
  await step(100);
  expect(bike().position.x).toBeCloseTo(10, 1);
  await step(600);
  // A long frame counts as a quarter of a second at most.
  expect(bike().position.x).toBeCloseTo(35, 1);
  expect(note()).toContain("\nflight 0.0 km");
  for (let i = 0; i < 26; i++) await step(100);
  expect(onFlown).not.toHaveBeenCalled();
  await step(100);
  // At the finish the road's own direction is the camera's.
  expect(bike().position.x).toBeCloseTo(300, 0);
  expect(onFlown).toHaveBeenCalledTimes(1);
  const report = onFlown.mock.calls[0][0];
  expect(report).toMatchObject({ build: world.stats, frames: 28, calls: 7, triangles: 1234, worstMs: 600, scriptMs: 0 });
  expect(report.seconds).toBeCloseTo(3.3, 5);
  expect(report.fps).toBeCloseTo(28 / 3.3, 5);
  expect(report.low1).toBeCloseTo(1000 / 600, 5);
  expect(said).toHaveBeenCalledWith("[world] flight", report);
  // Standing at the finish reports nothing more.
  await step(100);
  expect(onFlown).toHaveBeenCalledTimes(1);
});

it("hands a frame to the spike's page once when asked", async () => {
  builds(fakeWorld());
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  const snap = vi.fn();
  (globalThis as { __worldSnap?: unknown }).__worldSnap = snap;
  await step(16);
  await step(16);
  expect(snap).toHaveBeenCalledTimes(1);
  expect(snap).toHaveBeenCalledWith(renderer().domElement);
});

it("says why when the world cannot be built, unless the view is gone", async () => {
  const onFail = vi.fn();
  h.build = () => Promise.reject(new Error("no tiles"));
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={onFail} />);
  await settle();
  expect(onFail).toHaveBeenCalledWith("no tiles");

  onFail.mockClear();
  let fail: (e: Error) => void = () => {};
  h.build = () => new Promise((_, reject) => (fail = reject));
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={onFail} />);
  view.unmount();
  fail(new Error("too late"));
  await settle();
  expect(onFail).not.toHaveBeenCalled();
});

it("lets everything go when it closes", async () => {
  const world = fakeWorld();
  // A build stopped by the view's closing gives no world.
  h.build = (...args) => {
    (args[4] as (w: World) => void)(world);
    return Promise.resolve(null);
  };
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} fly={50} />);
  await settle();
  await step(100);
  // Not built: the rider's place, not the flight's.
  expect(note()).toContain("building…");
  expect(note()).not.toContain("flight");
  const canvas = renderer().domElement;
  view.unmount();
  expect(cancelled).toHaveBeenCalledWith(7);
  expect(world.dispose).toHaveBeenCalled();
  expect(renderer().disposed).toBe(true);
  // The context too: a browser keeps only so many.
  expect(renderer().lost).toBe(true);
  expect(canvas.isConnected).toBe(false);
});

it("keeps the camera's direction on a course that stands in one place", async () => {
  const still: CourseSample[] = [0, 300].map((d) => ({ distance_m: d, lat: toLat(f, 0), lon: toLon(f, 0), elevation_m: 100, grade_pct: 0 }));
  const world = fakeWorld();
  (world as { road: unknown }).road = layRoad(still, f);
  builds(world);
  render(<World3D points={still} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  // The road gives no direction: the camera keeps the one it began with, north.
  expect(camera().position.x).toBeCloseTo(0, 5);
  expect(camera().position.z).toBeCloseTo(10, 5);
  expect(camera().position.y).toBeCloseTo(103.6, 3);
});

it("leaves the console's hooks out of a release build", async () => {
  vi.stubEnv("DEV", false);
  const world = fakeWorld();
  builds(world);
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  const snap = vi.fn();
  (globalThis as { __worldSnap?: unknown }).__worldSnap = snap;
  await step(16);
  vi.unstubAllEnvs();
  expect((globalThis as { __world?: unknown }).__world).toBeUndefined();
  expect(snap).not.toHaveBeenCalled();
  expect(renderer().frames).toBe(1);
});

it("lays the water at the sea's level, which a road below it moves down", async () => {
  seaLevel = -15;
  builds(fakeWorld());
  render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const water = (renderer().scene as Scene).children.find((c: Object3D) => (c as { geometry?: { type: string } }).geometry?.type === "PlaneGeometry")!;
  expect(water.position.y).toBeCloseTo(-14.7, 5);
  expect(water.position.x).toBe(camera().position.x);
});

it("keeps the rider to the right going north too, with the sky and the sun over them", async () => {
  const north: CourseSample[] = [0, 300].map((d) => ({ distance_m: d, lat: toLat(f, -d), lon: toLon(f, 0), elevation_m: 100, grade_pct: 0 }));
  const world = fakeWorld();
  (world as { road: unknown }).road = layRoad(north, f);
  builds(world);
  render(<World3D points={north} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  // North is −z; the right of it is east.
  expect(bike().position.x).toBeCloseTo(1.5, 3);
  expect(bike().position.z).toBeCloseTo(-100, 1);
  const scene = (renderer().scene as Scene).children as (Object3D & { isDirectionalLight?: boolean; target?: Object3D; geometry?: { type: string } })[];
  const sun = scene.find((c) => c.isDirectionalLight)!;
  expect(sun.target!.position.z).toBeCloseTo(-100, 1);
  expect(sun.position.z - sun.target!.position.z).not.toBe(0);
  expect(sun.position.distanceTo(sun.target!.position)).toBeGreaterThan(500);
  expect(sun.position.y).toBeGreaterThan(sun.target!.position.y + 100);
  const sky = scene.find((c) => c.geometry?.type === "SphereGeometry")!;
  expect(sky.position.equals(camera().position)).toBe(true);
  expect(camera().position.z).toBeCloseTo(-90, 0);
});

it("builds anew for another course or another stretch, and stops watching its size when closed", async () => {
  const unwatch = vi.spyOn(ResizeObserver.prototype, "disconnect");
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  expect(h.renderers.length).toBe(1);
  // The rider moves: the same world.
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 50, speed_kmh: 20 }} onFail={() => {}} />);
  expect(h.renderers.length).toBe(1);
  const same = [...points];
  view.rerender(<World3D points={same} window={span} rider={{ distance_m: 50, speed_kmh: 20 }} onFail={() => {}} />);
  expect(h.renderers.length).toBe(2);
  view.rerender(<World3D points={same} window={{ start: 0, finish: 200 }} rider={{ distance_m: 50, speed_kmh: 20 }} onFail={() => {}} />);
  expect(h.renderers.length).toBe(3);
  expect(h.renderers.slice(0, 2).every((r) => r.disposed)).toBe(true);
  expect(unwatch).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(unwatch).toHaveBeenCalledTimes(3);
});

it("holds the rider at the finish, and frees the sun's shadow and the console's hook when closed", async () => {
  const freed = vi.spyOn(LightShadow.prototype, "dispose");
  const world = fakeWorld();
  builds(world);
  // The stretch ends at 200 m of a road of 300.
  const view = render(<World3D points={points} window={{ start: 0, finish: 200 }} rider={{ distance_m: 199.5, speed_kmh: 54 }} onFail={() => {}} />);
  await settle();
  for (let i = 0; i < 30; i++) await step(50);
  expect(bike().position.x).toBeCloseTo(200, 3);
  expect((globalThis as { __world?: unknown }).__world).toBe(world);
  view.unmount();
  expect(freed).toHaveBeenCalledTimes(1);
  expect((globalThis as { __world?: unknown }).__world).toBeUndefined();
});

it("leaves the console's hook to a world that is not its own", async () => {
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  const other = {};
  (globalThis as { __world?: unknown }).__world = other;
  view.unmount();
  expect((globalThis as { __world?: unknown }).__world).toBe(other);
});

it("turns the rider's legs at the ride's cadence, and stops them when the rider stands (#435)", async () => {
  builds(fakeWorld());
  const view = render(<World3D points={points} window={{ start: 50, finish: 300 }} rider={{ distance_m: 100, speed_kmh: 30, cadence_rpm: 90 }} onFail={() => {}} />);
  await settle();
  await step(100);
  await step(100);
  const [first, second] = h.poses.slice(-2);
  // 90 rpm is 1.5 turns a second: 0.15 of a turn in 100 ms.
  expect(second[0] - first[0]).toBeCloseTo(0.15 * 2 * Math.PI, 5);
  // The wheels have rolled what the rider rode of the stretch.
  expect(second[1]).toBeGreaterThan(50);
  expect(second[1]).toBeLessThan(53);

  // No sensor for the cadence: a usual 80 rpm.
  view.rerender(<World3D points={points} window={{ start: 50, finish: 300 }} rider={{ distance_m: 102, speed_kmh: 30 }} onFail={() => {}} />);
  await step(100);
  expect(lastPose()[0] - second[0]).toBeCloseTo((80 / 600) * 2 * Math.PI, 5);

  // Stopped: the legs stand where they were.
  view.rerender(<World3D points={points} window={{ start: 50, finish: 300 }} rider={{ distance_m: 102, speed_kmh: 0, cadence_rpm: 90 }} onFail={() => {}} />);
  const before = lastPose()[0];
  await step(100);
  expect(lastPose()[0]).toBe(before);
  view.unmount();
  expect(h.ridersFreed).toBe(1);
});

it("tilts the rider with the road's climb and leans them into a turn, eased", async () => {
  // 150 m east climbing 10 %, then a bend of 30 m in radius to the left (north), level.
  const line: CourseSample[] = [];
  const put = (x: number, z: number, y: number) => {
    const last = line[line.length - 1];
    const d = last ? last.distance_m + Math.hypot(x - lastAt[0], z - lastAt[1]) : 0;
    lastAt = [x, z];
    line.push({ distance_m: d, lat: toLat(f, z), lon: toLon(f, x), elevation_m: y, grade_pct: 0 });
  };
  let lastAt: [number, number] = [0, 0];
  for (let x = 0; x <= 150; x += 5) put(x, 0, 100 + x * 0.1);
  for (let a = 1; a <= 24; a++) put(150 + 30 * Math.sin((a * Math.PI) / 24), -30 + 30 * Math.cos((a * Math.PI) / 24), 115);
  const world = fakeWorld();
  (world as { road: unknown }).road = layRoad(line, f);
  builds(world);
  const stretch = { start: 0, finish: 240 };
  const view = render(<World3D points={line} window={stretch} rider={{ distance_m: 60, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  // On the climb: the front is up by the grade's angle, and no lean on a straight.
  expect(bike().rotation.order).toBe("YXZ");
  expect(bike().rotation.x).toBeCloseTo(Math.atan(0.1), 2);
  expect(bike().rotation.z).toBeCloseTo(0, 3);

  // Into the bend at 36 km/h: a jump there, so the lean is taken up over frames.
  view.rerender(<World3D points={line} window={stretch} rider={{ distance_m: 200, speed_kmh: 36 }} onFail={() => {}} />);
  await step(16);
  const early = bike().rotation.z;
  expect(early).toBeGreaterThan(0);
  expect(early).toBeLessThan(0.1);
  for (let i = 0; i < 40; i++) await step(16);
  // 10 m/s round 30 m: atan(100 / 30 / 9.81) is 0.33; the road is smoothed a little wider.
  expect(bike().rotation.z).toBeGreaterThan(0.2);
  expect(bike().rotation.z).toBeLessThan(0.36);
  expect(Math.abs(bike().rotation.x)).toBeLessThan(0.03);
});

it("takes a new cadence when nothing else of the report has changed", async () => {
  builds(fakeWorld());
  const at = { distance_m: 100, speed_kmh: 30 };
  const view = render(<World3D points={points} window={span} rider={{ ...at, cadence_rpm: 60 }} onFail={() => {}} />);
  await settle();
  await step(100);
  const one = lastPose()[0];
  await step(100);
  expect(lastPose()[0] - one).toBeCloseTo(0.1 * 2 * Math.PI, 5);
  view.rerender(<World3D points={points} window={span} rider={{ ...at, cadence_rpm: 120 }} onFail={() => {}} />);
  const two = lastPose()[0];
  await step(100);
  expect(lastPose()[0] - two).toBeCloseTo(0.2 * 2 * Math.PI, 5);
});

it("asks the app for the tiles of places, and takes a tile that did not come as none (#436)", async () => {
  const asked = vi.fn((..._args: unknown[]) => new Promise(() => {}));
  h.build = asked;
  const fetched = vi.fn(async (_url: string) => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0x1a, 0, 7]).buffer }));
  vi.stubGlobal("fetch", fetched);
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  const places = asked.mock.calls[0][5] as (zoom: number, x: number, y: number) => Promise<Uint8Array | null>;
  expect([...(await places(14, 8, 9))!]).toEqual([0x1a, 0, 7]);
  expect(fetched.mock.calls[0][0]).toMatch(/places\/14\/8\/9$/);
  // Offline, or no such tile: the app answers that there is none, and is asked for the next.
  fetched.mockResolvedValueOnce({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) });
  expect(await places(14, 8, 10)).toBeNull();
  expect(await places(14, 8, 11)).not.toBeNull();
  expect(fetched).toHaveBeenCalledTimes(3);
  // Refused: the places are off. This world asks no more.
  fetched.mockResolvedValueOnce({ ok: false, status: 403, arrayBuffer: async () => new ArrayBuffer(0) });
  expect(await places(14, 8, 12)).toBeNull();
  expect(await places(14, 8, 13)).toBeNull();
  expect(fetched).toHaveBeenCalledTimes(4);
  // The next world asks anew: the switch may have been turned since.
  cleanup();
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  const next = asked.mock.calls[1][5] as typeof places;
  expect(await next(14, 8, 13)).not.toBeNull();
});

it("builds with the places it is given, anew when they change, and from the terrain alone when given none", () => {
  const asked = vi.fn((..._args: unknown[]) => new Promise(() => {}));
  h.build = asked;
  const mine = vi.fn(async () => null);
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} fetchPlaces={mine} />);
  expect(asked.mock.calls[0][5]).toBe(mine);
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} fetchPlaces={null} />);
  expect(asked.mock.calls.length).toBe(2);
  expect(asked.mock.calls[1][5]).toBeNull();
});

it("credits the map once the world is placed from it, and the terrain always", async () => {
  const credit = () => screen.getByTestId("world-credit");
  const links = () => [...credit().querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  // From the terrain alone: its tiles' makers, and no one else.
  expect(links()).toEqual([["Mapzen", "https://github.com/tilezen/joerd/blob/master/docs/attribution.md"]]);
  expect(credit().getAttribute("translate")).toBe("no");
  view.unmount();

  placesFrom = "osm";
  builds(fakeWorld());
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  expect(links()).toEqual([
    ["OpenStreetMap", "https://www.openstreetmap.org/copyright"],
    ["OpenFreeMap", "https://openfreemap.org"],
    ["OpenMapTiles", "https://www.openmaptiles.org"],
    ["Mapzen", "https://github.com/tilezen/joerd/blob/master/docs/attribution.md"],
  ]);
  expect(credit().textContent).toContain("© OpenStreetMap");
});
