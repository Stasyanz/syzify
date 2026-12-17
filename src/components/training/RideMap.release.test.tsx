// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLanguageStore } from "../../lib/i18n";
import type { SimLive } from "../../lib/types";
import { useRideViewStore } from "../../stores/rideViewStore";

vi.mock("../../lib/tauri", () => ({ api: { trainingSimTrack: vi.fn().mockResolvedValue(null), satelliteKeyKnown: vi.fn().mockResolvedValue(false) } }));
vi.mock("./CourseMap", () => ({ CourseMap: () => <div data-testid="map" /> }));
vi.mock("./Course3D", () => ({ default: () => <div data-testid="course-3d" /> }));
const loaded = vi.fn();
vi.mock("./world/World3D", () => {
  loaded();
  return { default: () => <div data-testid="world" /> };
});

import { RideMap } from "./RideMap";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  localStorage.clear();
});

it("does not load the world's code where the build has none: the flat map, and why (#434)", async () => {
  act(() => useLanguageStore.getState().setPref("en"));
  // The world was chosen in a development build, on the flat map.
  localStorage.setItem("syzify.spike.world", "1");
  useRideViewStore.setState({ view3d: false });
  const course = { preview: { name: null, total_m: 1_000, has_elevation: true, simulated: false, points: [] }, start: 0, finish: 1_000 };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RideMap sim={{ course_id: 1, distance_m: 0, speed_kmh: 0, lat: 45, lon: 7 } as SimLive} course={course} />
    </QueryClientProvider>,
  );
  // Were the gate around the key ever to fail, the loader has its own.
  vi.stubEnv("DEV", false);
  act(() => useRideViewStore.setState({ view3d: true }));
  expect(await screen.findByTestId("map")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("a development build only");
  expect(screen.queryByTestId("world")).toBeNull();
  expect(loaded).not.toHaveBeenCalled();
});
