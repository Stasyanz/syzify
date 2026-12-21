import { expect, it } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { frameAt, toLat, toLon } from "./geo";
import { STEP, layRoad, placeAt, settle, type Road } from "./road";
import { HIGH, MIN_RUN, RAMP, REACH, ownRuns, rejoin, valueAt } from "./twins";

type Point = [x: number, z: number, high: number];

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
/** A line through `corners`, a point every 5 m of it (a second of riding), each up to `amp` metres off, each way. */
function track(corners: Point[], amp = 0, seed = 1): Point[] {
  const off = noise(seed);
  const out: Point[] = [];
  for (let i = 1; i < corners.length; i++) {
    const [ax, az, ah] = corners[i - 1];
    const [bx, bz, bh] = corners[i];
    const steps = Math.max(1, Math.round(Math.hypot(bx - ax, bz - az) / 5));
    for (let s = i === 1 ? 0 : 1; s <= steps; s++) out.push([ax + ((bx - ax) * s) / steps + off() * amp, az + ((bz - az) * s) / steps + off() * amp, ah + ((bh - ah) * s) / steps]);
  }
  return out;
}
const f = frameAt(45, 7);
/** The road of a track, on a terrain that tells nothing: at the course's own heights. */
function roadOf(points: Point[]): Road {
  let d = 0;
  const course: CourseSample[] = points.map(([x, z, high], i) => {
    if (i > 0) d += Math.hypot(x - points[i - 1][0], z - points[i - 1][1]);
    return { distance_m: d, lat: toLat(f, z), lon: toLon(f, x), elevation_m: high, grade_pct: 0 };
  });
  const road = layRoad(course, f);
  settle(road, () => NaN);
  return road;
}
/** How many of a road's stations are all on an earlier pass's line, in part on it, and on their own. */
function count(road: Road): { all: number; part: number; own: number } {
  const joined = Array.from(road.joined);
  return { all: joined.filter((j) => j === 1).length, part: joined.filter((j) => j > 0 && j < 1).length, own: joined.filter((j) => j === 0).length };
}
/** From a place to the nearest of stations `from`…`to` of the road's line, metres. */
function offLine(road: Road, x: number, z: number, from: number, to: number): number {
  let least = Infinity;
  for (let j = from; j < to; j++) {
    const sx = road.x[j + 1] - road.x[j];
    const sz = road.z[j + 1] - road.z[j];
    const t = Math.min(1, Math.max(0, ((x - road.x[j]) * sx + (z - road.z[j]) * sz) / (sx * sx + sz * sz || 1)));
    least = Math.min(least, Math.hypot(road.x[j] + sx * t - x, road.z[j] + sz * t - z));
  }
  return least;
}

/** 1 km east, a turn about, and back `aside` metres to the south, `higher` metres higher. */
const thereAndBack = (aside: number, higher = 0, amp = 0, seed = 1) =>
  track([[0, 0, 100], [1000, 0, 100], [1003, aside / 2, 100 + higher / 2], [1000, aside, 100 + higher], [0, aside, 100 + higher]], amp, seed);

it("puts the way back on the way out's line: one road, and the rider on its other lane (#476)", () => {
  for (const [aside, amp] of [[3, 0], [9, 0], [12, 1.5], [6, 2]] as const) {
    const road = roadOf(thereAndBack(aside, 0, amp, aside * 31));
    const half = Math.floor(road.n / 2);
    // All of the way back but its first steps from the turn is on the way out's line.
    const { all, part } = count(road);
    expect([aside, all > half - 12]).toEqual([aside, true]);
    expect(part).toBeLessThan(2 * RAMP);
    for (let i = 0; i < half - 6; i++) expect(road.joined[i]).toBe(0);
    for (let i = half + 12; i < road.n; i++) {
      expect([aside, i, road.joined[i]]).toEqual([aside, i, 1]);
      expect(offLine(road, road.x[i], road.z[i], 0, half - 6)).toBeLessThan(0.01);
    }
    // The rider keeps 1.5 m to the right of the road's middle: coming back, the other side of the same line.
    const out = placeAt(road, 400);
    const back = placeAt(road, (road.n - 1) * STEP - 400);
    expect(out.fx).toBeGreaterThan(0.98);
    expect(back.fx).toBeLessThan(-0.98);
    const lane = (p: typeof out) => [p.x - p.fz * 1.5, p.z + p.fx * 1.5];
    expect(Math.hypot(lane(out)[0] - lane(back)[0], lane(out)[1] - lane(back)[1])).toBeGreaterThan(2.5);
    expect(offLine(road, back.x, back.z, 0, half - 6)).toBeLessThan(0.01);
    // And goes on evenly all the way back: never the other way, never by a leap.
    let last = placeAt(road, half * STEP + 80);
    for (let d = half * STEP + 81; d <= (road.n - 1) * STEP; d++) {
      const here = placeAt(road, d);
      const gone = Math.hypot(here.x - last.x, here.z - last.z);
      expect(gone).toBeLessThan(2.2);
      expect(last.x - here.x).toBeGreaterThan(-0.05);
      expect(here.fx).toBeLessThan(-0.9);
      last = here;
    }
    expect(placeAt(road, half * STEP + 80).x - last.x).toBeGreaterThan(900);
  }
});

