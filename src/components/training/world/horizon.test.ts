import { expect, it } from "vitest";
import { HORIZON_REACH, SUN_SOFT, sunOver } from "./horizon";

const RAD = Math.PI / 180;
/** The way to a sun in the east (x), so high, radians. */
const east = (elevation: number): [number, number, number] => [Math.cos(elevation), Math.sin(elevation), 0];
/** A ridge across the way east: `high` metres over the plain, from `at` metres on, 200 m wide. */
const ridge = (at: number, high: number) => (x: number) => (x >= at && x < at + 200 ? high : 0);

it("tells how much of the sun stands over the terrain: all of it in the open, none behind a hill (#526)", () => {
  const flat = () => 0;
  // On a plain the sun is seen whole however low, and a sun overhead over anything.
  expect(sunOver(flat, [0, 1.5, 0], east(3 * RAD))).toBe(1);
  expect(sunOver(() => 5000, [0, 1.5, 0], [0, 1, 0])).toBe(1);
  // A ridge 300 m high 3 km off stands 5.7° over the eye: a sun at 3° is behind it, one at 9° clear of it.
  const hill = ridge(3000, 300);
  expect(sunOver(hill, [0, 0, 0], east(3 * RAD))).toBe(0);
  expect(sunOver(hill, [0, 0, 0], east(9 * RAD))).toBe(1);
  // It is the ridge towards the sun that hides it: not one behind the rider, nor one off to the side.
  expect(sunOver(hill, [0, 0, 0], [-Math.cos(3 * RAD), Math.sin(3 * RAD), 0])).toBe(1);
  expect(sunOver(hill, [0, 0, 0], [0, Math.sin(3 * RAD), Math.cos(3 * RAD)])).toBe(1);
  // The way to the sun is a way: its length is not asked.
  expect(sunOver(hill, [0, 0, 0], east(3 * RAD).map((v) => v * 40) as [number, number, number])).toBe(0);
});

it("lets the sun go behind a ridge little by little, half of it when it stands on the ridge (#526)", () => {
  // A wall from 1 km on to the end of what is asked, its top 100 m over the eye at 1 km: tan = 0.1.
  const wall = (x: number) => (x >= 1000 ? 100 + (x * x) / (2 * 6_371_000) : 0);
  const top = Math.atan(100 / 1000);
  // The first asking past 1 km is not at 1 km: the ridge is measured where it is asked.
  let seen = -Infinity;
  for (let d = 40; d <= HORIZON_REACH; d += Math.min(d * 0.1, 90)) if (d >= 1000) seen = Math.max(seen, Math.atan(100 / d));
  expect(seen).toBeLessThan(top);
  expect(sunOver(wall, [0, 0, 0], east(seen))).toBeCloseTo(0.5, 6);
  expect(sunOver(wall, [0, 0, 0], east(seen + SUN_SOFT))).toBe(1);
  expect(sunOver(wall, [0, 0, 0], east(seen - SUN_SOFT))).toBeCloseTo(0, 9);
  // Between, more of it the higher it stands, and smoothly from both ends.
  const quarter = sunOver(wall, [0, 0, 0], east(seen - SUN_SOFT / 2));
  expect(quarter).toBeCloseTo(0.15625, 6);
  expect(sunOver(wall, [0, 0, 0], east(seen + SUN_SOFT / 2))).toBeCloseTo(1 - 0.15625, 6);
  expect(SUN_SOFT).toBeCloseTo(1.2 * RAD, 9);
});

it("measures the ridge from the eye's own height, and not the bank by the road nor ground past its reach (#526)", () => {
  // The eye as high as the ridge sees over it.
  const hill = ridge(3000, 300);
  expect(sunOver(hill, [0, 300, 0], east(3 * RAD))).toBe(1);
  // And the eye moved is the ridge moved: 3 km from the eye, wherever the eye is.
  expect(sunOver((x) => hill(x - 5000), [5000, 0, 70], east(3 * RAD))).toBe(0);
  // A bank 30 m off, as high as a house, is not asked.
  expect(sunOver((x) => (x > 10 && x < 39 ? 10 : 0), [0, 1.5, 0], east(3 * RAD))).toBe(1);
  // Nor is a mountain farther than the reach.
  expect(HORIZON_REACH).toBe(12_000);
  expect(sunOver((x) => (x > HORIZON_REACH ? 9000 : 0), [0, 0, 0], east(3 * RAD))).toBe(1);
  // Far ground stands lower to the eye than its height tells, by the earth's curve: 300 m at 11 km would stand
  // 1.56° high on a flat earth and stands 1.51° on a round one; a sun between the two, with its disc, shows more.
  const far = ridge(11_000, 300);
  const round = sunOver(far, [0, 0, 0], east(1.55 * RAD));
  expect(round).toBeGreaterThan(0.5);
  expect(round).toBeLessThan(1);
});

it("follows the way to the sun whichever way it lies, north and south as east and west (#526)", () => {
  // A ridge across the way south (z grows south), 3 km off: it hides a low sun in the south and not one in the
  // north, the east or the west.
  const south = (_x: number, z: number) => (z >= 3000 && z < 3200 ? 300 : 0);
  const low = Math.sin(3 * RAD);
  const flat = Math.cos(3 * RAD);
  expect(sunOver(south, [0, 0, 0], [0, low, flat])).toBe(0);
  expect(sunOver(south, [0, 0, 0], [0, low, -flat])).toBe(1);
  expect(sunOver(south, [0, 0, 0], [flat, low, 0])).toBe(1);
  expect(sunOver(south, [0, 0, 0], [-flat, low, 0])).toBe(1);
  // A hill to the south-east is behind a sun in the south-east, and the way is a way whatever its length.
  const corner = (x: number, z: number) => (Math.hypot(x - 2000, z - 2000) < 300 ? 400 : 0);
  const diag = flat / Math.SQRT2;
  expect(sunOver(corner, [0, 0, 0], [diag, low, diag])).toBe(0);
  expect(sunOver(corner, [0, 0, 0], [diag * 7, low * 7, diag * 7])).toBe(0);
  expect(sunOver(corner, [0, 0, 0], [diag, low, -diag])).toBe(1);
  expect(sunOver(corner, [0, 0, 0], [flat, low, 0])).toBe(1);
});
