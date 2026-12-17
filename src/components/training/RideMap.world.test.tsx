// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SimLive } from "../../lib/types";
import { useRideViewStore } from "../../stores/rideViewStore";

vi.mock("../../lib/tauri", () => ({ api: { trainingSimTrack: vi.fn().mockResolvedValue(null), satelliteKeyKnown: vi.fn().mockResolvedValue(false) } }));
vi.mock("./CourseMap", () => ({ CourseMap: () => <div data-testid="map" /> }));
vi.mock("./Course3D", () => ({ default: () => <div data-testid="course-3d" /> }));
vi.mock("./world/World3D", () => ({
  default: ({ rider, fill, onFail }: { rider: { distance_m: number }; fill?: boolean; onFail: (why: string) => void }) => (
    <button data-testid="world" data-at={rider.distance_m} data-fill={String(fill)} onClick={() => onFail("no WebGL")} />
  ),
}));

import { RideMap } from "./RideMap";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const course = { preview: { name: null, total_m: 1_000, has_elevation: true, simulated: false, points: [] }, start: 200, finish: 1_000 };
const show = (fill = false) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RideMap sim={{ course_id: 1, distance_m: 50, speed_kmh: 20, lat: 45, lon: 7 } as SimLive} course={course} fill={fill} />
    </QueryClientProvider>,
  );
const press = (key: string, init: KeyboardEventInit = {}) => act(() => void fireEvent.keyDown(window, { key, ...init }));

it("W swaps the 3D map for the generated world and back, in a development build (#434)", async () => {
  useRideViewStore.setState({ view3d: true });
  show();
  expect(await screen.findByTestId("course-3d")).toBeTruthy();
  // A held key, or one with Cmd, is not the switch.
  press("w", { repeat: true });
  press("w", { metaKey: true });
  expect(screen.queryByTestId("world")).toBeNull();
  press("w");
  const world = await screen.findByTestId("world");
  // The rider's place on the course, as the 3D map is given it.
  expect(world.dataset.at).toBe("250");
  expect(world.dataset.fill).toBe("false");
  expect(screen.queryByTestId("course-3d")).toBeNull();
  press("W");
  expect(await screen.findByTestId("course-3d")).toBeTruthy();
});

it("keeps the choice for the full screen's own map", async () => {
  useRideViewStore.setState({ view3d: true });
  const panel = show();
  press("w");
  await screen.findByTestId("world");
  panel.unmount();
  show(true);
  expect((await screen.findByTestId("world")).dataset.fill).toBe("true");
});

it("leaves W alone on the flat map, and falls back to it when the world cannot be drawn", async () => {
  useRideViewStore.setState({ view3d: false });
  const flat = show();
  press("w");
  expect(screen.queryByTestId("world")).toBeNull();
  expect(localStorage.getItem("syzify.spike.world")).toBeNull();
  flat.unmount();
  useRideViewStore.setState({ view3d: true });
  show();
  press("w");
  fireEvent.click(await screen.findByTestId("world"));
  expect(await screen.findByTestId("map")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("no WebGL");
});

it("has no way into the world in a release build, whatever was chosen before", async () => {
  vi.stubEnv("DEV", false);
  localStorage.setItem("syzify.spike.world", "1");
  useRideViewStore.setState({ view3d: true });
  show();
  expect(await screen.findByTestId("course-3d")).toBeTruthy();
  press("w");
  expect(await screen.findByTestId("course-3d")).toBeTruthy();
  expect(screen.queryByTestId("world")).toBeNull();
  expect(localStorage.getItem("syzify.spike.world")).toBe("1");
  vi.unstubAllEnvs();
});

it("leaves the satellite's key alone while the world is shown: the world has no imagery", async () => {
  const { api } = await import("../../lib/tauri");
  vi.mocked(api.satelliteKeyKnown).mockResolvedValue(true);
  useRideViewStore.setState({ view3d: true, satellite: false });
  show();
  await screen.findByTestId("course-3d");
  // On the 3D map S is the satellite's switch, once the key is known of.
  await vi.waitFor(() => {
    press("s");
    expect(useRideViewStore.getState().satellite).toBe(true);
  });
  press("w");
  await screen.findByTestId("world");
  press("s");
  expect(useRideViewStore.getState().satellite).toBe(true);
  vi.mocked(api.satelliteKeyKnown).mockResolvedValue(false);
  useRideViewStore.setState({ satellite: false });
});