it("draws the way back at the way out's height, whatever a barometer made of it (#476)", () => {
  // The way back recorded 3 m higher all along, and drifting: 0 at the turn, 4 m at the end.
  for (const course of [thereAndBack(8, 3), track([[0, 0, 100], [1000, 0, 100], [1003, 4, 100], [1000, 8, 100], [0, 8, 104]])]) {
    const road = roadOf(course);
    const half = Math.floor(road.n / 2);
    for (let i = half + 12; i < road.n; i++) {
      expect(road.joined[i]).toBe(1);
      expect(road.y[i]).toBeCloseTo(valueAt(road.y, road.twin[i]), 4);
      expect(road.y[i]).toBeCloseTo(100, 1);
    }
    // The course's own heights are the ride's, and stay.
    expect(road.elevation[road.n - 10]).toBeGreaterThan(102.5);
  }
});

it("puts a lap ridden again on the first lap's line, and a third pass on the first's too (#476)", () => {
  // Five laps of 1 km, each a metre off the last.
  const lap = (k: number): Point[] => [[k, k, 100], [300 + k, k, 100], [300 + k, 200 + k, 100], [k, 200 + k, 100]];
  const laps = roadOf(track([0, 1, 2, 3, 4].flatMap(lap)));
  const first = Math.round(laps.n / 5);
  const { all, part } = count(laps);
  expect(all).toBeGreaterThan(laps.n - first - 30);
  // One coming to the line, at the second lap's beginning: no lap after it leaves the line.
  expect(part).toBeLessThan(RAMP);
  for (let i = first + 20; i < laps.n; i++) {
    expect(laps.joined[i]).toBe(1);
    // On the first lap's line, whichever lap's stations it was found along; where the second lap was coming
    // to that line, on the second's way to it.
    expect(offLine(laps, laps.x[i], laps.z[i], 0, first + 20)).toBeLessThan(1.5);
  }
  // The rider goes the way the first lap went: the same lane.
  const once = placeAt(laps, 150);
  const again = placeAt(laps, 150 + 3 * (800 + Math.hypot(1, 199)));
  expect(again.fx).toBeGreaterThan(0.98);
  expect(Math.hypot(again.x - once.x, again.z - once.z)).toBeLessThan(8);
  expect(Math.abs(again.z - once.z)).toBeLessThan(0.01);
  // Out, back, and out again.
  const thrice = roadOf(track([[0, 0, 100], [800, 0, 100], [802, 3, 100], [800, 6, 100], [0, 6, 100], [-2, 0, 100], [0, -6, 100], [800, -6, 100]]));
  const third = Math.floor(thrice.n / 3);
  for (let i = third + 12; i < 2 * third - 12; i++) expect(thrice.joined[i]).toBe(1);
  for (let i = 2 * third + 14; i < thrice.n; i++) {
    expect([i, thrice.joined[i]]).toEqual([i, 1]);
    expect(Math.abs(thrice.z[i])).toBeLessThan(1.5);
    // It goes east again, as the first pass did: found along the second, which came back, it is not turned about.
    expect(-thrice.nz[i]).toBeGreaterThan(0.95);
  }
  // Out, back, out and back again, 800 m, each pass 4 m off the last: the fourth faces west, on the first's line.
  const four = roadOf(track([[0, 0, 100], [800, 0, 100], [802, 2, 100], [800, 4, 100], [0, 4, 100], [-2, 6, 100], [0, 8, 100], [800, 8, 100], [802, 10, 100], [800, 12, 100], [0, 12, 100]]));
  const quarter = Math.floor(four.n / 4);
  // But for its last steps, at a turn about that the first pass, beginning there, never made.
  for (let i = 3 * quarter + 20; i < four.n - 24; i++) {
    expect([i, four.joined[i]]).toEqual([i, 1]);
    expect(Math.abs(four.z[i])).toBeLessThan(1.5);
    expect(-four.nz[i]).toBeLessThan(-0.95);
  }
  for (let i = 2 * quarter + 20; i < 3 * quarter - 20; i++) expect(-four.nz[i]).toBeGreaterThan(0.95);
});

