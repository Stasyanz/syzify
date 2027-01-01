// @vitest-environment happy-dom
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import {
  ACESFilmicToneMapping,
  BackSide,
  BufferGeometry,
  Color,
  DirectionalLight,
  Group,
  HemisphereLight,
  LightShadow,
  LinearToneMapping,
  ShaderChunk,
  LineSegments,
  Mesh,
  NeutralToneMapping,
  NoToneMapping,
  PCFShadowMap,
  Points,
  Vector3,
  PlaneGeometry,
  ShaderMaterial,
  type Camera,
  type PerspectiveCamera,
  type Fog,
  type MeshBasicMaterial,
  type MeshLambertMaterial,
  type Object3D,
  type Scene,
} from "three";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { CourseSample } from "../../../lib/types";
import type { World } from "./buildWorld";
import { frameAt, toLat, toLon } from "./geo";
import { builtModels } from "../../../test/glb";
import type { Models } from "./models";
import { eased, leanQuick, sprung } from "./rider";
import { layRoad } from "./road";
import { NATURAL, STYLES, type Style } from "./style";
import { sunAt } from "./sun";
import { FAR, LOOK_OVER, NEAR, NEAR_PLANE, lensFor } from "./camera";
import { toned } from "./daylight";

const h = vi.hoisted(() => ({
  noWebGL: false,
  renderers: [] as { frames: number; scene: unknown; camera: unknown; disposed: boolean; lost: boolean; localClippingEnabled: boolean; asked: unknown; domElement: HTMLCanvasElement; setSize: (w: number, h: number) => void }[],
  build: (..._args: unknown[]): Promise<unknown> => Promise.resolve(null),
  fetchTerrarium: (_url: string): Promise<Float32Array | null> => Promise.resolve(null),
  /** Every pose the rider's model was given: the cranks' angle, the metres rolled. */
  poses: [] as [number, number][],
  ridersFreed: 0,
  // Every view makes the figure twice: the rider, then the road's picture of them (#468).
  ridersMade: 0,
  twinPoses: [] as [number, number][],
  twinsFreed: 0,
  /** Where the style's models are served from; none unless a test says. */
  modelsUrl: null as string | null,
  /** And the rider's model; none unless a test says. */
  riderUrl: null as string | null,
}));

// No WebGL in a test: a renderer that counts its frames.
vi.mock("three", async (original) => {
  const three = await original<typeof import("three")>();
  class WebGLRenderer {
    domElement = document.createElement("canvas");
    shadowMap = { enabled: false, type: 0 };
    toneMapping = 0;
    localClippingEnabled = false;
    info = { render: { calls: 7, triangles: 1234 } };
    capabilities = { getMaxAnisotropy: () => 8 };
    frames = 0;
    scene: unknown = null;
    camera: unknown = null;
    disposed = false;
    lost = false;
    setSize = vi.fn();
    asked: unknown;
    constructor(asked?: unknown) {
      if (h.noWebGL) throw new Error("no WebGL here");
      this.asked = asked;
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
      const twin = h.ridersMade++ % 2 === 1;
      return {
        group: model.group,
        pose(crank: number, rolled: number) {
          (twin ? h.twinPoses : h.poses).push([crank, rolled]);
          model.pose(crank, rolled);
        },
        dispose() {
          if (twin) h.twinsFreed++;
          else h.ridersFreed++;
          model.dispose();
        },
      };
    },
  };
});
vi.mock("./buildWorld", () => ({ buildWorld: (...args: unknown[]) => h.build(...args) }));
vi.mock("./style", async (original) => ({ ...(await original<typeof import("./style")>()), modelsUrl: () => h.modelsUrl, riderUrl: () => h.riderUrl }));
vi.mock("./dem", async (original) => ({ ...(await original<typeof import("./dem")>()), fetchTerrarium: (url: string) => h.fetchTerrarium(url) }));

import World3D from "./World3D";

const f = frameAt(45, 7);
/** 300 m east along z = 0 at 100 m. */
const points: CourseSample[] = [0, 300].map((x) => ({ distance_m: x, lat: toLat(f, 0), lon: toLon(f, x), elevation_m: 100, grade_pct: 0 }));
const span = { start: 0, finish: 300 };

let groundY = 0;
/** The terrain's height everywhere, metres: over the rider's eye, it hides the sun. */
let terrainY = 0;
let seaLevel = 0;
let placesFrom: "osm" | "terrain" = "terrain";
let roadSnow = (_distance: number) => 0;
function fakeWorld(course: CourseSample[] = points) {
  const world = {
    group: new Group(),
    road: layRoad(course, f),
    ground: { height: () => groundY, land: () => terrainY, sea: seaLevel },
    places: { source: placesFrom },
    stats: { tiles: 3, tilesMs: 12, readyMs: 20, meshMs: 34, triangles: 2_500_000, trees: 99, chunks: 2, squares: 40, roadKm: 0.3 },
    lamps: { count: 3, lit: vi.fn(), group: new Group(), dispose: vi.fn() },
    look: vi.fn(),
    night: vi.fn(),
    wet: vi.fn(),
    snow: (distance: number) => roadSnow(distance),
    dispose: vi.fn(),
  };
  return world as unknown as World & { look: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; lamps: { lit: ReturnType<typeof vi.fn> }; night: ReturnType<typeof vi.fn> };
}
/** Where the rider is, as the last build was told to ask (#508). */
let riderOf: () => number = () => NaN;
/** Where it said the rider was as the build began, before any frame. */
let riderAtBuild = NaN;
/** A build that is ready at once and done a moment later. */
function builds(world: World) {
  h.build = (...args) => {
    riderOf = args[7] as () => number;
    riderAtBuild = riderOf();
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
/** What holds the road's picture of the rider (#468). */
const glass = () => (renderer().scene as Scene).children.find((c: Object3D) => c.name === "mirror")!;

beforeEach(() => {
  clock = 1000;
  groundY = 0;
  terrainY = 0;
  seaLevel = 0;
  placesFrom = "terrain";
  frame = null;
  h.noWebGL = false;
  h.renderers.length = 0;
  h.poses.length = 0;
  h.ridersFreed = 0;
  h.ridersMade = 0;
  h.twinPoses.length = 0;
  h.twinsFreed = 0;
  roadSnow = () => 0;
  h.modelsUrl = null;
  h.riderUrl = null;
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
  // The build is told where the rider is now: it builds from there (#508).
  expect(riderOf()).toBeCloseTo(100, 1);
  // And was told so before the first frame: the first piece is chosen then.
  expect(riderAtBuild).toBeCloseTo(100, 1);
  // What it draws and what the world is made of.
  expect(note()).toBe("63 fps · 7 calls · 1k tris · script 0.0 ms\n0.3 km · 2 chunks · 40 squares · 2.50M tris · 99 trees · 3 tiles\ntiles 12 ms · ready 20 ms · meshes 34 ms");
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
  // And the build is told so: what it builds next is by where the rider is now (#508).
  expect(riderOf()).toBeCloseTo(250.2, 0);
  // The same world: a report does not build another.
  expect(h.renderers.length).toBe(1);
});

it("rides on through a report that comes late: the rider slows a little, and is not put back (#472)", async () => {
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 36 }} onFail={() => {}} />);
  await settle();
  await step(16);
  for (let i = 0; i < 5; i++) await step(100);
  const before = bike().position.x;
  expect(before).toBeCloseTo(105.2, 0);
  // The report says a metre less than where the rider is shown.
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: before - 1.2, speed_kmh: 36 }} onFail={() => {}} />);
  await step(16);
  // A frame of 10 m/s is 16 cm: all but a little of it is ridden.
  expect(bike().position.x - before).toBeGreaterThan(0.14);
  expect(bike().position.x - before).toBeLessThan(0.16);
  await step(16);
  expect(bike().position.x - before).toBeGreaterThan(0.28);
});

