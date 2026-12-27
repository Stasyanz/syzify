import type { RoadProfile } from "../../lib/types";
import { gradeCategory } from "../activity/chartZones";

/** The road the strip shows: this much behind the rider and ahead, metres.
 * Always the same stretch, so a centimetre of it is always the same road and
 * the next climb is seen before it begins. A short one: the strip is low and
 * wide, and a kilometre across it made a rolling road look flat. */
export const BEHIND_M = 25;
export const AHEAD_M = 125;
/** Heights are drawn to fill the strip, but a window lower than this is
 * drawn as if it were this high: a 1 % road must not look like a wall. Low
 * enough for a rise of a few metres to be seen as one. */
export const MIN_SPAN_M = 5;
/** How far past each side of the strip the ground is drawn, metres: the
 * strip glides a second to each report, and a second's ride at any speed is
 * well within this. Its own measure, not the strip's: the strip is short. */
export const GLIDE_M = 100;
/** A stretch shorter than this takes a neighbour's color: a grade wavering
 * about a category's edge would paint stripes. Short, for the strip is: a
 * wall of twenty metres is a good part of it, and the grade over the
 * rider's mark must not read 8 % on a road painted flat. */
export const MIN_BAND_M = 20;
/** How far down the fill goes, metres: past the strip's bottom anywhere. */
const FLOOR_M = 20_000;

/** A stretch of one grade category, between two points of the profile. */
export interface GradeBand {
  from: number;
  to: number;
  category: number;
}

/** The course cut into stretches by grade category. The categories are the
 * activity chart's, so a color means the same climb in both.
 *
 * A short stretch joins the neighbour nearer in category, the steeper of two
 * as near. Not simply the one before it: grades are fitted over 150 m, so a
 * 100 m wall comes as a staircase of short steps, up and down, and each in
 * turn would sink into the flat before the wall. */
export function gradeBands({ distance_m, grade_pct }: RoadProfile): GradeBand[] {
  const runs: GradeBand[] = [];
  for (let i = 0; i < distance_m.length - 1; i++) {
    const category = gradeCategory(grade_pct[i]);
    const last = runs[runs.length - 1];
    if (last?.category === category) last.to = i + 1;
    else runs.push({ from: i, to: i + 1, category });
  }
  const bands: GradeBand[] = [];
  let from = 0;
  runs.forEach(({ to, category }, k) => {
    const before = bands[bands.length - 1];
    const after = runs[k + 1];
    const short = distance_m[to] - distance_m[from] < MIN_BAND_M;
    // Left for the next stretch to begin with.
    if (short && after && (!before || joinsAfter(category, before.category, after.category))) return;
    if (before && (short || before.category === category)) before.to = to;
    else bands.push({ from, to, category });
    from = to;
  });
  return bands;
}

function joinsAfter(category: number, before: number, after: number): boolean {
  const [back, on] = [Math.abs(before - category), Math.abs(after - category)];
  return on < back || (on === back && after > before);
}

/** The last point of the profile at or before `distance`, by halves. */
function indexAt(distance_m: number[], distance: number): number {
  let lo = 0;
  let hi = distance_m.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (distance_m[mid] <= distance) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function elevationAt({ distance_m, elevation_m }: RoadProfile, distance: number): number {
  const i = indexAt(distance_m, distance);
  if (i === distance_m.length - 1) return elevation_m[i];
  const f = Math.max(0, (distance - distance_m[i]) / (distance_m[i + 1] - distance_m[i]));
  return elevation_m[i] + (elevation_m[i + 1] - elevation_m[i]) * f;
}

/** The stretch about a rider at `at`: where the rider's height is between
 * the lowest point drawn (0) and the top (1), and that scale. */
export function stretchAt(profile: RoadProfile, at: number): { low: number; span: number; rider: number } {
  const { distance_m, elevation_m } = profile;
  const here = elevationAt(profile, at);
  const from = Math.max(at - BEHIND_M, 0);
  const to = at + AHEAD_M;
  let low = Math.min(here, elevationAt(profile, from), elevationAt(profile, to));
  let high = Math.max(here, elevationAt(profile, from), elevationAt(profile, to));
  for (let i = indexAt(distance_m, from); i < distance_m.length && distance_m[i] <= to; i++) {
    if (distance_m[i] < from) continue;
    low = Math.min(low, elevation_m[i]);
    high = Math.max(high, elevation_m[i]);
  }
  const span = Math.max(high - low, MIN_SPAN_M);
  return { low, span, rider: (here - low) / span };
}

/** Metres climbed from the course's start to `at`: every rise of the profile
 * on the way, the falls left out. */
export function climbedTo(profile: RoadProfile, at: number): number {
  const { distance_m, elevation_m } = profile;
  let up = 0;
  let was = elevation_m[0];
  for (let i = 1; i < distance_m.length && distance_m[i] <= at; i++) {
    up += Math.max(0, elevation_m[i] - was);
    was = elevation_m[i];
  }
  return up + Math.max(0, elevationAt(profile, at) - was);
}

/** The ground under a band, in metres (y down), and only its part about the
 * rider: a course may be a thousand kilometres. A point past each side of
 * the strip is kept, so nothing changes in sight. It reaches one point into
 * the next band, which is drawn over it: no hairline between two colors. */
export function bandPath({ distance_m, elevation_m }: RoadProfile, band: GradeBand, at: number): string | null {
  const first = Math.max(band.from, indexAt(distance_m, at - BEHIND_M - GLIDE_M));
  const last = Math.min(band.to + 1, indexAt(distance_m, at + AHEAD_M + GLIDE_M) + 1, distance_m.length - 1);
  if (first >= last) return null;
  let d = `M${distance_m[first]},${FLOOR_M}`;
  for (let i = first; i <= last; i++) d += ` L${distance_m[i]},${-elevation_m[i]}`;
  return `${d} L${distance_m[last]},${FLOOR_M} Z`;
}
