// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useLanguageStore } from "../../lib/i18n";
import type { SimLive, SimTrack } from "../../lib/types";

const asked = vi.hoisted(() => ({ track: null as unknown }));
vi.mock("./useSimTrack", () => ({ useSimTrack: () => ({ track: asked.track, error: null }) }));

import { GRADE_FLAT_COLOR } from "../activity/chartZones";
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
    render(<RoadAhead sim={sim(500, 2.5)} />);
    expect(screen.getByRole("img", { name: "The road ahead, colored by grade" })).toBeTruthy();
    // The mark says no number (#551): the panel over the strip says the grade.
    expect(screen.getByTestId("mark").textContent).toBe("");
    expect(screen.getByTestId("mark").children).toHaveLength(2);
    expect(fills()).toEqual([GRADE_FLAT_COLOR, "var(--grade-3)"]);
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