it("keeps a report's clock when the cadence alone is new, and stops the rider when no report comes (#472)", async () => {
  builds(fakeWorld());
  const at = { distance_m: 100, speed_kmh: 36 };
  const view = render(<World3D points={points} window={span} rider={{ ...at, cadence_rpm: 80 }} onFail={() => {}} />);
  await settle();
  await step(16);
  // Three seconds with a new cadence every tenth of one, and no word of the place.
  for (let i = 0; i < 30; i++) {
    view.rerender(<World3D points={points} window={span} rider={{ ...at, cadence_rpm: 81 + (i % 2) }} onFail={() => {}} />);
    await step(100);
  }
  // The report is ridden on from for 1.5 s, 15 m, and the rider brakes a few metres past: not 30 m on.
  const stopped = bike().position.x;
  expect(stopped).toBeGreaterThan(115);
  expect(stopped).toBeLessThan(120);
  await step(100);
  expect(bike().position.x).toBeCloseTo(stopped, 2);
  // The legs take the new cadence all the same.
  expect(lastPose()[0]).toBeGreaterThan(0);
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

it("moves the sun's shadow box with the rider by whole texels of its map, and asks little slack of a shadow (#460)", async () => {
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const sun = (renderer().scene as Scene).children.find((c) => c instanceof DirectionalLight) as DirectionalLight;
  // Half a metre of slack along the light left the ground behind a trunk lit; the lift keeps a roof clear of its own shadow.
  expect(sun.shadow.bias * (sun.shadow.camera.far - sun.shadow.camera.near)).toBeCloseTo(-0.06, 9);
  expect(sun.shadow.normalBias).toBeCloseTo(0.32, 9);
  // The map is read the one soft way three has: another lets light through a shadow.
  expect((renderer() as unknown as { shadowMap: { enabled: boolean; type: number } }).shadowMap).toEqual({ enabled: true, type: PCFShadowMap });
  expect([sun.shadow.mapSize.x, sun.shadow.camera.right - sun.shadow.camera.left, sun.shadow.camera.far]).toEqual([4096, 960, 1200]);
  /** Where a tree by the road falls on the shadow map, in texels, and where the box is aimed. */
  const seen = () => {
    sun.updateMatrixWorld();
    sun.target.updateMatrixWorld();
    sun.shadow.camera.updateProjectionMatrix();
    sun.shadow.updateMatrices(sun);
    const at = new Vector3(7.3, 100.4, 90.1).applyMatrix4(sun.shadow.matrix);
    return { u: at.x * 4096, v: at.y * 4096, aim: sun.target.position.clone(), from: sun.position.clone().sub(sun.target.position) };
  };
  const part = (n: number) => n - Math.floor(n);
  const apart = (a: number, b: number) => Math.min(Math.abs(a - b), 1 - Math.abs(a - b));
  const first = seen();
  let far = 0;
  // Each a new place, over the 40 m a late report is eased across (FOLLOW_SNAP): the rider is put there at once.
  for (const distance of [143.33, 187.71, 231.05, 275.4]) {
    view.rerender(<World3D points={points} window={span} rider={{ distance_m: distance, speed_kmh: 0 }} onFail={() => {}} />);
    for (let i = 0; i < 40; i++) await step(16);
    const now = seen();
    // The tree is on the same part of a texel as it was; the light comes the same way, from 600 m off.
    expect(apart(part(now.u), part(first.u))).toBeLessThan(1e-4);
    expect(apart(part(now.v), part(first.v))).toBeLessThan(1e-4);
    expect(now.from.distanceTo(first.from)).toBeLessThan(1e-6);
    expect(now.from.length()).toBeCloseTo(600, 6);
    // And the box is where the rider was when it was last drawn, no farther than a texel, 23 cm: they have gone
    // more than a step, so it was drawn anew for this place.
    expect(now.aim.distanceTo(bike().position)).toBeLessThan(0.3);
    far = Math.max(far, now.aim.distanceTo(first.aim));
  }
  expect(far).toBeGreaterThan(20);
});

it("draws the world's shadows by steps and the rider's own every frame, each on a map of its own (#514, #515)", async () => {
  builds(fakeWorld());
  const show = (distance: number, weather?: "clear" | "fog") => (
    <World3D points={points} window={span} rider={{ distance_m: distance, speed_kmh: 0 }} onFail={() => {}} daytime="noon" weather={weather} clock={() => new Date("2026-06-21T03:00:00Z")} />
  );
  const view = render(show(100, "clear"));
  await settle();
  await step(16);
  const lights = () => (renderer().scene as Scene).children.filter((c) => c instanceof DirectionalLight) as DirectionalLight[];
  const [sun, shade] = lights();
  expect(lights().length).toBe(2);
  // The sun's map is the world's: wide, and not drawn unless asked for. It goes by layers of its own, which
  // the rider is not on; the camera sees the rider all the same.
  expect(sun.shadow.autoUpdate).toBe(false);
  expect([sun.shadow.camera.layers.test(bike().layers), camera().layers.test(bike().layers)]).toEqual([false, true]);
  expect(sun.shadow.camera.layers.mask & ~1).not.toBe(0);
  // The second light gives no light and has the rider's map: fine, drawn every frame, of the rider alone.
  expect([shade.intensity, shade.castShadow, shade.shadow.autoUpdate]).toEqual([0, true, true]);
  expect([shade.shadow.mapSize.x, shade.shadow.camera.right - shade.shadow.camera.left, shade.shadow.camera.near, shade.shadow.camera.far]).toEqual([1024, 4.8, 1, 140]);
  expect(shade.shadow.bias * (shade.shadow.camera.far - shade.shadow.camera.near)).toBeCloseTo(-0.02, 9);
  expect(shade.shadow.normalBias).toBe(0.01);
  // Three.js's lighting is taught the second map.
  expect(ShaderChunk.lights_fragment_begin).toContain("directionalShadowMap[ 1 ]");

  /** A frame, and whether the world's shadows were asked for in it. */
  const drawn = async (ms: number) => {
    sun.shadow.needsUpdate = false;
    await step(ms);
    return sun.shadow.needsUpdate;
  };
  // The world has come: drawn at the first frame, then kept.
  expect(sun.shadow.needsUpdate).toBe(true);
  expect(await drawn(16)).toBe(false);
  const aimed = sun.target.position.clone();
  // Every part of the rider is on the rider's layer alone, and the rider's map sees it and nothing of the world.
  bike().traverse((part) => expect(part.layers.mask).toBe(2));
  expect(shade.shadow.camera.layers.mask).toBe(2);
  expect(shade.shadow.camera.layers.test(sun.layers)).toBe(false);
  // The rider's lamp is over the rider, up the same light as the sun's, and looks at their middle.
  const overRider = () => {
    expect(shade.target.position.x).toBeCloseTo(bike().position.x, 6);
    expect(shade.target.position.y).toBeCloseTo(bike().position.y + 0.9, 6);
    expect(shade.target.position.z).toBeCloseTo(bike().position.z, 6);
    const up = shade.position.clone().sub(shade.target.position);
    expect(up.length()).toBeCloseTo(60, 6);
    expect(up.normalize().distanceTo(sun.position.clone().sub(sun.target.position).normalize())).toBeLessThan(1e-6);
  };
  overRider();
  // A short way on: the rider's lamp goes with them, the world's box stays, its shadows kept.
  view.rerender(show(120, "clear"));
  let asked = false;
  for (let i = 0; i < 40; i++) asked = (await drawn(16)) || asked;
  expect(bike().position.x).toBeGreaterThan(100.5);
  expect(bike().position.x).toBeLessThan(121);
  expect(asked).toBe(false);
  expect(sun.target.position.equals(aimed)).toBe(true);
  overRider();
  // Seconds gone by, the rider where they were: the world stands whole, its shadows are kept.
  for (let i = 0; i < 10; i++) asked = (await drawn(500)) || asked;
  expect(asked).toBe(false);
  expect(sun.target.position.equals(aimed)).toBe(true);
  // More than a step on: drawn anew at once.
  view.rerender(show(170, "clear"));
  asked = false;
  for (let i = 0; i < 40; i++) asked = (await drawn(16)) || asked;
  expect(asked).toBe(true);
  expect(sun.target.position.distanceTo(bike().position)).toBeLessThan(0.3);
  // A fog leaves no shadows: both lights cease to cast together, or three.js would count the rider's first.
  view.rerender(show(170, "fog"));
  await settle();
  await step(16);
  expect([sun.castShadow, shade.castShadow]).toEqual([false, false]);
  view.rerender(show(170, "clear"));
  await settle();
  expect(await drawn(16)).toBe(true);
  expect([sun.castShadow, shade.castShadow]).toEqual([true, true]);
});

it("casts both shadows, the sun's first, when told neither the time nor a weather (#514, #515)", async () => {
  builds(fakeWorld());
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const lights = (renderer().scene as Scene).children.filter((c) => c instanceof DirectionalLight) as DirectionalLight[];
  // The scene's order is three.js's order of the maps: the sun's map first, the rider's second.
  expect(lights.map((light) => [light.intensity > 0, light.castShadow])).toEqual([[true, true], [false, true]]);
});

it("draws the shadows of a world still being built anew every second, and once more when it stands (#514)", async () => {
  const world = fakeWorld();
  let stands!: (w: World) => void;
  h.build = (...args) => {
    (args[4] as (w: World) => void)(world);
    return new Promise<World>((done) => (stands = done));
  };
  render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const sun = (renderer().scene as Scene).children.find((c) => c instanceof DirectionalLight) as DirectionalLight;
  const drawn = async (ms: number) => {
    sun.shadow.needsUpdate = false;
    await step(ms);
    return sun.shadow.needsUpdate;
  };
  // The road and the ground have come: drawn. Its trees and houses come piece by piece: drawn anew each second.
  expect(sun.shadow.needsUpdate).toBe(true);
  expect(await drawn(500)).toBe(false);
  expect(await drawn(499)).toBe(false);
  expect(await drawn(2)).toBe(true);
  expect(await drawn(1001)).toBe(true);
  // All of it stands: once more, at once, and then kept.
  await act(async () => stands(world));
  expect(await drawn(16)).toBe(true);
  expect(await drawn(5000)).toBe(false);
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
  // The sun's and the rider's own.
  expect(freed).toHaveBeenCalledTimes(2);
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

/** 150 m east climbing 10 %, then a bend of 30 m in radius to the left (north), level. */
function climbThenBend(): CourseSample[] {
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
  return line;
}

it("tilts the rider with the road's climb and leans them into a turn, over frames", async () => {
  const line = climbThenBend();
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

it("throws the rider into the turn as a spring, the quicker for their speed, and eases the climb as before (#495)", async () => {
  const line = climbThenBend();
  const world = fakeWorld();
  (world as { road: unknown }).road = layRoad(line, f);
  builds(world);
  const stretch = { start: 0, finish: 240 };
  const view = render(<World3D points={line} window={stretch} rider={{ distance_m: 60, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const climb = bike().rotation.x;
  // Into the bend at 36 km/h, a jump there: upright, on a level road.
  view.rerender(<World3D points={line} window={stretch} rider={{ distance_m: 195, speed_kmh: 36 }} onFail={() => {}} />);
  const seen: number[] = [];
  const pitch: number[] = [];
  for (let i = 0; i < 3; i++) {
    await step(50);
    seen.push(bike().rotation.z);
    pitch.push(bike().rotation.x);
  }
  for (let i = 0; i < 30; i++) await step(50);
  const whole = bike().rotation.z;
  // The lean gathers way: more in each frame than in the one before (a share of what is left would be less).
  expect(seen[1] - seen[0]).toBeGreaterThan(seen[0]);
  expect(seen[2] - seen[1]).toBeGreaterThan(seen[1] - seen[0]);
  // It is the spring, as quick as 36 km/h makes it.
  expect(seen[0] / whole).toBeCloseTo(sprung({ at: 0, rate: 0 }, 1, leanQuick(36), 0.05).at, 2);
  expect(seen[1] / whole).toBeCloseTo(sprung({ at: 0, rate: 0 }, 1, leanQuick(36), 0.1).at, 2);
  // The climb goes by a share of what is left, at its own rate.
  expect(pitch[0]).toBeCloseTo(eased(climb, 0, 4, 0.05), 3);
  expect(pitch[1]).toBeCloseTo(eased(climb, 0, 4, 0.1), 3);
  view.unmount();

  // A rider first seen in the bend is leant at once: the spring is for what changes, not for the first frame.
  builds(world);
  const there = render(<World3D points={line} window={stretch} rider={{ distance_m: 200, speed_kmh: 36 }} onFail={() => {}} />);
  await settle();
  await step(16);
  expect(bike().rotation.z).toBeGreaterThan(0.2);
  there.unmount();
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

/** What the view's scene is made of, once a frame is drawn. */
/** A colour as the picture's tone leaves it: the fog's, for the fog to be the sky's own colour as seen (#440). */
const seen = (color: string, exposure = 1, tone: Style["post"]["tone"] = "neutral") => `#${toned(new Color(color), tone, exposure).getHexString()}`;

function look() {
  const scene = renderer().scene as Scene;
  const fog = scene.fog as Fog;
  const sky = scene.children.find((c) => c instanceof HemisphereLight) as HemisphereLight;
  const sun = scene.children.find((c) => c instanceof DirectionalLight) as DirectionalLight;
  const meshes = scene.children.filter((c): c is Mesh => c instanceof Mesh);
  const dome = meshes.find((m) => m.material instanceof ShaderMaterial)!.material as ShaderMaterial;
  const sea = meshes.find((m) => m.geometry instanceof PlaneGeometry)!.material as MeshLambertMaterial;
  const hex = (c: Color) => `#${c.getHexString()}`;
  return {
    background: hex(scene.background as Color),
    fog: [hex(fog.color), fog.near, fog.far],
    sky: [hex(sky.color), hex(sky.groundColor), sky.intensity],
    sun: [hex(sun.color), sun.intensity],
    sunFrom: sun.position.clone().sub(sun.target.position).toArray().map((n) => Math.round(n)),
    dome: [hex(dome.uniforms.horizon.value as Color), hex(dome.uniforms.zenith.value as Color)],
    sea: hex(sea.color),
    tone: (renderer() as unknown as { toneMapping: number }).toneMapping,
    exposure: (renderer() as unknown as { toneMappingExposure: number }).toneMappingExposure,
  };
}

it("draws the world in the natural style unless told another: sky, light, fog, sea, the picture's tone (#437)", async () => {
  const asked = vi.fn((...args: unknown[]) => {
    (args[4] as (w: World) => void)(fakeWorld());
    return new Promise(() => {});
  });
  h.build = asked;
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await step(16);
  expect(look()).toEqual({
    background: "#c3d6e6",
    fog: [seen("#c3d6e6"), 1500, 30_000],
    sky: ["#dfeaff", "#5a6440", 1.25],
    sun: ["#fff0d8", 2.6],
    // 600 m from the rider, toward (−0.55, 0.64, 0.54), whatever its length.
    sunFrom: [-329, 383, 323],
    dome: ["#c3d6e6", "#4f86c6"],
    sea: "#3f7fa8",
    tone: NeutralToneMapping,
    exposure: 1,
  });
  expect((asked.mock.calls[0][6] as { style: Style }).style).toBe(NATURAL);

  const dusk: Style = {
    ...NATURAL,
    id: "dusk",
    sky: { horizon: "#102030", zenith: "#000010" },
    light: { sky: "#112233", ground: "#332211", ambient: 0.5, sun: "#ff8800", sunStrength: 1.5, sunFrom: [0, 30, -40] },
    fog: { near: 200, far: 9000 },
    sea: "#001122",
    post: { tone: "aces", exposure: 0.8 },
  };
  // Another style: another world, built anew.
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} style={dusk} />);
  expect(asked.mock.calls.length).toBe(2);
  expect((asked.mock.calls[1][6] as { style: Style }).style).toBe(dusk);
  await step(16);
  expect(look()).toEqual({
    background: "#102030",
    fog: [seen("#102030", 0.8, "aces"), 200, 9000],
    sky: ["#112233", "#332211", 0.5],
    sun: ["#ff8800", 1.5],
    sunFrom: [0, 360, -480],
    dome: ["#102030", "#000010"],
    sea: "#001122",
    tone: ACESFilmicToneMapping,
    exposure: 0.8,
  });
  for (const [tone, mapping] of [["linear", LinearToneMapping], ["none", NoToneMapping], ["neutral", NeutralToneMapping]] as const) {
    view.rerender(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} style={{ ...dusk, post: { tone, exposure: 1 } }} />);
    await step(16);
    expect(look().tone).toBe(mapping);
  }
});

/** The models the last world asked for was given, once they are read (or not). */
const modelsGiven = (asked: { mock: { calls: unknown[][] } }) => (asked.mock.calls[asked.mock.calls.length - 1][6] as { models: Promise<Models | null> | null }).models;

it("reads a style's models from where they are served, and builds without them when they do not come", async () => {
  const asked = vi.fn((..._args: unknown[]) => new Promise(() => {}));
  h.build = asked;
  const bytes = await builtModels("natural.glb");
  const at = (props: Partial<Parameters<typeof World3D>[0]>) => {
    cleanup();
    render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} {...props} />);
    return modelsGiven(asked);
  };
  // A style whose file is not there: nothing to read.
  h.modelsUrl = null;
  const mine = vi.fn(async (_url: string) => bytes);
  expect(at({ fetchModels: mine })).toBeNull();
  expect(mine).not.toHaveBeenCalled();

  h.modelsUrl = "/assets/natural-1a2b.glb";
  const models = (await at({ fetchModels: mine }))!;
  expect(mine).toHaveBeenCalledWith("/assets/natural-1a2b.glb");
  expect(models.houses.length).toBe(8);
  expect(models.conifer.length).toBe(3);
  // The houses are the region's the course lies in (#437): by its middle, and how high it lies on average.
  const longs = async (line: [lat: number, lon: number, high: number][]) => {
    const course: CourseSample[] = line.map(([lat, lon, high], i) => ({ distance_m: i * 100, lat, lon, elevation_m: high, grade_pct: 0 }));
    return (await at({ fetchModels: mine, points: course }))!.houses.map((house) => Math.round(house.length * 10) / 10);
  };
  const own = [9, 10.5, 15, 12, 17, 14, 18, 22];
  const alpine = [11, 8.5, 14, 15, 15, 14, 18, 22];
  expect(await longs([[52, 5, 0], [52, 5.001, 0]])).toEqual(own);
  expect(await longs([[46.5, 11.8, 1500], [46.5, 11.801, 1500], [46.5, 11.802, 1500]])).toEqual(alpine);
  // In the middle, not at the start; and high on average, not in the middle.
  expect(await longs([[52, 5, 900], [46.5, 11.8, 900], [52, 5.001, 900]])).toEqual(alpine);
  expect(await longs([[46.5, 11.8, 900], [52, 5, 900], [46.5, 11.801, 900]])).toEqual(own);
  expect(await longs([[46.5, 11.8, 0], [46.5, 11.801, 0], [46.5, 11.802, 1800]])).toEqual(alpine);
  expect(await longs([[46.5, 11.8, 0], [46.5, 11.801, 1790], [46.5, 11.802, 0]])).toEqual(own);
  expect(await longs([[59.9, 10.8, 100], [59.9, 10.801, 100]])).toEqual([9, 10.5, 12, 15, 16, 14, 18, 22]);
  // And the trees of the grove it lies in (#516): palms on a warm coast, with how low they grow told to the
  // world; in the north none of either.
  const grove = async (lat: number, lon: number) => {
    const course: CourseSample[] = [0, 1].map((i) => ({ distance_m: i * 100, lat, lon: lon + i * 0.001, elevation_m: 10, grade_pct: 0 }));
    const read = (await at({ fetchModels: mine, points: course }))!;
    return [read.palm.length, (asked.mock.lastCall![6] as { palms?: unknown }).palms];
  };
  expect(await grove(36.7, -4.4)).toEqual([3, { below: 200 }]);
  expect(await grove(59.9, 10.8)).toEqual([0, undefined]);
  // How low is the grove's to say.
  const low = { ...NATURAL, models: { ...NATURAL.models!, groves: [{ ...NATURAL.models!.groves![0], below: 120 }] } };
  await at({ fetchModels: mine, style: low, points: [0, 1].map((i) => ({ distance_m: i * 100, lat: 36.7, lon: -4.4 + i * 0.001, elevation_m: 10, grade_pct: 0 })) });
  expect((asked.mock.lastCall![6] as { palms?: unknown }).palms).toEqual({ below: 120 });
  // A style with no models has no groves to tell of.
  h.modelsUrl = null;
  await at({ fetchModels: mine, look: "natural", style: { ...NATURAL, models: undefined }, points: [0, 1].map((i) => ({ distance_m: i * 100, lat: 36.7, lon: -4.4 + i * 0.001, elevation_m: 10, grade_pct: 0 })) });
  expect((asked.mock.lastCall![6] as { palms?: unknown }).palms).toBeUndefined();
  h.modelsUrl = "/assets/natural-1a2b.glb";
  mine.mockClear();
  await at({ fetchModels: mine });
  // A style that names no models, and a view told to draw by rule.
  expect(at({ fetchModels: mine, style: { ...NATURAL, models: null } })).toBeNull();
  expect(at({ fetchModels: null })).toBeNull();
  expect(mine).toHaveBeenCalledTimes(1);
  // A file that does not come, and one that is no file of models: without them, and no failure.
  expect(await at({ fetchModels: async () => Promise.reject(new Error("offline")) })).toBeNull();
  expect(await at({ fetchModels: async () => new Uint8Array([1, 2, 3]).buffer })).toBeNull();

  // Left to itself the view takes the file from the app's own bundle.
  const fetched = vi.fn(async (_url: string) => ({ ok: true, status: 200, arrayBuffer: async () => bytes }));
  vi.stubGlobal("fetch", fetched);
  expect((await at({ fetchPlaces: null }))!.broadleaf.length).toBe(3);
  expect(fetched).toHaveBeenCalledTimes(1);
  expect(fetched).toHaveBeenCalledWith("/assets/natural-1a2b.glb");
  fetched.mockResolvedValueOnce({ ok: false, status: 404, arrayBuffer: async () => bytes });
  expect(await at({ fetchPlaces: null })).toBeNull();
  expect(fetched).toHaveBeenCalledTimes(2);
});

it("builds anew with another reader of models, and says in development why a style's models were not read", async () => {
  const asked = vi.fn((..._args: unknown[]) => new Promise(() => {}));
  h.build = asked;
  h.modelsUrl = "/assets/natural.glb";
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const offline = async () => Promise.reject(new Error("offline"));
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} fetchModels={offline} />);
  expect(await modelsGiven(asked)).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith('The models of the style "natural" are not read: offline');
  // The same reader: the same world. Another: another.
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 5, speed_kmh: 0 }} onFail={() => {}} fetchModels={offline} />);
  expect(asked.mock.calls.length).toBe(1);
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 5, speed_kmh: 0 }} onFail={() => {}} fetchModels={null} />);
  expect(asked.mock.calls.length).toBe(2);
  expect(modelsGiven(asked)).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);
  // In a release there is no one to tell.
  vi.stubEnv("DEV", false);
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 5, speed_kmh: 0 }} onFail={() => {}} fetchModels={async () => Promise.reject(new Error("again"))} />);
  expect(await modelsGiven(asked)).toBeNull();
  vi.unstubAllEnvs();
  expect(asked.mock.calls.length).toBe(3);
  expect(warn).toHaveBeenCalledTimes(1);
});

