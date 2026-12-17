import { expect, it } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { frameAt, toLat, toLon } from "./geo";
import { RoadIndex, STEP, blur, layRoad, placeAt, settle, smooth } from "./road";

const f = frameAt(45, 7);
/** A course through the frame's (x, z) points, metres, with heights. */
function course(points: [number, number, number][], from = 0): CourseSample[] {
  let d = from;
  return points.map(([x, z, y], i) => {
    if (i > 0) d += Math.hypot(x - points[i - 1][0], z - points[i - 1][1]);
    return { distance_m: d, lat: toLat(f, z), lon: toLon(f, x), elevation_m: y, grade_pct: 0 };
  });
}

it("smooths a corner and holds the ends (#434)", () => {
  const v = Float32Array.from([0, 0, 0, 8, 0, 0, 0]);
  smooth(v, 1);
  expect([...v]).toEqual([0, 0, 2, 4, 2, 0, 0]);
  const ends = Float32Array.from([5, 0, 0, 0, 9]);
  smooth(ends, 3);
  expect(ends[0]).toBe(5);
  expect(ends[4]).toBe(9);
});

it("blurs by a running mean, narrower at the ends", () => {
  const flat = new Float32Array(50).fill(7);
  blur(flat, 6);
  expect(Math.max(...flat) - Math.min(...flat)).toBeLessThan(1e-4);
  const spike = new Float32Array(41);
  spike[20] = 100;
  blur(spike, 4);
  // The same sum, spread: the peak is low and where it was.
  expect(spike.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 3);
  expect(spike.indexOf(Math.max(...spike))).toBe(20);
  expect(spike[20]).toBeLessThan(12);
});

it("lays a station every 5 m of the course, from the course's own start", () => {
  // 100 m east, then 100 m north, climbing 10 m; the course's distances start at 40.
  const road = layRoad(course([[0, 0, 100], [100, 0, 105], [100, -100, 110]], 40), f);
  expect(road.n).toBe(41);
  expect(road.start).toBe(40);
  expect(road.x[0]).toBeCloseTo(0, 3);
  expect(road.x[10]).toBeCloseTo(50, 2);
  expect(road.z[10]).toBeCloseTo(0, 2);
  expect(road.elevation[10]).toBeCloseTo(102.5, 2);
  // Going east the left is north (−z); going north it is west (−x).
  expect(road.nx[5]).toBeCloseTo(0, 3);
  expect(road.nz[5]).toBeCloseTo(-1, 3);
  expect(road.nx[35]).toBeCloseTo(-1, 3);
  expect(road.nz[35]).toBeCloseTo(0, 3);
  // The corner is rounded: its station is inside the turn, not on the corner.
  expect(road.x[20]).toBeLessThan(99);
  expect(road.z[20]).toBeLessThan(-1);
  // A course too short for two stations still has two.
  expect(layRoad(course([[0, 0, 0], [2, 0, 0]]), f).n).toBe(2);
});

it("settles the road onto the terrain and keeps its grades", () => {
  const road = layRoad(course([[0, 0, 500], [2000, 0, 600]]), f);
  // The terrain is 30 m above the track everywhere (a barometer's offset),
  // with a 4 m bump the track did not record.
  settle(road, (x) => 530 + x * 0.05 + (x > 1000 && x < 1020 ? 4 : 0));
  expect(road.y[100] - road.elevation[100]).toBeCloseTo(30, 0);
  // The bump is averaged away: the road does not jump with it.
  expect(Math.abs(road.y[202] - road.y[200] - 0.5)).toBeLessThan(0.05);
  // 5 % all the way, as the course has it.
  expect((road.y[300] - road.y[100]) / (200 * STEP)).toBeCloseTo(0.05, 3);
});

it("carries the last known offset over a stretch with no terrain", () => {
  const road = layRoad(course([[0, 0, 500], [1000, 0, 500]]), f);
  settle(road, (x) => (x < 300 ? 520 : NaN));
  expect(road.y[190]).toBeCloseTo(520, 1);
  // Nothing known at all: the course's own heights.
  const bare = layRoad(course([[0, 0, 500], [1000, 0, 500]]), f);
  settle(bare, () => NaN);
  expect(bare.y[50]).toBeCloseTo(500, 3);
});

it("finds a place on the road by the course's distance", () => {
  const road = layRoad(course([[0, 0, 100], [1000, 0, 200]], 40), f);
  const p = placeAt(road, 40 + 502.5);
  expect(p.x).toBeCloseTo(502.5, 2);
  expect(p.y).toBeCloseTo(150.25, 2);
  // Forward is east.
  expect(p.fx).toBeCloseTo(1, 3);
  expect(p.fz).toBeCloseTo(0, 3);
  // Before the start and past the end it holds the ends.
  expect(placeAt(road, 0).x).toBeCloseTo(0, 2);
  expect(placeAt(road, 99_999).x).toBeCloseTo(1000, 1);
});

it("finds the road's nearest point within reach, and its height there", () => {
  const road = layRoad(course([[0, 0, 100], [1000, 0, 200]]), f);
  const index = new RoadIndex(road);
  const near = index.nearest(502.5, 12, 28)!;
  expect(near.dist).toBeCloseTo(12, 2);
  expect(near.y).toBeCloseTo(150.25, 2);
  // Past the road's end the nearest is the end itself.
  expect(index.nearest(1010, 0, 28)!.dist).toBeCloseTo(10, 1);
  // Out of reach, and nowhere near.
  expect(index.nearest(500, 29, 28)).toBeNull();
  expect(index.nearest(500, 5000, 28)).toBeNull();
});

