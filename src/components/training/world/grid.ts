import type { Road, RoadIndex } from "./road";

/** The ground's squares: the largest, the smallest, metres; and the cells
 * along a square's side. A square near the road is split in four, down to
 * the smallest: 4 m cells by the road, 64 m ones at the corridor's edge. */
export const ROOT = 1024;
export const FINEST = 64;
export const CELLS = 16;

/** A square of the ground to draw: its north-west corner and its side. */
export interface Leaf {
  x: number;
  z: number;
  size: number;
}

/** The squares to draw of the square at (`x`, `z`): none where the road is
 * farther than `reach`, small ones where it is near. The ground lies along
 * the world's own axes, not the road's: laid along the road it folds over
 * itself on a stack of hairpins. */
export function leavesIn(x: number, z: number, index: RoadIndex, reach: number, size = ROOT, out: Leaf[] = []): Leaf[] {
  const cx = x + size / 2;
  const cz = z + size / 2;
  // The circle around a square: the road within `r` of the square is
  // within `r + around` of its middle.
  const around = size * Math.SQRT1_2;
  if (!index.within(cx, cz, reach + around)) return out;
  if (size > FINEST && index.within(cx, cz, size / 2 + around)) {
    const half = size / 2;
    leavesIn(x, z, index, reach, half, out);
    leavesIn(x + half, z, index, reach, half, out);
    leavesIn(x, z + half, index, reach, half, out);
    leavesIn(x + half, z + half, index, reach, half, out);
  } else {
    out.push({ x, z, size });
  }
  return out;
}

/** The largest squares that may hold ground within `reach` of the road,
 * the nearest to the road's start first. */
export function rootsAround(road: Road, reach: number): { x: number; z: number }[] {
  let x0 = Infinity;
  let x1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  for (let i = 0; i < road.n; i++) {
    x0 = Math.min(x0, road.x[i]);
    x1 = Math.max(x1, road.x[i]);
    z0 = Math.min(z0, road.z[i]);
    z1 = Math.max(z1, road.z[i]);
  }
  const out: { x: number; z: number }[] = [];
  const cx1 = Math.floor((x1 + reach) / ROOT);
  const cz1 = Math.floor((z1 + reach) / ROOT);
  for (let cx = Math.floor((x0 - reach) / ROOT); cx <= cx1; cx++) {
    for (let cz = Math.floor((z0 - reach) / ROOT); cz <= cz1; cz++) out.push({ x: cx * ROOT, z: cz * ROOT });
  }
  const far = (r: { x: number; z: number }) => Math.hypot(r.x + ROOT / 2 - road.x[0], r.z + ROOT / 2 - road.z[0]);
  return out.sort((a, b) => far(a) - far(b));
}
