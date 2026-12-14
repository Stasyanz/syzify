// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useLanguageStore } from "../../lib/i18n";
import type { SimLive, TrainingLive } from "../../lib/types";
import { useRideViewStore } from "../../stores/rideViewStore";
import { useSimCourseStore } from "../../stores/simCourseStore";

vi.mock("./RideMap", () => ({ RideMap: ({ fill }: { fill?: boolean }) => <div data-testid="ride-map" data-fill={String(fill)} /> }));
vi.mock("./RoadAhead", () => ({ RoadAhead: ({ sim }: { sim: SimLive }) => <div data-testid="road-ahead">{sim.distance_m}</div> }));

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
  ({ phase: "riding", ride_s: 65, watts: 210, cadence_rpm: 88, heart_rate: 140, distance_m: 300, sim, links: [], devices: [], warnings: [], ...over }) as TrainingLive;

beforeEach(() => {
  act(() => useLanguageStore.getState().setPref("en"));
  useRideViewStore.setState({ fullscreen: true, view3d: true, refusal: null });
  useSimCourseStore.setState({ course: { preview: { name: null, total_m: 1_000, has_elevation: true, simulated: false, points: [] }, start: 0, finish: 1_000 } });
});
afterEach(() => {
  cleanup();
});

describe("RideFullscreen (#408)", () => {
  it("shows the map edge to edge with the road's and the rider's numbers over it", () => {
    const { rerender } = render(<RideFullscreen live={live()} />);
    expect(screen.getByTestId("ride-map").dataset.fill).toBe("true");
    for (const text of ["+5.2%", "18.0 km/h", "700 m", "16/24", "210 W", "88 rpm", "140 bpm"]) expect(screen.getByText(text), text).toBeTruthy();
    // The road ahead right under the top row.
    const road = screen.getByTestId("road-ahead");
    expect(road.textContent).toBe("300");
    expect(road.previousElementSibling?.textContent).toContain("+5.2%");
    // Laid over the map, it leaves the map's buttons to be clicked.
    expect(road.closest(".pointer-events-none")).toBeTruthy();
    // No cadence yet, the gears off, the route over.
    rerender(<RideFullscreen live={live({ cadence_rpm: null, sim: { ...sim, gears: null } })} />);
    expect(screen.queryByText("16/24")).toBeNull();
    expect(screen.getAllByText("--").length).toBe(1);
    rerender(<RideFullscreen live={live({ sim: null })} />);
    expect(screen.queryByTestId("ride-map")).toBeNull();
    expect(screen.queryByTestId("road-ahead")).toBeNull();
  });

  it("leaves by Esc or its button, not by another key", () => {
    render(<RideFullscreen live={live()} />);
    const view = () => useRideViewStore.getState();
    fireEvent.keyDown(window, { key: "a" });
    expect(view().fullscreen).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(view().fullscreen).toBe(false);
    view().setFullscreen(true);
    fireEvent.click(screen.getByRole("button", { name: "Exit fullscreen" }));
    expect(view().fullscreen).toBe(false);
  });

  it("says when a plugin's device is in trouble, and nothing of one that works", () => {
    const remote = { plugin_id: "com.remote", plugin_name: "Remote", status: "ready" as const, problem: null, label: "Gear 5", plugin_error: false, battery_pct: 80, not_shifting: false };
    const { rerender } = render(<RideFullscreen live={live({ devices: [remote] })} />);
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

  it("says what two plugins of one name say once, and no longer than it is so", () => {
    const remote = { plugin_id: "a", plugin_name: "Remote", status: "ready" as const, problem: null, label: null, plugin_error: false, battery_pct: 80, not_shifting: true };
    const both = [remote, { ...remote, plugin_id: "b" }];
    const strap = { role: "strap" as const, state: "lost" as const, name: null, problem: null, detail: null };
    const lines = () => Array.from(screen.queryByRole("status")?.querySelectorAll("p") ?? [], (p) => p.textContent);
    const { rerender } = render(<RideFullscreen live={live({ devices: both })} />);
    expect(lines()).toEqual(["Remote: Turn the virtual gears on to shift with it"]);
    rerender(<RideFullscreen live={live({ devices: both, links: [strap] })} />);
    expect(lines()).toHaveLength(2);
    rerender(<RideFullscreen live={live({ links: [strap] })} />);
    expect(lines()).toEqual(["Heart rate strap: reconnecting…"]);
    rerender(<RideFullscreen live={live()} />);
    expect(lines()).toEqual([]);
  });

  it("says what the covered panel says: the trainer, the links, the journal, a refused shift", () => {
    const { rerender } = render(<RideFullscreen live={live()} />);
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
