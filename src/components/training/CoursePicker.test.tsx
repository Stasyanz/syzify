// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { api } from "../../lib/tauri";
import { useLanguageStore } from "../../lib/i18n";
import type { CourseCandidate, CoursePreview, GearItem } from "../../lib/types";
import { useSimCourseStore } from "../../stores/simCourseStore";
import { commandError } from "../../test/commandError";
import { CoursePicker, MIN_RIDE_M, defaultBike, moveEnds, turnedEnds, turnedPreview } from "./CoursePicker";

vi.mock("../../lib/tauri", () => ({
  api: {
    trainingCourseCandidates: vi.fn(),
    trainingCourse: vi.fn(),
    trainingStartCourse: vi.fn(),
    listGear: vi.fn(),
    getRiderProfile: vi.fn(),
  },
}));
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
// The map is Leaflet's (CourseMap.test): here only what it is handed.
vi.mock("./CourseMap", () => ({
  CourseMap: ({ points, window, simulated }: { points: { elevation_m: number }[]; window: { start: number; finish: number }; simulated: boolean }) => (
    <div data-testid="map" data-simulated={String(simulated)} data-from={points[0].elevation_m}>{`${window.start}-${window.finish}`}</div>
  ),
}));

const mocked = vi.mocked(api);

const galibier: CourseCandidate = {
  id: "r1",
  title: "Col du Galibier",
  start_time: "2026-07-14T08:00:00+02:00",
  sport_type: "ride",
  distance_m: 18_000,
  elev_gain_m: 1_200,
  location_name: "Valloire",
};

function preview(over: Partial<CoursePreview> = {}): CoursePreview {
  const points = Array.from({ length: 11 }, (_, i) => ({ distance_m: i * 200, lat: 45 + i * 0.002, lon: 7, elevation_m: 100 + i * 10, grade_pct: 5 }));
  return { name: "Col du Galibier", total_m: 2_000, has_elevation: true, simulated: false, points, ...over };
}

function bike(id: string, over: Partial<GearItem> = {}): GearItem {
  return {
    id,
    kind: "bike",
    name: id,
    brand: null,
    model: null,
    purchased_at: null,
    initial_distance_m: 0,
    distance_limit_m: null,
    weight_kg: 8.2,
    retired_at: null,
    notes: null,
    created_at: "2026-01-01T00:00:00",
    stats: { activities: 0, distance_m: 0, duration_s: 0, elev_gain_m: 0, last_used: null },
    default_for: [],
    rules: [],
    ...over,
  };
}

function Where() {
  const at = useLocation();
  return <p data-testid="where">{at.pathname + at.search}</p>;
}

function renderPicker(pairing = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/training"]}>
        <Routes>
          <Route path="/training" element={<CoursePicker pairing={pairing} />} />
          <Route path="/settings" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  act(() => useLanguageStore.getState().setPref("en"));
  useSimCourseStore.setState({ course: null, chosen: null, choosing: false, asked: null });
  mocked.trainingCourseCandidates.mockResolvedValue([galibier]);
  mocked.trainingCourse.mockResolvedValue(preview());
  mocked.trainingStartCourse.mockResolvedValue(undefined);
  mocked.listGear.mockResolvedValue([bike("Road", { default_for: ["ride"] }), bike("Gravel")]);
  mocked.getRiderProfile.mockResolvedValue({ weight_kg: 72.5, height_cm: 180 });
});
afterEach(cleanup);

