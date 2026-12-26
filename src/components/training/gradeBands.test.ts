import { describe, expect, it } from "vitest";
import type { RoadProfile } from "../../lib/types";
import { AHEAD_M, BEHIND_M, MIN_SPAN_M, bandPath, climbedTo, gradeBands, stretchAt } from "./gradeBands";

/** A road with a point each 10 m, its grade given by distance. */
function road(total: number, grade: (d: number) => number): RoadProfile {
  const distance_m = Array.from({ length: total / 10 + 1 }, (_, i) => i * 10);
  const grade_pct = distance_m.map(grade);
  let e = 100;
  const elevation_m = grade_pct.map((g, i) => (i === 0 ? e : (e += g / 10)));
  return { distance_m, grade_pct, elevation_m };
}

describe("the road ahead's bands", () => {
  it("cut the course by the activity chart's grade categories, end to end", () => {
    const bands = gradeBands(road(1_000, (d) => (d < 300 ? -4 : d < 600 ? 3 : d < 800 ? 6 : 20)));
    expect(bands).toEqual([
      { from: 0, to: 30, category: 0 },
      { from: 30, to: 60, category: 1 },
      { from: 60, to: 80, category: 2 },
      { from: 80, to: 100, category: 5 },
    ]);
  });

  it("paint no stripes where the grade wavers about a category's edge", () => {
    // 5 % is an edge: 20 m over it, 20 m under it, along half a climb.
    const wavering = gradeBands(road(1_000, (d) => (d < 500 ? 4 : d % 40 < 20 ? 5.1 : 4.9)));
    expect(wavering).toEqual([{ from: 0, to: 100, category: 1 }]);
    // A short last stretch joins the one before it too.
    expect(gradeBands(road(1_000, (d) => (d < 970 ? 4 : 9)))).toEqual([{ from: 0, to: 100, category: 1 }]);
  });

  it("show a short wall, which the fitted grade brings as a staircase of short steps", () => {
    // 0 … 17 … 0 % in steps of 20 m: no category holds for 50 m.
    const steps = [3, 6, 10, 14, 17, 14, 10, 6, 3];
    const bands = gradeBands(road(1_000, (d) => steps[Math.floor((d - 500) / 20)] ?? 0));
    expect(Math.max(...bands.map((b) => b.category))).toBeGreaterThanOrEqual(4);
    expect(bands[0]).toMatchObject({ from: 0, category: 0 });
    expect(bands[bands.length - 1]).toMatchObject({ to: 100, category: 0 });
    // End to end, and none short.
    bands.forEach((b, i) => {
      expect(b.to - b.from).toBeGreaterThanOrEqual(5);
      if (i > 0) expect(b.from).toBe(bands[i - 1].to);
    });
  });

  it("join a step between two as near to the steeper, uphill and down", () => {
    expect(gradeBands(road(1_000, (d) => (d < 500 ? 3 : d < 520 ? 6 : 10)))).toEqual([
      { from: 0, to: 50, category: 1 },
      { from: 50, to: 100, category: 3 },
    ]);
    expect(gradeBands(road(1_000, (d) => (d < 500 ? 10 : d < 520 ? 6 : 3)))).toEqual([
      { from: 0, to: 52, category: 3 },
      { from: 52, to: 100, category: 1 },
    ]);
  });

  it("join a short first stretch to the next one", () => {
    expect(gradeBands(road(1_000, (d) => (d < 20 ? 9 : 2)))).toEqual([{ from: 0, to: 100, category: 1 }]);
    // Shorter than a band altogether: one all the same.
    expect(gradeBands(road(40, () => 9))).toEqual([{ from: 0, to: 4, category: 3 }]);
  });

  it("are none without a road", () => {
    expect(gradeBands({ distance_m: [], grade_pct: [], elevation_m: [] })).toEqual([]);
    expect(gradeBands({ distance_m: [0], grade_pct: [1], elevation_m: [5] })).toEqual([]);
  });
});