it("draws the water after the sky and before the world, without depths, and lets the ground cut itself at it (#454)", async () => {
  builds(fakeWorld());
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const scene = renderer().scene as Scene;
  const sea = scene.children.find((c): c is Mesh => c instanceof Mesh && c.geometry instanceof PlaneGeometry)!;
  const water = sea.material as MeshLambertMaterial;
  expect([water.depthTest, water.depthWrite]).toEqual([false, false]);
  const sky = scene.children.find((c): c is Mesh => c instanceof Mesh && c.geometry.type === "SphereGeometry")!;
  expect(sky.renderOrder).toBeLessThan(sea.renderOrder);
  expect(sea.renderOrder).toBeLessThan(0);
  expect(renderer().localClippingEnabled).toBe(true);
});

/** Every light of the scene, wherever in it: each is counted for every pixel. The sky's, the sun's and the one
 * that casts the rider's shadow, and no other: none is carried with the rider (#530). */
function lampLights() {
  const kinds: string[] = [];
  (renderer().scene as Scene).traverse((o) => {
    if ((o as { isLight?: boolean }).isLight) kinds.push(o.type);
  });
  return kinds.sort();
}
const LIGHTS = ["DirectionalLight", "DirectionalLight", "HemisphereLight"];
const dome = () => ((renderer().scene as Scene).children.find((c) => c instanceof Mesh && c.material instanceof ShaderMaterial) as Mesh).material as ShaderMaterial;

it("lights the world by the picked time of the course's day, and anew when another is picked, without building it again (#438)", async () => {
  const world = fakeWorld();
  builds(world);
  const built = vi.fn(h.build);
  h.build = built;
  const at = () => new Date("2026-06-21T03:00:00Z");
  const show = (daytime?: "now" | "morning" | "noon" | "sunset" | "night") => <World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} daytime={daytime} clock={at} />;
  const view = render(show("noon"));
  await settle();
  await step(16);
  // Noon at 45° north in June: the style's full day, the sun 68° up in the south.
  expect(look()).toMatchObject({ background: "#c3d6e6", fog: [seen("#c3d6e6"), 1500, 30_000], sky: ["#dfeaff", "#5a6440", 1.25], sun: ["#fff0d8", 2.6], dome: ["#c3d6e6", "#4f86c6"], exposure: 1 });
  const [east, up, south] = look().sunFrom;
  expect(Math.abs(east)).toBeLessThan(4);
  expect(Math.abs(up - 558)).toBeLessThan(2);
  expect(Math.abs(south - 220)).toBeLessThan(3);
  expect(dome().uniforms.glowing.value).toBe(0);
  expect(world.lamps.lit).toHaveBeenLastCalledWith(0);
  expect(world.night).toHaveBeenLastCalledWith(0);
  expect(lampLights()).toEqual(LIGHTS);

  view.rerender(show("night"));
  await step(16);
  const night = NATURAL.times.night;
  expect(look()).toMatchObject({
    background: night.sky.horizon,
    fog: [seen(night.sky.horizon, night.exposure), 1500, 30_000],
    sky: [night.light.sky, night.light.ground, night.light.ambient],
    sun: [night.light.sun, night.light.sunStrength],
    dome: [night.sky.horizon, night.sky.zenith],
    exposure: night.exposure,
  });
  // The moon, 48° up: 600 m × sin 48°.
  expect(Math.abs(look().sunFrom[1] - 446)).toBeLessThan(2);
  // The lamps are lit: their pools on the road, the same wherever the rider is. No light is carried with the
  // rider (#530): between the lamps the rider rides in the moon's light and the sky's.
  expect(world.lamps.lit).toHaveBeenLastCalledWith(1);
  expect(world.night).toHaveBeenLastCalledWith(1);
  expect(lampLights()).toEqual(LIGHTS);

  view.rerender(show("sunset"));
  await step(16);
  const low = NATURAL.times.low;
  expect(look()).toMatchObject({ background: low.sky.horizon, sun: [low.light.sun, low.light.sunStrength] });
  expect(dome().uniforms.glowing.value).toBe(1);
  expect(`#${(dome().uniforms.glow.value as Color).getHexString()}`).toBe(low.sky.glow);
  // The glow is where the sun is, 2.5° up in the north-west; the light is cast from no lower than 4°.
  const sunAt = (dome().uniforms.sunAt.value as { toArray: () => number[] }).toArray();
  expect(Math.abs(sunAt[1] - Math.sin((2.5 * Math.PI) / 180))).toBeLessThan(0.01);
  expect(sunAt[0]).toBeLessThan(-0.5);
  expect(sunAt[2]).toBeLessThan(-0.3);
  expect(Math.abs(look().sunFrom[1] - 600 * Math.sin((4 * Math.PI) / 180))).toBeLessThan(1.5);

  // Not told the time, the light stays as it was last set: the view is not built for that.
  expect(built).toHaveBeenCalledTimes(1);
  expect(world.dispose).not.toHaveBeenCalled();
});

