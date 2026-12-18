import { expect, it } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { frameAt, toLat, toLon } from "./geo";
import { KNOT_MOST, KNOT_NEAR, knotsOf, untie } from "./knots";
import { STEP, layRoad, placeAt } from "./road";

type Point = [x: number, z: number];

/** A line through `corners`, a point every `every` metres of it. */
function line(corners: Point[], every = 1): Point[] {
  const out: Point[] = [corners[0]];
  for (let i = 1; i < corners.length; i++) {
    const [ax, az] = corners[i - 1];
    const [bx, bz] = corners[i];
    const steps = Math.max(1, Math.round(Math.hypot(bx - ax, bz - az) / every));
    for (let s = 1; s <= steps; s++) out.push([ax + ((bx - ax) * s) / steps, az + ((bz - az) * s) / steps]);
  }
  return out;
}
/** An arc about (cx, cz) of `radius`, from `from` to `to` radians (0 is east, a quarter turn on is north: −z). */
function arc(cx: number, cz: number, radius: number, from: number, to: number): Point[] {
  const steps = Math.max(2, Math.ceil((Math.abs(to - from) * radius) / 1));
  return Array.from({ length: steps + 1 }, (_, i): Point => {
    const a = from + ((to - from) * i) / steps;
    return [cx + radius * Math.cos(a), cz - radius * Math.sin(a)];
  });
}
/** The stations of a track: a point every 5 m of its own length, as the road has them. */
function stations(track: Point[]): { x: Float32Array; z: Float32Array } {
  const along = [0];
  for (let i = 1; i < track.length; i++) along.push(along[i - 1] + Math.hypot(track[i][0] - track[i - 1][0], track[i][1] - track[i - 1][1]));
  const n = Math.floor(along[along.length - 1] / STEP) + 1;
  const x = new Float32Array(n);
  const z = new Float32Array(n);
  let at = 0;
  for (let i = 0; i < n; i++) {
    const s = i * STEP;
    while (at < along.length - 2 && along[at + 1] < s) at++;
    const t = (s - along[at]) / (along[at + 1] - along[at] || 1);
    x[i] = track[at][0] + (track[at + 1][0] - track[at][0]) * t;
    z[i] = track[at][1] + (track[at + 1][1] - track[at][1]) * t;
  }
  return { x, z };
}
/** The nearest that two stations at least three apart come, and at most `most` apart, metres. */
function nearest(x: Float32Array, z: Float32Array, most = KNOT_MOST): number {
  let least = Infinity;
  for (let i = 0; i < x.length; i++) for (let j = i + 3; j <= Math.min(x.length - 1, i + most); j++) least = Math.min(least, Math.hypot(x[j] - x[i], z[j] - z[i]));
  return least;
}
/** The sharpest turn from one station's step to the next, degrees. */
function sharpest(x: Float32Array, z: Float32Array): number {
  let most = 0;
  for (let i = 1; i < x.length - 1; i++) {
    const a = Math.atan2(z[i] - z[i - 1], x[i] - x[i - 1]);
    const b = Math.atan2(z[i + 1] - z[i], x[i + 1] - x[i]);
    if (Math.hypot(x[i] - x[i - 1], z[i] - z[i - 1]) < 1e-6 || Math.hypot(x[i + 1] - x[i], z[i + 1] - z[i]) < 1e-6) continue;
    most = Math.max(most, Math.abs(((b - a + 3 * Math.PI) % (2 * Math.PI)) - Math.PI));
  }
  return (most * 180) / Math.PI;
}
/** The steps from station to station, metres. */
const steps = (x: Float32Array, z: Float32Array) => Array.from({ length: x.length - 1 }, (_, i) => Math.hypot(x[i + 1] - x[i], z[i + 1] - z[i]));

/** East along z = 0; at 400 m aside to the right 40 m, a loop there, back by nearly the same way, and on east. */
const STOP: Point[] = [
  ...line([[0, 0], [400, 0], [404, 38]]),
  ...arc(404, 46, 8, Math.PI / 2, Math.PI / 2 - 2 * Math.PI),
  ...line([[404, 38], [407, 20], [403, 2], [406, 0], [1000, 0]]),
];
/** East, a ride 45 m up a side road and back down it, and on east. */
const SPUR: Point[] = line([[0, 0], [300, 0], [301, -45], [303, -46], [304, 0], [900, 0]]);
/** East, a full circle 7 m in radius to the left, and on east. */
const LOOP: Point[] = [...line([[0, 0], [300, 0]]), ...arc(300, -7, 7, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI), ...line([[300, 0], [800, 0]])];

