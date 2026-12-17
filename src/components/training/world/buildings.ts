import { BufferAttribute, BufferGeometry } from "three";
import { hash2 } from "./geo";
import type { Building } from "./places";

// The buildings of the map as plain blocks (#436): walls on each one's
// outline, a flat top. Where they stand and how high is the map's; what a
// house of the region looks like is a style's (#437).

/** A building's walls go this far into the ground under its lowest corner,
 * metres: on a slope no daylight shows under it. */
const FOOTING = 1.5;

type Rgb = [number, number, number];
const WALLS: Rgb[] = [
  [0.8, 0.76, 0.68],
  [0.74, 0.7, 0.64],
  [0.83, 0.8, 0.74],
  [0.7, 0.64, 0.56],
];
const ROOF_LOW: Rgb = [0.42, 0.2, 0.15];
const ROOF_HIGH: Rgb = [0.4, 0.4, 0.42];
/** A building taller than this has a flat grey roof, not a tiled one, metres. */
const TALL = 14;

/** Twice the area of an outline (x and z in turn): below zero it runs
 * counter-clockwise seen from above, z being south. */
export function outlineArea(ring: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0, n = ring.length; i < n; i += 2) {
    const j = (i + 2) % n;
    sum += ring[i] * ring[j + 1] - ring[j] * ring[i + 1];
  }
  return sum;
}

/** The triangles that fill an outline that runs counter-clockwise seen from
 * above: corner numbers, three to a triangle, each facing up. Ears are cut
 * one by one; an outline that crosses itself is closed as a fan. */
export function triangulate(ring: ArrayLike<number>): number[] {
  const left: number[] = [];
  for (let i = 0; i < ring.length / 2; i++) left.push(i);
  const out: number[] = [];
  const cross = (a: number, b: number, c: number) => (ring[b * 2] - ring[a * 2]) * (ring[c * 2 + 1] - ring[b * 2 + 1]) - (ring[b * 2 + 1] - ring[a * 2 + 1]) * (ring[c * 2] - ring[b * 2]);
  while (left.length > 3) {
    let cut = -1;
    for (let i = 0; i < left.length && cut < 0; i++) {
      const a = left[(i + left.length - 1) % left.length];
      const b = left[i];
      const c = left[(i + 1) % left.length];
      // A corner that turns the outline's own way, with no other corner in it.
      if (cross(a, b, c) >= 0) continue;
      let clear = true;
      for (const p of left) {
        if (p === a || p === b || p === c) continue;
        if (cross(a, b, p) <= 0 && cross(b, c, p) <= 0 && cross(c, a, p) <= 0) {
          clear = false;
          break;
        }
      }
      if (clear) cut = i;
    }
    if (cut < 0) break;
    out.push(left[(cut + left.length - 1) % left.length], left[cut], left[(cut + 1) % left.length]);
    left.splice(cut, 1);
  }
  for (let i = 1; i + 1 < left.length; i++) out.push(left[0], left[i], left[i + 1]);
  return out;
}

/** The blocks of `buildings` as one shape, each standing on the ground
 * that `height` tells: its top level, over its highest corner. */
export function buildingBlocks(buildings: Building[], height: (x: number, z: number) => number): BufferGeometry {
  const position: number[] = [];
  const color: number[] = [];
  const index: number[] = [];
  for (const building of buildings) {
    // Counter-clockwise seen from above, whichever way the map drew it.
    const ring = outlineArea(building.ring) < 0 ? building.ring : turned(building.ring);
    const corners = ring.length / 2;
    let low = Infinity;
    let high = -Infinity;
    for (let i = 0; i < corners; i++) {
      const y = height(ring[i * 2], ring[i * 2 + 1]);
      low = Math.min(low, y);
      high = Math.max(high, y);
    }
    const foot = low - FOOTING;
    const top = high + building.height;
    const pick = hash2(Math.round(ring[0]), Math.round(ring[1]));
    const wall = WALLS[Math.floor(pick * WALLS.length)];
    const roof = building.height > TALL ? ROOF_HIGH : ROOF_LOW;
    // Every wall has corners of its own, so that it is lit as a flat face.
    for (let i = 0; i < corners; i++) {
      const j = (i + 1) % corners;
      const at = position.length / 3;
      position.push(ring[i * 2], foot, ring[i * 2 + 1], ring[i * 2], top, ring[i * 2 + 1], ring[j * 2], top, ring[j * 2 + 1], ring[j * 2], foot, ring[j * 2 + 1]);
      // Darker toward the ground, as a wall under its eaves is.
      color.push(...shade(wall, 0.82), ...wall, ...wall, ...shade(wall, 0.82));
      // Seen from outside the next corner is to the right: bottom, bottom, top.
      index.push(at, at + 3, at + 2, at, at + 2, at + 1);
    }
    const at = position.length / 3;
    for (let i = 0; i < corners; i++) {
      position.push(ring[i * 2], top, ring[i * 2 + 1]);
      color.push(...roof);
    }
    for (const corner of triangulate(ring)) index.push(at + corner);
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array(position), 3));
  g.setAttribute("color", new BufferAttribute(new Float32Array(color), 3));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}

const shade = (c: Rgb, by: number): Rgb => [c[0] * by, c[1] * by, c[2] * by];

/** The same outline, run the other way. */
function turned(ring: ArrayLike<number>): Float32Array {
  const out = new Float32Array(ring.length);
  for (let i = 0, n = ring.length / 2; i < n; i++) {
    out[i * 2] = ring[(n - 1 - i) * 2];
    out[i * 2 + 1] = ring[(n - 1 - i) * 2 + 1];
  }
  return out;
}
