import { expect, it } from "vitest";
import { fbm, frameAt, hash2, lerp, smoothstep, tileX, tileY, toLat, toLon, toX, toZ, valueNoise } from "./geo";

it("measures metres east and south of the frame's own point (#434)", () => {
  const f = frameAt(45, 7);
  expect(toX(f, 7)).toBe(0);
  expect(toZ(f, 45)).toBe(-0);
  // A hundredth of a degree north is about 1.1 km toward −z; east, less by the latitude.
  expect(toZ(f, 45.01)).toBeCloseTo(-1111.3, 1);
  expect(toX(f, 7.01)).toBeCloseTo(1113.2 * Math.cos(Math.PI / 4), 1);
  // And back.
  expect(toLon(f, toX(f, 7.123))).toBeCloseTo(7.123, 9);
  expect(toLat(f, toZ(f, 45.456))).toBeCloseTo(45.456, 9);
});

it("places a point on the web map's tile grid", () => {
  expect(tileX(0, 1)).toBe(1);
  expect(tileY(0, 1)).toBeCloseTo(1, 12);
  expect(tileX(-180, 3)).toBe(0);
  // 45° N is 0.3597 of the way down the map: row 2946 of 8192 at zoom 13.
  expect(Math.floor(tileX(7.0, 13))).toBe(4255);
  expect(Math.floor(tileY(45.0, 13))).toBe(2946);
});

it("eases between two edges and holds outside them", () => {
  expect(smoothstep(2, 4, 1)).toBe(0);
  expect(smoothstep(2, 4, 5)).toBe(1);
  expect(smoothstep(2, 4, 3)).toBe(0.5);
  expect(smoothstep(2, 4, 2.5)).toBeLessThan(0.25);
  expect(lerp(10, 20, 0.25)).toBe(12.5);
});

it("gives the same number for the same cell, in [0, 1), and another next door", () => {
  const seen = new Set<number>();
  for (let x = -20; x < 20; x++) {
    for (let z = -20; z < 20; z++) {
      const h = hash2(x, z);
      expect(h).toBe(hash2(x, z));
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);
      seen.add(h);
    }
  }
  expect(seen.size).toBeGreaterThan(1590);
});

it("makes smooth noise: the cell's own number at a whole point, no jump across one", () => {
  expect(valueNoise(3, -7)).toBe(hash2(3, -7));
  expect(Math.abs(valueNoise(2.999, 5.4) - valueNoise(3.001, 5.4))).toBeLessThan(0.01);
  for (let i = 0; i < 200; i++) {
    const v = fbm(i * 0.37, i * -0.53);
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThan(1);
  }
});
