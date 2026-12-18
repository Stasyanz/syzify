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
export function riderDistance(distance: number, speedKmh: number, reportedAt: number, now: number, finish: number, holdS = REPORT_HOLD): number {
  const dt = Math.min(Math.max(now - reportedAt, 0) / 1000, holdS);
  return Math.min(distance + (speedKmh / 3.6) * dt, finish);
}

/** A report is ridden on from this long, seconds; a later one is late or lost. */
const REPORT_HOLD = 1.5;

/** How fast the place `riderDistance` gives is going, km/h: the report's
 * speed while the rider is moved on from it, and none once it is held. */
export function riderSpeed(speedKmh: number, reportedAt: number, now: number, holdS = REPORT_HOLD): number {
  return (now - reportedAt) / 1000 < holdS ? speedKmh : 0;
}

/** A jump this long is a new place (the ride began, a course was changed),
 * not a correction, metres. */
const FOLLOW_SNAP = 40;
/** How hard the shown rider is drawn to the place the last report puts them
 * at, 1/s² (metres a second, a second, for a metre off), and how fast their
 * speed takes the report's, 1/s. The speed is taken in half a second; of a
 * metre off a third is left after some three and a half, and nearly none
 * after ten. */
const FOLLOW_PULL = 0.5;
const FOLLOW_SPEED = 2;

/** The rider as shown: where on the course, metres, and how fast, m/s. */
export interface Followed {
  at: number;
  speed: number;
}

/** The rider to show this frame, `dt` seconds after `shown`: going at
 * `speedKmh`, the speed `target` itself goes at (`riderSpeed`: told a speed
 * the target does not have, the rider settles four seconds of it ahead),
 * and drawn toward `target`, where the last report puts them. It is the speed that is steered, never the place: a report comes
 * about once a second, not on the second, and says another speed each time,
 * so `target` jumps a metre back or on at every one (#472). A place that
 * follows the jump stops the rider, or throws them on, once a second; a
 * speed that leans toward it is a rider who rides. Never backward: a rider
 * held back slows, and does not roll up the road. It runs a few metres
 * past a target that has stopped (some 0.4 s of its speed), as a rider who
 * brakes does. The caller holds it to the finish. */
export function followRider(shown: Followed | null, target: number, speedKmh: number, dt: number): Followed {
  const told = speedKmh / 3.6;
  // Not "farther than a snap": a place that is no number is not near either, and is put right here.
  if (shown === null || !(Math.abs(target - shown.at) <= FOLLOW_SNAP)) return { at: target, speed: told };
  // `target` is of this frame: it is held against where the rider's own speed brings them by it.
  const pull = FOLLOW_PULL * (target - (shown.at + shown.speed * dt)) + FOLLOW_SPEED * (told - shown.speed);
  const speed = Math.max(0, shown.speed + pull * dt);
  return { at: shown.at + speed * dt, speed };
}
