import { AdditiveBlending, Color, LineSegments, NormalBlending, Points, type ShaderMaterial, Vector3 } from "three";
import { expect, it, vi } from "vitest";
import type { Daylight } from "./daylight";
import { NATURAL, type Style, type WeatherLook } from "./style";
import { falling, flakeScale, weathered } from "./weather";

const day = (night = 0): Daylight => ({
  sky: { horizon: new Color(0.8, 0.6, 0.4), zenith: new Color(0.2, 0.4, 0.8), glow: new Color(1, 0.5, 0), glowing: 0.5 },
  air: { sky: new Color(0.6, 0.8, 1), ground: new Color(0.4, 0.4, 0.2), strength: 1.2 },
  sun: { color: new Color(1, 0.9, 0.7), strength: 2.5, from: [0.6, 0.8, 0], shown: 0.7 },
  sunAt: [0.6, 0.8, 0],
  exposure: 1.1,
  night,
});
const styled = (look: WeatherLook): Style => ({ ...NATURAL, weather: { rain: look } });
const rgb = (c: Color) => c.toArray().map((n) => Math.round(n * 1e4) / 1e4);
/** As bright as a colour is: what it goes grey to. */
const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

it("leaves a clear day as it is, and so a weather the style has not (#439)", () => {
  const noon = day();
  for (const air of [weathered(NATURAL, noon, undefined), weathered(NATURAL, noon, "clear"), weathered({ ...NATURAL, weather: undefined }, noon, "rain"), weathered({ ...NATURAL, weather: { fog: NATURAL.weather!.fog } }, noon, "snow")]) {
    expect(air.day).toBe(noon);
    expect(air.clouds.cover).toBe(0);
    expect(air.fog).toBe(NATURAL.fog);
    expect([air.shadows, air.fallLight, air.wet]).toEqual([true, 1, 0]);
  }
  // The natural style has the four, and rain and snow fall in theirs alone.
  expect(Object.keys(NATURAL.weather!)).toEqual(["cloudy", "fog", "rain", "snow"]);
  expect([NATURAL.weather!.cloudy!.fall, NATURAL.weather!.fog!.fall, NATURAL.weather!.rain!.fall!.kind, NATURAL.weather!.snow!.fall!.kind]).toEqual([undefined, undefined, "rain", "snow"]);
});

