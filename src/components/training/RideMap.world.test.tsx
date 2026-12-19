// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SimLive } from "../../lib/types";
import { useLanguageStore } from "../../lib/i18n";
import { useRideViewStore } from "../../stores/rideViewStore";

vi.mock("../../lib/tauri", () => ({ api: { trainingSimTrack: vi.fn().mockResolvedValue(null), satelliteKeyKnown: vi.fn().mockResolvedValue(false) } }));
vi.mock("./CourseMap", () => ({ CourseMap: () => <div data-testid="map" /> }));
vi.mock("./Course3D", () => ({ default: () => <div data-testid="course-3d" /> }));
vi.mock("./world/World3D", () => ({
  default: ({ rider, fill, onFail, daytime, season, weather, look }: { rider: { distance_m: number }; fill?: boolean; onFail: (why: string) => void; daytime?: string; season?: string; weather?: string; look?: string }) => (
    <button data-testid="world" data-at={rider.distance_m} data-fill={String(fill)} data-daytime={daytime} data-season={season} data-weather={weather} data-look={look} onClick={() => onFail("no WebGL")} />
  ),
}));

import { RideMap } from "./RideMap";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  useLanguageStore.setState({ language: "en" });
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

it("T picks the world's time of day, round and round, names the pick for a moment and keeps it (#438)", async () => {
  useRideViewStore.setState({ view3d: true });
  show();
  // Without the world T is nobody's key.
  press("t");
  expect(localStorage.getItem("syzify.world.daytime")).toBeNull();
  press("w");
  const daytime = async () => (await screen.findByTestId("world")).dataset.daytime;
  // The real time unless picked, and nothing said of it.
  expect(await daytime()).toBe("now");
  expect(screen.queryByRole("status")).toBeNull();
  vi.useFakeTimers();
  // A held key, or one with Cmd, is not the pick.
  press("t", { repeat: true });
  press("t", { metaKey: true });
  expect(screen.getByTestId("world").dataset.daytime).toBe("now");
  // The key is taken: nothing else in the window answers it.
  let passed = true;
  act(() => void (passed = fireEvent.keyDown(window, { key: "t" })));
  expect(passed).toBe(false);
  expect(screen.getByTestId("world").dataset.daytime).toBe("morning");
  expect(screen.getByRole("status").textContent).toBe("Time of day: morning. T changes it.");
  expect(localStorage.getItem("syzify.world.daytime")).toBe("morning");
  // Named for three seconds, counted from the last pick.
  act(() => void vi.advanceTimersByTime(2000));
  press("T");
  expect(screen.getByRole("status").textContent).toBe("Time of day: noon. T changes it.");
  act(() => void vi.advanceTimersByTime(2999));
  expect(screen.queryByRole("status")).not.toBeNull();
  act(() => void vi.advanceTimersByTime(1));
  expect(screen.queryByRole("status")).toBeNull();
  const seen: (string | undefined)[] = [];
  for (let i = 0; i < 3; i++) {
    press("t");
    seen.push(screen.getByTestId("world").dataset.daytime);
  }
  expect(seen).toEqual(["sunset", "night", "now"]);
  expect(screen.getByRole("status").textContent).toBe("Time of day: as it is now. T changes it.");
  expect(localStorage.getItem("syzify.world.daytime")).toBe("now");
});

it("opens the world at the time of day picked before, and at the real time when what was kept is no time of day", async () => {
  useRideViewStore.setState({ view3d: true });
  localStorage.setItem("syzify.spike.world", "1");
  localStorage.setItem("syzify.world.daytime", "sunset");
  const first = show();
  expect((await screen.findByTestId("world")).dataset.daytime).toBe("sunset");
  expect(screen.queryByRole("status")).toBeNull();
  first.unmount();
  localStorage.setItem("syzify.world.daytime", "dusk");
  show();
  expect((await screen.findByTestId("world")).dataset.daytime).toBe("now");
});

it("Y picks the world's season, round and round, names the pick and keeps it; the name is of the pick made last (#438)", async () => {
  useRideViewStore.setState({ view3d: true });
  show();
  press("y");
  expect(localStorage.getItem("syzify.world.season")).toBeNull();
  press("w");
  const world = await screen.findByTestId("world");
  // The season of the date unless picked.
  expect(world.dataset.season).toBe("now");
  vi.useFakeTimers();
  press("y", { repeat: true });
  press("y", { ctrlKey: true });
  expect(screen.getByTestId("world").dataset.season).toBe("now");
  const seen: (string | undefined)[] = [];
  for (let i = 0; i < 5; i++) {
    press(i % 2 ? "Y" : "y");
    seen.push(screen.getByTestId("world").dataset.season);
  }
  expect(seen).toEqual(["spring", "summer", "autumn", "winter", "now"]);
  expect(screen.getByRole("status").textContent).toBe("Season: as the date has it. Y changes it.");
  expect(localStorage.getItem("syzify.world.season")).toBe("now");
  press("y");
  expect(screen.getByRole("status").textContent).toBe("Season: spring. Y changes it.");
  expect(localStorage.getItem("syzify.world.season")).toBe("spring");
  // The time of day is not touched by it, and its own pick is the one named after.
  expect(screen.getByTestId("world").dataset.daytime).toBe("now");
  act(() => void vi.advanceTimersByTime(2000));
  press("t");
  expect(screen.getByRole("status").textContent).toBe("Time of day: morning. T changes it.");
  expect(screen.getByTestId("world").dataset.season).toBe("spring");
  act(() => void vi.advanceTimersByTime(2999));
  expect(screen.queryByRole("status")).not.toBeNull();
  act(() => void vi.advanceTimersByTime(1));
  expect(screen.queryByRole("status")).toBeNull();
});

