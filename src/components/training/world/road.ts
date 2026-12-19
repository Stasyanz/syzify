import type { CourseSample } from "../../../lib/types";
import { pointAt } from "../courseCamera";
import { toX, toZ, type Frame } from "./geo";
import { untie } from "./knots";
import { rejoin, valueAt } from "./twins";

/** A station of the road every this many metres of the course. */
export const STEP = 5;
/** Half the asphalt's width, metres. */
export const HALF_WIDTH = 3;
/** The roadbed is flat this far from the road's middle. */
export const SHOULDER = HALF_WIDTH + 0.8;

/** The road: a station every `STEP` metres of the course's own distance,
 * from `start` (the course's first point). */
export interface Road {
  n: number;
  /** The course distance of station 0. */
  start: number;
  x: Float32Array;
  z: Float32Array;
  /** The road's height: the course's own, moved to the terrain's (`settle`). */
  y: Float32Array;
  /** The course's own heights, smoothed. */
  elevation: Float32Array;
  /** The unit vector to the road's left at each station. */
  nx: Float32Array;
  nz: Float32Array;
  /** Where the course passes a road it passed before (#476), the station of the earlier pass each station
   * lies on, with the part of the way to the next (NaN on its own), and how much it is on that line, 0…1.
   * A stretch all on it has no asphalt of its own: the earlier pass's is drawn. */
  twin: Float32Array;
  joined: Float32Array;
}

/** `passes` of a 1-2-1 average over `v`, the ends held. */
export function smooth(v: Float32Array, passes: number): void {
  const tmp = new Float32Array(v.length);
  for (let p = 0; p < passes; p++) {
    tmp.set(v);
    for (let i = 1; i < v.length - 1; i++) v[i] = (tmp[i - 1] + 2 * tmp[i] + tmp[i + 1]) / 4;
  }
}

/** A running mean of `v` over `radius` values each side, three times: near
 * enough a bell curve, and cheap however wide. */
export function blur(v: Float32Array, radius: number): void {
  const n = v.length;
  const sums = new Float64Array(n + 1);
  for (let p = 0; p < 3; p++) {
    for (let i = 0; i < n; i++) sums[i + 1] = sums[i] + v[i];
    for (let i = 0; i < n; i++) {
      const lo = Math.max(0, i - radius);
      const hi = Math.min(n, i + radius + 1);
      v[i] = (sums[hi] - sums[lo]) / (hi - lo);
    }
  }
}

/** The road along `points`: its line smoothed into a curve (a recorded
 * track has corners and GPS jitter), its heights the course's own. */
/** Smoothing moves the road at most this far from the track, metres. */
const DRIFT = 1.5;

export function layRoad(points: CourseSample[], frame: Frame): Road {
  const start = points[0].distance_m;
  const length = points[points.length - 1].distance_m - start;
  const n = Math.max(2, Math.floor(length / STEP) + 1);
  const road: Road = {
    n,
    start,
    x: new Float32Array(n),
    z: new Float32Array(n),
    y: new Float32Array(n),
    elevation: new Float32Array(n),
    nx: new Float32Array(n),
    nz: new Float32Array(n),
    twin: new Float32Array(0),
    joined: new Float32Array(0),
  };
  for (let i = 0; i < n; i++) {
    const p = pointAt(points, start + i * STEP);
    road.x[i] = toX(frame, p.lon);
    road.z[i] = toZ(frame, p.lat);
    road.elevation[i] = p.elevation_m;
  }
  // Where the rider stopped the track is a knot: the road goes straight across it (#471).
  untie(road.x, road.z);
  const tx = road.x.slice();
  const tz = road.z.slice();
  smooth(road.x, 6);
  smooth(road.z, 6);
  // Smoothing takes a track's jitter and corners away, and would take a
  // hairpin with them: a turn 6 m in radius shrinks to a point, where the
  // road then climbs metres on the spot.
  for (let i = 0; i < n; i++) {
    const dx = road.x[i] - tx[i];
    const dz = road.z[i] - tz[i];
    const moved = Math.hypot(dx, dz);
    if (moved > DRIFT) {
      road.x[i] = tx[i] + (dx * DRIFT) / moved;
      road.z[i] = tz[i] + (dz * DRIFT) / moved;
    }
  }
  smooth(road.x, 1);
  smooth(road.z, 1);
  smooth(road.elevation, 8);
  // A pass along an earlier one goes on that one's line: one road for both (#476).
  const { twin, joined, way } = rejoin(road.x, road.z, road.elevation);
  road.twin = twin;
  road.joined = joined;
  road.y.set(road.elevation);
  for (let i = 0; i < n; i++) {
    if (joined[i] === 1) continue;
    const a = Math.max(0, i - 1);
    const b = Math.min(n - 1, i + 1);
    const tx = road.x[b] - road.x[a];
    const tz = road.z[b] - road.z[a];
    const len = Math.hypot(tx, tz) || 1;
    // Left of forward (tx, tz), y up: (tz, −tx).
    road.nx[i] = tz / len;
    road.nz[i] = -tx / len;
  }
  // All on an earlier pass's line, the road's left is that pass's, or its right coming back: read from stations a
  // step apart on one line it would turn about with every wander of the receiver.
  for (let i = 0; i < n; i++) {
    if (joined[i] !== 1) continue;
    const nx = valueAt(road.nx, twin[i]) * way[i];
    const nz = valueAt(road.nz, twin[i]) * way[i];
    // Between two stations of a bend the two lefts' mean is a little short of a unit.
    const len = Math.max(Math.hypot(nx, nz), 1e-6);
    road.nx[i] = nx / len;
    road.nz[i] = nz / len;
  }
  return road;
}