it("follows the real time while the ride goes on, every twenty seconds (#438)", async () => {
  const world = fakeWorld();
  builds(world);
  let nowIs = "2026-06-21T11:34:00Z";
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} daytime="now" clock={() => new Date(nowIs)} />);
  await settle();
  await step(16);
  expect(look().background).toBe("#c3d6e6");
  nowIs = "2026-06-21T23:30:00Z";
  await step(19_900);
  expect(look().background).toBe("#c3d6e6");
  await step(120);
  expect(look().background).toBe(NATURAL.times.night.sky.horizon);
  expect(world.lamps.lit).toHaveBeenLastCalledWith(1);
  expect(world.night).toHaveBeenLastCalledWith(1);
  expect(lampLights()).toEqual(LIGHTS);
});

it("takes the time from the clock when given none, and keeps the style's own light when not told the time of day (#438)", async () => {
  const world = fakeWorld();
  builds(world);
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  expect(look()).toMatchObject({ background: "#c3d6e6", sunFrom: [-329, 383, 323] });
  expect(world.lamps.lit).toHaveBeenLastCalledWith(0);
  expect(world.night).toHaveBeenLastCalledWith(0);
  // A night is a night whatever today's date is.
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} daytime="night" />);
  await step(16);
  expect(look().background).toBe(NATURAL.times.night.sky.horizon);
});

it("takes the sun over the middle of the course (#438)", async () => {
  builds(fakeWorld());
  // A course a quarter of the world long, to tell its ends apart: noon by the sun at 97° east is 05:32 at Greenwich.
  const far: CourseSample[] = [7, 97, 97].map((lon, i) => ({ distance_m: i * 100, lat: 45, lon, elevation_m: 100, grade_pct: 0 }));
  render(<World3D points={far} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} daytime="now" clock={() => new Date("2026-06-21T05:32:00Z")} />);
  await settle();
  await step(16);
  // The full day of the middle; at the start the sun is 13° up, and the sky is half the low sun's.
  expect(look()).toMatchObject({ background: "#c3d6e6", sun: ["#fff0d8", 2.6] });
});

it("builds the world in the season told, or in the date's at the course's middle; a new season is a new world (#438)", async () => {
  const asked = vi.fn((...args: unknown[]) => {
    const world = fakeWorld();
    (args[4] as (w: World) => void)(world);
    return Promise.resolve(world);
  });
  h.build = asked;
  const season = () => (asked.mock.calls[asked.mock.calls.length - 1][6] as { season?: string }).season;
  // 45° south at the start, 45° north at the middle and the end.
  const north: CourseSample[] = [-45, 45, 45].map((lat, i) => ({ distance_m: i * 100, lat, lon: 7, elevation_m: 100, grade_pct: 0 }));
  let nowIs = "2026-01-15T12:00:00Z";
  const show = (pick?: "now" | "spring" | "summer" | "autumn" | "winter") => <World3D points={north} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} season={pick} clock={() => new Date(nowIs)} />;
  const view = render(show());
  await settle();
  // Not told: the style as it is.
  expect(season()).toBeUndefined();
  view.rerender(show("autumn"));
  await settle();
  expect(asked).toHaveBeenCalledTimes(2);
  expect(season()).toBe("autumn");
  view.rerender(show("now"));
  await settle();
  expect(season()).toBe("winter");
  expect(asked).toHaveBeenCalledTimes(3);
  // A winter of the north has its snow.
  expect((asked.mock.calls[2][6] as { mild?: boolean }).mild).toBe(false);
  // The same pick is the same world; and so is the season it already is, picked by name.
  view.rerender(show("now"));
  await settle();
  expect(asked).toHaveBeenCalledTimes(3);
  view.rerender(show("winter"));
  await settle();
  expect(asked).toHaveBeenCalledTimes(3);
  view.rerender(show("now"));
  await settle();
  expect(asked).toHaveBeenCalledTimes(3);
  // The real season is that of the day it was picked: it does not turn during a ride.
  nowIs = "2026-07-15T12:00:00Z";
  view.rerender(show("now"));
  await settle();
  expect(asked).toHaveBeenCalledTimes(3);
  expect(season()).toBe("winter");
  view.unmount();
  nowIs = "2026-07-15T12:00:00Z";
  render(show("now"));
  await settle();
  expect(season()).toBe("summer");
});

it("takes the date from the clock for the season when given no other (#438)", async () => {
  const asked = vi.fn((...args: unknown[]) => new Promise(() => void args));
  h.build = asked;
  const tropic: CourseSample[] = [0, 1].map((i) => ({ distance_m: i * 100, lat: 1.3, lon: 103.8, elevation_m: 10, grade_pct: 0 }));
  render(<World3D points={tropic} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} season="now" />);
  await settle();
  // Whatever today is: between the tropics the year has no winter.
  expect((asked.mock.calls[0][6] as { season?: string }).season).toBe("summer");
});

it("builds the real winter of the south without its snow, and a picked winter with it (#438)", async () => {
  const asked = vi.fn((...args: unknown[]) => {
    const world = fakeWorld();
    (args[4] as (w: World) => void)(world);
    return Promise.resolve(world);
  });
  h.build = asked;
  const look = () => asked.mock.calls[asked.mock.calls.length - 1][6] as { season?: string; mild?: boolean };
  // Mallorca in January.
  const island: CourseSample[] = [0, 1].map((i) => ({ distance_m: i * 100, lat: 39.6, lon: 2.9, elevation_m: 100, grade_pct: 0 }));
  const show = (pick: "now" | "winter" | "summer", when = "2026-01-15T12:00:00Z") => <World3D points={island} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} season={pick} clock={() => new Date(when)} />;
  const view = render(show("now"));
  await settle();
  expect(look()).toMatchObject({ season: "winter", mild: true });
  // The winter the rider picks is the one with snow: another world.
  view.rerender(show("winter"));
  await settle();
  expect(asked).toHaveBeenCalledTimes(2);
  expect(look()).toMatchObject({ season: "winter", mild: false });
  view.rerender(show("summer"));
  await settle();
  expect(look()).toMatchObject({ season: "summer", mild: false });
  view.unmount();
  // Its real summer is no mild anything.
  render(show("now", "2026-07-15T12:00:00Z"));
  await settle();
  expect(look()).toMatchObject({ season: "summer", mild: false });
});

it("asks for no season of a course with no points (#438)", async () => {
  const asked = vi.fn();
  h.build = asked;
  render(<World3D points={[]} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} season="now" />);
  await settle();
  expect(asked).not.toHaveBeenCalled();
});

const sunLight = () => (renderer().scene as Scene).children.find((c) => c instanceof DirectionalLight) as DirectionalLight;
/** What falls in the view's scene, if anything does. */
const fallen = () => (renderer().scene as Scene).children.filter((c): c is LineSegments | Points => c instanceof LineSegments || c instanceof Points);

it("lays a weather over the day's light: clouds, a nearer fog, a weaker sun, and what falls about the eye (#439)", async () => {
  const world = fakeWorld();
  const damp = (world as unknown as { wet: ReturnType<typeof vi.fn> }).wet;
  builds(world);
  const built = vi.fn(h.build);
  h.build = built;
  const at = () => new Date("2026-06-21T03:00:00Z");
  const show = (weather?: "clear" | "cloudy" | "fog" | "rain" | "snow", daytime: "noon" | "night" | undefined = "noon") => (
    <World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} daytime={daytime} weather={weather} clock={at} />
  );
  const view = render(show("clear"));
  await settle();
  await step(16);
  // Clear: the day as it is, no clouds, nothing falling, the sun casting shadows.
  expect(sunLight().castShadow).toBe(true);
  const clear = look();
  expect(clear).toMatchObject({ background: "#c3d6e6", fog: [seen("#c3d6e6"), 1500, 30_000], sun: ["#fff0d8", 2.6] });
  expect(dome().uniforms.clouds.value).toBe(0);
  expect(fallen()).toEqual([]);
  // And the road dry.
  expect(damp.mock.lastCall![0]).toBe(0);

  view.rerender(show("rain"));
  await step(16);
  // The road wet, a mirror of the sky's edge as the rain has it.
  expect(damp.mock.lastCall![0]).toBe(1);
  expect(`#${(damp.mock.lastCall![1] as Color).getHexString()}`).toBe(look().background);
  // The rain lands on the road (#518): all of it.
  expect(damp.mock.lastCall![2]).toBe(1);
  const rain = NATURAL.weather!.rain!;
  const wet = look();
  // Greyer, the fog near, the sun all but gone and the sky's light a little less; the sun stands where it stood.
  expect(wet.fog.slice(1)).toEqual([rain.fog!.near, rain.fog!.far]);
  // The fog is the sky's edge as the picture's tone shows it (to a step of the hex it is read back through), not as it is said.
  const steps = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  steps(wet.fog[0] as string).forEach((part, i) => expect(Math.abs(part - steps(seen(wet.background, wet.exposure))[i])).toBeLessThanOrEqual(1));
  expect(wet.fog[0]).not.toBe(wet.background);
  expect(wet.background).not.toBe(clear.background);
  expect(wet.dome[0]).toBe(wet.background);
  expect(wet.sun[1]).toBeCloseTo(2.6 * rain.sun, 9);
  expect(wet.sky[2]).toBeCloseTo(1.25 * rain.air, 9);
  expect(wet.sunFrom).toEqual(clear.sunFrom);
  expect(wet.exposure).toBe(clear.exposure);
  expect(dome().uniforms.clouds.value).toBe(1);
  const hex = (name: string) => (dome().uniforms[name].value as Color).getHexString();
  expect(hex("cloudLit")).not.toBe(hex("cloudShade"));
  // The rain, about the camera, falling.
  expect(fallen().length).toBe(1);
  const drops = fallen()[0];
  expect(drops).toBeInstanceOf(LineSegments);
  expect(drops.geometry.getAttribute("position").count).toBe(rain.fall!.count * 2);
  expect(drops.position.equals(camera().position)).toBe(true);
  expect(drops.visible).toBe(true);
  // By day it is seen wholly; and so little of the sun is left that nothing casts a shadow.
  expect((drops.material as ShaderMaterial).uniforms.light.value).toBe(1);
  expect(sunLight().castShadow).toBe(false);
  const shift = () => ((drops.material as ShaderMaterial).uniforms.shift.value as Vector3).clone();
  const before = shift();
  const cloudsAt = (dome().uniforms.drift.value as { x: number; y: number }).x;
  await step(100);
  // A tenth of a second: 1.1 m down, and the clouds a little on.
  expect(((before.y - shift().y + 36) % 36)).toBeCloseTo(1.1, 4);
  expect((dome().uniforms.drift.value as { x: number; y: number }).x - cloudsAt).toBeCloseTo(0.0006, 9);
  expect((dome().uniforms.drift.value as { x: number; y: number }).y - camera().position.z / 1500).toBeCloseTo(0.00033, 9);
  // The clouds hang over the land: over the eye they are as far on as the eye has come, 1500 m to one of the sky's plane.
  expect((dome().uniforms.drift.value as { x: number; y: number }).x - camera().position.x / 1500).toBeCloseTo(0.000792, 9);
  expect(Math.abs(camera().position.z)).toBeGreaterThan(1);
  // A flake's size is the view's: the canvas is 150 px high here.
  expect((drops.material as ShaderMaterial).uniforms.scale.value).toBeCloseTo((0.07 * renderer().domElement.height) / (2 * Math.tan((29 * Math.PI) / 180)), 6);

  // Another weather: the rain goes, freed, and the snow comes. The world is not built again.
  const freed = vi.spyOn(drops.geometry, "dispose");
  view.rerender(show("snow"));
  await step(16);
  expect(freed).toHaveBeenCalledTimes(1);
  expect(fallen().length).toBe(1);
  expect(fallen()[0]).toBeInstanceOf(Points);
  expect(fallen()[0].geometry.getAttribute("position").count).toBe(NATURAL.weather!.snow!.fall!.count);
  expect(look().fog.slice(1)).toEqual([40, 1800]);
  expect(damp.mock.lastCall![0]).toBe(0.35);
  // Snow lands no drops (#518).
  expect(damp.mock.lastCall![2]).toBe(0);
  // The same weather at the next frames, and at the light's next setting, keeps its snow.
  const flakes = fallen()[0];
  await step(21_000);
  expect(fallen()[0]).toBe(flakes);

  // A fog: nothing falls, and the sky, clouds and all, is the fog's colour.
  view.rerender(show("fog"));
  await step(16);
  expect(fallen()).toEqual([]);
  expect(look().fog.slice(1)).toEqual([15, 380]);
  expect([look().dome[1], `#${hex("cloudLit")}`, `#${hex("cloudShade")}`]).toEqual([look().background, look().background, look().background]);

  // Clouds with the sun between them: its glow is seen at night's edge no less, and the fog is the style's.
  view.rerender(show("cloudy"));
  await step(16);
  expect(dome().uniforms.clouds.value).toBe(0.55);
  expect(look().fog.slice(1)).toEqual([1500, 30_000]);
  expect(look().sun[1]).toBeCloseTo(2.6 * 0.7, 9);
  expect(sunLight().castShadow).toBe(true);

  // At night the weather is the night's: the lamps are lit as on a clear one.
  view.rerender(show("rain", "night"));
  await step(16);
  expect(world.lamps.lit).toHaveBeenLastCalledWith(1);
  expect(fallen().length).toBe(1);
  // And the rain has no light of its own: an eighth of what it is by day.
  expect((fallen()[0].material as ShaderMaterial).uniforms.light.value).toBeCloseTo(0.12, 9);
  // The same rain at noon is seen wholly again.
  view.rerender(show("rain"));
  await step(16);
  expect((fallen()[0].material as ShaderMaterial).uniforms.light.value).toBe(1);

  // Clear again: as it was.
  view.rerender(show("clear"));
  await step(16);
  expect(look()).toEqual(clear);
  expect(dome().uniforms.clouds.value).toBe(0);
  expect(fallen()).toEqual([]);
  expect(damp.mock.lastCall![0]).toBe(0);
  expect(built).toHaveBeenCalledTimes(1);
});