describe("CoursePicker helpers", () => {
  it("keeps the start and the finish a ride apart and on the course", () => {
    const ends = { start: 500, finish: 1_500 };
    expect(moveEnds("start", 800, ends, 2_000)).toEqual({ start: 800, finish: 1_500 });
    expect(moveEnds("start", 1_450, ends, 2_000)).toEqual({ start: 1_500 - MIN_RIDE_M, finish: 1_500 });
    expect(moveEnds("start", -10, ends, 2_000)).toEqual({ start: 0, finish: 1_500 });
    expect(moveEnds("finish", 520, ends, 2_000)).toEqual({ start: 500, finish: 500 + MIN_RIDE_M });
    expect(moveEnds("finish", 2_500, ends, 2_000)).toEqual({ start: 500, finish: 2_000 });
  });

  it("keeps the start and the finish where they are on the ground when the course is turned round (#491)", () => {
    expect(turnedEnds({ start: 400, finish: 1_200 }, 2_000)).toEqual({ start: 800, finish: 1_600 });
    expect(turnedEnds({ start: 0, finish: 2_000 }, 2_000)).toEqual({ start: 0, finish: 2_000 });
    expect(turnedEnds(turnedEnds({ start: 300, finish: 900 }, 2_000), 2_000)).toEqual({ start: 300, finish: 900 });
  });

  it("turns a preview round as the backend turns the course: its points from the end, a climb a descent (#491)", () => {
    const p = preview();
    const back = turnedPreview(p);
    expect(back.points.map((x) => x.distance_m)).toEqual(p.points.map((x) => x.distance_m));
    expect(back.points.map((x) => x.elevation_m)).toEqual(p.points.map((x) => x.elevation_m).reverse());
    expect(back.points.map((x) => x.lat)).toEqual(p.points.map((x) => x.lat).reverse());
    expect(back.points.every((x) => x.grade_pct === -5)).toBe(true);
    expect({ ...back, points: [] }).toEqual({ ...p, points: [] });
    // A flat course's grades stay plain zeros; the preview it was is not changed, and turns into the same one.
    const flat = { ...p, points: p.points.map((x) => ({ ...x, grade_pct: 0 })) };
    expect(turnedPreview(flat).points.every((x) => Object.is(x.grade_pct, 0))).toBe(true);
    expect(p).toEqual(preview());
    expect(turnedPreview(p)).toBe(back);
  });

  it("starts on the ride's default bike, else the first, never a retired one", () => {
    expect(defaultBike([bike("A"), bike("B", { default_for: ["ride"] })])?.id).toBe("B");
    expect(defaultBike([bike("A"), bike("B")])?.id).toBe("A");
    expect(defaultBike([bike("Old", { retired_at: "2025-01-01", default_for: ["ride"] }), bike("A")])?.id).toBe("A");
    expect(defaultBike([bike("Shoes", { kind: "shoes" })])).toBeNull();
  });
});

