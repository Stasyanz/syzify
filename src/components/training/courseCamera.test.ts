import { describe, expect, it } from "vitest";
import type { CourseSample } from "../../lib/types";
import { bearing, followDistance, headingAt, pointAt, riderDistance, turnShare, turnToward } from "./courseCamera";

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

describe("followDistance", () => {
  it("starts at the target and goes to a far one at once", () => {
    expect(followDistance(null, 500, 36, 0.016)).toBe(500);
    expect(followDistance(100, 500, 36, 0.016)).toBe(500);
    expect(followDistance(500, 100, 36, 0.016)).toBe(100);
  });

  it("moves on at the ride's speed when the target agrees", () => {
    // 36 km/h is 10 m/s: a tenth of a second is a metre.
    expect(followDistance(100, 101, 36, 0.1)).toBeCloseTo(101, 9);
  });

  it("takes a report's jump over about a second, not in a frame", () => {
    // The rider sped up on a descent: the report is 3 m ahead of where they are shown.
    let shown = 100;
    let target = 103;
    const steps: number[] = [];
    for (let frame = 0; frame < 60; frame++) {
      const next = followDistance(shown, (target += 10 / 60), 36, 1 / 60);
      steps.push(next - shown);
      shown = next;
    }
    // No frame moves more than twice the speed's own step, and after a second the gap is nearly closed.
    expect(Math.max(...steps)).toBeLessThan((10 / 60) * 2);
    expect(target - shown).toBeLessThan(0.2);
    expect(target - shown).toBeGreaterThan(0);
  });

  it("never rolls the rider back", () => {
    // The report is behind: the rider waits, a slow one stands.
    expect(followDistance(100, 97, 36, 1 / 60)).toBeGreaterThan(100);
    expect(followDistance(100, 97, 0, 1 / 60)).toBe(100);
  });

  it("slows a rider whose report fell behind, and does not stop them", () => {
    // 36 km/h, then a report 1.7 m short of where the rider is drawn.
    let shown = 100;
    for (let frame = 0; frame < 12; frame++) {
      const next = followDistance(shown, 98.3, 30, 1 / 60);
      expect(next - shown).toBeGreaterThan(0.02);
      expect(next - shown).toBeLessThan(30 / 3.6 / 60);
      shown = next;
    }
  });

  it("eases a jump of 20 m, which is a late report and not a new place", () => {
    expect(followDistance(100, 120, 36, 1 / 60)).toBeLessThan(102);
    expect(followDistance(100, 141, 36, 1 / 60)).toBe(141);
  });
});