it("leaves another road alone: a mountain's legs, a bridge, a road beyond reach, a crossing, a short meeting (#476)", () => {
  const own = (points: Point[]) => {
    const road = roadOf(points);
    return count(road).own === road.n;
  };
  // A mountain's side as a receiver records it: legs 60 to 400 m long, 8 to 14 m apart, climbing 3 to 8 %.
  for (const long of [60, 120, 400]) {
    for (const gap of [8, 10, 14]) {
      for (const grade of [0.03, 0.05, 0.08]) {
        for (const amp of [0, 1, 2]) {
          const legs: Point[] = [];
          for (let k = 0; k < 6; k++) {
            const from = k % 2 === 0 ? 0 : long;
            legs.push([from, gap * k, 100 + k * long * grade], [long - from, gap * k, 100 + (k + 1) * long * grade]);
          }
          expect([long, gap, grade, amp, own(track(legs, amp, long + gap))]).toEqual([long, gap, grade, amp, true]);
        }
      }
    }
  }
  // Back over a bridge, 3 m to the side and a floor higher.
  expect(own(thereAndBack(3, HIGH + 3))).toBe(true);
  expect(count(roadOf(thereAndBack(3, HIGH - 1))).all).toBeGreaterThan(150);
  // Back by a road beyond reach.
  expect(own(thereAndBack(REACH + 4))).toBe(true);
  expect(count(roadOf(thereAndBack(REACH - 3))).all).toBeGreaterThan(150);
  // A road that crosses itself square, and one that meets itself for 100 m and parts.
  expect(own(track([[0, 0, 100], [600, 0, 100], [600, -300, 100], [300, -300, 100], [300, 300, 100]]))).toBe(true);
  expect(own(track([[0, 0, 100], [600, 0, 100], [600, 200, 100], [400, 4, 100], [300, 4, 100], [100, 200, 100]]))).toBe(true);
  // A straight road is no pass of itself, and a road of two stations is a road.
  expect(own(track([[0, 0, 100], [2000, 0, 100]]))).toBe(true);
  expect(own([[0, 0, 100], [6, 0, 100]])).toBe(true);
});

it("joins a pass of 150 m and longer, and comes to the line and leaves it over some steps (#476)", () => {
  // Out 1 km, back along it for `long` metres 5 m aside, and away to the south.
  const met = (long: number) => roadOf(track([[0, 0, 100], [1000, 0, 100], [1003, 2.5, 100], [1000, 5, 100], [1000 - long, 5, 100], [1000 - long - 150, 300, 100]]));
  expect(count(met((MIN_RUN - 8) * STEP)).all).toBe(0);
  const road = met(400);
  const { all } = count(road);
  expect(all).toBeGreaterThan(400 / STEP - 2 * RAMP - 12);
  expect(all).toBeLessThan(400 / STEP + 4);
  // Where it leaves the line the road is its own again, by even steps: no leap aside.
  const joined = Array.from(road.joined);
  const last = joined.lastIndexOf(1);
  for (let i = last + 1; i < last + RAMP; i++) {
    expect(joined[i]).toBeGreaterThan(0);
    expect(joined[i]).toBeLessThan(joined[i - 1]);
    expect(Math.hypot(road.x[i] - road.x[i - 1], road.z[i] - road.z[i - 1])).toBeLessThan(STEP + 1.5);
  }
  expect(joined[last + RAMP]).toBe(0);
  // Every station has a side to it.
  for (let i = 0; i < road.n; i++) expect(Math.hypot(road.nx[i], road.nz[i])).toBeCloseTo(1, 4);
});