describe("CoursePicker", () => {
  it.each([true, false])("draws a virtual world's course as one (%s, #417)", async (simulated) => {
    mocked.trainingCourse.mockResolvedValue(preview({ simulated }));
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect((await screen.findByTestId("map")).dataset.simulated).toBe(String(simulated));
  });

  it("finds a ride, draws it, moves its start and finish and rides it on the chosen bike", async () => {
    renderPicker();
    await screen.findByText("Col du Galibier");
    // What riding a route is, behind the title's "i" while one is being picked.
    const about = { name: /Ride one of your rides, or a route you planned as GPX/ };
    expect(screen.getByRole("note", about).parentElement?.textContent).toBe("Ride a route");
    expect(screen.getByText(/Valloire · 18\.00 km · ↑ 1,?200 m/)).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search your rides" }), { target: { value: " galib " } });
    await waitFor(() => expect(mocked.trainingCourseCandidates).toHaveBeenLastCalledWith("galib"));

    fireEvent.click(screen.getByRole("button", { name: /Col du Galibier/ }));
    await waitFor(() => expect(mocked.trainingCourse).toHaveBeenCalledWith({ kind: "activity", id: "r1" }, false));
    expect(await screen.findByTestId("map")).toBeTruthy();
    expect(screen.getByTestId("map").textContent).toBe("0-2000");
    expect(screen.getByRole("img", { name: "Elevation profile" })).toBeTruthy();
    expect(screen.getByText("You ride 2.00 km.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Start:/), { target: { value: "400" } });
    fireEvent.change(screen.getByLabelText(/Finish:/), { target: { value: "1200" } });
    expect(screen.getByText("Start: 400 m")).toBeTruthy();
    expect(screen.getByText("You ride 800 m.")).toBeTruthy();
    expect(screen.getByTestId("map").textContent).toBe("400-1200");

    // Two bikes: the ride's default, and a choice.
    fireEvent.click(screen.getByLabelText("Bike"));
    fireEvent.click(screen.getByRole("option", { name: "Gravel" }));
    expect(screen.getByText(/Over ANT\+ the trainer is sent your weight/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ride this route" }));
    await waitFor(() => expect(mocked.trainingStartCourse).toHaveBeenCalledWith({ kind: "activity", id: "r1" }, false, 400, 1_200, "Gravel"));
    await waitFor(() => expect(useSimCourseStore.getState().course).toEqual({ preview: preview(), start: 400, finish: 1_200 }));

    // Another route: back to the list, and the next one from its start to
    // its end, not this one's window.
    expect(screen.queryByRole("note", about)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Another route" }));
    expect(await screen.findByRole("searchbox")).toBeTruthy();
    mocked.trainingCourse.mockResolvedValue(preview({ total_m: 3_005 }));
    mocked.trainingCourseCandidates.mockResolvedValue([{ ...galibier, id: "r2", title: "Iseran" }]);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "iseran" } });
    fireEvent.click(await screen.findByRole("button", { name: /Iseran/ }));
    await waitFor(() => expect(screen.getByTestId("map").textContent).toBe("0-3005"));
    expect((screen.getByLabelText(/Finish:/) as HTMLInputElement).value).toBe("3005");
  });

  it("rides a course in the opposite direction: turned round, its start and finish where they were on the ground (#491)", async () => {
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByTestId("map")).toBeTruthy();
    const turn = () => screen.getByRole("switch", { name: "In the opposite direction" });
    expect(turn().getAttribute("aria-checked")).toBe("false");
    // The whole course turned is the whole course.
    fireEvent.click(turn());
    await waitFor(() => expect(mocked.trainingCourse).toHaveBeenLastCalledWith({ kind: "activity", id: "r1" }, true));
    expect(turn().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("map").textContent).toBe("0-2000");
    // And back; then a stretch of it, which stays where it is on the ground.
    fireEvent.click(turn());
    await waitFor(() => expect(mocked.trainingCourse).toHaveBeenLastCalledWith({ kind: "activity", id: "r1" }, false));
    fireEvent.change(screen.getByLabelText(/Start:/), { target: { value: "400" } });
    fireEvent.change(screen.getByLabelText(/Finish:/), { target: { value: "1200" } });
    fireEvent.click(turn());
    expect(screen.getByTestId("map").textContent).toBe("800-1600");
    expect(screen.getByText("Start: 800 m")).toBeTruthy();
    expect(screen.getByText("You ride 800 m.")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Ride this route" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Ride this route" }));
    await waitFor(() => expect(mocked.trainingStartCourse).toHaveBeenCalledWith({ kind: "activity", id: "r1" }, true, 800, 1_600, "Road"));
    // Another route is ridden the way it was recorded, until it is turned too.
    fireEvent.click(screen.getByRole("button", { name: "Another route" }));
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    await waitFor(() => expect(turn().getAttribute("aria-checked")).toBe("false"));
    expect(mocked.trainingCourse).toHaveBeenLastCalledWith({ kind: "activity", id: "r1" }, false);
    expect(screen.getByTestId("map").textContent).toBe("0-2000");
  });

  it("keeps the course drawn while it is turned round, and rides nothing until the turned one has come (#491)", async () => {
    renderPicker(true);
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    await waitFor(() => expect(useSimCourseStore.getState().chosen).toMatchObject({ reversed: false }));
    let answer: (p: ReturnType<typeof preview>) => void = () => {};
    mocked.trainingCourse.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("switch", { name: "In the opposite direction" }));
    // The map and the switch stay; Start waits, with no route of the old direction to ride.
    await waitFor(() => expect(useSimCourseStore.getState().choosing).toBe(true));
    expect(useSimCourseStore.getState().chosen).toBeNull();
    expect(screen.getByTestId("map")).toBeTruthy();
    // What is drawn meanwhile is the course turned already: it begins where it ended, at 200 m up.
    expect(screen.getByTestId("map").dataset.from).toBe("200");
    expect(screen.getByRole("switch", { name: "In the opposite direction" }).getAttribute("aria-checked")).toBe("true");
    const turned = preview({ name: "Turned" });
    await act(async () => answer(turned));
    await waitFor(() => expect(useSimCourseStore.getState().chosen).toEqual({ source: { kind: "activity", id: "r1" }, reversed: true, preview: turned, start: 0, finish: 2_000, gearId: "Road" }));
    expect(useSimCourseStore.getState().choosing).toBe(false);
  });

  it("does not let a ride under way start a course that is still being turned round (#491)", async () => {
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    const ride = async () => (await screen.findByRole("button", { name: "Ride this route" })) as HTMLButtonElement;
    expect((await ride()).disabled).toBe(false);
    let answer: (p: ReturnType<typeof preview>) => void = () => {};
    mocked.trainingCourse.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("switch", { name: "In the opposite direction" }));
    await waitFor(async () => expect((await ride()).disabled).toBe(true));
    await act(async () => answer(preview()));
    await waitFor(async () => expect((await ride()).disabled).toBe(false));
  });

  it("keeps the course drawn when it was picked, dropped and picked again before it is turned round (#491)", async () => {
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByTestId("map")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Another route" }));
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByTestId("map")).toBeTruthy();
    expect(screen.getByTestId("map").dataset.from).toBe("100");
    mocked.trainingCourse.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByRole("switch", { name: "In the opposite direction" }));
    await waitFor(() => expect(screen.getByTestId("map").dataset.from).toBe("200"));
    expect(screen.queryByText("Loading the route…")).toBeNull();
    // Turned back while the turned one is on its way: the course as it was, known already.
    fireEvent.click(screen.getByRole("switch", { name: "In the opposite direction" }));
    await waitFor(() => expect(screen.getByTestId("map").dataset.from).toBe("100"));
  });

  it("does not draw a course turned when it is picked again after it was forgotten (#491)", async () => {
    // Nothing is kept once it is not drawn, as after some minutes in the list.
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/training"]}>
          <Routes>
            <Route path="/training" element={<CoursePicker pairing />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect((await screen.findByTestId("map")).dataset.from).toBe("100");
    fireEvent.click(screen.getByRole("button", { name: "Another route" }));
    await screen.findByRole("button", { name: /Col du Galibier/ });
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(qc.getQueryCache().find({ queryKey: ["course", { kind: "activity", id: "r1" }, false] })).toBeUndefined();
    mocked.trainingCourse.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    // The course as it was recorded, the switch off: not the one it was, turned.
    await waitFor(() => expect(screen.getByTestId("map").dataset.from).toBe("100"));
    expect(screen.getByRole("switch", { name: "In the opposite direction" }).getAttribute("aria-checked")).toBe("false");
    expect(useSimCourseStore.getState().chosen).toBeNull();
  });

  it("does not draw one course while another is loading (#491)", async () => {
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByTestId("map")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Another route" }));
    mocked.trainingCourseCandidates.mockResolvedValue([{ ...galibier, id: "r2", title: "Iseran" }]);
    fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "iseran" } });
    mocked.trainingCourse.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(await screen.findByRole("button", { name: /Iseran/ }));
    expect(await screen.findByText("Loading the route…")).toBeTruthy();
    expect(screen.queryByTestId("map")).toBeNull();
  });

  /** #381: before the ride the route picked is the one Start rides; the
   * card has no button of its own, and keeps the choice as it stands. */
  it("hands the route picked to Start before the ride", async () => {
    const { unmount } = renderPicker(true);
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByTestId("map")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ride this route" })).toBeNull();
    await waitFor(() =>
      expect(useSimCourseStore.getState().chosen).toEqual({ source: { kind: "activity", id: "r1" }, reversed: false, preview: preview(), start: 0, finish: 2_000, gearId: "Road" }),
    );
    fireEvent.change(screen.getByLabelText(/Start:/), { target: { value: "300" } });
    fireEvent.click(screen.getByLabelText("Bike"));
    fireEvent.click(screen.getByRole("option", { name: "Gravel" }));
    await waitFor(() => expect(useSimCourseStore.getState().chosen).toMatchObject({ start: 300, finish: 2_000, gearId: "Gravel" }));
    // Another route drops the choice until a new one is drawn.
    fireEvent.click(screen.getByRole("button", { name: "Another route" }));
    await waitFor(() => expect(useSimCourseStore.getState().chosen).toBeNull());
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    await waitFor(() => expect(useSimCourseStore.getState().chosen).not.toBeNull());
    expect(useSimCourseStore.getState().choosing).toBe(false);
    // The card gone (the route rides, or ERG took over): nothing chosen.
    unmount();
    expect(useSimCourseStore.getState().chosen).toBeNull();
    expect(useSimCourseStore.getState().choosing).toBe(false);
    expect(mocked.trainingStartCourse).not.toHaveBeenCalled();
  });

  /** While a route picked is loading or was refused, Start waits: it is
   * not ready, and riding free is not what was picked. */
  it("holds Start while the route picked is not ready", async () => {
    let answer: (p: CoursePreview) => void = () => {};
    mocked.trainingCourse.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    renderPicker(true);
    expect(useSimCourseStore.getState().choosing).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    await waitFor(() => expect(useSimCourseStore.getState().choosing).toBe(true));
    await act(async () => answer(preview()));
    await waitFor(() => expect(useSimCourseStore.getState().choosing).toBe(false));
    // Refused: still not ready, until another route or none.
    // (Another ride: the first one's course is in the cache, ready.)
    mocked.trainingCourse.mockRejectedValueOnce(commandError("course.tooBig", "A route file can be at most 50 MB"));
    mocked.trainingCourseCandidates.mockResolvedValue([{ ...galibier, id: "r2", title: "Iseran" }]);
    fireEvent.click(screen.getByRole("button", { name: "Another route" }));
    await waitFor(() => expect(useSimCourseStore.getState().choosing).toBe(false));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "iseran" } });
    fireEvent.click(await screen.findByRole("button", { name: /Iseran/ }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(useSimCourseStore.getState().choosing).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Another route" }));
    await waitFor(() => expect(useSimCourseStore.getState().choosing).toBe(false));
  });

  it("holds Start until the Garage is read, and not when it cannot be", async () => {
    let garage: (g: GearItem[]) => void = () => {};
    mocked.listGear.mockReturnValueOnce(new Promise((resolve) => (garage = resolve)));
    const { unmount } = renderPicker(true);
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByTestId("map")).toBeTruthy();
    expect(useSimCourseStore.getState().choosing).toBe(true);
    // The card goes while the route is not ready (a target took over):
    // Start is not left held.
    unmount();
    expect(useSimCourseStore.getState().choosing).toBe(false);
    await act(async () => garage([bike("Road")]));

    mocked.listGear.mockRejectedValueOnce(commandError("db.locked", "The database is busy"));
    renderPicker(true);
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("The database is busy");
    await waitFor(() => expect(useSimCourseStore.getState().choosing).toBe(false));
  });

  it("opens a GPX route, and says when nothing matches", async () => {
    mocked.trainingCourseCandidates.mockResolvedValue([]);
    mocked.trainingCourse.mockResolvedValue(preview({ name: "Planned", has_elevation: false }));
    dialog.open.mockResolvedValueOnce(null).mockResolvedValueOnce("/routes/planned.gpx");
    renderPicker();
    expect(await screen.findByText("No ride with a GPS track matches.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open GPX…" }));
    await waitFor(() => expect(dialog.open).toHaveBeenCalledTimes(1));
    expect(mocked.trainingCourse).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open GPX…" }));
    await waitFor(() => expect(mocked.trainingCourse).toHaveBeenCalledWith({ kind: "gpx", path: "/routes/planned.gpx" }, false));
    expect(dialog.open).toHaveBeenLastCalledWith(expect.objectContaining({ filters: [{ name: "GPX", extensions: ["gpx"] }] }));
    expect(await screen.findByText("This route has no elevation: it rides flat.")).toBeTruthy();
    expect(screen.getByText("Planned")).toBeTruthy();
  });

  it("says what is missing for a true weight, and leads to where it is set", async () => {
    mocked.listGear.mockResolvedValue([bike("Road", { weight_kg: null })]);
    mocked.getRiderProfile.mockResolvedValue({ weight_kg: null, height_cm: null });
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByText("Road has no weight: an average 9 kg is assumed.")).toBeTruthy();
    expect(screen.getByText(/Your weight is not set/)).toBeTruthy();
    expect(screen.queryByLabelText("Bike"), "one bike, no choice").toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set it in your profile" }));
    expect((await screen.findByTestId("where")).textContent).toBe("/settings?tab=profile");
  });

  it("offers to add a bike when the Garage has none", async () => {
    mocked.listGear.mockResolvedValue([bike("Shoes", { kind: "shoes" })]);
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByText(/There is no bike in your Garage/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add your bike" }));
    expect((await screen.findByTestId("where")).textContent).toBe("/settings?tab=garage");
  });

  it("leads to the Garage for a bike's weight, and rides on no bike when there is none", async () => {
    mocked.listGear.mockResolvedValue([bike("Road", { weight_kg: null })]);
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Add its weight" }));
    expect((await screen.findByTestId("where")).textContent).toBe("/settings?tab=garage");
    cleanup();
    mocked.listGear.mockResolvedValue([]);
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Ride this route" }));
    await waitFor(() => expect(mocked.trainingStartCourse).toHaveBeenCalledWith({ kind: "activity", id: "r1" }, false, 0, 2_000, null));
  });

  it("keeps the switch when a course could not be turned round, to turn it back (#491)", async () => {
    renderPicker(true);
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByTestId("map")).toBeTruthy();
    mocked.trainingCourse.mockRejectedValueOnce(commandError("course.noTrack", "This has no track to ride"));
    fireEvent.click(screen.getByRole("switch", { name: "In the opposite direction" }));
    // Said, not drawn, and nothing for Start to ride; the switch is there, on.
    expect((await screen.findByRole("alert")).textContent).toBe("This has no track to ride");
    expect(screen.queryByTestId("map")).toBeNull();
    expect(screen.queryByText(/^You ride/)).toBeNull();
    expect(useSimCourseStore.getState().chosen).toBeNull();
    const turn = screen.getByRole("switch", { name: "In the opposite direction" });
    expect(turn.getAttribute("aria-checked")).toBe("true");
    // Turned back: the course as it was recorded, known already.
    fireEvent.click(turn);
    expect((await screen.findByTestId("map")).dataset.from).toBe("100");
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(useSimCourseStore.getState().chosen).toMatchObject({ reversed: false }));
  });

  it("keeps the stretch moved where it is on the ground when a course that could not be turned round is turned back (#503)", async () => {
    renderPicker(true);
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByTestId("map")).toBeTruthy();
    fireEvent.change(screen.getAllByRole("slider")[0], { target: { value: "300" } });
    await waitFor(() => expect(screen.getByTestId("map").textContent).toBe("300-2000"));
    mocked.trainingCourse.mockRejectedValueOnce(commandError("course.noTrack", "This has no track to ride"));
    fireEvent.click(screen.getByRole("switch", { name: "In the opposite direction" }));
    expect((await screen.findByRole("alert")).textContent).toBe("This has no track to ride");
    fireEvent.click(screen.getByRole("switch", { name: "In the opposite direction" }));
    expect((await screen.findByTestId("map")).dataset.from).toBe("100");
    await waitFor(() => expect(useSimCourseStore.getState().chosen).toMatchObject({ reversed: false, start: 300, finish: 2_000 }));
    expect(screen.getByTestId("map").textContent).toBe("300-2000");
  });

  it("leaves the switch under the hand that turned it when the course could not be turned round (#503)", async () => {
    renderPicker(true);
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByTestId("map")).toBeTruthy();
    const turn = screen.getByRole("switch", { name: "In the opposite direction" });
    turn.focus();
    mocked.trainingCourse.mockRejectedValueOnce(commandError("course.noTrack", "This has no track to ride"));
    fireEvent.click(turn);
    await screen.findByRole("alert");
    // The very switch, not another like it: the keyboard's place is on it still.
    expect(screen.getByRole("switch", { name: "In the opposite direction" })).toBe(turn);
    expect(document.activeElement).toBe(turn);
    fireEvent.click(turn);
    await screen.findByTestId("map");
    expect(screen.getByRole("switch", { name: "In the opposite direction" })).toBe(turn);
    expect(document.activeElement).toBe(turn);
  });

  it("draws a turned course known already, and refused anew, with its one switch (#503)", async () => {
    renderPicker(true);
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect(await screen.findByTestId("map")).toBeTruthy();
    const turn = () => screen.getByRole("switch", { name: "In the opposite direction" });
    fireEvent.click(turn());
    await waitFor(() => expect(useSimCourseStore.getState().chosen).toMatchObject({ reversed: true }));
    fireEvent.click(turn());
    await waitFor(() => expect(useSimCourseStore.getState().chosen).toMatchObject({ reversed: false }));
    // Turned again: the course turned is known, and asked anew (staleTime 0 here), and refused.
    mocked.trainingCourse.mockRejectedValueOnce(commandError("course.noTrack", "This has no track to ride"));
    fireEvent.click(turn());
    expect((await screen.findByRole("alert")).textContent).toBe("This has no track to ride");
    expect(screen.getByTestId("map")).toBeTruthy();
    expect(screen.getAllByRole("switch")).toHaveLength(1);
  });

  it("says a refusal in the interface's words", async () => {
    mocked.trainingCourse.mockRejectedValue(commandError("course.noTrack", "This has no track to ride"));
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Col du Galibier/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("This has no track to ride");
    expect(screen.queryByText("Loading the route…")).toBeNull();
    // A course that never came has no direction to turn back from.
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("shows the date for an untitled ride", async () => {
    mocked.trainingCourseCandidates.mockResolvedValue([{ ...galibier, title: null, location_name: null, distance_m: null, elev_gain_m: null }]);
    renderPicker();
    const list = await screen.findByRole("list", { name: "Rides with a GPS track" });
    expect(within(list).getAllByText(/2026/).length).toBe(2);
  });
});