it("U picks the world's weather, round and round, names the pick and keeps it (#439)", async () => {
  useRideViewStore.setState({ view3d: true });
  show();
  press("u");
  expect(localStorage.getItem("syzify.world.weather")).toBeNull();
  press("w");
  // Clear unless picked.
  expect((await screen.findByTestId("world")).dataset.weather).toBe("clear");
  vi.useFakeTimers();
  press("u", { repeat: true });
  press("u", { ctrlKey: true });
  expect(screen.getByTestId("world").dataset.weather).toBe("clear");
  const seen: (string | undefined)[] = [];
  const said: (string | null)[] = [];
  for (let i = 0; i < 5; i++) {
    press(i % 2 ? "U" : "u");
    seen.push(screen.getByTestId("world").dataset.weather);
    said.push(screen.getByRole("status").textContent);
  }
  expect(seen).toEqual(["cloudy", "fog", "rain", "snow", "clear"]);
  expect(said).toEqual(["cloudy", "fog", "rain", "snow", "clear"].map((which) => `Weather: ${which}. U changes it.`));
  expect(localStorage.getItem("syzify.world.weather")).toBe("clear");
  press("u");
  expect(localStorage.getItem("syzify.world.weather")).toBe("cloudy");
  // The time of day and the season are not touched by it, and a season picked after is the one named.
  expect([screen.getByTestId("world").dataset.daytime, screen.getByTestId("world").dataset.season]).toEqual(["now", "now"]);
  press("y");
  expect(screen.getByRole("status").textContent).toBe("Season: spring. Y changes it.");
  expect(screen.getByTestId("world").dataset.weather).toBe("cloudy");
  act(() => void vi.advanceTimersByTime(3000));
  expect(screen.queryByRole("status")).toBeNull();
});

it("opens the world in the weather picked before, and clear when what was kept is no weather (#439)", async () => {
  useRideViewStore.setState({ view3d: true });
  localStorage.setItem("syzify.world.weather", "snow");
  const view = show();
  press("w");
  expect((await screen.findByTestId("world")).dataset.weather).toBe("snow");
  view.unmount();
  localStorage.setItem("syzify.world.weather", "hail");
  show();
  expect((await screen.findByTestId("world")).dataset.weather).toBe("clear");
});

it("opens the world in the season picked before, and in the date's when what was kept is no season", async () => {
  useRideViewStore.setState({ view3d: true });
  localStorage.setItem("syzify.spike.world", "1");
  localStorage.setItem("syzify.world.season", "winter");
  const first = show();
  expect((await screen.findByTestId("world")).dataset.season).toBe("winter");
  first.unmount();
  localStorage.setItem("syzify.world.season", "monsoon");
  show();
  expect((await screen.findByTestId("world")).dataset.season).toBe("now");
});

it("I picks the world's style, round and round, names the pick and keeps it (#440)", async () => {
  useRideViewStore.setState({ view3d: true });
  show();
  press("i");
  expect(localStorage.getItem("syzify.world.style")).toBeNull();
  press("w");
  // The natural one unless picked.
  expect((await screen.findByTestId("world")).dataset.look).toBe("natural");
  vi.useFakeTimers();
  press("i", { repeat: true });
  press("i", { metaKey: true });
  expect(screen.getByTestId("world").dataset.look).toBe("natural");
  const seen: (string | undefined)[] = [];
  const said: (string | null)[] = [];
  for (let i = 0; i < 4; i++) {
    press(i % 2 ? "I" : "i");
    seen.push(screen.getByTestId("world").dataset.look);
    said.push(screen.getByRole("status").textContent);
  }
  expect(seen).toEqual(["cyberpunk", "cartoon", "natural", "cyberpunk"]);
  expect(said).toEqual(["cyberpunk", "cartoon", "natural", "cyberpunk"].map((which) => `Style: ${which}. I changes it.`));
  expect(localStorage.getItem("syzify.world.style")).toBe("cyberpunk");
  // The time of day, the season and the weather are not touched by it: a style's own night is the world's to know.
  const world = screen.getByTestId("world").dataset;
  expect([world.daytime, world.season, world.weather]).toEqual(["now", "now", "clear"]);
  press("u");
  expect(screen.getByRole("status").textContent).toBe("Weather: cloudy. U changes it.");
  expect(screen.getByTestId("world").dataset.look).toBe("cyberpunk");
  act(() => void vi.advanceTimersByTime(3000));
  expect(screen.queryByRole("status")).toBeNull();
});

it("opens the world in the style picked before, and in the natural one when what was kept is no style (#440)", async () => {
  useRideViewStore.setState({ view3d: true });
  localStorage.setItem("syzify.world.style", "cyberpunk");
  const view = show();
  press("w");
  expect((await screen.findByTestId("world")).dataset.look).toBe("cyberpunk");
  view.unmount();
  localStorage.setItem("syzify.world.style", "steampunk");
  show();
  expect((await screen.findByTestId("world")).dataset.look).toBe("natural");
});

it("names the style picked in the rider's language, by its name there and not by what the code calls it (#440)", async () => {
  useLanguageStore.setState({ language: "ru" });
  useRideViewStore.setState({ view3d: true });
  show();
  press("w");
  await screen.findByTestId("world");
  press("i");
  expect(screen.getByRole("status").textContent).toBe("Стиль: киберпанк. Клавиша I меняет его.");
  press("i");
  expect(screen.getByRole("status").textContent).toBe("Стиль: мультяшный. Клавиша I меняет его.");
  press("i");
  expect(screen.getByRole("status").textContent).toBe("Стиль: природный. Клавиша I меняет его.");
});