it("tells which stretches have a road of their own to draw (#476)", () => {
  expect(ownRuns(new Float32Array(10), 2, 9)).toEqual([[2, 9]]);
  expect(ownRuns(new Float32Array(10).fill(1), 2, 9)).toEqual([]);
  // A stretch is drawn up to the first station all on the line and from the last: the asphalt meets the earlier pass's.
  const joined = new Float32Array([0, 0, 0.5, 1, 1, 1, 0.5, 0, 0, 1, 1]);
  expect(ownRuns(joined, 0, 10)).toEqual([[0, 3], [5, 9]]);
  expect(ownRuns(joined, 3, 5)).toEqual([]);
  expect(ownRuns(joined, 4, 6)).toEqual([[5, 6]]);
  // And reads a value between two stations.
  expect(valueAt([10, 20, 40], 0.5)).toBe(15);
  expect(valueAt([10, 20, 40], 2)).toBe(40);
  // A receiver that stood still gives stations with no way to read: they are on their own.
  const still = rejoin(new Float32Array(80).fill(5), new Float32Array(80).fill(5), new Float32Array(80));
  expect(Array.from(still.joined).every((j) => j === 0)).toBe(true);
  expect(Array.from(still.way).every((w) => w === 0)).toBe(true);
  // And one that stood a while on the way out left steps of no length there: the way back passes them by.
  const x = new Float32Array(200).map((_, i) => (i < 100 ? Math.min(i, 50) * 5 + Math.max(0, i - 53) * 5 : (199 - i) * 5 - (199 - i > 50 ? 15 : 0)));
  const z = new Float32Array(200).map((_, i) => (i < 100 ? 0 : 4));
  const stood = rejoin(x, z, new Float32Array(200));
  expect(Array.from(stood.joined).filter((j) => j === 1).length).toBeGreaterThan(60);
  for (let i = 100; i < 200; i++) if (stood.joined[i] === 1) expect(z[i]).toBeCloseTo(0, 5);
});

/** The stretches of a road's stations from `from` on that are not all on an earlier pass's line: [first, last]. */
function stubs(road: Road, from: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = from; i < road.n; i++) {
    if (road.joined[i] === 1) continue;
    let j = i;
    while (j + 1 < road.n && road.joined[j + 1] !== 1) j++;
    out.push([i, j]);
    i = j;
  }
  return out;
}

it("keeps the way back on the line through a receiver's wander, a barometer's start and its drift (#476)", () => {
  // 5 km out and back as a receiver records it, the way back 12 and 14 m aside: no stretch of a second road after the turn.
  for (const [aside, amp] of [[12, 1.5], [14, 1.5], [14, 2], [6, 2]] as const) {
    const road = roadOf(track([[0, 0, 100], [5000, 0, 100], [5004, aside / 2, 100], [5000, aside, 100], [0, aside, 100]], amp, aside * 7 + amp));
    expect([aside, amp, stubs(road, Math.floor(road.n / 2) + 14)]).toEqual([aside, amp, []]);
  }
  // The way back leaves reach for 40 m (17 m aside), and is back.
  const aside = roadOf(track([[0, 0, 100], [2000, 0, 100], [2004, 6, 100], [2000, 12, 100], [1200, 12, 100], [1195, 17.5, 100], [1160, 17.5, 100], [1155, 12, 100], [0, 12, 100]]));
  expect(stubs(aside, Math.floor(aside.n / 2) + 14)).toEqual([]);
  // And leaps 26 m aside for 30 m, as a receiver under a bridge does: those stations are on the line with the rest.
  const leapt = roadOf(track([[0, 0, 100], [2000, 0, 100], [2004, 6, 100], [2000, 12, 100], [1200, 12, 100], [1195, 26, 100], [1170, 26, 100], [1165, 12, 100], [0, 12, 100]]));
  expect(stubs(leapt, Math.floor(leapt.n / 2) + 14)).toEqual([]);
  for (let i = Math.floor(leapt.n / 2) + 14; i < leapt.n; i++) expect(Math.abs(leapt.z[i])).toBeLessThan(0.3);
  // Aside for 150 m it is another road for as long, and comes back to the line.
  const away = roadOf(track([[0, 0, 100], [2000, 0, 100], [2004, 6, 100], [2000, 12, 100], [1200, 12, 100], [1190, 40, 100], [1050, 40, 100], [1040, 12, 100], [0, 12, 100]]));
  const left = stubs(away, Math.floor(away.n / 2) + 14);
  expect(left.length).toBe(1);
  expect(left[0][1] - left[0][0]).toBeGreaterThan(30);
  expect(left[0][1] - left[0][0]).toBeLessThan(60);
  expect(away.joined[away.n - 20]).toBe(1);
  // The barometer starts 2.5 and 3.5 m up for some 50 m of the way back.
  for (const up of [2.5, 3.5]) {
    const bump = track([[0, 0, 100], [2000, 0, 100], [2004, 3, 100], [2000, 6, 100], [0, 6, 100]]).map(([x, z, high], i): Point => [x, z, i > 420 && z > 5 ? high + up * Math.exp(-(((x - 1000) / 25) ** 2)) : high]);
    const road = roadOf(bump);
    expect([up, stubs(road, Math.floor(road.n / 2) + 14)]).toEqual([up, []]);
    // And the road is the way out's there: level.
    for (let i = Math.floor(road.n / 2) + 14; i < road.n; i++) expect(road.y[i]).toBeCloseTo(100, 1);
  }
  // It drifts a metre a kilometre: 5 m by the end, more than a bridge is high.
  const drift = roadOf(track([[0, 0, 100], [5000, 0, 100], [5004, 3, 100], [5000, 6, 100], [0, 6, 105]], 1, 5));
  expect(stubs(drift, Math.floor(drift.n / 2) + 14)).toEqual([]);
  expect(drift.elevation[drift.n - 5]).toBeGreaterThan(104.5);
  expect(drift.y[drift.n - 5]).toBeCloseTo(100, 0);
});

