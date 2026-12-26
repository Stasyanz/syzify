// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SimLive } from "../../lib/types";
import { useLanguageStore } from "../../lib/i18n";
import { useRideViewStore } from "../../stores/rideViewStore";

vi.mock("../../lib/tauri", () => ({ api: { trainingSimTrack: vi.fn().mockResolvedValue(null), satelliteKeyKnown: vi.fn().mockResolvedValue(false), getSetting: vi.fn().mockResolvedValue("false"), setSetting: vi.fn().mockResolvedValue(undefined) } }));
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
  useRideViewStore.setState({ world: false });
});

const course = { preview: { name: null, total_m: 1_000, has_elevation: true, simulated: false, points: [] }, start: 200, finish: 1_000 };
const show = (fill = false) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RideMap sim={{ course_id: 1, distance_m: 50, speed_kmh: 20, lat: 45, lon: 7 } as SimLive} course={course} fill={fill} />
    </QueryClientProvider>,
  );
/** The world, as M and the view's button bring it (the panel's own tests have those). */
const openWorld = () => act(() => useRideViewStore.setState({ world: true }));
const press = (key: string, init: KeyboardEventInit = {}) => act(() => void fireEvent.keyDown(window, { key, ...init }));

it("shows the generated world in place of the 3D map once it is chosen, in any build (#551)", async () => {
  vi.stubEnv("DEV", false);
  useRideViewStore.setState({ view3d: true });
  show();
  expect(await screen.findByTestId("course-3d")).toBeTruthy();
  // W was the spike's switch: no key of the map's own opens the world.
  openWorld();
  expect(screen.queryByTestId("world")).toBeNull();
  openWorld();
  const world = await screen.findByTestId("world");
  // The rider's place on the course, as the 3D map is given it.
  expect(world.dataset.at).toBe("250");
  expect(world.dataset.fill).toBe("false");
  expect(screen.queryByTestId("course-3d")).toBeNull();
  act(() => useRideViewStore.setState({ world: false }));
  expect(await screen.findByTestId("course-3d")).toBeTruthy();
  vi.unstubAllEnvs();
});

it("keeps the choice for the full screen's own map", async () => {
  useRideViewStore.setState({ view3d: true });
  const panel = show();
  openWorld();
  await screen.findByTestId("world");
  panel.unmount();
  show(true);
  expect((await screen.findByTestId("world")).dataset.fill).toBe("true");
});

