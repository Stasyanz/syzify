// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useLanguageStore } from "../../lib/i18n";
import type { SimLive, SimTrack, TrainingLive, WorkoutLive } from "../../lib/types";

const asked = vi.hoisted(() => ({ track: null as unknown }));
vi.mock("./useSimTrack", () => ({ useSimTrack: () => ({ track: asked.track, error: null }) }));
vi.mock("./RoadAhead", () => ({ RoadAhead: ({ sim }: { sim: SimLive }) => <div data-testid="road-ahead">{sim.distance_m}</div> }));

import { POWER_ZONE_COLORS } from "../activity/chartZones";
import { MainData } from "./MainData";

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
const live = (over: Partial<TrainingLive> = {}) => ({ phase: "riding", ride_s: 65, watts: 210, cadence_rpm: 88, heart_rate: 140, distance_m: 320, workout: null, ...over }) as TrainingLive;
/** Up 20 m in the first 200 m, down 10 m in the next 200, then up again. */
const track = {
  has_elevation: true,
  profile: { distance_m: [0, 200, 400, 600], grade_pct: [10, -5, 10, 10], elevation_m: [100, 120, 110, 130] },
} as SimTrack;

const said = (name: string) => screen.getByRole("group", { name }).textContent;
const marks = () => Array.from(document.querySelectorAll("svg line"));
const lit = () => marks().filter((mark) => (mark as SVGLineElement).style.stroke !== "");

beforeEach(() => {
  act(() => useLanguageStore.getState().setPref("en"));
  asked.track = track;
});
afterEach(cleanup);