it("joins a climb's way down to its way up at every hairpin, and a track's every lap (#476)", () => {
  // Six legs of 200 m, 12 m apart, at 6 %, and the same road down, 4 m aside, as a receiver records it.
  for (const amp of [0, 1.5]) {
    const up: Point[] = [];
    for (let k = 0; k < 6; k++) {
      const from = k % 2 === 0 ? 0 : 200;
      up.push([from, 12 * k, 100 + k * 12], [200 - from, 12 * k, 100 + (k + 1) * 12]);
    }
    const top = up[up.length - 1];
    const down = up.slice().reverse().map(([x, z, high]): Point => [x, z + 4, high]);
    const road = roadOf(track([...up, [top[0] - 4, top[1] + 2, top[2]], ...down], amp, 77));
    const half = Math.floor(road.n / 2);
    // The way up is six legs, each its own road.
    for (let i = 0; i < half - 4; i++) expect([amp, i, road.joined[i]]).toEqual([amp, i, 0]);
    // The way down is all on it.
    expect([amp, stubs(road, half + 14)]).toEqual([amp, []]);
  }
  // Ten laps of a track 250 m round.
  const r = 250 / (2 * Math.PI);
  const lap: Point[] = Array.from({ length: 50 }, (_, i): Point => [r * Math.sin((i * Math.PI) / 25), -r * Math.cos((i * Math.PI) / 25), 100]);
  const laps: Point[] = [];
  for (let k = 0; k < 10; k++) laps.push(...lap);
  const ring = roadOf(laps);
  expect(ring.n).toBeGreaterThan(480);
  expect(stubs(ring, 70)).toEqual([]);
  expect(count(ring).own).toBeLessThan(56);
});

it("tells a mountain's legs that climb a little from one road: 1.5 % apart, half a percent one (#476)", () => {
  const legs = (grade: number, amp: number, seed: number) => {
    const out: Point[] = [];
    for (let k = 0; k < 4; k++) {
      const from = k % 2 === 0 ? 0 : 400;
      out.push([from, 10 * k, 100 + k * 400 * grade], [400 - from, 10 * k, 100 + (k + 1) * 400 * grade]);
    }
    return roadOf(track(out, amp, seed));
  };
  for (const amp of [0, 1]) {
    for (let seed = 1; seed <= 5; seed++) {
      const steep = legs(0.015, amp, seed);
      expect([amp, seed, count(steep).own]).toEqual([amp, seed, steep.n]);
    }
  }
  // Flatter, the legs are taken for one road: the rule's edge, and known.
  expect(count(legs(0.005, 0, 1)).all).toBeGreaterThan(100);
});