it("finds a knot where the rider stopped: aside, a loop, back and on (#471)", () => {
  for (const [name, track, from, to] of [["stop", STOP, 400, 406], ["spur", SPUR, 300, 304], ["loop", LOOP, 300, 300]] as const) {
    const { x, z } = stations(track);
    const knots = knotsOf(x, z);
    expect([name, knots.length]).toEqual([name, 1]);
    const [a, b] = knots[0];
    // It begins where the track leaves the road and ends where it is back on it, give or take a station or two.
    expect(Math.abs(x[a] - from)).toBeLessThan(11);
    expect(Math.abs(z[a])).toBeLessThan(KNOT_NEAR);
    expect(Math.abs(x[b] - to)).toBeLessThan(11);
    expect(Math.abs(z[b])).toBeLessThan(KNOT_NEAR);
    // Its two ends are on the road, a few steps of it apart at the most.
    expect(Math.hypot(x[b] - x[a], z[b] - z[a])).toBeLessThan(KNOT_NEAR + 2 * STEP);
    expect(b - a).toBeGreaterThan(5);
  }
});

it("lays the road straight across a knot, and spreads the knot's metres along it (#471)", () => {
  for (const [name, track] of [["stop", STOP], ["spur", SPUR], ["loop", LOOP]] as const) {
    const { x, z } = stations(track);
    const n = x.length;
    expect(nearest(x, z)).toBeLessThan(KNOT_NEAR);
    const [[a, b]] = knotsOf(x, z);
    const across = Math.hypot(x[b] - x[a], z[b] - z[a]);
    const [[from, to]] = untie(x, z);
    expect([from, to]).toEqual([a, b]);
    // The road is the straight one: east along z = 0, every station on from the last.
    for (let i = 0; i < n; i++) expect([name, i, Math.abs(z[i]) < 2.5]).toEqual([name, i, true]);
    for (let i = 1; i < n; i++) expect(x[i]).toBeGreaterThan(x[i - 1]);
    expect(sharpest(x, z)).toBeLessThan(25);
    // No station stands on another: the knot's metres are shared over a stretch each side, evenly.
    const taken = steps(x, z);
    const short = taken.filter((s) => s < STEP - 0.01);
    expect(Math.min(...taken)).toBeGreaterThan(STEP * 0.75);
    expect(Math.max(...taken)).toBeLessThan(STEP + 0.01);
    expect(Math.max(...short) - Math.min(...short)).toBeLessThan(0.05);
    // Over five lengths of the knot, no more; the road before and after is where it was.
    expect(short.length).toBe(5 * (to - from));
    expect(x[0]).toBe(0);
    expect(x[from - 2 * (to - from) - 1]).toBeCloseTo((from - 2 * (to - from) - 1) * STEP, 3);
    // The road is as much shorter as the knot was long.
    const lost = (n - 1) * STEP - taken.reduce((sum, s) => sum + s, 0);
    expect(lost).toBeGreaterThan((to - from) * STEP - across - 1);
    expect(lost).toBeLessThan((to - from) * STEP - across + 1);
  }
});

it("leaves a road's own turns alone: hairpins, stacked switchbacks, a course that turns back where it came from (#471)", () => {
  const hairpin = (radius: number): Point[] => [...line([[0, 0], [150, 0]]), ...arc(150, -radius, radius, -Math.PI / 2, Math.PI / 2), ...line([[150, -2 * radius], [0, -2 * radius]])];
  for (const radius of [3.2, 4, 6, 10]) {
    const { x, z } = stations(hairpin(radius));
    expect([radius, knotsOf(x, z)]).toEqual([radius, []]);
  }
  // Five legs 10 m apart, a hairpin at each end: a mountain's side.
  const stacked: Point[] = [];
  for (let leg = 0; leg < 5; leg++) {
    const y = -10 * leg;
    stacked.push(...(leg % 2 === 0 ? [...line([[0, y], [120, y]]), ...arc(120, y - 5, 5, -Math.PI / 2, Math.PI / 2)] : [...line([[120, y], [0, y]]), ...arc(0, y - 5, 5, -Math.PI / 2, (-3 * Math.PI) / 2)]));
  }
  const up = stations(stacked);
  expect(knotsOf(up.x, up.z)).toEqual([]);
  // Out 400 m and back along the same road, 3 m aside: the far end is the course's own, however near its two ways are.
  const back = stations([...line([[0, 0], [400, 0]]), ...arc(400, -1.5, 1.5, -Math.PI / 2, Math.PI / 2), ...line([[400, -3], [0, -3]])]);
  expect(nearest(back.x, back.z)).toBeLessThan(KNOT_NEAR);
  expect(knotsOf(back.x, back.z)).toEqual([]);
  const before = back.x.slice();
  expect(untie(back.x, back.z)).toEqual([]);
  expect(Array.from(back.x)).toEqual(Array.from(before));
  // A straight road, and one too short to hold a knot.
  expect(knotsOf(new Float32Array([0, 5, 10, 15, 20, 25]), new Float32Array(6))).toEqual([]);
  expect(knotsOf(new Float32Array([0, 5]), new Float32Array(2))).toEqual([]);
  // Two passes of one place far apart along the course: a lap, and no knot.
  const lap = stations([...line([[0, 0], [200, 0], [200, -200], [0, -200], [0, 0], [200, 0]])]);
  expect(knotsOf(lap.x, lap.z)).toEqual([]);
});

