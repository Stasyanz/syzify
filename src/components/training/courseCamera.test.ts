import { describe, expect, it } from "vitest";
import type { CourseSample } from "../../lib/types";
import { bearing, followRider, headingAt, pointAt, riderDistance, riderSpeed, turnShare, turnToward, type Followed } from "./courseCamera";

function sample(distance_m: number, lat: number, lon: number, elevation_m = 0): CourseSample {
  return { distance_m, lat, lon, elevation_m, grade_pct: 0 };
}

// Due north, then due east: ~111 m per 0.001° of latitude at the equator.
const course = [sample(0, 0, 0, 10), sample(111, 0.001, 0, 20), sample(222, 0.001, 0.001, 20)];

describe("courseCamera", () => {
  it("finds the point at a distance, between samples, and holds the ends", () => {
    expect(pointAt(course, 55.5)).toEqual({ lat: 0.0005, lon: 0, elevation_m: 15 });
    expect(pointAt(course, 166.5).lon).toBeCloseTo(0.0005, 9);
    expect(pointAt(course, -5)).toEqual({ lat: 0, lon: 0, elevation_m: 10 });
    expect(pointAt(course, 999)).toEqual({ lat: 0.001, lon: 0.001, elevation_m: 20 });
  });

  it("turns as far in a second at any frame rate", () => {
    const left = (fps: number) => (1 - turnShare(1 / fps)) ** fps;
    expect(left(120)).toBeCloseTo(left(30), 9);
    expect(turnShare(0)).toBe(0);
    expect(turnShare(1 / 30)).toBeCloseTo(0.06, 2);
  });

  it("gives compass bearings", () => {
    const o = { lat: 0, lon: 0, elevation_m: 0 };
    expect(bearing(o, { lat: 1, lon: 0, elevation_m: 0 })).toBeCloseTo(0, 6);
    expect(bearing(o, { lat: 0, lon: 1, elevation_m: 0 })).toBeCloseTo(90, 6);
    expect(bearing(o, { lat: -1, lon: 0, elevation_m: 0 })).toBeCloseTo(180, 6);
    expect(bearing(o, { lat: 0, lon: -1, elevation_m: 0 })).toBeCloseTo(270, 6);
  });

  it("heads along the road, the last stretch too, and keeps a heading where the course stands still", () => {
    expect(headingAt(course, 10, 50, 0)).toBeCloseTo(0, 3);
    expect(headingAt(course, 150, 50, 0)).toBeCloseTo(90, 3);
    // At the very end: still along the last stretch, not the fallback.
    expect(headingAt(course, 222, 50, 123)).toBeCloseTo(90, 3);
    const still = [sample(0, 1, 1), sample(100, 1, 1)];
    expect(headingAt(still, 0, 50, 42)).toBe(42);
  });

  it("turns the short way round", () => {
    expect(turnToward(350, 10, 0.5)).toBeCloseTo(0, 9);
    expect(turnToward(10, 350, 0.5)).toBeCloseTo(0, 9);
    expect(turnToward(90, 180, 0.5)).toBeCloseTo(135, 9);
    expect(turnToward(90, 180, 1)).toBeCloseTo(180, 9);
  });

  it("moves the rider on between reports, briefly, never past the finish", () => {
    // 36 km/h = 10 m/s.
    expect(riderDistance(100, 36, 1000, 1500, 1000)).toBeCloseTo(105, 9);
    expect(riderDistance(100, 36, 1000, 9000, 1000)).toBeCloseTo(115, 9);
    expect(riderDistance(995, 36, 1000, 2000, 1000)).toBe(1000);
    expect(riderDistance(100, 36, 2000, 1000, 1000)).toBe(100);
  });
});

