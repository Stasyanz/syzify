// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLanguageStore } from "../../lib/i18n";
import type { SimLive, SimTrack, TimeInZone, TrainingLive } from "../../lib/types";
import { useRideViewStore } from "../../stores/rideViewStore";
import { useSimCourseStore } from "../../stores/simCourseStore";

const asked = vi.hoisted(() => ({ track: null as unknown, ftp: 250 as number | null, weight: 70 as number | null, zones: [] as unknown[] | null }));
vi.mock("../../lib/tauri", () => ({
  api: {
    trainingFtp: vi.fn(async () => asked.ftp),
    getRiderProfile: vi.fn(async () => ({ weight_kg: asked.weight })),
    // No zones to give: the answer never comes.
    trainingHrZones: vi.fn(() => (asked.zones == null ? new Promise(() => {}) : Promise.resolve(asked.zones))),
  },
}));
/** The zone lists the panel was given, one a render. */
const seen = vi.hoisted(() => ({ zones: [] as unknown[] }));
vi.mock("./useSimTrack", () => ({ useSimTrack: () => ({ track: asked.track, error: null }) }));
vi.mock("./RideMap", () => ({ RideMap: ({ fill, cadence, effort }: { fill?: boolean; cadence?: number | null; effort?: number | null }) => (
    <div data-testid="ride-map" data-fill={String(fill)} data-cadence={String(cadence)} data-effort={String(effort)} />
  ),
}));
vi.mock("./MainData", () => ({
  MainData: ({ live, sim, ftp, weightKg, hrZones }: { live: TrainingLive; sim: SimLive; ftp: number | null; weightKg: number | null; hrZones: TimeInZone[] }) => {
    seen.zones.push(hrZones);
    return <div data-testid="main-data" data-watts={String(live.watts)} data-at={sim.distance_m} data-ftp={String(ftp)} data-weight={String(weightKg)} data-zones={JSON.stringify(hrZones.map((z) => z.zone_high_boundary))} />;
  },
}));
vi.mock("./PowerPeaks", () => ({
  PowerPeaks: ({ peakW, ftp }: { peakW: (number | null)[]; ftp: number | null }) => <div data-testid="peaks" data-peaks={JSON.stringify(peakW)} data-ftp={String(ftp)} />,
}));
vi.mock("./CourseMap", () => ({
  CourseMap: (props: { points: unknown[]; window: { start: number; finish: number }; rider?: { lat: number; lon: number }; simulated: boolean; fill?: boolean; mini?: boolean }) => (
    <div data-testid="mini-map" data-props={JSON.stringify({ ...props, points: props.points.length })} />
  ),
}));

import { RideFullscreen } from "./RideFullscreen";

const sim: SimLive = {
  course_id: 1,
  state: "riding",
  distance_m: 300,
  distance_left_m: 700,
  speed_kmh: 18,
  lat: 45,
  lon: 7,
  elevation_m: 130,
  grade_pct: 5.2,
  trainer_grade_pct: 2.6,
  difficulty: 50,
  gears: { gear: 16, count: 24, ratio: 2.8 },
};
const live = (over: Partial<TrainingLive> = {}) =>
  ({ phase: "riding", ride_s: 65, watts: 210, avg_watts: 190, peak_w: [300, 220, null, null, null], cadence_rpm: 88, heart_rate: 140, distance_m: 300, sim, links: [], devices: [], warnings: [], ...over }) as TrainingLive;
const course = (simulated = false) => ({ preview: { name: null, total_m: 1_000, has_elevation: true, simulated, points: [{ distance_m: 0, lat: 45, lon: 7, elevation_m: 100, grade_pct: 0 }] }, start: 100, finish: 900 });

