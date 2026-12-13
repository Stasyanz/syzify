import { describe, expect, it } from "vitest";
import type { CourseSample } from "../../lib/types";
import { bearing, headingAt, pointAt, riderDistance, turnShare, turnToward } from "./courseCamera";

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
