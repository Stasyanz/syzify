// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useLanguageStore } from "../../lib/i18n";
import type { SimLive, SimTrack, TimeInZone, TrainingLive, WorkoutLive } from "../../lib/types";

const asked = vi.hoisted(() => ({ track: null as unknown }));
vi.mock("./useSimTrack", () => ({ useSimTrack: () => ({ track: asked.track, error: null }) }));
vi.mock("./RoadAhead", () => ({ RoadAhead: ({ sim }: { sim: SimLive }) => <div data-testid="road-ahead">{sim.distance_m}</div> }));

import { HR_ZONE_COLORS, POWER_ZONE_COLORS } from "../activity/chartZones";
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
/** A watch's HR zones as an activity's rows: "below zone 1" up to 100, then zones 1 to 5, the last with no top. */
const watchZones: TimeInZone[] = [100, 120, 140, 160, 180, 190, null].map((top, zone_index) => ({
  id: null,
  activity_id: "",
  zone_type: "hr",
  zone_index,
  time_s: 0,
  zone_high_boundary: top,
}));
const NONE: TimeInZone[] = [];

const group = (name: string) => screen.getByRole("group", { name });
const said = (name: string) => group(name).textContent;
/** The ring's own marks: the signs beside the numbers have lines of their own. */
const ring = () => document.querySelector("svg[viewBox='-50 -50 100 100']");
const marks = () => Array.from(ring()?.querySelectorAll("line") ?? []);
const lit = () => marks().filter((mark) => (mark as SVGLineElement).style.stroke !== "");
const colors = () => lit().map((mark) => (mark as SVGLineElement).style.stroke);

beforeEach(() => {
  act(() => useLanguageStore.getState().setPref("en"));
  asked.track = track;
});
afterEach(cleanup);

