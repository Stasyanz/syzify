// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLanguageStore } from "../../lib/i18n";
import type { SimLive } from "../../lib/types";
import { useRideViewStore } from "../../stores/rideViewStore";

vi.mock("../../lib/tauri", () => ({ api: { trainingSimTrack: vi.fn().mockResolvedValue(null), satelliteKeyKnown: vi.fn().mockResolvedValue(false) } }));
vi.mock("./CourseMap", () => ({ CourseMap: ({ fill }: { fill?: boolean }) => <div data-testid="map" data-fill={String(fill)} /> }));
// The 3D view's file does not load, or breaks as it does.
vi.mock("./Course3D", () => {
  throw new Error("no such chunk");
});

import { RideMap } from "./RideMap";

it("draws the flat map and says why when the 3D view does not load (#408)", async () => {
  act(() => useLanguageStore.getState().setPref("en"));
  useRideViewStore.setState({ view3d: true });
  const course = { preview: { name: null, total_m: 1_000, has_elevation: true, simulated: false, points: [] }, start: 0, finish: 1_000 };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RideMap sim={{ course_id: 1, distance_m: 0, speed_kmh: 0, lat: 45, lon: 7 } as SimLive} course={course} fill />
    </QueryClientProvider>,
  );
  expect((await screen.findByTestId("map")).dataset.fill).toBe("true");
  // In the map's own layer, not over the page's header.
  expect(screen.getByRole("status").closest(".isolate")).not.toBeNull();
  expect(screen.getByRole("status").textContent).toMatch(/^The 3D view cannot be drawn here, so this is the flat map\. ./);
});