it("lays a weather over the style's own light when not told the time, and lifts it when told none; what fell is freed with the view (#439)", async () => {
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const plain = look();
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} weather="snow" />);
  await step(16);
  const snowy = look();
  // The style's sun, where the style has it, and no night.
  expect(snowy.sunFrom).toEqual(plain.sunFrom);
  expect(snowy.sun[1]).toBeCloseTo(2.6 * NATURAL.weather!.snow!.sun, 9);
  expect(snowy.sky[2]).toBeCloseTo(1.25 * NATURAL.weather!.snow!.air, 9);
  expect(snowy.fog.slice(1)).toEqual([40, 1800]);
  expect(snowy.exposure).toBe(1);
  expect(dome().uniforms.glowing.value).toBe(0);
  expect(fallen().length).toBe(1);
  // Not set anew while nothing changes: the style's light does not move with the clock.
  const flakes = fallen()[0];
  await step(21_000);
  expect(fallen()[0]).toBe(flakes);
  // Told no weather again: the style's own light, as at first.
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await step(16);
  expect(look()).toEqual(plain);
  expect(fallen()).toEqual([]);
  // A style whose picture is lighter than as drawn keeps that under a weather too.
  const bright = { ...NATURAL, post: { ...NATURAL.post, exposure: 1.4 } };
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} weather="snow" style={bright} />);
  await settle();
  await step(16);
  expect(look().exposure).toBe(1.4);
  // A weather the style has not is clear.
  const { weather: _none, ...dry } = NATURAL;
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} weather="rain" style={dry} />);
  await settle();
  await step(16);
  expect(fallen()).toEqual([]);
  expect(look().fog.slice(1)).toEqual([1500, 30_000]);
  // Closed in the rain: the rain is freed.
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} weather="rain" />);
  await settle();
  await step(16);
  const freed = vi.spyOn(fallen()[0].material as ShaderMaterial, "dispose");
  view.unmount();
  expect(freed).toHaveBeenCalledTimes(1);
});

it("shows no rain while the world is built: nothing lets it fall yet (#439)", async () => {
  h.build = () => new Promise(() => {});
  render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} weather="rain" />);
  await settle();
  await step(16);
  await step(16);
  // The rain's light and sky are there, the rain itself is not seen.
  expect(dome().uniforms.clouds.value).toBe(1);
  expect(fallen().map((f) => f.visible)).toEqual([false]);
});

it("draws the world in the style of a name, in that style's own time of day until told another (#440)", async () => {
  const asked = vi.fn((...args: unknown[]) => {
    (args[4] as (w: World) => void)(fakeWorld());
    return new Promise(() => {});
  });
  h.build = asked;
  const cyber = STYLES.cyberpunk;
  const styled = () => (asked.mock.calls[asked.mock.calls.length - 1][6] as { style: Style }).style;
  const at = (props: Partial<Parameters<typeof World3D>[0]>) => <World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} {...props} />;
  const view = render(at({ look: "cyberpunk" }));
  await step(16);
  expect(styled()).toBe(cyber);
  // A city of neon is a night's: not told the time, and told to take the clock's, it is night there.
  expect(look().background).toBe(cyber.times.night.sky.horizon);
  view.rerender(at({ look: "cyberpunk", daytime: "now" }));
  await step(16);
  expect(look().background).toBe(cyber.times.night.sky.horizon);
  expect(asked).toHaveBeenCalledTimes(1);
  // The rider's pick is over the style's.
  view.rerender(at({ look: "cyberpunk", daytime: "noon" }));
  await step(16);
  expect(look().background).toBe(cyber.sky.horizon);
  // The natural style has no time of its own: the clock's, as ever.
  view.rerender(at({ look: "natural", daytime: "now", clock: () => new Date(2026, 5, 21, 12, 0) }));
  await step(16);
  expect(styled()).toBe(NATURAL);
  expect(look().background).toBe(NATURAL.sky.horizon);
  expect(asked).toHaveBeenCalledTimes(2);
  // A name that is no style's: the natural one, and no new world for it.
  view.rerender(at({ look: "steampunk", daytime: "now", clock: () => new Date(2026, 5, 21, 12, 0) }));
  await step(16);
  expect(styled()).toBe(NATURAL);
  expect(asked).toHaveBeenCalledTimes(2);
  // A style given itself is over a name.
  view.rerender(at({ look: "natural", style: cyber }));
  await step(16);
  expect(styled()).toBe(cyber);
  expect(look().background).toBe(cyber.times.night.sky.horizon);
});

it("takes the modelled rider once its file is read, and lets go of the figure that stood in (#470)", async () => {
  const bytes = await builtModels("rider.glb");
  h.riderUrl = "/assets/rider-9f8e.glb";
  builds(fakeWorld());
  let come = (_bytes: ArrayBuffer) => {};
  const file = new Promise<ArrayBuffer>((done) => {
    come = done;
  });
  const mine = vi.fn((_url: string) => file);
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} fetchModels={mine} />);
  expect(mine).toHaveBeenCalledWith("/assets/rider-9f8e.glb");
  await settle();
  await step(16);
  // What the road's picture is told every frame, as its shader has it (#468).
  const toldTo = (of: Object3D) => {
    const part = of.children[0].children.find((c) => c instanceof Mesh) as Mesh;
    const shader = { uniforms: {} as Record<string, { value: unknown }>, vertexShader: "", fragmentShader: "" };
    ((part.material as MeshLambertMaterial).onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
    return shader.uniforms;
  };
  const standIn = toldTo(glass());
  // Until the file is read: the figure of a few shapes, on the road already.
  const holder = bike();
  expect(holder.children.length).toBe(1);
  expect(holder.getObjectByName("pedal-left")).toBeUndefined();
  expect(h.ridersFreed).toBe(0);
  come(bytes);
  await vi.waitFor(() => expect(holder.getObjectByName("pedal-left")).toBeDefined());
  // One rider on the bike's place, not two; the figure's shapes are let go of.
  expect(bike()).toBe(holder);
  expect(holder.children.length).toBe(1);
  expect(holder.children[0].children.length).toBe(8);
  expect(h.ridersFreed).toBe(1);
  // The road's picture is of the model too, drawn from shapes of its own: one figure, the stand-in let go of (#468).
  const picture = glass();
  expect(picture.children.length).toBe(1);
  expect(picture.children[0].children.length).toBe(8);
  expect(h.twinsFreed).toBe(1);
  const mirrored = picture.getObjectByName("bike") as Mesh;
  expect(mirrored.geometry).not.toBe((holder.getObjectByName("bike") as Mesh).geometry);
  expect([(mirrored.material as MeshLambertMaterial).stencilWrite, mirrored.castShadow]).toEqual([true, false]);
  expect((holder.getObjectByName("bike") as Mesh).castShadow).toBe(true);
  // Told through the very things the stand-in was: what a frame tells reaches the model's picture.
  const now = toldTo(picture);
  for (const name of ["mirrorPoint", "mirrorUp", "mirrorAlong", "mirrorShare"]) expect(now[name]).toBe(standIn[name]);
  // The file's own shapes are done with, the model's are drawn.
  const drawn = (holder.getObjectByName("bike") as Mesh).geometry;
  expect(drawn.getAttribute("color").itemSize).toBe(3);
  // The view moves the model it has now: the frame's pose reaches the legs.
  const thigh = holder.getObjectByName("thigh_R")!;
  const before = thigh.quaternion.clone();
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 25, cadence_rpm: 90 }} onFail={() => {}} fetchModels={mine} />);
  await step(100);
  await step(100);
  expect(thigh.quaternion.angleTo(before)).toBeGreaterThan(0.01);
  // The model that came is on the rider's layer as the stand-in was: in the rider's shadow map, not in the
  // world's (#515).
  holder.traverse((part) => expect(part.layers.mask).toBe(2));
  // And the picture's legs with them.
  expect(picture.getObjectByName("thigh_R")).not.toBe(thigh);
  expect(picture.getObjectByName("thigh_R")!.quaternion.toArray()).toEqual(thigh.quaternion.toArray());
  let freed = 0;
  drawn.addEventListener("dispose", () => freed++);
  mirrored.geometry.addEventListener("dispose", () => freed++);
  view.unmount();
  expect(freed).toBe(2);
});

