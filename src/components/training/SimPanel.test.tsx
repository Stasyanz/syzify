// @vitest-environment happy-dom
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { useLanguageStore } from "../../lib/i18n";
import type { CoursePreview, SimLive } from "../../lib/types";
import { useGearsStore } from "../../stores/gearsStore";
import { useRideViewStore } from "../../stores/rideViewStore";
import { useSimCourseStore } from "../../stores/simCourseStore";
import { commandError } from "../../test/commandError";
import { SimPanel } from "./SimPanel";

vi.mock("../../lib/tauri", () => ({
  api: { trainingSetDifficulty: vi.fn(), trainingClearCourse: vi.fn(), trainingSetGears: vi.fn(), trainingShift: vi.fn(), trainingSimTrack: vi.fn(), satelliteKeyKnown: vi.fn().mockResolvedValue(false) },
}));
vi.mock("./CourseMap", () => ({
  CourseMap: ({ rider, points, window: w, simulated }: { rider?: { lat: number; lon: number }; simulated: boolean; points: unknown[]; window: { start: number; finish: number } }) => (
    <div data-testid="map" data-line={`${points.length} points, ${w.start}–${w.finish}`} data-simulated={String(simulated)}>
      {rider ? `${rider.lat},${rider.lon}` : ""}
    </div>
  ),
}));
vi.mock("./Course3D", () => ({
  default: ({ points, window: w, rider, fill, onFail }: { points: unknown[]; window: { start: number; finish: number }; rider: { distance_m: number }; fill?: boolean; onFail: (why: string) => void }) => (
    <button data-testid="map3d" data-line={`${points.length} points, ${w.start}–${w.finish}, rider ${rider.distance_m}, ${fill ? "full" : "card"}`} onClick={() => onFail("WebGL is off.")} />
  ),
}));
const mocked = vi.mocked(api);

const preview: CoursePreview = {
  name: "Galibier",
  total_m: 2_000,
  has_elevation: true, simulated: false,
  points: Array.from({ length: 11 }, (_, i) => ({ distance_m: i * 200, lat: 45 + i * 0.002, lon: 7, elevation_m: 100 + i * 10, grade_pct: 5 })),
};