it("comes to the line by even steps aside and in height, and faces the earlier pass's way on it (#476)", () => {
  // The way back 9 m aside and 3 m higher, as a receiver records it.
  const road = roadOf(thereAndBack(9, 3, 1.5, 12));
  const half = Math.floor(road.n / 2);
  const first = Array.from(road.joined).indexOf(1);
  expect(first).toBeGreaterThan(half);
  // Over 30 m and more, a step no more than 2 m aside of the last and 0.6 m in height.
  let ramp = 0;
  for (let i = first - 1; road.joined[i] > 0; i--) ramp++;
  expect(ramp).toBeGreaterThanOrEqual(6);
  expect(ramp).toBeLessThanOrEqual(8);
  for (let i = half + 2; i <= first + 2; i++) {
    expect(Math.abs(road.y[i] - road.y[i - 1])).toBeLessThan(0.6);
    expect(Math.abs(Math.abs(road.z[i]) - Math.abs(road.z[i - 1]))).toBeLessThan(2.6);
  }
  expect(road.y[first]).toBeCloseTo(valueAt(road.y, road.twin[first]), 4);
  // All on the line, a station's left is the earlier pass's right: with a receiver's wander too, whatever its own steps say.
  for (let i = first; i < road.n; i++) {
    const s = road.twin[i];
    expect(road.nx[i] * valueAt(road.nx, s) + road.nz[i] * valueAt(road.nz, s)).toBeLessThan(-0.999);
    // And its place on that pass never goes back.
    if (i > first) expect(road.twin[i]).toBeLessThanOrEqual(road.twin[i - 1]);
  }
});


it("lays no leg of a mountain's road on a leg far below it, however the legs are taken one for another (#476)", () => {
  /** The place and height of a track at a distance along it. */
  const recordedAt = (points: Point[], d: number): Point => {
    let gone = 0;
    for (let i = 1; i < points.length; i++) {
      const step = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
      if (gone + step >= d) {
        const t = (d - gone) / (step || 1);
        return [0, 1, 2].map((k) => points[i - 1][k] + (points[i][k] - points[i - 1][k]) * t) as Point;
      }
      gone += step;
    }
    return points[points.length - 1];
  };
  // Thirty legs of 100 to 150 m, 6 to 8 m apart, climbing 2 to 4 %, ridden one way: the leg after next is 12 to 16 m
  // aside, going the same way, a few metres higher. Taken for the same road, it may lie on that leg: no farther.
  for (const [long, gap, grade] of [[100, 6, 0.02], [120, 7, 0.025], [100, 7, 0.04], [150, 8, 0.015]] as const) {
    const legs: Point[] = [];
    for (let k = 0; k < 30; k++) {
      const from = k % 2 === 0 ? 0 : long;
      legs.push([from, gap * k, 100 + k * long * grade], [long - from, gap * k, 100 + (k + 1) * long * grade]);
    }
    const recorded = track(legs, 1, long + gap);
    const road = roadOf(recorded);
    for (let i = 0; i < road.n; i++) {
      if (road.joined[i] === 0) continue;
      const [x, z, high] = recordedAt(recorded, i * STEP);
      expect([long, gap, i, Math.hypot(road.x[i] - x, road.z[i] - z) < 26]).toEqual([long, gap, i, true]);
      expect([long, gap, i, Math.abs(road.y[i] - high) < HIGH + 1.5]).toEqual([long, gap, i, true]);
    }
  }
  // Nearly flat, only the way aside tells: 30 legs 7 m apart are not laid on the first two.
  const flat: Point[] = [];
  for (let k = 0; k < 30; k++) {
    const from = k % 2 === 0 ? 0 : 100;
    flat.push([from, 7 * k, 100 + k * 0.1], [100 - from, 7 * k, 100 + (k + 1) * 0.1]);
  }
  const plain = track(flat, 1, 3);
  const laid = roadOf(plain);
  for (let i = 0; i < laid.n; i++) {
    const [x, z] = recordedAt(plain, i * STEP);
    expect([i, Math.hypot(laid.x[i] - x, laid.z[i] - z) < 26]).toEqual([i, true]);
  }
  // At 3 % a leg of 100 m is 6 m over the leg before last: another road, and none is joined, top to bottom.
  const steep: Point[] = [];
  for (let k = 0; k < 30; k++) {
    const from = k % 2 === 0 ? 0 : 100;
    steep.push([from, 7 * k, 100 + k * 3], [100 - from, 7 * k, 100 + (k + 1) * 3]);
  }
  for (let seed = 1; seed <= 3; seed++) {
    const road = roadOf(track(steep, 1, seed));
    expect([seed, count(road).own]).toEqual([seed, road.n]);
  }
  // A spiral ramp, six turns 100 m in radius, 4 m up a turn: a turn may lie on the one under it, not on the first.
  const spiral: Point[] = Array.from({ length: 6 * 126 }, (_, i): Point => [100 * Math.sin(i / 20), -100 * Math.cos(i / 20), 100 + (i * 4) / 126]);
  const ramp = roadOf(spiral);
  for (let i = 0; i < ramp.n; i++) expect(Math.abs(ramp.y[i] - ramp.elevation[i])).toBeLessThan(HIGH + 1.5);
});