it("has the rider sprint as the power jumps over the FTP: the hands in the drops, its picture in the road with it, and back on the hoods as the power falls (#562)", async () => {
  const bytes = await builtModels("rider.glb");
  h.riderUrl = "/assets/rider.glb";
  builds(fakeWorld());
  const mine = vi.fn(async (_url: string) => bytes);
  const riding = (effort: number | null, cadence_rpm: number | null = 100) => <World3D points={points} window={span} rider={{ distance_m: 50, speed_kmh: 20, cadence_rpm, effort }} onFail={() => {}} fetchModels={mine} />;
  const view = render(riding(1));
  await settle();
  await step(16);
  await vi.waitFor(() => expect(bike().getObjectByName("hand_R")).toBeDefined());
  // How high the right hand is over the road, in the bike's own space.
  const handHigh = (of: Object3D = bike()) => of.worldToLocal(of.getObjectByName("hand_R")!.getWorldPosition(new Vector3())).y;
  const wait = async (seconds: number) => {
    for (let i = 0; i < seconds * 10; i++) await step(100);
  };
  await wait(1);
  const hoods = handHigh();
  // Half as much again as the FTP: down into the drops, over frames.
  view.rerender(riding(1.6));
  await step(100);
  await step(100);
  const going = hoods - handHigh();
  await wait(2);
  expect(hoods - handHigh()).toBeGreaterThan(0.15);
  expect(going).toBeGreaterThan((hoods - handHigh()) * 0.35);
  expect(going).toBeLessThan((hoods - handHigh()) * 0.7);
  expect(handHigh(glass())).toBeCloseTo(handHigh(), 9);
  // A little less and still sprinting; well under, and the hands are back on the hoods.
  view.rerender(riding(1.4));
  await wait(2);
  expect(hoods - handHigh()).toBeGreaterThan(0.15);
  view.rerender(riding(1.1));
  await wait(3);
  expect(Math.abs(hoods - handHigh())).toBeLessThan(0.005);
  // With the power or the cadence not known there is no sprint to see.
  view.rerender(riding(null));
  await wait(2);
  expect(Math.abs(hoods - handHigh())).toBeLessThan(0.005);
  view.rerender(riding(2, null));
  await wait(2);
  expect(Math.abs(hoods - handHigh())).toBeLessThan(0.005);
  view.unmount();
});

it("stands the rider out of the saddle on a steep climb at a low cadence, its picture in the road with it, and seats them as the legs quicken (#562)", async () => {
  const bytes = await builtModels("rider.glb");
  h.riderUrl = "/assets/rider.glb";
  // A tenth up for every metre on.
  const steep: CourseSample[] = Array.from({ length: 61 }, (_, i) => ({ distance_m: i * 5, lat: toLat(f, 0), lon: toLon(f, i * 5), elevation_m: 100 + i / 2, grade_pct: 10 }));
  const world = fakeWorld();
  (world as { road: unknown }).road = layRoad(steep, f);
  builds(world);
  const mine = vi.fn(async (_url: string) => bytes);
  const riding = (cadence_rpm: number) => <World3D points={steep} window={span} rider={{ distance_m: 150, speed_kmh: 10, cadence_rpm }} onFail={() => {}} fetchModels={mine} />;
  const view = render(riding(90));
  await settle();
  await step(16);
  await vi.waitFor(() => expect(bike().getObjectByName("pelvis")).toBeDefined());
  const hips = bike().getObjectByName("pelvis")!;
  const figure = bike().children[0];
  for (let i = 0; i < 20; i++) await step(100);
  // Spinning up the climb: seated, the bike upright under the rider.
  const seated = hips.position.clone();
  expect(Math.abs(figure.rotation.z)).toBe(0);
  view.rerender(riding(60));
  // They rise over frames, not at once: a tenth of a second on, a third of the way.
  await step(100);
  await step(100);
  const rising = hips.position.distanceTo(seated);
  expect(rising).toBeGreaterThan(0.02);
  for (let i = 0; i < 20; i++) await step(100);
  // Grinding up it: the hips forward and up, all the way after two seconds, and the bike rocking.
  expect(hips.position.distanceTo(seated)).toBeGreaterThan(0.15);
  expect(rising).toBeLessThan(hips.position.distanceTo(seated) * 0.7);
  const rocked: number[] = [];
  for (let i = 0; i < 12; i++) {
    await step(100);
    rocked.push(figure.rotation.z);
  }
  expect(Math.max(...rocked)).toBeGreaterThan(0.02);
  expect(Math.min(...rocked)).toBeLessThan(-0.02);
  expect(glass().getObjectByName("pelvis")!.position.distanceTo(hips.position)).toBeLessThan(1e-9);
  // A little quicker and still up; past the margin, down again.
  view.rerender(riding(75));
  for (let i = 0; i < 20; i++) await step(100);
  expect(hips.position.distanceTo(seated)).toBeGreaterThan(0.15);
  view.rerender(riding(85));
  for (let i = 0; i < 30; i++) await step(100);
  expect(hips.position.distanceTo(seated)).toBeLessThan(0.005);
  expect(Math.abs(figure.rotation.z)).toBeLessThan(0.001);
  view.unmount();
});

it("keeps the figure of shapes where the rider's model does not come, and says why in development (#470)", async () => {
  h.riderUrl = "/assets/rider.glb";
  builds(fakeWorld());
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const at = async (fetchModels: ((url: string) => Promise<ArrayBuffer>) | null) => {
    cleanup();
    render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} fetchModels={fetchModels} />);
    await settle();
    await new Promise((done) => setTimeout(done, 20));
    await step(16);
    return bike();
  };
  // A file that does not come, and one that is no model.
  expect((await at(async () => Promise.reject(new Error("offline")))).getObjectByName("pedal-left")).toBeUndefined();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith("The rider's model is not read: offline");
  expect((await at(async () => new Uint8Array([1, 2, 3]).buffer)).getObjectByName("pedal-left")).toBeUndefined();
  expect(warn).toHaveBeenCalledTimes(2);
  expect(h.ridersFreed).toBe(1);
  // A view told to draw by rule asks for nothing.
  expect((await at(null)).children[0].children.length).toBeGreaterThan(13);
  expect(warn).toHaveBeenCalledTimes(2);
  // In a release there is no one to tell.
  vi.stubEnv("DEV", false);
  await at(async () => Promise.reject(new Error("again")));
  vi.unstubAllEnvs();
  expect(warn).toHaveBeenCalledTimes(2);
});

it("takes no model that comes after the view is closed, and lets go of what was read (#470)", async () => {
  const bytes = await builtModels("rider.glb");
  h.riderUrl = "/assets/rider.glb";
  builds(fakeWorld());
  let come = (_bytes: ArrayBuffer) => {};
  const late = new Promise<ArrayBuffer>((done) => {
    come = done;
  });
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} fetchModels={() => late} />);
  await settle();
  await step(16);
  const holder = bike();
  const figure = holder.children[0];
  view.unmount();
  expect(h.ridersFreed).toBe(1);
  const freed = vi.spyOn(BufferGeometry.prototype, "dispose");
  come(bytes);
  await vi.waitFor(() => expect(freed.mock.calls.length).toBeGreaterThanOrEqual(5));
  // The five shapes read, and none drawn in their place.
  expect(freed.mock.calls.length).toBe(5);
  expect(holder.children).toEqual([figure]);
  expect(h.ridersFreed).toBe(1);
  freed.mockRestore();
});

