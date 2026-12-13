// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLanguageStore } from "../../lib/i18n";
import type { SimLive } from "../../lib/types";
import { useRideViewStore } from "../../stores/rideViewStore";
import type { Course3DProps } from "./Course3D";

vi.mock("../../lib/tauri", () => ({ api: { trainingSimTrack: vi.fn().mockResolvedValue(null), satelliteKeyKnown: vi.fn() } }));
vi.mock("./CourseMap", () => ({ CourseMap: () => <div data-testid="flat" /> }));
vi.mock("./Course3D", () => ({
  default: ({ satellite, onFail }: Course3DProps) => (
    <button data-testid="view" onClick={satellite?.toggle} onDoubleClick={() => onFail("no WebGL")}>
      {satellite ? (satellite.on ? "on" : "off") : "none"}
    </button>
  ),
}));

import { api } from "../../lib/tauri";
import { RideMap } from "./RideMap";

const known = vi.mocked(api.satelliteKeyKnown);
const course = { preview: { name: null, total_m: 1_000, has_elevation: true, simulated: false, points: [] }, start: 0, finish: 1_000 };
const view = () => useRideViewStore.getState();
const show = (fill = false) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RideMap sim={{ course_id: 1, distance_m: 0, speed_kmh: 0, lat: 45, lon: 7 } as SimLive} course={course} fill={fill} />
    </QueryClientProvider>,
  );

beforeEach(() => {
  localStorage.clear();
  known.mockReset();
  act(() => useLanguageStore.getState().setPref("en"));
  useRideViewStore.setState({ view3d: true, satellite: false, satelliteRefusal: null });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the satellite's switch (#418)", () => {
  it("is offered with a key only, by the button and S", async () => {
    known.mockResolvedValue(true);
    show();
    expect(await screen.findByText("off")).toBeTruthy();
    fireEvent.click(screen.getByTestId("view"));
    expect(screen.getByText("on")).toBeTruthy();
    for (const over of [{ repeat: true }, { metaKey: true }, { key: "d", code: "KeyD" }]) fireEvent.keyDown(window, { key: "s", code: "KeyS", ...over });
    expect(view().satellite).toBe(true);
    fireEvent.keyDown(window, { key: "s", code: "KeyS" });
    expect(screen.getByText("off")).toBeTruthy();
  });

  it("is not there without a key, though it was chosen once", async () => {
    known.mockResolvedValue(false);
    useRideViewStore.setState({ satellite: true });
    show();
    expect(await screen.findByText("none")).toBeTruthy();
    fireEvent.keyDown(window, { key: "s", code: "KeyS" });
    expect(view().satellite).toBe(true);
  });

  it("leaves the choice alone once 3D could not be drawn", async () => {
    known.mockResolvedValue(true);
    show();
    fireEvent.doubleClick(await screen.findByText("off"));
    expect(screen.getByTestId("flat")).toBeTruthy();
    fireEvent.keyDown(window, { key: "s", code: "KeyS" });
    expect(view().satellite).toBe(false);
  });

  it("asks for no key while the map is flat", async () => {
    useRideViewStore.setState({ view3d: false });
    show();
    expect(screen.getByTestId("flat")).toBeTruthy();
    expect(known).not.toHaveBeenCalled();
  });

  it("says a refused key on the page, for a while; full screen has its own place", async () => {
    known.mockResolvedValue(true);
    show();
    await screen.findByText("off");
    vi.useFakeTimers();
    act(() => useRideViewStore.setState({ satelliteRefusal: { code: 498, message: "Token Invalid." } }));
    expect(screen.getByRole("status").textContent).toMatch(/^Esri no longer takes the satellite key/);
    act(() => vi.advanceTimersByTime(19_000));
    expect(view().satelliteRefusal).not.toBeNull();
    act(() => vi.advanceTimersByTime(1_500));
    expect(view().satelliteRefusal).toBeNull();
    vi.useRealTimers();
    cleanup();
    show(true);
    await screen.findByText("off");
    act(() => useRideViewStore.setState({ satelliteRefusal: { code: 403, message: "" } }));
    expect(screen.queryByRole("status")).toBeNull();
  });
});
