import type { CourseSample } from "../../lib/types";

/** A point on the course at `distance` metres, between its samples. */
export interface CoursePoint {
  lat: number;
  lon: number;
  elevation_m: number;
}

/** The point at `distance` along the course: the samples' distances rise, the
 * point between two of them is interpolated, and the ends hold past the course. */
export function pointAt(points: CourseSample[], distance: number): CoursePoint {
  const first = points[0];
  const last = points[points.length - 1];
  if (distance <= first.distance_m) return { lat: first.lat, lon: first.lon, elevation_m: first.elevation_m };
  if (distance >= last.distance_m) return { lat: last.lat, lon: last.lon, elevation_m: last.elevation_m };
  // The last sample at or before `distance`, by halves.
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].distance_m <= distance) lo = mid;
    else hi = mid;
  }
  const a = points[lo];
  const b = points[hi];
  const span = b.distance_m - a.distance_m;
  const f = span > 0 ? (distance - a.distance_m) / span : 0;
  return {
    lat: a.lat + (b.lat - a.lat) * f,
    lon: a.lon + (b.lon - a.lon) * f,
    elevation_m: a.elevation_m + (b.elevation_m - a.elevation_m) * f,
  };
}

/** The compass bearing from `a` to `b`, degrees 0–360 (0 north, 90 east). */
export function bearing(a: CoursePoint, b: CoursePoint): number {
  const rad = Math.PI / 180;
  const φ1 = a.lat * rad;
  const φ2 = b.lat * rad;
  const Δλ = (b.lon - a.lon) * rad;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return ((Math.atan2(y, x) / rad) % 360 + 360) % 360;
}

/** Which way the road goes at `distance`: from there to `ahead` metres on.
 * Near the end, from `ahead` metres back, so the last stretch still points
 * along the road; a course standing still (one place) keeps `fallback`. */
export function headingAt(points: CourseSample[], distance: number, ahead: number, fallback: number): number {
  const end = points[points.length - 1].distance_m;
  const from = Math.min(distance, end - ahead);
  const a = pointAt(points, from);
  const b = pointAt(points, from + ahead);
  if (a.lat === b.lat && a.lon === b.lon) return fallback;
  return bearing(a, b);
}

/** `from` turned a share `t` of the way to `to`, the short way round. */
export function turnToward(from: number, to: number, t: number): number {
  const delta = ((to - from + 540) % 360) - 180;
  return (from + delta * t + 360) % 360;
}

/** How fast the camera turns with the road, a second. */
const TURN_RATE = 1.86;

/** The share of the way to the road's direction the camera turns in `dt`
 * seconds: the same turn a second at 30 frames as at 120. */
export function turnShare(dt: number): number {
  return 1 - Math.exp(-TURN_RATE * dt);
}

/** Where the rider is now, from the ride's last report: `distance` at
 * `reportedAt` (ms) going `speedKmh`. The ride reports once a second, so in
 * between the rider is moved on at that speed, at most `holdS` seconds (a
 * late report does not run the rider on past the road), never past `finish`. */
export function riderDistance(distance: number, speedKmh: number, reportedAt: number, now: number, finish: number, holdS = 1.5): number {
  const dt = Math.min(Math.max(now - reportedAt, 0) / 1000, holdS);
  return Math.min(distance + (speedKmh / 3.6) * dt, finish);
}

/** A jump this long is a new place (the ride began, a course was changed),
 * not a correction, metres. */
const FOLLOW_SNAP = 40;
/** The share of a correction made in a second is 1 − e^−this. */
const FOLLOW_RATE = 3;

/** Where to show the rider this frame: `shown` moved on at the ride's speed
 * for `dt` seconds, then drawn toward `target`, where the last report puts
 * them. A report comes once a second and the speed changes in between, so
 * `target` jumps at every report; followed as it is, on a descent the rider
 * and the camera jerk down the road by that jump, once a second. Never
 * backward: a rider held back slows, and does not roll up the road. It may
 * run a few metres past a report that is the last (speed over the rate):
 * held to the report, it would stand still at every report of a rider who
 * slows. The caller holds it to the finish. */
export function followDistance(shown: number | null, target: number, speedKmh: number, dt: number): number {
  if (shown === null || Math.abs(target - shown) > FOLLOW_SNAP) return target;
  const moved = shown + (speedKmh / 3.6) * dt;
  return Math.max(shown, moved + (target - moved) * (1 - Math.exp(-FOLLOW_RATE * dt)));
}
