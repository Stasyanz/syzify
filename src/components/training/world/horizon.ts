/** The terrain is asked this far towards the sun, metres: a ridge farther off hides a sun lower than the eye
 * tells from the horizon's haze. */
export const HORIZON_REACH = 12_000;
/** The first asking is this far from the eye, metres, and each next one farther by this share of the way: the bank by
 * the road is no ridge, and far ground is told less finely. */
const FIRST = 40;
const GROW = 0.1;
/** And no asking is farther from the last than this, metres: a ridge is not stepped over. */
const STEP = 90;
/** The sun goes behind a ridge over twice this, radians: its disc, and the glow about it. */
export const SUN_SOFT = (1.2 * Math.PI) / 180;
/** The earth's radius, metres: far ground stands lower to the eye than its height tells. */
const EARTH = 6_371_000;

/**
 * How much of the sun stands over the terrain, seen from `eye`: 1 in the
 * open, 0 behind a hill, and between them as its disc sinks behind a ridge
 * (#526). The world's shadow map does not tell this: the ground casts no
 * shadow there, and the hill that hides a low sun may stand kilometres away.
 * So the line from the eye to the sun is followed over the terrain, and the
 * highest ground on it is measured against the sun.
 *
 * `height`: the terrain at (x, z), metres. `from`: the way to the sun, y up;
 * its length is not asked. A sun straight overhead is hidden by nothing.
 */
export function sunOver(height: (x: number, z: number) => number, eye: readonly [number, number, number], from: readonly [number, number, number]): number {
  const flat = Math.hypot(from[0], from[2]);
  if (flat < 1e-3) return 1;
  const dx = from[0] / flat;
  const dz = from[2] / flat;
  let ridge = -Infinity;
  for (let d = FIRST; d <= HORIZON_REACH; d += Math.min(d * GROW, STEP)) {
    const rise = height(eye[0] + dx * d, eye[2] + dz * d) - (d * d) / (2 * EARTH) - eye[1];
    ridge = Math.max(ridge, rise / d);
  }
  const over = Math.atan2(from[1], flat) - Math.atan(ridge);
  const t = Math.min(1, Math.max(0, (over + SUN_SOFT) / (2 * SUN_SOFT)));
  return t * t * (3 - 2 * t);
}