it("is the flat map while the flat map is chosen, and falls back to it when the world cannot be drawn", async () => {
  useRideViewStore.setState({ view3d: false, world: true });
  const flat = show();
  expect(await screen.findByTestId("map")).toBeTruthy();
  expect(screen.queryByTestId("world")).toBeNull();
  flat.unmount();
  useRideViewStore.setState({ view3d: true });
  show();
  fireEvent.click(await screen.findByTestId("world"));
  expect(await screen.findByTestId("map")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("no WebGL");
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
  openWorld();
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
  openWorld();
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
  useRideViewStore.setState({ world: true });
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
  openWorld();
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
  openWorld();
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
  openWorld();
  expect((await screen.findByTestId("world")).dataset.weather).toBe("snow");
  view.unmount();
  localStorage.setItem("syzify.world.weather", "hail");
  show();
  expect((await screen.findByTestId("world")).dataset.weather).toBe("clear");
});

it("opens the world in the season picked before, and in the date's when what was kept is no season", async () => {
  useRideViewStore.setState({ view3d: true });
  useRideViewStore.setState({ world: true });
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
  openWorld();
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
  openWorld();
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
  openWorld();
  await screen.findByTestId("world");
  press("i");
  expect(screen.getByRole("status").textContent).toBe("Стиль: киберпанк. Клавиша I меняет его.");
  press("i");
  expect(screen.getByRole("status").textContent).toBe("Стиль: мультяшный. Клавиша I меняет его.");
  press("i");
  expect(screen.getByRole("status").textContent).toBe("Стиль: природный. Клавиша I меняет его.");
});


it("each pick is a setting of the view's bar, named by what it is now, its choices by their names; and the camera's place (#551)", async () => {
  useRideViewStore.setState({ view3d: true, world: true });
  const view = show();
  const world = await screen.findByTestId("world");
  const names = () => screen.getAllByRole("button").filter((b) => b !== world).map((b) => b.getAttribute("aria-label"));
  // In the route panel the panel's own button goes round the views: the bar has none.
  expect(names()).toEqual([
    "Previous setting",
    "Season: as the date has it. Y changes it.",
    "Time of day: as it is now. T changes it.",
    "Weather: clear. U changes it.",
    "Style: natural. I changes it.",
    "Camera: far. Z takes it near or far.",
    "Next setting",
  ]);
  const choices = (of: RegExp) => within(screen.getByRole("list", { name: of })).getAllByRole("button");
  fireEvent.click(screen.getByRole("button", { name: /^Weather/ }));
  expect(choices(/^Weather/).map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([
    ["clear", "true"],
    ["cloudy", "false"],
    ["fog", "false"],
    ["rain", "false"],
    ["snow", "false"],
  ]);
  // The one named, not the next one.
  fireEvent.click(choices(/^Weather/)[3]);
  expect(screen.getByTestId("world").dataset.weather).toBe("rain");
  expect(localStorage.getItem("syzify.world.weather")).toBe("rain");
  expect(screen.getByRole("button", { name: "Weather: rain. U changes it." }).getAttribute("aria-expanded")).toBe("true");
  expect(choices(/^Weather/)[3].getAttribute("aria-pressed")).toBe("true");
  // Its key goes on from there.
  press("u");
  expect(screen.getByTestId("world").dataset.weather).toBe("snow");
  expect(screen.getByRole("status").textContent).toBe("Weather: snow. U changes it.");
  // The others the same way.
  fireEvent.click(screen.getByRole("button", { name: /^Season/ }));
  fireEvent.click(within(screen.getByRole("list", { name: /^Season/ })).getByRole("button", { name: "winter" }));
  expect(screen.getByTestId("world").dataset.season).toBe("winter");
  fireEvent.click(screen.getByRole("button", { name: /^Time of day/ }));
  fireEvent.click(within(screen.getByRole("list", { name: /^Time of day/ })).getByRole("button", { name: "night" }));
  expect(screen.getByTestId("world").dataset.daytime).toBe("night");
  fireEvent.click(screen.getByRole("button", { name: /^Style/ }));
  fireEvent.click(within(screen.getByRole("list", { name: /^Style/ })).getByRole("button", { name: "cyberpunk" }));
  expect(screen.getByTestId("world").dataset.look).toBe("cyberpunk");
  // The camera: three places between its ends, the nearest to where it is marked.
  fireEvent.click(screen.getByRole("button", { name: /^Camera/ }));
  expect(choices(/^Camera/).map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([
    ["far", "true"],
    ["halfway", "false"],
    ["near", "false"],
  ]);
  fireEvent.click(choices(/^Camera/)[2]);
  expect(localStorage.getItem("syzify.world.camera")).toBe("1.000");
  // Wherever the wheel left it, the place nearest to that: read as the picture is drawn anew.
  for (const [kept, place] of [["1.000", "near"], ["0.6", "halfway"], ["0.2", "far"]]) {
    localStorage.setItem("syzify.world.camera", kept);
    view.unmount();
    show();
    expect(await screen.findByRole("button", { name: `Camera: ${place}. Z takes it near or far.` }), kept).toBeTruthy();
  }
});

it("full screen, the bar has the switch to the next view, named by where it goes; none for a virtual world's course (#551)", async () => {
  useRideViewStore.setState({ view3d: false, world: false });
  const view = show(true);
  await screen.findByTestId("map");
  // The flat map has no settings: the switch alone.
  expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["3D"]);
  fireEvent.click(screen.getByRole("button", { name: "3D" }));
  await screen.findByTestId("course-3d");
  fireEvent.click(screen.getByRole("button", { name: "World" }));
  const world = await screen.findByTestId("world");
  expect(within(screen.getByRole("group", { name: "View settings" })).getAllByRole("button")[0].textContent).toBe("2D");
  // Clear of the map's credits under it, full screen.
  expect(screen.getByRole("group", { name: "View settings" }).parentElement!.className).toContain("bottom-10");
  // The world keeps its bar in its own layer: what opens over the map is over the bar too.
  expect(world.closest(".isolate")).toBe(screen.getByRole("group", { name: "View settings" }).closest(".isolate"));
  fireEvent.click(screen.getByRole("button", { name: "2D" }));
  await screen.findByTestId("map");
  expect(useRideViewStore.getState()).toMatchObject({ view3d: false, world: false });
  // In the route panel the bar of the flat map and of the 3D one is nothing: the panel has the switch.
  view.unmount();
  const panel = show();
  await screen.findByTestId("map");
  expect(screen.queryByRole("group", { name: "View settings" })).toBeNull();
  panel.unmount();
  // A virtual world's course is the flat map always: nowhere to go.
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RideMap sim={{ course_id: 1, distance_m: 50, speed_kmh: 20, lat: 45, lon: 7 } as SimLive} course={{ ...course, preview: { ...course.preview, simulated: true } }} fill />
    </QueryClientProvider>,
  );
  await screen.findByTestId("map");
  expect(screen.queryByRole("group", { name: "View settings" })).toBeNull();
});

it("does not ask again while the answer given is being read back: a busy database takes its time (#551)", async () => {
  const { api } = await import("../../lib/tauri");
  let release: (answer: string) => void = () => {};
  let reads = 0;
  vi.mocked(api.getSetting).mockImplementation(() => {
    reads += 1;
    return reads === 1 ? Promise.resolve(null) : new Promise<string>((resolve) => (release = resolve));
  });
  useRideViewStore.setState({ view3d: true, world: true });
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Fetch them" }));
  // The answer is kept, and the read of it is under way.
  await vi.waitFor(() => expect(reads).toBe(2));
  await act(async () => {});
  expect(screen.queryByRole("group", { name: "Real places in the 3D world" })).toBeNull();
  await act(async () => release("true"));
  expect(screen.queryByRole("group", { name: "Real places in the 3D world" })).toBeNull();
  vi.mocked(api.getSetting).mockResolvedValue("false");
});

it("asks once, the first time the world is opened, whether to fetch the places, and builds the world by the answer (#551)", async () => {
  const { api } = await import("../../lib/tauri");
  let stored: string | null = null;
  vi.mocked(api.getSetting).mockImplementation(async () => stored);
  vi.mocked(api.setSetting).mockImplementation(async (_key, value) => {
    stored = value;
  });
  useRideViewStore.setState({ view3d: true, world: true });
  const first = show();
  // The world is drawn meanwhile, from the terrain alone.
  const bare = await screen.findByTestId("world");
  const ask = await screen.findByRole("group", { name: "Real places in the 3D world" });
  expect(ask.textContent).toContain("tiles.openfreemap.org");
  fireEvent.click(screen.getByRole("button", { name: "Fetch them" }));
  await vi.waitFor(() => expect(screen.queryByRole("group", { name: "Real places in the 3D world" })).toBeNull());
  expect(api.setSetting).toHaveBeenCalledWith("world.places_enabled", "true");
  // Another world, built with the places.
  await vi.waitFor(() => expect(screen.getByTestId("world")).not.toBe(bare));
  first.unmount();
  // Answered: not asked again.
  show();
  await screen.findByTestId("world");
  expect(screen.queryByRole("group", { name: "Real places in the 3D world" })).toBeNull();
  // A no is an answer too.
  first.unmount();
  cleanup();
  stored = null;
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Terrain only" }));
  await vi.waitFor(() => expect(api.setSetting).toHaveBeenLastCalledWith("world.places_enabled", "false"));
  await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Terrain only" })).toBeNull());
  vi.mocked(api.getSetting).mockResolvedValue("false");
});

it("draws the world from the terrain alone when the setting cannot be read or kept, and says so", async () => {
  const { api } = await import("../../lib/tauri");
  vi.mocked(api.getSetting).mockRejectedValue(new Error("the vault is locked"));
  useRideViewStore.setState({ view3d: true, world: true });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RideMap sim={{ course_id: 1, distance_m: 50, speed_kmh: 20, lat: 45, lon: 7 } as SimLive} course={course} />
    </QueryClientProvider>,
  );
  expect(await screen.findByTestId("world")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe("the vault is locked");
  expect(screen.queryByRole("button", { name: "Fetch them" })).toBeNull();
  vi.mocked(api.getSetting).mockResolvedValue("false");
});