it("keeps a hairpin: smoothing moves the road no more than 1.5 m off the track", () => {
  // Up 200 m, round a turn 6 m in radius, back down beside it.
  const line: [number, number, number][] = [[0, 0, 0]];
  for (let x = 5; x <= 200; x += 5) line.push([x, 0, 0]);
  for (let a = 1; a < 8; a++) line.push([200 + 6 * Math.sin((a * Math.PI) / 8), -6 + 6 * Math.cos((a * Math.PI) / 8), 0]);
  for (let x = 200; x >= 0; x -= 5) line.push([x, -12, 0]);
  const road = layRoad(course(line), f);
  let farthest = 0;
  for (let i = 0; i < road.n; i++) farthest = Math.max(farthest, road.x[i]);
  // Left to itself the smoothing would pull the turn's tip back by metres.
  expect(farthest).toBeGreaterThan(203);
  // The two legs stay a road's width and more apart.
  const index = new RoadIndex(road);
  expect(index.nearest(100, -6, 28)!.dist).toBeGreaterThan(5.5);
});

it("gives between two legs a height that goes over from one to the other", () => {
  // Out east at 100 m, back west 16 m to the south at 110 m.
  const line: [number, number, number][] = [];
  for (let x = 0; x <= 300; x += 5) line.push([x, 0, 100]);
  for (let a = 1; a < 8; a++) line.push([300 + 8 * Math.sin((a * Math.PI) / 8), 8 - 8 * Math.cos((a * Math.PI) / 8), 100 + a * 1.25]);
  for (let x = 300; x >= 0; x -= 5) line.push([x, 16, 110]);
  const road = layRoad(course(line), f);
  const index = new RoadIndex(road);
  const at = (z: number) => index.nearest(100, z, 28)!;
  // On a leg: its own height, whatever the other's.
  expect(at(0).y).toBeCloseTo(100, 0);
  expect(at(16).y).toBeCloseTo(110, 0);
  // Halfway: the nearest leg's height jumps, the height among them does not.
  expect(at(7.9).y).toBeCloseTo(100, 0);
  expect(at(8.1).y).toBeCloseTo(110, 0);
  expect(at(7.9).among).toBeCloseTo(105, 0);
  expect(at(8.1).among).toBeCloseTo(105, 0);
  // And it leans to the leg that is nearer.
  expect(at(5).among).toBeLessThan(103.5);
  expect(at(11).among).toBeGreaterThan(106.5);
});

it("tells whether the road is within reach, near and far", () => {
  const road = layRoad(course([[0, 0, 100], [1000, 0, 200]]), f);
  const index = new RoadIndex(road);
  expect(index.within(500, 8, 9)).toBe(true);
  expect(index.within(500, 10, 9)).toBe(false);
  // Far reaches are by every fourth station: right to some 10 m.
  expect(index.within(500, 600, 615)).toBe(true);
  expect(index.within(500, 600, 590)).toBe(false);
  expect(index.within(1700, 0, 715)).toBe(true);
  expect(index.within(1700, 0, 690)).toBe(false);
  const seen: number[] = [];
  index.around(100, 30, 45, (station, d2) => {
    expect(station % 4).toBe(0);
    expect(d2).toBeLessThan(45 * 45);
    seen.push(station);
  });
  // Stations 16, 20 and 24 are at 80, 100 and 120 m.
  expect(seen.sort((a, b) => a - b)).toEqual([16, 20, 24]);
});

it("lays a road that goes nowhere without breaking: a course that stands in one place", () => {
  // 20 m of distance, all of it at one point (a track's noise, a ride begun at a stop).
  const pts: CourseSample[] = [0, 20].map((d) => ({ distance_m: d, lat: toLat(f, 0), lon: toLon(f, 0), elevation_m: 100, grade_pct: 0 }));
  const road = layRoad(pts, f);
  expect(road.n).toBe(5);
  for (let i = 0; i < road.n; i++) {
    expect(road.nx[i]).toBe(0);
    expect(Math.abs(road.nz[i])).toBe(0);
  }
  const near = new RoadIndex(road).nearest(3, 4, 28)!;
  expect(near.dist).toBeCloseTo(5, 5);
  expect(near.y).toBeCloseTo(100, 5);
  expect(near.among).toBeCloseTo(100, 5);
});

it("tells the road within a short reach between the stations of its coarse index", () => {
  const road = layRoad(course([[0, 0, 100], [1000, 0, 200]]), f);
  const index = new RoadIndex(road);
  // x = 510 is two stations on from one the coarse index holds: the fine one answers.
  expect(index.within(510, 8, 9)).toBe(true);
  expect(index.within(510, 10, 9)).toBe(false);
  expect(index.within(507, 31, 32)).toBe(true);
});

it("gives a start with no terrain the offset of the first height that comes", () => {
  const road = layRoad(course([[0, 0, 500], [600, 0, 500]]), f);
  // The terrain is known from 300 m on, 20 m over the course's heights.
  settle(road, (x) => (x >= 300 ? 520 : NaN));
  expect(road.y[0]).toBeCloseTo(520, 3);
  expect(road.y[road.n - 1]).toBeCloseTo(520, 3);
});