it("greys the day under clouds, takes the sun's light and brings the fog near", () => {
  const air = weathered(styled({ clouds: 0.8, grey: 0.5, dark: 0.4, sun: 0.1, air: 1.5, fog: { near: 10, far: 900 } }), day(), "rain");
  // Halfway to the grey as bright as itself.
  const grey = luma(0.8, 0.6, 0.4);
  expect(rgb(air.day.sky.horizon)).toEqual([0.8, 0.6, 0.4].map((c) => Math.round(((c + grey) / 2) * 1e4) / 1e4));
  const high = luma(0.2, 0.4, 0.8);
  expect(rgb(air.day.sky.zenith)).toEqual([0.2, 0.4, 0.8].map((c) => Math.round(((c + high) / 2) * 1e4) / 1e4));
  expect(rgb(air.day.sun.color)[0]).toBeCloseTo((1 + luma(1, 0.9, 0.7)) / 2, 4);
  // How much of the sun its hour shows is the hour's, whatever the weather takes of its light (#526).
  expect(air.day.sun.shown).toBe(0.7);
  expect(rgb(air.day.air.sky)[2]).toBeCloseTo((1 + luma(0.6, 0.8, 1)) / 2, 4);
  expect(rgb(air.day.air.ground)[2]).toBeCloseTo((0.2 + luma(0.4, 0.4, 0.2)) / 2, 4);
  expect(rgb(air.day.sky.glow)[2]).toBeCloseTo(luma(1, 0.5, 0) / 2, 4);
  // A tenth of the sun, half as much again of the sky's light; the glow around the sun is seen through what is not cloud.
  expect(air.day.sun.strength).toBeCloseTo(0.25, 9);
  expect(air.day.air.strength).toBeCloseTo(1.8, 9);
  expect(air.day.sky.glowing).toBeCloseTo(0.1, 9);
  expect([air.day.sun.from, air.day.sunAt, air.day.exposure, air.day.night]).toEqual([[0.6, 0.8, 0], [0.6, 0.8, 0], 1.1, 0]);
  expect(air.fog).toEqual({ near: 10, far: 900 });
  expect(air.clouds.cover).toBe(0.8);
  // A cloud is lighter than the sky's edge above, 0.6 × (1 − 0.4) of the way to white, and darker underneath.
  const edge = air.day.sky.horizon;
  expect(air.clouds.lit.r).toBeCloseTo(edge.r + (1 - edge.r) * 0.36, 6);
  expect(air.clouds.shade.g).toBeCloseTo(edge.g * (1 - 0.45 * 0.4) * 0.75 + air.day.sky.zenith.g * 0.25, 6);
  expect(luma(...(air.clouds.shade.toArray() as [number, number, number]))).toBeLessThan(luma(...(edge.toArray() as [number, number, number])));
  // A tenth of the sun casts no shadow; a fifth does, and all of it.
  expect(air.shadows).toBe(false);
  const sunny = (sun: number) => weathered(styled({ clouds: 0.8, grey: 0.5, dark: 0.4, sun, air: 1 }), day(), "rain").shadows;
  expect([sunny(0.19), sunny(0.2), sunny(1)]).toEqual([false, true, true]);
  // What falls has no light of its own: by day it is seen wholly, at night an eighth of it, between them by the night's share.
  expect(air.fallLight).toBe(1);
  const seen = (night: number, weather?: "rain") => weathered(NATURAL, day(night), weather).fallLight;
  expect([seen(1, "rain"), seen(0.5, "rain"), seen(1)].map((n) => Math.round(n * 1e6) / 1e6)).toEqual([0.12, 0.56, 0.12]);
  // The road is as wet as the weather says, and dry in one that does not say.
  expect(air.wet).toBe(0);
  expect(weathered(styled({ clouds: 1, grey: 0, dark: 0, sun: 1, air: 1, wet: 0.6 }), day(), "rain").wet).toBe(0.6);
  // Rain lands on the road by how thick it falls (#518): a downpour wholly, a drizzle a little, snow not at
  // all, and nothing where nothing falls.
  const lands = (fall?: WeatherLook["fall"]) => weathered(styled({ clouds: 1, grey: 0, dark: 0, sun: 1, air: 1, wet: 1, fall }), day(), "rain").drops;
  expect(air.drops).toBe(0);
  expect(weathered(NATURAL, day(), undefined).drops).toBe(0);
  expect(lands()).toBe(0);
  expect(lands({ kind: "rain", count: 5000, color: "#ffffff", opacity: 0.3 })).toBe(1);
  expect(lands({ kind: "rain", count: 20000, color: "#ffffff", opacity: 0.3 })).toBe(1);
  expect(lands({ kind: "rain", count: 1000, color: "#ffffff", opacity: 0.3 })).toBe(0.2);
  expect(lands({ kind: "snow", count: 5000, color: "#ffffff", opacity: 0.3 })).toBe(0);
  expect([weathered(NATURAL, day(), "rain").drops, weathered(NATURAL, day(), "snow").drops]).toEqual([1, 0]);
  expect([NATURAL.weather!.cloudy!.wet, NATURAL.weather!.fog!.wet, NATURAL.weather!.rain!.wet, NATURAL.weather!.snow!.wet]).toEqual([undefined, undefined, 1, 0.35]);
  // What was given is not changed.
  expect(rgb(day().sky.horizon)).toEqual([0.8, 0.6, 0.4]);
});

it("keeps the style's fog in a weather that names none, and a night's clouds no lighter than the night", () => {
  const look: WeatherLook = { clouds: 1, grey: 0, dark: 0, sun: 1, air: 1 };
  const air = weathered(styled(look), day(1), "rain");
  expect(air.fog).toBe(NATURAL.fog);
  expect(rgb(air.clouds.lit)).toEqual([0.8, 0.6, 0.4]);
  expect(rgb(air.day.sky.zenith)).toEqual([0.2, 0.4, 0.8]);
  expect(air.day.sky.glowing).toBe(0);
  // Half a night: half as far to white.
  expect(weathered(styled(look), day(0.5), "rain").clouds.lit.r).toBeCloseTo(0.8 + 0.2 * 0.3, 6);
});