/** A pass on an earlier one's line is at that one's height: two passes of one road are recorded metres apart in
 * height too. The grade the rider feels is the ride's own, and is not touched. */
function level(road: Road): void {
  const { twin, joined } = road;
  for (let i = 0; i < road.n; i++) if (joined[i] > 0) road.y[i] += (valueAt(road.y, twin[i]) - road.y[i]) * joined[i];
}

/** How far along the road the terrain's offset is averaged, stations. */
const SETTLE_RADIUS = 60;

/** Put the road on the terrain: the course's heights keep every grade the
 * rider feels, and are moved up or down by the terrain's own height under
 * the road, averaged over a few hundred metres. A barometer's offset, or a
 * track a few metres off the real road on a slope, then neither sinks the
 * road nor hangs it. `terrain` gives NaN where it has no tile. */
export function settle(road: Road, terrain: (x: number, z: number) => number): void {
  const off = new Float32Array(road.n);
  let known = NaN;
  for (let i = 0; i < road.n; i++) {
    const h = terrain(road.x[i], road.z[i]);
    if (!Number.isNaN(h)) {
      // The stretch before the first known height takes that one's offset:
      // left at none, the road would climb to it as a grade no one rode.
      if (Number.isNaN(known)) off.fill(h - road.elevation[i], 0, i);
      known = h - road.elevation[i];
    }
    off[i] = Number.isNaN(known) ? 0 : known;
  }
  blur(off, SETTLE_RADIUS);
  for (let i = 0; i < road.n; i++) road.y[i] = road.elevation[i] + off[i];
  level(road);
}

/** A place on the road: station `i` and the part `t` of the way to the next. */
export interface RoadPlace {
  x: number;
  y: number;
  z: number;
  /** Unit, forward along the road. */
  fx: number;
  fz: number;
}

/** The road at `distance` of the course. */
export function placeAt(road: Road, distance: number): RoadPlace {
  const s = Math.min(road.n - 1.000001, Math.max(0, (distance - road.start) / STEP));
  const i = Math.floor(s);
  const t = s - i;
  return {
    x: road.x[i] + (road.x[i + 1] - road.x[i]) * t,
    y: road.y[i] + (road.y[i + 1] - road.y[i]) * t,
    z: road.z[i] + (road.z[i + 1] - road.z[i]) * t,
    // Forward is the left vector turned right: (−nz, nx).
    fx: -(road.nz[i] + (road.nz[i + 1] - road.nz[i]) * t),
    fz: road.nx[i] + (road.nx[i + 1] - road.nx[i]) * t,
  };
}

/** The nearest of the road to a point. */
export interface Nearest {
  dist: number;
  /** The road's height there. */
  y: number;
  /** The road's height for the place, every near stretch counted. */
  among: number;
}

/** Which stretch of the road is near a point, by a grid of cells. */
export class RoadIndex {
  static readonly CELL = 32;
  static readonly WIDE = 128;
  private cells = new Map<number, number[]>();
  /** Every fourth station by `WIDE` cells: for asking far around. */
  private wide = new Map<number, number[]>();

