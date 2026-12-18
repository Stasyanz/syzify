import { Color } from "three";
import { expect, it } from "vitest";
import { daylight } from "./daylight";
import { NATURAL } from "./style";
import { skyward } from "./sun";

const RAD = Math.PI / 180;
const hex = (c: Color) => `#${c.getHexString()}`;
const round = (v: number[]) => v.map((n) => Math.round(n * 1000) / 1000 + 0);
const lit = (elevation: number, azimuth = 120) => daylight(NATURAL, { azimuth: azimuth * RAD, elevation: elevation * RAD });
const { low, night } = NATURAL.times;

it("lights a full day as the style says, from where the sun stands", () => {
  for (const height of [22, 60]) {
    const day = lit(height);
    expect([hex(day.sky.horizon), hex(day.sky.zenith), day.sky.glowing]).toEqual([NATURAL.sky.horizon, NATURAL.sky.zenith, 0]);
    expect([hex(day.air.sky), hex(day.air.ground), day.air.strength]).toEqual([NATURAL.light.sky, NATURAL.light.ground, NATURAL.light.ambient]);
    expect([hex(day.sun.color), day.sun.strength]).toEqual([NATURAL.light.sun, NATURAL.light.sunStrength]);
    expect(round(day.sun.from)).toEqual(round(skyward({ azimuth: 120 * RAD, elevation: height * RAD })));
    expect(day.sunAt).toEqual(day.sun.from);
    expect([day.exposure, day.night]).toEqual([NATURAL.post.exposure, 0]);
    // A day's sky has no glow of its own: what is mixed toward it is the horizon's colour.
    expect(hex(day.sky.glow)).toBe(NATURAL.sky.horizon);
  }
});

it("lights a low sun as the style's low sun, glowing, its shadows not without end", () => {
  for (const height of [3, 0, -1.5]) {
    const dusk = lit(height);
    expect([hex(dusk.sky.horizon), hex(dusk.sky.zenith), hex(dusk.sky.glow), dusk.sky.glowing]).toEqual([low.sky.horizon, low.sky.zenith, low.sky.glow, 1]);
    expect([hex(dusk.air.sky), hex(dusk.air.ground), dusk.air.strength]).toEqual([low.light.sky, low.light.ground, low.light.ambient]);
    expect([hex(dusk.sun.color), dusk.sun.strength]).toEqual([low.light.sun, low.light.sunStrength]);
    // The light is cast from 4° at the lowest; the glow is where the sun is.
    expect(round(dusk.sun.from)).toEqual(round(skyward({ azimuth: 120 * RAD, elevation: 4 * RAD })));
    expect(round(dusk.sunAt)).toEqual(round(skyward({ azimuth: 120 * RAD, elevation: height * RAD })));
    expect([dusk.exposure, dusk.night]).toEqual([low.exposure, 0]);
  }
  // At 4° and over, the light is cast from where the sun is.
  expect(round(lit(5).sun.from)).toEqual(round(skyward({ azimuth: 120 * RAD, elevation: 5 * RAD })));
});

it("lights the night as the style's night, by a moon across the sky from the sun", () => {
  for (const height of [-9, -40]) {
    const dark = lit(height);
    expect([hex(dark.sky.horizon), hex(dark.sky.zenith), dark.sky.glowing]).toEqual([night.sky.horizon, night.sky.zenith, 0]);
    expect([hex(dark.air.sky), hex(dark.air.ground), dark.air.strength]).toEqual([night.light.sky, night.light.ground, night.light.ambient]);
    expect([hex(dark.sun.color), dark.sun.strength]).toEqual([night.light.sun, night.light.sunStrength]);
    expect(round(dark.sun.from)).toEqual(round(skyward({ azimuth: 300 * RAD, elevation: 48 * RAD })));
    expect(dark.sunAt[1]).toBeLessThan(0);
    expect([dark.exposure, dark.night]).toEqual([night.exposure, 1]);
  }
});

it("mixes the times between them by the sun's height", () => {
  // Halfway from the low sun to the day: half of each.
  const half = lit(12.5);
  expect(half.air.strength).toBeCloseTo((NATURAL.light.ambient + low.light.ambient) / 2, 6);
  expect(half.sun.strength).toBeCloseTo((NATURAL.light.sunStrength + low.light.sunStrength) / 2, 6);
  expect(half.sky.glowing).toBeCloseTo(0.5, 6);
  expect(half.night).toBe(0);
  const mixed = new Color(NATURAL.sky.horizon).lerp(new Color(low.sky.horizon), 0.5);
  expect(round(half.sky.horizon.toArray())).toEqual(round(mixed.toArray()));
  // A quarter of the way, the share is not a quarter: the mix eases in and out.
  expect(lit(7.75).sky.glowing).toBeCloseTo(1 - 0.15625, 6);
  expect(lit(-7.125).night).toBeCloseTo(1 - 0.15625, 6);
  // Halfway from the night to the low sun: half the night, half the lamps' light.
  const dusk = lit(-5.25);
  expect(dusk.night).toBeCloseTo(0.5, 6);
  expect(dusk.sky.glowing).toBeCloseTo(0.5, 6);
  expect(dusk.air.strength).toBeCloseTo((night.light.ambient + low.light.ambient) / 2, 6);
  expect(dusk.exposure).toBeCloseTo((night.exposure + low.exposure) / 2, 6);
  // The shares never go under nothing or over all.
  for (let height = -30; height <= 60; height += 0.5) {
    const any = lit(height);
    expect(any.night).toBeGreaterThanOrEqual(0);
    expect(any.night).toBeLessThanOrEqual(1);
    expect(any.sky.glowing).toBeGreaterThanOrEqual(-1e-12);
    expect(any.sky.glowing).toBeLessThanOrEqual(1);
  }
});

it("dims the light to nothing where the sun hands over to the moon, and back", () => {
  // The handover is at −4°, 2.5° wide each way.
  expect(lit(-4).sun.strength).toBe(0);
  expect(lit(-1.5).sun.strength).toBeCloseTo(low.light.sunStrength, 6);
  const before = lit(-3);
  const share = 1 - before.night;
  expect(before.sun.strength).toBeCloseTo((low.light.sunStrength * share + night.light.sunStrength * before.night) * (1 / 2.5), 6);
  // Still the sun's side just over −4°, the moon's just under.
  expect(round(lit(-3.99).sun.from)).toEqual(round(skyward({ azimuth: 120 * RAD, elevation: 4 * RAD })));
  expect(round(lit(-4.01).sun.from)).toEqual(round(skyward({ azimuth: 300 * RAD, elevation: 48 * RAD })));
  const after = lit(-5);
  expect(after.sun.strength).toBeCloseTo((low.light.sunStrength * (1 - after.night) + night.light.sunStrength * after.night) * (1 / 2.5), 6);
  expect(lit(-6.5).sun.strength).toBeCloseTo(low.light.sunStrength * (1 - lit(-6.5).night) + night.light.sunStrength * lit(-6.5).night, 6);
});