it("takes a knot at the course's start and one at its end, and two that follow each other (#471)", () => {
  // The rider rode about the start before going: no way in to read.
  const start = stations([...arc(0, -6, 6, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI), ...line([[0, 0], [300, 0]])]);
  const [[a, b]] = untie(start.x, start.z);
  expect(a).toBe(0);
  expect(b).toBeGreaterThan(5);
  for (let i = 1; i < start.x.length; i++) expect(start.x[i]).toBeGreaterThan(start.x[i - 1] - 1e-6);
  expect(Math.max(...Array.from(start.z).map(Math.abs))).toBeLessThan(1);
  // And about the finish.
  const end = stations([...line([[0, 0], [300, 0]]), ...arc(300, -6, 6, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI)]);
  const last = end.x.length - 1;
  const found = untie(end.x, end.z);
  expect(found.length).toBe(1);
  expect(found[0][1]).toBeGreaterThan(last - 2);
  expect(Math.max(...Array.from(end.z).map(Math.abs))).toBeLessThan(6);
  expect(Number.isNaN(end.x[last])).toBe(false);
  // Two knots 40 m apart: each is laid straight, neither undoes the other.
  const two = stations([
    ...line([[0, 0], [300, 0]]),
    ...arc(300, -7, 7, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI),
    ...line([[300, 0], [340, 0]]),
    ...arc(340, 7, 7, Math.PI / 2, Math.PI / 2 - 2 * Math.PI),
    ...line([[340, 0], [800, 0]]),
  ]);
  expect(untie(two.x, two.z).length).toBe(2);
  expect(Math.max(...Array.from(two.z).map(Math.abs))).toBeLessThan(2.5);
  for (let i = 1; i < two.x.length; i++) expect(two.x[i]).toBeGreaterThan(two.x[i - 1]);
  expect(Math.min(...steps(two.x, two.z))).toBeGreaterThan(STEP * 0.5);
  expect(knotsOf(two.x, two.z)).toEqual([]);
  // A small one and then a long one: they are given in the course's order, and each laid straight in its turn.
  const later = stations([
    ...line([[0, 0], [300, 0]]),
    ...arc(300, -4, 4, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI),
    ...line([[300, 0], [400, 0], [402, 44], [404, 45], [405, 0], [900, 0]]),
  ]);
  const both = knotsOf(later.x, later.z);
  expect(both.length).toBe(2);
  expect(both[0][0]).toBeLessThan(both[1][0]);
  expect(both[1][1] - both[1][0]).toBeGreaterThan(both[0][1] - both[0][0]);
  untie(later.x, later.z);
  expect(Math.max(...Array.from(later.z).map(Math.abs))).toBeLessThan(2.5);
  for (let i = 1; i < later.x.length; i++) expect(later.x[i]).toBeGreaterThan(later.x[i - 1]);
  expect(Math.min(...steps(later.x, later.z))).toBeGreaterThan(STEP * 0.7);
});