it("draws the rider once more as a wet road mirrors them: under the wheels, moving as they do, and not on a dry road (#468)", async () => {
  const world = fakeWorld();
  const roadWet = (world as unknown as { wet: ReturnType<typeof vi.fn> }).wet;
  builds(world);
  const show = (weather: "clear" | "rain" | "snow") => (
    <World3D
      points={points}
      window={span}
      rider={{ distance_m: 100, speed_kmh: 30, cadence_rpm: 90 }}
      onFail={() => {}}
      daytime="noon"
      weather={weather}
      clock={() => new Date("2026-06-21T03:00:00Z")}
    />
  );
  const view = render(show("clear"));
  await settle();
  await step(16);
  const picture = glass();
  const holder = bike();
  // A figure of its own, placed by the mirror and not by itself; on a dry road it is not drawn.
  expect(picture.children.length).toBe(1);
  expect(picture.children[0]).not.toBe(holder.children[0]);
  expect(picture.matrixAutoUpdate).toBe(false);
  expect(picture.visible).toBe(false);
  // The picture's parts are drawn a point of the screen once: the renderer is asked for the stencil that takes.
  expect(renderer().asked).toMatchObject({ stencil: true, antialias: true });
  let shadows = 0;
  picture.traverse((part) => {
    if (part.castShadow) shadows++;
  });
  expect(shadows).toBe(0);

  view.rerender(show("rain"));
  await step(100);
  await step(100);
  expect(picture.visible).toBe(true);
  // Its legs and wheels are the rider's, frame for frame.
  expect(h.twinPoses.length).toBe(h.poses.length);
  expect(h.twinPoses[h.twinPoses.length - 1]).toEqual(lastPose());
  expect(lastPose()[0]).toBeGreaterThan(0);
  // The wheels stand on their picture; the head is as far under the road as it is over it.
  holder.updateMatrix();
  const at = (of: Object3D, v: Vector3) => v.clone().applyMatrix4(of.matrix);
  expect(at(picture, new Vector3()).distanceTo(holder.position)).toBeLessThan(1e-6);
  const head = new Vector3(0, 1.7, 0);
  expect(at(holder, head).y).toBeCloseTo(holder.position.y + 1.7, 6);
  expect(at(picture, head).y).toBeCloseTo(holder.position.y - 1.7, 6);
  // Its shader is told how wet the road is, and where on the road the rider is: the right lane, 100 m and more along.
  const part = picture.children[0].children.find((c) => c instanceof Mesh) as Mesh;
  const shader = { uniforms: {} as Record<string, { value: unknown }>, vertexShader: "", fragmentShader: "" };
  ((part.material as MeshLambertMaterial).onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
  expect(shader.uniforms.mirrorShare.value).toBe(1);
  // And the rain that lands on the road, with its clock (#518).
  const rains = shader.uniforms.mirrorRain.value as { x: number; y: number };
  expect(rains.x).toBe(1);
  expect(rains.y).toBeGreaterThan(0);
  // The road's own, to the number: the picture's rings are the road's rings.
  expect([rains.x, rains.y]).toEqual(roadWet.mock.lastCall!.slice(2, 4));
  const along = shader.uniforms.mirrorAlong.value as { x: number; y: number; z: number; w: number };
  expect(along.x).toBeCloseTo(1, 6);
  expect(along.z).toBeCloseTo(1.5, 5);
  expect(Math.abs(along.y)).toBeLessThan(1e-6);
  expect(along.w).toBeGreaterThanOrEqual(100);
  expect(along.w).toBeLessThan(103);
  expect((shader.uniforms.mirrorPoint.value as Vector3).distanceTo(holder.position)).toBe(0);

  // Snow: the road is damp and mirrors no rider.
  view.rerender(show("snow"));
  await step(16);
  expect(picture.visible).toBe(false);
  expect(rains.x).toBe(0);
  view.rerender(show("rain"));
  await step(16);
  expect(picture.visible).toBe(true);
  // Rain on a road under snow (#478): what is under snow has no pools and mirrors nothing. Snow at half the
  // stations' share is in patches over half the road: half the pools are left, and half the picture.
  roadSnow = () => 1;
  await step(16);
  expect(picture.visible).toBe(false);
  roadSnow = () => 0.5;
  await step(16);
  expect(picture.visible).toBe(true);
  ((part.material as MeshLambertMaterial).onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
  expect(shader.uniforms.mirrorShare.value).toBeCloseTo(0.5, 9);
  // A little snow, in few patches: most of the picture is left.
  roadSnow = () => 0.375;
  await step(16);
  ((part.material as MeshLambertMaterial).onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
  expect(shader.uniforms.mirrorShare.value).toBeCloseTo(0.84375, 9);
  // Where the rider is, and nowhere else: snow that lies farther on, or behind, takes nothing from the picture.
  roadSnow = (distance) => (distance < 90 || distance > 110 ? 1 : 0);
  await step(16);
  ((part.material as MeshLambertMaterial).onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
  expect(shader.uniforms.mirrorShare.value).toBe(1);
  roadSnow = () => 0;
  // The rain is over: no picture.
  view.rerender(show("clear"));
  await step(16);
  expect(picture.visible).toBe(false);
  view.unmount();
  expect([h.ridersFreed, h.twinsFreed]).toEqual([1, 1]);
});

it("tells the road's picture the asphalt where the rider is, not farther on (#468)", async () => {
  // East 150 m, then south: at 100 m the asphalt still runs east.
  const bent: CourseSample[] = [
    [0, 0],
    [150, 0],
    [150, 150],
  ].map(([x, z], i) => ({ distance_m: i * 150, lat: toLat(f, z), lon: toLon(f, x), elevation_m: 100, grade_pct: 0 }));
  const world = fakeWorld();
  (world as unknown as { road: ReturnType<typeof layRoad> }).road = layRoad(bent, f);
  builds(world);
  const view = render(<World3D points={bent} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} daytime="noon" weather="rain" clock={() => new Date("2026-06-21T03:00:00Z")} />);
  await settle();
  await step(16);
  const part = glass().children[0].children.find((c) => c instanceof Mesh) as Mesh;
  const shader = { uniforms: {} as Record<string, { value: unknown }>, vertexShader: "", fragmentShader: "" };
  ((part.material as MeshLambertMaterial).onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
  const along = shader.uniforms.mirrorAlong.value as { x: number; y: number; z: number; w: number };
  expect(along.x).toBeCloseTo(1, 3);
  expect(along.z).toBeCloseTo(1.5, 3);
  expect(along.w).toBeCloseTo(100, 3);
  view.unmount();
});

it("asks for the snow at the rider's distance of the course, not of the stretch shown (#478)", async () => {
  builds(fakeWorld());
  // Snow lies on the course up to 80 m; the stretch shown begins at 60 m and the rider is 100 m into the course.
  roadSnow = (distance) => (distance < 80 ? 1 : 0);
  const view = render(
    <World3D points={points} window={{ start: 60, finish: 300 }} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} daytime="noon" weather="rain" clock={() => new Date("2026-06-21T03:00:00Z")} />,
  );
  await settle();
  await step(16);
  expect(glass().visible).toBe(true);
  view.unmount();
});

it("draws a line round the rider in a style that has one, a third of the style's wide, and round the modelled rider once read (#440)", async () => {
  const bytes = await builtModels("rider.glb");
  h.riderUrl = "/assets/rider.glb";
  builds(fakeWorld());
  let come = (_bytes: ArrayBuffer) => {};
  const file = new Promise<ArrayBuffer>((done) => {
    come = done;
  });
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} fetchModels={() => file} look="cartoon" />);
  await settle();
  await step(16);
  const meshes = (of: Object3D) => {
    const found: Mesh[] = [];
    of.traverse((part) => {
      if (part instanceof Mesh && part.name !== "ink") found.push(part);
    });
    return found;
  };
  const lineOf = (part: Mesh) => part.children.filter((c) => c.name === "ink") as Mesh[];
  // The figure that stands in: every mesh of it has its line, in the style's colour, inside out.
  const standIn = meshes(bike());
  expect(standIn.length).toBeGreaterThan(8);
  for (const part of standIn) expect(lineOf(part).length).toBe(1);
  const ink = lineOf(standIn[0])[0].material as MeshBasicMaterial;
  expect([ink.side, `#${ink.color.getHexString()}`]).toEqual([BackSide, STYLES.cartoon.ink!.color]);
  expect(new Set(standIn.map((part) => lineOf(part)[0].material)).size).toBe(1);
  // The road's picture of the rider has none: a wet road mirrors the rider, not a drawing.
  expect(meshes(glass()).length).toBeGreaterThan(8);
  for (const part of meshes(glass())) expect(lineOf(part)).toEqual([]);
  const first = lineOf(standIn[0])[0].geometry;
  const firstGone = vi.fn();
  first.addEventListener("dispose", firstGone);
  const inkGone = vi.fn();
  ink.addEventListener("dispose", inkGone);

  come(bytes);
  await vi.waitFor(() => expect(bike().getObjectByName("pedal-left")).toBeDefined());
  // The stand-in's lines are let go of with it; the model has its own.
  expect(firstGone).toHaveBeenCalledTimes(1);
  expect(inkGone).toHaveBeenCalledTimes(1);
  for (const part of standIn) expect(lineOf(part)).toEqual([]);
  const model = meshes(bike());
  expect(model.length).toBe(7);
  // Round the rider, not round the bike: a line makes a blot of a chain, and a wheel's is cut off by the road.
  const lined = model.filter((part) => lineOf(part).length > 0).map((part) => part.name);
  expect(lined).toEqual(["body"]);
  expect(model.filter((part) => lineOf(part).length === 0).map((part) => part.name).sort()).toEqual(["bike", "cranks", "pedal-left", "pedal-right", "wheel-front", "wheel-rear"]);
  for (const part of model) expect(lineOf(part).length).toBeLessThan(2);
  const body = bike().getObjectByName("body") as Mesh;
  const ink2 = lineOf(body)[0].material as MeshBasicMaterial;
  expect(ink2).not.toBe(ink);
  expect(`#${ink2.color.getHexString()}`).toBe(STYLES.cartoon.ink!.color);
  // Round the rider as a whole (a part's line does not cut the part beside it): the stencil of the view's renderer.
  expect((renderer().asked as { stencil?: boolean }).stencil).toBe(true);
  expect(ink2.stencilWrite).toBe(true);
  for (const part of meshes(glass())) expect(lineOf(part)).toEqual([]);
  // A third of the style's line: the body's hull is that much fatter than the body, and no more.
  const frame = body;
  const [own, fat] = [frame.geometry.getAttribute("position"), lineOf(frame)[0].geometry.getAttribute("position")];
  let most = 0;
  for (let i = 0; i < own.count; i++) most = Math.max(most, Math.hypot(fat.getX(i) - own.getX(i), fat.getY(i) - own.getY(i), fat.getZ(i) - own.getZ(i)));
  expect(most).toBeCloseTo(STYLES.cartoon.ink!.width / 3, 5);

  // Closed: the lines' hulls and their material go.
  const gone = vi.fn();
  lineOf(frame)[0].geometry.addEventListener("dispose", gone);
  ink2.addEventListener("dispose", gone);
  view.unmount();
  expect(gone).toHaveBeenCalledTimes(2);
});

it("draws no line round the rider in a style that has none (#440)", async () => {
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  let lines = 0;
  bike().traverse((part) => {
    if (part.name === "ink") lines++;
  });
  expect(lines).toBe(0);
  view.unmount();
});

it("brings the camera nearer by the wheel, to the near end and no nearer, and keeps it there through a world built anew (#482, #551)", async () => {
  builds(fakeWorld());
  const at = (props: Partial<Parameters<typeof World3D>[0]>) => <World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} fill {...props} />;
  const view = render(at({}));
  await settle();
  await step(16);
  const back = () => bike().position.x - camera().position.x;
  /** How steeply the camera looks down: the fall of its look over its run. */
  const fall = () => {
    const d = camera().getWorldDirection(new Vector3());
    return d.y / Math.hypot(d.x, d.z);
  };
  // The far end, unless the rider picked: 10 m behind, 3.6 m over the road, looking at the road 16 m on.
  expect(back()).toBeCloseTo(FAR.back, 3);
  expect(camera().position.y).toBeCloseTo(100 + FAR.above, 2);
  expect(fall()).toBeCloseTo((LOOK_OVER - FAR.above) / (FAR.ahead + FAR.back), 3);
  const lens = () => (camera() as PerspectiveCamera).fov;
  expect(lens()).toBe(FAR.fov);
  const press = (type: string, key: string) => act(() => void globalThis.dispatchEvent(new KeyboardEvent(type, { key, code: key, cancelable: true })));
  /** The wheel over the picture; whether it was left to the page. */
  const wheel = (deltaY: number) => fireEvent.wheel(screen.getByTestId("world-3d").firstElementChild!, { deltaY });
  // Full screen the wheel is the camera's, and nothing scrolls: a notch and a bit, three tenths of the way.
  expect(wheel(-120)).toBe(false);
  for (let i = 0; i < 20; i++) await step(100);
  // Part of the way, and seeing wider as it comes.
  const part = FAR.back + (NEAR.back - FAR.back) * 0.3;
  expect(back()).toBeCloseTo(part, 2);
  expect(lens()).toBeGreaterThan(FAR.fov);
  expect(lens()).toBeLessThan(NEAR.fov);
  // The arrows are the gears' and not the camera's.
  press("keydown", "ArrowUp");
  for (let i = 0; i < 10; i++) await step(100);
  press("keyup", "ArrowUp");
  expect(back()).toBeCloseTo(part, 2);
  // Another style is another world: the camera is where it was, for it is the view's.
  view.rerender(at({ look: "cyberpunk" }));
  await settle();
  await step(16);
  expect(back()).toBeCloseTo(part, 2);
  wheel(-1000);
  for (let i = 0; i < 40; i++) await step(100);
  // Turned far enough, the near end, and no nearer; the height comes down with it, and the look is at the road nearer the rider.
  expect(back()).toBeCloseTo(NEAR.back, 2);
  expect(camera().position.y).toBeCloseTo(100 + NEAR.above, 1);
  expect(fall()).toBeCloseTo((LOOK_OVER - NEAR.above) / (NEAR.ahead + NEAR.back), 2);
  expect(lens()).toBeCloseTo(NEAR.fov, 3);
  // What is drawn is drawn through that lens: the projection is set anew as the lens changes, and only then.
  const drawn = (camera() as PerspectiveCamera).projectionMatrix.elements[5];
  expect(drawn).toBeCloseTo(1 / Math.tan((NEAR.fov * Math.PI) / 360), 3);
  const set = vi.spyOn(camera() as PerspectiveCamera, "updateProjectionMatrix");
  for (let i = 0; i < 5; i++) await step(100);
  expect(set).not.toHaveBeenCalled();
  expect(localStorage.getItem("syzify.world.camera")).toBe("1.000");
  // Near, the camera may come nearer the ground under it: a bank behind lifts it 1 m clear, not 1.6 m.
  groundY = 110;
  for (let i = 0; i < 100; i++) await step(16);
  expect(camera().position.y).toBeCloseTo(110 + NEAR.clear, 2);
  // Closed, the keys are the view's no more.
  view.unmount();
  localStorage.removeItem("syzify.world.camera");
  press("keydown", "z");
  expect(localStorage.getItem("syzify.world.camera")).toBeNull();
});

it("leaves the wheel to the page in a card, unless Ctrl or Cmd is held (#551)", async () => {
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  const el = screen.getByTestId("world-3d").firstElementChild!;
  expect(fireEvent.wheel(el, { deltaY: -100 })).toBe(true);
  expect(localStorage.getItem("syzify.world.camera")).toBeNull();
  // happy-dom's wheel event knows no modifiers: set by hand.
  for (const [key, kept] of [["ctrlKey", "0.250"], ["metaKey", "0.500"]]) {
    const held = createEvent.wheel(el, { deltaY: -100 });
    Object.defineProperty(held, key, { value: true });
    expect(fireEvent(el, held)).toBe(false);
    expect(localStorage.getItem("syzify.world.camera")).toBe(kept);
  }
  // Full screen now, the wheel is the camera's with no key held.
  view.rerender(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} fill />);
  expect(fireEvent.wheel(el, { deltaY: 100 })).toBe(false);
  expect(localStorage.getItem("syzify.world.camera")).toBe("0.250");
  // Closed, the wheel is the view's no more.
  view.unmount();
  expect(fireEvent.wheel(el, { deltaY: 100 })).toBe(true);
  expect(localStorage.getItem("syzify.world.camera")).toBe("0.250");
  localStorage.removeItem("syzify.world.camera");
});