describe("MainData (#551)", () => {
  it("says the ride's numbers: the speed under the time, the power under the heart rate and the cadence, the distance under the height and the climb, the grade, the gear and the way left", () => {
    render(<MainData live={live()} sim={sim} ftp={250} weightKg={70} />);
    expect(said("Time")).toBe("1:05");
    expect(said("Speed")).toBe("18.0 km/h");
    expect(said("Grade")).toBe("+5.2%");
    expect(said("Heart rate")).toBe("140");
    expect(said("Cadence")).toBe("88");
    expect(said("Power")).toBe("210");
    expect(screen.getByText("3.0 W/kg")).toBeTruthy();
    expect(said("Altitude")).toBe("130 m");
    // 20 m up to the top at 200 m; the way down after it is no climb.
    expect(said("Climbed")).toBe("20 m");
    // The ride's distance, not the place on the course: a ride may go on past a lap.
    expect(said("Distance")).toBe("320 m");
    expect(said("Virtual gears")).toBe("16/24");
    expect(said("To go")).toBe("700 m");
    // No workout: no time left of one.
    expect(screen.queryByRole("group", { name: "Workout time left" })).toBeNull();
    // The road ahead is the panel's foot, under the numbers.
    expect(screen.getByTestId("road-ahead").textContent).toBe("300");
  });

  it("counts the climb on as the rider rides on, and the altitude with it", () => {
    const { rerender } = render(<MainData live={live()} sim={sim} ftp={250} weightKg={70} />);
    expect(said("Climbed")).toBe("20 m");
    // Half way up the second rise: 10 m more.
    rerender(<MainData live={live()} sim={{ ...sim, distance_m: 500, elevation_m: 120 }} ftp={250} weightKg={70} />);
    expect(said("Climbed")).toBe("30 m");
    expect(said("Altitude")).toBe("120 m");
    rerender(<MainData live={live()} sim={{ ...sim, distance_m: 600, elevation_m: 130 }} ftp={250} weightKg={70} />);
    expect(said("Climbed")).toBe("40 m");
    // Another course's track under the same place: its own climb.
    asked.track = { ...track, profile: { ...track.profile, elevation_m: [100, 100, 100, 100] } };
    rerender(<MainData live={live()} sim={{ ...sim, distance_m: 600, elevation_m: 100 }} ftp={250} weightKg={70} />);
    expect(said("Climbed")).toBe("0 m");
  });

  it("lights the ring's marks up to the power's share of the FTP, each in its own zone's color, from the lower left round to the lower right", () => {
    const { rerender } = render(<MainData live={live()} sim={sim} ftp={250} weightKg={70} />);
    // 84 % of the FTP: Z3, said for a screen reader.
    expect(screen.getByRole("img", { name: "Z3 · 84% of FTP" })).toBeTruthy();
    expect(marks()).toHaveLength(48);
    // A gauge's ring, open at the foot: 240° about the top.
    expect(marks()[0].getAttribute("transform")).toBe("rotate(-120)");
    expect(marks()[47].getAttribute("transform")).toBe("rotate(120)");
    // The whole ring is 180 % of the FTP: 84 % lights 22 of its 48 marks.
    expect(lit()).toHaveLength(22);
    expect(lit()).toEqual(marks().slice(0, 22));
    const colors = () => lit().map((mark) => (mark as SVGLineElement).style.stroke);
    // Each mark the color of the zone it stands for: Z1 up to 55 %, Z2 to 75 %, Z3 beyond.
    expect(colors().slice(0, 14)).toEqual(Array.from({ length: 14 }, () => POWER_ZONE_COLORS[0]));
    expect(colors().slice(14, 20)).toEqual(Array.from({ length: 6 }, () => POWER_ZONE_COLORS[1]));
    expect(colors().slice(20)).toEqual([POWER_ZONE_COLORS[2], POWER_ZONE_COLORS[2]]);
    // The rest are the ink's color, seen on either theme.
    for (const mark of marks().slice(22)) expect(mark.getAttribute("class")).toBe("stroke-ink/85");
    for (const mark of lit()) expect(mark.getAttribute("class")).toBeNull();
    // A sprint lights them all, the last in Z7's dark red; beyond the ring's end no more.
    rerender(<MainData live={live({ watts: 450 })} sim={sim} ftp={250} weightKg={70} />);
    expect(lit()).toHaveLength(48);
    expect(colors()[47]).toBe(POWER_ZONE_COLORS[6]);
    rerender(<MainData live={live({ watts: 900 })} sim={sim} ftp={250} weightKg={70} />);
    expect(lit()).toHaveLength(48);
    expect(screen.getByRole("img", { name: "Z7 · 360% of FTP" })).toBeTruthy();
  });

  it("lights no mark of a zone over the rider's own: at a zone's very top the next zone's first mark is dark yet", () => {
    const colors = () => lit().map((mark) => (mark as SVGLineElement).style.stroke);
    // 55 % of the FTP is Z1's top: 14 marks, all Z1's. A mark is 3.75 % of the FTP.
    const { rerender } = render(<MainData live={live({ watts: 110 })} sim={sim} ftp={200} weightKg={70} />);
    expect(screen.getByRole("img", { name: "Z1 · 55% of FTP" })).toBeTruthy();
    expect(colors()).toEqual(Array.from({ length: 14 }, () => POWER_ZONE_COLORS[0]));
    // 56 %: Z2 already, the 15th mark stands for 56.25 %.
    rerender(<MainData live={live({ watts: 112 })} sim={sim} ftp={200} weightKg={70} />);
    expect(lit()).toHaveLength(14);
    rerender(<MainData live={live({ watts: 113 })} sim={sim} ftp={200} weightKg={70} />);
    expect(colors()).toHaveLength(15);
    expect(colors()[14]).toBe(POWER_ZONE_COLORS[1]);
    // A share that is a mark's own lights that mark: 75 % is the 20th, 180 % the last.
    rerender(<MainData live={live({ watts: 150 })} sim={sim} ftp={200} weightKg={70} />);
    expect(lit()).toHaveLength(20);
    rerender(<MainData live={live({ watts: 360 })} sim={sim} ftp={200} weightKg={70} />);
    expect(lit()).toHaveLength(48);
    // And where the division comes a hair short of the mark it is on: 351 W of 240 is the 39th to the watt.
    rerender(<MainData live={live({ watts: 351 })} sim={sim} ftp={240} weightKg={70} />);
    expect(lit()).toHaveLength(39);
    // At any power: the last mark lit is of the rider's zone or of one under it, and no power lights fewer marks than a lesser one.
    let before = 0;
    for (let watts = 0; watts <= 420; watts++) {
      rerender(<MainData live={live({ watts })} sim={sim} ftp={200} weightKg={70} />);
      const now = colors();
      const zone = Number(document.querySelector("svg[role=img]")!.getAttribute("aria-label")!.match(/^Z(\d)/)![1]);
      if (now.length > 0) expect(POWER_ZONE_COLORS.indexOf(now[now.length - 1]), String(watts)).toBeLessThan(zone);
      expect(now.length, String(watts)).toBeGreaterThanOrEqual(before);
      before = now.length;
    }
  });

  it("keeps the ring with no power for a moment, unlit and unnamed, and draws none without an FTP", () => {
    const { rerender } = render(<MainData live={live({ watts: null })} sim={sim} ftp={250} weightKg={70} />);
    expect(marks()).toHaveLength(48);
    expect(lit()).toHaveLength(0);
    const ring = document.querySelector("svg[viewBox='-50 -50 100 100']")!;
    expect(ring.getAttribute("aria-hidden")).toBe("true");
    expect(ring.getAttribute("aria-label")).toBeNull();
    expect(said("Power")).toBe("--");
    // No watts to divide by the weight: the unit alone.
    expect(screen.getByText("W")).toBeTruthy();
    // At rest the ring is there, all unlit.
    rerender(<MainData live={live({ watts: 0 })} sim={sim} ftp={250} weightKg={70} />);
    expect(lit()).toHaveLength(0);
    expect(ring.getAttribute("aria-hidden")).toBe("false");
    for (const ftp of [null, 0]) {
      rerender(<MainData live={live()} sim={sim} ftp={ftp} weightKg={70} />);
      expect(marks(), String(ftp)).toHaveLength(0);
      expect(said("Power")).toBe("210");
    }
  });

  it("says what it does not know by a dash or leaves it out: no strap, no cadence, no weight, no heights, no gears", () => {
    asked.track = { ...track, has_elevation: false };
    const { rerender } = render(<MainData live={live({ heart_rate: null, cadence_rpm: null })} sim={{ ...sim, gears: null }} ftp={250} weightKg={null} />);
    expect(said("Heart rate")).toBe("--");
    expect(said("Cadence")).toBe("--");
    // No weight: the watts' unit in place of watts a kilogram.
    expect(screen.getByText("W")).toBeTruthy();
    expect(screen.queryByText(/W\/kg/)).toBeNull();
    // A course without heights climbs nothing that is known; nor does one whose track has not come.
    expect(screen.queryByRole("group", { name: "Climbed" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Virtual gears" })).toBeNull();
    asked.track = null;
    // The gears on, the gear not measured yet.
    rerender(<MainData live={live()} sim={{ ...sim, gears: { gear: null, count: 24, ratio: null } }} ftp={250} weightKg={70} />);
    expect(screen.queryByRole("group", { name: "Climbed" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Virtual gears" })).toBeNull();
    expect(said("To go")).toBe("700 m");
  });

  it("says how long a workout has yet to go beside the ride's time, until it is over", () => {
    const workout = { elapsed_s: 100, total_s: 600, done: false } as WorkoutLive;
    const { rerender } = render(<MainData live={live({ workout })} sim={sim} ftp={250} weightKg={70} />);
    expect(said("Workout time left")).toBe("8:20");
    expect(said("Time")).toBe("1:05");
    rerender(<MainData live={live({ workout: { ...workout, elapsed_s: 600, done: true } })} sim={sim} ftp={250} weightKg={70} />);
    expect(screen.queryByRole("group", { name: "Workout time left" })).toBeNull();
  });
});