it("gives a road with no knot in it: the course's distance finds its place before the knot, in it and after (#471)", () => {
  const f = frameAt(45, 7);
  let d = 0;
  const course: CourseSample[] = STOP.map(([x, z], i) => {
    if (i > 0) d += Math.hypot(x - STOP[i - 1][0], z - STOP[i - 1][1]);
    return { distance_m: d, lat: toLat(f, z), lon: toLon(f, x), elevation_m: 100 + d * 0.01, grade_pct: 1 };
  });
  const road = layRoad(course, f);
  // As long as the course, a station every 5 m of it: the ride's distance is the ride's.
  expect(road.n).toBe(Math.floor(d / STEP) + 1);
  expect(nearest(road.x, road.z)).toBeGreaterThan(KNOT_NEAR);
  expect(sharpest(road.x, road.z)).toBeLessThan(15);
  expect(Math.max(...Array.from(road.z).map(Math.abs))).toBeLessThan(2.5);
  // Every station has a side to it: the road is nowhere pinched.
  for (let i = 0; i < road.n; i++) expect(Math.hypot(road.nx[i], road.nz[i])).toBeCloseTo(1, 5);
  // The rider goes on all the way, never back and never by a leap: slower through the knot, and not standing.
  let last = placeAt(road, 0);
  for (let at = 1; at <= (road.n - 1) * STEP; at += 1) {
    const here = placeAt(road, at);
    expect(here.x - last.x).toBeGreaterThan(0.7);
    expect(here.x - last.x).toBeLessThan(1.01);
    expect(here.fx).toBeGreaterThan(0.99);
    last = here;
  }
  // Before the knot's stretch and after it the rider is where the course is; the heights are the course's by its distance all through.
  expect(placeAt(road, 100).x).toBeCloseTo(100, 0);
  expect(placeAt(road, d - 100).x).toBeCloseTo(900, 0);
  expect(placeAt(road, 450).y).toBeCloseTo(104.5, 1);
});

/** Numbers from −1 to 1, the same every run. */
function noise(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}
/** A track as a receiver has it: a point every 5 m (a second of riding), each up to `amp` metres off, each way. */
function recorded(track: Point[], amp: number, seed: number): Point[] {
  const off = noise(seed);
  return track.filter((_, i) => i % 5 === 0 || i === track.length - 1).map(([x, z]): Point => [x + off() * amp, z + off() * amp]);
}
/** A mountain's side: `legs` of `long` metres, `gap` apart, a hairpin at each end. */
function switchbacks(legs: number, gap: number, long = 100): Point[] {
  const out: Point[] = [];
  for (let leg = 0; leg < legs; leg++) {
    const y = -gap * leg;
    const r = gap / 2;
    out.push(...(leg % 2 === 0 ? [...line([[0, y], [long, y]]), ...arc(long, y - r, r, -Math.PI / 2, Math.PI / 2)] : [...line([[long, y], [0, y]]), ...arc(0, y - r, r, -Math.PI / 2, (-3 * Math.PI) / 2)]));
  }
  return out;
}

it("leaves a short lap ridden many times as it is: a track, a block, a road that crosses itself (#471)", () => {
  // 300 m in, eight laps of 250 m, 300 m on: every lap comes back to itself within 300 m of the course, going the same way.
  for (const round of [250, 290, 120]) {
    const r = round / (2 * Math.PI);
    const laps: Point[] = [...line([[-300, 0], [0, 0]])];
    for (let lap = 0; lap < 8; lap++) laps.push(...arc(0, -r, r, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI));
    laps.push(...line([[0, 0], [300, 0]]));
    const { x, z } = stations(laps);
    expect([round, knotsOf(x, z)]).toEqual([round, []]);
    // And nothing but laps: the course begins and ends in them.
    const only: Point[] = [];
    for (let lap = 0; lap < 10; lap++) only.push(...arc(0, -r, r, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI));
    const o = stations(only);
    expect([round, knotsOf(o.x, o.z)]).toEqual([round, []]);
  }
  // Round a block 60 m a side, over its own way, and on.
  const block = stations(line([[0, 0], [300, 0], [300, -60], [240, -60], [240, 0], [240, 140]]));
  expect(knotsOf(block.x, block.z)).toEqual([]);
  const round = stations(line([[0, 0], [300, 0], [300, -60], [240, -60], [240, 0], [300, 0], [500, 0]]));
  expect(knotsOf(round.x, round.z)).toEqual([]);
  // A road that crosses itself square 200 m on.
  const cross = stations(line([[0, 0], [300, 0], [300, -50], [250, -50], [250, 200]]));
  expect(knotsOf(cross.x, cross.z)).toEqual([]);
  // A lollipop: out, a loop of 230 m, and back the way it came.
  const pop = stations([...line([[0, 0], [300, 0]]), ...arc(300 + 36.6, 0, 36.6, Math.PI, -Math.PI), ...line([[300, 0], [0, 0]])]);
  expect(knotsOf(pop.x, pop.z)).toEqual([]);
});

