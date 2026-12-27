// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useLanguageStore } from "../../lib/i18n";
import type { SimLive, SimTrack } from "../../lib/types";

const asked = vi.hoisted(() => ({ track: null as unknown }));
vi.mock("./useSimTrack", () => ({ useSimTrack: () => ({ track: asked.track, error: null }) }));

import { GRADE_FLAT_COLOR } from "../activity/chartZones";
import { AHEAD_M } from "./gradeBands";
import { RoadAhead } from "./RoadAhead";

const distance_m = Array.from({ length: 301 }, (_, i) => i * 10);
/** Flat for a kilometre, then 10 %. */
const track: SimTrack = {
  course_id: 1,
  start_on_source_m: 0,
  total_m: 3_000,
  has_elevation: true,
  simulated: false,
  points: [],
  profile: {
    distance_m,
    grade_pct: distance_m.map((d) => (d < 1_000 ? 0 : 10)),
    elevation_m: distance_m.map((d) => 100 + Math.max(0, d - 1_000) / 10),
  },
};
const sim = (distance: number, grade: number) => ({ course_id: 1, distance_m: distance, grade_pct: grade }) as SimLive;
const fills = () => Array.from(screen.getByTestId("road").children, (p) => (p as SVGPathElement).style.fill);
const moved = () => screen.getByTestId("road").style.transform.match(/-?[\d.]+(?:e-?\d+)?/g)!.map(Number);

beforeEach(() => {
  act(() => useLanguageStore.getState().setPref("en"));
  asked.track = track;
});
afterEach(cleanup);

describe("RoadAhead", () => {
  it("draws the road about the rider in the grades' colors, with a mark where the rider is", () => {
    // The climb begins within the way ahead that is shown.
    render(<RoadAhead sim={sim(1_000 - Math.round(AHEAD_M / 2), 2.5)} />);
    // The drawing is the picture; the grade over it is read as a number.
    const road = screen.getByRole("img", { name: "The road ahead, colored by grade" });
    expect(road.tagName.toLowerCase()).toBe("svg");
    expect(road.contains(screen.getByTestId("road"))).toBe(true);
    expect(road.contains(screen.getByTestId("mark"))).toBe(false);
    expect(fills()).toEqual([GRADE_FLAT_COLOR, "var(--grade-3)"]);
  });

  it("marks the rider by an arrow down, and says the grade there over it, in the ink's color (#551)", () => {
    const { rerender } = render(<RoadAhead sim={sim(500, 2.5)} />);
    const mark = screen.getByTestId("mark");
    const grade = screen.getByRole("group", { name: "Grade" });
    expect(grade.textContent).toBe("+2.5%");
    // The number over the arrow, the arrow's point on the road.
    expect(Array.from(mark.children)).toEqual([grade, screen.getByTestId("arrow")]);
    expect(mark.className).toContain("-translate-y-full");
    // An arrow down: its top edge drawn, its sides not.
    const arrow = screen.getByTestId("arrow").className.split(" ");
    expect(arrow).toEqual(expect.arrayContaining(["h-0", "w-0", "border-x-transparent", "border-t-ink"]));
    // The road under it says how steep by its color; the number is the ink's at any grade.
    expect(grade.getAttribute("style")).toBeNull();
    expect(grade.className).not.toMatch(/text-(?!xl|2xl)/);
    rerender(<RoadAhead sim={sim(1_500, 10)} />);
    expect(grade.textContent).toBe("+10.0%");
    expect(grade.getAttribute("style")).toBeNull();
    rerender(<RoadAhead sim={sim(1_500, -4.25)} />);
    expect(grade.textContent).toBe("-4.3%");
    // Read from the saddle, and it stands out of the strip's top: nothing cuts it there.
    expect(grade.className).toContain("text-xl");
    expect(mark.parentElement!.className).not.toContain("overflow-hidden");
  });

  it("puts the rider's place on the course under the mark, and the road under its tip", () => {
    for (const at of [500, 1_500, 3_000]) {
      const { container } = render(<RoadAhead sim={sim(at, 0)} />);
      const [tx, ty, sx, sy] = moved();
      const mark = screen.getByTestId("mark").style;
      expect(tx + at * sx).toBeCloseTo(parseFloat(mark.left), 3);
      // The drawn outline itself, at the rider's place.
      const drawn = Array.from(container.querySelectorAll("path"), (p) => [...p.getAttribute("d")!.matchAll(/L([\d.]+),(-?[\d.]+)/g)]).flat();
      const here = drawn.filter((m) => Number(m[1]) === at).map((m) => ty + Number(m[2]) * sy);
      expect(Math.min(...here)).toBeCloseTo(parseFloat(mark.top), 3);
      // On the strip, with room for the mark over it, the ground down to its bottom.
      expect(parseFloat(mark.top)).toBeGreaterThanOrEqual(40);
      expect(parseFloat(mark.top)).toBeLessThanOrEqual(82);
      const floor = Number(container.querySelector("path")!.getAttribute("d")!.match(/^M[\d.]+,(-?[\d.]+)/)![1]);
      expect(ty + floor * sy).toBeGreaterThan(100);
      cleanup();
    }
  });

  it("keeps room for the mark at the top of a descent, and the ground down to the bottom below sea level", () => {
    const down = { ...track.profile, grade_pct: distance_m.map(() => -10), elevation_m: distance_m.map((d) => -400 - d / 10) };
    asked.track = { ...track, profile: down };
    const { container } = render(<RoadAhead sim={sim(0, -10)} />);
    expect(parseFloat(screen.getByTestId("mark").style.top)).toBeCloseTo(40, 3);
    const [, ty, , sy] = moved();
    const floor = Number(container.querySelector("path")!.getAttribute("d")!.match(/^M[\d.]+,(-?[\d.]+)/)![1]);
    expect(ty + floor * sy).toBeGreaterThan(100);
  });

  it("stretches over its box, and glides the road and the mark together to each report", () => {
    const { container } = render(<RoadAhead sim={sim(500, 0)} />);
    expect(container.querySelector("svg")!.getAttribute("preserveAspectRatio")).toBe("none");
    expect(screen.getByTestId("road").style.transition).toBe("transform 1s linear");
    expect(screen.getByTestId("mark").style.transition).toBe("top 1s linear");
  });

  it("is there on a road of one grade too: the strip is the panel's foot, whatever it shows (#551)", () => {
    const level = { ...track.profile, grade_pct: distance_m.map(() => 0), elevation_m: distance_m.map(() => 100) };
    asked.track = { ...track, profile: level };
    render(<RoadAhead sim={sim(500, 0)} />);
    expect(fills()).toEqual([GRADE_FLAT_COLOR]);
  });

  it("shows nothing before the track has come, or for a course without heights", () => {
    asked.track = null;
    const { container, rerender } = render(<RoadAhead sim={sim(0, 0)} />);
    expect(container.innerHTML).toBe("");
    asked.track = { ...track, has_elevation: false };
    rerender(<RoadAhead sim={sim(0, 0)} />);
    expect(container.innerHTML).toBe("");
  });
});