describe("the stretch about the rider", () => {
  it("fills the strip with a climb, the rider low on it, and with a descent, the rider high", () => {
    const up = road(5_000, () => 10);
    const s = stretchAt(up, 2_005);
    expect(s.span).toBeCloseTo((BEHIND_M + AHEAD_M) / 10, 5);
    expect(s.rider).toBeCloseTo(BEHIND_M / (BEHIND_M + AHEAD_M), 5);
    expect(stretchAt(road(5_000, () => -10), 2_005).rider).toBeCloseTo(AHEAD_M / (BEHIND_M + AHEAD_M), 5);
  });

  it("does not draw a gentle road as a wall", () => {
    const s = stretchAt(road(5_000, () => 1), 2_000);
    expect(s.span).toBe(MIN_SPAN_M);
  });

  it("holds at the course's ends and past them", () => {
    const up = road(3_000, () => 10);
    expect(stretchAt(up, 0)).toMatchObject({ low: 100, rider: 0 });
    const end = stretchAt(up, 3_000);
    expect(end.low + end.rider * end.span).toBeCloseTo(400, 5);
    const past = stretchAt(up, 3_010);
    expect(past.low + past.rider * past.span).toBeCloseTo(400, 5);
  });

  it("sees a hump between its ends", () => {
    const hump = road(5_000, (d) => (d > 2_000 && d <= 2_500 ? 20 : d > 2_500 && d <= 3_000 ? -20 : 0));
    expect(stretchAt(hump, 2_000).span).toBeCloseTo(100, 5);
  });
});

describe("a band's ground", () => {
  const long = road(100_000, () => 3);
  const band = gradeBands(long)[0];
  const xs = (d: string) => [...d.matchAll(/[ML](\d+(?:\.\d+)?),/g)].map((m) => Number(m[1]));

  it("is drawn only about the rider, past both sides of the strip", () => {
    const x = xs(bandPath(long, band, 50_000)!);
    // Well past: the strip still glides to this place, or on from it.
    expect(Math.min(...x)).toBeLessThanOrEqual(50_000 - BEHIND_M - 100);
    expect(Math.max(...x)).toBeGreaterThanOrEqual(50_000 + AHEAD_M + 100);
    expect(x.length).toBeLessThan(200);
  });

  it("is nothing for a band out of sight, and reaches into the next one in sight", () => {
    const two = road(10_000, (d) => (d < 5_000 ? 0 : 6));
    const [flat, climb] = gradeBands(two);
    expect(bandPath(two, climb, 0)).toBeNull();
    expect(bandPath(two, flat, 9_000)).toBeNull();
    expect(Math.max(...xs(bandPath(two, flat, 4_800)!))).toBe(5_010);
    expect(Math.max(...xs(bandPath(two, climb, 9_900)!))).toBe(10_000);
  });
});

describe("the metres climbed (#551)", () => {
  // Up 20 m in 200 m, down 10 m in the next 200, up 30 m in the last 300.
  const hills: RoadProfile = { distance_m: [0, 200, 400, 700], grade_pct: [10, -5, 10, 10], elevation_m: [100, 120, 110, 140] };

  it("are every rise on the way from the start, the falls left out", () => {
    expect(climbedTo(hills, 0)).toBe(0);
    expect(climbedTo(hills, 200)).toBe(20);
    // Down the far side nothing is climbed, and nothing is taken back.
    expect(climbedTo(hills, 300)).toBe(20);
    expect(climbedTo(hills, 400)).toBe(20);
    expect(climbedTo(hills, 700)).toBe(50);
  });

  it("count the part of a rise the rider is on, between two points of the course", () => {
    expect(climbedTo(hills, 100)).toBeCloseTo(10, 9);
    expect(climbedTo(hills, 550)).toBeCloseTo(35, 9);
  });

  it("are the whole course's past its finish: a ride goes on round a lap", () => {
    expect(climbedTo(hills, 5_000)).toBe(50);
  });
});
