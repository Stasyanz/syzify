// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import type { CourseSample } from "../../lib/types";
import { useLanguageStore } from "../../lib/i18n";

/** MapLibre without WebGL: what it was built with and told. */
const gl = vi.hoisted(() => {
  class FakeMap {
    static made: FakeMap[] = [];
    static refuse: Error | null = null;
    removed = false;
    moves: { center: [number, number]; bearing: number; zoom: number }[] = [];
    rider: unknown[] = [];
    on_: Record<string, ((e?: unknown) => void)[]> = {};
    constructor(public options: { style: { sources: Record<string, { data?: { geometry: { coordinates: unknown[] } } }> }; bearing: number; zoom: number }) {
      if (FakeMap.refuse) throw FakeMap.refuse;
      FakeMap.made.push(this);
    }
    on(type: string, f: (e?: unknown) => void) {
      (this.on_[type] ??= []).push(f);
    }
    fire(type: string, e?: unknown) {
      for (const f of this.on_[type] ?? []) f(e);
    }
    getBearing = () => this.options.bearing;
    /** As the real one while any tile still loads: nothing may wait for it. */
    isStyleLoaded = () => false;
    getSource = () => ({ setData: (d: unknown) => this.rider.push(d) });
    jumpTo(to: FakeMap["moves"][number]) {
      this.moves.push(to);
    }
    remove() {
      this.removed = true;
    }
  }
  return { FakeMap, addProtocol: vi.fn(), setWorkerUrl: vi.fn() };
});
vi.mock("maplibre-gl", () => ({ Map: gl.FakeMap, addProtocol: gl.addProtocol, setWorkerUrl: gl.setWorkerUrl }));
vi.mock("maplibre-gl/dist/maplibre-gl.css", () => ({}));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?url", () => ({ default: "/worker.mjs" }));

import Course3D from "./Course3D";

// 1 km due north, then 1 km due east, at the equator.
const M = 1 / 111_194.9;
const points: CourseSample[] = [
  [0, 0, 0],
  [1_000, 1_000 * M, 0],
  [2_000, 1_000 * M, 1_000 * M],
].map(([distance_m, lat, lon]) => ({ distance_m, lat, lon, elevation_m: 0, grade_pct: 0 }));
const whole = { start: 0, finish: 2_000 };

let now = 0;
let next: FrameRequestCallback | null = null;
/** Draws `n` frames, 1/30 s apart. */
function frames(n: number) {
  for (let i = 0; i < n; i++) {
    now += 1000 / 30;
    const f = next;
    next = null;
    f?.(now);
  }
}
const map = () => gl.FakeMap.made[gl.FakeMap.made.length - 1];
const last = () => map().moves[map().moves.length - 1];

const onFail = vi.fn();
const view = (distance_m: number, speed_kmh = 0, window = whole) => (
  <Course3D points={points} window={window} rider={{ distance_m, speed_kmh }} onFail={onFail} />
);

