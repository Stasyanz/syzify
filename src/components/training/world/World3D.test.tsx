// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { Group, type Camera, type Object3D, type Scene } from "three";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CourseSample } from "../../../lib/types";
import type { World } from "./buildWorld";
import { frameAt, toLat, toLon } from "./geo";
import { layRoad } from "./road";

const h = vi.hoisted(() => ({
  noWebGL: false,
  renderers: [] as { frames: number; scene: unknown; camera: unknown; disposed: boolean; domElement: HTMLCanvasElement; setSize: (w: number, h: number) => void }[],
  build: (..._args: unknown[]): Promise<unknown> => Promise.resolve(null),
  fetchTerrarium: (_url: string): Promise<Float32Array | null> => Promise.resolve(null),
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
  }
  return { ...three, WebGLRenderer };
});
vi.mock("./buildWorld", () => ({ buildWorld: (...args: unknown[]) => h.build(...args) }));
vi.mock("./dem", async (original) => ({ ...(await original<typeof import("./dem")>()), fetchTerrarium: (url: string) => h.fetchTerrarium(url) }));

import World3D from "./World3D";

const f = frameAt(45, 7);
/** 300 m east along z = 0 at 100 m. */
const points: CourseSample[] = [0, 300].map((x) => ({ distance_m: x, lat: toLat(f, 0), lon: toLon(f, x), elevation_m: 100, grade_pct: 0 }));
const span = { start: 0, finish: 300 };

let groundY = 0;
function fakeWorld() {
  const world = {
    group: new Group(),
    road: layRoad(points, f),
    ground: { height: () => groundY },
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
const bike = () => (renderer().scene as Scene).children.find((c: Object3D) => c instanceof Group && c.children.length === 5)!;
const note = () => document.querySelector("pre")!.textContent!;

beforeEach(() => {
  clock = 1000;
  groundY = 0;
  frame = null;
  h.noWebGL = false;
  h.renderers.length = 0;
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
  expect(canvas.isConnected).toBe(false);
});
