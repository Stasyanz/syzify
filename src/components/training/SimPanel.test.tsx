// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { useLanguageStore } from "../../lib/i18n";
import type { CoursePreview, SimLive } from "../../lib/types";
import { useSimCourseStore } from "../../stores/simCourseStore";
import { commandError } from "../../test/commandError";
import { SimPanel } from "./SimPanel";

vi.mock("../../lib/tauri", () => ({ api: { trainingSetDifficulty: vi.fn(), trainingClearCourse: vi.fn() } }));
vi.mock("./CourseMap", () => ({
  CourseMap: ({ rider }: { rider?: { lat: number; lon: number } }) => <div data-testid="map">{rider ? `${rider.lat},${rider.lon}` : ""}</div>,
}));
const mocked = vi.mocked(api);

const preview: CoursePreview = {
  name: "Galibier",
  total_m: 2_000,
  has_elevation: true,
  points: Array.from({ length: 11 }, (_, i) => ({ distance_m: i * 200, lat: 45 + i * 0.002, lon: 7, elevation_m: 100 + i * 10, grade_pct: 5 })),
};

function sim(over: Partial<SimLive> = {}): SimLive {
  return {
    state: "riding",
    distance_m: 300,
    distance_left_m: 700,
    speed_kmh: 18,
    lat: 45.003,
    lon: 7,
    elevation_m: 130,
    grade_pct: 5.2,
    trainer_grade_pct: 2.6,
    difficulty: 50,
    gears: null,
    ...over,
  };
}

function renderPanel(live: SimLive) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (l: SimLive) => (
    <QueryClientProvider client={qc}>
      <SimPanel sim={l} />
    </QueryClientProvider>
  );
  const r = render(tree(live));
  return { ...r, again: (l: SimLive) => r.rerender(tree(l)) };
}

beforeEach(() => {
  vi.clearAllMocks();
  act(() => useLanguageStore.getState().setPref("en"));
  useSimCourseStore.setState({ course: { preview, start: 500, finish: 1_500 } });
  mocked.trainingSetDifficulty.mockResolvedValue(undefined);
  mocked.trainingClearCourse.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("SimPanel", () => {
  it("shows the rider on the course, the grade, the speed and what is left", () => {
    const { container } = renderPanel(sim());
    expect(screen.getByRole("region", { name: "Route" })).toBeTruthy();
    expect(screen.getByTestId("map").textContent).toBe("45.003,7");
    // 300 m into a ride that starts 500 m into the course.
    expect(container.querySelector("[data-testid=rider]")?.getAttribute("x1")).toBe(String((800 / 2_000) * 600));
    expect(screen.getByText("+5.2%")).toBeTruthy();
    expect(screen.getByText("trainer +2.6%")).toBeTruthy();
    expect(screen.getByText("18.0 km/h")).toBeTruthy();
    expect(screen.getByText("700 m")).toBeTruthy();
    expect(screen.getByText("Trainer difficulty: 50%")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says what the trainer is doing, and draws no course it does not have", () => {
    const { again } = renderPanel(sim({ state: "waiting", trainer_grade_pct: null }));
    expect(screen.getByRole("status").textContent).toBe("Sending the grade to the trainer…");
    expect(screen.queryByText(/^trainer /)).toBeNull();
    again(sim({ state: "finished" }));
    expect(screen.getByRole("status").textContent).toBe("Finish! The ride is paused: save it, or ride on.");
    again(sim({ state: "unsupported" }));
    expect(screen.getByRole("status").textContent).toMatch(/cannot simulate a road/);
    again(sim({ state: "paused" }));
    expect(screen.queryByRole("status")).toBeNull();
    cleanup();
    useSimCourseStore.setState({ course: null });
    renderPanel(sim());
    expect(screen.queryByTestId("map")).toBeNull();
    expect(screen.queryByRole("img", { name: "Elevation profile" })).toBeNull();
  });

  it("sends the difficulty once the slider rests, and says a refusal", async () => {
    vi.useFakeTimers();
    const { again } = renderPanel(sim());
    const slider = screen.getByRole("slider", { name: "Trainer difficulty" });
    fireEvent.change(slider, { target: { value: "70" } });
    fireEvent.change(slider, { target: { value: "80" } });
    expect(screen.getByText("Trainer difficulty: 80%")).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(299));
    expect(mocked.trainingSetDifficulty).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(mocked.trainingSetDifficulty).toHaveBeenCalledTimes(1);
    expect(mocked.trainingSetDifficulty).toHaveBeenCalledWith(80);
    // The ride takes it: nothing more is sent.
    again(sim({ difficulty: 80 }));
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(mocked.trainingSetDifficulty).toHaveBeenCalledTimes(1);

    mocked.trainingSetDifficulty.mockRejectedValueOnce(commandError("training.none", "No trainer is connected"));
    fireEvent.change(slider, { target: { value: "40" } });
    await act(async () => vi.advanceTimersByTime(300));
    expect(mocked.trainingSetDifficulty).toHaveBeenLastCalledWith(40);
    // The refusal lands, and React Query tells it on a timer of its own.
    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(10);
    });
    expect(screen.getByRole("alert").textContent).toBe("No trainer is connected");
    // The slider is back on what the trainer is sent.
    expect(screen.getByText("Trainer difficulty: 80%")).toBeTruthy();
    expect((slider as HTMLInputElement).value).toBe("80");
  });

  it("ends the route, and forgets its course", async () => {
    renderPanel(sim());
    fireEvent.click(screen.getByRole("button", { name: "End the route" }));
    await act(async () => {});
    expect(mocked.trainingClearCourse).toHaveBeenCalledTimes(1);
    expect(useSimCourseStore.getState().course).toBeNull();
    cleanup();
    useSimCourseStore.setState({ course: { preview, start: 0, finish: 2_000 } });
    mocked.trainingClearCourse.mockRejectedValueOnce(commandError("training.none", "No trainer is connected"));
    renderPanel(sim());
    fireEvent.click(screen.getByRole("button", { name: "End the route" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(useSimCourseStore.getState().course).not.toBeNull();
  });
});
