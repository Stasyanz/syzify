import { Color, InstancedMesh, Matrix4, Quaternion, Vector3, type BufferGeometry, type Material } from "three";
import { hash2 } from "./geo";
import type { HouseModel } from "./models";
import type { Building } from "./places";
import type { Rgb } from "./style";

/** A building drawn as a model: which, where, turned and sized how. */
export interface Fit {
  /** The model's place among the style's houses. */
  model: number;
  /** The middle of the building's box on the ground. */
  x: number;
  z: number;
  /** The turn about the vertical that lays the model's long side along the building's, radians. */
  turn: number;
  /** The box's sides, metres, the long one first. */
  length: number;
  width: number;
  /** The building's height, metres. */
  height: number;
}

/** A building is a house (and not a block) when its outline fills this much
 * of the box around it… */
export const BOXY = 0.82;
/** …and the box is no longer and no narrower than this, metres. */
export const LONGEST = 30;
const NARROWEST = 4;
/** A model is stretched no further than this, either way, along any side. */
const STRETCH = 1.7;

/** The smallest box around an outline (x and z in turn) with a side along
 * one of the outline's own: its middle, its sides (the long one first), and
 * the direction of the long side. */
export function boxAround(ring: ArrayLike<number>): { x: number; z: number; length: number; width: number; dx: number; dz: number } {
  const n = ring.length / 2;
  let best = { x: 0, z: 0, length: Infinity, width: Infinity, dx: 1, dz: 0 };
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ex = ring[j * 2] - ring[i * 2];
    const ez = ring[j * 2 + 1] - ring[i * 2 + 1];
    const edge = Math.hypot(ex, ez);
    if (edge < 1e-6) continue;
    const ux = ex / edge;
    const uz = ez / edge;
    let a0 = Infinity;
    let a1 = -Infinity;
    let b0 = Infinity;
    let b1 = -Infinity;
    for (let k = 0; k < n; k++) {
      const a = ring[k * 2] * ux + ring[k * 2 + 1] * uz;
      const b = -ring[k * 2] * uz + ring[k * 2 + 1] * ux;
      a0 = Math.min(a0, a);
      a1 = Math.max(a1, a);
      b0 = Math.min(b0, b);
      b1 = Math.max(b1, b);
    }
    if ((a1 - a0) * (b1 - b0) >= best.length * best.width) continue;
    const along = a1 - a0 >= b1 - b0;
    const ma = (a0 + a1) / 2;
    const mb = (b0 + b1) / 2;
    best = {
      x: ma * ux - mb * uz,
      z: ma * uz + mb * ux,
      length: along ? a1 - a0 : b1 - b0,
      width: along ? b1 - b0 : a1 - a0,
      dx: along ? ux : -uz,
      dz: along ? uz : ux,
    };
  }
  return best;
}

/** The area of an outline, metres². */
export function areaOf(ring: ArrayLike<number>): number {
  let twice = 0;
  for (let i = 0, n = ring.length; i < n; i += 2) {
    const j = (i + 2) % n;
    twice += ring[i] * ring[j + 1] - ring[j] * ring[i + 1];
  }
  return Math.abs(twice) / 2;
}

/** The house a building is drawn as, or null where none fits and it stays a
 * plain block: an outline that is no box (an L, a yard, a row of houses), a
 * hall, a tower. Of the models that fit, the one least stretched. */
export function fitHouse(building: Building, models: HouseModel[]): Fit | null {
  const box = boxAround(building.ring);
  if (box.length > LONGEST || box.width < NARROWEST) return null;
  if (areaOf(building.ring) < BOXY * box.length * box.width) return null;
  let model = -1;
  let least = Math.log(STRETCH);
  models.forEach((m, i) => {
    // How far from the model's own shape, the worst of its three sides.
    // A town's block is for a building as high as one: its floors and shops squeezed onto a cottage are no cottage (#437).
    if (building.height < (m.from ?? 0)) return;
    const off = Math.max(Math.abs(Math.log(box.length / m.length)), Math.abs(Math.log(box.width / m.width)), Math.abs(Math.log(building.height / m.height)));
    if (off < least) {
      least = off;
      model = i;
    }
  });
  if (model < 0) return null;
  // Which end is the front is not known: one or the other, by the place.
  const flip = hash2(Math.round(box.x), Math.round(box.z)) < 0.5 ? Math.PI : 0;
  return { model, x: box.x, z: box.z, turn: Math.atan2(-box.dz, box.dx) + flip, length: box.length, width: box.width, height: building.height };
}

/** A house's plinth goes at least this far into the ground under its
 * lowest corner, metres. */
const SUNK = 0.2;

/** One draw call for the houses `fits` of one model, each stretched to its
 * building, stood on the ground and tinted by one of `tints`. A house's
 * floor is as high as the ground's highest corner under it, unless its
 * plinth (stretched with the house) would then not reach the lowest. */
export function houses(shape: BufferGeometry, model: HouseModel, material: Material, fits: Fit[], height: (x: number, z: number) => number, tints: Rgb[]): InstancedMesh {
  const mesh = new InstancedMesh(shape, material, fits.length);
  const m = new Matrix4();
  const q = new Quaternion();
  const up = new Vector3(0, 1, 0);
  const tint = new Color();
  fits.forEach((fit, i) => {
    const cos = Math.cos(fit.turn);
    const sin = Math.sin(fit.turn);
    let low = Infinity;
    let high = -Infinity;
    for (const [a, b] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]) {
      const lx = a * fit.length;
      const lz = b * fit.width;
      const y = height(fit.x + lx * cos + lz * sin, fit.z - lx * sin + lz * cos);
      low = Math.min(low, y);
      high = Math.max(high, y);
    }
    q.setFromAxisAngle(up, fit.turn);
    const tall = fit.height / model.height;
    const y = Math.min(high, low + Math.max(0, model.plinth * tall - SUNK));
    m.compose(new Vector3(fit.x, y, fit.z), q, new Vector3(fit.length / model.length, tall, fit.width / model.width));
    mesh.setMatrixAt(i, m);
    const [r, g, b] = tints[Math.floor(hash2(Math.round(fit.x * 3), Math.round(fit.z * 3)) * tints.length)];
    mesh.setColorAt(i, tint.setRGB(r, g, b));
  });
  mesh.instanceMatrix.needsUpdate = true;
  mesh.computeBoundingSphere();
  return mesh;
}