it("follows a pass that is itself coming to an earlier one's line where that pass is drawn: no leap aside (#476)", () => {
  // East 1.5 km; back from 40 m aside down to the line and along it, and away; and east again along the second pass.
  const course: Point[] = [[0, 0, 100], [1500, 0, 100], [1504, 20, 100], [1500, 40, 100], [1200, 40, 100], [1100, 5, 100], [400, 5, 100], [300, 40, 100], [100, 40, 100], [96, 42, 100], [100, 44, 100], [300, 44, 100], [400, 9, 100], [1100, 9, 100], [1200, 44, 100], [1500, 44, 100]];
  for (const amp of [0, 1.5]) {
    const road = roadOf(track(course, amp, 9));
    for (let i = 1; i < road.n; i++) {
      const step = Math.hypot(road.x[i] - road.x[i - 1], road.z[i] - road.z[i - 1]);
      expect([amp, i, step < STEP + 2.5]).toEqual([amp, i, true]);
    }
    // The third pass is on the one road with the others where the second had come to the first's line.
    const third = Array.from({ length: road.n }, (_, i) => i).filter((i) => i > 0.7 * road.n && road.x[i] > 500 && road.x[i] < 1000);
    expect(third.length).toBeGreaterThan(80);
    for (const i of third) {
      expect(road.joined[i]).toBe(1);
      expect(Math.abs(road.z[i])).toBeLessThan(1.5);
      expect(-road.nz[i]).toBeGreaterThan(0.95);
    }
  }
});

it("leaves as recorded the few stations left of a stretch where the ones about them were let go: no step aside and back (#484)", () => {
  // Three passes east, each back round a block far to the north. The second is 10 m south of the first and
  // lies on its line. The third is along the second, 10 m south of it again: 20 m from the first's line, within
  // reach of it by way of the second. Twice it swings 4 m farther out for 100 m, which is beyond that reach,
  // and those stations are let go. Between the two swings 100 m of it are left: too short a stretch.
  const round = (z: number): Point[] => [[1100, z, 100], [1100, -200 + z * 5, 100], [-100, -200 + z * 5, 100], [-100, z + 10, 100]];
  const third: Point[] = [[0, 20, 100], [300, 20, 100], [310, 24, 100], [400, 24, 100], [410, 20, 100], [500, 20, 100], [510, 24, 100], [600, 24, 100], [610, 20, 100], [1000, 20, 100]];
  const road = roadOf(track([[0, 0, 100], [1000, 0, 100], ...round(0), [0, 10, 100], [1000, 10, 100], ...round(10), ...third]));
  /** The stations of the third pass between two places along it, by their own x. */
  const last = road.n - 1;
  const from = last - Math.round(1000 / STEP);
  const between = (x0: number, x1: number) => Array.from({ length: last - from + 1 }, (_, k) => from + k).filter((i) => (i - from) * STEP >= x0 && (i - from) * STEP <= x1);
  // Nothing of the third pass is drawn toward the line for less than a whole stretch: a station on the line
  // or coming to it is one of thirty and more in a row.
  let run = 0;
  for (let i = from; i <= last + 1; i++) {
    if (i <= last && road.joined[i] > 0) run++;
    else {
      expect([i, run === 0 || run >= MIN_RUN]).toEqual([i, true]);
      run = 0;
    }
  }
  // The long stretches before and after are on the first pass's line.
  for (const i of [...between(100, 250), ...between(700, 900)]) expect([i, road.joined[i], Math.abs(road.z[i]) < 0.01]).toEqual([i, 1, true]);
  // The 100 m between the swings stay where they were ridden, 20 m from it, on their own: not drawn to the line
  // and let go again within 100 m, a step of 20 m aside and back.
  const left = between(425, 490);
  expect(left.length).toBeGreaterThan(10);
  expect(left.length).toBeLessThan(MIN_RUN);
  for (const i of left) expect([i, road.joined[i], Math.abs(road.z[i] - 20) < 0.5, Number.isNaN(road.twin[i])]).toEqual([i, 0, true, true]);
  // And the swings themselves, as before.
  for (const i of [...between(340, 390), ...between(540, 590)]) expect([i, road.joined[i], Math.abs(road.z[i] - 24) < 0.5]).toEqual([i, 0, true]);
});