  constructor(private road: Road) {
    for (let i = 0; i < road.n; i += 4) {
      const key = RoadIndex.key(Math.floor(road.x[i] / RoadIndex.WIDE), Math.floor(road.z[i] / RoadIndex.WIDE));
      const list = this.wide.get(key);
      if (list) list.push(i);
      else this.wide.set(key, [i]);
    }
    for (let i = 0; i < road.n - 1; i++) {
      const key = RoadIndex.key(Math.floor(road.x[i] / RoadIndex.CELL), Math.floor(road.z[i] / RoadIndex.CELL));
      const list = this.cells.get(key);
      if (list) list.push(i);
      else this.cells.set(key, [i]);
    }
  }

  private static key(cx: number, cz: number): number {
    return (cx + 32768) * 65536 + (cz + 32768);
  }

  /** Every fourth station within `reach` metres of a place, with its
   * distance squared. */
  around(x: number, z: number, reach: number, visit: (station: number, d2: number) => void): void {
    const { road } = this;
    const r2 = reach * reach;
    const cx1 = Math.floor((x + reach) / RoadIndex.WIDE);
    const cz1 = Math.floor((z + reach) / RoadIndex.WIDE);
    for (let cx = Math.floor((x - reach) / RoadIndex.WIDE); cx <= cx1; cx++) {
      for (let cz = Math.floor((z - reach) / RoadIndex.WIDE); cz <= cz1; cz++) {
        const list = this.wide.get(RoadIndex.key(cx, cz));
        if (!list) continue;
        for (const i of list) {
          const d2 = (road.x[i] - x) ** 2 + (road.z[i] - z) ** 2;
          if (d2 < r2) visit(i, d2);
        }
      }
    }
  }

  /** Whether any of the road is within `reach` metres: exact up to a cell,
   * to some 10 m beyond that. */
  within(x: number, z: number, reach: number): boolean {
    if (reach <= RoadIndex.CELL) return this.nearest(x, z, reach) !== null;
    const { road } = this;
    const r2 = reach * reach;
    const cx1 = Math.floor((x + reach) / RoadIndex.WIDE);
    const cz1 = Math.floor((z + reach) / RoadIndex.WIDE);
    for (let cx = Math.floor((x - reach) / RoadIndex.WIDE); cx <= cx1; cx++) {
      for (let cz = Math.floor((z - reach) / RoadIndex.WIDE); cz <= cz1; cz++) {
        const list = this.wide.get(RoadIndex.key(cx, cz));
        if (!list) continue;
        for (const i of list) if ((road.x[i] - x) ** 2 + (road.z[i] - z) ** 2 < r2) return true;
      }
    }
    return false;
  }

  /** The road within `max` metres (at most a cell) of a place, if any: its
   * nearest point's distance and height, and `among`, the height of every
   * near stretch weighed by its nearness: between two legs of a hairpin a
   * slope from one to the other, not a cliff where the nearer one changes. */
  nearest(x: number, z: number, max: number): Nearest | null {
    const { road } = this;
    const cx = Math.floor(x / RoadIndex.CELL);
    const cz = Math.floor(z / RoadIndex.CELL);
    const reach = max * max;
    let best = reach;
    let y = 0;
    let sum = 0;
    let weight = 0;
    let found = false;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = this.cells.get(RoadIndex.key(cx + dx, cz + dz));
        if (!list) continue;
        for (const i of list) {
          const ax = road.x[i];
          const az = road.z[i];
          const bx = road.x[i + 1] - ax;
          const bz = road.z[i + 1] - az;
          const len2 = bx * bx + bz * bz || 1;
          const t = Math.min(1, Math.max(0, ((x - ax) * bx + (z - az) * bz) / len2));
          const px = ax + bx * t - x;
          const pz = az + bz * t - z;
          const d2 = px * px + pz * pz;
          if (d2 >= reach) continue;
          // By the distance past the shoulder: between two legs' shoulders
          // the height goes over evenly.
          const w = 1 / (Math.max(0, Math.sqrt(d2) - SHOULDER) + 1) ** 2;
          const here = road.y[i] + (road.y[i + 1] - road.y[i]) * t;
          sum += w * here;
          weight += w;
          found = true;
          if (d2 < best) {
            best = d2;
            y = here;
          }
        }
      }
    }
    return found ? { dist: Math.sqrt(best), y, among: sum / weight } : null;
  }
}