it("hides the sky in a fog: all of it, the clouds too, is the colour of its edge", () => {
  const look: WeatherLook = { clouds: 1, grey: 0.5, dark: 0.6, sun: 0.1, air: 1, veil: 1 };
  const air = weathered(styled(look), day(), "rain");
  const edge = rgb(air.day.sky.horizon);
  expect([rgb(air.day.sky.zenith), rgb(air.clouds.lit), rgb(air.clouds.shade)]).toEqual([edge, edge, edge]);
  // Half a veil: halfway.
  const half = weathered(styled({ ...look, veil: 0.5 }), day(), "rain");
  const none = weathered(styled({ ...look, veil: 0 }), day(), "rain");
  expect(half.day.sky.zenith.b).toBeCloseTo((none.day.sky.zenith.b + none.day.sky.horizon.b) / 2, 6);
  expect(half.clouds.lit.r).toBeCloseTo((none.clouds.lit.r + none.day.sky.horizon.r) / 2, 6);
  // A cloud's underside takes of the sky over it, which the veil has lightened too: more than halfway.
  expect(half.clouds.shade.r).toBeGreaterThan((none.clouds.shade.r + none.day.sky.horizon.r) / 2);
  expect(half.clouds.shade.r).toBeLessThan(none.day.sky.horizon.r);
  expect(NATURAL.weather!.fog!.veil).toBe(1);
});

const BOX = [56, 36, 56];
const uniforms = (mesh: { material: unknown }) => (mesh.material as ShaderMaterial).uniforms;
const mod = (v: number, by: number) => ((v % by) + by) % by;

it("makes rain of short lines and snow of points, in a box about the eye", () => {
  const rain = falling({ kind: "rain", count: 300, color: "#8090a0", opacity: 0.3 });
  expect(rain.mesh).toBeInstanceOf(LineSegments);
  const at = rain.mesh.geometry.getAttribute("position");
  const end = rain.mesh.geometry.getAttribute("end");
  expect([at.count, end.count]).toEqual([600, 600]);
  const seen = new Set<string>();
  for (let i = 0; i < 600; i += 2) {
    // A drop's two ends stand in one place; the shader draws the second where the drop was a moment before.
    expect([at.getX(i + 1), at.getY(i + 1), at.getZ(i + 1)]).toEqual([at.getX(i), at.getY(i), at.getZ(i)]);
    expect([end.getX(i), end.getX(i + 1)]).toEqual([0, 1]);
    [at.getX(i), at.getY(i), at.getZ(i)].forEach((v, k) => {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(BOX[k]);
    });
    seen.add(`${Math.floor(at.getX(i) / 14)},${Math.floor(at.getY(i) / 9)},${Math.floor(at.getZ(i) / 14)}`);
  }
  // All over the box: in most of its 64 parts.
  expect(seen.size).toBeGreaterThan(55);
  const u = uniforms(rain.mesh);
  expect((u.box.value as Vector3).toArray()).toEqual(BOX);
  // 35 ms of a fall at 11 m/s, a little aslant: 39 cm, upward.
  expect((u.streak.value as Vector3).toArray().map((n) => Math.round(n * 1e4) / 1e4)).toEqual([-0.056, 0.385, -0.0245]);
  expect((u.color.value as Color).getHexString()).toBe("8090a0");
  expect(u.opacity.value).toBe(0.3);
  const material = rain.mesh.material as ShaderMaterial;
  expect([material.transparent, material.depthWrite, material.fog, material.blending]).toEqual([true, false, false, AdditiveBlending]);
  expect(material.fragmentShader).not.toContain("discard");
  // The shader's half of it: a drop is where it stands in the box, counted from the eye, about the eye; its second
  // end, and that alone, a streak away; and it fades toward the box's sides, which else would be seen as walls.
  expect(material.vertexShader).toContain("vec3 p = mod(position + shift, box) - 0.5 * box + end * streak;");
  expect(material.vertexShader).toContain("near = 1.0 - smoothstep(0.32, 0.5, length(p.xz) / box.x);");
  expect(material.fragmentShader).toContain("gl_FragColor = vec4(color * light, opacity * near);");
  // Seen wholly until told how light it is.
  expect(u.light.value).toBe(1);
  rain.light(0.3);
  expect(u.light.value).toBe(0.3);
  // Wherever the eye is: its bounds are no place to cull it by. Drawn over the world.
  expect([rain.mesh.frustumCulled, rain.mesh.renderOrder]).toEqual([false, 2]);

  const snow = falling({ kind: "snow", count: 200, color: "#ffffff", opacity: 0.9 });
  expect(snow.mesh).toBeInstanceOf(Points);
  expect(snow.mesh.geometry.getAttribute("position").count).toBe(200);
  expect(Array.from(snow.mesh.geometry.getAttribute("end").array).every((v) => v === 0)).toBe(true);
  expect((uniforms(snow.mesh).streak.value as Vector3).toArray()).toEqual([0, 0, 0]);
  const flakes = snow.mesh.material as ShaderMaterial;
  expect(flakes.blending).toBe(NormalBlending);
  // A flake is round, and no wider than nine pixels however near.
  expect(flakes.fragmentShader).toContain("discard");
  expect(flakes.vertexShader).toContain("clamp(scale / -seen.z, 1.5, 9.0)");
  // The same rain every time, and another from another seed.
  const again = falling({ kind: "rain", count: 300, color: "#8090a0", opacity: 0.3 });
  expect(Array.from(again.mesh.geometry.getAttribute("position").array)).toEqual(Array.from(at.array));
  expect(Array.from(falling({ kind: "rain", count: 300, color: "#8090a0", opacity: 0.3 }, 7).mesh.geometry.getAttribute("position").array)).not.toEqual(Array.from(at.array));
});

