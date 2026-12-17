/** The world's own flat frame (#434): metres east (x) and south (z) of a
 * point near the course, heights up (y). North is −z, as three.js looks. */
export interface Frame {
  lat0: number;
  lon0: number;
  /** Metres a degree of latitude, of longitude at `lat0`. */
  mLat: number;
  mLon: number;
}

const RAD = Math.PI / 180;

export function frameAt(lat0: number, lon0: number): Frame {
  return { lat0, lon0, mLat: 111_132, mLon: 111_320 * Math.cos(lat0 * RAD) };
}

export const toX = (f: Frame, lon: number) => (lon - f.lon0) * f.mLon;
export const toZ = (f: Frame, lat: number) => -(lat - f.lat0) * f.mLat;
export const toLon = (f: Frame, x: number) => f.lon0 + x / f.mLon;
export const toLat = (f: Frame, z: number) => f.lat0 - z / f.mLat;

/** A place on the web map's tile grid at `zoom`, in tiles and parts of one. */
export const tileX = (lon: number, zoom: number) => ((lon + 180) / 360) * 2 ** zoom;
export const tileY = (lat: number, zoom: number) => ((1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2) * 2 ** zoom;

/** `a` to `b` by `t`. */
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** 0 at `lo` and below, 1 at `hi` and above, eased between. */
export function smoothstep(lo: number, hi: number, v: number): number {
  const t = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
}

/** A number in [0, 1) from two whole ones, the same every time. */
export function hash2(ix: number, iz: number): number {
  let h = Math.imul(ix, 0x9e3779b1) ^ (Math.imul(iz, 0x85ebca77) + 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

/** Smooth noise in [0, 1): `hash2` at the whole points, eased between. */
export function valueNoise(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  return lerp(lerp(hash2(ix, iz), hash2(ix + 1, iz), ux), lerp(hash2(ix, iz + 1), hash2(ix + 1, iz + 1), ux), uz);
}

/** Two octaves of `valueNoise`, in [0, 1). */
export function fbm(x: number, z: number): number {
  return (valueNoise(x, z) * 2 + valueNoise(x * 2.3 + 17.1, z * 2.3 - 9.4)) / 3;
}