function sim(over: Partial<SimLive> = {}): SimLive {
  return {
    course_id: 1,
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

/** `strict`: as the app renders, effects run twice on mount. */
function renderPanel(live: SimLive, strict = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (l: SimLive) => {
    const panel = (
      <QueryClientProvider client={qc}>
        <SimPanel sim={l} />
      </QueryClientProvider>
    );
    return strict ? <StrictMode>{panel}</StrictMode> : panel;
  };
  const r = render(tree(live));
  return { ...r, again: (l: SimLive) => r.rerender(tree(l)) };
}

beforeEach(() => {
  vi.clearAllMocks();
  act(() => useLanguageStore.getState().setPref("en"));
  useSimCourseStore.setState({ course: { preview, start: 500, finish: 1_500 } });
  mocked.trainingSetDifficulty.mockResolvedValue(undefined);
  mocked.trainingClearCourse.mockResolvedValue(undefined);
  mocked.trainingSetGears.mockResolvedValue(undefined);
  mocked.trainingShift.mockResolvedValue(undefined);
  mocked.trainingSimTrack.mockResolvedValue(null);
  localStorage.clear();
  useGearsStore.setState({ on: false });
  useRideViewStore.setState({ fullscreen: false, view3d: false });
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
    // What each is, behind its "i"; the slider and the switch keep their names.
    expect(screen.getAllByRole("note").map((n) => [n.parentElement?.textContent, n.getAttribute("aria-label")])).toEqual([
      ["Virtual gears", "For a trainer with a single cog: shift as on the road. ← →, ↑ ↓, + − and a presentation clicker's buttons shift too."],
      ["Trainer difficulty: 50%", "The share of each grade the trainer makes you feel; your speed takes it whole."],
    ]);
    expect(screen.getByRole("slider", { name: "Trainer difficulty" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Virtual gears" })).toBeTruthy();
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

  it("draws the ride's own course again after the screen was reloaded mid-ride (#408)", async () => {
    // The stretch ridden, from 0, as the backend hands it.
    const track = {
      course_id: 1,
      start_on_source_m: 500,
      total_m: 1_000,
      has_elevation: true, simulated: false,
      points: [0, 400, 1_000].map((d) => ({ distance_m: d, lat: 45 + d / 100_000, lon: 7, elevation_m: 100 + d / 100, grade_pct: 1 })),
      profile: { distance_m: [], elevation_m: [], grade_pct: [] },
    };
    mocked.trainingSimTrack.mockResolvedValue(track);
    useSimCourseStore.setState({ course: null });
    const { container } = renderPanel(sim());
    expect(await screen.findByTestId("map")).toBeTruthy();
    expect(useSimCourseStore.getState().course).toEqual({
      preview: { name: null, total_m: 1_000, has_elevation: true, simulated: false, points: track.points },
      start: 0,
      finish: 1_000,
    });
    // The rider 300 m into the stretch, which is now the whole course.
    expect(container.querySelector("[data-testid=rider]")?.getAttribute("x1")).toBe(String((300 / 1_000) * 600));
    expect(mocked.trainingSimTrack).toHaveBeenCalledTimes(1);
  });

  it("draws the flat map from the ride's full track once it is there, the picker's sample until then (#408)", async () => {
    const points = Array.from({ length: 50 }, (_, i) => ({ distance_m: i * 20, lat: 45 + i / 10_000, lon: 7, elevation_m: 100, grade_pct: 0 }));
    mocked.trainingSimTrack.mockResolvedValue({ course_id: 1, start_on_source_m: 500, total_m: 980, has_elevation: true, simulated: false, points, profile: { distance_m: [], elevation_m: [], grade_pct: [] } });
    renderPanel(sim());
    expect(screen.getByTestId("map").dataset.line).toBe("11 points, 500–1500");
    await vi.waitFor(() => expect(screen.getByTestId("map").dataset.line).toBe("50 points, 0–980"));
  });

  it("keeps the picked course when the screen has one, and asks again for a new course", async () => {
    mocked.trainingSimTrack.mockResolvedValue({ course_id: 1, start_on_source_m: 500, total_m: 1_000, has_elevation: true, simulated: false, points: [], profile: { distance_m: [], elevation_m: [], grade_pct: [] } });
    const { again } = renderPanel(sim());
    await act(async () => {});
    expect(mocked.trainingSimTrack).toHaveBeenCalledTimes(1);
    expect(useSimCourseStore.getState().course).toEqual({ preview, start: 500, finish: 1_500 });
    // The same course a second later: no new ask.
    again(sim({ distance_m: 310, distance_left_m: 690 }));
    await act(async () => {});
    expect(mocked.trainingSimTrack).toHaveBeenCalledTimes(1);
    // Another course, if as long as the last: asked again.
    again(sim({ course_id: 2 }));
    await act(async () => {});
    expect(mocked.trainingSimTrack).toHaveBeenCalledTimes(2);
  });

  it("does not bring back a course the rider has just ended", async () => {
    mocked.trainingSimTrack.mockResolvedValue({ course_id: 1, start_on_source_m: 500, total_m: 1_000, has_elevation: true, simulated: false, points: preview.points, profile: { distance_m: [], elevation_m: [], grade_pct: [] } });
    renderPanel(sim());
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "End the route" }));
    await vi.waitFor(() => expect(useSimCourseStore.getState().course).toBeNull());
    await act(async () => {});
    expect(useSimCourseStore.getState().course).toBeNull();
  });

  it("switches to 3D and back (#408)", async () => {
    renderPanel(sim());
    fireEvent.click(screen.getByRole("button", { name: "3D" }));
    // Until the ride's track is there: the picker's line, the rider on it.
    expect((await screen.findByTestId("map3d")).dataset.line).toBe("11 points, 500–1500, rider 800, card");
    expect(screen.queryByTestId("map")).toBeNull();
    // The button is named by the view it goes to: the world next (#551), then the flat map.
    fireEvent.click(screen.getByRole("button", { name: "World" }));
    expect(useRideViewStore.getState()).toMatchObject({ view3d: true, world: true });
    expect(screen.getByText(/T time of day, Y season, U weather, I style\.$/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "2D" }));
    expect(useRideViewStore.getState()).toMatchObject({ view3d: false, world: false });
    expect(screen.getByTestId("map")).toBeTruthy();
    // M goes the same round.
    for (const view of [{ view3d: true, world: false }, { view3d: true, world: true }, { view3d: false, world: false }]) {
      fireEvent.keyDown(window, { key: "m", code: "KeyM" });
      expect(useRideViewStore.getState()).toMatchObject(view);
    }
  });

  it("rides a virtual world on the flat blank map: no 3D, by the button or M (#417)", async () => {
    const watopia = { ...preview, simulated: true };
    // 3D was left on by the last ride, on the ground.
    useRideViewStore.setState({ view3d: true });
    useSimCourseStore.setState({ course: { preview, start: 500, finish: 1_500 } });
    renderPanel(sim());
    // On the ground until the course changes under the panel.
    act(() => useSimCourseStore.setState({ course: { preview: watopia, start: 500, finish: 1_500 } }));
    expect(screen.getByTestId("map").dataset.simulated).toBe("true");
    expect(screen.queryByTestId("map3d")).toBeNull();
    expect(screen.queryByRole("button", { name: /^[23]D$/ })).toBeNull();
    expect(screen.getByText("Keys: Space pause, F full screen, Z zoom all the way in or out.")).toBeTruthy();
    fireEvent.keyDown(window, { key: "m", code: "KeyM" });
    expect(useRideViewStore.getState().view3d).toBe(true); // kept for the next one
    fireEvent.keyDown(window, { key: "f", code: "KeyF" });
    expect(useRideViewStore.getState().fullscreen).toBe(true);
    cleanup();

    // After a reload the backend's track tells.
    useRideViewStore.setState({ fullscreen: false });
    useSimCourseStore.setState({ course: null });
    mocked.trainingSimTrack.mockResolvedValue({ course_id: 1, start_on_source_m: 500, total_m: 2_000, has_elevation: true, simulated: true, points: preview.points, profile: { distance_m: [], elevation_m: [], grade_pct: [] } });
    renderPanel(sim());
    expect((await screen.findByTestId("map")).dataset.simulated).toBe("true");
    expect(useSimCourseStore.getState().course?.preview.simulated).toBe(true);
    cleanup();

    // A screen still holding another course: the ride's own track is right.
    useSimCourseStore.setState({ course: { preview, start: 500, finish: 1_500 } });
    renderPanel(sim());
    await vi.waitFor(() => expect(screen.getByTestId("map").dataset.simulated).toBe("true"));
  });

  it("draws the ride's own track in 3D once it is there, the rider from its start (#408)", async () => {
    const points = Array.from({ length: 50 }, (_, i) => ({ distance_m: i * 20, lat: 45 + i / 10_000, lon: 7, elevation_m: 100, grade_pct: 0 }));
    mocked.trainingSimTrack.mockResolvedValue({ course_id: 1, start_on_source_m: 500, total_m: 980, has_elevation: true, simulated: false, points, profile: { distance_m: [], elevation_m: [], grade_pct: [] } });
    useRideViewStore.setState({ view3d: true });
    renderPanel(sim());
    await vi.waitFor(() => expect(screen.getByTestId("map3d").dataset.line).toBe("50 points, 0–980, rider 300, card"));
  });

  it("draws no line of another course, and says why there is none after a reload (#408)", async () => {
    const points = preview.points.slice(0, 3);
    mocked.trainingSimTrack.mockResolvedValue({ course_id: 9, start_on_source_m: 0, total_m: 400, has_elevation: true, simulated: false, points, profile: { distance_m: [], elevation_m: [], grade_pct: [] } });
    renderPanel(sim());
    await act(async () => {});
    expect(screen.getByTestId("map").dataset.line).toBe("11 points, 500–1500");
    cleanup();
    // The picker's line is there: no word of the track that is not.
    mocked.trainingSimTrack.mockRejectedValue(commandError("training.none", "No trainer is connected"));
    renderPanel(sim());
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    useSimCourseStore.setState({ course: null });
    renderPanel(sim());
    expect((await screen.findByRole("alert")).textContent).toBe("No trainer is connected");
    // Full screen says it too, and forgets it with the panel.
    expect(useRideViewStore.getState().refusal).toBe("No trainer is connected");
    // The route ended: its line is no one's loss.
    fireEvent.click(screen.getByRole("button", { name: "End the route" }));
    await vi.waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    cleanup();
    expect(useRideViewStore.getState().refusal).toBeNull();
  });

  it("draws the flat map and says why where 3D cannot be drawn (#408)", async () => {
    useRideViewStore.setState({ view3d: true });
    renderPanel(sim());
    fireEvent.click(await screen.findByTestId("map3d"));
    expect(screen.getByTestId("map")).toBeTruthy();
    expect(screen.getByText("The 3D view cannot be drawn here, so this is the flat map. WebGL is off.")).toBeTruthy();
  });

  it("goes full screen on F and 3D on M, by the physical key, not from a field, held or with a modifier (#408)", () => {
    renderPanel(sim());
    const view = () => useRideViewStore.getState();
    expect(fireEvent.keyDown(window, { key: "ь", code: "KeyM" })).toBe(false);
    expect(view().view3d).toBe(true);
    for (const over of [{ repeat: true }, { metaKey: true }]) fireEvent.keyDown(window, { key: "f", code: "KeyF", ...over });
    fireEvent.keyDown(screen.getByRole("slider", { name: "Trainer difficulty" }), { key: "f", code: "KeyF" });
    expect(view().fullscreen).toBe(false);
    fireEvent.keyDown(window, { key: "f", code: "KeyF" });
    expect(view().fullscreen).toBe(true);
    // One map at a time: full screen has its own.
    expect(screen.queryByTestId("map3d")).toBeNull();
    expect(screen.queryByTestId("map")).toBeNull();
    fireEvent.keyDown(window, { key: "f", code: "KeyF" });
    expect(view().fullscreen).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    expect(view().fullscreen).toBe(true);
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

  it("turns virtual gears on, remembers it, and shows the gear (#384)", async () => {
    const { again } = renderPanel(sim());
    const toggle = screen.getByRole("switch", { name: "Virtual gears" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("button", { name: "Harder gear" })).toBeNull();
    expect(mocked.trainingSetGears).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    await act(async () => {});
    expect(mocked.trainingSetGears).toHaveBeenCalledTimes(1);
    expect(mocked.trainingSetGears).toHaveBeenLastCalledWith(true);
    expect(localStorage.getItem("syzify-virtual-gears")).toBe("on");
    // Asked once, not on each live update until the ride shows it.
    again(sim({ speed_kmh: 19 }));
    await act(async () => {});
    expect(mocked.trainingSetGears).toHaveBeenCalledTimes(1);

    again(sim({ gears: { gear: null, count: 24, ratio: null } }));
    expect(screen.getByText("Measuring your cog — keep pedalling…")).toBeTruthy();
    again(sim({ gears: { gear: 13, count: 24, ratio: 2.734 } }));
    expect(screen.getByText("Gear 13 of 24")).toBeTruthy();
    expect(screen.getByText("ratio 2.73")).toBeTruthy();
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    // Off again.
    fireEvent.click(toggle);
    await act(async () => {});
    expect(mocked.trainingSetGears).toHaveBeenLastCalledWith(false);
    again(sim());
    await act(async () => {});
    expect(mocked.trainingSetGears).toHaveBeenCalledTimes(2);
  });

  it("puts the remembered choice on a new ride, once", async () => {
    useGearsStore.setState({ on: true });
    // Once though the app's StrictMode runs the effect twice on mount.
    const { again } = renderPanel(sim(), true);
    await act(async () => {});
    expect(mocked.trainingSetGears).toHaveBeenCalledTimes(1);
    expect(mocked.trainingSetGears).toHaveBeenLastCalledWith(true);
    again(sim({ gears: { gear: null, count: 24, ratio: null } }));
    again(sim({ gears: { gear: 13, count: 24, ratio: 2.734 } }));
    await act(async () => {});
    expect(mocked.trainingSetGears).toHaveBeenCalledTimes(1);
    // A ride that has them while the rider does not want them: off.
    cleanup();
    useGearsStore.setState({ on: false });
    renderPanel(sim({ gears: { gear: 16, count: 24, ratio: 2.747 } }));
    await act(async () => {});
    expect(mocked.trainingSetGears).toHaveBeenLastCalledWith(false);
  });

  it("says a refusal to turn the gears on, and does not ask again", async () => {
    mocked.trainingSetGears.mockRejectedValueOnce(commandError("training.none", "No trainer is connected"));
    useGearsStore.setState({ on: true });
    const { again } = renderPanel(sim());
    expect((await screen.findByRole("alert")).textContent).toBe("No trainer is connected");
    again(sim({ speed_kmh: 20 }));
    await act(async () => {});
    expect(mocked.trainingSetGears).toHaveBeenCalledTimes(1);
  });

  it("shifts from the buttons, the arrows of both pairs, + and −, and a clicker's Page Up / Down", async () => {
    useGearsStore.setState({ on: true });
    const { again } = renderPanel(sim({ gears: { gear: 16, count: 24, ratio: 2.747 } }));
    fireEvent.click(screen.getByRole("button", { name: "Harder gear" }));
    fireEvent.click(screen.getByRole("button", { name: "Easier gear" }));
    await act(async () => {});
    expect(mocked.trainingShift.mock.calls.map((c) => c[0])).toEqual([1, -1]);

    mocked.trainingShift.mockClear();
    for (const key of ["ArrowRight", "ArrowUp", "PageUp", "+", "ArrowLeft", "ArrowDown", "PageDown", "-", "a"]) fireEvent.keyDown(window, { key });
    await act(async () => {});
    expect(mocked.trainingShift.mock.calls.map((c) => c[0])).toEqual([1, 1, 1, 1, -1, -1, -1, -1]);
    // The page does not scroll on a shift.
    const event = new KeyboardEvent("keydown", { key: "PageDown", cancelable: true });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    const other = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
    act(() => {
      window.dispatchEvent(other);
    });
    expect(other.defaultPrevented).toBe(false);
    // A mutation calls its function a tick later: let the PageDown's land.
    await act(async () => {});
    expect(mocked.trainingShift).toHaveBeenLastCalledWith(-1);

    // The slider keeps its arrows; a held key shifts once, not on each repeat.
    mocked.trainingShift.mockClear();
    fireEvent.keyDown(screen.getByRole("slider", { name: "Trainer difficulty" }), { key: "ArrowUp" });
    for (let i = 0; i < 10; i++) fireEvent.keyDown(window, { key: "ArrowRight", repeat: true });
    await act(async () => {});
    expect(mocked.trainingShift).not.toHaveBeenCalled();

    // At the table's ends the way out is closed.
    again(sim({ gears: { gear: 24, count: 24, ratio: 4.48 } }));
    expect((screen.getByRole("button", { name: "Harder gear" }) as HTMLButtonElement).disabled).toBe(true);
    again(sim({ gears: { gear: 1, count: 24, ratio: 1 } }));
    expect((screen.getByRole("button", { name: "Easier gear" }) as HTMLButtonElement).disabled).toBe(true);

    // A refused shift is said.
    mocked.trainingShift.mockRejectedValueOnce(commandError("training.badShift", "A shift of 30 gears is out of range", { by: 30 }));
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect((await screen.findByRole("alert")).textContent).toBe("A shift of 30 gears is out of range");

    // Gears off: the keys are the page's again.
    mocked.trainingShift.mockClear();
    useGearsStore.setState({ on: false });
    again(sim());
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await act(async () => {});
    expect(mocked.trainingShift).not.toHaveBeenCalled();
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