it("sizes what falls by the lens the camera has: near, it sees wider and a flake is smaller on the screen", async () => {
  localStorage.setItem("syzify.world.camera", "1");
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} weather="snow" />);
  await settle();
  await step(16);
  const scale = (fallen()[0].material as ShaderMaterial).uniforms.scale.value as number;
  const size = scale * Math.tan((NEAR.fov * Math.PI) / 360);
  view.unmount();
  localStorage.removeItem("syzify.world.camera");
  builds(fakeWorld());
  render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} weather="snow" />);
  await settle();
  await step(16);
  // The same flake through the far end's lens: its size by the tangent of half the lens.
  expect(((fallen()[0].material as ShaderMaterial).uniforms.scale.value as number) * Math.tan((FAR.fov * Math.PI) / 360)).toBeCloseTo(size, 6);
});

it("draws through a lens changed in one frame from the next frame on (#494)", async () => {
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const lens = camera() as PerspectiveCamera;
  // Z with a long frame (0.25 s is the longest counted): the camera goes the whole way at once.
  act(() => void globalThis.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", cancelable: true })));
  await step(250);
  await step(16);
  expect(lens.fov).toBe(NEAR.fov);
  expect(lens.projectionMatrix.elements[5]).toBeCloseTo(1 / Math.tan((NEAR.fov * Math.PI) / 360), 9);
  view.unmount();
  localStorage.removeItem("syzify.world.camera");
});

it("draws the sky before the world through the lens of the place kept, from the near plane on (#494)", async () => {
  // The world is never built here (h.build waits for ever): only the sky is drawn, through the camera as made.
  for (const [kept, fov] of [["1", NEAR.fov], [null, FAR.fov]] as const) {
    if (kept === null) localStorage.removeItem("syzify.world.camera");
    else localStorage.setItem("syzify.world.camera", kept);
    const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
    await settle();
    await step(16);
    const lens = camera() as PerspectiveCamera;
    expect(lens.fov).toBe(fov);
    expect(lens.near).toBe(NEAR_PLANE);
    expect(lens.projectionMatrix.elements[5]).toBeCloseTo(1 / Math.tan((fov * Math.PI) / 360), 9);
    view.unmount();
  }
});

/** A window of this size, and what tells the view that it changed. */
function sized(size: [number, number]) {
  const told = { changed: () => {} };
  // The page's own, put back as they were: they are declared on this very prototype.
  const own = (["clientWidth", "clientHeight"] as const).map((key) => [key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)!] as const);
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => size[0] });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => size[1] });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(then: () => void) {
        told.changed = then;
      }
      observe() {}
      disconnect() {}
    },
  );
  return {
    to(width: number, height: number) {
      size[0] = width;
      size[1] = height;
      act(() => told.changed());
    },
    undo() {
      vi.unstubAllGlobals();
      for (const [key, was] of own) Object.defineProperty(HTMLElement.prototype, key, was);
    },
  };
}

it("holds the lens to the window's shape from the first picture on, and anew at once when the window changes (#501)", async () => {
  localStorage.setItem("syzify.world.camera", "1");
  const win = sized([2100, 900]);
  onTestFinished(() => win.undo());
  // The world is never built here: the sky alone is drawn, and through the lens held already.
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const lens = camera() as PerspectiveCamera;
  const drawn = () => [lens.projectionMatrix.elements[0], lens.projectionMatrix.elements[5]];
  // 21 to 9: the near end's own lens would see 126° across; it is held to 120°.
  expect(lens.fov).toBe(lensFor(NEAR.fov, 21 / 9));
  expect(lens.fov).toBeLessThan(NEAR.fov);
  expect(drawn()[0]).toBeCloseTo(1 / Math.tan(Math.PI / 3), 9);
  expect(drawn()[1]).toBeCloseTo(1 / Math.tan((lens.fov * Math.PI) / 360), 9);
  // The window is made 16 to 9: the place's own lens, before any frame is drawn.
  win.to(1600, 900);
  expect(lens.fov).toBe(NEAR.fov);
  expect(drawn()[1]).toBeCloseTo(1 / Math.tan((NEAR.fov * Math.PI) / 360), 9);
  expect(drawn()[0]).toBeCloseTo(9 / 16 / Math.tan((NEAR.fov * Math.PI) / 360), 9);
  // And a strip four times as wide as high: no narrower than keeps the rider in the picture.
  win.to(1600, 400);
  expect(lens.fov).toBe(lensFor(NEAR.fov, 4));
  expect(drawn()[1]).toBeCloseTo(1 / Math.tan((lens.fov * Math.PI) / 360), 9);
  view.unmount();
  localStorage.removeItem("syzify.world.camera");
  // Put back, the page's own sizes are numbers again: the next test's window has a shape.
  win.undo();
  expect(document.body.clientWidth).toBe(0);
  expect(document.body.clientHeight).toBe(0);
});

it("works the projection out anew in a wide window only as the lens changes with the camera's place (#501)", async () => {
  const win = sized([2100, 900]);
  onTestFinished(() => win.undo());
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const lens = camera() as PerspectiveCamera;
  expect(lens.fov).toBe(FAR.fov);
  const set = vi.spyOn(lens, "updateProjectionMatrix");
  for (let i = 0; i < 5; i++) await step(100);
  expect(set).not.toHaveBeenCalled();
  // Z, with a long frame: the camera goes to the near end at once, and its lens is held to the window.
  act(() => void globalThis.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", cancelable: true })));
  await step(250);
  await step(16);
  expect(lens.fov).toBe(lensFor(NEAR.fov, 21 / 9));
  expect(lens.projectionMatrix.elements[5]).toBeCloseTo(1 / Math.tan((lens.fov * Math.PI) / 360), 9);
  // At rest there, nothing is worked out again.
  set.mockClear();
  for (let i = 0; i < 5; i++) await step(100);
  expect(set).not.toHaveBeenCalled();
  view.unmount();
  localStorage.removeItem("syzify.world.camera");
});

it("tells the road the rain that lands, by a clock that goes with the frames and comes round (#518)", async () => {
  const world = fakeWorld();
  const damp = (world as unknown as { wet: ReturnType<typeof vi.fn> }).wet;
  builds(world);
  const show = (weather: "clear" | "rain") => <World3D points={points} window={span} rider={{ distance_m: 0, speed_kmh: 0 }} onFail={() => {}} daytime="noon" weather={weather} />;
  const view = render(show("rain"));
  await settle();
  await step(16);
  expect(damp.mock.lastCall![2]).toBe(1);
  const clock = damp.mock.lastCall![3] as number;
  await step(250);
  expect((damp.mock.lastCall![3] as number) - clock).toBeCloseTo(0.25, 6);
  // 51.2 s to a round: it begins again and nothing is lost.
  for (let i = 0; i < 210; i++) await step(250);
  expect(damp.mock.lastCall![3] as number).toBeGreaterThanOrEqual(0);
  expect(damp.mock.lastCall![3] as number).toBeLessThan(51.2);
  expect(damp.mock.lastCall![3] as number).toBeCloseTo((clock + 0.25 * 211) % 51.2, 3);
  // A clear sky: nothing lands, and the clock goes on.
  view.rerender(show("clear"));
  await settle();
  await step(16);
  expect(damp.mock.lastCall![2]).toBe(0);
});

it("takes the sun's light and the rider's shadow where the terrain hides the sun, and gives them back smoothly (#526)", async () => {
  // Under a hill from the first frame: no sun at once, the world is not shown lit and then dimmed.
  terrainY = 5000;
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} />);
  await settle();
  await step(16);
  const [sun, shade] = (renderer().scene as Scene).children.filter((c) => c instanceof DirectionalLight) as DirectionalLight[];
  expect([sun.intensity, shade.shadow.intensity]).toEqual([0, 0]);
  // Out of the hill's shade the light comes back in a little more than half a second, not in a frame.
  terrainY = 0;
  await step(100);
  const full = NATURAL.light.sunStrength;
  const first = 1 - Math.exp(-0.1 / 0.6);
  expect(sun.intensity).toBeCloseTo(full * first, 6);
  expect(shade.shadow.intensity).toBeCloseTo(first, 6);
  for (let i = 0; i < 20; i++) await step(100);
  expect(sun.intensity).toBeGreaterThan(full * 0.96);
  expect(sun.intensity).toBeLessThan(full);
  for (let i = 0; i < 20; i++) await step(250);
  expect([sun.intensity, shade.shadow.intensity]).toEqual([full, 1]);
  // And goes as smoothly behind the next one.
  terrainY = 5000;
  await step(100);
  expect(sun.intensity).toBeCloseTo(full * (1 - first), 6);
  view.unmount();
});

it("asks the sun of the land from the rider's eye, where the rider is (#526)", async () => {
  // A road 400 m up and land 3 m over it all about: an eye 1.5 m over the road sees a sun 4° up over it whole
  // (2.1° against 4°), an eye on the road would not (4.3°); and an eye not as high as the road would see none.
  const high: CourseSample[] = points.map((p) => ({ ...p, elevation_m: 400 }));
  const world = fakeWorld(high);
  const roadY = world.road.y[0];
  expect(roadY).toBeGreaterThan(50);
  terrainY = roadY + 3;
  builds(world);
  const view = render(<World3D points={high} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} daytime="sunset" clock={() => new Date("2026-06-21T03:00:00Z")} />);
  await settle();
  await step(16);
  const [sun, shade] = (renderer().scene as Scene).children.filter((c) => c instanceof DirectionalLight) as DirectionalLight[];
  expect(shade.shadow.intensity).toBe(1);
  expect(sun.intensity).toBeGreaterThan(0);
  view.unmount();
});

it("lets the rider's shadow go with the sun as it hands over to the moon (#526)", async () => {
  let nowIs = "2026-06-21T03:00:00Z";
  const elevationAt = (iso: string) => sunAt(new Date(iso), points[0].lat, points[0].lon).elevation / (Math.PI / 180);
  // An evening, to the moment the sun is a little less than 4° under: next to the handover's middle at −4°.
  let t = Date.parse("2026-06-21T16:00:00Z");
  while (elevationAt(new Date(t).toISOString()) > -3.95) t += 10_000;
  nowIs = new Date(t).toISOString();
  const under = elevationAt(nowIs);
  expect(under).toBeLessThan(-3.95);
  expect(under).toBeGreaterThan(-4);
  builds(fakeWorld());
  const view = render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} daytime="now" clock={() => new Date(nowIs)} />);
  await settle();
  await step(16);
  const [sun, shade] = (renderer().scene as Scene).children.filter((c) => c instanceof DirectionalLight) as DirectionalLight[];
  // The sun in the open, and yet next to none of its shadow: the light it is the shadow of is next to none.
  expect(shade.shadow.intensity).toBeCloseTo((under + 4) / 2.5, 2);
  expect(shade.shadow.intensity).toBeGreaterThan(0);
  expect(shade.shadow.intensity).toBeLessThan(0.04);
  expect(sun.intensity).toBeLessThan(0.1);
  view.unmount();
});

it("gives the sun its hour's strength before the world stands (#526)", async () => {
  // A world that never comes: the sky is drawn, and no frame of the world sets the sun.
  h.build = () => new Promise(() => {});
  render(<World3D points={points} window={span} rider={{ distance_m: 100, speed_kmh: 0 }} onFail={() => {}} daytime="night" clock={() => new Date("2026-06-21T03:00:00Z")} />);
  await settle();
  await step(16);
  const [sun] = (renderer().scene as Scene).children.filter((c) => c instanceof DirectionalLight) as DirectionalLight[];
  // The night's moon, not the style's noon.
  expect(sun.intensity).toBeGreaterThan(0);
  expect(sun.intensity).toBeLessThan(NATURAL.light.sunStrength / 2);
  expect(sun.intensity).toBeCloseTo(NATURAL.times.night.light.sunStrength, 6);
});