describe("followRider", () => {
  const FRAME = 1 / 60;
  /** A ride played to the follower: `reports` as [when it came, s; the course's metres; km/h], frames at `fps`. */
  function played(reports: [number, number, number][], seconds: number, fps = 60) {
    let shown: Followed | null = null;
    const speeds: number[] = [];
    let ahead = 0;
    let back = 0;
    let last = reports[0];
    for (let frame = 0; frame <= seconds * fps; frame++) {
      const now = frame / fps;
      for (const report of reports) if (report[0] <= now) last = report;
      const target = riderDistance(last[1], last[2], last[0] * 1000, now * 1000, 1e9);
      const before: number = shown?.at ?? target;
      shown = followRider(shown, target, riderSpeed(last[2], last[0] * 1000, now * 1000), 1 / fps);
      speeds.push(shown.speed);
      ahead = Math.max(ahead, shown.at - target);
      back = Math.max(back, before - shown.at);
    }
    return { shown: shown!, speeds, steps: speeds.slice(1).map((v, i) => Math.abs(v - speeds[i])), ahead, back };
  }

  it("says the speed the ride's place goes at: the report's while it is ridden on from, none once it is held", () => {
    expect(riderSpeed(36, 1000, 1000)).toBe(36);
    expect(riderSpeed(36, 1000, 2499)).toBe(36);
    expect(riderSpeed(36, 1000, 2500)).toBe(0);
    expect(riderSpeed(36, 1000, 9000)).toBe(0);
    // As long as the place is moved on, and no longer.
    expect(riderDistance(100, 36, 1000, 2499, 1000)).toBeLessThan(riderDistance(100, 36, 1000, 2500, 1000));
    expect(riderDistance(100, 36, 1000, 2500, 1000)).toBe(riderDistance(100, 36, 1000, 9000, 1000));
    expect(riderSpeed(36, 1000, 1400, 0.3)).toBe(0);
  });

  it("stops a few metres on when the reports stop coming, and stays (#472)", () => {
    for (const kmh of [20, 40, 60]) {
      // The last report, then half a minute of nothing.
      const ride = played([[0, 1000, kmh]], 30);
      // The place is held 1.5 s on; the rider brakes past it by some 0.4 s of their speed, and never comes back.
      expect(ride.ahead).toBeGreaterThan(0.2 * (kmh / 3.6));
      expect(ride.ahead).toBeLessThan(0.45 * (kmh / 3.6));
      expect(ride.back).toBe(0);
      expect(ride.shown.speed).toBe(0);
      expect(ride.shown.at - (1000 + 1.5 * (kmh / 3.6))).toBeLessThan(0.45 * (kmh / 3.6));
    }
  });

  it("starts at the target at the report's speed, and goes to a far one at once", () => {
    expect(followRider(null, 500, 36, 0.016)).toEqual({ at: 500, speed: 10 });
    expect(followRider({ at: 100, speed: 3 }, 500, 36, 0.016)).toEqual({ at: 500, speed: 10 });
    expect(followRider({ at: 500, speed: 3 }, 100, 18, 0.016)).toEqual({ at: 100, speed: 5 });
  });

  it("moves on at the ride's speed when the report agrees", () => {
    // 36 km/h is 10 m/s: a tenth of a second is a metre.
    const next = followRider({ at: 100, speed: 10 }, 101, 36, 0.1);
    expect(next.at).toBeCloseTo(101, 9);
    expect(next.speed).toBeCloseTo(10, 9);
    // A steady ride, reported on the second: the rider is where the reports say, at their speed.
    const steady = played(Array.from({ length: 20 }, (_, s): [number, number, number] => [s, 100 + s * 5, 18]), 19.5);
    expect(steady.shown.at).toBeCloseTo(100 + 19.5 * 5, 6);
    expect(Math.max(...steady.speeds)).toBeCloseTo(5, 6);
    expect(Math.min(...steady.speeds)).toBeCloseTo(5, 6);
  });

  it("rides evenly through reports that come early and late (#472)", () => {
    // 16 km/h, a report a second of the ride: but they come 0.75 s or 1.25 s apart, as they do.
    const v = 16 / 3.6;
    let when = 0;
    const reports = Array.from({ length: 40 }, (_, s): [number, number, number] => {
      const report: [number, number, number] = [when, 700 + s * v, 16];
      when += s % 2 === 0 ? 0.75 : 1.25;
      return report;
    });
    const ride = played(reports, 38);
    // A late report puts the target over a metre back, an early one as far on. The rider keeps their speed within a tenth.
    expect(Math.min(...ride.speeds)).toBeGreaterThan(v * 0.9);
    expect(Math.max(...ride.speeds)).toBeLessThan(v * 1.1);
    // And changes it gently: under 1 m/s² at any frame, where following the place took 3 m/s off in one.
    expect(Math.max(...ride.steps) / FRAME).toBeLessThan(1);
    // On average the rider is where the ride is.
    expect(Math.abs(ride.shown.at - (700 + 38 * v))).toBeLessThan(1.5);
  });

  it("takes a new speed in about a second, with no leap past it (#472)", () => {
    // 15 km/h, then 19: the reports on the second, each a second's ride on from the last at the mean of the two speeds.
    const reports: [number, number, number][] = [];
    let at = 0;
    for (let s = 0; s < 12; s++) {
      const kmh = s < 4 ? 15 : 19;
      reports.push([s, at, kmh]);
      at += (s + 1 < 4 ? 15 : s + 1 === 4 ? 17 : 19) / 3.6;
    }
    const ride = played(reports, 11);
    // The reports ran a little ahead while the speed was taken: made up at a twentieth over it at most.
    expect(Math.max(...ride.speeds)).toBeLessThan((19 / 3.6) * 1.05);
    expect(ride.speeds[4 * 60 + 30]).toBeGreaterThan(15 / 3.6 + 0.5);
    expect(ride.speeds[5 * 60 + 30]).toBeGreaterThan(18 / 3.6);
    expect(Math.abs(ride.shown.speed - 19 / 3.6)).toBeLessThan(0.1);
    // No frame's speed steps: the change is spread.
    expect(Math.max(...ride.steps) / FRAME).toBeLessThan(2.5);
  });

  it("never rolls the rider back, and holds one who stands", () => {
    // The report is behind: the rider slows and goes on; one who stands stays.
    let shown: Followed = { at: 100, speed: 10 };
    for (let frame = 0; frame < 120; frame++) {
      const next = followRider(shown, 97, 36, FRAME);
      expect(next.at).toBeGreaterThan(shown.at);
      shown = next;
    }
    expect(followRider({ at: 100, speed: 0 }, 97, 0, FRAME)).toEqual({ at: 100, speed: 0 });
    // Far behind and told to stand: no speed under zero.
    let held: Followed = { at: 100, speed: 1 };
    for (let frame = 0; frame < 600; frame++) {
      const next = followRider(held, 80, 0, FRAME);
      expect(next.speed).toBeGreaterThanOrEqual(0);
      expect(next.at).toBeGreaterThanOrEqual(held.at);
      held = next;
    }
    expect(held.speed).toBe(0);
  });

  it("brakes a rider whose ride has stopped within a few metres, as a rider does", () => {
    let shown: Followed = { at: 100, speed: 8 };
    for (let frame = 0; frame < 600; frame++) shown = followRider(shown, 100, 0, FRAME);
    expect(shown.speed).toBe(0);
    expect(shown.at).toBeGreaterThan(101);
    expect(shown.at).toBeLessThan(105);
  });

  it("rides the same at 30 frames a second as at 120", () => {
    const reports: [number, number, number][] = [[0, 0, 20], [0.8, 5.6, 26], [2.1, 13, 22], [3, 18.6, 22]];
    const slow = played(reports, 4, 30).shown;
    const fast = played(reports, 4, 120).shown;
    expect(Math.abs(slow.at - fast.at)).toBeLessThan(0.1);
    expect(Math.abs(slow.speed - fast.speed)).toBeLessThan(0.1);
  });

  it("eases a jump of 20 m, which is a late report and not a new place", () => {
    expect(followRider({ at: 100, speed: 10 }, 120, 36, FRAME).at).toBeLessThan(100.3);
    expect(followRider({ at: 100, speed: 10 }, 141, 36, FRAME).at).toBe(141);
    // Up to 40 m it is eased, either way.
    expect(followRider({ at: 100, speed: 10 }, 139.9, 36, FRAME).at).toBeLessThan(100.3);
    expect(followRider({ at: 100, speed: 10 }, 60.1, 36, FRAME).at).toBeLessThan(100.3);
    expect(followRider({ at: 100, speed: 10 }, 59.9, 36, FRAME).at).toBe(59.9);
  });

  it("makes up a gap of 3 m in seconds, not in frames and not in a minute", () => {
    // The ride is 3 m ahead of the rider shown, both at 10 m/s.
    const gap = (seconds: number) => {
      let shown: Followed = { at: 100, speed: 10 };
      for (let frame = 1; frame <= seconds * 60; frame++) shown = followRider(shown, 103 + frame * (10 / 60), 36, FRAME);
      return 103 + seconds * 10 - shown.at;
    };
    expect(gap(1)).toBeGreaterThan(2);
    expect(gap(3.5)).toBeGreaterThan(0.9);
    expect(gap(3.5)).toBeLessThan(1.6);
    expect(gap(10)).toBeLessThan(0.3);
    expect(gap(10)).toBeGreaterThan(0);
  });

  it("puts right a place that is no number", () => {
    expect(followRider({ at: NaN, speed: NaN }, 250, 18, FRAME)).toEqual({ at: 250, speed: 5 });
  });
});