it("keeps on the line a few stations of a stretch that leap aside, and lets go of more than a few (#484)", () => {
  // Three passes east as above: the third 20 m from the first's line. It leaps 5 m farther out for 30 m, and
  // for 70 m: both beyond the first line's reach. The 30 m are a receiver's leap: of the stretch, and on the
  // line. The 70 m are another road, and the stretch comes off the line before them and back to it after.
  const round = (z: number): Point[] => [[1100, z, 100], [1100, -200 + z * 5, 100], [-100, -200 + z * 5, 100], [-100, z + 10, 100]];
  const third: Point[] = [[0, 20, 100], [300, 20, 100], [302, 25, 100], [328, 25, 100], [330, 20, 100], [600, 20, 100], [602, 25, 100], [668, 25, 100], [670, 20, 100], [1000, 20, 100]];
  const road = roadOf(track([[0, 0, 100], [1000, 0, 100], ...round(0), [0, 10, 100], [1000, 10, 100], ...round(10), ...third]));
  const last = road.n - 1;
  const from = last - Math.round(1014 / STEP);
  const at = (x: number) => from + Math.round(x / STEP);
  const all = (x0: number, x1: number) => Array.from({ length: Math.round((x1 - x0) / STEP) + 1 }, (_, k) => at(x0 + k * STEP));
  // Before the short leap, through it and after it: on the line, every station.
  for (const i of all(100, 550)) expect([i, road.joined[i], Math.abs(road.z[i]) < 0.01]).toEqual([i, 1, true]);
  // The long one: where it was ridden, on its own.
  for (const i of all(630, 665)) expect([i, road.joined[i], Math.abs(road.z[i] - 25) < 0.5]).toEqual([i, 0, true]);
  // And on the line again after it.
  for (const i of all(760, 900)) expect([i, road.joined[i], Math.abs(road.z[i]) < 0.01]).toEqual([i, 1, true]);
});

it("keeps on the line eight stations that leap aside and not nine, and two leaps with a few stations between them (#484)", () => {
  // The third pass of three, 20 m from the first's line, leaping 5 m farther out from `x` for `long` metres.
  const round = (z: number): Point[] => [[1100, z, 100], [1100, -200 + z * 5, 100], [-100, -200 + z * 5, 100], [-100, z + 10, 100]];
  const leap = (x: number, long: number): Point[] => [[x, 20, 100], [x + 2, 25, 100], [x + long - 2, 25, 100], [x + long, 20, 100]];
  const ridden = (...leaps: Point[][]) => {
    const road = roadOf(track([[0, 0, 100], [1000, 0, 100], ...round(0), [0, 10, 100], [1000, 10, 100], ...round(10), [0, 20, 100], ...leaps.flat(), [1000, 20, 100]]));
    const from = road.n - 1 - Math.round((1000 + 7 * leaps.length) / STEP);
    return { road, all: (x0: number, x1: number) => Array.from({ length: Math.round((x1 - x0) / STEP) + 1 }, (_, k) => from + Math.round(x0 / STEP) + k) };
  };
  const onLine = ({ road, all }: ReturnType<typeof ridden>) => all(100, 550).filter((i) => road.joined[i] !== 1 || Math.abs(road.z[i]) > 0.01);
  // Eight stations let go of: as many as a stretch takes to come to the line. Still of the stretch.
  expect(onLine(ridden(leap(300, 35)))).toEqual([]);
  // Nine: a road of its own.
  const longer = ridden(leap(300, 40));
  expect(onLine(longer).length).toBeGreaterThan(8);
  const [middle] = longer.all(320, 320);
  expect([longer.road.joined[middle], Math.abs(longer.road.z[middle] - 25) < 0.5]).toEqual([0, true]);
  // Two leaps with a few stations on the line between them: those few are not a short stretch to let go of,
  // which would make of the two leaps and them one long way off the line.
  expect(onLine(ridden(leap(300, 30), leap(365, 30)))).toEqual([]);
});