it("lets it fall in the world and not before the eye: the box goes with the eye, the drops stay", () => {
  const shift = (f: ReturnType<typeof falling>) => (uniforms(f.mesh).shift.value as Vector3).toArray();
  const rain = falling({ kind: "rain", count: 10, color: "#ffffff", opacity: 1 });
  const eye = new Vector3(12_345.6, 789.1, -54_321.2);
  rain.fall(eye, 0);
  expect(rain.mesh.position.toArray()).toEqual(eye.toArray());
  // Nothing has fallen yet: where a drop is in the box is counted from the eye alone.
  const first = shift(rain);
  first.forEach((v, k) => expect(v).toBeCloseTo(mod(-eye.getComponent(k), BOX[k]), 6));
  // The eye goes 3 m east, 1 m up, 2 m north: every drop is that much west, down and south of it.
  rain.fall(new Vector3(eye.x + 3, eye.y + 1, eye.z - 2), 0);
  shift(rain).forEach((v, k) => expect(v).toBeCloseTo(mod(first[k] - [3, 1, -2][k], BOX[k]), 6));
  // A whole box away the drops are where they were.
  rain.fall(new Vector3(eye.x + 56 * 7, eye.y - 36 * 3, eye.z + 56), 0);
  shift(rain).forEach((v, k) => expect(v).toBeCloseTo(first[k], 6));
  // Half a second of rain: 5.5 m down, 0.8 m east, 0.35 m south. A quarter of a second more, as much again by half.
  rain.fall(eye, 0.5);
  shift(rain).forEach((v, k) => expect(v).toBeCloseTo(mod(first[k] + [0.8, -5.5, 0.35][k], BOX[k]), 6));
  rain.fall(eye, 0.25);
  shift(rain).forEach((v, k) => expect(v).toBeCloseTo(mod(first[k] + [1.2, -8.25, 0.525][k], BOX[k]), 6));
  // An hour of it, and the numbers are as short as at first: within the box.
  for (let i = 0; i < 3600; i++) rain.fall(eye, 1);
  shift(rain).forEach((v, k) => {
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThan(BOX[k]);
  });
  // Snow falls slowly.
  const snow = falling({ kind: "snow", count: 10, color: "#ffffff", opacity: 1 });
  snow.fall(new Vector3(), 2);
  shift(snow).forEach((v, k) => expect(v).toBeCloseTo(mod([1, -2.6, 0.4][k], BOX[k]), 6));
});

it("frees what fell, and sizes a flake by the view", () => {
  const rain = falling({ kind: "rain", count: 4, color: "#ffffff", opacity: 1 });
  const freed = [vi.spyOn(rain.mesh.geometry, "dispose"), vi.spyOn(rain.mesh.material as ShaderMaterial, "dispose")];
  rain.dispose();
  for (const spy of freed) expect(spy).toHaveBeenCalledTimes(1);
  // A flake 7 cm wide a metre off, in a view 1000 px high that sees 90° up and down: 35 px.
  expect(flakeScale(1000, 90)).toBeCloseTo(35, 6);
  expect(flakeScale(2000, 90)).toBeCloseTo(70, 6);
  expect(flakeScale(1000, 58)).toBeCloseTo(35 / Math.tan((29 * Math.PI) / 180), 6);
});