describe("MainData (#551)", () => {
  it("says the ride's numbers: the time and the gear over the speed, the heart rate and the cadence over the power, the height and the climb over the distance", () => {
    render(<MainData live={live()} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(said("Time")).toBe("1:05");
    expect(said("Virtual gears")).toBe("16/24");
    expect(said("Speed")).toBe("18.0 km/h");
    expect(said("Heart rate")).toBe("140");
    expect(said("Cadence")).toBe("88");
    expect(said("Power")).toBe("210");
    expect(screen.getByText("3.0 W/kg")).toBeTruthy();
    expect(said("Altitude")).toBe("130 m");
    // 20 m up to the top at 200 m; the way down after it is no climb.
    expect(said("Climbed")).toBe("20 m");
    // The ride's distance, not the place on the course: a ride may go on past a lap.
    expect(said("Distance")).toBe("320 m");
    // The gear beside the time, the climb beside the height; each row over its big number, in the same side.
    expect(group("Virtual gears").parentElement).toBe(group("Time").parentElement);
    expect(group("Time").parentElement!.nextElementSibling).toBe(group("Speed"));
    expect(group("Climbed").parentElement).toBe(group("Altitude").parentElement);
    expect(group("Altitude").parentElement!.nextElementSibling).toBe(group("Distance"));
    // Nothing under the big numbers: the grade is said on the road, the way left on the map.
    expect(group("Speed").nextElementSibling).toBeNull();
    expect(group("Distance").nextElementSibling).toBeNull();
    expect(screen.queryByRole("group", { name: "Grade" })).toBeNull();
    expect(screen.queryByRole("group", { name: "To go" })).toBeNull();
    // The road ahead is the panel's foot, under the numbers.
    expect(screen.getByTestId("road-ahead").textContent).toBe("300");
  });

  it("gives every number its sign, and the numbers at the sides one bold type, as large as the speed's on a wide panel", () => {
    render(<MainData live={live()} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    for (const name of ["Time", "Virtual gears", "Speed", "Heart rate", "Cadence", "Altitude", "Climbed", "Distance"]) {
      const sign = group(name).querySelector("svg");
      expect(sign, name).not.toBeNull();
      expect(sign!.getAttribute("aria-hidden"), name).toBe("true");
      // The ink's color, the number's whatever that is.
      expect(sign!.getAttribute("style"), name).toBeNull();
    }
    // The way ridden has a sign of its own, a road going away.
    expect(group("Distance").querySelector("[data-testid=road-sign]")).not.toBeNull();
    const type = (name: string) => group(name).className;
    for (const name of ["Virtual gears", "Altitude", "Climbed"]) expect(type(name).replace(/ border-l.*$/, "").trim(), name).toBe(type("Time").trim());
    for (const name of ["Time", "Speed", "Distance"]) {
      expect(type(name), name).toContain("font-bold");
      expect(type(name), name).toContain("text-4xl");
      // The ink's own color, not a fainter one.
      expect(type(name), name).not.toContain("text-ink/");
    }
    // The numbers about the power stay small and fainter: the power is the ring's.
    expect(type("Cadence")).toContain("text-sm");
    expect(type("Cadence")).toContain("text-ink/80");
  });

  it("counts the climb on as the rider rides on, and the altitude with it", () => {
    const { rerender } = render(<MainData live={live()} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(said("Climbed")).toBe("20 m");
    // Half way up the second rise: 10 m more.
    rerender(<MainData live={live()} sim={{ ...sim, distance_m: 500, elevation_m: 120 }} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(said("Climbed")).toBe("30 m");
    expect(said("Altitude")).toBe("120 m");
    rerender(<MainData live={live()} sim={{ ...sim, distance_m: 600, elevation_m: 130 }} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(said("Climbed")).toBe("40 m");
    // Another course's track under the same place: its own climb.
    asked.track = { ...track, profile: { ...track.profile, elevation_m: [100, 100, 100, 100] } };
    rerender(<MainData live={live()} sim={{ ...sim, distance_m: 600, elevation_m: 100 }} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(said("Climbed")).toBe("0 m");
  });

  it("lights the ring's marks up to the power's share of the FTP, each in its own zone's color, from the lower left round to the lower right; the rest are not seen", () => {
    render(<MainData live={live()} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    // 84 % of the FTP: Z3, said for a screen reader.
    expect(screen.getByRole("img", { name: "Z3 · 84% of FTP" })).toBeTruthy();
    expect(marks()).toHaveLength(48);
    // A gauge's ring, open at the foot: 240° about the top.
    expect(marks()[0].getAttribute("transform")).toBe("rotate(-120)");
    expect(marks()[47].getAttribute("transform")).toBe("rotate(120)");
    // The whole ring is 180 % of the FTP: 84 % lights 22 of its 48 marks.
    expect(lit()).toHaveLength(22);
    expect(lit()).toEqual(marks().slice(0, 22));
    // Each mark the color of the zone it stands for: Z1 up to 55 %, Z2 to 75 %, Z3 beyond.
    expect(colors().slice(0, 14)).toEqual(Array.from({ length: 14 }, () => POWER_ZONE_COLORS[0]));
    expect(colors().slice(14, 20)).toEqual(Array.from({ length: 6 }, () => POWER_ZONE_COLORS[1]));
    expect(colors().slice(20)).toEqual([POWER_ZONE_COLORS[2], POWER_ZONE_COLORS[2]]);
    // The rest are not seen: at rest there is no ring, only the watts.
    for (const mark of marks().slice(22)) expect(mark.getAttribute("class")).toBe("stroke-transparent");
    for (const mark of lit()) expect(mark.getAttribute("class")).toBeNull();
    // No beat short of the ring's end.
    expect(ring()!.getAttribute("class")).not.toContain("ring-beat");
    expect(ring()!.getAttribute("style")).toBeNull();
    expect(group("Power").className).not.toContain("watts-beat");
  });

  it("writes the watts in their zone's color, the ring's last lit mark's; in the ink's with no zone known", () => {
    const watts = () => group("Power").style.color;
    const { rerender } = render(<MainData live={live()} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    // 84 % of the FTP: Z3.
    expect(watts()).toBe(POWER_ZONE_COLORS[2]);
    expect(watts()).toBe(colors()[colors().length - 1]);
    // 40 %: Z1. 130 %: Z6.
    rerender(<MainData live={live({ watts: 100 })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(watts()).toBe(POWER_ZONE_COLORS[0]);
    rerender(<MainData live={live({ watts: 325 })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(watts()).toBe(POWER_ZONE_COLORS[5]);
    // Z7's dark red is not read on the dark panel by itself: lined in the ink's color from the zone's first watt,
    // before the ring beats. 150 % of the FTP is Z6 yet.
    const lined = () => group("Power").className.split(" ").includes("ink-lined");
    expect(lined()).toBe(false);
    rerender(<MainData live={live({ watts: 375 })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect([watts(), lined()]).toEqual([POWER_ZONE_COLORS[5], false]);
    rerender(<MainData live={live({ watts: 376 })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect([watts(), lined()]).toEqual([POWER_ZONE_COLORS[6], true]);
    expect(group("Power").className).not.toContain("watts-beat");
    rerender(<MainData live={live({ watts: 900 })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(lined()).toBe(true);
    // No power, or no FTP to read it by: no zone, the ink's color.
    rerender(<MainData live={live({ watts: null })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(lined()).toBe(false);
    expect(group("Power").getAttribute("style")).toBeNull();
    rerender(<MainData live={live()} sim={sim} ftp={null} weightKg={70} hrZones={NONE} />);
    expect(group("Power").getAttribute("style")).toBeNull();
  });

  it("beats at the ring's end and past it: the whole ring Z7's dark red, to beat to the ink's color, and the watts with it", () => {
    // One watt short of 180 % of the FTP: 47 marks, each its own color, nothing beats.
    const { rerender } = render(<MainData live={live({ watts: 449 })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(lit()).toHaveLength(47);
    expect(colors()[0]).toBe(POWER_ZONE_COLORS[0]);
    expect(ring()!.getAttribute("class")).not.toContain("ring-beat");
    expect(group("Power").className).not.toContain("watts-beat");
    for (const power of [450, 900]) {
      rerender(<MainData live={live({ watts: power })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
      expect(lit(), String(power)).toHaveLength(48);
      // All of one color, the color the beat begins and ends at.
      expect(new Set(colors()), String(power)).toEqual(new Set([POWER_ZONE_COLORS[6]]));
      expect(ring()!.getAttribute("class")!.split(" "), String(power)).toContain("ring-beat");
      expect((ring() as SVGElement).style.getPropertyValue("--beat"), String(power)).toBe(POWER_ZONE_COLORS[6]);
      expect(group("Power").className.split(" "), String(power)).toContain("watts-beat");
      expect(group("Power").style.color, String(power)).toBe(POWER_ZONE_COLORS[6]);
    }
    expect(screen.getByRole("img", { name: "Z7 · 360% of FTP" })).toBeTruthy();
    // Back under the end: each mark its own color again.
    rerender(<MainData live={live({ watts: 210 })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(ring()!.getAttribute("class")).not.toContain("ring-beat");
    expect(colors()[0]).toBe(POWER_ZONE_COLORS[0]);
  });

  it("lights no mark of a zone over the rider's own: at a zone's very top the next zone's first mark is dark yet", () => {
    // 55 % of the FTP is Z1's top: 14 marks, all Z1's. A mark is 3.75 % of the FTP.
    const { rerender } = render(<MainData live={live({ watts: 110 })} sim={sim} ftp={200} weightKg={70} hrZones={NONE} />);
    expect(screen.getByRole("img", { name: "Z1 · 55% of FTP" })).toBeTruthy();
    expect(colors()).toEqual(Array.from({ length: 14 }, () => POWER_ZONE_COLORS[0]));
    // 56 %: Z2 already, the 15th mark stands for 56.25 %.
    rerender(<MainData live={live({ watts: 112 })} sim={sim} ftp={200} weightKg={70} hrZones={NONE} />);
    expect(lit()).toHaveLength(14);
    rerender(<MainData live={live({ watts: 113 })} sim={sim} ftp={200} weightKg={70} hrZones={NONE} />);
    expect(colors()).toHaveLength(15);
    expect(colors()[14]).toBe(POWER_ZONE_COLORS[1]);
    // A share that is a mark's own lights that mark: 75 % is the 20th, 180 % the last.
    rerender(<MainData live={live({ watts: 150 })} sim={sim} ftp={200} weightKg={70} hrZones={NONE} />);
    expect(lit()).toHaveLength(20);
    rerender(<MainData live={live({ watts: 360 })} sim={sim} ftp={200} weightKg={70} hrZones={NONE} />);
    expect(lit()).toHaveLength(48);
    // And where the division comes a hair short of the mark it is on: 351 W of 240 is the 39th to the watt.
    rerender(<MainData live={live({ watts: 351 })} sim={sim} ftp={240} weightKg={70} hrZones={NONE} />);
    expect(lit()).toHaveLength(39);
    // At any power: the last mark lit is of the rider's zone or of one under it, and no power lights fewer marks than a lesser one.
    let before = 0;
    for (let watts = 0; watts <= 420; watts++) {
      rerender(<MainData live={live({ watts })} sim={sim} ftp={200} weightKg={70} hrZones={NONE} />);
      const now = colors();
      const zone = Number(ring()!.getAttribute("aria-label")!.match(/^Z(\d)/)![1]);
      if (now.length > 0) expect(POWER_ZONE_COLORS.indexOf(now[now.length - 1]), String(watts)).toBeLessThan(zone);
      expect(now.length, String(watts)).toBeGreaterThanOrEqual(before);
      before = now.length;
    }
  });

  it("keeps the ring with no power for a moment, unlit and unnamed, and draws none without an FTP", () => {
    const { rerender } = render(<MainData live={live({ watts: null })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(marks()).toHaveLength(48);
    expect(lit()).toHaveLength(0);
    expect(ring()!.getAttribute("aria-hidden")).toBe("true");
    expect(ring()!.getAttribute("aria-label")).toBeNull();
    expect(said("Power")).toBe("--");
    // No watts to divide by the weight: the unit alone.
    expect(screen.getByText("W")).toBeTruthy();
    // At rest the ring is there, all unlit.
    rerender(<MainData live={live({ watts: 0 })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(lit()).toHaveLength(0);
    expect(ring()!.getAttribute("aria-hidden")).toBe("false");
    for (const ftp of [null, 0]) {
      rerender(<MainData live={live()} sim={sim} ftp={ftp} weightKg={70} hrZones={NONE} />);
      expect(ring(), String(ftp)).toBeNull();
      expect(said("Power")).toBe("210");
    }
  });

  it("writes the heart rate in its zone's color, by the zones the saved ride will be read by; the heart stays the ink's", () => {
    const number = () => group("Heart rate").querySelector("span");
    // A watch's zones: 130 is in its zone 2 (120 to 140).
    const { rerender } = render(<MainData live={live({ heart_rate: 130 })} sim={sim} ftp={250} weightKg={70} hrZones={watchZones} />);
    expect(number()!.textContent).toBe("130");
    expect(number()!.style.color).toBe(HR_ZONE_COLORS[1]);
    expect(group("Heart rate").getAttribute("style")).toBeNull();
    // A top belongs to the zone over it; under zone 1 is its color too; over the last top, the hottest.
    for (const [hr, color] of [
      [99, HR_ZONE_COLORS[0]],
      [119, HR_ZONE_COLORS[0]],
      [120, HR_ZONE_COLORS[1]],
      [140, HR_ZONE_COLORS[2]],
      [160, HR_ZONE_COLORS[3]],
      [180, HR_ZONE_COLORS[4]],
      [205, HR_ZONE_COLORS[4]],
    ] as const) {
      rerender(<MainData live={live({ heart_rate: hr })} sim={sim} ftp={250} weightKg={70} hrZones={watchZones} />);
      expect(number()!.style.color, String(hr)).toBe(color);
      // The last zone's dark red is lined in the ink's color, as the watts' is; no other.
      expect(number()!.className === "ink-lined", String(hr)).toBe(color === HR_ZONE_COLORS[4]);
    }
    // No zones recorded: the page's own fallback, where 130 is the third zone's (120 to 145).
    rerender(<MainData live={live({ heart_rate: 130 })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(number()!.style.color).toBe(HR_ZONE_COLORS[2]);
    // The cadence has no zones: no color of its own.
    expect(group("Cadence").querySelector("span")).toBeNull();
    // No strap: a dash, in the ink's color.
    rerender(<MainData live={live({ heart_rate: null })} sim={sim} ftp={250} weightKg={70} hrZones={watchZones} />);
    expect(said("Heart rate")).toBe("--");
    expect(number()).toBeNull();
  });

  it("says what it does not know by a dash or leaves it out: no strap, no cadence, no weight, no heights, no gears", () => {
    asked.track = { ...track, has_elevation: false };
    const { rerender } = render(<MainData live={live({ heart_rate: null, cadence_rpm: null })} sim={{ ...sim, gears: null }} ftp={250} weightKg={null} hrZones={NONE} />);
    expect(said("Heart rate")).toBe("--");
    expect(said("Cadence")).toBe("--");
    // No weight: the watts' unit in place of watts a kilogram.
    expect(screen.getByText("W")).toBeTruthy();
    expect(screen.queryByText(/W\/kg/)).toBeNull();
    // A course without heights climbs nothing that is known; nor does one whose track has not come.
    expect(screen.queryByRole("group", { name: "Climbed" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Virtual gears" })).toBeNull();
    // The time stands alone then, the height too.
    expect(group("Time").parentElement!.children).toHaveLength(1);
    expect(group("Altitude").parentElement!.children).toHaveLength(1);
    asked.track = null;
    // The gears on, the gear not measured yet.
    rerender(<MainData live={live()} sim={{ ...sim, gears: { gear: null, count: 24, ratio: null } }} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(screen.queryByRole("group", { name: "Climbed" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Virtual gears" })).toBeNull();
  });

  it("says nothing of a workout's time left: that is not this panel's to say", () => {
    const workout = { elapsed_s: 100, total_s: 600, done: false } as WorkoutLive;
    render(<MainData live={live({ workout })} sim={sim} ftp={250} weightKg={70} hrZones={NONE} />);
    expect(screen.queryByRole("group", { name: "Workout time left" })).toBeNull();
    expect(group("Time").parentElement!.children).toHaveLength(2);
  });
});
