import { Color } from "three";
import { expect, it } from "vitest";
import { ShaderChunk } from "three";
import { daylight, toned } from "./daylight";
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

it("knows a colour as the picture's tone leaves it, the way three.js draws the sky: the fog's colour (#440)", () => {
  const parts = (c: Color) => [c.r, c.g, c.b].map((v) => Math.round(v * 1e5) / 1e5);
  // No tone: the colour itself, and another object.
  const sky = new Color(0.2, 0.4, 0.6);
  expect(parts(toned(sky, "none", 1.7))).toEqual([0.2, 0.4, 0.6]);
  expect(toned(sky, "none", 1)).not.toBe(sky);
  // Linear: the exposure and no more, kept within what a screen has.
  expect(parts(toned(sky, "linear", 1.5))).toEqual([0.3, 0.6, 0.9]);
  expect(parts(toned(new Color(0.2, 0.4, 0.9), "linear", 2))).toEqual([0.4, 0.8, 1]);
  // Neutral, a night's sky: the least part is all but taken from each, so the sky is darker than its colour and purer.
  // 0.05 × 1.2 = 0.06, under 0.08: 0.06 − 6.25 × 0.06² = 0.0375 off each.
  expect(parts(toned(new Color(0.05, 0.1, 0.2), "neutral", 1.2))).toEqual([0.0225, 0.0825, 0.2025]);
  // By day the least is over 0.08: 0.04 off each.
  expect(parts(toned(new Color(0.5, 0.6, 0.7), "neutral", 1))).toEqual([0.46, 0.56, 0.66]);
  // Over 0.76 the brightest is bent under 1 and the colour paled a little:
  // peak 1.16, bent to 1 − 0.24² / (1.16 + 0.24 − 0.76) = 0.91, greyed by 1 − 1 / (0.15 × 0.25 + 1).
  const bright = toned(new Color(1.2, 0.6, 0.3), "neutral", 1);
  const grey = 1 - 1 / (0.15 * (1.16 - 0.91) + 1);
  expect(parts(bright)).toEqual([0.91, ((0.56 * 0.91) / 1.16) * (1 - grey) + 0.91 * grey, ((0.26 * 0.91) / 1.16) * (1 - grey) + 0.91 * grey].map((v) => Math.round(v * 1e5) / 1e5));
  // The film's curve: grey stays grey, 0.18 of it comes out near 0.12 at the exposure three.js counts as 1, black is black.
  const film = toned(new Color(0.18, 0.18, 0.18), "aces", 1);
  expect(Math.max(...parts(film)) - Math.min(...parts(film))).toBeLessThan(0.002);
  expect(film.g).toBeGreaterThan(0.2);
  expect(film.g).toBeLessThan(0.27);
  expect(parts(toned(new Color(0, 0, 0), "aces", 1))).toEqual([0, 0, 0]);
  expect(parts(toned(new Color(50, 50, 50), "aces", 1))).toEqual([1, 1, 1]);
  expect(toned(new Color(0.3, 0.1, 0.1), "aces", 2).r).toBeGreaterThan(toned(new Color(0.3, 0.1, 0.1), "aces", 1).r);
  // A colour through the film's curve, by three.js's own two matrices as its shader writes them (a matrix there is
  // three columns): every one of their eighteen numbers is in the answer, each in its place.
  const columns = (name: string) => {
    const said = new RegExp(`${name} = mat3\\(([^;]*)\\);`).exec(ShaderChunk.tonemapping_pars_fragment)![1];
    return [...said.matchAll(/vec3\(([^)]*)\)/g)].map((m) => m[1].split(",").map(Number));
  };
  const through = (m: number[][], v: number[]) => [0, 1, 2].map((row) => m[0][row] * v[0] + m[1][row] * v[1] + m[2][row] * v[2]);
  const [into, out] = [columns("ACESInputMat"), columns("ACESOutputMat")];
  expect([into.flat().length, out.flat().length]).toEqual([9, 9]);
  for (const [colour, exposure] of [[[0.3, 0.1, 0.05], 1], [[0.02, 0.4, 0.9], 1.3], [[0.7, 0.05, 0.4], 0.6]] as [number[], number][]) {
    const fit = through(into, colour.map((v) => (v * exposure) / 0.6)).map((v) => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081));
    const theirs = through(out, fit).map((v) => Math.round(Math.min(1, Math.max(0, v)) * 1e5) / 1e5);
    expect(parts(toned(new Color(colour[0], colour[1], colour[2]), "aces", exposure))).toEqual(theirs);
  }
  // The numbers are three.js's own: were its curves others, these lines of its shader would be.
  const theirs = ShaderChunk.tonemapping_pars_fragment;
  for (const line of ["float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;", "const float StartCompression = 0.8 - 0.04;", "const float Desaturation = 0.15;", "color *= toneMappingExposure / 0.6;", "vec3 a = v * ( v + 0.0245786 ) - 0.000090537;", "vec3 b = v * ( 0.983729 * v + 0.4329510 ) + 0.238081;", "vec3( 0.59719, 0.07600, 0.02840 )", "vec3(  1.60475, -0.10208, -0.00327 )"]) {
    expect(theirs, line).toContain(line);
  }
});