it("leaves a mountain's switchbacks alone as a receiver records them, legs 6 m apart and wider (#471)", () => {
  for (const gap of [6, 7, 8, 9, 12]) {
    for (const amp of [0.5, 1, 2]) {
      let taken = 0;
      for (let seed = 1; seed <= 40; seed++) {
        const { x, z } = stations(recorded(switchbacks(6, gap), amp, seed * 7919 + gap));
        if (knotsOf(x, z).length > 0) taken++;
      }
      expect([gap, amp, taken]).toEqual([gap, amp, 0]);
    }
  }
  // Short legs, where two of them are no farther off than a rider's ride aside: 10 m apart none is taken.
  for (const long of [30, 40, 50, 60]) {
    for (const amp of [0.5, 1, 2]) {
      for (let seed = 1; seed <= 40; seed++) {
        const side: Point[] = [...line([[-200, 0], [0, 0]]), ...switchbacks(8, 10, long), ...line([[0, -80], [200, -80]])];
        const { x, z } = stations(recorded(side, amp, seed * 7919 + long));
        expect([long, amp, seed, knotsOf(x, z)]).toEqual([long, amp, seed, []]);
      }
    }
  }
  // 7 and 8 m apart, a metre or two off: a few in a hundred. Without the way in being straight, or the way out being on
  // the way in's line, two metres off it is one in ten and more.
  for (const gap of [7, 8]) {
    for (const amp of [1, 2]) {
      let taken = 0;
      for (const long of [30, 40, 50, 60]) {
        for (let seed = 1; seed <= 50; seed++) {
          const side: Point[] = [...line([[-200, 0], [0, 0]]), ...switchbacks(8, gap, long), ...line([[0, -8 * gap], [200, -8 * gap]])];
          const { x, z } = stations(recorded(side, amp, seed * 7919 + long));
          if (knotsOf(x, z).length > 0) taken++;
        }
      }
      expect([gap, amp, taken < 12]).toEqual([gap, amp, true]);
    }
  }
  // One hairpin, tight and wide, with the road going on a long way each side.
  for (const radius of [3, 4, 6, 10]) {
    for (let seed = 1; seed <= 40; seed++) {
      const turn: Point[] = [...line([[0, 0], [200, 0]]), ...arc(200, -radius, radius, -Math.PI / 2, Math.PI / 2), ...line([[200, -2 * radius], [0, -2 * radius]])];
      const { x, z } = stations(recorded(turn, 1.5, seed * 104729 + radius));
      expect([radius, seed, knotsOf(x, z)]).toEqual([radius, seed, []]);
    }
  }
});

it("finds a rider's stop as a receiver records it, and one where the rider only stood (#471)", () => {
  for (const [name, track] of [["stop", STOP], ["spur", SPUR], ["loop", LOOP]] as const) {
    for (const amp of [0.5, 1, 1.5]) {
      let whole = 0;
      for (let seed = 1; seed <= 40; seed++) {
        const { x, z } = stations(recorded(track, amp, seed * 31337));
        untie(x, z);
        // The road is whole: it goes on east and nowhere comes near itself.
        let onward = true;
        for (let i = 1; i < x.length; i++) if (x[i] < x[i - 1] - 3) onward = false;
        if (onward && Math.max(...Array.from(z).map(Math.abs)) < 6) whole++;
      }
      expect([name, amp, whole]).toEqual([name, amp, 40]);
    }
  }
  // A receiver that stood still gave one place ten times over: a knot from the road before it to the road after, with
  // no way read from within it; laid out, no station is on another.
  const frozen = new Float32Array(40).map((_, i) => (i < 15 ? i * 5 : i < 25 ? 70 : (i - 10) * 5));
  const still = new Float32Array(40);
  const [[from, to]] = untie(frozen, still);
  expect(from).toBeLessThan(15);
  expect(to).toBeGreaterThan(23);
  expect(Math.min(...steps(frozen, still))).toBeGreaterThan(2.5);
  // Stood ten minutes at one place: the track wanders 4 m about it for 100 m of its own length.
  const off = noise(5);
  const stood: Point[] = [...line([[0, 0], [300, 0]])];
  for (let i = 0; i < 50; i++) stood.push([300 + off() * 4, off() * 4]);
  stood.push(...line([[300, 0], [700, 0]]));
  const s = stations(stood);
  expect(untie(s.x, s.z).length).toBeGreaterThan(0);
  expect(nearest(s.x, s.z)).toBeGreaterThan(3);
  for (let i = 1; i < s.x.length; i++) expect(s.x[i]).toBeGreaterThan(s.x[i - 1] - 3);
});