beforeEach(() => {
  now = 0;
  next = null;
  gl.FakeMap.made = [];
  gl.FakeMap.refuse = null;
  onFail.mockClear();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => {
    next = f;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    next = null;
  });
  act(() => useLanguageStore.getState().setPref("en"));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Course3D (#408)", () => {
  it("loads its worker from the app and its tiles through the app's protocol", () => {
    expect(gl.setWorkerUrl).toHaveBeenCalledWith("/worker.mjs");
    expect(gl.addProtocol).toHaveBeenCalledWith("syzify-tile", expect.any(Function));
  });

  it("chases the rider between the ride's reports, and turns with the road", () => {
    const { rerender } = render(view(500, 36));
    expect(map().options.bearing).toBeCloseTo(0, 5);
    frames(15); // half a second at 10 m/s
    expect(last().center[1] / M).toBeCloseTo(505, 0);
    expect(map().rider.length).toBe(15);
    // Past the corner the road goes east: the camera comes round, not at once.
    rerender(view(1_500, 0));
    frames(1);
    expect(last().bearing).toBeGreaterThan(0);
    expect(last().bearing).toBeLessThan(20);
    frames(150);
    expect(last().bearing).toBeCloseTo(90, 0);
    expect(gl.FakeMap.made).toHaveLength(1);
  });

  it("draws the ridden stretch, the whole line for one too short, and a new map for a new one", () => {
    const { rerender, unmount } = render(view(0, 0, { start: 900, finish: 2_000 }));
    const ride = () => map().options.style.sources.ride.data!.geometry.coordinates.length;
    expect(ride()).toBe(2);
    const first = map();
    rerender(view(0, 0, { start: 900, finish: 1_100 }));
    expect(first.removed).toBe(true);
    expect(ride()).toBe(3);
    unmount();
    expect(map().removed).toBe(true);
    expect(next).toBeNull();
  });

  it("lays the map or the satellite on the terrain, with that one's credit, and offers the other (#418)", () => {
    const toggle = vi.fn();
    const at = { distance_m: 500, speed_kmh: 0 };
    const tree = (on?: boolean) => (
      <Course3D points={points} window={whole} rider={at} satellite={on == null ? undefined : { on, toggle }} onFail={onFail} />
    );
    type Style = { sources: { ground: { tiles: string[]; attribution: string } }; layers: { id: string }[] };
    const style = () => map().options.style as unknown as Style;
    const { rerender } = render(tree());
    expect(screen.queryByRole("button", { name: "Satellite" })).toBeNull();
    rerender(tree(false));
    expect(gl.FakeMap.made).toHaveLength(1);
    expect(style().sources.ground.tiles[0]).toContain("//osm/");
    expect(style().sources.ground.attribution).toContain("OpenStreetMap");
    // Its key is on it.
    expect(screen.getByRole("button", { name: "Satellite" }).textContent).toBe("SatelliteS");
    fireEvent.click(screen.getByRole("button", { name: "Satellite" }));
    expect(toggle).toHaveBeenCalledTimes(1);
    rerender(tree(true));
    expect(gl.FakeMap.made.map((m) => m.removed)).toEqual([true, false]);
    expect(style().sources.ground.tiles[0]).toContain("//esri/");
    expect(style().sources.ground.attribution).toMatch(/Powered by .*Esri.*Vantor/);
    // No shading over a photograph's own shadows.
    expect(style().layers.map((l) => l.id)).toEqual(["ground", "course", "ride", "rider"]);
    expect(screen.getByRole("button", { name: "Map" })).toBeTruthy();
  });

  it("zooms by the buttons, the wheel and the keys, within its limits", () => {
    const { container } = render(<Course3D points={points} window={whole} rider={{ distance_m: 0, speed_kmh: 0 }} fill onFail={onFail} />);
    const settle = () => {
      act(() => frames(60));
      return last().zoom;
    };
    // In the flat map's corner.
    expect(screen.getByTestId("zoom").className).toContain("absolute top-2.5 left-2.5 ");
    const start = settle();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(settle()).toBeCloseTo(start + 0.5, 2);
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    // Full screen: the wheel is the map's, and nothing scrolls.
    expect(fireEvent.wheel(container.querySelector("[data-testid=course-3d] > div")!, { deltaY: 100 })).toBe(false);
    expect(settle()).toBeCloseTo(start - 1, 2);
    // Held: on and on until let go, or the window loses the focus.
    expect(fireEvent.keyDown(window, { key: "ArrowUp" })).toBe(false);
    act(() => frames(15));
    fireEvent.keyUp(window, { key: "ArrowDown" }); // another key's
    act(() => frames(15));
    fireEvent.keyUp(window, { key: "ArrowUp" });
    expect(settle()).toBeCloseTo(start - 1 + 1.4, 1);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    act(() => frames(15));
    fireEvent.blur(window);
    const held = settle();
    expect(held).toBeCloseTo(start - 1 + 0.7, 1);
    // The buttons go on from there, not from before the key.
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(settle()).toBeCloseTo(held + 0.5, 2);
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    // Z: to the farther end, then the other; the buttons stop there.
    fireEvent.keyDown(window, { key: "я", code: "KeyZ" });
    expect(settle()).toBeCloseTo(20, 2);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Zoom in" }).disabled).toBe(true);
    fireEvent.keyDown(window, { key: "z", code: "KeyZ" });
    expect(settle()).toBeCloseTo(12, 2);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Zoom out" }).disabled).toBe(true);
    // Cmd+Z is undo, and other keys are no one's here.
    fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
    fireEvent.keyDown(window, { key: "z", code: "KeyZ", repeat: true });
    fireEvent.keyDown(window, { key: "a", code: "KeyA" });
    fireEvent.keyUp(window, { key: "a", code: "KeyA" });
    expect(settle()).toBeCloseTo(12, 2);
    // Kept for the next view (full screen).
    cleanup();
    render(view(0));
    expect(map().options.zoom).toBe(12);
  });

  it("puts the rider where the ride is from the first frame, not at the course's start", () => {
    render(view(1_500));
    const [lon, lat] = map().options.style.sources.rider.data!.geometry.coordinates as number[];
    expect([lon / M, lat / M].map(Math.round)).toEqual([500, 1_000]);
  });

  it("stops the rider when the ride stops, and never past the finish", () => {
    const { rerender } = render(view(500, 36));
    frames(15);
    // The same distance, now standing.
    rerender(view(500, 0));
    frames(15);
    expect(last().center[1] / M).toBeCloseTo(500, 0);
    rerender(view(1_490, 36, { start: 0, finish: 1_500 }));
    frames(90);
    expect(last().center[0] / M).toBeCloseTo(500, 0);
  });

  it("leaves the wheel to the page in a card, unless Ctrl or Cmd is held", () => {
    const { container } = render(view(0));
    const el = container.querySelector("[data-testid=course-3d] > div")!;
    act(() => frames(60));
    const before = last().zoom;
    expect(fireEvent.wheel(el, { deltaY: -100 })).toBe(true);
    act(() => frames(60));
    expect(last().zoom).toBeCloseTo(before, 2);
    // happy-dom's wheel event knows no modifiers: set by hand.
    const held = createEvent.wheel(el, { deltaY: -100 });
    Object.defineProperty(held, "ctrlKey", { value: true });
    expect(fireEvent(el, held)).toBe(false);
    act(() => frames(60));
    expect(last().zoom).toBeCloseTo(before + 1, 2);
  });

  it("credits whoever the ground and the terrain come from, with a link", () => {
    render(view(0));
    const credit = (s: string) => (map().options.style.sources[s] as { attribution?: string }).attribution;
    expect(credit("ground")).toContain('href="https://www.openstreetmap.org/copyright"');
    expect(credit("dem")).toContain("joerd/blob/master/docs/attribution.md");
  });

  it("says why it cannot be drawn, and only logs a tile that did not come", () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(view(0));
    map().fire("error", { error: new Error("tile 404") });
    expect(warned).toHaveBeenCalledWith("[3d]", "tile 404");
    expect(onFail).not.toHaveBeenCalled();
    cleanup();
    gl.FakeMap.refuse = new Error("Failed to initialize WebGL");
    render(view(0));
    expect(onFail).toHaveBeenCalledWith("Failed to initialize WebGL");
    expect(next).toBeNull();
  });
});