/** With the queries the screen asks: the rider's FTP and weight. */
const show = (ui: ReactElement) => {
  const client = new QueryClient();
  return render(ui, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
};

beforeEach(() => {
  act(() => useLanguageStore.getState().setPref("en"));
  useRideViewStore.setState({ fullscreen: true, view3d: true, refusal: null });
  useSimCourseStore.setState({ course: course() });
  Object.assign(asked, { track: null, ftp: 250, weight: 70, zones: [] });
  seen.zones.length = 0;
});
afterEach(() => {
  cleanup();
});

describe("RideFullscreen (#408)", () => {
  it("shows the map edge to edge, and over it the best power, the ride's numbers and a small map of where the rider is (#551)", async () => {
    const { rerender } = show(<RideFullscreen live={live()} />);
    const map = screen.getByTestId("ride-map");
    expect(map.dataset.fill).toBe("true");
    // The world's rider pedals at the rider's cadence.
    expect(map.dataset.cadence).toBe("88");
    // And sprints by their power as a share of the FTP: not known until the FTP has come.
    expect(map.dataset.effort).toBe("null");
    // Until the FTP and the weight have come, without them.
    expect(screen.getByTestId("main-data").dataset).toMatchObject({ watts: "210", at: "300", ftp: "null", weight: "null", zones: "[]" });
    await vi.waitFor(() => expect(screen.getByTestId("main-data").dataset).toMatchObject({ ftp: "250", weight: "70" }));
    expect(screen.getByTestId("peaks").dataset).toMatchObject({ peaks: "[300,220,null,null,null]", ftp: "250" });
    expect(map.dataset.effort).toBe("0.84");
    // Laid over the map, they leave the map's buttons to be clicked; the map is under them all.
    const over = screen.getByTestId("main-data").closest(".pointer-events-none")!;
    expect(over.contains(screen.getByTestId("peaks"))).toBe(true);
    expect(over.contains(screen.getByTestId("mini-map"))).toBe(true);
    expect(over.contains(map)).toBe(false);
    expect(map.compareDocumentPosition(over) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The best power, the numbers, the small map: left to right.
    expect(Array.from(over.querySelectorAll("[data-testid]"), (el) => (el as HTMLElement).dataset.testid)).toEqual(["peaks", "main-data", "mini-map"]);
    // The small map before the ride's track has come: the picker's sample and the ride's stretch of it.
    const mini = () => JSON.parse(screen.getByTestId("mini-map").dataset.props!);
    expect(mini()).toMatchObject({ points: 1, window: { start: 100, finish: 900 }, rider: { lat: 45, lon: 7 }, simulated: false, fill: true, mini: true });
    // It is to glance at: no press is its own, the line's and the rider's mark's neither.
    const box = screen.getByTestId("mini-map").parentElement!;
    expect(box.className).toContain("pointer-events-none");
    expect(box.className).toContain("[&_.leaflet-interactive]:pointer-events-none!");
    // As high as the blocks beside it.
    expect(box.className).toContain("h-56 w-56");
    // With the track: every bend of it, from 0 at the stretch's start.
    asked.track = { points: [{}, {}, {}], total_m: 800 } as unknown as SimTrack;
    rerender(<RideFullscreen live={live({ sim: { ...sim, lat: 45.1 } })} />);
    expect(mini()).toMatchObject({ points: 3, window: { start: 0, finish: 800 }, rider: { lat: 45.1, lon: 7 } });
  });

  it("has no small map where the picture is that map itself: the flat view, a virtual world's course; and nothing of the route with none", async () => {
    useRideViewStore.setState({ view3d: false });
    show(<RideFullscreen live={live()} />);
    expect(screen.queryByTestId("mini-map")).toBeNull();
    expect(screen.getByTestId("main-data")).toBeTruthy();
    // 3D asked for a course that has no terrain: the flat map is drawn, whatever the view.
    act(() => useRideViewStore.setState({ view3d: true }));
    expect(screen.getByTestId("mini-map")).toBeTruthy();
    act(() => useSimCourseStore.setState({ course: course(true) }));
    expect(screen.queryByTestId("mini-map")).toBeNull();
    // A rider with no weight set, no FTP.
    Object.assign(asked, { ftp: null, weight: null });
    cleanup();
    show(<RideFullscreen live={live()} />);
    await act(async () => {});
    expect(screen.getByTestId("main-data").dataset).toMatchObject({ ftp: "null", weight: "null" });
    cleanup();
    // The route over (a free ride): the best power alone.
    const free = show(<RideFullscreen live={live({ sim: null })} />);
    expect(screen.queryByTestId("ride-map")).toBeNull();
    expect(screen.queryByTestId("main-data")).toBeNull();
    expect(screen.queryByTestId("mini-map")).toBeNull();
    expect(screen.getByTestId("peaks")).toBeTruthy();
    free.unmount();
    // No course kept (the app started into a ride): no map to draw.
    useSimCourseStore.setState({ course: null });
    show(<RideFullscreen live={live()} />);
    expect(screen.queryByTestId("ride-map")).toBeNull();
    expect(screen.queryByTestId("mini-map")).toBeNull();
    expect(screen.getByTestId("main-data")).toBeTruthy();
  });

  it("leaves by Esc, not by another key; and has no button for it, Esc being what every full screen leaves by (#551)", () => {
    show(<RideFullscreen live={live()} />);
    const view = () => useRideViewStore.getState();
    fireEvent.keyDown(window, { key: "a" });
    expect(view().fullscreen).toBe(true);
    expect(screen.queryByRole("button")).toBeNull();
    // An Esc that something took (the view's settings close by it) is not the screen's.
    const taken = createEvent.keyDown(window, { key: "Escape" });
    taken.preventDefault();
    fireEvent(window, taken);
    expect(view().fullscreen).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(view().fullscreen).toBe(false);
  });

  it("says when a plugin's device is in trouble, and nothing of one that works", () => {
    const remote = { plugin_id: "com.remote", plugin_name: "Remote", status: "ready" as const, problem: null, label: "Gear 5", plugin_error: false, battery_pct: 80, not_shifting: false };
    const { rerender } = show(<RideFullscreen live={live({ devices: [remote] })} />);
    expect(screen.queryByRole("status")).toBeNull();
    rerender(
      <RideFullscreen
        live={live({
          devices: [
            { ...remote, status: "stopped", problem: "link_gone" },
            { ...remote, plugin_id: "b", plugin_name: "Fan", plugin_error: true, label: "Wrong firmware" },
            { ...remote, plugin_id: "c", plugin_name: "Clicker", not_shifting: true },
            { ...remote, plugin_id: "d", plugin_name: "Fine" },
          ],
        })}
      />,
    );
    const said = Array.from(screen.getByRole("status").querySelectorAll("p"), (p) => p.textContent);
    expect(said).toHaveLength(3);
    expect(said[0]).toMatch(/^Remote: ./);
    expect(said.slice(1)).toEqual(["Fan: Wrong firmware", "Clicker: Turn the virtual gears on to shift with it"]);
  });

  it("gives the panel the HR zones the saved ride will be read by, and one empty list until they come", async () => {
    asked.zones = [100, 120, null].map((top, zone_index) => ({ id: null, activity_id: "", zone_type: "hr", zone_index, time_s: 0, zone_high_boundary: top }));
    show(<RideFullscreen live={live()} />);
    expect(screen.getByTestId("main-data").dataset.zones).toBe("[]");
    await vi.waitFor(() => expect(screen.getByTestId("main-data").dataset.zones).toBe("[100,120,null]"));
    cleanup();
    // Not come yet: the same empty list at every report of the ride, so the panel works its ranges out once.
    asked.zones = null;
    seen.zones.length = 0;
    const waiting = show(<RideFullscreen live={live()} />);
    await act(async () => {});
    waiting.rerender(<RideFullscreen live={live({ watts: 220 })} />);
    waiting.rerender(<RideFullscreen live={live({ watts: 230 })} />);
    expect(screen.getByTestId("main-data").dataset).toMatchObject({ watts: "230", zones: "[]" });
    expect(seen.zones.length).toBeGreaterThanOrEqual(3);
    expect(new Set(seen.zones).size).toBe(1);
  });

  it("says for half a minute only that a plugin's device is looked for, and again when it is lost again; a real trouble stays said", () => {
    vi.useFakeTimers();
    const remote = { plugin_id: "a", plugin_name: "Remote", status: "searching" as const, problem: null, label: null, plugin_error: false, battery_pct: null, not_shifting: false };
    const fan = { ...remote, plugin_id: "b", plugin_name: "Fan", status: "stopped" as const, problem: "link_gone" as const };
    const lines = () => Array.from(screen.queryByRole("status")?.querySelectorAll("p") ?? [], (p) => p.textContent);
    const { rerender } = show(<RideFullscreen live={live({ devices: [remote, fan] })} />);
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toBe("Remote: Searching…");
    act(() => void vi.advanceTimersByTime(29_000));
    // Each report of the ride is a new object: the count goes on.
    rerender(<RideFullscreen live={live({ devices: [{ ...remote }, fan] })} />);
    expect(lines()).toHaveLength(2);
    act(() => void vi.advanceTimersByTime(1_000));
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/^Fan: ./);
    // Another one lost: said for its own half minute, the first one still not.
    const clicker = { ...remote, plugin_id: "c", plugin_name: "Clicker" };
    rerender(<RideFullscreen live={live({ devices: [remote, fan, clicker] })} />);
    expect(lines().map((l) => l?.split(":")[0])).toEqual(["Fan", "Clicker"]);
    act(() => void vi.advanceTimersByTime(30_000));
    expect(lines().map((l) => l?.split(":")[0])).toEqual(["Fan"]);
    // Found, and lost again: said again.
    rerender(<RideFullscreen live={live({ devices: [{ ...remote, status: "ready" }, fan, clicker] })} />);
    expect(lines().map((l) => l?.split(":")[0])).toEqual(["Fan"]);
    rerender(<RideFullscreen live={live({ devices: [remote, fan, clicker] })} />);
    expect(lines().map((l) => l?.split(":")[0])).toEqual(["Remote", "Fan"]);
    // None looked for any more: nothing counts.
    rerender(<RideFullscreen live={live({ devices: [fan] })} />);
    act(() => void vi.advanceTimersByTime(60_000));
    expect(lines().map((l) => l?.split(":")[0])).toEqual(["Fan"]);
    vi.useRealTimers();
  });

  it("gives each looked-for device its own half minute: one that drops and comes back all the time does not keep another said", () => {
    vi.useFakeTimers();
    const remote = { plugin_id: "a", plugin_name: "Remote", status: "searching" as const, problem: null, label: null, plugin_error: false, battery_pct: null, not_shifting: false };
    const clicker = { ...remote, plugin_id: "c", plugin_name: "Clicker" };
    const names = () => Array.from(screen.queryByRole("status")?.querySelectorAll("p") ?? [], (p) => p.textContent!.split(":")[0]);
    // The remote is off for the whole ride; the clicker is lost for 20 s and back for 5, again and again.
    const { rerender } = show(<RideFullscreen live={live({ devices: [remote, clicker] })} />);
    for (let round = 0; round < 6; round++) {
      rerender(<RideFullscreen live={live({ devices: [remote, clicker] })} />);
      act(() => void vi.advanceTimersByTime(20_000));
      // Never lost for half a minute at a time, the clicker is said each time; the remote for its first 30 s only.
      expect(names(), String(round)).toEqual(round === 0 ? ["Remote", "Clicker"] : ["Clicker"]);
      rerender(<RideFullscreen live={live({ devices: [remote, { ...clicker, status: "ready" }] })} />);
      act(() => void vi.advanceTimersByTime(5_000));
      expect(names(), String(round)).toEqual(round === 0 ? ["Remote"] : []);
    }
    cleanup();
    // Lost 25 s apart: each is said for its own 30 s, not the first one for 55.
    const later = show(<RideFullscreen live={live({ devices: [remote] })} />);
    act(() => void vi.advanceTimersByTime(25_000));
    later.rerender(<RideFullscreen live={live({ devices: [remote, clicker] })} />);
    act(() => void vi.advanceTimersByTime(4_999));
    expect(names()).toEqual(["Remote", "Clicker"]);
    act(() => void vi.advanceTimersByTime(1));
    expect(names()).toEqual(["Clicker"]);
    act(() => void vi.advanceTimersByTime(24_999));
    expect(names()).toEqual(["Clicker"]);
    act(() => void vi.advanceTimersByTime(1));
    expect(names()).toEqual([]);
    vi.useRealTimers();
  });

  it("says what two plugins of one name say once, and no longer than it is so", () => {
    const remote = { plugin_id: "a", plugin_name: "Remote", status: "ready" as const, problem: null, label: null, plugin_error: false, battery_pct: 80, not_shifting: true };
    const both = [remote, { ...remote, plugin_id: "b" }];
    const strap = { role: "strap" as const, state: "lost" as const, name: null, problem: null, detail: null };
    const lines = () => Array.from(screen.queryByRole("status")?.querySelectorAll("p") ?? [], (p) => p.textContent);
    const { rerender } = show(<RideFullscreen live={live({ devices: both })} />);
    expect(lines()).toEqual(["Remote: Turn the virtual gears on to shift with it"]);
    rerender(<RideFullscreen live={live({ devices: both, links: [strap] })} />);
    expect(lines()).toHaveLength(2);
    rerender(<RideFullscreen live={live({ links: [strap] })} />);
    expect(lines()).toEqual(["Heart rate strap: reconnecting…"]);
    rerender(<RideFullscreen live={live()} />);
    expect(lines()).toEqual([]);
  });

  it("says what the covered panel says: the trainer, the links, the journal, a refused shift", () => {
    const { rerender } = show(<RideFullscreen live={live()} />);
    expect(screen.queryByRole("status")).toBeNull();
    useRideViewStore.setState({ refusal: "The trainer refused the gear" });
    rerender(
      <RideFullscreen
        live={live({
          phase: "paused",
          warnings: ["disk full"],
          links: [
            { role: "trainer", state: "lost", name: null, problem: null, detail: null },
            { role: "pedals", state: "connected", name: null, problem: null, detail: null },
            { role: "strap", state: "failed", name: null, problem: "radio_off", detail: null },
          ],
          sim: { ...sim, state: "waiting", gears: { gear: null, count: 24, ratio: null } },
        })}
      />,
    );
    const status = screen.getByRole("status");
    // The pause is a sign, named for a screen reader.
    expect(status.firstElementChild?.querySelector("svg")).toBeTruthy();
    expect(status.firstElementChild?.textContent).toBe("Paused");
    const said = Array.from(status.querySelectorAll("p"), (p) => p.textContent);
    expect(said).toHaveLength(6);
    expect(said[0]).toBe("Sending the grade to the trainer…");
    expect(said[2]).toBe("Trainer: reconnecting…");
    expect(said[3]).toMatch(/^Heart rate strap: /);
    expect(said[4]).toContain("disk full");
    expect(said[5]).toBe("The trainer refused the gear");
    // A pause with nothing else to say is the sign alone.
    useRideViewStore.setState({ refusal: null });
    rerender(<RideFullscreen live={live({ phase: "paused" })} />);
    expect(screen.getByRole("status").textContent).toBe("Paused");
    // A satellite key that stopped working (#418), and one refused for now.
    act(() => useRideViewStore.setState({ satelliteRefusal: { code: 499, message: "" } }));
    expect(screen.getByRole("status").textContent).toContain("Esri no longer takes the satellite key");
    act(() => useRideViewStore.setState({ satelliteRefusal: { code: 403, message: "Over the limit" } }));
    expect(screen.getByRole("status").textContent).toContain("Esri refused the satellite imagery (403, Over the limit).");
    act(() => useRideViewStore.setState({ satelliteRefusal: { code: 429, message: "" } }));
    expect(screen.getByRole("status").textContent).toContain("(429)");
    act(() => useRideViewStore.setState({ satelliteRefusal: null }));
    // The finish says the pause itself.
    useRideViewStore.setState({ refusal: null });
    rerender(<RideFullscreen live={live({ phase: "paused", sim: { ...sim, state: "finished" } })} />);
    expect(screen.getByRole("status").textContent).toBe("Finish! The ride is paused: save it, or ride on.");
  });
});