describe("CoursePicker opened from an activity's page (#487)", () => {
  it("opens on the course asked for, with no list, and takes it once: opened again it starts from the list", async () => {
    useSimCourseStore.setState({ asked: { kind: "activity", id: "r7" } });
    const first = renderPicker(true);
    await screen.findByText("Col du Galibier");
    expect(mocked.trainingCourse).toHaveBeenCalledWith({ kind: "activity", id: "r7" }, false);
    expect(mocked.trainingCourseCandidates).not.toHaveBeenCalled();
    expect(screen.queryByRole("searchbox")).toBeNull();
    // It is the route Start rides.
    await waitFor(() => expect(useSimCourseStore.getState().chosen?.source).toEqual({ kind: "activity", id: "r7" }));
    expect(useSimCourseStore.getState().asked).toBeNull();
    // Another route may be picked, as after any pick.
    fireEvent.click(screen.getByRole("button", { name: "Another route" }));
    await screen.findByRole("searchbox");
    first.unmount();
    renderPicker(true);
    await screen.findByRole("searchbox");
    expect(mocked.trainingCourse).toHaveBeenCalledTimes(1);
  });

  it("says why the course asked for cannot be ridden, and gives the list back", async () => {
    mocked.trainingCourse.mockRejectedValue(commandError("course.tooShort", "The route is too short to ride"));
    useSimCourseStore.setState({ asked: { kind: "activity", id: "r7" } });
    renderPicker(true);
    expect((await screen.findByRole("alert")).textContent).not.toBe("");
    expect(screen.queryByRole("searchbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Another route" }));
    await screen.findByRole("searchbox");
  });

  it("is not opened on it during a ride: the course asked for is for before one", async () => {
    useSimCourseStore.setState({ asked: { kind: "activity", id: "r7" } });
    renderPicker(false);
    await screen.findByRole("searchbox");
    expect(mocked.trainingCourse).not.toHaveBeenCalled();
  });
});
